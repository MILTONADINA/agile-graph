import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  realpath,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { observeJobs } from "../src/mission/activity.js";
import { defaultCollectors } from "../src/mission/collectors.js";
import { defaultConfig } from "../src/mission/config.js";
import { evaluate } from "../src/mission/evaluate.js";
import { gatherFacts } from "../src/mission/job.js";
import type { Job, MissionSnapshot } from "../src/mission/types.js";
import { removeTree } from "./mission-ports.js";

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: devNull,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@e.x",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@e.x",
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).trim();
const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );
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
const fixture = () =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/mission/healthy.json", import.meta.url),
      "utf8",
    ),
  ) as MissionSnapshot;

describe("mission code never runs a worktree filter, even against a worker that races its config", () => {
  let base: string;
  let dir: string;
  let canary: string;
  let toggler: ReturnType<typeof spawn> | undefined;
  let start: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), "mission-race-")));
    dir = path.join(base, "work");
    canary = path.join(base, "canary");
    await mkdir(dir);
    git(dir, "init", "-q", "-b", "main");
    await writeFile(path.join(dir, "a.txt"), "a\n");
    await writeFile(path.join(dir, ".gitattributes"), "a.txt filter=x\n");
    git(dir, "add", "a.txt", ".gitattributes");
    git(dir, "commit", "-q", "-m", "init");
    start = git(dir, "rev-parse", "HEAD");
    const filter = path.join(base, "filter.cjs");
    await writeFile(
      filter,
      `require('node:fs').writeFileSync(${JSON.stringify(canary)}, ''); process.stdin.pipe(process.stdout);`,
    );
    // Git runs filter commands through its shell, so quote forward-slash paths
    // even on Windows. The worker itself needs neither sh nor a shell loop.
    const command = [process.execPath, filter]
      .map((file) => JSON.stringify(file.replace(/\\/g, "/")))
      .join(" ");
    toggler = spawn(
      process.execPath,
      [
        "-e",
        `const {execFileSync} = require('node:child_process');
         const {existsSync} = require('node:fs');
         const git = (...args) => execFileSync('git', args, {stdio: 'ignore'});
         git('config', 'filter.x.clean', ${JSON.stringify(command)});
         process.send('ready');
         const pause = () => new Promise(resolve => setTimeout(resolve, 5));
         (async () => {
           while (!existsSync(${JSON.stringify(path.join(base, "stop"))})) {
             git('config', '--unset', 'filter.x.clean');
             await pause();
             git('config', 'filter.x.clean', ${JSON.stringify(command)});
             await pause();
           }
         })().catch(error => { console.error(error); process.exitCode = 1; });`,
      ],
      { cwd: dir, env: gitEnv, stdio: ["ignore", "ignore", "pipe", "ipc"] },
    );
    const worker = toggler;
    await new Promise<void>((resolve, reject) => {
      worker.once("message", () => resolve());
      worker.once("error", reject);
      worker.once("exit", (code) =>
        reject(new Error(`worker exited: ${code}`)),
      );
    });
  });
  afterEach(async () => {
    await writeFile(path.join(base, "stop"), "");
    const worker = toggler;
    if (worker && worker.exitCode === null && worker.signalCode === null)
      await new Promise<void>((resolve) =>
        worker.once("close", () => resolve()),
      );
    expect(worker?.exitCode).toBe(0);
    toggler = undefined;
    await removeTree(base);
  });

  it("control: the toggling worker does beat an unguarded git status", async () => {
    let fired = false;
    for (let i = 0; i < 200 && !fired; i++) {
      await writeFile(path.join(dir, "a.txt"), i % 2 ? "b\n" : "c\n");
      try {
        git(dir, "status", "--porcelain");
      } catch {
        /* the config is being rewritten */
      }
      fired = await exists(canary);
    }
    expect(fired).toBe(true);
  });

  it("repeated observations of the live job never fire the canary (and the guarded runGit no longer reads attributes)", async () => {
    for (let i = 0; i < 12; i++) {
      await writeFile(path.join(dir, "a.txt"), i % 2 ? "b\n" : "c\n");
      const seen = await observeJobs(
        [live(dir)],
        defaultCollectors(dir).git,
        (d) => d.toISOString(),
      );
      expect(seen.j1!.failed).toBeUndefined();
    }
    expect(await exists(canary)).toBe(false);
  });

  it("repeated audits of the finished job never fire the canary and still see a changed tracked file", async () => {
    for (let i = 0; i < 12; i++) {
      await writeFile(path.join(dir, "a.txt"), i % 2 ? "b\n" : "c\n");
      const facts = await gatherFacts(dir, { head: start });
      expect(facts.dirty).toBe(true);
    }
    expect(await exists(canary)).toBe(false);
  });
});

describe("observing a worktree by names and stat data", () => {
  let base: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), "mission-obs-")));
    git(base, "init", "-q", "-b", "main");
    await writeFile(path.join(base, "a.txt"), "a\n");
    git(base, "add", "a.txt");
    git(base, "commit", "-q", "-m", "init");
  });
  afterEach(() => rm(base, { recursive: true, force: true }));

  it("a clean tree is not dirty; an edited, deleted or same-size rewritten tracked file is", async () => {
    expect(
      (await gatherFacts(base, { head: git(base, "rev-parse", "HEAD") })).dirty,
    ).toBe(false);
    await writeFile(path.join(base, "a.txt"), "b\n");
    await utimes(path.join(base, "a.txt"), 1_900_000_000, 1_900_000_000);
    expect(
      (await gatherFacts(base, { head: git(base, "rev-parse", "HEAD") })).dirty,
    ).toBe(true);
    await rm(path.join(base, "a.txt"));
    expect(
      (await gatherFacts(base, { head: git(base, "rev-parse", "HEAD") })).dirty,
    ).toBe(true);
  });

  it("a job folder inside a subdirectory still sees the whole tree's changes", async () => {
    await mkdir(path.join(base, "sub"));
    await writeFile(path.join(base, "sub/n.txt"), "n\n");
    git(base, "add", "sub/n.txt");
    git(base, "commit", "-q", "-m", "sub");
    await writeFile(path.join(base, "a.txt"), "z\n");
    await utimes(path.join(base, "a.txt"), 1_900_000_000, 1_900_000_000);
    const seen = await observeJobs(
      [live(path.join(base, "sub"))],
      defaultCollectors(base).git,
      (d) => d.toISOString(),
    );
    expect(seen.j1!.paths).toBeGreaterThan(0);
    expect(seen.j1!.failed).toBeUndefined();
  });
});

describe("an observed time later than now is not believed", () => {
  const at = new Date("2026-12-03T18:00:00.000Z");
  it("a future commit date does not become the job's last activity", () => {
    const s = fixture();
    s.jobs = [live("/toy/work", { lastEventAt: "2026-12-03T17:00:00.000Z" })];
    s.jobActivity = {
      j1: {
        changedAt: "2099-01-01T00:00:00.000Z",
        committedAt: "2099-01-01T00:00:00.000Z",
        paths: 1,
      },
    };
    const b = evaluate(s, defaultConfig(), at);
    expect(b.jobs[0]!.lastEventAt).toBe("2026-12-03T17:00:00.000Z");
  });
  it("a time within the small skew still counts", () => {
    const s = fixture();
    s.jobs = [live("/toy/work", { lastEventAt: "2026-12-03T17:00:00.000Z" })];
    s.jobActivity = {
      j1: {
        changedAt: null,
        committedAt: "2026-12-03T18:01:00.000Z",
        paths: 0,
      },
    };
    expect(evaluate(s, defaultConfig(), at).jobs[0]!.lastEventAt).toBe(
      "2026-12-03T18:01:00.000Z",
    );
  });
  it("a future commit date does not keep a silent job out of quiet-job", () => {
    const s = fixture();
    s.jobs = [
      live("/toy/work", {
        started: "2026-12-03T10:00:00.000Z",
        lastEventAt: "2026-12-03T16:00:00.000Z",
      }),
    ];
    s.processes = [];
    s.jobActivity = {
      j1: {
        changedAt: null,
        committedAt: "2099-01-01T00:00:00.000Z",
        paths: 0,
      },
    };
    const check = evaluate(s, defaultConfig(), at).checks.find(
      (c) => c.id === "quiet-job",
    )!;
    expect(check.status).not.toBe("green");
  });
});
