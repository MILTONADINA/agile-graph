import { execFile } from "node:child_process";
import { redact } from "../policy.js";
import { localTimestamp, safeRead } from "./collectors.js";
import { append, text } from "./store.js";
import type { Anomaly, MissionConfig } from "./types.js";

export const MAX_RECORDED_PER_RUN = 20;
export const JUDGEMENT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

const LINE =
  /^\s*ANOMALY:\s*(.+?)\s+Next:\s*(.+?)\s+Class:\s*(orchestrator|needs-owner)\s*$/i;

export type AnomalyClass = Anomaly["class"];

/** Collapse whitespace so one anomaly is always one line. */
const oneLine = (value: string) => value.replace(/\s+/g, " ").trim();

function nextAnomalyId(prior: string): string {
  let maximum = 0;
  for (const line of prior.split("\n")) {
    try {
      const id = (JSON.parse(line) as { id?: unknown } | null)?.id;
      const match = typeof id === "string" ? /^a(\d+)$/.exec(id) : null;
      if (match) maximum = Math.max(maximum, Number(match[1]));
    } catch {
      /* a malformed line names no id */
    }
  }
  return `a${maximum + 1}`;
}

/** Validate and append one anomaly with a generated id; returns the stored entry. */
export async function addAnomaly(
  root: string,
  config: MissionConfig,
  now: Date,
  input: { what: unknown; next: unknown; class: unknown },
): Promise<Anomaly> {
  const what = oneLine(text(input.what, "What"));
  const next = oneLine(text(input.next, "Next"));
  if (input.class !== "orchestrator" && input.class !== "needs-owner")
    throw new Error("Class must be orchestrator or needs-owner");
  const at = localTimestamp(now);
  let stored: Anomaly | undefined;
  await append(root, `${config.dir}/${config.anomalies}`, (prior) => {
    stored = {
      id: nextAnomalyId(prior),
      class: input.class as AnomalyClass,
      what,
      next,
      at,
    };
    return stored;
  });
  return stored!;
}

/** The `what` text of every anomaly already recorded, for skipping repeats. */
async function recordedWhat(
  root: string,
  config: MissionConfig,
): Promise<Set<string>> {
  const seen = new Set<string>();
  const raw = await safeRead(root, `${config.dir}/${config.anomalies}`, {
    tail: true,
  });
  for (const line of (raw ?? "").split("\n"))
    try {
      const what = (JSON.parse(line) as { what?: unknown } | null)?.what;
      if (typeof what === "string") seen.add(oneLine(what).toLowerCase());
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

/** Record every ANOMALY line in the text. */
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
    const match = LINE.exec(line);
    if (!match || result.stored.length >= MAX_RECORDED_PER_RUN) {
      result.unparsed++;
      continue;
    }
    const key = oneLine(match[1]!).toLowerCase();
    if (seen.has(key)) {
      result.duplicates++;
      continue;
    }
    try {
      result.stored.push(
        await addAnomaly(root, config, now, {
          what: match[1],
          next: match[2],
          class: match[3]!.toLowerCase(),
        }),
      );
      seen.add(key);
    } catch {
      // Over-long text or a secret: the line is refused, never stored.
      result.unparsed++;
    }
  }
  return result;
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
  options: { cwd: string; timeoutMs: number },
) => Promise<JudgementResult>;

/** execFile with a fixed argument vector and no shell. */
export const defaultJudgementRunner: JudgementRunner = (
  command,
  input,
  { cwd, timeoutMs },
) =>
  new Promise((resolve) => {
    const [program, ...args] = command;
    if (!program) {
      resolve({ ok: false, stdout: "", error: "no command" });
      return;
    }
    const child = execFile(
      program,
      args,
      {
        cwd,
        encoding: "utf8",
        timeout: timeoutMs,
        maxBuffer: MAX_OUTPUT_BYTES,
        shell: false,
        windowsHide: true,
      },
      (error, stdout) => {
        if (!error) {
          resolve({ ok: true, stdout });
          return;
        }
        const e = error as NodeJS.ErrnoException & { killed?: boolean };
        resolve({
          ok: false,
          stdout: "",
          error: e.killed
            ? `timed out after ${Math.round(timeoutMs / 1000)} s`
            : typeof e.code === "string"
              ? e.code
              : `exit ${String(e.code)}`,
        });
      },
    );
    // A command that exits without reading its input raises EPIPE; that is not a failure here.
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(input);
  });

/** One line, secrets redacted, short enough for a log. */
export const shortError = (value: string): string =>
  redact(oneLine(value)).slice(0, 200);
