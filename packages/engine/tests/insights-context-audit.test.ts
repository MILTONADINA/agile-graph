import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ContextItem } from "@agile-graph/contracts";
import { packetSavings } from "../src/insights-context.js";

describe("packetSavings workspace containment", () => {
  it("counts a file whose name merely starts with two dots", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "graph-dots-"));
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "..hidden.ts"), "a".repeat(4000));
    const result = await packetSavings(root, {
      estimatedTokens: 10,
      items: [
        {
          id: "1",
          kind: "code",
          text: "a",
          score: 1,
          source: { path: "..hidden.ts", startLine: 1, endLine: 1 },
        },
      ] as ContextItem[],
    });
    expect(result.unreadableFiles).toBe(0);
    expect(result.wholeFileTokens).toBeGreaterThan(0);
  });
});
