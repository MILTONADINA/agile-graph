import { describe, expect, it } from "vitest";
import {
  assertProjectPolicy,
  DEFAULT_POLICY,
  POLICY_LIST_MAX_ITEMS,
} from "../src/index.js";

/**
 * Every path check compiles each exclusion and export glob, so a policy list
 * with no item bound makes indexing and context retrieval cost grow without
 * limit with a committed project file.
 */
describe("policy list bounds", () => {
  const fields = [
    "providers",
    "allowedHosts",
    "exportPaths",
    "excludedPaths",
    "promotedCategories",
  ] as const;
  const list = (count: number) =>
    Array.from({ length: count }, (_, index) => `src/d${index}/**`);

  it("refuses a policy list longer than the bound", () => {
    for (const field of fields)
      expect(() =>
        assertProjectPolicy({
          ...DEFAULT_POLICY,
          [field]: list(POLICY_LIST_MAX_ITEMS + 1),
        }),
      ).toThrow(new RegExp(`/${field} must NOT have more than`));
  });

  it("accepts a policy list at the bound", () => {
    for (const field of fields)
      expect(() =>
        assertProjectPolicy({
          ...DEFAULT_POLICY,
          [field]: list(POLICY_LIST_MAX_ITEMS),
        }),
      ).not.toThrow();
  });
});
