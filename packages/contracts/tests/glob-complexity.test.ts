import { describe, expect, it } from "vitest";
import {
  assertProjectPolicy,
  DEFAULT_POLICY,
  globComplexityError,
} from "../src/index.js";

/** Many wildcards in one segment backtrack for minutes on a near match. */
const CRAFTED = "**/a*a*a*a*a*a*b";

describe("policy glob complexity", () => {
  it("refuses a glob with more than three wildcards in one path segment", () => {
    expect(globComplexityError(CRAFTED)).toMatch(
      /has 6 wildcards in one path segment; at most 3/,
    );
    expect(globComplexityError("!src/a*b*c*d*e/**")).toMatch(/has 4 wildcards/);
    expect(globComplexityError("src/**/*.test.ts")).toBeUndefined();
    expect(globComplexityError("packages/*/src/*-*.*")).toBeUndefined();
    expect(globComplexityError("a".repeat(513))).toMatch(/longer than 512/);
    expect(globComplexityError("+(a|aa)b")).toMatch(/repeating extglob/);
    expect(globComplexityError("src/*(x|xx).ts")).toMatch(/repeating extglob/);
    expect(globComplexityError("src/@(a|b).ts")).toBeUndefined();
  });

  it("refuses a glob with more than three brace groups", () => {
    // Repeated `{a,aa}` compiles to (a|aa)(a|aa)..., which backtracks
    // exponentially on a near match while staying under the length limit.
    const braces = "{a,aa}".repeat(30);
    expect(globComplexityError(braces)).toMatch(/30 brace groups/);
    expect(globComplexityError("{a/,a/a/}".repeat(4))).toMatch(/brace groups/);
    expect(globComplexityError("src/*a*{a,aa}*")).toMatch(/has 4 wildcards/);
    expect(globComplexityError("src/**/*.{ts,tsx}")).toBeUndefined();
    expect(globComplexityError("{src,lib}/**/*.{ts,tsx,js}")).toBeUndefined();
    const started = performance.now();
    expect(() =>
      assertProjectPolicy({ ...DEFAULT_POLICY, exportPaths: [braces] }),
    ).toThrow(/brace groups/);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it("refuses such a glob in exportPaths or excludedPaths when the policy loads, quickly", () => {
    for (const field of ["exportPaths", "excludedPaths"]) {
      const started = performance.now();
      expect(() =>
        assertProjectPolicy({ ...DEFAULT_POLICY, [field]: [CRAFTED] }),
      ).toThrow(/wildcards in one path segment/);
      expect(performance.now() - started).toBeLessThan(500);
    }
    expect(() =>
      assertProjectPolicy({ ...DEFAULT_POLICY, exportPaths: ["src/**/*.ts"] }),
    ).not.toThrow();
  });
});
