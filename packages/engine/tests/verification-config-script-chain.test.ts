import { describe, expect, it } from "vitest";
import { changedVerificationConfig } from "../src/execution/verification-config.js";

// A worker writes the manifest the gate reads, so the script graph it walks
// is worker-controlled. Each script is read once, whatever the chain order.
describe("verification config gate on a long script chain", () => {
  it("follows a long npm run chain in linear time", () => {
    const length = 4000;
    const scripts: Record<string, string> = { test: "npm run s0" };
    for (let i = 0; i < length; i++) scripts[`s${i}`] = `npm run s${i + 1}`;
    const before = JSON.stringify({ scripts });
    const changed = { ...scripts, [`s${length - 1}`]: "true" };
    const started = performance.now();
    expect(
      changedVerificationConfig(
        "package.json",
        before,
        JSON.stringify({ scripts: changed }),
        [],
      ),
    ).toBe(true);
    expect(
      changedVerificationConfig(
        "package.json",
        before,
        JSON.stringify({ scripts: { ...scripts, unrelated: "true" } }),
        [],
      ),
    ).toBe(false);
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
