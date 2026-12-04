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
