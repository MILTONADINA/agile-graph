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

// A worker names the files it writes. A name with a line break or a
// terminal control sequence forges lines in the reviewer's diff headers and
// in terminal output, and Git's own error for a missing blob then spans
// several lines, so the review diff of the new file fails.
const controlPaths = [
  "src/a.ts\nFile src/b.ts",
  "src/a\r.ts",
  "src/\u001b[2Ka.ts",
  "src/a\t.ts",
  "src/a\u007f.ts",
  "src/a\u0085.ts",
  "src/a\u009b31m.ts",
];

describe("worker patch paths with control characters", () => {
  it("are outside the allowed project scope", () => {
    for (const file of controlPaths)
      expect(isAllowedPath(file, DEFAULT_POLICY), JSON.stringify(file)).toBe(
        false,
      );
    expect(isAllowedPath("src/café ok.ts", DEFAULT_POLICY)).toBe(true);
  });
  it("are refused before anything is written", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "graph-ctrl-"));
    directories.push(workspace);
    for (const file of controlPaths)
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
