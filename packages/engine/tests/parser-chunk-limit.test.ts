import { describe, expect, it } from "vitest";
import { chunkFile, parseFile } from "../src/context/parser.js";

describe("chunkFile size limit", () => {
  it("splits a single oversized line into bounded chunks", async () => {
    const text = `const a = "${"x".repeat(10_000)}";\nconst b = 1;\n`;
    const file = await parseFile("src/min.ts", text, "snap");
    const chunks = chunkFile(file, "snap");
    for (const chunk of chunks)
      expect(Buffer.byteLength(chunk.text)).toBeLessThanOrEqual(2048);
    expect(new Set(chunks.map((chunk) => chunk.id)).size).toBe(chunks.length);
    expect(chunks.map((chunk) => chunk.text).join("")).toContain(
      "x".repeat(10_000),
    );
  });
});

describe("parseFile nesting depth", () => {
  it("reports excessive nesting truthfully instead of 'parser unavailable'", async () => {
    const depth = 20_000;
    const text = `const a = ${"[".repeat(depth)}${"]".repeat(depth)};\n`;
    const file = await parseFile("src/deep.ts", text, "snap");
    expect(file.errors.join("\n")).toMatch(/nesting too deep/);
    expect(file.errors.join("\n")).not.toMatch(/parser unavailable/);
  });
});
