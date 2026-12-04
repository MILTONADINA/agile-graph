import { describe, expect, it } from "vitest";
import { DEFAULT_POLICY } from "@agile-graph/contracts";
import { isAllowedPath } from "../src/policy.js";
import {
  requestedSourcePacket,
  SuppliedLines,
  UnexportableRequestError,
} from "../src/execution/requested-sources.js";
import type { WorkerInput } from "../src/workers/api.js";

// A worker's request or change path is model output, bounded only by its
// output budget. The scope check matches every prefix of a path against each
// protected and excluded pattern, so a path of many short segments must be
// refused by length before it holds the engine's event loop for seconds.
describe("scope checks on long worker-supplied paths", () => {
  const long = "a/".repeat(16_000) + "b.ts";

  it("refuses a path longer than any file system opens, quickly", () => {
    const policy = { ...DEFAULT_POLICY, exportPaths: ["**"] };
    const started = performance.now();
    expect(isAllowedPath(long, policy, true)).toBe(false);
    expect(isAllowedPath(long, policy)).toBe(false);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(isAllowedPath(`${"a/".repeat(100)}b.ts`, policy, true)).toBe(true);
  });

  it("answers a cloud worker's overlong request as unexportable", async () => {
    const input = {
      provider: { id: "cloud", kind: "anthropic", model: "fixture" },
      policy: {
        ...DEFAULT_POLICY,
        exportPaths: ["**"],
        providers: ["cloud"],
        inference: "allowlisted",
        network: "allowlisted",
        allowedHosts: ["api.anthropic.com"],
      },
      context: {
        version: "1.0.0",
        projectId: "project",
        snapshotId: "snapshot",
        query: "fix",
        mandatory: [],
        mandatorySources: [],
        items: [],
        estimatedTokens: 0,
        budgetTokens: 11_200,
        coverage: { semantic: false, graph: "syntactic", warnings: [] },
      },
      objective: "Fix the bug",
      acceptance: ["tests pass"],
    } as WorkerInput;
    const started = performance.now();
    await expect(
      requestedSourcePacket({
        workspace: "/nonexistent-workspace",
        input,
        requests: [long],
        snapshotId: "snapshot",
        supplied: new SuppliedLines(),
        worker: "Worker",
      }),
    ).rejects.toBeInstanceOf(UnexportableRequestError);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});
