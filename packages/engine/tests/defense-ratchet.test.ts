import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import * as util from "../src/util.js";
import { nodeFs } from "../src/defense/node-deps.js";
import { nodeGit } from "../src/defense/node-git.js";
import { checkRatchet, type GitReader } from "../src/defense/ratchet.js";
import {
  cleanup,
  clone,
  NOW,
  rcpt,
  toyRoot,
  validMatrix,
  validReport,
  writeFiles,
  type Json,
} from "./defense-gate-fixtures.js";

afterEach(cleanup);
const MATRIX = ".graph/defense/matrix.json";
const REPORT = ".graph/defense/report.json";
const RATCHET = ".graph/defense/ratchet.json";
const BASELINE = "baselines/toy.json";
const git = (root: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-C",
      root,
      "-c",
      "user.email=t@example.test",
      "-c",
      "user.name=Toy",
      ...args,
    ],
    { stdio: "pipe" },
  ).toString();
const gates = {
  platform: "posix" as const,
  now: () => NOW,
  fs: nodeFs,
  git: nodeGit,
};

const config = (
  protectedEntries: Json[] = [
    { file: BASELINE, kind: "entries", path: "findings" },
    { file: BASELINE, kind: "number", path: "limits.coverage" },
    { file: BASELINE, kind: "ceiling", path: "limits.warnings" },
    { file: BASELINE, kind: "allow-list", path: "allow" },
  ],
) => ({ schemaVersion: 1, protected: protectedEntries });
const baseline = (): Json => ({
  findings: ["a-1", "a-2"],
  limits: { coverage: 80, warnings: 5 },
  allow: { "toy/path": "reviewed" },
});

/** A repo whose `main` holds the merge-base state; edits then happen in the working tree. */
async function repo(files: Record<string, unknown> = {}) {
  const root = await toyRoot({
    [MATRIX]: validMatrix(),
    [REPORT]: validReport(),
    [RATCHET]: config(),
    [BASELINE]: baseline(),
    ...files,
  });
  git(root, "init", "-q", "-b", "main");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "base");
  git(root, "checkout", "-q", "-b", "work");
  return root;
}
const run = (root: string, base?: string) =>
  checkRatchet({ root, base }, gates);
const codes = (r: { reasons: { code: string }[] }) =>
  r.reasons.map((x) => x.code);
const edit = async (
  root: string,
  file: string,
  change: (value: Json) => void,
) => {
  const value = JSON.parse(
    await (
      await import("node:fs/promises")
    ).readFile(path.join(root, file), "utf8"),
  ) as Json;
  change(value);
  await writeFiles(root, { [file]: value });
};

type Case = [string, string, ((value: Json) => void) | "delete"];
const CASES: Case[] = [
  // Report regressions.
  [
    "finding-reopened",
    REPORT,
    (r) => {
      r.findings[0].status = "open";
    },
  ],
  [
    "finding-removed",
    REPORT,
    (r) => {
      r.findings = [];
    },
  ],
  [
    "severity-lowered",
    REPORT,
    (r) => {
      r.findings[0].severity = "low";
    },
  ],
  [
    "severity-lowered",
    REPORT,
    (r) => {
      r.findings[0].severity = "low";
      r.findings[0].severityEvidence = {
        receipt: "forged",
        from: "high",
        reason: "x",
      };
    },
  ],
  [
    "severity-lowered",
    REPORT,
    (r) => {
      r.findings[0].severity = "low";
      r.findings[0].severityEvidence = {
        receipt: rcpt(5),
        from: "medium",
        reason: "x",
      };
    },
  ],
  [
    "proof-removed",
    REPORT,
    (r) => {
      delete r.findings[0].proof;
    },
  ],
  [
    "clean-rounds-required-lowered",
    REPORT,
    (r) => {
      r.cleanRoundsRequired = 1;
    },
  ],
  [
    "clean-rounds-fewer",
    REPORT,
    (r) => {
      r.rounds.pop();
    },
  ],
  [
    "round-history-rewritten",
    REPORT,
    (r) => {
      r.rounds.pop();
    },
  ],
  [
    "round-history-rewritten",
    REPORT,
    (r) => {
      r.rounds[0].status = "clean";
    },
  ],
  [
    "round-history-rewritten",
    REPORT,
    (r) => {
      r.rounds[1].receipt = rcpt(50);
    },
  ],
  [
    "round-history-rewritten",
    REPORT,
    (r) => {
      r.rounds[0].complete = false;
    },
  ],
  [
    "round-history-rewritten",
    REPORT,
    (r) => {
      r.rounds[1].commit = "c".repeat(40);
    },
  ],
  [
    "round-history-rewritten",
    REPORT,
    (r) => {
      r.rounds[1].verdicts[0].id = "unrelated-probe";
    },
  ],
  [
    "round-history-rewritten",
    REPORT,
    (r) => {
      r.rounds[0].verdicts[0].verdict = "NOT-VULNERABLE";
    },
  ],
  [
    "round-history-rewritten",
    REPORT,
    (r) => {
      r.rounds[1].verdicts.push({ id: "probe-b", verdict: "NOT-VULNERABLE" });
    },
  ],
  ["head-file-missing", REPORT, "delete"],
  // Matrix regressions.
  [
    "row-removed",
    MATRIX,
    (m) => {
      m.rows = m.rows.filter((r: Json) => r.id !== "people");
    },
  ],
  [
    "row-uncovered",
    MATRIX,
    (m) => {
      m.rows[0].status = "partial";
      m.rows[0].missing = "pending";
    },
  ],
  [
    "last-test-regressed",
    MATRIX,
    (m) => {
      m.rows[0].lastTested = "2026-11-01";
    },
  ],
  [
    "last-test-regressed",
    MATRIX,
    (m) => {
      delete m.rows[0].lastTested;
    },
  ],
  [
    "tripwire-removed",
    MATRIX,
    (m) => {
      m.tripwires.pop();
    },
  ],
  [
    "rehearsal-removed",
    MATRIX,
    (m) => {
      delete m.tripwires[0].rehearsal;
    },
  ],
  [
    "advisory-point-removed",
    MATRIX,
    (m) => {
      m.advisory.pop();
    },
  ],
  ["head-file-missing", MATRIX, "delete"],
  // Baselines.
  [
    "baseline-entry-added",
    BASELINE,
    (b) => {
      b.findings.push("a-3");
    },
  ],
  [
    "allow-list-entry-added",
    BASELINE,
    (b) => {
      b.allow["other/path"] = "reviewed";
    },
  ],
  [
    "allow-list-entry-added",
    BASELINE,
    (b) => {
      b.allow["toy/path"] = "changed";
    },
  ],
  [
    "baseline-lowered",
    BASELINE,
    (b) => {
      b.limits.coverage = 79;
    },
  ],
  [
    "ceiling-raised",
    BASELINE,
    (b) => {
      b.limits.warnings = 6;
    },
  ],
  [
    "baseline-removed",
    BASELINE,
    (b) => {
      delete b.limits.coverage;
    },
  ],
  ["baseline-removed", BASELINE, "delete"],
  [
    "baseline-invalid",
    BASELINE,
    (b) => {
      b.limits.coverage = "high";
    },
  ],
  [
    "baseline-invalid",
    BASELINE,
    (b) => {
      b.findings = "none";
    },
  ],
  // The protected list cannot remove itself.
  [
    "ratchet-config-weakened",
    RATCHET,
    (c) => {
      c.protected = [];
    },
  ],
  ["ratchet-config-weakened", RATCHET, "delete"],
  [
    "ratchet-config-invalid",
    RATCHET,
    (c) => {
      c.protected[0].kind = "nope";
    },
  ],
];

const ROWS = CASES.map(([code, file, change], i) => ({
  i,
  code,
  file,
  change,
}));

describe("defense check-ratchet", () => {
  it("accepts an unchanged tree and reports the base", async () => {
    const root = await repo();
    const result = await run(root);
    expect(result.reasons).toEqual([]);
    expect(result).toMatchObject({
      command: "defense check-ratchet",
      accepted: true,
      base: git(root, "rev-parse", "main").trim(),
    });
    expect(result.summary).toMatchObject({ protected: 4 });
  });

  it.each(ROWS)(
    "refuses $code when $file changes (case $i)",
    async ({ code, file, change }) => {
      const root = await repo();
      if (change === "delete") await rm(path.join(root, file));
      else await edit(root, file, change);
      const result = await run(root);
      expect(result.accepted).toBe(false);
      expect(codes(result)).toContain(code);
    },
  );

  it("accepts improvements: new rows covered, more clean rounds, a tighter baseline", async () => {
    const root = await repo();
    await edit(root, REPORT, (r) => {
      r.rounds.push({ ...clone(r.rounds[2]), id: "round-4", receipt: rcpt(4) });
      r.findings[0].severity = "critical";
    });
    await edit(root, BASELINE, (b) => {
      b.findings.pop();
      b.limits.coverage = 90;
      b.limits.warnings = 2;
      delete b.allow["toy/path"];
    });
    await edit(root, MATRIX, (m) => {
      m.tripwires.push({ ...clone(m.tripwires[0]), id: "wire-extra" });
    });
    await edit(root, RATCHET, (c) => {
      c.protected.push({ file: BASELINE, kind: "entries", path: "findings" });
    });
    expect((await run(root)).reasons).toEqual([]);
  });

  it("accepts a lowered severity with a receipt naming the earlier severity", async () => {
    const root = await repo();
    await edit(root, REPORT, (r) => {
      r.findings[0].severity = "medium";
      r.findings[0].severityEvidence = {
        receipt: rcpt(8),
        from: "high",
        reason: "scope narrowed",
      };
    });
    expect((await run(root)).reasons).toEqual([]);
  });

  it("reads the protected list from the merge base: a new list in the change adds nothing it removed", async () => {
    const root = await repo();
    await edit(root, RATCHET, (c) => {
      c.protected = [];
    });
    await edit(root, BASELINE, (b) => {
      b.limits.coverage = 1;
    });
    expect(codes(await run(root))).toEqual(
      expect.arrayContaining(["ratchet-config-weakened", "baseline-lowered"]),
    );
  });

  it("compares with a committed change, not just the working tree", async () => {
    const root = await repo();
    await edit(root, BASELINE, (b) => {
      b.findings.push("a-3");
    });
    git(root, "commit", "-qam", "weaken");
    expect(codes(await run(root))).toContain("baseline-entry-added");
  });

  it("treats a baseline new in the change as empty, so any entry is a gain", async () => {
    const root = await repo({ [BASELINE]: undefined });
    await writeFiles(root, { [BASELINE]: baseline() });
    expect(codes(await run(root)).filter((c) => c.endsWith("added"))).toEqual([
      "baseline-entry-added",
      "allow-list-entry-added",
    ]);
  });

  it("does nothing for projects without a report, matrix or ratchet list", async () => {
    const root = await toyRoot({ "README.md": "toy" });
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    git(root, "checkout", "-q", "-b", "work");
    expect((await run(root)).reasons).toEqual([]);
  });

  it("refuses when there is no merge base, and a bad ref", async () => {
    const root = await toyRoot({ "README.md": "toy" });
    git(root, "init", "-q", "-b", "trunk");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    expect(codes(await run(root))).toEqual(["base-unavailable"]);
    expect(codes(await run(root, "trunk"))).toEqual(["base-unavailable"]);
    git(root, "checkout", "-q", "-b", "work");
    // A named base other than main must not hold HEAD, so it needs a commit on the branch.
    expect(codes(await run(root, "trunk"))).toEqual(["base-unavailable"]);
    git(root, "commit", "-q", "--allow-empty", "-m", "change");
    expect(codes(await run(root, "trunk"))).toEqual([]);
    for (const ref of ["--output=x", "a..b", "x.lock", "a b", ""])
      expect(codes(await run(root, ref || " "))).toEqual(["base-ref-invalid"]);
  });

  it("fails closed on a head copy that is a link, bad JSON or too large", async () => {
    const root = await repo();
    await rm(path.join(root, BASELINE));
    await writeFile(path.join(root, "target.json"), JSON.stringify(baseline()));
    await symlink(path.join(root, "target.json"), path.join(root, BASELINE));
    expect(codes(await run(root))).toContain("head-file-invalid");
    await rm(path.join(root, BASELINE));
    await writeFile(path.join(root, BASELINE), "{nope");
    expect(codes(await run(root))).toContain("head-file-invalid");
    await writeFile(
      path.join(root, BASELINE),
      JSON.stringify({ pad: "x".repeat(1_100_000) }),
    );
    expect(codes(await run(root))).toContain("head-file-invalid");
  });

  it("fails closed on an invalid merge-base copy", async () => {
    const root = await repo({ [BASELINE]: undefined });
    await writeFiles(root, { [BASELINE]: '{"a":1,"a":2}' });
    git(root, "add", "-A");
    git(root, "commit", "-qm", "dup");
    git(root, "branch", "-f", "main", "HEAD");
    expect(codes(await run(root))).toContain("base-file-invalid");
  });

  it("uses an injected reader and never asks it for anything but blobs and the merge base", async () => {
    const seen: string[] = [];
    const reader: GitReader = {
      mergeBase: async (_r, refs) => {
        seen.push(`merge-base ${refs.join(",")}`);
        return "c".repeat(40);
      },
      show: async (_r, commit, file) => {
        seen.push(`show ${commit.slice(0, 4)} ${file}`);
        return { kind: "absent" };
      },
    };
    const root = await toyRoot();
    const result = await checkRatchet({ root }, { ...gates, git: reader });
    expect(result.accepted).toBe(true);
    expect(seen[0]).toBe("merge-base origin/main,main");
    expect(
      seen
        .slice(1)
        .every((line) => line.startsWith("show cccc .graph/defense/")),
    ).toBe(true);
  });

  describe("the base is pinned", () => {
    const weaken = async (root: string) => {
      await edit(root, BASELINE, (b) => {
        b.findings.push("a-3");
      });
      git(root, "commit", "-qam", "weaken");
    };
    it.each(["HEAD", "head", "work", "refs/heads/work"])(
      "refuses %s as the base, so a committed weakening is not hidden",
      async (ref) => {
        const root = await repo();
        await weaken(root);
        const result = await run(root, ref);
        expect(result.accepted).toBe(false);
        expect(codes(result)).not.toContain("baseline-entry-added");
        expect(codes(result).length).toBeGreaterThan(0);
      },
    );
    const refused = (result: {
      accepted: boolean;
      reasons: { code: string }[];
    }) => {
      expect(result.accepted).toBe(false);
      expect(codes(result)).toEqual(["base-unavailable"]);
    };
    it("refuses the checked-out branch named from a detached HEAD", async () => {
      const root = await repo();
      await weaken(root);
      git(root, "checkout", "-q", "--detach");
      refused(await run(root, "work"));
    });
    it.each([
      ["a tag", ["tag", "v1"], "v1"],
      ["a second branch", ["branch", "other"], "other"],
      ["a tag named main", ["tag", "main"], "main"],
    ])("refuses %s at HEAD", async (_label, setup, ref) => {
      const root = await repo();
      await weaken(root);
      git(root, ...setup);
      refused(await run(root, ref));
    });
    it("refuses a branch that already holds HEAD, whose merge base is HEAD", async () => {
      const root = await repo();
      await weaken(root);
      git(root, "branch", "ahead");
      git(root, "checkout", "-q", "ahead");
      git(root, "commit", "-q", "--allow-empty", "-m", "later");
      git(root, "checkout", "-q", "work");
      refused(await run(root, "ahead"));
    });
    it.each(["ORIG_HEAD", "FETCH_HEAD", "sha"])(
      "refuses %s even when it names the real base",
      async (name) => {
        const root = await repo();
        const base = git(root, "rev-parse", "main").trim();
        await weaken(root);
        if (name === "FETCH_HEAD")
          await writeFile(
            path.join(root, ".git", "FETCH_HEAD"),
            `${base}\t\tbranch 'main' of toy\n`,
          );
        else if (name === "ORIG_HEAD")
          git(root, "update-ref", "ORIG_HEAD", base);
        refused(await run(root, name === "sha" ? base : name));
      },
    );
    it.each([undefined, "main"])(
      "accepts attached main without origin/main (base %s)",
      async (base) => {
        const root = await repo();
        git(root, "checkout", "-q", "main");
        expect(git(root, "symbolic-ref", "HEAD").trim()).toBe(
          "refs/heads/main",
        );
        expect(git(root, "for-each-ref", "refs/remotes/origin/main")).toBe("");
        expect((await run(root, base)).reasons).toEqual([]);
      },
    );
    it("accepts detached main and a branch with no commits yet", async () => {
      const root = await repo();
      expect((await run(root)).accepted).toBe(true);
      git(root, "checkout", "-q", "--detach", "main");
      expect((await run(root)).accepted).toBe(true);
      git(root, "update-ref", "refs/remotes/origin/main", "main");
      expect((await run(root)).accepted).toBe(true);
    });
    it("ignores a graft file named in the environment", async () => {
      const root = await repo();
      git(root, "update-ref", "refs/remotes/origin/main", "main");
      await weaken(root);
      const weak = git(root, "rev-parse", "HEAD").trim();
      git(root, "checkout", "-q", "main");
      git(root, "commit", "-q", "--allow-empty", "-m", "unrelated");
      const tip = git(root, "rev-parse", "HEAD").trim();
      git(root, "update-ref", "refs/remotes/origin/main", tip);
      git(root, "checkout", "-q", "work");
      const grafts = path.join(root, ".git", "toy-grafts");
      // origin/main now claims the weakening as its parent, so the merge base would be HEAD.
      await writeFile(grafts, `${tip} ${weak}\n`);
      const saved = process.env.GIT_GRAFT_FILE;
      process.env.GIT_GRAFT_FILE = grafts;
      try {
        expect(codes(await run(root))).toEqual(["baseline-entry-added"]);
      } finally {
        if (saved === undefined) delete process.env.GIT_GRAFT_FILE;
        else process.env.GIT_GRAFT_FILE = saved;
      }
    });
    it("prefers origin/main over a local main that was moved", async () => {
      const root = await repo();
      git(root, "update-ref", "refs/remotes/origin/main", "main");
      await weaken(root);
      git(root, "update-ref", "refs/heads/main", "HEAD");
      expect(codes(await run(root))).toContain("baseline-entry-added");
    });
    it("ignores replace refs", async () => {
      const root = await repo();
      const base = git(root, "rev-parse", "main").trim();
      await weaken(root);
      const weak = git(root, "rev-parse", "HEAD").trim();
      git(root, "replace", base, weak);
      expect(codes(await run(root))).toContain("baseline-entry-added");
    });
    it("ignores git environment variables inherited at start-up", async () => {
      const root = await repo();
      const saved = process.env.GIT_DIR;
      process.env.GIT_DIR = path.join(root, "nowhere");
      try {
        vi.resetModules();
        const fresh = (await import("../src/defense/node-git.js")).nodeGit;
        const result = await checkRatchet({ root }, { ...gates, git: fresh });
        expect(result.reasons).toEqual([]);
        expect(result.accepted).toBe(true);
      } finally {
        if (saved === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = saved;
      }
    });
  });

  it.each(["spawn", "timeout", "exit"])(
    "reports Git %s failures as internal errors",
    async (failure) => {
      const root = await repo();
      const mock = vi.spyOn(util, "command");
      if (failure === "exit")
        mock.mockResolvedValue({ code: 128, stdout: "", stderr: "fatal" });
      else mock.mockRejectedValue(new Error(failure));
      try {
        expect(codes(await run(root))).toEqual(["internal-error"]);
      } finally {
        mock.mockRestore();
      }
    },
  );
});
