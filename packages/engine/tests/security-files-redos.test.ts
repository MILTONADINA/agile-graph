import { describe, expect, it } from "vitest";
import { isDockerfile } from "../src/security/files.js";

describe("isDockerfile", () => {
  it("matches a long non-matching name in linear time", () => {
    const name = `Dockerfile${"-a".repeat(40)}!`;
    const start = Date.now();
    expect(isDockerfile(name)).toBe(false);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it("still matches the documented names", () => {
    for (const f of [
      "Dockerfile",
      "a/Dockerfile.dev",
      "Dockerfile-dev",
      "Dockerfile.prod.local",
      "Containerfile",
      "api.dockerfile",
    ]) {
      expect(isDockerfile(f)).toBe(true);
    }
    expect(isDockerfile("Dockerfile.md")).toBe(false);
    expect(isDockerfile("Dockerfile..x")).toBe(false);
    expect(isDockerfile("Dockerfile.")).toBe(false);
  });
});
