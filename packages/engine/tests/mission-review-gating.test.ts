import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { observeJobs } from "../src/mission/activity.js";
import { registerMissionCommands } from "../src/mission/cli.js";
import { defaultConfig } from "../src/mission/config.js";
import { evaluate } from "../src/mission/evaluate.js";
import { finishJob, startJob } from "../src/mission/job.js";
import type {
  Collectors,
  Decision,
  Job,
  MissionSnapshot,
} from "../src/mission/types.js";
import { wakeReasons } from "../src/mission/watch.js";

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

const fixture = () =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/mission/healthy.json", import.meta.url),
      "utf8",
    ),
  ) as MissionSnapshot;
const now = new Date("2026-12-03T12:00:00-06:00");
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
  started: ago(10),
  elapsed_s: 600,
  commits: ["abc1234"],
  ...patch,
});
const review = (patch: Partial<Decision>): Decision => ({
  at: ago(5),
  id: "s1",
  decision: "approve",
  basis: "ok",
  by: "model-b",
  kind: "review",
  story: "s1",
  verdict: "approve",
  ...patch,
});
const snap = () => {
  const s = fixture();
  s.observedAt = now.toISOString();
  s.stories = [{ id: "s1", title: "Toy", item: "next" }];
  return s;
};
const board = (s: MissionSnapshot, patch = {}) =>
  evaluate(s, { ...defaultConfig(), ...patch }, now);

describe("review --job accepts only a finished review of this story by another model", () => {
  let base: string;
  let root: string;
  let tree: string;
  const t0 = new Date("2026-12-03T10:00:00.000Z");
  const later = (s: number) => new Date(t0.getTime() + s * 1000);
  const config = defaultConfig();
  const collectors: Collectors = {
    now: () => t0,
    git: async () => ({ code: 0, stdout: "" }),
    gh: async () => ({ code: 0, stdout: "[]" }),
    processes: async () => [],
    disk: async () => ({ freeBytes: 90, totalBytes: 100 }),
    cpuIdlePercent: async () => 95,
    probeWatcher: async () => null,
  };
  const START = {
    summary: "x",
    engine: "e",
    provider: "p",
    effort: "low",
  };
  const decisions = async () =>
    (await readFile(path.join(root, ".graph/mission/decisions.jsonl"), "utf8"))
      .split("\n")
      .filter(Boolean);
  const cli = async (...args: string[]) => {
    const program = new Command().exitOverride();
    registerMissionCommands(program, collectors, async () => undefined);
    process.exitCode = 0;
    const quiet = process.stderr.write.bind(process.stderr);
    let text = "";
    process.stderr.write = ((chunk: string) => {
      text += chunk;
      return true;
    }) as typeof process.stderr.write;
    try {
      await program.parseAsync(["mission", ...args, "--root", root], {
        from: "user",
      });
    } finally {
      process.stderr.write = quiet;
    }
    const code = process.exitCode ?? 0;
    process.exitCode = 0;
    return { code, text };
  };
  let build: string;
  const reviewer = async (patch: object, finish = true) => {
    const id = await startJob(root, config, t0, {
      ...START,
      role: "reviewer",
      model: "model-b",
      noCwd: "review only",
      reviews: build,
      ...patch,
    });
    if (finish)
      await finishJob(root, config, later(10), id, {
        exit: "0",
        summary: "reviewed",
      });
    return id;
  };

  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), "mission-gate-")));
    root = path.join(base, "p");
    await mkdir(path.join(root, ".graph/mission"), { recursive: true });
    for (const name of ["jobs", "decisions"])
      await writeFile(path.join(root, ".graph/mission", `${name}.jsonl`), "");
    await writeFile(
      path.join(root, ".graph/mission/stories.json"),
      JSON.stringify({
        stories: [
          { id: "s1", title: "One", item: "core" },
          { id: "s2", title: "Two", item: "core" },
        ],
      }),
    );
    git(root, "init", "-q", "-b", "main");
    await writeFile(path.join(root, "a"), "a");
    git(root, "add", "a");
    git(root, "commit", "-q", "-m", "init");
    tree = path.join(base, "wt");
    git(root, "worktree", "add", "-q", "-b", "work", tree);
    build = await startJob(root, config, t0, {
      ...START,
      role: "engineer",
      story: "s1",
      model: "model-a",
      cwd: tree,
    });
    await writeFile(path.join(tree, "f.ts"), "export {};\n");
    git(tree, "add", "f.ts");
    git(tree, "commit", "-q", "-m", "f");
    await finishJob(root, config, later(5), build, {
      exit: "0",
      summary: "built",
    });
  });
  afterEach(() => rm(base, { recursive: true, force: true }));

  const approve = (id: string, story = "s1") =>
    cli("review", story, "approve", "--basis", "fine", "--job", id);

  it("records a finished reviewer job of another model", async () => {
    const id = await reviewer({});
    expect((await approve(id)).code).toBe(0);
    expect(await decisions()).toHaveLength(1);
  });
  it("refuses a verdict from a reviewer job whose reviewed build is not the latest build", async () => {
    const old = await reviewer({});
    const rebuild = await startJob(root, config, later(20), {
      ...START,
      role: "engineer",
      story: "s1",
      model: "model-a",
      cwd: tree,
    });
    await writeFile(path.join(tree, "g.ts"), "export {};\n");
    git(tree, "add", "g.ts");
    git(tree, "commit", "-q", "-m", "g");
    await finishJob(root, config, later(25), rebuild, {
      exit: "0",
      summary: "rebuilt",
    });
    const refused = await approve(old);
    expect(refused.code).toBe(2);
    expect(refused.text).toMatch(/latest build/);
    expect(await decisions()).toEqual([]);
    const fresh = await reviewer({ reviews: rebuild });
    expect((await approve(fresh)).code).toBe(0);
  });
  it("refuses a --job verdict while the story has a live build", async () => {
    const id = await reviewer({});
    await startJob(root, config, later(20), {
      ...START,
      role: "engineer",
      story: "s1",
      model: "model-a",
      cwd: tree,
    });
    const refused = await cli(
      "review",
      "s1",
      "request-changes",
      "--basis",
      "old",
      "--job",
      id,
    );
    expect(refused.code).toBe(2);
    expect(refused.text).toMatch(/build is running/);
    expect(await decisions()).toEqual([]);
  });
  it("a reviewer or verifier job started for a story with a finished build defaults to the latest build", async () => {
    for (const role of ["reviewer", "verifier"]) {
      const id = await startJob(root, config, later(30), {
        ...START,
        role,
        model: "model-b",
        noCwd: "review only",
        story: "s1",
      });
      const rows = (
        await readFile(path.join(root, ".graph/mission/jobs.jsonl"), "utf8")
      )
        .split("\n")
        .filter(Boolean)
        .map((row) => JSON.parse(row) as Job);
      expect(rows.find((row) => row.id === id)?.reviews).toBe(build);
    }
  });
  it.each(["approve", "request-changes"])(
    "refuses a --by %s verdict without --job while a build is live",
    async (verdict) => {
      await startJob(root, config, later(20), {
        ...START,
        role: "engineer",
        story: "s1",
        model: "model-a",
        cwd: tree,
      });
      const refused = await cli(
        "review",
        "s1",
        verdict,
        "--by",
        "person",
        "--basis",
        "toy",
      );
      expect(refused.code).toBe(2);
      expect(refused.text).toMatch(/build is running/);
      expect(await decisions()).toEqual([]);
    },
  );

  it("records the build the verdict reviewed", async () => {
    const id = await reviewer({});
    await approve(id);
    expect(JSON.parse((await decisions())[0]!)).toMatchObject({
      reviewed: build,
    });
  });
  it("refuses a reviewer job that names no build", async () => {
    // A line written before the start defaulted --reviews has no build.
    const id = await reviewer({ story: "s1" });
    const jobs = path.join(root, ".graph/mission/jobs.jsonl");
    const rows = (await readFile(jobs, "utf8")).split("\n").filter(Boolean);
    await writeFile(
      jobs,
      rows
        .map((row) => {
          const entry = JSON.parse(row) as Job;
          if (entry.id === id) delete entry.reviews;
          return JSON.stringify(entry);
        })
        .join("\n") + "\n",
    );
    const refused = await approve(id);
    expect(refused.code).toBe(2);
    expect(await decisions()).toEqual([]);
  });
  it("refuses a running job, a failed job, a wrong role, a wrong story and the author model", async () => {
    const running = await reviewer({}, false);
    expect((await approve(running)).text).toMatch(/has not finished/);
    const failed = await reviewer({});
    // The same id, rewritten as failed.
    const jobs = path.join(root, ".graph/mission/jobs.jsonl");
    const rows = (await readFile(jobs, "utf8")).split("\n").filter(Boolean);
    await writeFile(
      jobs,
      rows
        .map((row) => {
          const entry = JSON.parse(row) as Job;
          return JSON.stringify(
            entry.id === failed ? { ...entry, state: "failed" } : entry,
          );
        })
        .join("\n") + "\n",
    );
    expect((await approve(failed)).code).toBe(2);
    expect((await approve(build)).text).toMatch(/not a reviewer or verifier/);
    const other = await reviewer({ story: "s2", reviews: undefined });
    expect((await approve(other)).text).toMatch(/does not review this story/);
    const same = await reviewer({ model: "model-a" });
    expect((await approve(same)).text).toMatch(/author model/);
    expect(await decisions()).toEqual([]);
  });
});

describe("independence belongs to the current revision", () => {
  it("an old independent review does not satisfy a newer build approved by its own author", () => {
    const s = snap();
    s.jobs = [
      job({ id: "e1", started: ago(20), elapsed_s: 600 }),
      job({
        id: "r1",
        role: "reviewer",
        model: "model-b",
        started: ago(15),
        elapsed_s: 60,
        commits: [],
        reviews: "e1",
      }),
      job({ id: "e2", started: ago(8), elapsed_s: 600 }),
    ];
    s.decisions = [
      review({ at: ago(14), by: "model-b", job: "r1" }),
      review({ at: ago(3), by: "model-a" }),
    ];
    const story = board(s).stories[0]!;
    expect(story.independence.independent).toBe(false);
    expect(story.independence.effective).toMatchObject({
      by: "model-a",
      model: "model-a",
    });
    expect(story.independence.history).toHaveLength(1);
    expect(story.independence.history[0]).toMatchObject({ model: "model-b" });
    const reviewer = board(s).roles.find((r) => r.id === "reviewer")!;
    expect(reviewer.items.map((i) => i.state)).toEqual(["own author"]);
  });
  it("a new build after an approval makes the story owe a review again", () => {
    const s = snap();
    s.jobs = [
      job({ id: "e1", started: ago(20) }),
      job({
        id: "r1",
        role: "reviewer",
        model: "model-b",
        started: ago(15),
        elapsed_s: 60,
        commits: [],
        reviews: "e1",
      }),
      job({ id: "e2", started: ago(8) }),
    ];
    s.decisions = [review({ at: ago(14), by: "model-b", job: "r1" })];
    const result = board(s);
    expect(result.stories[0]!.independence.effective).toBeUndefined();
    expect(result.stories[0]!.independence.independent).toBe(false);
    expect(result.roles.find((r) => r.id === "reviewer")!.owes.count).toBe(1);
  });
  it("a review from a job that never finished is not effective", () => {
    const s = snap();
    s.jobs = [
      job({ id: "e1", started: ago(20) }),
      job({
        id: "r1",
        role: "reviewer",
        model: "model-b",
        state: "failed",
        started: ago(15),
        elapsed_s: 60,
        commits: [],
        reviews: "e1",
      }),
    ];
    s.decisions = [review({ at: ago(14), by: "model-b", job: "r1" })];
    const story = board(s).stories[0]!;
    expect(story.independence.effective).toBeUndefined();
    expect(story.independence.independent).toBe(false);
  });
  it("a new build after an approval puts the Review stage back to waiting", () => {
    const s = snap();
    s.jobs = [
      job({ id: "e1", started: ago(20) }),
      job({
        id: "r1",
        role: "reviewer",
        model: "model-b",
        started: ago(15),
        elapsed_s: 60,
        commits: [],
        reviews: "e1",
      }),
      job({ id: "e2", started: ago(8) }),
    ];
    s.decisions = [review({ at: ago(14), by: "model-b", job: "r1" })];
    const story = board(s).stories[0]!;
    const stage = story.stages.find((entry) => entry.stage === "review")!;
    expect(stage.state).not.toBe("done");
    expect(stage.detail).not.toMatch(/Approved by/);
  });
  it("an old reviewer job cannot approve a newer build, even with a fresh verdict", () => {
    const s = snap();
    s.jobs = [
      job({ id: "e1", started: ago(20) }),
      job({
        id: "r1",
        role: "reviewer",
        model: "model-b",
        started: ago(15),
        elapsed_s: 60,
        commits: [],
        reviews: "e1",
      }),
      job({ id: "e2", started: ago(8) }),
    ];
    s.decisions = [review({ at: ago(3), by: "model-b", job: "r1" })];
    const story = board(s).stories[0]!;
    expect(story.independence.effective).toBeUndefined();
    expect(story.independence.independent).toBe(false);
  });
  it("an independent review of the current revision is independent", () => {
    const s = snap();
    s.jobs = [
      job({ id: "e1", started: ago(20) }),
      job({
        id: "r1",
        role: "reviewer",
        model: "model-b",
        started: ago(9),
        elapsed_s: 60,
        commits: [],
        reviews: "e1",
      }),
    ];
    s.decisions = [review({ at: ago(8), by: "model-b", job: "r1" })];
    expect(board(s).stories[0]!.independence.independent).toBe(true);
  });
});

describe("an owed count never reads zero when its source failed", () => {
  it("the owner's debt is unknown when the anomalies log could not be read", () => {
    const s = snap();
    s.anomalies = [];
    s.failedSources = ["anomalies"];
    s.failureDetail = { anomalies: "EACCES" };
    const result = board(s);
    const owner = result.roles.find((r) => r.id === "owner")!;
    expect(owner.incomplete).toEqual(["anomalies"]);
    expect(owner.owes).toMatchObject({
      unknown: ["anomalies"],
      label: "unknown: could not read anomalies",
    });
    expect(result.headline.ownerOwed).toBeNull();
    expect(result.headline.ownerOwedUnknown).toEqual(["anomalies"]);
    expect(result.headline.ownerOwedText).toMatch(/unknown/);
    expect(result.headline.ownerOwedText).not.toContain("nothing is owed");
  });
  it("says nothing is owed only when every source was read", () => {
    const result = board(snap());
    expect(result.headline.ownerOwed).toBe(0);
    expect(result.headline.ownerOwedText).toBe("nothing is owed to the owner");
    expect(
      result.roles.find((r) => r.id === "owner")!.owes.unknown,
    ).toBeUndefined();
  });
  it("release debts are unknown when GitHub could not be read", () => {
    const s = snap();
    s.failedSources = ["github"];
    s.githubError = "gh unavailable";
    const card = board(s, { github: true }).roles.find(
      (r) => r.id === "release",
    )!;
    expect(card.owes.unknown).toEqual(["github"]);
    expect(card.incomplete).toEqual(["github"]);
  });
});

describe("a check is external only when every reason it is red is external", () => {
  const mixed = () => {
    const s = snap();
    s.failedSources = ["github"];
    s.githubError = "gh unavailable";
    s.missingSources = ["decisions"];
    s.failureDetail = {
      github: "gh unavailable",
      decisions: "decisions.jsonl is missing; run `graph-engine mission init`",
    };
    return s;
  };
  const check = (s: MissionSnapshot) =>
    board(s, { github: true }).checks.find((c) => c.id === "green-unmerged")!;
  it("missing internal evidence beats a failed outside source", () => {
    const result = check(mixed());
    expect(result.status).toBe("red");
    expect(result.causeKind).toBe("evidence");
    expect(result.detail).toMatch(/github/);
    expect(result.detail).toMatch(/decisions\.jsonl is missing/);
  });
  it("only an outside failure is external", () => {
    const s = mixed();
    s.missingSources = [];
    expect(check(s).causeKind).toBe("external");
  });
  it("the mixed case wakes at once; the purely external case waits for three polls", () => {
    const wakes = (s: MissionSnapshot) =>
      wakeReasons(
        board(s, { github: true }),
        { ...defaultConfig(), github: true },
        {},
      ).filter((r) => r.includes("green-unmerged"));
    expect(wakes(mixed())).toHaveLength(1);
    const external = mixed();
    external.missingSources = [];
    expect(wakes(external)).toHaveLength(0);
  });
});

describe("outside observation failure is explicit", () => {
  it("a live job whose folder cannot be observed is red whatever its heartbeats say", () => {
    const s = snap();
    s.jobs = [
      job({
        id: "j9",
        state: "running",
        cwd: "/toy/gone",
        started: ago(1),
        lastEventAt: new Date(now.getTime() - 1000).toISOString(),
        elapsed_s: undefined,
      }),
    ];
    s.jobActivity = {
      j9: { changedAt: null, paths: 0, failed: "the job's folder is gone" },
    };
    const result = board(s);
    const quiet = result.checks.find((c) => c.id === "quiet-job")!;
    expect(quiet.status).toBe("red");
    expect(quiet.detail).toBe(
      "cannot observe job j9: the job's folder is gone",
    );
    expect(result.jobs[0]).toMatchObject({
      observation: "failed",
      observationReason: "the job's folder is gone",
    });
  });
  it("a failed or malformed HEAD commit query is an observation failure, not a missing commit", async () => {
    const jobs = [job({ id: "a", state: "running", cwd: tmpdir() })];
    const answer =
      (log: { code: number; stdout: string }) => async (args: string[]) =>
        args.includes("log")
          ? log
          : args.includes("rev-parse")
            ? { code: 0, stdout: `${tmpdir()}\n` }
            : { code: 0, stdout: "" };
    for (const log of [
      { code: 128, stdout: "" },
      { code: 0, stdout: "not a time\n" },
      { code: 0, stdout: "" },
    ]) {
      const seen = await observeJobs(jobs, answer(log), (d) => d.toISOString());
      expect(seen.a!.failed).toMatch(/commit/);
    }
    const ok = await observeJobs(
      jobs,
      answer({ code: 0, stdout: "2026-12-03T10:00:00+00:00\n" }),
      (d) => d.toISOString(),
    );
    expect(ok.a!.failed).toBeUndefined();
    expect(ok.a!.committedAt).toBe("2026-12-03T10:00:00.000Z");
  });
  it("observeJobs reports a missing folder and a git failure instead of omitting the job", async () => {
    const jobs = [
      job({ id: "a", state: "running", cwd: "/definitely/not/here" }),
      job({ id: "b", state: "running", cwd: tmpdir() }),
      job({ id: "c", state: "running", cwd: "relative/dir" }),
    ];
    const seen = await observeJobs(
      jobs,
      async () => ({ code: 128, stdout: "" }),
      (d) => d.toISOString(),
    );
    expect(seen.a!.failed).toMatch(/gone/);
    expect(seen.b!.failed).toMatch(/git/);
    expect(seen.c!.failed).toMatch(/absolute/);
  });
});
