import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { observeJobs } from "../src/mission/activity.js";
import {
  CPU_SAMPLE_MS,
  GH_TIMEOUT_MS,
  TIMED_OUT,
  collect,
  defaultCollectors,
  noChecksReported,
  runTool,
} from "../src/mission/collectors.js";
import { registerMissionCommands } from "../src/mission/cli.js";
import { defaultConfig } from "../src/mission/config.js";
import { createEndpoint } from "../src/mission/endpoint.js";
import { evaluate } from "../src/mission/evaluate.js";
import {
  CHECK_IDS,
  type Collectors,
  type Job,
  type MissionSnapshot,
} from "../src/mission/types.js";
import { projectWithBindablePort, removeTree } from "./mission-ports.js";
import { WAKE_EXIT, runWatch, type WatchDeps } from "../src/mission/watch.js";

let base: string;
let root: string;
let mission: string;
let clock: number;
let keyDir: string;
let endpoint: ReturnType<typeof createEndpoint>;
let out: string[];
const NOW = Date.parse("2026-12-03T12:00:00.000Z");

const fakes = (patch: Partial<Collectors> = {}): Collectors => ({
  now: () => new Date(clock),
  git: async () => ({ code: 0, stdout: "" }),
  gh: async () => ({ code: 0, stdout: "[]" }),
  processes: async () => [],
  disk: async () => ({ freeBytes: 90, totalBytes: 100 }),
  cpuIdlePercent: async () => 95,
  probeWatcher: (watched) => endpoint.probe(watched),
  ...patch,
});
async function project(red: string[], extra: Record<string, unknown> = {}) {
  await writeFile(
    path.join(root, ".graph", "mission.json"),
    JSON.stringify({
      accepted: CHECK_IDS.filter((id) => !red.includes(id)).map((check) => ({
        check,
        reason: "toy",
        at: "2026-12-03T00:00:00.000Z",
        until: "2026-12-10",
      })),
      ...extra,
    }),
  );
}
const deps = (collectors: Collectors): WatchDeps => ({
  collectors,
  sleep: async () => undefined,
  runJudgement: async () => {
    throw new Error("no judgement");
  },
  write: (line) => out.push(line),
  error: () => undefined,
  signal: new AbortController().signal,
  pid: process.pid,
  endpoint,
});
const once = (collectors: Collectors) =>
  runWatch({ root, intervalSeconds: 60, once: true }, deps(collectors));

beforeEach(async () => {
  ({ base, root } = await projectWithBindablePort("mission-noise-"));
  mission = path.join(root, ".graph", "mission");
  await mkdir(mission, { recursive: true });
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
    await writeFile(path.join(mission, `${name}.jsonl`), "");
  clock = NOW;
  keyDir = await mkdtemp(path.join(tmpdir(), "mission-key-"));
  endpoint = createEndpoint({
    keyPath: path.join(keyDir, "mission-watch.key"),
  });
  out = [];
});
afterEach(async () => {
  await removeTree(base);
  await removeTree(keyDir);
});

describe("wake noise: three polls in a row", () => {
  it("a low cpu-idle wakes only on the third poll in a row, and a green poll starts the count again", async () => {
    await project(["cpu-idle"]);
    const low = fakes({ cpuIdlePercent: async () => 3 });
    expect(await once(low)).toBe(0);
    expect(await once(low)).toBe(0);
    expect(await once(fakes())).toBe(0); // one good sample resets the streak
    expect(await once(low)).toBe(0);
    expect(await once(low)).toBe(0);
    expect(out).toEqual([]);
    expect(await once(low)).toBe(WAKE_EXIT);
    expect(out[0]).toMatch(/^board red check: cpu-idle CPU is 3% idle/);
  });

  it("low disk space wakes only on the third poll in a row", async () => {
    await project(["disk"]);
    const full = fakes({
      disk: async () => ({ freeBytes: 1, totalBytes: 100 }),
    });
    expect(await once(full)).toBe(0);
    expect(await once(full)).toBe(0);
    expect(await once(full)).toBe(WAKE_EXIT);
    expect(out[0]).toMatch(/board red check: disk/);
  });

  it("a check red only because an outside source failed waits for three polls", async () => {
    await project(["green-unmerged", "pr-checks-failing"], { github: true });
    const broken = fakes({
      gh: async () => ({
        code: 1,
        stdout: "",
        stderr: "error connecting to api.github.com",
      }),
    });
    expect(await once(broken)).toBe(0);
    expect(await once(broken)).toBe(0);
    expect(await once(broken)).toBe(WAKE_EXIT);
    expect(out.join("\n")).toMatch(/green-unmerged/);
  });

  it("a check red for evidence reasons wakes on the first poll", async () => {
    await project(["review-age"]);
    expect(await once(fakes())).toBe(WAKE_EXIT);
    expect(out[0]).toMatch(/review-age/);
  });

  it("an evidence check red because a source is unreadable also wakes at once", async () => {
    await project(["roadmap-freshness"]);
    // No roadmap file: the source is missing, which is an evidence reason.
    expect(await once(fakes())).toBe(WAKE_EXIT);
  });
});

describe("gh: nothing reported yet is not a failure", () => {
  const list = JSON.stringify([
    {
      number: 7,
      title: "Toy",
      createdAt: "2026-12-03T11:00:00Z",
      headRefName: "toy",
      mergeStateStatus: "CLEAN",
    },
  ]);
  const snapshot = async (checks: {
    code: number;
    stdout: string;
    stderr?: string;
  }) => {
    const config = defaultConfig();
    config.github = true;
    return collect(
      root,
      config,
      fakes({
        gh: async (args) =>
          args[1] === "list" ? { code: 0, stdout: list } : checks,
      }),
    );
  };
  it("empty output, status 0, 8 or 1 with the gh message: a pull request with zero checks", async () => {
    for (const result of [
      { code: 0, stdout: "" },
      { code: 8, stdout: "" },
      {
        code: 1,
        stdout: "",
        stderr: "no required checks reported on the 'toy' branch",
      },
      {
        code: 1,
        stdout: "",
        stderr: "no checks reported on the 'toy' branch\n",
      },
    ]) {
      const s = await snapshot(result);
      expect(s.failedSources, JSON.stringify(result)).not.toContain("github");
      expect(s.githubError).toBeUndefined();
      expect(s.prs).toMatchObject([
        { number: 7, requiredChecks: [], headRef: "toy" },
      ]);
    }
  });
  it("shows as pending on the board", async () => {
    const s = await snapshot({ code: 0, stdout: "" });
    s.stories = [{ id: "s1", title: "T", item: "x", pr: 7 }];
    const on = defaultConfig();
    on.github = true;
    const b = evaluate(s, on, new Date(NOW));
    expect(
      b.stories[0]!.stages.find((x) => x.stage === "checks"),
    ).toMatchObject({
      state: "active",
      detail: "No checks reported yet",
    });
    expect(b.prs[0]!.why).toBe("No checks have been reported yet");
  });
  it("a real gh failure (network, auth, timeout, bad output) still fails the source", async () => {
    for (const result of [
      { code: 1, stdout: "", stderr: "error connecting to api.github.com" },
      { code: 4, stdout: "", stderr: "gh auth login" },
      { code: TIMED_OUT, stdout: "", stderr: "" },
      { code: 0, stdout: "not json" },
    ]) {
      const s = await snapshot(result);
      expect(s.failedSources, JSON.stringify(result)).toContain("github");
    }
  });
  it("the helper agrees, and gh gets a 30 second timeout", () => {
    expect(noChecksReported({ code: 1, stdout: "{}" })).toBe(false);
    expect(noChecksReported({ code: 1, stdout: "", stderr: "HTTP 502" })).toBe(
      false,
    );
    expect(GH_TIMEOUT_MS).toBe(30_000);
  });
  it("a call that outlives its timeout reports the timeout status", async () => {
    const started = Date.now();
    const result = await runTool(
      root,
      process.execPath,
      ["-e", "setTimeout(() => {}, 5000)"],
      150,
    );
    expect(result.code).toBe(TIMED_OUT);
    expect(Date.now() - started).toBeLessThan(3000);
  });
  it("records how far behind main a branch is, when git knows it", async () => {
    const config = defaultConfig();
    config.github = true;
    const s = await collect(
      root,
      config,
      fakes({
        gh: async (args) =>
          args[1] === "list"
            ? { code: 0, stdout: list }
            : { code: 0, stdout: "[]" },
        git: async (args) => {
          if (args[0] === "show-ref")
            return { code: 0, stdout: `${"c".repeat(40)}\n` };
          if (args[0] === "cat-file") return { code: 0, stdout: "commit\n" };
          if (args[0] === "rev-list") return { code: 0, stdout: "4\n" };
          return { code: 0, stdout: "" };
        },
      }),
    );
    expect(s.prs[0]!.behind).toBe(4);
  });
});

describe("cpu sampling", () => {
  it("samples for at least one second", async () => {
    expect(CPU_SAMPLE_MS).toBeGreaterThanOrEqual(1000);
    const started = Date.now();
    const value = await defaultCollectors(root).cpuIdlePercent();
    expect(Date.now() - started).toBeGreaterThanOrEqual(950);
    expect(value).toBeGreaterThanOrEqual(0);
  }, 15000);
});

describe("a live job observed from outside", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@e.x",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@e.x",
      },
    });
  const live = (cwd: string, patch: Partial<Job> = {}): Job => ({
    id: "j1",
    label: "toy",
    engine: "e",
    provider: "p",
    model: "m",
    state: "running",
    started: "2026-12-03T10:00:00.000Z",
    cwd,
    role: "engineer",
    ...patch,
  });
  async function repo() {
    const dir = path.join(base, "work");
    await mkdir(dir);
    git(dir, "init", "-q", "-b", "main");
    await writeFile(path.join(dir, "tracked.txt"), "a\n");
    git(dir, "add", "tracked.txt");
    git(dir, "commit", "-q", "-m", "init");
    return dir;
  }
  const format = (d: Date) => d.toISOString();

  it("reports the newest tracked change since the job started and ignores untracked files", async () => {
    const dir = await repo();
    await writeFile(path.join(dir, "tracked.txt"), "b\n");
    await writeFile(path.join(dir, "new.txt"), "n\n");
    git(dir, "add", "new.txt");
    // Untracked names must not require reading worker-selected ignore files.
    await writeFile(path.join(dir, "untracked.txt"), "u\n");
    const untrackedStamp = new Date("2026-12-03T11:50:00.000Z");
    await utimes(
      path.join(dir, "untracked.txt"),
      untrackedStamp,
      untrackedStamp,
    );
    await utimes(path.join(dir, "tracked.txt"), 1_700_000_000, 1_700_000_000);
    const stamp = new Date("2026-12-03T11:40:00.000Z");
    await utimes(path.join(dir, "new.txt"), stamp, stamp);
    const seen = await observeJobs(
      [live(dir)],
      defaultCollectors(dir).git,
      format,
    );
    expect(seen.j1).toMatchObject({
      changedAt: stamp.toISOString(),
      // Only files touched since the job started count; tracked.txt predates it.
      paths: 1,
    });
  });

  it("ignores files that changed before the job started and is bounded to 200 paths", async () => {
    const dir = await repo();
    const stamp = new Date("2026-12-03T11:40:00.000Z");
    for (let i = 0; i < 230; i++)
      await writeFile(path.join(dir, `f${i}.txt`), "x");
    git(dir, "add", ...Array.from({ length: 230 }, (_, i) => `f${i}.txt`));
    for (let i = 0; i < 230; i++)
      await utimes(path.join(dir, `f${i}.txt`), stamp, stamp);
    const old = new Date("2026-12-01T00:00:00.000Z");
    await utimes(path.join(dir, "f0.txt"), old, old);
    await utimes(path.join(dir, "tracked.txt"), old, old);
    const seen = await observeJobs(
      [live(dir)],
      defaultCollectors(dir).git,
      format,
    );
    expect(seen.j1!.paths).toBe(200);
    const before = await observeJobs(
      [live(dir, { started: "2099-01-01T00:00:00.000Z" })],
      defaultCollectors(dir).git,
      format,
    );
    expect(before.j1!.changedAt).toBeNull();
    expect(before.j1!.paths).toBe(0);
  });

  it("the board reports the newest of heartbeat and observed change, plus process CPU", () => {
    const s = JSON.parse(
      JSON.stringify({
        observedAt: "2026-12-03T12:00:00.000Z",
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
        trailers: {},
        stories: [],
        checkLog: [],
        watcher: { reply: null },
        acceptedLog: [],
        judgementLog: [],
        architecture: null,
        specs: {},
        trailerIndex: [],
        tagsByCommit: {},
        unknownCommits: [],
        missingSources: [],
        failureDetail: {},
        projectRoot: "/toy/project",
        failedSources: [],
        lastCommitAt: null,
        merges: [],
        batchCommits: [],
        prs: [],
        processes: [],
        disk: { freeBytes: 50, totalBytes: 100 },
        cpuIdlePercent: 70,
        malformedLines: 0,
        errors: [],
      }),
    ) as MissionSnapshot;
    s.jobs = [live("/toy/work", { lastEventAt: "2026-12-03T11:00:00.000Z" })];
    s.jobActivity = { j1: { changedAt: "2026-12-03T11:50:00.000Z", paths: 3 } };
    s.processes = [
      { pid: 9, cpuPercent: 12.34, command: "node", cwd: "/toy/work/sub" },
    ];
    const b = evaluate(
      s,
      defaultConfig(),
      new Date("2026-12-03T12:00:00.000Z"),
    );
    expect(b.jobs[0]).toMatchObject({
      lastEventAt: "2026-12-03T11:50:00.000Z",
      cpuPercent: 12.3,
    });
  });

  it("a commit-only active job shows the commit time as its last activity", () => {
    const s = JSON.parse(readFileSyncFixture()) as MissionSnapshot;
    s.jobs = [live("/toy/work", { lastEventAt: "2026-12-03T17:00:00.000Z" })];
    s.jobActivity = {
      j1: {
        changedAt: null,
        committedAt: "2026-12-03T17:59:00.000Z",
        paths: 0,
      },
    };
    const b = evaluate(
      s,
      defaultConfig(),
      new Date("2026-12-03T18:00:00.000Z"),
    );
    expect(b.jobs[0]).toMatchObject({
      lastEventAt: "2026-12-03T17:59:00.000Z",
    });
  });

  it("quiet-job: a live job is quiet only when its heartbeat, its folder changes and its processes are all old", () => {
    const s = JSON.parse(readFileSyncFixture()) as MissionSnapshot;
    const at = new Date("2026-12-03T12:00:00-06:00");
    const board = () =>
      evaluate(s, defaultConfig(), at).checks.find(
        (c) => c.id === "quiet-job",
      )!;
    const jobAt = (beat: string, patch: Partial<Job> = {}) =>
      live("/toy/work", {
        started: "2026-12-03T10:00:00-06:00",
        lastEventAt: beat,
        ...patch,
      });
    // Everything old: red, with the age of each sign.
    s.jobs = [jobAt("2026-12-03T11:38:00-06:00")];
    s.jobActivity = {
      j1: { changedAt: "2026-12-03T11:35:00-06:00", paths: 1 },
    };
    expect(board().status).toBe("red");
    expect(board().detail).toBe(
      "job j1: no heartbeat for 22 min, no file change for 25 min, no process",
    );
    // A recent heartbeat alone keeps it green.
    s.jobs = [jobAt("2026-12-03T11:56:00-06:00")];
    expect(board().status).toBe("green");
    // A recent file change alone keeps it green.
    s.jobs = [jobAt("2026-12-03T11:38:00-06:00")];
    s.jobActivity = {
      j1: { changedAt: "2026-12-03T11:55:00-06:00", paths: 1 },
    };
    expect(board().status).toBe("green");
    // So does a recent commit on its HEAD.
    s.jobActivity = {
      j1: {
        changedAt: null,
        committedAt: "2026-12-03T11:50:00-06:00",
        paths: 0,
      },
    };
    expect(board().status).toBe("green");
    // And CPU in a process working in its folder.
    s.jobActivity = { j1: { changedAt: null, paths: 0 } };
    s.processes.push({
      pid: 5,
      cpuPercent: 40,
      command: "node",
      cwd: "/toy/work",
    });
    expect(board().status).toBe("green");
    s.processes = [];
    // A finished job is never quiet.
    s.jobs = [jobAt("2026-12-03T11:00:00-06:00", { state: "done" })];
    expect(board().status).toBe("green");
    // A folder that cannot be observed stays red whatever the heartbeat says.
    s.jobs = [jobAt("2026-12-03T11:59:00-06:00")];
    s.jobActivity = {
      j1: { changedAt: null, paths: 0, failed: "the job's folder is gone" },
    };
    expect(board().status).toBe("red");
    expect(board().detail).toMatch(/cannot observe job j1/);
  });
});

import { readFileSync } from "node:fs";
function readFileSyncFixture(): string {
  return readFileSync(
    new URL("./fixtures/mission/healthy.json", import.meta.url),
    "utf8",
  );
}

describe("score history, lessons and the review log", () => {
  async function cli(args: string[], collectors = fakes()) {
    const program = new Command().exitOverride();
    registerMissionCommands(program, collectors, async () => undefined);
    await program.parseAsync(["mission", ...args, "--root", root], {
      from: "user",
    });
  }
  const read = async (name: string) =>
    (await readFile(path.join(mission, name), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((row) => JSON.parse(row) as Record<string, unknown>);

  it("the watcher appends the share only when it changed", async () => {
    await project(CHECK_IDS.slice());
    await writeFile(
      path.join(mission, "roadmap.json"),
      JSON.stringify({
        updated: "2026-12-03T11:59:00.000Z",
        milestones: [
          {
            id: "m",
            name: "M",
            target: "2026-12-31",
            items: [{ id: "a", name: "A", weight: 1, progress: 0 }],
          },
        ],
      }),
    );
    await project([]);
    await once(fakes());
    await once(fakes());
    expect(await read("score-history.jsonl")).toHaveLength(1);
    expect((await read("score-history.jsonl"))[0]!.share).toBe(0);
    // Moving the share is a change.
    await writeFile(
      path.join(mission, "score-history.jsonl"),
      `${JSON.stringify({ at: "2026-12-03T11:00:00.000Z", share: 12.5 })}\n`,
    );
    await once(fakes());
    expect((await read("score-history.jsonl")).map((r) => r.share)).toEqual([
      12.5, 0,
    ]);
    const config = defaultConfig();
    const snapshot = await collect(root, config, fakes());
    expect(
      evaluate(snapshot, config, new Date(NOW)).scoreHistory.map(
        (p) => p.share,
      ),
    ).toEqual([12.5, 0]);
  });

  it("lesson --check records the check it answers and refuses an unknown one", async () => {
    await cli(["lesson", "--mistake", "m", "--rule", "r", "--check", "disk"]);
    await cli(["lesson", "--mistake", "n", "--rule", "q"]);
    expect((await read("lessons.jsonl")).map((l) => l.check)).toEqual([
      "disk",
      undefined,
    ]);
    process.exitCode = 0;
    await cli([
      "lesson",
      "--mistake",
      "m",
      "--rule",
      "r",
      "--check",
      "nonsense",
    ]);
    expect(process.exitCode).toBe(2);
    process.exitCode = 0;
    expect(await read("lessons.jsonl")).toHaveLength(2);
  });

  it("review-log records findings, and --score is the computed share, not a typed one", async () => {
    await writeFile(
      path.join(mission, "roadmap.json"),
      JSON.stringify({
        updated: "2026-12-03T11:59:00.000Z",
        milestones: [
          {
            id: "m",
            name: "M",
            target: "2026-12-31",
            items: [
              {
                id: "a",
                name: "A",
                weight: 1,
                progress: 100,
                evidence: "receipt:r",
              },
              { id: "b", name: "B", weight: 3, progress: 0 },
            ],
          },
        ],
      }),
    );
    await mkdir(path.join(mission, "receipts"));
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_AUTHOR_NAME: "t",
          GIT_AUTHOR_EMAIL: "t@e.x",
          GIT_COMMITTER_NAME: "t",
          GIT_COMMITTER_EMAIL: "t@e.x",
        },
      }).trim();
    git("init", "-q", "-b", "main");
    await writeFile(path.join(root, "x"), "x");
    git("add", "x");
    git("commit", "-q", "-m", "work", "-m", "Roadmap: a");
    const sha = git("rev-parse", "HEAD");
    await writeFile(
      path.join(mission, "receipts", "r"),
      JSON.stringify({
        commit: sha,
        item: "a",
        command: "t",
        exit: 0,
        resultLine: "ok",
        at: "2026-12-03T11:00:00.000Z",
      }),
    );
    const real = {
      ...defaultCollectors(root),
      now: () => new Date(NOW),
      processes: async () => [],
      cpuIdlePercent: async () => 90,
      probeWatcher: async () => null,
    };
    await cli(
      [
        "review-log",
        "--finding",
        "high|tests are thin|add tests",
        "--finding",
        "low|naming|rename",
        "--score",
      ],
      real,
    );
    const [entry] = await read("reviews.jsonl");
    expect(entry).toMatchObject({
      score: 25,
      findings: [
        { severity: "high", finding: "tests are thin", action: "add tests" },
        { severity: "low", finding: "naming", action: "rename" },
      ],
    });
    process.exitCode = 0;
    await cli(["review-log", "--finding", "only two|parts"], real);
    expect(process.exitCode).toBe(2);
    process.exitCode = 0;
    // The option does not take a number.
    const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    try {
      await expect(cli(["review-log", "--score", "99"], real)).rejects.toThrow(
        "too many arguments",
      );
    } finally {
      stderr.mockRestore();
    }
  });

  it("review --job takes the reviewer from that job's model", async () => {
    await writeFile(
      path.join(mission, "stories.json"),
      JSON.stringify({ stories: [{ id: "s1", title: "T", item: "a" }] }),
    );
    await writeFile(
      path.join(mission, "jobs.jsonl"),
      `${JSON.stringify({ id: "j-aaaaaa-00000000", label: "r", engine: "e", provider: "p", model: "model-z", state: "done", started: "2026-12-03T10:00:00Z", role: "reviewer", story: "s1" })}\n`,
    );
    await cli([
      "review",
      "s1",
      "approve",
      "--basis",
      "fine",
      "--job",
      "j-aaaaaa-00000000",
    ]);
    expect((await read("decisions.jsonl"))[0]).toMatchObject({
      by: "model-z",
      job: "j-aaaaaa-00000000",
      verdict: "approve",
    });
    process.exitCode = 0;
    await cli([
      "review",
      "s1",
      "approve",
      "--basis",
      "fine",
      "--job",
      "j-nope",
    ]);
    expect(process.exitCode).toBe(2);
    process.exitCode = 0;
  });
});
