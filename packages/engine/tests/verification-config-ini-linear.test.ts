import { describe, expect, it } from "vitest";
import { changedVerificationConfig } from "../src/execution/verification-config.js";

describe("setup.cfg header reading", () => {
  it("stays linear on a header with a long run of closing brackets", () => {
    const start = Date.now();
    const hostile = `[${"]".repeat(60000)}x]\n`;
    expect(changedVerificationConfig("setup.cfg", "[a]\n", hostile)).toBe(
      false,
    );
    expect(Date.now() - start).toBeLessThan(1000);
  });

  it("still reads a bracketed pytest header", () => {
    expect(
      changedVerificationConfig(
        "setup.cfg",
        "[tool:pytest]\na = 1\n",
        "[tool:pytest]\na = 2\n",
      ),
    ).toBe(true);
  });
});
