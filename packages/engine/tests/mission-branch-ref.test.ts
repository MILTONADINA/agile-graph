import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collect } from "../src/mission/collectors.js";
import { defaultConfig } from "../src/mission/config.js";
import { evaluate } from "../src/mission/evaluate.js";
import { resolveBranchCommit } from "../src/mission/git.js";
import type { Collectors, MissionConfig } from "../src/mission/types.js";

const now = new Date("2026-12-03T12:00:00-06:00");
let base: string;
let repo: string;

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.test",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.test",
  GIT_AUTHOR_DATE: "2026-12-03T10:00:00-06:00",
  GIT_COMMITTER_DATE: "2026-12-03T10:00:00-06:00",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
async function commit(files: Record<string, string>, message: string) {
  for (const [file, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
    await writeFile(path.join(repo, file), text);
  }
  git("add", ...Object.keys(files));
  git("commit", "-q", "-m", message);
}
const spec = `# Toy\n\n- ID: toy\n- Status: implemented\n- Area: ctx\n\n## Problem\n\nx\n\n## Acceptance criteria\n\n- AC1: one\n  - Test: tests/a.test.ts :: works\n\n## Security considerations\n\nx\n\n## Non-goals\n\nx\n`;
const realGit = (): Collectors => ({
  now: () => now,
  git: async (args) => {
    try {
      return { code: 0, stdout: git(...args) + "\n" };
    } catch (error) {
      const e = error as { status?: number; stdout?: string };
      return { code: e.status ?? 127, stdout: e.stdout ?? "" };
    }
  },
  gh: async () => ({ code: 0, stdout: "[]" }),
  processes: async () => [],
  disk: async () => ({ freeBytes: 50, totalBytes: 100 }),
  cpuIdlePercent: async () => 70,
});
async function board(config: MissionConfig, evidence: string[]) {
  const dir = path.join(repo, ".graph/mission");
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "roadmap.json"),
    JSON.stringify({
      updated: "2026-12-03T11:00:00-06:00",
      milestones: [
        {
          id: "m1",
          name: "First",
          target: "2027-01-01",
          items: evidence.map((e, i) => ({
            id: `it${i}`,
            name: `it${i}`,
            weight: 1,
            progress: 100,
            evidence: e,
          })),
        },
      ],
    }),
  );
  const snapshot = await collect(repo, config, realGit());
  return { snapshot, result: evaluate(snapshot, config, now) };
}
const status = (result: ReturnType<typeof evaluate>, id: string) =>
  result.checks.find((c) => c.id === id)?.status;

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "mission-branch-ref-"));
  repo = path.join(base, "project");
  await mkdir(repo, { recursive: true });
  git("init", "-q", "-b", "base");
  await commit({ "tests/a.test.ts": "// toy\n" }, "feat: seed");
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("a configured branch resolves by exact ref to a commit id", () => {
  it("a tag spelled refs/heads/main does not stand in for a missing main", async () => {
    git("checkout", "-q", "-b", "side");
    await commit({ "specs/ctx/a.md": spec }, "feat: side spec");
    const side = git("rev-parse", "HEAD");
    git("tag", "v1.0.0");
    git("tag", "refs/heads/main", side);
    git("checkout", "-q", "base");
    expect(git("rev-parse", "refs/heads/main")).toBe(side);
    const { snapshot, result } = await board(defaultConfig(), [
      "specs:ctx",
      "tag:v1.0.0",
    ]);
    expect(snapshot.failedSources).toContain("git");
    expect(snapshot.failureDetail.git).toBe("branch main was not found");
    expect(snapshot.lastCommitAt).toBeNull();
    expect(snapshot.merges).toEqual([]);
    expect(snapshot.trailerIndex).toEqual([]);
    expect(snapshot.derived["specs:ctx"]).toMatchObject({ met: 0, total: 0 });
    expect(snapshot.derived["specs:ctx"]!.reasons).toEqual([
      "branch main was not found",
    ]);
    expect(snapshot.derived["tag:v1.0.0"]).toMatchObject({ met: 0 });
    expect(status(result, "merge-gap")).toBe("red");
    expect(status(result, "roadmap-freshness")).toBe("red");
    for (const item of result.milestones[0]!.items)
      expect(item.countedProgress).toBe(0);
  });

  it("the normal case still reads main", async () => {
    git("branch", "-m", "base", "main");
    await commit({ "specs/ctx/a.md": spec }, "feat: spec");
    const id = git("rev-parse", "HEAD");
    expect(await resolveBranchCommit(realGit().git, "main")).toBe(id);
    const { snapshot, result } = await board(defaultConfig(), ["specs:ctx"]);
    expect(snapshot.failedSources).not.toContain("git");
    expect(snapshot.derived["specs:ctx"]).toMatchObject({ met: 1, total: 1 });
    expect(snapshot.lastCommitAt).toBeTruthy();
    expect(status(result, "merge-gap")).toBe("green");
  });

  it("a remote-tracking ref resolves, and one that is only a tag does not", async () => {
    await commit({ "specs/ctx/a.md": spec }, "feat: spec");
    const id = git("rev-parse", "HEAD");
    git("update-ref", "refs/remotes/origin/main", id);
    const config = {
      ...defaultConfig(),
      mainBranch: "refs/remotes/origin/main",
    };
    expect(await resolveBranchCommit(realGit().git, config.mainBranch)).toBe(
      id,
    );
    const ok = await board(config, ["specs:ctx"]);
    expect(ok.snapshot.failedSources).not.toContain("git");
    expect(ok.snapshot.derived["specs:ctx"]).toMatchObject({ met: 1 });

    git("update-ref", "-d", "refs/remotes/origin/main");
    git("tag", "refs/remotes/origin/main", id);
    expect(
      await resolveBranchCommit(realGit().git, config.mainBranch),
    ).toBeNull();
    const bad = await board(config, ["specs:ctx"]);
    expect(bad.snapshot.failedSources).toContain("git");
    expect(bad.snapshot.failureDetail.git).toBe(
      "branch refs/remotes/origin/main was not found",
    );
    expect(bad.snapshot.derived["specs:ctx"]).toMatchObject({
      met: 0,
      total: 0,
    });
  });

  it("the batch branch is resolved the same way", async () => {
    git("branch", "-m", "base", "main");
    git("checkout", "-q", "-b", "work");
    await commit({ "w.txt": "w" }, "feat: work");
    const work = git("rev-parse", "HEAD");
    git("checkout", "-q", "main");
    const config = { ...defaultConfig(), batchBranch: "batch" };
    // A tag named like the batch ref must not become the batch branch.
    git("tag", "refs/heads/batch", work);
    const missing = await board(config, []);
    expect(missing.snapshot.batchCommits).toEqual([]);
    expect(missing.snapshot.failedSources).toContain("git");
    expect(missing.snapshot.failureDetail.git).toBe(
      "branch batch was not found",
    );
    git("tag", "-d", "refs/heads/batch");
    git("branch", "batch", work);
    const real = await board(config, []);
    expect(real.snapshot.failedSources).not.toContain("git");
    expect(real.snapshot.batchCommits.map((c) => c.sha)).toEqual([work]);
  });
});
