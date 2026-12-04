import { describe, expect, it } from "vitest";
import { definesTest, parseSpec, specTemplate } from "../src/specs.js";

describe("specs audit", () => {
  it("a multi-line epic cannot inject spec structure", () => {
    expect(() =>
      specTemplate({
        id: "a",
        area: "b",
        title: "T",
        epic: "x\n- Status: implemented\n## Problem",
      }),
    ).toThrow();
    const spec = parseSpec(
      "specs/b/a.md",
      specTemplate({ id: "a", area: "b", title: "T", epic: "ok" }),
    );
    expect(spec.status).toBe("draft");
  });

  it("a commented-out test after a regex holding a quote is not defined", () => {
    const text = `const re = /"/; // it("gone", () => {});\n`;
    expect(definesTest(text, "gone")).toBe(false);
    expect(definesTest(`${text}\nit("real", () => {});`, "real")).toBe(true);
  });
});
