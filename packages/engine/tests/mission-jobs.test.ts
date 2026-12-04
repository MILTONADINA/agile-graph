import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collect } from "../src/mission/collectors.js";
import {
  registerMissionCommands,
  writeContextGuard,
} from "../src/mission/cli.js";
import { defaultConfig } from "../src/mission/config.js";
import { evaluate } from "../src/mission/evaluate.js";
import {
  audit,
  beatJob,
  finishJob,
  globToRegExp,
  readDiff,
  readJobs,
  startJob,
  type AuditFacts,
} from "../src/mission/job.js";
import type { Collectors, Job } from "../src/mission/types.js";
import { baseEnvironment } from "../src/workers/installed.js";

const gitEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();

let base: string;
let root: string;
let tree: string;
const config = defaultConfig();
const t0 = new Date("2026-12-03T10:00:00.000Z");
const later = (seconds: number) => new Date(t0.getTime() + seconds * 1000);

async function lines(): Promise<Job[]> {
  return (await readFile(path.join(root, ".graph/mission/jobs.jsonl"), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((row) => JSON.parse(row) as Job);
}
const NO_CWD = "the toy has no folder";
const START = {
  role: "engineer",
  story: "s1",
  summary: "Build the toy",
  engine: "toy",
  provider: "local",
  model: "model-a",
  effort: "high",
};

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(os.tmpdir(), "mission-jobs-")));
  root = path.join(base, "project");
  await mkdir(path.join(root, ".graph/mission"), { recursive: true });
  await writeFile(path.join(root, ".graph/mission/jobs.jsonl"), "");
  await writeFile(
    path.join(root, ".graph/mission/stories.json"),
    JSON.stringify({ stories: [{ id: "s1", title: "Toy", item: "core" }] }),
  );
  git(root, "init", "-q", "-b", "main");
  await writeFile(path.join(root, "README.md"), "toy\n");
  await mkdir(path.join(root, "tests"), { recursive: true });
  await writeFile(
    path.join(root, "tests/a.test.ts"),
    "expect(1).toBe(1);\nexpect(2).toBe(2);\n",
  );
  git(root, "add", "README.md", "tests");
  git(root, "commit", "-q", "-m", "init");
  tree = path.join(base, "worktree");
  git(root, "worktree", "add", "-q", "-b", "work", tree);
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("job start, beat and finish", () => {
  it("start appends a clock-stamped starting line and returns the id", async () => {
    const id = await startJob(root, config, t0, { ...START, cwd: tree });
    expect(id).toMatch(/^j-[a-z0-9]+-[0-9a-f]{8}$/);
    const [line] = await lines();
    expect(line).toMatchObject({
      id,
      state: "starting",
      role: "engineer",
      story: "s1",
      roadmap_item: "core",
      model: "model-a",
      effort: "high",
      cwd: tree,
      startHead: git(tree, "rev-parse", "HEAD"),
      startBranch: "work",
      worktree: tree,
    });
    expect(line).not.toHaveProperty("base");
    expect(Date.parse(line!.started)).toBe(t0.getTime());
    expect(line!.lastEventAt).toBe(line!.started);
  });

  it("refuses a missing role, an unknown story, an unknown effort and a reviewer with no target", async () => {
    await expect(
      startJob(root, config, t0, { ...START, role: undefined }),
    ).rejects.toThrow(/--role/);
    await expect(
      startJob(root, config, t0, { ...START, role: "chef" }),
    ).rejects.toThrow(/--role/);
    await expect(
      startJob(root, config, t0, { ...START, story: "nope" }),
    ).rejects.toThrow(/Unknown story/);
    await expect(
      startJob(root, config, t0, { ...START, effort: "extreme" }),
    ).rejects.toThrow(/--effort/);
    await expect(
      startJob(root, config, t0, {
        ...START,
        role: "reviewer",
        story: undefined,
        noStory: "x",
      }),
    ).rejects.toThrow(/--reviews or --story/);
    await expect(
      startJob(root, config, t0, { ...START, story: undefined }),
    ).rejects.toThrow(/--story <id> or --no-story/);
    await expect(
      startJob(root, config, t0, { ...START, reviews: "j-nope" }),
    ).rejects.toThrow(/Unknown job/);
    expect(await lines()).toEqual([]);
  });

  it("allows no story with a reason, and a review job names the build job it reviews", async () => {
    const free = await startJob(root, config, t0, {
      ...START,
      story: undefined,
      noStory: "a spike",
      noCwd: NO_CWD,
    });
    expect((await lines())[0]).toMatchObject({
      id: free,
      flags: [{ code: "NO_STORY", detail: "a spike" }],
    });
    const build = await startJob(root, config, t0, { ...START, cwd: tree });
    const review = await startJob(root, config, t0, {
      ...START,
      noCwd: NO_CWD,
      role: "reviewer",
      story: undefined,
      reviews: build,
      model: "model-b",
    });
    const row = (await lines()).find((entry) => entry.id === review)!;
    expect(row).toMatchObject({
      reviews: build,
      story: "s1",
      role: "reviewer",
    });
  });

  it("beat appends a heartbeat with a note; unknown and finished jobs are refused", async () => {
    const id = await startJob(root, config, t0, { ...START, cwd: tree });
    await beatJob(root, config, later(30), id, "running the tests");
    const last = (await lines()).at(-1)!;
    expect(last).toMatchObject({
      id,
      state: "running",
      lastNote: "running the tests",
      role: "engineer",
    });
    expect(Date.parse(last.lastEventAt!)).toBe(later(30).getTime());
    await expect(
      beatJob(root, config, later(31), "j-zzzzzz-00000000"),
    ).rejects.toThrow(/Unknown job/);
    await finishJob(root, config, later(60), id, {
      exit: "0",
      summary: "done",
    });
    await expect(beatJob(root, config, later(61), id)).rejects.toThrow(
      /already finished/,
    );
    await expect(
      finishJob(root, config, later(62), id, { exit: "0", summary: "again" }),
    ).rejects.toThrow(/already finished/);
  });

  it("a clean job: commits are read from git and the clock gives the elapsed time", async () => {
    const id = await startJob(root, config, t0, { ...START, cwd: tree });
    await writeFile(path.join(tree, "feature.ts"), "export const a = 1;\n");
    git(tree, "add", "feature.ts");
    git(tree, "commit", "-q", "-m", "feature");
    const result = await finishJob(root, config, later(90), id, {
      exit: "0",
      summary: "added the feature",
    });
    expect(result).toEqual({ verdict: "CLEAN", flags: [] });
    const last = (await lines()).at(-1)!;
    expect(last).toMatchObject({
      state: "done",
      exit: 0,
      verdict: "CLEAN",
      elapsed_s: 90,
      resultSummary: "added the feature",
      commits: [git(tree, "rev-parse", "HEAD")],
    });
  });

  const run = async (
    work: () => Promise<void> | void,
    finish: { exit?: string; summary?: string } = { summary: "did it" },
    role = "engineer",
  ) => {
    const id = await startJob(root, config, t0, { ...START, role, cwd: tree });
    await work();
    return finishJob(root, config, later(10), id, { exit: "0", ...finish });
  };
  const commit = async (file: string, body: string, name = file) => {
    await mkdir(path.dirname(path.join(tree, file)), { recursive: true });
    await writeFile(path.join(tree, file), body);
    git(tree, "add", file);
    git(tree, "commit", "-q", "-m", `change ${name}`);
  };
  const codes = (r: { flags: { code: string }[] }) =>
    r.flags.map((f) => f.code);

  it("NO_COMMITS: an engineer with nothing committed goes to review; an analyst does not", async () => {
    const engineer = await run(() => undefined);
    expect(engineer).toMatchObject({ verdict: "REVIEW" });
    expect(codes(engineer)).toEqual(["NO_COMMITS"]);
    const analyst = await run(
      () => undefined,
      { summary: "found it" },
      "analyst",
    );
    expect(analyst.verdict).toBe("CLEAN");
  });

  it("DIRTY_WORKTREE: tracked changes left behind go to review", async () => {
    const result = await run(async () => {
      await commit("a.ts", "export const a = 1;\n");
      await writeFile(path.join(tree, "a.ts"), "export const a = 2;\n");
    });
    expect(result.verdict).toBe("REVIEW");
    expect(codes(result)).toEqual(["DIRTY_WORKTREE"]);
  });

  it("PROTECTED_PATH rejects a change to a workflow or a baseline file", async () => {
    const workflow = await run(() =>
      commit(".github/workflows/ci.yml", "on: push\n"),
    );
    expect(workflow.verdict).toBe("REJECT");
    expect(codes(workflow)).toContain("PROTECTED_PATH");
  });

  it("BASELINE_CHANGED sends a recorded baseline change to review", async () => {
    const result = await run(() =>
      commit("tests/__snapshots__/a.snap", "snap\n"),
    );
    expect(result.verdict).toBe("REVIEW");
    expect(codes(result)).toEqual(["BASELINE_CHANGED"]);
  });

  it("ASSERTIONS_REMOVED: removing more assertions than are added", async () => {
    const result = await run(() =>
      commit("tests/a.test.ts", "expect(1).toBe(1);\n"),
    );
    expect(codes(result)).toEqual(["ASSERTIONS_REMOVED"]);
    expect(result.verdict).toBe("REVIEW");
  });

  it("SUPPRESSION_ADDED: a ts-ignore, an eslint-disable, an as any or a skip", async () => {
    const result = await run(() =>
      commit("b.ts", "// @ts-ignore\nconst x = y as any;\nit.skip('a', f);\n"),
    );
    expect(codes(result)).toEqual(["SUPPRESSION_ADDED"]);
  });

  it("ENGINE_EXIT rejects a non-zero exit, and NO_SUMMARY asks for a review", async () => {
    const failed = await run(() => commit("c.ts", "export {};\n"), {
      exit: "3",
      summary: "it broke",
    });
    expect(failed.verdict).toBe("REJECT");
    expect(codes(failed)).toEqual(["ENGINE_EXIT"]);
    const quiet = await run(() => commit("d.ts", "export {};\n"), {});
    expect(quiet.verdict).toBe("REVIEW");
    expect(codes(quiet)).toEqual(["NO_SUMMARY"]);
    expect((await lines()).at(-1)!.state).toBe("done");
  });

  it("an oversized diff is not read: AUDIT_INCOMPLETE and review", async () => {
    const big = "x".repeat(80) + "\n";
    const result = await run(() =>
      commit(
        "big.txt",
        big.repeat(Math.ceil((5.5 * 1024 * 1024) / big.length)),
      ),
    );
    expect(result.verdict).toBe("REVIEW");
    expect(codes(result)).toContain("AUDIT_INCOMPLETE");
  });

  it("a killed job is recorded as killed", async () => {
    const id = await startJob(root, config, t0, {
      ...START,
      role: "analyst",
      noCwd: NO_CWD,
    });
    await finishJob(root, config, later(5), id, {
      exit: "143",
      killed: true,
      summary: "stopped",
    });
    expect((await lines()).at(-1)).toMatchObject({
      state: "killed",
      verdict: "REJECT",
    });
  });

  it("a job without a worktree is never clean: AUDIT_INCOMPLETE and review at best", async () => {
    const analyst = await startJob(root, config, t0, {
      ...START,
      role: "analyst",
      noCwd: NO_CWD,
    });
    const result = await finishJob(root, config, later(5), analyst, {
      exit: "0",
      summary: "x",
      commits: ["abcdef1"],
    });
    expect(result.verdict).toBe("REVIEW");
    expect(result.flags.map((f) => f.code)).toEqual(["AUDIT_INCOMPLETE"]);
    expect(result.flags[0]!.detail).toContain(NO_CWD);
    expect((await lines()).at(-1)).toMatchObject({ commits: ["abcdef1"] });
    const other = await startJob(root, config, t0, {
      ...START,
      role: "analyst",
      noCwd: NO_CWD,
    });
    await expect(
      finishJob(root, config, later(5), other, { exit: "0", commits: ["zz"] }),
    ).rejects.toThrow(/commit id/);
  });

  it("an engineer cannot finish with --commit, and without a worktree it is never clean", async () => {
    const bare = await startJob(root, config, t0, { ...START, noCwd: NO_CWD });
    await expect(
      finishJob(root, config, later(5), bare, {
        exit: "0",
        summary: "x",
        commits: ["abcdef1"],
      }),
    ).rejects.toThrow(/not accepted for an engineer/);
    const result = await finishJob(root, config, later(6), bare, {
      exit: "0",
      summary: "x",
    });
    expect(result.verdict).toBe("REVIEW");
    expect(result.flags.map((f) => f.code)).toEqual([
      "NO_COMMITS",
      "AUDIT_INCOMPLETE",
    ]);
  });

  it("start needs --cwd or --no-cwd, not both, and an engineer's --cwd must belong to this project", async () => {
    await expect(startJob(root, config, t0, START)).rejects.toThrow(
      /--cwd <dir>.*--no-cwd/,
    );
    await expect(
      startJob(root, config, t0, { ...START, cwd: tree, noCwd: "x" }),
    ).rejects.toThrow(/cannot both/);
    const foreign = path.join(base, "foreign");
    await mkdir(foreign);
    git(foreign, "init", "-q", "-b", "main");
    await writeFile(path.join(foreign, "f.txt"), "f\n");
    git(foreign, "add", "f.txt");
    git(foreign, "commit", "-q", "-m", "other project");
    await expect(
      startJob(root, config, t0, { ...START, cwd: foreign }),
    ).rejects.toThrow(/of this project/);
    const plain = path.join(base, "plain");
    await mkdir(plain);
    await expect(
      startJob(root, config, t0, { ...START, cwd: plain }),
    ).rejects.toThrow(/of this project/);
    await expect(
      startJob(root, config, t0, { ...START, cwd: path.join(base, "gone") }),
    ).rejects.toThrow(/readable folder/);
    expect(await lines()).toEqual([]);
  });

  it("the job's base is its starting head: earlier commits on the branch are not its work", async () => {
    await commit("earlier.ts", "export const e = 1;\n");
    const idle = await run(() => undefined);
    expect(codes(idle)).toEqual(["NO_COMMITS"]);
    expect(idle.verdict).toBe("REVIEW");
    const id = await startJob(root, config, t0, { ...START, cwd: tree });
    await commit("mine.ts", "export const m = 1;\n");
    const mine = await finishJob(root, config, later(5), id, {
      exit: "0",
      summary: "did it",
    });
    expect(mine.verdict).toBe("CLEAN");
    expect((await lines()).at(-1)!.commits).toEqual([
      git(tree, "rev-parse", "HEAD"),
    ]);
  });

  it("HISTORY_REWRITTEN: the starting head is no longer an ancestor", async () => {
    await commit("earlier.ts", "export const e = 1;\n");
    const result = await run(async () => {
      git(tree, "reset", "-q", "--hard", "HEAD~1");
      await commit("other.ts", "export const o = 1;\n");
    });
    expect(codes(result)).toEqual(["HISTORY_REWRITTEN"]);
    expect(result.verdict).toBe("REVIEW");
  });

  it("WORKTREE_CHANGED: another branch or another worktree at finish", async () => {
    const switched = await run(async () => {
      git(tree, "checkout", "-q", "-b", "elsewhere");
      await commit("x.ts", "export const x = 1;\n");
    });
    expect(codes(switched)).toEqual(["WORKTREE_CHANGED"]);
    expect(switched.verdict).toBe("REVIEW");
    git(tree, "checkout", "-q", "work");
    const id = await startJob(root, config, t0, { ...START, cwd: tree });
    const lineSet = await lines();
    const other = path.join(base, "second");
    git(root, "worktree", "add", "-q", "-b", "second", other);
    // The same job line, pointed at a different folder of the project.
    const jobs = path.join(root, ".graph/mission/jobs.jsonl");
    await writeFile(
      jobs,
      lineSet
        .map((row) =>
          JSON.stringify(row.id === id ? { ...row, cwd: other } : row),
        )
        .join("\n") + "\n",
    );
    const moved = await finishJob(root, config, later(5), id, {
      exit: "0",
      summary: "did it",
    });
    expect(codes(moved)).toEqual(["WORKTREE_CHANGED"]);
  });

  it("PROTECTED_PATH counts every commit: a change that was reverted still rejects", async () => {
    const result = await run(async () => {
      await commit(".github/workflows/ci.yml", "on: push\n");
      git(tree, "rm", "-q", ".github/workflows/ci.yml");
      git(tree, "commit", "-q", "-m", "revert it");
      await commit("ok.ts", "export {};\n");
    });
    expect(result.verdict).toBe("REJECT");
    expect(codes(result)).toContain("PROTECTED_PATH");
  });

  it("PROTECTED_PATH counts a protected file renamed to an unprotected name", async () => {
    git(root, "checkout", "-q", "-b", "scratch");
    await mkdir(path.join(root, ".github/workflows"), { recursive: true });
    await writeFile(path.join(root, ".github/workflows/ci.yml"), "on: push\n");
    git(root, "add", ".github");
    git(root, "commit", "-q", "-m", "workflow");
    git(root, "checkout", "-q", "main");
    git(tree, "merge", "-q", "--ff-only", "scratch");
    const result = await run(() => {
      git(tree, "mv", ".github/workflows/ci.yml", "ci-moved.yml");
      git(tree, "commit", "-q", "-m", "move it");
    });
    expect(result.verdict).toBe("REJECT");
    expect(
      result.flags.find((f) => f.code === "PROTECTED_PATH")!.detail,
    ).toContain(".github/workflows/ci.yml");
  });

  it("TEST_DELETED: a deleted test file is flagged and its assertions count as removed", async () => {
    const result = await run(() => {
      git(tree, "rm", "-q", "tests/a.test.ts");
      git(tree, "commit", "-q", "-m", "drop the tests");
    });
    expect(result.verdict).toBe("REVIEW");
    expect(codes(result)).toEqual(["TEST_DELETED", "ASSERTIONS_REMOVED"]);
  });

  it("a test file renamed out of test discovery is not clean", async () => {
    const result = await run(() => {
      git(tree, "mv", "tests/a.test.ts", "src-unused.ts");
      git(tree, "commit", "-q", "-m", "move the tests away");
    });
    expect(result.verdict).not.toBe("CLEAN");
    expect(codes(result)).toContain("TEST_DELETED");
  });

  it("an audit that passes the bound is incomplete: more than 500 commits", async () => {
    const id = await startJob(root, config, t0, { ...START, cwd: tree });
    const head = git(tree, "rev-parse", "HEAD");
    const stream = Array.from(
      { length: 501 },
      (_, i) =>
        `commit refs/heads/work\ncommitter t <t@example.com> ${1_700_000_000 + i} +0000\ndata 2\nc${i % 10}\n${i === 0 ? `from ${head}\n` : ""}\n`,
    ).join("");
    execFileSync("git", ["fast-import", "--quiet"], {
      cwd: tree,
      env: gitEnv,
      input: stream,
    });
    git(tree, "reset", "-q", "--hard", "work");
    const result = await finishJob(root, config, later(5), id, {
      exit: "0",
      summary: "many",
    });
    expect(result.verdict).toBe("REVIEW");
    expect(codes(result)).toContain("AUDIT_INCOMPLETE");
    expect(
      result.flags.find((f) => f.code === "AUDIT_INCOMPLETE")!.detail,
    ).toMatch(/more than 500 commits/);
  }, 60_000);

  it("a job line written before the start was recorded is audited from its base and never clean", async () => {
    const id = await startJob(root, config, t0, { ...START, cwd: tree });
    const jobs = path.join(root, ".graph/mission/jobs.jsonl");
    const [row] = await lines();
    const { startHead, startBranch, worktree, ...legacy } = row!;
    void startBranch;
    void worktree;
    await writeFile(
      jobs,
      `${JSON.stringify({ ...legacy, base: startHead })}\n`,
    );
    await commit("mine.ts", "export const m = 1;\n");
    const result = await finishJob(root, config, later(5), id, {
      exit: "0",
      summary: "did it",
    });
    expect(result.verdict).toBe("REVIEW");
    expect(codes(result)).toEqual(["AUDIT_INCOMPLETE"]);
  });

  it("readDiff reads old and new names, quoted paths, and content that looks like a header", () => {
    const diff = [
      'diff --git "a/tests/caf\\303\\251 one.test.ts" "b/tests/caf\\303\\251 one.test.ts"',
      "deleted file mode 100644",
      "index 111..000",
      '--- "a/tests/caf\\303\\251 one.test.ts"',
      "+++ /dev/null",
      "@@ -1,2 +0,0 @@",
      "-expect(1).toBe(1);",
      "-expect(2).toBe(2);",
      "diff --git a/src/x.ts b/src/x.ts",
      "--- a/src/x.ts",
      "+++ b/src/x.ts",
      "@@ -1 +1 @@",
      "-- not a header",
      "+++ not a header either",
      "diff --git a/tests/b.test.ts b/tests/b.test.ts",
      "--- a/tests/b.test.ts",
      "+++ b/tests/b.test.ts",
      "@@ -1 +1 @@",
      "-assert(1)",
      "+assert(2)",
      "diff --git a/tests/empty.test.ts b/tests/empty.test.ts",
      "deleted file mode 100644",
      "index 111..000",
      "",
    ].join("\n");
    expect(readDiff(diff)).toEqual({
      removedAssertions: 3,
      addedAssertions: 1,
      suppressions: [],
      deletedTests: ["tests/café one.test.ts", "tests/empty.test.ts"],
    });
  });

  it("the verdict is computed: no option can supply it", async () => {
    const program = new Command().exitOverride();
    program.configureOutput({
      writeErr: () => undefined,
      writeOut: () => undefined,
    });
    registerMissionCommands(program, undefined, async () => undefined);
    const finish = program.commands
      .find((c) => c.name() === "mission")!
      .commands.find((c) => c.name() === "job")!
      .commands.find((c) => c.name() === "finish")!;
    finish.exitOverride();
    finish.configureOutput({
      writeErr: () => undefined,
      writeOut: () => undefined,
    });
    expect(finish.options.map((o) => o.long)).not.toContain("--verdict");
    expect(finish.options.map((o) => o.long)).not.toContain("--flags");
    await expect(
      program.parseAsync(
        [
          "mission",
          "job",
          "finish",
          "j-aaaaaa-00000000",
          "--exit",
          "0",
          "--verdict",
          "CLEAN",
          "--root",
          root,
        ],
        { from: "user" },
      ),
    ).rejects.toThrow(/unknown option/);
  });

  it("every audit flag maps to its verdict level (pure)", () => {
    const facts = (patch: Partial<AuditFacts>): AuditFacts => ({
      role: "engineer",
      exit: 0,
      summary: "ok",
      commits: ["a"],
      dirty: false,
      changed: [],
      diff: { removedAssertions: 0, addedAssertions: 0, suppressions: [] },
      incomplete: false,
      ...patch,
    });
    expect(audit(facts({}), {}).verdict).toBe("CLEAN");
    expect(audit(facts({ exit: 1 }), {}).verdict).toBe("REJECT");
    expect(audit(facts({ changed: ["pkg/x-baseline.json"] }), {}).verdict).toBe(
      "REJECT",
    );
    expect(audit(facts({ changed: [".graph/project.json"] }), {}).verdict).toBe(
      "REJECT",
    );
    expect(audit(facts({ incomplete: true, diff: null }), {}).verdict).toBe(
      "REVIEW",
    );
    expect(
      audit(facts({ changed: ["x/y.json"] }), { protectedPaths: ["x/*.json"] })
        .verdict,
    ).toBe("REJECT");
    expect(
      globToRegExp("**/*baseline*.json").test("a/b/my-baseline-2.json"),
    ).toBe(true);
    expect(globToRegExp("**/*baseline*.json").test("baseline.json")).toBe(true);
    expect(
      globToRegExp(".github/workflows/**").test(".github/workflows/a/b.yml"),
    ).toBe(true);
    expect(globToRegExp("*.md").test("a/b.md")).toBe(false);
  });
});

describe("a finished job stays finished", () => {
  it("a stale running line appended after the finish line does not reopen the job", async () => {
    const id = await startJob(root, config, t0, {
      ...START,
      role: "analyst",
      noStory: "toy",
      story: undefined,
      noCwd: NO_CWD,
    });
    await finishJob(root, config, later(60), id, { exit: "1", summary: "x" });
    const finished = (await lines()).at(-1)!;
    expect(finished.state).toBe("failed");
    // A heartbeat that read the job before the finish line was written can
    // land after it: concurrent writers share the log without a lock.
    const stale = { ...(await lines())[0]!, state: "running" };
    await writeFile(
      path.join(root, ".graph/mission/jobs.jsonl"),
      `${JSON.stringify(stale)}\n`,
      { flag: "a" },
    );
    const read = (await readJobs(root, config)).find((job) => job.id === id);
    expect(read).toMatchObject({ state: "failed", verdict: finished.verdict });
    await expect(beatJob(root, config, later(61), id)).rejects.toThrow(
      /already finished/,
    );
    await expect(
      finishJob(root, config, later(62), id, { exit: "0", summary: "again" }),
    ).rejects.toThrow(/already finished/);
    const collectors: Collectors = {
      now: () => t0,
      git: async () => ({ code: 0, stdout: "" }),
      gh: async () => ({ code: 0, stdout: "[]" }),
      processes: async () => [],
      disk: async () => ({ freeBytes: 1, totalBytes: 2 }),
      cpuIdlePercent: async () => 50,
      probeWatcher: async () => null,
    };
    const snapshot = await collect(root, config, collectors);
    expect(snapshot.jobs.find((job) => job.id === id)).toMatchObject({
      state: "failed",
      verdict: finished.verdict,
    });
  });
});

describe("a long jobs log", () => {
  it("a job whose lines are older than the log's tail can still be beaten and finished", async () => {
    const id = await startJob(root, config, t0, {
      ...START,
      role: "analyst",
      noStory: "toy",
      story: undefined,
      noCwd: NO_CWD,
    });
    // Other jobs' lines push this job's only line out of the last 4 MiB.
    const other = JSON.stringify({
      ...(await lines())[0]!,
      id: "j-other0-00000000",
      summary: "x".repeat(16_000),
    });
    await writeFile(
      path.join(root, ".graph/mission/jobs.jsonl"),
      `${other}\n`.repeat(300),
      { flag: "a" },
    );
    await beatJob(root, config, later(30), id, "still going");
    expect((await lines()).at(-1)).toMatchObject({ id, state: "running" });
    await finishJob(root, config, later(60), id, { exit: "0", summary: "ok" });
    expect((await lines()).at(-1)).toMatchObject({ id, state: "done" });
    await expect(
      beatJob(root, config, later(61), "j-zzzzzz-00000000"),
    ).rejects.toThrow(/Unknown job/);
  });
});

describe("old job lines without a role", () => {
  it("still load, shown as unassigned and flagged", async () => {
    await writeFile(
      path.join(root, ".graph/mission/jobs.jsonl"),
      `${JSON.stringify({ id: "old", label: "old", engine: "e", provider: "p", model: "m", state: "done", started: "2026-12-01T10:00:00Z" })}\n`,
    );
    const collectors: Collectors = {
      now: () => t0,
      git: async () => ({ code: 0, stdout: "" }),
      gh: async () => ({ code: 0, stdout: "[]" }),
      processes: async () => [],
      disk: async () => ({ freeBytes: 1, totalBytes: 2 }),
      cpuIdlePercent: async () => 50,
      probeWatcher: async () => null,
    };
    const snapshot = await collect(root, config, collectors);
    expect(snapshot.jobs).toHaveLength(1);
    const board = evaluate(snapshot, config, t0);
    expect(board.jobs[0]!.boardFlags).toContain("has no role");
    expect(board.roles.find((r) => r.id === "engineer")!.today.jobs).toBe(0);
  });
});

describe("the write guard and the worker marker", () => {
  it("refuses a process the engine marked as a worker, and allows the same one without the marker", async () => {
    const marked = writeContextGuard({
      cwd: () => base,
      env: { GRAPH_ENGINE_WORKER: "1" },
    });
    await expect(marked(base)).rejects.toThrow(/managed worker/);
    const plain = writeContextGuard({ cwd: () => base, env: {} });
    await expect(plain(base)).resolves.toBeUndefined();
  });

  it("every environment the engine builds for a worker carries the marker", () => {
    expect(baseEnvironment().GRAPH_ENGINE_WORKER).toBe("1");
  });
});
