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
      base: git(root, "rev-parse", "main"),
    });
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
    });
    expect((await lines())[0]).toMatchObject({
      id: free,
      flags: [{ code: "NO_STORY", detail: "a spike" }],
    });
    const build = await startJob(root, config, t0, START);
    const review = await startJob(root, config, t0, {
      ...START,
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
      commits: ["deadbeef"], // ignored: git is the source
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
    const id = await startJob(root, config, t0, { ...START, role: "analyst" });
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

  it("a job without a worktree takes its commits from --commit", async () => {
    const id = await startJob(root, config, t0, START);
    await finishJob(root, config, later(5), id, {
      exit: "0",
      summary: "x",
      commits: ["abcdef1"],
    });
    expect((await lines()).at(-1)).toMatchObject({
      verdict: "CLEAN",
      commits: ["abcdef1"],
    });
    const other = await startJob(root, config, t0, START);
    await expect(
      finishJob(root, config, later(5), other, { exit: "0", commits: ["zz"] }),
    ).rejects.toThrow(/commit id/);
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
