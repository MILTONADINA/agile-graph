import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (name: string) =>
  readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
const css = read("styles.css");
const rootEnd = css.indexOf("}", css.indexOf(":root"));
const outsideRoot = css.slice(rootEnd + 1);
const colour =
  /#[0-9a-f]{3,8}\b|rgba?\((?!0,\s*0,\s*0\s*,)[^)]*\)|\b(?:white|black)\b(?!-)/gi;

describe("dashboard theme", () => {
  it("defines the dark board tokens in one place", () => {
    const root = css.slice(css.indexOf(":root"), rootEnd);
    expect(root).toContain("color-scheme: dark");
    for (const token of [
      "--bg",
      "--ink",
      "--accent",
      "--good",
      "--warn",
      "--bad",
    ])
      expect(root).toContain(`${token}:`);
  });

  it("uses theme tokens instead of hard-coded colours outside the token block", () => {
    expect(outsideRoot.match(colour) ?? []).toEqual([]);
    for (const page of ["GraphPage.tsx", "App.tsx", "components.tsx"])
      expect(read(page).match(/["'`]#[0-9a-f]{3,8}["'`]/gi) ?? []).toEqual([]);
  });

  it("loads no font, style or image from another host", () => {
    expect(css).not.toMatch(/@import|url\(\s*["']?(?:https?:)?\/\//i);
    expect(read("../index.html")).not.toMatch(
      /(?:href|src)=["'](?:https?:)?\/\//i,
    );
  });
});
