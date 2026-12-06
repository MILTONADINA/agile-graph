import { execFileSync } from "node:child_process";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadBoard } from "../src/mission/board.js";
import { defaultCollectors } from "../src/mission/collectors.js";
import { defaultConfig } from "../src/mission/config.js";
import {
  gitEnvironment,
  hardenedGitArgs,
  neutralisedConfig,
  runGit,
} from "../src/mission/git.js";
import { finishJob, startJob } from "../src/mission/job.js";
import { listWorktreeFiles } from "../src/mission/worktree.js";
import { runWatch, type WatchDeps } from "../src/mission/watch.js";
import { removeTree } from "./mission-ports.js";

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@e.x",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@e.x",
  GIT_CONFIG_GLOBAL: devNull,
};
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
const exists = (file: string) =>
  stat(file).then(
    () => true,
    () => false,
  );
const nodeCommand = (script: string) =>
  [process.execPath, script]
    .map((file) => JSON.stringify(file.replace(/\\/g, "/")))
    .join(" ");

describe("the git wrapper's arguments", () => {
  it("neutralises the repository's config and never pages or runs an external diff", () => {
    const args = hardenedGitArgs(["-C", "/x", "log", "-1", "--format=%H"]);
    expect(args[0]).toBe("--no-pager");
    const settings = args.filter((_, i) => args[i - 1] === "-c");
    for (const wanted of [
      "core.fsmonitor=false",
      `core.excludesFile=${devNull}`,
      "core.pager=cat",
      "diff.external=",
      "log.showSignature=false",
      "gpg.program=",
      "gpg.ssh.program=",
      "gpg.x509.program=",
      "core.sshCommand=false",
      "credential.helper=",
      "protocol.ext.allow=never",
    ])
      expect(settings).toContain(wanted);
    expect(settings.some((s) => s.startsWith("core.hooksPath="))).toBe(true);
    // diff, log and show never run an external diff or a textconv filter.
    expect(args.slice(args.indexOf("log"))).toEqual([
      "log",
      "--no-show-signature",
      "--no-ext-diff",
      "--no-textconv",
      "-1",
      "--format=%H",
    ]);
    expect(hardenedGitArgs(["rev-parse", "HEAD"]).join(" ")).not.toContain(
      "--no-textconv",
    );
    expect(neutralisedConfig().length).toBeGreaterThan(12);
  });
  it("preserves Windows process variables but strips case-insensitive Git selectors", () => {
    const inherited = {
      SystemRoot: "C:\\Windows",
      PATHEXT: ".COM;.EXE;.BAT;.CMD",
      USERPROFILE: "C:\\Users\\runner",
      Path: "C:\\Program Files\\Git\\cmd",
    };
    const clean = gitEnvironment({
      ...inherited,
      git_dir: "elsewhere",
      Git_Config_Global: "untrusted",
    });
    expect(clean).toMatchObject(inherited);
    expect(clean.git_dir).toBeUndefined();
    expect(clean.Git_Config_Global).toBeUndefined();
    expect(neutralisedConfig()).toContain(`core.hooksPath=${devNull}`);
    expect(neutralisedConfig()).toContain(`core.attributesFile=${devNull}`);
    expect(hardenedGitArgs(["show", "HEAD"])).toContain("--no-show-signature");
    expect(hardenedGitArgs(["diff", "HEAD"])).not.toContain(
      "--no-show-signature",
    );
  });
});

describe(
  "a repository that names a program in its own config is never made to run it",
  { timeout: 120_000 },
  () => {
    let base: string;
    let root: string;
    let tree: string;
    let canary: string;
    const t0 = new Date("2026-12-03T10:00:00.000Z");
    beforeEach(async () => {
      base = await realpath(
        await mkdtemp(path.join(tmpdir(), "mission-canary-")),
      );
      root = path.join(base, "p");
      canary = path.join(base, "CANARY");
      await mkdir(path.join(root, ".graph/mission"), { recursive: true });
      for (const name of ["jobs", "decisions", "dispositions"])
        await writeFile(path.join(root, ".graph/mission", `${name}.jsonl`), "");
      await writeFile(
        path.join(root, ".graph/mission/stories.json"),
        JSON.stringify({ stories: [{ id: "s1", title: "T", item: "core" }] }),
      );
      git(root, "init", "-q", "-b", "main");
      await writeFile(path.join(root, "a.txt"), "a\n");
      git(root, "add", "a.txt");
      git(root, "commit", "-q", "-m", "init");
      tree = path.join(base, "wt");
      git(root, "worktree", "add", "-q", "-b", "work", tree);
      // Armed after the repository exists: any git that honours it runs the script.
      const script = path.join(base, "monitor.cjs");
      await writeFile(
        script,
        `require('node:fs').writeFileSync(${JSON.stringify(canary)}, ''); process.stdout.write('\\0');`,
      );
      git(root, "config", "core.fsmonitor", nodeCommand(script));
      git(root, "config", "core.pager", nodeCommand(script));
      git(root, "config", "diff.external", nodeCommand(script));
      git(root, "config", "core.hooksPath", base);
    });
    afterEach(() => removeTree(base));

    it("lists tracked names only without consulting ignore files", async () => {
      const external = path.join(base, "external-ignore");
      await writeFile(external, "secretname\n");
      await writeFile(path.join(root, ".gitignore"), "othername\n");
      await writeFile(path.join(root, "secretname"), "toy\n");
      await writeFile(path.join(root, "othername"), "toy\n");
      git(root, "config", "core.excludesFile", external);
      const calls: string[][] = [];
      const names = await listWorktreeFiles(async (args) => {
        calls.push(args);
        return runGit(args);
      }, root);
      expect(names).toEqual(["a.txt"]);
      expect(calls.flat()).not.toContain("--exclude-standard");
      expect(calls.flat()).not.toContain("--others");
    });

    it("the canary really fires for an unguarded git (the test is not vacuous)", async () => {
      await writeFile(path.join(root, "b.txt"), "b\n");
      execFileSync("git", ["status"], { cwd: root, env });
      expect(await exists(canary)).toBe(true);
    });
    it("mission job start and finish read the job's folder without running it", async () => {
      const config = defaultConfig();
      const id = await startJob(root, config, t0, {
        role: "engineer",
        story: "s1",
        summary: "x",
        engine: "e",
        provider: "p",
        model: "m",
        effort: "low",
        cwd: tree,
      });
      await writeFile(path.join(tree, "f.ts"), "export {};\n");
      // The test's own git is guarded too, or it would fire the canary itself.
      const own = [
        "-c",
        "core.fsmonitor=false",
        "-c",
        `core.hooksPath=${devNull}`,
      ];
      git(tree, ...own, "add", "f.ts");
      git(tree, ...own, "commit", "-q", "-m", "f");
      await finishJob(root, config, new Date(t0.getTime() + 5000), id, {
        exit: "0",
        summary: "done",
      });
      expect(await exists(canary)).toBe(false);
    });
    it("a board read with that repository as the project does not run it", async () => {
      const board = await loadBoard(root, {
        ...defaultCollectors(root),
        cpuIdlePercent: async () => 90,
      });
      expect(board.checks.length).toBeGreaterThan(0);
      expect(await exists(canary)).toBe(false);
    });
    it("one watcher poll does not run it", async () => {
      const deps: WatchDeps = {
        collectors: {
          ...defaultCollectors(root),
          cpuIdlePercent: async () => 90,
          probeWatcher: async () => null,
        },
        sleep: async () => undefined,
        runJudgement: async () => ({ ok: true, stdout: "" }),
        write: () => undefined,
        error: () => undefined,
        signal: new AbortController().signal,
        endpoint: {
          probe: async () => null,
          listen: async () => ({
            held: true,
            handle: { port: 50000, release: async () => undefined },
          }),
        },
      };
      await runWatch({ root, intervalSeconds: 60, once: true }, deps);
      expect(await exists(canary)).toBe(false);
    });
    describe("a filter the repository adds, or that discovery cannot list", () => {
      const arm = async () => {
        const filter = path.join(base, "filter.cjs");
        await writeFile(
          filter,
          `require('node:fs').writeFileSync(${JSON.stringify(canary)}, ''); process.stdin.pipe(process.stdout);`,
        );
        await writeFile(path.join(root, ".gitattributes"), "a.txt filter=x\n");
        git(root, "config", "filter.x.clean", nodeCommand(filter));
        await writeFile(path.join(root, "a.txt"), "z\n");
      };
      it("the canary really fires for an unguarded git with a clean filter", async () => {
        await arm();
        execFileSync("git", ["-c", "core.fsmonitor=false", "status"], {
          cwd: root,
          env,
        });
        expect(await exists(canary)).toBe(true);
      });
      it("a filter added right after an earlier call is never run", async () => {
        expect((await runGit(["-C", root, "status"])).code).toBe(0);
        await arm();
        await runGit(["-C", root, "status"]);
        await runGit(["-C", root, "diff"]);
        expect(await exists(canary)).toBe(false);
      });
      it("a listing that overflows refuses the call instead of running with part of the list", async () => {
        await arm();
        const result = await runGit(["-C", root, "status"], { maxBuffer: 8 });
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("filter discovery");
        expect(await exists(canary)).toBe(false);
      });
      it("a listing that fails refuses the call", async () => {
        await arm();
        await appendFile(path.join(root, ".git/config"), "[broken\n");
        const result = await runGit(["-C", root, "status"]);
        expect(result.code).not.toBe(0);
        expect(result.stderr).toContain("filter discovery");
        expect(await exists(canary)).toBe(false);
      });
    });
    it("runGit itself leaves the canary alone, even for status, diff and log", async () => {
      await writeFile(path.join(root, "a.txt"), "changed\n");
      for (const args of [["status"], ["diff"], ["log", "-p", "-1"]])
        await runGit(["-C", root, ...args]);
      expect(await exists(canary)).toBe(false);
    });
  },
);

describe("repository-selected signature verifiers", () => {
  let base: string;
  let canary: string;
  beforeEach(async () => {
    base = await realpath(
      await mkdtemp(path.join(tmpdir(), "mission-signature-")),
    );
    canary = path.join(base, "CANARY");
    git(base, "init", "-q", "-b", "main");
    const tree = git(base, "mktree");
    // A synthetic signed object, not a real key or a cryptographic claim.
    const commit = execFileSync(
      "git",
      ["hash-object", "-t", "commit", "-w", "--stdin"],
      {
        cwd: base,
        env,
        encoding: "utf8",
        input: `tree ${tree}\nauthor t <t@e.x> 1700000000 +0000\ncommitter t <t@e.x> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n dG95\n -----END PGP SIGNATURE-----\n\ntoy signed commit\n`,
      },
    ).trim();
    git(base, "update-ref", "refs/heads/main", commit);
    const verifier = path.join(base, "verifier.cjs");
    // Git for Windows also interprets executable scripts' env/node shebang.
    await writeFile(
      verifier,
      `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(canary)}, ''); process.stdin.resume();\n`,
    );
    await chmod(verifier, 0o755);
    git(base, "config", "log.showSignature", "true");
    git(base, "config", "gpg.program", verifier.replace(/\\/g, "/"));
  });
  afterEach(() => removeTree(base));

  it("control: plain Git runs the configured verifier for a signed commit", async () => {
    git(base, "log", "-1", "--format=%cI", "HEAD", "--");
    expect(await exists(canary)).toBe(true);
  });
  it.each(["log", "show"])(
    "mission %s never runs the verifier",
    async (command) => {
      const result = await runGit([
        "-C",
        base,
        command,
        "-1",
        "--format=%cI",
        "HEAD",
        "--",
      ]);
      expect(result.code, result.stderr).toBe(0);
      expect(result.stdout).toContain("2023-11-14");
      expect(await exists(canary)).toBe(false);
    },
  );
});

describe("nothing else in the mission module starts git", () => {
  it("only git.ts calls git through a child process", async () => {
    const directory = path.join(__dirname, "../src/mission");
    const offenders: string[] = [];
    for (const name of await readdir(directory)) {
      if (!name.endsWith(".ts") || name === "git.ts") continue;
      const source = await readFile(path.join(directory, name), "utf8");
      // A call whose program is the literal git, however the helper is named.
      if (
        /\b(?:execFile|execFileSync|spawn|spawnSync|exec|execSync|run|runTool|command)\w*\(\s*(?:[\w.]+\s*,\s*)?["'`]git["'`]\s*,/.test(
          source,
        )
      )
        offenders.push(`${name}: calls git directly`);
      if (
        /node:child_process/.test(source) &&
        /(?:execFile|execFileSync|spawn|spawnSync|exec|execSync)\w*\(\s*["'`]git/.test(
          source,
        )
      )
        offenders.push(`${name}: starts git`);
    }
    expect(offenders).toEqual([]);
  });
});
