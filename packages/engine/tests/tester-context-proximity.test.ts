import { describe, expect, it } from "vitest";
import type { ContextEngine } from "../src/context/index.js";
import { testerFocus } from "../src/execution/tester-context.js";
import { DEFAULT_TEST_FILES } from "../src/tester.js";

const engine = {
  searchSymbols: async () => [],
  neighbors: async () => [],
} as unknown as ContextEngine;

describe("tester focus proximity", () => {
  it("does not treat a directory that only shares a name prefix as nearby", async () => {
    const { paths } = await testerFocus({
      engine,
      files: [
        "src/auth/login.ts",
        "src/auth-legacy/login.test.ts",
        "src/aaa/login.test.ts",
      ],
      testFiles: DEFAULT_TEST_FILES,
      text: ["src/auth/login.ts"],
      snapshotId: "s",
      allowed: () => true,
    });
    // Neither test is in or above src/auth, so they tie and sort by path.
    expect(paths.slice(0, 2)).toEqual([
      "src/aaa/login.test.ts",
      "src/auth-legacy/login.test.ts",
    ]);
  });
});
