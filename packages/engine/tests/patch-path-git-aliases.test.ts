import { afterAll, describe, expect, it } from "vitest";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_POLICY } from "@agile-graph/contracts";
import { isAllowedPath } from "../src/policy.js";
import { applyProposal } from "../src/execution/workspace.js";

const directories: string[] = [];
afterAll(async () => {
  for (const directory of directories)
    await rm(directory, { recursive: true, force: true });
});

// Other spellings of a protected folder. On NTFS with short names, GIT~1
// opens `.git` (a linked worktree's gitdir file) and GRAPH~1 opens `.graph`;
// HFS+ ignores zero-width and direction marks, so `.git‌` is `.git`
// there. Git's own path checks reject these spellings, so a worker patch
// that writes one also fails later, at publication.
const aliases = [
  "GIT~1",
  "git~1/config",
  "GRAPH~1/project.json",
  "NODE_M~1/pkg/index.js",
  "GI7EBA~1",
  "src/sub/GIT~2/config",
  ".git‌/config",
  ".g‍it/hooks/pre-commit",
  "﻿.git/config",
  ".graph‎/project.json",
  "src/a‮.ts",
  "src/a⁦.ts",
];

describe("worker patch paths that alias protected folders", () => {
  it("are outside the allowed project scope", () => {
    for (const file of aliases)
      expect(isAllowedPath(file, DEFAULT_POLICY), JSON.stringify(file)).toBe(
        false,
      );
    for (const file of ["src/backup~", "src/a~b.ts", "docs/notes~old.md"])
      expect(isAllowedPath(file, DEFAULT_POLICY), file).toBe(true);
  });
  it("are refused before anything is written", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "graph-alias-"));
    directories.push(workspace);
    for (const file of aliases)
      await expect(
        applyProposal(
          workspace,
          {
            summary: "",
            changes: [{ path: file, before: null, after: "x\n" }],
            requests: [],
          },
          DEFAULT_POLICY,
        ),
        JSON.stringify(file),
      ).rejects.toThrow("outside allowed project scope");
    expect(await readdir(workspace)).toEqual([]);
  });
});
