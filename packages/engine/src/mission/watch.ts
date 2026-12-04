import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { redact } from "../policy.js";
import { loadBoard } from "./board.js";
import { localTimestamp, safeRead } from "./collectors.js";
import { loadConfig } from "./config.js";
import {
  JUDGEMENT_TIMEOUT_MS,
  recordAnomalies,
  shortError,
  type JudgementRunner,
} from "./judgement.js";
import { JUDGEMENT_LOG } from "./liveness.js";
import { append } from "./store.js";
import type { Collectors, MissionBoard, MissionConfig } from "./types.js";
import { acquireLock, removeLock, writeHeartbeat } from "./watcher.js";

export const WAKE_EXIT = 10;
export const LOCK_HELD_EXIT = 3;
export const MIN_INTERVAL_SECONDS = 5;
export const DEFAULT_INTERVAL_SECONDS = 60;
const MAX_LISTED_JOBS = 8;

/** One line, redacted, cut to a length. */
const line = (value: string, max: number) =>
  redact(value).replace(/\s+/g, " ").trim().slice(0, max);

/**
 * The reasons to wake the orchestrator, in order: red checks, finished jobs
 * past the allowance, too many live jobs, anomalies with no answer. The
 * watchdog check never wakes (a missing watcher cannot wake anyone), and the
 * `undispositioned` and `unanswered-anomalies` checks are left to the reasons
 * that name their details, unless their evidence could not be read.
 */
export function wakeReasons(
  board: MissionBoard,
  config: MissionConfig,
): string[] {
  const readable = (...ids: string[]) =>
    ids.every(
      (id) => board.sources.find((source) => source.id === id)?.ok ?? true,
    );
  const reasons: string[] = [];
  for (const check of board.checks) {
    if (check.status !== "red" || check.id === "watchdog") continue;
    if (check.id === "undispositioned" && readable("jobs", "dispositions"))
      continue;
    if (check.id === "unanswered-anomalies" && readable("anomalies", "answers"))
      continue;
    reasons.push(`board red check: ${check.id} ${line(check.detail, 160)}`);
  }
  const allowed =
    board.checks.find((check) => check.id === "undispositioned")?.status ===
    "accepted";
  const pending = board.next
    .filter((entry) => entry.kind === "undispositioned")
    .map((entry) => entry.evidence);
  if (!allowed && pending.length > config.undispositionedAllowance)
    reasons.push(
      `unattended: ${pending.length} finished jobs need a disposition: ${pending
        .slice(0, MAX_LISTED_JOBS)
        .map((id) => line(id, 80))
        .join(", ")}`,
    );
  if (board.headline.liveJobs > config.maxLiveJobs)
    reasons.push(
      `too many live jobs: ${board.headline.liveJobs} (cap ${config.maxLiveJobs})`,
    );
  for (const anomaly of board.anomalies ?? [])
    if (!anomaly.answered)
      reasons.push(
        `anomaly ${line(anomaly.id, 40)} [${anomaly.class}]: ${line(anomaly.what, 120)}`,
      );
  return reasons;
}

/** The last logged status of each check, from the tail of the check log. */
async function lastLogged(
  root: string,
  config: MissionConfig,
): Promise<Map<string, string>> {
  const last = new Map<string, string>();
  const raw = await safeRead(root, `${config.dir}/${config.checkLog}`, {
    tail: true,
  });
  for (const row of (raw ?? "").split("\n"))
    try {
      const entry = JSON.parse(row) as { check?: unknown; status?: unknown };
      if (typeof entry.check === "string" && typeof entry.status === "string")
        last.set(entry.check, entry.status);
    } catch {
      /* a malformed line names no check */
    }
  return last;
}

/** Append each check whose status differs from the last logged one, or that was never logged. */
export async function logTransitions(
  root: string,
  config: MissionConfig,
  board: MissionBoard,
  now: Date,
): Promise<number> {
  const last = await lastLogged(root, config);
  let written = 0;
  for (const check of board.checks) {
    if (last.get(check.id) === check.status) continue;
    await append(root, `${config.dir}/${config.checkLog}`, () => ({
      check: check.id,
      status: check.status,
      at: localTimestamp(now),
    }));
    written++;
  }
  return written;
}

async function judgementDue(
  root: string,
  config: MissionConfig,
  now: Date,
): Promise<boolean> {
  if (!config.judgement) return false;
  const raw = await safeRead(root, `${config.dir}/${JUDGEMENT_LOG}`, {
    tail: true,
  });
  let at = NaN;
  for (const row of (raw ?? "").split("\n"))
    try {
      const value = Date.parse((JSON.parse(row) as { at?: string }).at ?? "");
      if (Number.isFinite(value)) at = value;
    } catch {
      /* skipped */
    }
  return (
    !Number.isFinite(at) ||
    now.getTime() - at >= config.judgement.intervalMinutes * 60_000
  );
}

export interface WatchOptions {
  root: string;
  intervalSeconds: number;
  once: boolean;
}
export interface WatchDeps {
  collectors: Collectors;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  runJudgement: JudgementRunner;
  /** One line to standard output. */
  write(line: string): void;
  /** One line to standard error. */
  error(line: string): void;
  /** Calls `tick` every `ms` until the returned function is called; setInterval by default. */
  every?(ms: number, tick: () => void): () => void;
  /** Aborted by SIGINT, SIGTERM or SIGHUP. */
  signal: AbortSignal;
  pid?: number;
}

/**
 * Poll the board and exit with the reasons to wake: 10 with reasons, 0 for
 * `--once` with nothing to report or a stop signal, 3 when another watcher
 * is live. Writes only the lock, the check log and, with a judgement command,
 * the anomaly and judgement logs.
 */
export async function runWatch(
  options: WatchOptions,
  deps: WatchDeps,
): Promise<number> {
  const { collectors } = deps;
  if (
    !Number.isFinite(options.intervalSeconds) ||
    options.intervalSeconds < MIN_INTERVAL_SECONDS
  )
    throw new Error(
      `The interval must be at least ${MIN_INTERVAL_SECONDS} seconds`,
    );
  const root = await realpath(path.resolve(options.root));
  const config = await loadConfig(root);
  const directory = await lstat(path.join(root, config.dir)).catch(() => null);
  if (!directory?.isDirectory())
    throw new Error("No mission directory; run `graph-engine mission init`");
  const pid = deps.pid ?? process.pid;
  const startedAt = await collectors.processStart(pid);
  if (startedAt === null)
    throw new Error("Cannot read this process's start time");
  const lock = {
    pid,
    startedAt,
    root,
    intervalSeconds: options.intervalSeconds,
    heartbeatAt: localTimestamp(collectors.now()),
  };
  const taken = await acquireLock(root, config, lock, collectors);
  if (!taken.held) {
    deps.error(`a watcher is already running (pid ${taken.pid})`);
    return LOCK_HELD_EXIT;
  }
  const beat = async (): Promise<boolean> => {
    lock.heartbeatAt = localTimestamp(collectors.now());
    return writeHeartbeat(root, config, lock);
  };
  try {
    for (;;) {
      if (deps.signal.aborted) return 0;
      let board = await loadBoard(root, collectors);
      if (await judgementDue(root, config, collectors.now())) {
        await beat();
        // A judgement run can outlast several intervals: keep the heartbeat
        // fresh on a timer so the lock never goes stale mid-run.
        const every =
          deps.every ??
          ((ms, tick) => {
            const timer = setInterval(tick, ms);
            return () => clearInterval(timer);
          });
        let inflight: Promise<unknown> = Promise.resolve();
        const stopBeating = every(
          Math.min(options.intervalSeconds, 30) * 1000,
          () => {
            inflight = inflight.then(() => beat().catch(() => false));
          },
        );
        try {
          await judge(root, config, board, deps);
        } finally {
          stopBeating();
          await inflight;
        }
        board = await loadBoard(root, collectors);
      }
      await logTransitions(root, config, board, collectors.now());
      const reasons = wakeReasons(board, config);
      if (!(await beat())) {
        deps.error("the watcher lock was taken over; stopping");
        return LOCK_HELD_EXIT;
      }
      if (reasons.length) {
        for (const reason of reasons) deps.write(reason);
        return WAKE_EXIT;
      }
      if (options.once || deps.signal.aborted) return 0;
      await deps
        .sleep(options.intervalSeconds * 1000, deps.signal)
        .catch(() => undefined);
    }
  } finally {
    await removeLock(root, config, lock);
  }
}

/** Run the configured judgement command and record its anomalies and the run. */
async function judge(
  root: string,
  config: MissionConfig,
  board: MissionBoard,
  deps: WatchDeps,
): Promise<void> {
  const setting = config.judgement!;
  const result = await deps.runJudgement(
    setting.command,
    JSON.stringify(board),
    { cwd: root, timeoutMs: JUDGEMENT_TIMEOUT_MS },
  );
  const now = deps.collectors.now();
  const recorded = result.ok
    ? await recordAnomalies(root, config, now, result.stdout)
    : undefined;
  await append(root, `${config.dir}/${JUDGEMENT_LOG}`, () => ({
    at: localTimestamp(now),
    ok: result.ok,
    anomalies: recorded?.stored.length ?? 0,
    ...(result.ok ? {} : { error: shortError(result.error ?? "failed") }),
    ...(recorded?.unparsed ? { unparsed: recorded.unparsed } : {}),
  }));
}
