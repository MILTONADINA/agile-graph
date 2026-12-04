import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { redact } from "../policy.js";
import { loadBoard } from "./board.js";
import { localTimestamp, safeRead } from "./collectors.js";
import { loadConfig } from "./config.js";
import {
  JUDGEMENT_TIMEOUT_MS,
  recordRun,
  shortError,
  type JudgementRunner,
} from "./judgement.js";
import {
  defaultEndpoint,
  watcherPort,
  type WatcherEndpoint,
} from "./endpoint.js";
import { OWNER_WAKES_LOG, lockFile } from "./liveness.js";
import {
  JUDGEMENT_LOG,
  SCORE_HISTORY_LOG,
  MAX_INTERVAL_SECONDS,
  MIN_INTERVAL_SECONDS,
  livenessWindowMs,
  validInterval,
} from "./liveness.js";
import { append } from "./store.js";
import type {
  Collectors,
  MissionBoard,
  MissionConfig,
  WatcherReply,
} from "./types.js";
import { portReservedHint } from "./platform.js";
import { removeStatusFile, writeStatusFile } from "./watcher.js";

/** How long a fenced watcher waits for the judgement command's group to be killed. */
export const FENCE_SETTLE_MS = 2000;

export const WAKE_EXIT = 10;
export const LOCK_HELD_EXIT = 3;
export const NO_PORT_EXIT = 4;
export const FENCE_EXIT = 5;
/** The watcher stopped because the configured port no longer is the one it holds. */
export const PORT_CHANGED_EXIT = 6;
export { MAX_INTERVAL_SECONDS, MIN_INTERVAL_SECONDS };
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
/** How many polls in a row a noisy check must be red before it wakes anyone. */
export const NOISY_POLLS = 3;
/** Checks that a single bad sample can turn red, and checks red only because an outside source failed. */
export const noisy = (check: MissionBoard["checks"][number]): boolean =>
  check.id === "cpu-idle" ||
  check.id === "disk" ||
  check.causeKind === "external";

/** Owed notes past the aging limit with no acknowledgement, by id. */
export const agingOwed = (board: MissionBoard): string[] =>
  board.owed
    .filter((entry) => entry.kind === "note" && entry.aging === true)
    .map((entry) => entry.id);

/** A note wakes the watcher at most once a day. */
export const OWNER_WAKE_WINDOW_MS = 24 * 60 * 60 * 1000;

export function wakeReasons(
  board: MissionBoard,
  config: MissionConfig,
  /** Polls in a row each check has been red; without it every red check wakes at once. */
  streaks?: Record<string, number>,
  /** Aging owner notes that already woke the watcher today; without it every one wakes. */
  wokenToday?: ReadonlySet<string>,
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
    if (
      check.id === "owner-items-aging" &&
      wokenToday &&
      agingOwed(board).every((id) => wokenToday.has(id))
    )
      continue;
    // One bad sample proves nothing: a noisy check needs three polls in a row.
    if (streaks && noisy(check) && (streaks[check.id] ?? 0) < NOISY_POLLS)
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
  // Items owed to the owner are listed on the board, never escalated: the
  // orchestrating agent cannot answer them.
  for (const anomaly of board.anomalies ?? [])
    if (!anomaly.answered && anomaly.class === "orchestrator")
      reasons.push(
        `anomaly ${line(anomaly.id, 40)} [${anomaly.class}]: ${line(anomaly.what, 120)}`,
      );
  return reasons;
}

/**
 * The port the status file names, only to find a watcher to refuse to. The
 * file is untrusted: a handshake, not this number, proves a watcher.
 */
async function statusFilePort(
  root: string,
  config: MissionConfig,
): Promise<number[]> {
  try {
    const raw = await safeRead(root, lockFile(config));
    const port = (JSON.parse(raw ?? "null") as { port?: unknown } | null)?.port;
    return typeof port === "number" &&
      Number.isInteger(port) &&
      port >= 1024 &&
      port <= 65535
      ? [port]
      : [];
  } catch {
    return [];
  }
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
  const streaks = await redStreaks(root, config, board);
  let written = 0;
  for (const check of board.checks) {
    // A noisy red check is logged on every poll until the streak is long
    // enough to wake, so the log counts it without growing for ever.
    if (
      last.get(check.id) === check.status &&
      !(
        check.status === "red" &&
        noisy(check) &&
        (streaks[check.id] ?? 0) < NOISY_POLLS
      )
    )
      continue;
    await append(root, `${config.dir}/${config.checkLog}`, () => ({
      check: check.id,
      status: check.status,
      at: localTimestamp(now),
    }));
    written++;
  }
  return written;
}

/** How many lines in a row, ending at the newest, say a check is red. */
export function redStreak(
  entries: { check: string; status: string }[],
  id: string,
): number {
  let count = 0;
  for (const entry of entries.filter((row) => row.check === id).reverse()) {
    if (entry.status !== "red") break;
    count++;
  }
  return count;
}

async function redStreaks(
  root: string,
  config: MissionConfig,
  board: MissionBoard,
): Promise<Record<string, number>> {
  const raw = await safeRead(root, `${config.dir}/${config.checkLog}`, {
    tail: true,
  });
  const entries: { check: string; status: string }[] = [];
  for (const row of (raw ?? "").split("\n"))
    try {
      const entry = JSON.parse(row) as { check?: unknown; status?: unknown };
      if (typeof entry.check === "string" && typeof entry.status === "string")
        entries.push({ check: entry.check, status: entry.status });
    } catch {
      /* a malformed line names no check */
    }
  return Object.fromEntries(
    board.checks.map((check) => [check.id, redStreak(entries, check.id)]),
  );
}

/** The owner notes that already woke the watcher within the last day. */
async function ownerWakes(
  root: string,
  config: MissionConfig,
  now: Date,
): Promise<Set<string>> {
  const raw = await safeRead(root, `${config.dir}/${OWNER_WAKES_LOG}`, {
    tail: true,
  });
  const ids = new Set<string>();
  for (const row of (raw ?? "").split("\n"))
    try {
      const entry = JSON.parse(row) as { item?: unknown; at?: unknown };
      if (
        typeof entry.item === "string" &&
        typeof entry.at === "string" &&
        now.getTime() - Date.parse(entry.at) < OWNER_WAKE_WINDOW_MS
      )
        ids.add(entry.item);
    } catch {
      /* a malformed line names nothing */
    }
  return ids;
}

/** Append the proven share when it differs from the last one written. */
export async function logScore(
  root: string,
  config: MissionConfig,
  board: MissionBoard,
  now: Date,
): Promise<boolean> {
  const share = Math.round(board.headline.provenShare * 10) / 10;
  const raw = await safeRead(root, `${config.dir}/${SCORE_HISTORY_LOG}`, {
    tail: true,
  });
  let last: number | undefined;
  for (const row of (raw ?? "").split("\n"))
    try {
      const value = (JSON.parse(row) as { share?: unknown }).share;
      if (typeof value === "number") last = value;
    } catch {
      /* skipped */
    }
  if (last === share) return false;
  await append(root, `${config.dir}/${SCORE_HISTORY_LOG}`, () => ({
    at: localTimestamp(now),
    share,
  }));
  return true;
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
  /** Aborted by SIGINT, SIGTERM or SIGHUP. */
  signal: AbortSignal;
  pid?: number;
  /** Where the watcher listens; the machine's loopback endpoint by default. */
  endpoint?: WatcherEndpoint;
  /** The platform to run for; the running one by default (a test seam). */
  platform?: NodeJS.Platform;
  /** Writes the status file; a test seam. */
  writeStatus?: typeof writeStatusFile;
}

/**
 * Poll the board and exit with the reasons to wake: 10 with reasons (or
 * because the configuration became invalid), 0 for `--once` with nothing to
 * report or a stop signal, 3 when another watcher already runs, 4 when the
 * project's one port is held by something that is not its watcher, 5 when an
 * operation outlived the liveness window (the watcher kills a running
 * judgement command's process group, then stops itself, which frees its
 * port). Writes only the status file,
 * the check log and, with a judgement command, the anomaly and judgement logs.
 */
export async function runWatch(
  options: WatchOptions,
  deps: WatchDeps,
): Promise<number> {
  const { collectors } = deps;
  if (!validInterval(options.intervalSeconds))
    throw new Error(
      `The interval must be a whole number of seconds from ${MIN_INTERVAL_SECONDS} to ${MAX_INTERVAL_SECONDS}`,
    );
  const root = await realpath(path.resolve(options.root));
  const first = await loadConfig(root);
  const directory = await lstat(path.join(root, first.dir)).catch(() => null);
  if (!directory?.isDirectory())
    throw new Error("No mission directory; run `graph-engine mission init`");
  const startedAt = localTimestamp(collectors.now());
  const state: WatcherReply & { judgement: boolean } = {
    pid: deps.pid ?? process.pid,
    startedAt,
    root,
    intervalSeconds: options.intervalSeconds,
    lastPollAt: startedAt,
    judgement: !!first.judgement,
  };
  const endpoint = deps.endpoint ?? defaultEndpoint;
  const listening = await endpoint.listen(
    root,
    () => ({ ...state }),
    first.watchPort,
    await statusFilePort(root, first),
  );
  if (!listening.held) {
    if (listening.reason === "denied") {
      deps.error(
        `could not bind port ${listening.port}: permission denied; choose another watchPort${portReservedHint(deps.platform)}`,
      );
      return NO_PORT_EXIT;
    }
    if (listening.reason === "in-use") {
      deps.error(
        `port ${listening.port} is in use and did not prove it is this project's watcher; if another program uses it, set watchPort in .graph/mission.json`,
      );
      return NO_PORT_EXIT;
    }
    deps.error(
      listening.port === watcherPort(root, first.watchPort)
        ? `a watcher is already running (pid ${listening.pid})`
        : `a watcher is already running on port ${listening.port} (pid ${listening.pid}); stop it before changing watchPort`,
    );
    return LOCK_HELD_EXIT;
  }
  const { handle } = listening;
  let statusWarned = false;
  const publish = async () => {
    try {
      await (deps.writeStatus ?? writeStatusFile)(root, first, {
        ...state,
        port: handle.port,
      });
    } catch (error) {
      // The status file is a courtesy to people; the port is the evidence.
      if (!statusWarned)
        deps.error(
          `could not write the watcher status file: ${shortError(error instanceof Error ? error.message : String(error))}`,
        );
      statusWarned = true;
    }
  };
  // Self-fencing: a poll that outlives the liveness window means this watcher
  // is stale to every reader, so it stops and frees its port rather than
  // blocking a replacement.
  const fence = new AbortController();
  // Aborted at the same moment: the judgement command's group gets SIGKILL now.
  const hardStop = new AbortController();
  let judging: Promise<unknown> | undefined;
  let fenced = false;
  let timer: NodeJS.Timeout | undefined;
  let tripFence: (code: number) => void = () => undefined;
  const fenceExit = new Promise<number>((resolve) => (tripFence = resolve));
  const arm = (judgement: boolean) => {
    clearTimeout(timer);
    timer = setTimeout(
      () => {
        fenced = true;
        deps.error("watcher poll exceeded its deadline");
        fence.abort();
        hardStop.abort();
        tripFence(FENCE_EXIT);
      },
      livenessWindowMs(options.intervalSeconds, judgement),
    );
  };
  const disarm = () => clearTimeout(timer);
  const stopSignal = AbortSignal.any([deps.signal, fence.signal]);
  const poll = async (): Promise<number | null> => {
    // One configuration snapshot per poll: collection, evaluation, wake
    // thresholds and judgement scheduling all use this object.
    let config: MissionConfig;
    try {
      config = await loadConfig(root);
    } catch (error) {
      const reason = `board configuration is invalid: ${shortError(error instanceof Error ? error.message : String(error))}`;
      deps.write(reason);
      return WAKE_EXIT;
    }
    // A configuration that now names another port must not leave two watchers.
    if (watcherPort(root, config.watchPort) !== handle.port) {
      deps.error(
        "the watch port changed in the configuration; restart the watcher",
      );
      return PORT_CHANGED_EXIT;
    }
    state.judgement = !!config.judgement;
    arm(state.judgement);
    let board = await loadBoard(root, collectors, config);
    if (await judgementDue(root, config, collectors.now())) {
      // The runner's deadline is hard (SIGTERM, then SIGKILL, then it
      // settles), so this wait is bounded. The last poll time is not
      // refreshed meanwhile: it reports the last completed poll, and the
      // liveness window allows for one judgement run.
      const running = judge(
        root,
        config,
        board,
        { ...deps, signal: stopSignal },
        hardStop.signal,
      );
      judging = running;
      await running;
      board = await loadBoard(root, collectors, config);
    }
    await logTransitions(root, config, board, collectors.now());
    await logScore(root, config, board, collectors.now());
    const woken = await ownerWakes(root, config, collectors.now());
    const reasons = wakeReasons(
      board,
      config,
      await redStreaks(root, config, board),
      woken,
    );
    if (
      reasons.some((reason) => reason.includes("owner-items-aging")) &&
      board.checks.find((entry) => entry.id === "owner-items-aging")?.status ===
        "red"
    )
      for (const id of agingOwed(board))
        if (!woken.has(id))
          await append(root, `${config.dir}/${OWNER_WAKES_LOG}`, () => ({
            item: id,
            at: localTimestamp(collectors.now()),
          }));
    state.lastPollAt = localTimestamp(collectors.now());
    await publish();
    if (reasons.length) {
      for (const reason of reasons) deps.write(reason);
      return WAKE_EXIT;
    }
    return null;
  };
  // The fence covers everything from here: the port is held, so every awaited
  // operation, the first status publication included, is bounded.
  arm(state.judgement);
  try {
    const started = await Promise.race([publish().then(() => null), fenceExit]);
    if (started !== null) return started;
    for (;;) {
      if (deps.signal.aborted) return 0;
      arm(state.judgement);
      const code = await Promise.race([poll(), fenceExit]);
      disarm();
      if (code !== null) return code;
      if (options.once || deps.signal.aborted) return 0;
      await deps
        .sleep(options.intervalSeconds * 1000, deps.signal)
        .catch(() => undefined);
    }
  } finally {
    disarm();
    if (fenced && judging) {
      // The command's group was sent SIGKILL when the fence tripped; give that
      // a bounded moment to settle before the process may exit.
      let bound: NodeJS.Timeout | undefined;
      await Promise.race([
        judging.catch(() => undefined),
        new Promise(
          (resolve) => (bound = setTimeout(resolve, FENCE_SETTLE_MS)),
        ),
      ]);
      clearTimeout(bound);
    }
    await handle.release();
    // A fenced run leaves the status file: it is trusted by nothing, and the
    // hung poll may still hold the file system.
    if (!fenced) await removeStatusFile(root, first, state);
  }
}

/** Run the configured judgement command and record its anomalies and the run. */
async function judge(
  root: string,
  config: MissionConfig,
  board: MissionBoard,
  deps: WatchDeps,
  hardStop: AbortSignal,
): Promise<void> {
  const setting = config.judgement!;
  const result = await deps.runJudgement(
    setting.command,
    JSON.stringify(board),
    {
      cwd: root,
      timeoutMs: JUDGEMENT_TIMEOUT_MS,
      signal: deps.signal,
      hardStop,
    },
  );
  const now = deps.collectors.now();
  const run = result.ok
    ? await recordRun(root, config, now, result.stdout)
    : undefined;
  const error = result.ok ? run?.error : (result.error ?? "failed");
  await append(root, `${config.dir}/${JUDGEMENT_LOG}`, () => ({
    at: localTimestamp(now),
    ok: result.ok && run!.ok,
    anomalies: run?.stored ?? 0,
    ...(error ? { error: shortError(error) } : {}),
  }));
}
