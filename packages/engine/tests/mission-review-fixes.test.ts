import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  registerMissionCommands,
  writeContextGuard,
} from "../src/mission/cli.js";
import { collect } from "../src/mission/collectors.js";
import { defaultConfig } from "../src/mission/config.js";
import { bindFailure, createEndpoint } from "../src/mission/endpoint.js";
import { evaluate } from "../src/mission/evaluate.js";
import { finishJob, startJob } from "../src/mission/job.js";
import {
  CHECK_IDS,
  type Collectors,
  type Job,
  type MissionSnapshot,
} from "../src/mission/types.js";
import { runWatch } from "../src/mission/watch.js";
import { readFileSync } from "node:fs";

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@e.x",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@e.x",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();
let base: string;
let root: string;
const config = defaultConfig();
const t0 = new Date("2026-12-03T10:00:00.000Z");
const collectors: Collectors = {
  now: () => t0,
  git: async () => ({ code: 0, stdout: "" }),
  gh: async () => ({ code: 0, stdout: "[]" }),
  processes: async () => [],
  disk: async () => ({ freeBytes: 90, totalBytes: 100 }),
  cpuIdlePercent: async () => 95,
  probeWatcher: async () => null,
};
const jobsLog = async () =>
  (await readFile(path.join(root, ".graph/mission/jobs.jsonl"), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((r) => JSON.parse(r) as Job);

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "mission-fixes-")));
  root = path.join(base, "p");
  await mkdir(path.join(root, ".graph/mission"), { recursive: true });
  for (const name of [
    "jobs",
    "dispositions",
    "decisions",
    "reviews",
    "lessons",
    "anomalies",
    "answers",
    "check-log",
  ])
    await writeFile(path.join(root, ".graph/mission", `${name}.jsonl`), "");
  await writeFile(
    path.join(root, ".graph/mission/stories.json"),
    JSON.stringify({ stories: [{ id: "s1", title: "T", item: "core" }] }),
  );
  git(root, "init", "-q", "-b", "main");
  await writeFile(path.join(root, "a"), "a");
  git(root, "add", "a");
  git(root, "commit", "-q", "-m", "init");
});
afterEach(() => rm(base, { recursive: true, force: true }));

const START = {
  role: "engineer",
  story: "s1",
  summary: "Build",
  engine: "e",
  provider: "p",
  model: "m",
  effort: "low",
};

describe("the audit never fails open", () => {
  it("a worktree that is gone at finish is AUDIT_INCOMPLETE, even with a typed commit", async () => {
    const tree = path.join(base, "wt");
    git(root, "worktree", "add", "-q", "-b", "work", tree);
    const id = await startJob(root, config, t0, { ...START, cwd: tree });
    await rm(tree, { recursive: true, force: true });
    const result = await finishJob(
      root,
      config,
      new Date(t0.getTime() + 5000),
      id,
      {
        exit: "0",
        summary: "done",
      },
    );
    expect(result.verdict).toBe("REVIEW");
    expect(result.flags.map((f) => f.code)).toContain("AUDIT_INCOMPLETE");
  });
  it("a directory that is no longer a repository is AUDIT_INCOMPLETE too", async () => {
    const tree = path.join(base, "wt2");
    git(root, "worktree", "add", "-q", "-b", "work2", tree);
    const id = await startJob(root, config, t0, { ...START, cwd: tree });
    await rm(tree, { recursive: true, force: true });
    await mkdir(tree);
    const result = await finishJob(root, config, t0, id, {
      exit: "0",
      summary: "x",
    });
    expect(result.flags.map((f) => f.code)).toContain("AUDIT_INCOMPLETE");
  });
});

const fixture = () =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/mission/healthy.json", import.meta.url),
      "utf8",
    ),
  ) as MissionSnapshot;
const now = new Date(2026, 11, 3, 12, 0, 0);
const ago = (h: number) =>
  new Date(now.getTime() - h * 3_600_000).toISOString();
const job = (patch: Partial<Job>): Job => ({
  id: "j1",
  label: "t",
  engine: "e",
  provider: "p",
  model: "model-a",
  state: "done",
  role: "engineer",
  story: "s1",
  started: ago(5),
  elapsed_s: 3600,
  commits: ["abc1234"],
  ...patch,
});

describe("review jobs are not build work", () => {
  const snap = () => {
    const s = fixture();
    s.observedAt = now.toISOString();
    s.stories = [{ id: "s1", title: "T", item: "next" }];
    return s;
  };
  it("a running reviewer job does not make the build stage active", () => {
    const s = snap();
    s.jobs = [
      job({}),
      job({
        id: "r",
        role: "reviewer",
        state: "running",
        model: "model-b",
        started: ago(0.1),
        cwd: undefined,
      }),
    ];
    const stages = evaluate(s, defaultConfig(), now).stories[0]!.stages;
    expect(stages.find((x) => x.stage === "build")!.state).toBe("done");
  });
  it("a later verifier job does not make the reviewer owe a review again", () => {
    const s = snap();
    s.jobs = [
      job({}),
      job({
        id: "v",
        role: "verifier",
        started: ago(1),
        elapsed_s: 60,
        commits: [],
      }),
    ];
    s.decisions = [
      {
        at: ago(2),
        id: "s1",
        decision: "approve",
        basis: "ok",
        by: "model-b",
        kind: "review",
        story: "s1",
        verdict: "approve",
      },
    ];
    const card = evaluate(s, defaultConfig(), now).roles.find(
      (r) => r.id === "reviewer",
    )!;
    expect(card.owes.count).toBe(0);
  });
});

describe("quiet-job covers a job that never beats", () => {
  it("a job still `starting` with no sign of life is quiet", () => {
    const s = fixture();
    s.jobs = [
      job({
        state: "starting",
        started: ago(1),
        lastEventAt: ago(1),
        cwd: "/toy/w",
        elapsed_s: undefined,
      }),
    ];
    s.jobActivity = { j1: { changedAt: null, paths: 0 } };
    expect(
      evaluate(s, defaultConfig(), new Date(s.observedAt)).checks.find(
        (c) => c.id === "quiet-job",
      )!.status,
    ).toBe("red");
  });
});

describe("the write guard refuses every new writing command from a worker", () => {
  it("job start, beat, finish and review-log write nothing when GRAPH_ENGINE_WORKER is set", async () => {
    const id = await startJob(root, config, t0, {
      ...START,
      noCwd: "no folder",
    });
    const before = await jobsLog();
    const guard = writeContextGuard({
      cwd: () => base,
      env: { GRAPH_ENGINE_WORKER: "1" },
    });
    const run = async (...args: string[]) => {
      const program = new Command().exitOverride();
      registerMissionCommands(program, collectors, guard);
      process.exitCode = 0;
      await program.parseAsync(["mission", ...args, "--root", root], {
        from: "user",
      });
      const code = process.exitCode;
      process.exitCode = 0;
      return code;
    };
    const quiet = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      expect(
        await run(
          "job",
          "start",
          "--role",
          "engineer",
          "--story",
          "s1",
          "--summary",
          "x",
          "--engine",
          "e",
          "--provider",
          "p",
          "--model",
          "m",
          "--effort",
          "low",
        ),
      ).toBe(2);
      expect(await run("job", "beat", id)).toBe(2);
      expect(
        await run("job", "finish", id, "--exit", "0", "--summary", "x"),
      ).toBe(2);
      expect(await run("review-log", "--finding", "a|b|c")).toBe(2);
    } finally {
      process.stderr.write = quiet;
    }
    expect(await jobsLog()).toEqual(before);
    await expect(
      readFile(path.join(root, ".graph/mission/reviews.jsonl"), "utf8"),
    ).resolves.toBe("");
  });
});

describe("a port that may not be bound", () => {
  it("only EADDRINUSE is busy, and EACCES is denied", () => {
    expect(bindFailure("EADDRINUSE")).toBe("busy");
    expect(bindFailure("EACCES")).toBe("denied");
    expect(bindFailure("EINVAL")).toBeUndefined();
  });
  it.skipIf(process.platform !== "linux" || process.getuid?.() === 0)(
    "a real privileged port reports denied",
    async () => {
      const keyDir = await mkdtemp(path.join(tmpdir(), "k-"));
      const endpoint = createEndpoint({ keyPath: path.join(keyDir, "k") });
      const result = await endpoint.listen(
        root,
        () => ({
          root,
          pid: 1,
          intervalSeconds: 60,
          lastPollAt: t0.toISOString(),
          judgement: false,
        }),
        80,
      );
      expect(result).toMatchObject({ held: false, reason: "denied", port: 80 });
      await rm(keyDir, { recursive: true, force: true });
    },
  );
});

describe("the check log does not grow for ever", () => {
  it("a noisy red check is logged until the streak can wake, then only on change", async () => {
    await writeFile(
      path.join(root, ".graph", "mission.json"),
      JSON.stringify({
        accepted: CHECK_IDS.filter((id) => id !== "cpu-idle").map((check) => ({
          check,
          reason: "t",
          at: "2026-12-03T00:00:00.000Z",
          until: "2026-12-10",
        })),
      }),
    );
    const keyDir = await mkdtemp(path.join(tmpdir(), "k-"));
    const endpoint = createEndpoint({ keyPath: path.join(keyDir, "k") });
    const low: Collectors = {
      ...collectors,
      cpuIdlePercent: async () => 2,
      probeWatcher: (r) => endpoint.probe(r),
    };
    for (let i = 0; i < 6; i++)
      await runWatch(
        { root, intervalSeconds: 60, once: true },
        {
          collectors: low,
          sleep: async () => undefined,
          runJudgement: async () => {
            throw new Error("n");
          },
          write: () => undefined,
          error: () => undefined,
          signal: new AbortController().signal,
          pid: process.pid,
          endpoint,
        },
      );
    const log = (
      await readFile(path.join(root, ".graph/mission/check-log.jsonl"), "utf8")
    )
      .split("\n")
      .filter(Boolean)
      .map((r) => JSON.parse(r) as { check: string; status: string });
    expect(
      log.filter((e) => e.check === "cpu-idle" && e.status === "red"),
    ).toHaveLength(3);
    await rm(keyDir, { recursive: true, force: true });
  });
});

describe("escalation closes only a needs-owner anomaly, and only for an orchestrator one", () => {
  it("a hand-written escalates cannot close an orchestrator anomaly", async () => {
    const line = (id: string, cls: string, extra = {}) =>
      JSON.stringify({
        id,
        class: cls,
        what: `w ${id}`,
        next: "n",
        at: "2026-12-03T10:00:00.000Z",
        ...extra,
      });
    await writeFile(
      path.join(root, ".graph/mission/anomalies.jsonl"),
      [
        line("a-1-00000001", "orchestrator"),
        line("a-2-00000002", "needs-owner", { escalates: "a-1-00000001" }),
        line("a-3-00000003", "needs-owner"),
        line("a-4-00000004", "orchestrator", { escalates: "a-3-00000003" }),
      ].join("\n") + "\n",
    );
    const board = evaluate(await collect(root, config, collectors), config, t0);
    const shown = Object.fromEntries(
      board.anomalies!.map((a) => [a.id, a.answered]),
    );
    expect(shown).toEqual({
      "a-1-00000001": false,
      "a-2-00000002": false,
      "a-3-00000003": true,
      "a-4-00000004": false,
    });
  });
});

describe("wording", () => {
  it("next titles for jobs carry no verb prefix, and orchestrator answers are decisions", async () => {
    const s = fixture();
    s.jobs = [job({ summary: "Build the toy" })];
    s.anomalies = [
      { id: "a1", class: "orchestrator", what: "x", next: "y", at: ago(2) },
      { id: "a2", class: "needs-owner", what: "x", next: "y", at: ago(2) },
    ];
    s.answers = [
      { anomaly: "a1", note: "n", at: ago(1) },
      { anomaly: "a2", note: "n", at: ago(1) },
    ];
    const board = evaluate(s, defaultConfig(), now);
    expect(board.next.find((n) => n.kind === "undispositioned")!.title).toBe(
      "Build the toy",
    );
    expect(
      board.timeline
        .filter((e) => e.key?.startsWith("anomaly:"))
        .map((e) => [e.key, e.kind])
        .sort(),
    ).toEqual([
      ["anomaly:a1", "decision"],
      ["anomaly:a2", "owner"],
    ]);
  });
});
