import { randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { redact } from "../policy.js";
import { localTimestamp, safeRead } from "./collectors.js";
import { hasProcessGroups } from "./platform.js";
import { append, text } from "./store.js";
import type { Anomaly, MissionConfig } from "./types.js";

export const MAX_RECORDED_PER_RUN = 20;
export const JUDGEMENT_TIMEOUT_MS = 120_000;
/** After the stop signal, how long a command gets before it is killed. */
export const JUDGEMENT_KILL_GRACE_MS = 5_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

const LINE =
  /^\s*ANOMALY:\s*(.+?)\s+Next:\s*(.+?)\s+Class:\s*(orchestrator|needs-owner)\s*$/i;

export type AnomalyClass = Anomaly["class"];

/** Collapse whitespace so one anomaly is always one line. */
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

/** `a-<UTC milliseconds in base36>-<8 hex digits>`; ids already recorded as `a<number>` still read. */
export function newAnomalyId(now: Date): string {
  return `a-${now.getTime().toString(36)}-${randomBytes(4).toString("hex")}`;
}

function normalise(input: { what: unknown; next: unknown; class: unknown }) {
  const what = oneLine(text(input.what, "What"));
  const next = oneLine(text(input.next, "Next"));
  if (input.class !== "orchestrator" && input.class !== "needs-owner")
    throw new Error("Class must be orchestrator or needs-owner");
  return { what, next, class: input.class as AnomalyClass };
}

/** The anomaly an ANOMALY line states, or null when the line is not a valid one. */
function parseLine(line: string) {
  const match = LINE.exec(line);
  if (!match) return null;
  try {
    return normalise({
      what: match[1],
      next: match[2],
      class: match[3]!.toLowerCase(),
    });
  } catch {
    // Over-long text or a secret: the line is refused, never stored.
    return null;
  }
}

/** Validate and append one anomaly with a generated id; returns the stored entry. */
export async function addAnomaly(
  root: string,
  config: MissionConfig,
  now: Date,
  input: { what: unknown; next: unknown; class: unknown },
  /** The earlier needs-owner anomaly this one replaces, found by the caller. */
  escalates?: string,
): Promise<Anomaly> {
  const normalised = normalise(input);
  // The same problem, recorded needs-owner before, now an orchestrator's: it
  // replaces that one, so it wakes the orchestrator.
  const earlier =
    escalates ??
    (normalised.class === "orchestrator"
      ? (await recordedWhat(root, config)).get(normalised.what.toLowerCase())
          ?.escalatable
      : undefined);
  const stored: Anomaly = {
    id: newAnomalyId(now),
    ...normalised,
    at: localTimestamp(now),
    ...(earlier ? { escalates: earlier } : {}),
  };
  await append(root, `${config.dir}/${config.anomalies}`, () => stored);
  return stored;
}

/** The `what` text of every anomaly already recorded, for skipping repeats. */
async function recordedWhat(
  root: string,
  config: MissionConfig,
): Promise<Map<string, { class: string; escalatable?: string }>> {
  const seen = new Map<string, { class: string; escalatable?: string }>();
  const raw = await safeRead(root, `${config.dir}/${config.anomalies}`, {
    tail: true,
  });
  for (const line of (raw ?? "").split("\n"))
    try {
      const entry = JSON.parse(line) as {
        id?: unknown;
        what?: unknown;
        class?: unknown;
      } | null;
      if (typeof entry?.what === "string" && typeof entry.class === "string")
        seen.set(oneLine(entry.what).toLowerCase(), {
          class: entry.class,
          ...(entry.class === "needs-owner" && typeof entry.id === "string"
            ? { escalatable: entry.id }
            : {}),
        });
    } catch {
      /* skipped */
    }
  return seen;
}

export interface Recorded {
  stored: Anomaly[];
  /** Non-empty lines that were not a valid ANOMALY line; never stored. */
  unparsed: number;
  /** Valid lines whose text is already recorded; not stored again. */
  duplicates: number;
}

/** A save that failed part way: what was stored before it. */
export class RecordingError extends Error {
  constructor(
    message: string,
    readonly stored: Anomaly[],
  ) {
    super(message);
  }
}

/**
 * Record every valid ANOMALY line in the text; other lines are counted, never
 * stored. A failure to save an anomaly is not a bad line: it throws a
 * `RecordingError` carrying what was stored before it.
 */
export async function recordAnomalies(
  root: string,
  config: MissionConfig,
  now: Date,
  output: string,
): Promise<Recorded> {
  const result: Recorded = { stored: [], unparsed: 0, duplicates: 0 };
  const seen = await recordedWhat(root, config);
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const parsed = parseLine(line);
    if (!parsed || result.stored.length >= MAX_RECORDED_PER_RUN) {
      result.unparsed++;
      continue;
    }
    const key = parsed.what.toLowerCase();
    const recorded = seen.get(key);
    // A repeat is dropped, unless it is the same problem now classed
    // orchestrator where the recorded one is needs-owner (which never wakes).
    const escalates =
      parsed.class === "orchestrator" ? recorded?.escalatable : undefined;
    if (recorded && !escalates) {
      result.duplicates++;
      continue;
    }
    try {
      const stored = await addAnomaly(root, config, now, parsed, escalates);
      result.stored.push(stored);
    } catch (error) {
      throw new RecordingError(
        error instanceof Error ? error.message : String(error),
        result.stored,
      );
    }
    seen.set(key, { class: parsed.class });
  }
  return result;
}

export const NO_ANOMALIES = "NO-ANOMALIES";

export interface RunOutcome {
  ok: boolean;
  stored: number;
  error?: string;
}

/**
 * Interpret a judgement command's output under the protocol: every non-empty
 * line is a valid `ANOMALY: ... Next: ... Class: ...` line, or the output is
 * the single line `NO-ANOMALIES`. Anything else, an empty output, more than
 * 20 anomalies or a failure to save one fails the run; nothing is stored for
 * output that breaks the protocol.
 */
export async function recordRun(
  root: string,
  config: MissionConfig,
  now: Date,
  output: string,
): Promise<RunOutcome> {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const fail = (error: string, stored = 0): RunOutcome => ({
    ok: false,
    stored,
    error,
  });
  if (!lines.length)
    return fail(
      `the output is empty; expected ANOMALY lines or ${NO_ANOMALIES}`,
    );
  if (lines.includes(NO_ANOMALIES))
    return lines.length === 1
      ? { ok: true, stored: 0 }
      : fail(`${NO_ANOMALIES} was mixed with other lines`);
  const bad = lines.findIndex((line) => !parseLine(line));
  if (bad >= 0) return fail(`output line ${bad + 1} is not an ANOMALY line`);
  if (lines.length > MAX_RECORDED_PER_RUN)
    return fail(`more than ${MAX_RECORDED_PER_RUN} anomalies in one run`);
  try {
    const recorded = await recordAnomalies(root, config, now, lines.join("\n"));
    return { ok: true, stored: recorded.stored.length };
  } catch (error) {
    return fail(
      `could not save an anomaly: ${shortError(error instanceof Error ? error.message : String(error))}`,
      error instanceof RecordingError ? error.stored.length : 0,
    );
  }
}

export interface JudgementResult {
  ok: boolean;
  stdout: string;
  error?: string;
}
/** Runs the configured command with the board on stdin. Injected in tests. */
export type JudgementRunner = (
  command: string[],
  input: string,
  options: {
    cwd: string;
    timeoutMs: number;
    /** How long after SIGTERM the group is sent SIGKILL; 5 seconds by default. */
    killGraceMs?: number;
    /** Aborted by a stop signal: the command is stopped and the run fails. */
    signal?: AbortSignal;
    /** Aborted by the watcher's fence: the group is sent SIGKILL at once and the run settles. */
    hardStop?: AbortSignal;
    /** Sends a signal to a process group; injected in tests (defaults to `process.kill`). */
    killGroup?: (pid: number, signal: NodeJS.Signals) => void;
    /** The platform to run for; the running one by default (a test seam). */
    platform?: NodeJS.Platform;
  },
) => Promise<JudgementResult>;

/** A negative pid signals a process group; a positive one on Windows ends the tree. */
function defaultKillGroup(pid: number, name: NodeJS.Signals): void {
  if (pid < 0) {
    process.kill(pid, name);
    return;
  }
  // Windows: no signals or groups; taskkill ends the process and its children.
  const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true,
  });
  killer.on("error", () => undefined);
}

/**
 * A fixed argument vector, no shell, in its own process group. The deadline is
 * hard: at `timeoutMs` the group gets SIGTERM, `killGraceMs` later SIGKILL,
 * and the run settles as failed then, whatever the command does. Completing
 * the command and cleaning up its process tree are separate: on every
 * settlement (normal exit, timeout, abort, output overflow, error) the whole
 * group is sent SIGKILL, so a descendant with ignored stdio that ignores
 * SIGTERM cannot outlive the run. Standard output and error are bounded to
 * 1 MiB each. Not supported on Windows (refused when the configuration loads).
 */
export const defaultJudgementRunner: JudgementRunner = (
  command,
  input,
  {
    cwd,
    timeoutMs,
    killGraceMs = JUDGEMENT_KILL_GRACE_MS,
    signal,
    hardStop,
    killGroup = defaultKillGroup,
    platform = process.platform,
  },
) =>
  new Promise((resolve) => {
    const [program, ...args] = command;
    if (!program) {
      resolve({ ok: false, stdout: "", error: "no command" });
      return;
    }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(program, args, {
        cwd,
        shell: false,
        // A process group exists only on POSIX; on Windows the command is not
        // detached and its tree is ended with taskkill.
        detached: hasProcessGroups(platform),
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (error) {
      resolve({ ok: false, stdout: "", error: errorCode(error) });
      return;
    }
    const timers: NodeJS.Timeout[] = [];
    const chunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    let stopReason: string | undefined;
    let killFailure: string | undefined;
    const kill = (name: NodeJS.Signals) => {
      try {
        // A negative pid is the whole process group; on Windows the tree.
        if (child.pid)
          killGroup(hasProcessGroups(platform) ? -child.pid : child.pid, name);
      } catch (error) {
        // Only "no such process" means the group is already gone.
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "ESRCH") killFailure ??= errorCode(error);
      }
    };
    const settle = (result: JudgementResult) => {
      if (settled) return;
      settled = true;
      for (const timer of timers) clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      hardStop?.removeEventListener("abort", onHardStop);
      kill("SIGKILL");
      for (const stream of [child.stdin, child.stdout, child.stderr])
        stream?.destroy();
      // A group that could not be signalled may survive: never report success.
      resolve(
        killFailure
          ? {
              ok: false,
              stdout: "",
              error: `could not stop the judgement command (${killFailure})`,
            }
          : result,
      );
    };
    const onHardStop = () =>
      settle({ ok: false, stdout: "", error: "stopped by the watcher fence" });
    const stopWith = (reason: string) => {
      if (settled || stopReason) return;
      stopReason = reason;
      kill("SIGTERM");
      timers.push(
        setTimeout(
          () => settle({ ok: false, stdout: "", error: reason }),
          killGraceMs,
        ),
      );
    };
    const onAbort = () => stopWith("stopped by a signal");
    timers.push(
      setTimeout(
        () => stopWith(`timed out after ${Math.round(timeoutMs / 1000)} s`),
        timeoutMs,
      ),
    );
    if (hardStop?.aborted) onHardStop();
    else hardStop?.addEventListener("abort", onHardStop, { once: true });
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_OUTPUT_BYTES)
        settle({ ok: false, stdout: "", error: "output over 1 MiB" });
      else chunks.push(chunk);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_OUTPUT_BYTES)
        settle({ ok: false, stdout: "", error: "error output over 1 MiB" });
    });
    child.on("error", (error) =>
      settle({ ok: false, stdout: "", error: errorCode(error) }),
    );
    const finished = (code: number | null) =>
      settle(
        stopReason
          ? { ok: false, stdout: "", error: stopReason }
          : code === 0
            ? { ok: true, stdout: Buffer.concat(chunks).toString("utf8") }
            : { ok: false, stdout: "", error: `exit ${String(code)}` },
      );
    child.on("close", (code) => finished(code));
    // A grandchild can hold the pipes open after the command is gone.
    child.on("exit", (code) =>
      timers.push(setTimeout(() => finished(code), 1_000)),
    );
    // A command that exits without reading its input raises EPIPE; that is not a failure here.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });

const errorCode = (error: unknown): string =>
  typeof (error as NodeJS.ErrnoException)?.code === "string"
    ? (error as NodeJS.ErrnoException).code!
    : error instanceof Error
      ? error.message
      : String(error);

/** One line, secrets redacted, short enough for a log. */
export const shortError = (value: string): string =>
  redact(oneLine(value)).slice(0, 200);
