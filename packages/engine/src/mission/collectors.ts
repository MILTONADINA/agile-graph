import { constants } from "node:fs";
import {
  lstat,
  open,
  readdir,
  readlink,
  realpath,
  statfs,
} from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";
import os from "node:os";
import { setTimeout } from "node:timers/promises";
import { z } from "zod";
import { redact } from "../policy.js";
import type {
  Collectors,
  MissionConfig,
  MissionSnapshot,
  ProcessInfo,
  Receipt,
} from "./types.js";

export const MAX_READ_BYTES = 4 * 1024 * 1024;
export const MAX_JSONL_LINES = 5000;
const run = promisify(execFile);
const sha = /^[a-fA-F0-9]{7,40}$/;
const text = z.string();
const timestamp = text.refine(
  (v) => Number.isFinite(Date.parse(v)),
  "Invalid timestamp",
);
const item = z.object({
  name: text,
  weight: z.number().positive(),
  progress: z.number().min(0).max(100),
  evidence: text.optional(),
  note: text.optional(),
});
const roadmapSchema = z.object({
  updated: timestamp,
  milestones: z.array(
    z.object({
      id: text,
      name: text,
      target: text.regex(/^\d{4}-\d{2}-\d{2}$/),
      items: z.array(item),
    }),
  ),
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
    flags: z
      .array(z.object({ level: text, code: text, detail: text }))
      .optional(),
    commits: z.array(text).optional(),
    timeLimited: z.boolean().optional(),
  }),
  dispositions: z.object({
    id: text,
    disposition: z.enum(["ACCEPT", "FIX", "REDO", "NO-WORK"]),
    evidence: text,
    at: timestamp,
  }),
  lessons: z.object({
    n: z.number().int().positive(),
    mistake: text,
    rule: text,
    at: timestamp,
  }),
  answers: z.object({ anomaly: text, note: text, at: timestamp }),
  anomalies: z.object({
    id: text,
    class: z.enum(["orchestrator", "needs-owner"]),
    what: text,
    next: text,
    at: timestamp,
  }),
  reviews: z.object({
    at: timestamp,
    score: z.number().optional(),
    findings: z.array(z.unknown()),
    lessons: z.array(z.unknown()),
  }),
  decisions: z.object({
    at: timestamp,
    id: text,
    decision: text,
    basis: text,
    by: text,
    holdsPr: z.number().int().positive().optional(),
  }),
};
const receiptSchema = z.object({
  commit: text.regex(sha),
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
    throw new Error("Unsafe or secret mission evidence path");
  // The project root is the operator's choice and may sit behind a system
  // symlink (macOS /tmp and /var). Only entries below it must not be links.
  let current = await realpath(root);
  for (const part of file.split("/")) {
    current = path.join(current, part);
    if ((await lstat(current)).isSymbolicLink())
      throw new Error("Symlink evidence paths are refused");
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
    if (!info.isFile()) throw new Error("Evidence must be a regular file");
    await checkedPath(root, file);
    const entry = await lstat(target);
    if (entry.ino !== info.ino || entry.dev !== info.dev)
      throw new Error("Evidence changed while opening");
    if (!options.tail && info.size > MAX_READ_BYTES)
      throw new Error("Mission evidence exceeds 4 MiB");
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

function sanitize(value: unknown): unknown {
  if (typeof value === "string")
    return redact(value)
      .replace(/\/(?:Users|home)\/[^/\s"']+/g, "[HOME]")
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[EMAIL]");
  if (Array.isArray(value)) return value.map(sanitize);
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [
        redact(k),
        /^(password|secret|token|apiKey|privateKey|authorization)$/i.test(k)
          ? "[REDACTED]"
          : sanitize(v),
      ]),
    );
  return value;
}
async function command(
  root: string,
  program: string,
  args: string[],
): Promise<{ code: number; stdout: string }> {
  try {
    const result = await run(program, args, {
      cwd: root,
      encoding: "utf8",
      timeout: 10000,
      maxBuffer: MAX_READ_BYTES,
      env: {
        ...process.env,
        GIT_OPTIONAL_LOCKS: "0",
        GIT_TERMINAL_PROMPT: "0",
        GH_PROMPT_DISABLED: "1",
      },
    });
    return { code: 0, stdout: result.stdout };
  } catch (error) {
    const e = error as { code?: number; stdout?: string };
    return {
      code: typeof e.code === "number" ? e.code : 127,
      stdout: e.stdout ?? "",
    };
  }
}
async function processList(root: string): Promise<ProcessInfo[]> {
  const result = await command(root, "ps", ["-axo", "pid=,pcpu=,args="]);
  if (result.code) throw new Error("Process list unavailable");
  const rows: ProcessInfo[] = result.stdout.split("\n").flatMap((line) => {
    const m = /^\s*(\d+)\s+([\d.]+)\s+(.+)$/.exec(line);
    return m
      ? [
          {
            pid: Number(m[1]),
            cpuPercent: Number(m[2]),
            command: /\bmission\s+watch\b/.test(m[3]!)
              ? "graph-engine mission watch"
              : path.basename(m[3]!.split(/\s+/)[0]!),
          },
        ]
      : [];
  });
  if (process.platform === "darwin") {
    const result = await command(root, "lsof", ["-a", "-d", "cwd", "-Fpn"]);
    if (result.code) throw new Error("Process working directories unavailable");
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
export function defaultCollectors(root: string): Collectors {
  return {
    now: () => new Date(),
    git: (args) => command(root, "git", args),
    gh: (args) => command(root, "gh", args),
    processes: () => processList(root),
    disk: async (p) => {
      const s = await statfs(p);
      return { freeBytes: s.bavail * s.bsize, totalBytes: s.blocks * s.bsize };
    },
    cpuIdlePercent: async () => {
      const before = os.cpus();
      await setTimeout(100);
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
      if (total <= 0) throw new Error("CPU idle unavailable");
      return (100 * idle) / total;
    },
  };
}

/** Reads raw facts only; all state and scores belong to evaluate(). */
export async function collect(
  root: string,
  config: MissionConfig,
  collectors: Collectors = defaultCollectors(root),
): Promise<MissionSnapshot> {
  const at = localTimestamp(collectors.now());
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
    receipts: {},
    ancestors: {},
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
  const report = (name: string, error: unknown) => {
    result.errors.push(
      `${name}: ${error instanceof Error ? error.message : "collection failed"}`,
    );
  };
  const evidencePath = (name: string) => `${config.dir}/${name}`;
  await Promise.all(
    Object.entries(schemas).map(async ([key, schema]) => {
      try {
        const raw = await safeRead(
          root,
          evidencePath(config[key as keyof typeof schemas]),
          { tail: true },
        );
        const values: unknown[] = [];
        for (const line of (raw ?? "")
          .replace(/\r?\n$/, "")
          .split("\n")
          .slice(-MAX_JSONL_LINES)) {
          if (!line.trim()) continue;
          try {
            values.push({ ...schema.parse(JSON.parse(line)), observedAt: at });
          } catch {
            result.malformedLines++;
          }
        }
        Object.assign(result, { [key]: values });
      } catch (error) {
        report(key, error);
      }
    }),
  );
  result.jobs = [...new Map(result.jobs.map((j) => [j.id, j])).values()];
  try {
    const raw = await safeRead(root, evidencePath(config.roadmap));
    if (raw !== null) {
      result.roadmap = {
        ...roadmapSchema.parse(JSON.parse(raw)),
        observedAt: at,
      };
      for (const milestone of result.roadmap.milestones) {
        milestone.observedAt = at;
        for (const entry of milestone.items) entry.observedAt = at;
      }
    }
  } catch (error) {
    report("roadmap", error);
  }
  try {
    const directory = await checkedPath(root, evidencePath(config.receipts));
    const entries = await readdir(directory, { withFileTypes: true });
    for (const entry of entries) {
      if (
        !entry.isFile() ||
        !/^[A-Za-z0-9_.-]+$/.test(entry.name) ||
        entry.name.includes("..")
      )
        continue;
      try {
        const raw = await safeRead(
          root,
          evidencePath(`${config.receipts}/${entry.name}`),
        );
        if (raw !== null)
          result.receipts[entry.name] = {
            ...receiptSchema.parse(JSON.parse(raw)),
            observedAt: at,
          };
      } catch (error) {
        report("receipt", error);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT")
      report("receipts", error);
  }
  const git = async (args: string[]) => {
    const r = await collectors.git(args);
    if (r.code !== 0) throw new Error(`git ${args[0]} failed (${r.code})`);
    return r.stdout;
  };
  await Promise.all([
    (async () => {
      try {
        const output = await git([
          "log",
          "-1",
          "--format=%cI",
          config.mainBranch,
          "--",
        ]);
        const date = output.trim();
        if (!Number.isFinite(Date.parse(date)))
          throw new Error("Invalid last commit timestamp");
        result.lastCommitAt = date;
      } catch (error) {
        report("git history", error);
      }
    })(),
    (async () => {
      try {
        const output = await git([
          "log",
          // Main-line commits: a rebase or squash merge leaves no merge commit.
          "--first-parent",
          "-20",
          "--format=%H%x09%cI%x09%s",
          config.mainBranch,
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
        report("git merges", error);
      }
    })(),
    (async () => {
      if (!config.batchBranch) return;
      try {
        const output = await git([
          "log",
          "--format=%H%x09%s",
          `${config.mainBranch}..${config.batchBranch}`,
          "--",
        ]);
        result.batchCommits = output.split("\n").flatMap((line) => {
          const [id, ...subject] = line.split("\t");
          return id && sha.test(id)
            ? [{ sha: id, subject: subject.join("\t"), observedAt: at }]
            : [];
        });
      } catch (error) {
        report("git batch", error);
      }
    })(),
    (async () => {
      try {
        result.processes = (await collectors.processes()).map((p) => ({
          ...p,
          observedAt: at,
        }));
      } catch (error) {
        report("processes", error);
      }
    })(),
    (async () => {
      try {
        result.disk = await collectors.disk(root);
      } catch (error) {
        report("disk", error);
      }
    })(),
    (async () => {
      try {
        result.cpuIdlePercent = await collectors.cpuIdlePercent();
      } catch (error) {
        report("CPU idle", error);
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
          "1000",
          "--json",
          "number,title",
        ]);
        if (listing.code) throw new Error(`gh unavailable (${listing.code})`);
        const prs = z
          .array(
            z.object({
              number: z.number().int().positive(),
              title: z.string().max(300).optional(),
            }),
          )
          .parse(JSON.parse(listing.stdout));
        for (const pr of prs) {
          const checks = await collectors.gh([
            "pr",
            "checks",
            String(pr.number),
            "--required",
            "--json",
            "state,completedAt",
          ]);
          if (![0, 1, 8].includes(checks.code))
            throw new Error(`gh checks unavailable (${checks.code})`);
          result.prs.push({
            ...pr,
            requiredChecks: z
              .array(z.object({ state: text, completedAt: text }))
              .parse(JSON.parse(checks.stdout)),
            observedAt: at,
          });
        }
      } catch (error) {
        result.githubError =
          error instanceof Error ? error.message : "GitHub unavailable";
      }
    })(),
  ]);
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
  for (const commit of commits) {
    try {
      result.ancestors[commit] =
        (
          await collectors.git([
            "merge-base",
            "--is-ancestor",
            commit,
            config.mainBranch,
          ])
        ).code === 0;
    } catch (error) {
      result.ancestors[commit] = false;
      report("git ancestry", error);
    }
  }
  return sanitize(result) as MissionSnapshot;
}
