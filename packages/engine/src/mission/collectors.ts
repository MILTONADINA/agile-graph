import { constants } from "node:fs";
import { lstat, open, readlink, realpath, statfs } from "node:fs/promises";
import { execFile } from "node:child_process";
import { GIT_PROGRAM, resolveBranchCommit, runGit } from "./git.js";
import { promisify } from "node:util";
import path from "node:path";
import os from "node:os";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { redact } from "../policy.js";
import {
  ANOMALY_LOG_TOO_LARGE,
  AnomalyBoundError,
  AnomalyLogError,
  MAX_ANOMALY_LOG_BYTES,
  reduceAnomalyLogs,
} from "./anomaly-log.js";
import { readDerived } from "./derived.js";
import { defaultEndpoint } from "./endpoint.js";
import { ITEM_ID, parseEvidence } from "./roadmap.js";
import {
  NotAvailableError,
  PROCESSES_UNAVAILABLE,
  canInspectProcesses,
} from "./platform.js";
import { observeJobs } from "./activity.js";
import { ACCEPTED_LOG, JUDGEMENT_LOG, SCORE_HISTORY_LOG } from "./liveness.js";
import { CHECK_IDS, ROLE_IDS } from "./types.js";
import type {
  Collectors,
  MissionConfig,
  MissionSnapshot,
  ProcessInfo,
  Receipt,
  SourceId,
  Story,
  TrailerEntry,
} from "./types.js";

export const MAX_READ_BYTES = 4 * 1024 * 1024;
export const MAX_JSONL_LINES = 5000;
export const MAX_RECEIPTS = 500;
export const MAX_OPEN_PRS = 50;
export const GH_CONCURRENCY = 4;
/** At most this many story pull requests are looked up for a merge per read. */
export const MAX_MERGED_PR_READS = 30;
/** How long one `gh` call may take before it counts as failed. */
export const GH_TIMEOUT_MS = 30_000;
/** How long the CPU is sampled to tell how busy the machine is. */
export const CPU_SAMPLE_MS = 1000;

/** An error whose message is fixed text, safe to show on the board. */
export class SourceError extends Error {}
/** A short reason that never carries file names, JSON text or schema detail. */
export function reason(error: unknown, fallback = "collection failed"): string {
  if (error instanceof SourceError) return error.message;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^[A-Z][A-Z0-9_]{1,30}$/.test(code))
    return code;
  if (error instanceof SyntaxError) return "invalid JSON";
  if (error instanceof z.ZodError) return "invalid content";
  return fallback;
}
const run = promisify(execFile);
const sha = /^[a-fA-F0-9]{7,40}$/;
const text = z.string();
const timestamp = text.refine(
  (v) => Number.isFinite(Date.parse(v)),
  "Invalid timestamp",
);
/** The deepest nesting accepted in a free-form log field. */
export const MAX_JSON_DEPTH = 32;
/** True when no array or object in the value nests deeper than `MAX_JSON_DEPTH`. */
export function withinDepth(value: unknown): boolean {
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length) {
    const [current, depth] = stack.pop()!;
    if (!current || typeof current !== "object") continue;
    if (depth >= MAX_JSON_DEPTH) return false;
    for (const entry of Object.values(current)) stack.push([entry, depth + 1]);
  }
  return true;
}
/** Free-form entries, bounded in count and nesting so later walks stay shallow. */
const freeForm = z
  .array(z.unknown())
  .max(5000)
  .refine(withinDepth, "Nested too deeply");
const item = z.object({
  // A missing id is flagged by the evaluator, not a reason to drop the roadmap.
  id: text.default(""),
  name: text,
  weight: z.number().positive(),
  progress: z.number().min(0).max(100),
  evidence: text.optional(),
  note: text.optional(),
  after: z.array(text.min(1).max(64)).max(50).optional(),
  owner: z.boolean().optional(),
});
const roadmapSchema = z.object({
  updated: timestamp,
  milestones: z
    .array(
      z.object({
        id: text,
        name: text,
        target: text.regex(/^\d{4}-\d{2}-\d{2}$/),
        items: z.array(item).max(1000),
      }),
    )
    .max(200),
});
const schemas = {
  jobs: z.object({
    id: text.min(1),
    label: text,
    engine: text,
    provider: text,
    model: text,
    state: z.enum([
      "starting",
      "running",
      "auditing",
      "done",
      "killed",
      "failed",
    ]),
    verdict: z.enum(["CLEAN", "REVIEW", "REJECT"]).optional(),
    exit: z.number().int().optional(),
    started: timestamp,
    elapsed_s: z.number().nonnegative().optional(),
    idle_s: z.number().nonnegative().optional(),
    cwd: text.optional(),
    roadmap_item: text.optional(),
    story: text.max(64).optional(),
    effort: text.max(32).optional(),
    flags: z
      .array(z.object({ level: text, code: text, detail: text }))
      .max(200)
      .optional(),
    commits: z.array(text).max(5000).optional(),
    timeLimited: z.boolean().optional(),
    role: text.max(32).optional(),
    summary: text.max(500).optional(),
    resultSummary: text.max(2000).optional(),
    reviews: text.max(64).optional(),
    limitSeconds: z.number().positive().optional(),
    lastEventAt: timestamp.optional(),
    lastNote: text.max(300).optional(),
    base: text.max(64).optional(),
    startHead: text.max(64).optional(),
    startBranch: text.max(256).optional(),
    worktree: text.max(1024).optional(),
    noCwd: text.max(1000).optional(),
    pid: z.number().int().positive().optional(),
    finishedAt: timestamp.optional(),
  }),
  dispositions: z.object({
    id: text,
    disposition: z.enum(["ACCEPT", "FIX", "REDO", "NO-WORK"]),
    evidence: text,
    break: text.max(2000).optional(),
    noBreak: text.max(2000).optional(),
    at: timestamp,
  }),
  lessons: z.object({
    n: z.number().int().positive(),
    mistake: text,
    rule: text,
    at: timestamp,
    check: text.max(64).optional(),
  }),
  reviews: z.object({
    at: timestamp,
    score: z.number().optional(),
    findings: freeForm,
    lessons: freeForm,
  }),
  decisions: z.object({
    at: timestamp,
    id: text,
    decision: text,
    basis: text,
    by: text,
    holdsPr: z.number().int().positive().optional(),
    kind: text.max(32).optional(),
    story: text.max(64).optional(),
    pr: z.number().int().positive().optional(),
    verdict: z.enum(["approve", "request-changes"]).optional(),
    job: text.max(64).optional(),
    under: z.number().int().positive().optional(),
    reason: text.max(2000).optional(),
  }),
};
const checkLogSchema = z.object({
  check: text.min(1).max(64),
  status: z.enum(["green", "red", "accepted", "not-set-up"]),
  at: timestamp,
});
const scoreHistorySchema = z.object({
  at: timestamp,
  share: z.number().finite().min(0).max(100),
});
const acceptedLogSchema = z.object({
  check: z.enum(CHECK_IDS),
  // Validated where acceptances are read, so a bad entry is reported.
  reason: z.string(),
  until: z.string(),
  at: z.string().optional(),
});
const judgementLogSchema = z.object({
  at: timestamp,
  ok: z.boolean(),
  anomalies: z.number().int().nonnegative(),
  error: text.max(500).optional(),
  unparsed: z.number().int().nonnegative().optional(),
});
const slug = text.regex(ITEM_ID);
const repoPath = text
  .min(1)
  .max(300)
  .refine(
    (v) =>
      !/[\\\0:]/.test(v) &&
      !v.startsWith("/") &&
      v.split("/").every((p) => p !== ".." && p !== "." && p !== ""),
    "Expected a relative path without traversal",
  );
const unique = (values: string[]) => new Set(values).size === values.length;
const storiesSchema = z
  .object({
    stories: z
      .array(
        z
          .object({
            id: slug,
            title: text.min(1).max(200),
            item: text.min(1).max(64),
            kind: text.max(32).optional(),
            why: text.max(2000).optional(),
            spec: repoPath.optional(),
            noSpec: text.trim().min(1).max(200).optional(),
            pr: z.number().int().positive().optional(),
            research: z.boolean().optional(),
          })
          .strict(),
      )
      .max(500)
      .refine((all) => unique(all.map((entry) => entry.id)), "Duplicate id"),
  })
  .strict();
/** The one parser for the stories file; collection and `mission review` share it. */
export function parseStories(raw: string): Story[] {
  return storiesSchema.parse(JSON.parse(raw)).stories;
}
const architectureSchema = z
  .object({
    bands: z
      .array(text.min(1).max(64))
      .max(20)
      .refine(unique, "Duplicate band"),
    boxes: z
      .array(
        z
          .object({
            id: slug,
            title: text.min(1).max(100),
            subtitle: text.max(200).optional(),
            band: text.min(1).max(64),
            items: z.array(text.min(1).max(64)).max(50),
            kind: z.enum(["people", "system"]).optional(),
            role: z.enum(ROLE_IDS).optional(),
            live: z
              .object({ check: z.enum(CHECK_IDS) })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .max(100)
      .refine((all) => unique(all.map((entry) => entry.id)), "Duplicate id"),
    arrows: z
      .array(
        z
          .object({
            from: text.min(1).max(64),
            to: text.min(1).max(64),
            label: text.max(100).optional(),
          })
          .strict(),
      )
      .max(300),
  })
  .strict();
const launchSchema = z
  .object({
    name: text.min(1).max(100),
    target: text.regex(/^\d{4}-\d{2}-\d{2}$/),
    definition: z
      .array(
        z
          .object({
            id: slug,
            text: text.min(1).max(300),
            items: z.array(text.min(1).max(64)).max(50).optional(),
            checks: z.array(text.min(1).max(64)).max(50).optional(),
          })
          .strict(),
      )
      .max(50),
  })
  .strict()
  .refine(
    (launch) =>
      new Set(launch.definition.map((line) => line.id)).size ===
      launch.definition.length,
    "Duplicate definition id",
  );
const receiptSchema = z.object({
  commit: text.regex(sha),
  item: text.optional(),
  command: text,
  exit: z.number().int(),
  resultLine: text,
  at: timestamp,
});

export function localTimestamp(date = new Date()): string {
  if (!Number.isFinite(date.getTime()))
    throw new Error("Invalid observation clock");
  const offset = -date.getTimezoneOffset();
  const pad = (v: number, n = 2) => String(v).padStart(n, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${offset < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

export async function checkedPath(root: string, file: string): Promise<string> {
  if (
    !file ||
    path.isAbsolute(file) ||
    /[\\\0:]/.test(file) ||
    /(^|\/)\.env|secret|credential|\.pem$|\.key$/i.test(file) ||
    file.split("/").some((p) => !p || p === "." || p === "..")
  )
    throw new SourceError("Unsafe or secret mission evidence path");
  // The project root is the operator's choice and may sit behind a system
  // symlink (macOS /tmp and /var). Only entries below it must not be links.
  let current = await realpath(root);
  for (const part of file.split("/")) {
    current = path.join(current, part);
    if ((await lstat(current)).isSymbolicLink())
      throw new SourceError("Symlink evidence paths are refused");
  }
  return current;
}

/** Bounded descriptor reads, with parent and final-entry symlink checks. */
export async function safeRead(
  root: string,
  file: string,
  options: { tail?: boolean } = {},
): Promise<string | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const target = await checkedPath(root, file);
    handle = await open(
      target,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = await handle.stat();
    if (!info.isFile())
      throw new SourceError("Evidence must be a regular file");
    await checkedPath(root, file);
    const entry = await lstat(target);
    if (entry.ino !== info.ino || entry.dev !== info.dev)
      throw new SourceError("Evidence changed while opening");
    if (!options.tail && info.size > MAX_READ_BYTES)
      throw new SourceError("Mission evidence exceeds 4 MiB");
    const start = options.tail ? Math.max(0, info.size - MAX_READ_BYTES) : 0;
    const buffer = Buffer.alloc(Math.min(MAX_READ_BYTES, info.size));
    let count = 0;
    while (count < buffer.length) {
      const { bytesRead } = await handle.read(
        buffer,
        count,
        buffer.length - count,
        start + count,
      );
      if (!bytesRead) break;
      count += bytesRead;
    }
    let value = buffer.subarray(0, count).toString("utf8");
    if (start > 0) {
      const newline = value.indexOf("\n");
      value = newline < 0 ? "" : value.slice(newline + 1);
    }
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  } finally {
    await handle?.close();
  }
}

/** The longest line read from a streamed log; a longer one is skipped and counted as malformed. */
const MAX_STREAM_LINE = 64 * 1024;

/**
 * A log read line by line with the same checks as `safeRead` and constant
 * memory; null when the file is missing. A file over `maxBytes` throws an
 * `AnomalyBoundError`. A line over 64 KiB comes through as an empty-shaped
 * marker (`"\0"`) that no schema accepts.
 */
export async function streamLines(
  root: string,
  file: string,
  maxBytes: number,
): Promise<AsyncGenerator<string> | null> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const target = await checkedPath(root, file);
    handle = await open(
      target,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = await handle.stat();
    if (!info.isFile())
      throw new SourceError("Evidence must be a regular file");
    const entry = await lstat(target);
    if (entry.ino !== info.ino || entry.dev !== info.dev)
      throw new SourceError("Evidence changed while opening");
    if (info.size > maxBytes)
      throw new AnomalyBoundError(ANOMALY_LOG_TOO_LARGE);
  } catch (error) {
    await handle?.close();
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  const opened = handle;
  // Reads stop at the size seen when the file was opened: bytes appended
  // later belong to the next generation, which the caller's re-stat detects.
  const limit = (await opened.stat()).size;
  return (async function* () {
    try {
      const buffer = Buffer.alloc(64 * 1024);
      let position = 0;
      let line = "";
      let overlong = false;
      for (;;) {
        if (position >= limit) break;
        const { bytesRead } = await opened.read(
          buffer,
          0,
          Math.min(buffer.length, limit - position),
          position,
        );
        if (!bytesRead) break;
        position += bytesRead;
        if (position > maxBytes)
          throw new AnomalyBoundError(ANOMALY_LOG_TOO_LARGE);
        const chunk = buffer.toString("latin1", 0, bytesRead);
        let from = 0;
        for (;;) {
          const end = chunk.indexOf("\n", from);
          const piece = chunk.slice(from, end < 0 ? undefined : end);
          if (!overlong) line += piece;
          if (line.length > MAX_STREAM_LINE) {
            overlong = true;
            line = "";
          }
          if (end < 0) break;
          yield overlong ? "\0" : Buffer.from(line, "latin1").toString("utf8");
          line = "";
          overlong = false;
          from = end + 1;
        }
      }
      if (line || overlong)
        yield overlong ? "\0" : Buffer.from(line, "latin1").toString("utf8");
    } finally {
      await opened.close();
    }
  })();
}

/** The identity of a log file as it is now, or null when it is not there. */
export async function logIdentity(
  root: string,
  file: string,
): Promise<{ dev: number; ino: number; size: number; mtimeMs: number } | null> {
  try {
    const info = await lstat(await checkedPath(root, file));
    return {
      dev: info.dev,
      ino: info.ino,
      size: info.size,
      mtimeMs: info.mtimeMs,
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** Secrets and addresses only; the evaluator replaces real paths at the board boundary. */
function sanitize(value: unknown): unknown {
  if (typeof value === "string")
    return redact(value).replace(
      /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi,
      "[EMAIL]",
    );
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === "object") {
    const clean = Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        redact(k),
        /^(password|secret|token|apiKey|privateKey|authorization)$/i.test(k)
          ? "[REDACTED]"
          : sanitize(v),
      ]),
    );
    return Object.getPrototypeOf(value) === null
      ? Object.setPrototypeOf(clean, null)
      : clean;
  }
  return value;
}
/** The exit status reported for a call that ran out of time. */
export const TIMED_OUT = 124;
export async function runTool(
  root: string,
  program: string,
  args: string[],
  timeoutMs = 10000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  // git never goes through here: it has its own neutralised wrapper.
  if (path.basename(program).replace(/\.exe$/i, "") === GIT_PROGRAM)
    return runGit(args, {
      cwd: root,
      timeoutMs,
      maxBuffer: MAX_READ_BYTES,
    }).then((result) => ({
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
    }));
  try {
    const result = await run(program, args, {
      cwd: root,
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: MAX_READ_BYTES,
      env: {
        ...process.env,
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        GH_PROMPT_DISABLED: "1",
      },
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const e = error as {
      code?: number;
      stdout?: string;
      stderr?: string;
      killed?: boolean;
    };
    return {
      code: e.killed ? TIMED_OUT : typeof e.code === "number" ? e.code : 127,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
    };
  }
}
const command = runTool;
/** `ps` elapsed time, [[dd-]hh:]mm:ss, in seconds. */
export function etimeSeconds(value: string): number | undefined {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(value);
  if (!m) return undefined;
  return (
    Number(m[1] ?? 0) * 86400 +
    Number(m[2] ?? 0) * 3600 +
    Number(m[3]) * 60 +
    Number(m[4])
  );
}
async function processList(
  root: string,
  platform: NodeJS.Platform,
): Promise<ProcessInfo[]> {
  if (!canInspectProcesses(platform))
    throw new NotAvailableError(PROCESSES_UNAVAILABLE);
  const result = await command(root, "ps", [
    "-axo",
    "pid=,ppid=,pcpu=,etime=,args=",
  ]);
  if (result.code) throw new SourceError("Process list unavailable");
  const rows: ProcessInfo[] = result.stdout.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!m) return [];
    const argv = m[5]!.split(/\s+/).slice(0, 32);
    return [
      {
        pid: Number(m[1]),
        ppid: Number(m[2]),
        ...(etimeSeconds(m[4]!) !== undefined
          ? { ageSeconds: etimeSeconds(m[4]!)! }
          : {}),
        cpuPercent: Number(m[3]),
        command: path.basename(argv[0]!),
        argv,
      },
    ];
  });
  if (process.platform === "darwin") {
    const result = await command(root, "lsof", ["-a", "-d", "cwd", "-Fpn"]);
    if (result.code)
      throw new SourceError("Process working directories unavailable");
    const dirs = new Map<number, string>();
    let pid = 0;
    for (const line of result.stdout.split("\n")) {
      if (line.startsWith("p")) pid = Number(line.slice(1));
      else if (line.startsWith("n")) dirs.set(pid, line.slice(1));
    }
    for (const row of rows) row.cwd = dirs.get(row.pid);
  } else if (process.platform === "linux")
    await Promise.all(
      rows.map(async (row) => {
        try {
          row.cwd = await readlink(`/proc/${row.pid}/cwd`);
        } catch {
          /* exited or inaccessible */
        }
      }),
    );
  return rows;
}
export function defaultCollectors(
  root: string,
  platform: NodeJS.Platform = process.platform,
): Collectors {
  return {
    now: () => new Date(),
    git: (args) =>
      runGit(args, { cwd: root, timeoutMs: 10_000, maxBuffer: MAX_READ_BYTES }),
    gh: (args) => runTool(root, "gh", args, GH_TIMEOUT_MS),
    platform,
    processes: () => processList(root, platform),
    disk: async (p) => {
      const s = await statfs(p);
      return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
    },
    probeWatcher: (watched, port) => defaultEndpoint.probe(watched, port),
    cpuIdlePercent: async () => {
      const before = os.cpus();
      await setTimeout(CPU_SAMPLE_MS);
      const after = os.cpus();
      let idle = 0,
        total = 0;
      for (let i = 0; i < Math.min(before.length, after.length); i++) {
        const a = before[i]!.times,
          b = after[i]!.times;
        idle += b.idle - a.idle;
        total +=
          Object.values(b).reduce((s, v) => s + v, 0) -
          Object.values(a).reduce((s, v) => s + v, 0);
      }
      if (total <= 0) throw new SourceError("CPU idle unavailable");
      return (100 * idle) / total;
    },
  };
}

/**
 * `gh pr checks` has nothing to report right after a push: empty output, with
 * exit status 0 or 8, or 1 and the words "no checks reported". Any other
 * failure (authentication, network, a timeout) is not this.
 */
export function noChecksReported(result: {
  code: number;
  stdout: string;
  stderr?: string;
}): boolean {
  if (result.stdout.trim() !== "") return false;
  if (result.code === 0 || result.code === 8) return true;
  if (result.code !== 1) return false;
  return (
    result.stderr === undefined ||
    /no (?:required )?checks reported/i.test(result.stderr)
  );
}

/** How many commits a pull request's branch is behind main, when git knows the branch. */
async function behindCount(
  git: Collectors["git"],
  main: string | null,
  head: string | undefined,
  reportedBehind: boolean,
): Promise<number | undefined> {
  if (main && head && /^[A-Za-z0-9._/-]{1,100}$/.test(head) && head[0] !== "-")
    for (const ref of [`refs/remotes/origin/${head}`, `refs/heads/${head}`]) {
      const tip = await resolveBranchCommit(git, ref);
      if (!tip) continue;
      const count = await git([
        "rev-list",
        "--count",
        "--end-of-options",
        `${tip}..${main}`,
      ]);
      const value = Number(count.stdout.trim());
      if (count.code === 0 && Number.isInteger(value)) return value;
    }
  return reportedBehind ? 1 : undefined;
}

/** Results in input order, with at most `limit` calls running at once. */
async function mapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      out[index] = await fn(items[index]!);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, worker),
  );
  return out;
}
/**
 * The values of one trailer key in the commit message's final trailer block:
 * the last paragraph, when every line in it is `Key: value`. Keys ignore case,
 * surrounding whitespace is trimmed and ids must be exact slugs. A line like
 * this anywhere else in the body names nothing.
 */
export function trailerValues(message: string, key: string): string[] {
  const paragraphs = message
    .replace(/\r\n?/g, "\n")
    .trim()
    .split(/\n[ \t]*\n/);
  // The first paragraph is the subject and is never a trailer block.
  if (paragraphs.length < 2) return [];
  const pairs: [string, string][] = [];
  for (const line of paragraphs[paragraphs.length - 1]!.split("\n")) {
    const m = /^([A-Za-z][A-Za-z0-9-]*)[ \t]*:[ \t]*(\S.*)$/.exec(line.trim());
    if (!m) return [];
    pairs.push([m[1]!.toLowerCase(), m[2]!.trim()]);
  }
  return [
    ...new Set(
      pairs.flatMap(([k, v]) =>
        k === key.toLowerCase() && ITEM_ID.test(v) ? [v] : [],
      ),
    ),
  ];
}
/** Item ids named by `Roadmap: <id>` trailers in a commit message. */
export function roadmapTrailers(message: string): string[] {
  return trailerValues(message, "Roadmap");
}
/** Story ids named by `Story: <id>` trailers in a commit message. */
export function storyTrailers(message: string): string[] {
  return trailerValues(message, "Story");
}
const FULL_ID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i;
/**
 * Parse `git log -z --format=%H%x1f%cI%x1f%B`, newest first. A commit message
 * cannot contain NUL, so NUL frames the records; git's own id and date come
 * first and each record is split on its first two separators only, so
 * separator bytes inside a message can neither start a record nor change an id.
 */
export function parseTrailerIndex(output: string): TrailerEntry[] {
  const entries: TrailerEntry[] = [];
  for (const record of output.split("\0")) {
    const first = record.replace(/^\n+/, "");
    const one = first.indexOf("\x1f");
    const two = one < 0 ? -1 : first.indexOf("\x1f", one + 1);
    if (two < 0) continue;
    const id = first.slice(0, one);
    const date = first.slice(one + 1, two);
    if (!FULL_ID.test(id) || !Number.isFinite(Date.parse(date))) continue;
    const message = first.slice(two + 1);
    entries.push({
      sha: id.toLowerCase(),
      at: date,
      roadmap: roadmapTrailers(message),
      stories: storyTrailers(message),
    });
  }
  return entries;
}

/** Reads raw facts only; all state and scores belong to evaluate(). */
export async function collect(
  root: string,
  config: MissionConfig,
  collectors: Collectors = defaultCollectors(root),
): Promise<MissionSnapshot> {
  const at = localTimestamp(collectors.now());
  const real = await realpath(root).catch(() => path.resolve(root));
  const failed = new Set<SourceId>();
  const missing = new Set<SourceId>();
  const result: MissionSnapshot = {
    observedAt: at,
    roadmap: null,
    jobs: [],
    dispositions: [],
    lessons: [],
    answers: [],
    anomalies: [],
    reviews: [],
    decisions: [],
    receipts: Object.create(null) as Record<string, Receipt>,
    ancestors: {},
    derived: Object.create(null) as MissionSnapshot["derived"],
    trailers: {},
    stories: [],
    checkLog: [],
    watcher: { reply: null },
    acks: [],
    acceptedLog: [],
    judgementLog: [],
    architecture: null,
    specs: Object.create(null) as Record<string, boolean>,
    trailerIndex: [],
    tagsByCommit: Object.create(null) as Record<string, string[]>,
    mergedPrs: [],
    unknownCommits: [],
    missingSources: [],
    failureDetail: {},
    platform: collectors.platform ?? process.platform,
    projectRoot: real,
    failedSources: [],
    lastCommitAt: null,
    merges: [],
    batchCommits: [],
    prs: [],
    processes: [],
    disk: { freeBytes: 0, totalBytes: 0 },
    cpuIdlePercent: 0,
    malformedLines: 0,
    errors: [],
  };
  /** Record an error under a label; with a source, that source counts as unreadable. */
  const report = (label: string, error: unknown, source?: SourceId) => {
    if (source) {
      failed.add(source);
      result.failureDetail[source] = reason(error);
    }
    result.errors.push(`${label}: ${reason(error)}`);
  };
  const evidencePath = (name: string) => `${config.dir}/${name}`;
  const logs: {
    source: SourceId;
    key: "checkLog" | keyof typeof schemas;
    file: string;
    schema: z.ZodType;
  }[] = [
    ...(Object.keys(schemas) as (keyof typeof schemas)[]).map((key) => ({
      source: key as SourceId,
      key,
      file: config[key],
      schema: schemas[key] as z.ZodType,
    })),
    {
      source: "check-log",
      key: "checkLog",
      file: config.checkLog,
      schema: checkLogSchema,
    },
  ];
  await Promise.all(
    logs.map(async ({ source, key, file, schema }) => {
      try {
        const raw = await safeRead(root, evidencePath(file), { tail: true });
        if (raw === null) {
          // A required log that is not there is missing, never an empty log.
          missing.add(source);
          result.failureDetail[source] =
            `${file} is missing; run \`graph-engine mission init\``;
        }
        const values: unknown[] = [];
        for (const line of (raw ?? "")
          .replace(/\r?\n$/, "")
          .split("\n")
          .slice(-MAX_JSONL_LINES)) {
          if (!line.trim()) continue;
          try {
            values.push({
              ...(schema.parse(JSON.parse(line)) as object),
              observedAt: at,
            });
          } catch {
            result.malformedLines++;
          }
        }
        Object.assign(result, { [key]: values });
      } catch (error) {
        report(source, error, source);
      }
    }),
  );
  // Anomalies and answers are reduced over their whole files, so an old
  // unanswered anomaly never falls out of view; past the bounds the source
  // fails closed rather than dropping one.
  try {
    const files = { anomalies: config.anomalies, answers: config.answers };
    const reduced = await reduceAnomalyLogs(
      async (which) => {
        const lines = await streamLines(
          root,
          evidencePath(files[which]),
          MAX_ANOMALY_LOG_BYTES,
        );
        if (!lines) {
          // A required log that is not there is missing, never an empty log.
          missing.add(which);
          result.failureDetail[which] =
            `${files[which]} is missing; run \`graph-engine mission init\``;
        }
        return lines;
      },
      (which) => logIdentity(root, evidencePath(files[which])),
    );
    result.anomalies = reduced.anomalies.map((anomaly) => ({
      ...anomaly,
      observedAt: at,
    }));
    result.answers = reduced.answers.map((answer) => ({
      ...answer,
      observedAt: at,
    }));
    result.acks = reduced.acks.map((answer) => ({
      ...answer,
      observedAt: at,
    }));
    result.malformedLines += reduced.malformed;
  } catch (error) {
    if (error instanceof AnomalyBoundError)
      report("anomalies", new SourceError(error.message), "anomalies");
    else if (error instanceof AnomalyLogError)
      report(error.which, error.failure, error.which);
    else report("anomalies", error, "anomalies");
  }
  // Optional logs: a missing file is simply empty, never a missing source.
  for (const [key, file, schema] of [
    ["acceptedLog", ACCEPTED_LOG, acceptedLogSchema],
    ["judgementLog", JUDGEMENT_LOG, judgementLogSchema],
    ["scoreHistory", SCORE_HISTORY_LOG, scoreHistorySchema],
  ] as const)
    try {
      const raw = await safeRead(root, evidencePath(file), { tail: true });
      const values: unknown[] = [];
      for (const line of (raw ?? "").split("\n").slice(-MAX_JSONL_LINES)) {
        if (!line.trim()) continue;
        try {
          values.push({
            ...(schema.parse(JSON.parse(line)) as object),
            observedAt: at,
          });
        } catch {
          result.malformedLines++;
        }
      }
      Object.assign(result, { [key]: values });
    } catch (error) {
      report(file, error);
    }
  try {
    result.watcher = {
      reply: await collectors.probeWatcher(real, config.watchPort),
    };
  } catch (error) {
    report("watcher endpoint", error);
  }
  result.jobs = [...new Map(result.jobs.map((j) => [j.id, j])).values()];
  try {
    result.jobActivity = await observeJobs(result.jobs, collectors.git, (d) =>
      localTimestamp(d),
    );
  } catch (error) {
    report("job activity", error);
  }
  try {
    const raw = await safeRead(root, evidencePath(config.roadmap));
    if (raw === null) {
      // The roadmap is required: absent, it is a missing source, not a clean one.
      missing.add("roadmap");
      result.failureDetail.roadmap = `${config.roadmap} is missing`;
    } else {
      const json: unknown = JSON.parse(raw);
      result.roadmap = {
        ...roadmapSchema.parse(json),
        observedAt: at,
      };
      const rawLaunch = (json as { launch?: unknown } | null)?.launch;
      if (rawLaunch !== undefined) {
        // An invalid launch is reported; it never hides the roadmap itself.
        const parsed = launchSchema.safeParse(rawLaunch);
        if (parsed.success) result.roadmap.launch = parsed.data;
        else report("roadmap launch", parsed.error, "roadmap");
      }
      for (const milestone of result.roadmap.milestones) {
        milestone.observedAt = at;
        for (const entry of milestone.items) entry.observedAt = at;
      }
    }
  } catch (error) {
    report("roadmap", error, "roadmap");
  }
  try {
    const raw = await safeRead(root, evidencePath(config.stories));
    if (raw !== null) result.stories = parseStories(raw);
  } catch (error) {
    report("stories", error, "stories");
  }
  try {
    const raw = await safeRead(root, evidencePath(config.architecture));
    if (raw !== null)
      result.architecture = architectureSchema.parse(JSON.parse(raw));
  } catch (error) {
    report("architecture", error, "architecture");
  }
  for (const entry of result.stories)
    if (entry.spec !== undefined)
      try {
        result.specs[entry.spec] = (
          await lstat(await checkedPath(root, entry.spec))
        ).isFile();
      } catch {
        result.specs[entry.spec] = false;
      }
  // Only receipts that roadmap items name are read, so the directory's size
  // and odd file names never matter.
  const referenced = [
    ...new Set(
      (result.roadmap?.milestones ?? []).flatMap((milestone) =>
        milestone.items.flatMap((entry) => {
          const ref = parseEvidence(entry.evidence);
          return ref?.kind === "receipt" ? [ref.ref] : [];
        }),
      ),
    ),
  ];
  if (referenced.length > MAX_RECEIPTS)
    result.errors.push(
      `receipts: ${referenced.length} referenced; only the first ${MAX_RECEIPTS} were read`,
    );
  for (const name of referenced.slice(0, MAX_RECEIPTS)) {
    try {
      const raw = await safeRead(
        root,
        evidencePath(`${config.receipts}/${name}`),
      );
      if (raw !== null)
        result.receipts[name] = {
          ...receiptSchema.parse(JSON.parse(raw)),
          observedAt: at,
        };
    } catch (error) {
      report(`receipt ${name}`, error);
    }
  }
  const git = async (args: string[]) => {
    const r = await collectors.git(args);
    if (r.code !== 0) throw new SourceError(`git ${args[0]} failed`);
    return r.stdout;
  };
  // Each configured branch resolves once, by exact ref, to a commit id; every
  // git call below reads that id, so no other ref can stand in for a branch.
  const mainCommit = await resolveBranchCommit(
    collectors.git,
    config.mainBranch,
  );
  const batchCommit = config.batchBranch
    ? await resolveBranchCommit(collectors.git, config.batchBranch)
    : null;
  if (mainCommit === null)
    report(
      "git",
      new SourceError(`branch ${config.mainBranch} was not found`),
      "git",
    );
  await Promise.all([
    (async () => {
      if (mainCommit === null) return;
      try {
        const output = await git([
          "log",
          "-1",
          "--format=%cI",
          "--end-of-options",
          mainCommit,
          "--",
        ]);
        const date = output.trim();
        if (!Number.isFinite(Date.parse(date)))
          throw new SourceError("Invalid last commit timestamp");
        result.lastCommitAt = date;
      } catch (error) {
        report("git history", error, "git");
      }
    })(),
    (async () => {
      if (mainCommit === null) return;
      try {
        const output = await git([
          "log",
          // Main-line commits: a rebase or squash merge leaves no merge commit.
          "--first-parent",
          "-20",
          "--format=%H%x09%cI%x09%s",
          "--end-of-options",
          mainCommit,
          "--",
        ]);
        result.merges = output.split("\n").flatMap((line) => {
          const [id, date, ...subject] = line.split("\t");
          return id && sha.test(id) && date && Number.isFinite(Date.parse(date))
            ? [
                {
                  kind: "merge",
                  at: date,
                  detail: `${id} ${subject.join("\t")}`,
                  observedAt: at,
                },
              ]
            : [];
        });
      } catch (error) {
        report("git merges", error, "git");
      }
    })(),
    (async () => {
      if (mainCommit === null) return;
      try {
        // One call over main builds the Roadmap and Story trailer index.
        result.trailerIndex = parseTrailerIndex(
          await git([
            "log",
            "-z",
            "-n",
            "2000",
            "--format=%H%x1f%cI%x1f%B",
            "--end-of-options",
            mainCommit,
            "--",
          ]),
        );
      } catch (error) {
        report("git trailers", error, "git");
      }
    })(),
    (async () => {
      if (!config.batchBranch || mainCommit === null) return;
      try {
        if (batchCommit === null)
          throw new SourceError(`branch ${config.batchBranch} was not found`);
        const output = await git([
          "log",
          "--format=%H%x09%s",
          "--end-of-options",
          `${mainCommit}..${batchCommit}`,
          "--",
        ]);
        result.batchCommits = output.split("\n").flatMap((line) => {
          const [id, ...subject] = line.split("\t");
          return id && sha.test(id)
            ? [{ sha: id, subject: subject.join("\t"), observedAt: at }]
            : [];
        });
      } catch (error) {
        report("git batch", error, "git");
      }
    })(),
    (async () => {
      try {
        result.processes = (await collectors.processes()).map((p) => ({
          ...p,
          observedAt: at,
        }));
      } catch (error) {
        // ps and lsof do not exist on Windows: say so, and do not fail the source.
        if (error instanceof NotAvailableError)
          result.processesUnavailable = error.message;
        else report("processes", error, "processes");
      }
    })(),
    (async () => {
      try {
        result.disk = await collectors.disk(root);
      } catch (error) {
        report("disk", error, "disk");
      }
    })(),
    (async () => {
      try {
        result.cpuIdlePercent = await collectors.cpuIdlePercent();
      } catch (error) {
        report("CPU idle", error, "cpu");
      }
    })(),
    (async () => {
      if (!config.github) return;
      try {
        const listing = await collectors.gh([
          "pr",
          "list",
          "--state",
          "open",
          "--limit",
          String(MAX_OPEN_PRS),
          "--json",
          "number,title,createdAt,headRefName,mergeStateStatus",
        ]);
        if (listing.code) throw new SourceError("gh unavailable");
        const prs = z
          .array(
            z.object({
              number: z.number().int().positive(),
              title: z.string().max(300).optional(),
              createdAt: text.max(40).optional(),
              headRefName: text.max(200).optional(),
              mergeStateStatus: text.max(40).optional(),
            }),
          )
          .max(500)
          .parse(JSON.parse(listing.stdout))
          .slice(0, MAX_OPEN_PRS);
        result.prs = await mapLimit(prs, GH_CONCURRENCY, async (pr) => {
          const checks = await collectors.gh([
            "pr",
            "checks",
            String(pr.number),
            "--required",
            "--json",
            "name,state,completedAt",
          ]);
          const none = noChecksReported(checks);
          if (!none && ![0, 1, 8].includes(checks.code))
            throw new SourceError("gh checks unavailable");
          const { mergeStateStatus, headRefName, ...rest } = pr;
          const behind = await behindCount(
            collectors.git,
            mainCommit,
            headRefName,
            mergeStateStatus === "BEHIND",
          );
          return {
            ...rest,
            ...(headRefName ? { headRef: headRefName } : {}),
            ...(behind !== undefined ? { behind } : {}),
            // Right after a push no check is reported yet: zero checks, pending.
            requiredChecks: none
              ? []
              : z
                  .array(
                    z.object({
                      name: text.max(200).optional(),
                      state: text,
                      completedAt: text,
                    }),
                  )
                  .max(200)
                  .parse(JSON.parse(checks.stdout)),
            observedAt: at,
          };
        });
      } catch (error) {
        failed.add("github");
        result.githubError = reason(error, "GitHub unavailable");
        result.failureDetail.github = result.githubError;
      }
    })(),
  ]);
  // A story's pull request that GitHub reports merged, with its merge commit
  // confirmed on main by git, closes the checks and merge stages. Bounded, and
  // read once per pull request per read.
  if (config.github && mainCommit !== null && !failed.has("github")) {
    const open = new Set(result.prs.map((entry) => entry.number));
    const wanted = [
      ...new Set(
        result.stories.flatMap((entry) =>
          entry.pr !== undefined && !open.has(entry.pr) ? [entry.pr] : [],
        ),
      ),
    ];
    if (wanted.length > MAX_MERGED_PR_READS)
      result.errors.push(
        `github: ${wanted.length} story pull requests; only the first ${MAX_MERGED_PR_READS} were read`,
      );
    const seen = new Map<number, { sha: string; at: string } | null>();
    for (const number of wanted.slice(0, MAX_MERGED_PR_READS)) {
      if (seen.has(number)) continue;
      try {
        const view = await collectors.gh([
          "pr",
          "view",
          String(number),
          "--json",
          "state,mergeCommit,mergedAt",
        ]);
        if (view.code !== 0) throw new SourceError("gh pr view failed");
        const parsed = z
          .object({
            state: text,
            mergeCommit: z.object({ oid: text }).nullable().optional(),
            mergedAt: text.nullable().optional(),
          })
          .parse(JSON.parse(view.stdout));
        const oid = parsed.mergeCommit?.oid ?? "";
        let landed: { sha: string; at: string } | null = null;
        if (parsed.state === "MERGED" && FULL_ID.test(oid)) {
          const ancestry = await collectors.git([
            "merge-base",
            "--is-ancestor",
            oid,
            mainCommit,
          ]);
          if (![0, 1].includes(ancestry.code))
            throw new SourceError("git ancestry failed");
          if (ancestry.code === 0)
            landed = {
              sha: oid.toLowerCase(),
              at: parsed.mergedAt ?? result.observedAt,
            };
        }
        seen.set(number, landed);
        if (landed) result.mergedPrs!.push({ number, ...landed });
      } catch (error) {
        seen.set(number, null);
        result.errors.push(
          `github: pull request #${number}: ${reason(error, "unreadable")}`,
        );
      }
    }
  }
  try {
    const derived = await readDerived(
      (result.roadmap?.milestones ?? []).flatMap((milestone) =>
        milestone.items.flatMap((entry) =>
          entry.evidence ? [entry.evidence] : [],
        ),
      ),
      {
        mainBranch: config.mainBranch,
        mainCommit,
        specsDir: config.specsDir,
        git: (args) => collectors.git(args),
      },
    );
    result.derived = derived.facts;
    for (const message of derived.errors) result.errors.push(message);
  } catch (error) {
    report("derived evidence", error, "git");
  }
  const commits = new Set<string>();
  for (const milestone of result.roadmap?.milestones ?? [])
    for (const entry of milestone.items) {
      const m =
        /^(?:commit:([a-fA-F0-9]{7,40})|pr:#[1-9][0-9]*@([a-fA-F0-9]{7,40}))$/.exec(
          entry.evidence ?? "",
        );
      if (m) commits.add(m[1] ?? m[2]!);
    }
  for (const receipt of Object.values(result.receipts) as Receipt[])
    commits.add(receipt.commit);
  const index = result.trailerIndex;
  for (const commit of mainCommit === null ? [] : commits) {
    try {
      // Only a full-length id skips resolution; an abbreviation always goes
      // through git, so one that git calls ambiguous or unknown proves nothing.
      let full = commit.toLowerCase();
      if (!FULL_ID.test(commit)) {
        const parsed = await collectors.git([
          "rev-parse",
          "--verify",
          "--end-of-options",
          `${commit}^{commit}`,
        ]);
        full = parsed.stdout.trim().toLowerCase();
        if (parsed.code !== 0 || !FULL_ID.test(full)) {
          result.ancestors[commit] = false;
          result.unknownCommits.push(commit);
          continue;
        }
      }
      const indexed = index.find((entry) => entry.sha === full);
      if (indexed) {
        result.ancestors[commit] = true;
        result.trailers[commit] = indexed.roadmap;
        continue;
      }
      if (FULL_ID.test(commit)) {
        const parsed = await collectors.git([
          "rev-parse",
          "--verify",
          "--end-of-options",
          `${commit}^{commit}`,
        ]);
        if (parsed.code !== 0 || !FULL_ID.test(parsed.stdout.trim())) {
          result.ancestors[commit] = false;
          result.unknownCommits.push(commit);
          continue;
        }
      }
      const ancestry = await collectors.git([
        "merge-base",
        "--is-ancestor",
        full,
        mainCommit!,
      ]);
      // 1 is "not an ancestor". Anything else is git itself not working.
      if (![0, 1].includes(ancestry.code))
        throw new SourceError("git ancestry failed");
      result.ancestors[commit] = ancestry.code === 0;
      if (ancestry.code === 0) {
        const message = await git([
          "show",
          "-s",
          "--format=%B",
          "--end-of-options",
          full,
        ]);
        result.trailers[commit] = roadmapTrailers(message);
      }
    } catch (error) {
      result.ancestors[commit] = false;
      report("git ancestry", error, "git");
    }
  }
  const storyCommits = new Set([
    ...result.stories.flatMap((entry) => {
      const found = index.find((e) => e.stories.includes(entry.id));
      return found ? [found.sha] : [];
    }),
    ...(result.mergedPrs ?? []).map((entry) => entry.sha),
  ]);
  for (const commit of mainCommit === null ? [] : storyCommits)
    try {
      // Only tags on main count: a tag that merely contains the commit does not.
      const output = await git([
        "tag",
        "--contains",
        commit,
        "--merged",
        mainCommit!,
      ]);
      result.tagsByCommit[commit] = output
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => /^[A-Za-z0-9._/+-]{1,100}$/.test(line))
        .slice(0, 20);
    } catch (error) {
      report("git tags", error, "git");
    }
  result.missingSources = [...missing];
  result.failedSources = [...failed];
  return sanitize(result) as MissionSnapshot;
}
