import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY } from "@agile-graph/contracts";
import { validateReproducer } from "../src/security/reproducer.js";

const context = (existing: string[]) => ({
  policy: DEFAULT_POLICY,
  testFiles: ["**/*.test.*"],
  changedFiles: ["src/math.cjs"],
  existingFiles: new Set(existing),
  verification: [{ image: "node:24-alpine", argv: ["npm", "test"] }],
  cloud: false,
});
const proposal = (file: string) => ({
  path: file,
  content: "throw new Error('boom');\n",
  argv: ["node", "--test", file],
  image: null,
  expected: "unrelated failure text",
});

describe("reproducer must be a new file", () => {
  it("refuses a path that differs from an existing file only by case", () => {
    const refusal = (file: string, existing: string) => {
      const result = validateReproducer(proposal(file), context([existing]));
      expect(result.ok).toBe(false);
      expect((result as { reason: string }).reason).toContain("already exists");
    };
    refusal("src/Old.test.cjs", "src/old.test.cjs");
    expect(
      validateReproducer(
        proposal("src/new.test.cjs"),
        context(["src/old.test.cjs"]),
      ).ok,
    ).toBe(true);
  });
});
