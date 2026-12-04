import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (name: string) =>
  readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
const css = read("styles.css");
const rootStart = css.indexOf(":root");
const rootEnd = (() => {
  let depth = 0;
  for (let i = css.indexOf("{", rootStart); i < css.length; i++) {
    if (css[i] === "{") depth++;
    if (css[i] === "}" && --depth === 0) return i;
  }
  return css.length;
})();
const outsideRoot = css.slice(rootEnd + 1);
const named =
  "white|black|red|green|blue|yellow|orange|purple|pink|gray|grey|silver|navy|teal|maroon|olive|lime|aqua|fuchsia";
// Colour values only: declarations after a colon, so `#id` selectors and
// `white-space` never match.
const colour = new RegExp(
  `:[^;{}]*(?:#[0-9a-f]{3,8}\\b|\\b(?:hsla?|oklch|oklab|lab|lch|color-mix)\\(|rgba?\\((?!0,\\s*0,\\s*0\\s*,)|(?<![-\\w])(?:${named})(?![-\\w]))`,
  "gi",
);
// Pages name tones ("green", "red") as class keys, so only literal
// colour values count there.
const tsxColour =
  /["'`](?:#[0-9a-f]{3,8}|(?:rgba?|hsla?|oklch|color-mix)\([^"'`]*)["'`]/gi;

describe("dashboard theme", () => {
  it("defines the dark board tokens in one place", () => {
    const root = css.slice(rootStart, rootEnd);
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
      expect(read(page).match(tsxColour) ?? []).toEqual([]);
  });

  it("keeps the mission board stylesheet on theme tokens too", () => {
    expect(read("mission/board.css").match(colour) ?? []).toEqual([]);
  });

  it("loads no font, style or image from another host", () => {
    expect(css).not.toMatch(/@import|url\(\s*["']?(?:https?:)?\/\//i);
    expect(read("../index.html")).not.toMatch(
      /(?:href|src)=["'](?:https?:)?\/\//i,
    );
  });
});
