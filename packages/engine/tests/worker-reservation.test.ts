import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { DEFAULT_POLICY, type ContextPacket } from "@agile-graph/contracts";
import {
  estimateRequestCost,
  fitWorkerContext,
  workerRequestBytes,
  workerReservationUsd,
  type WorkerInput,
} from "../src/workers/api.js";

// Dense, deterministic toy text: base64 of hash output, which tokenizers
// split far more finely than prose.
const dense = (seed: number) =>
  Buffer.concat(
    Array.from({ length: 54 }, (_, index) =>
      createHash("sha256").update(`${seed}:${index}`).digest(),
    ),
  ).toString("base64");

it("reserves a worker turn for every byte it may be billed, not the admitted estimate", () => {
  const policy = {
    ...DEFAULT_POLICY,
    providers: ["metered"],
    maxContextTokens: 16_000,
    maxOutputTokens: 2_000,
  };
  const provider = {
    id: "metered",
    kind: "local" as const,
    model: "toy",
    endpoint: "http://127.0.0.1:9/v1",
    inputCostPerMillion: 1,
    outputCostPerMillion: 1,
  };
  const context: ContextPacket = {
    version: "1.0.0",
    projectId: "toy",
    snapshotId: "snapshot",
    query: "toy",
    mandatory: ["toy requirement"],
    items: Array.from({ length: 12 }, (_, index) => ({
      id: `item-${index}`,
      kind: "file" as const,
      text: dense(index),
      score: 1,
      tokens: 1_200,
      reason: "toy",
      source: { path: `src/toy-${index}.txt`, startLine: 1, endLine: 1 },
    })),
    estimatedTokens: 1,
    budgetTokens: 16_000,
    coverage: { semantic: false, graph: "syntactic", warnings: [] },
  };
  const input = fitWorkerContext({
    provider,
    policy,
    context,
    objective: "Toy task",
    acceptance: ["toy requirement"],
  } as WorkerInput);
  const bytes = workerRequestBytes(input);
  // Admitted under the two-bytes-per-token estimate, yet more bytes than
  // the policy's context limit: a provider may bill up to one token each.
  expect(input.context.items.length).toBeGreaterThan(0);
  expect(bytes).toBeGreaterThan(policy.maxContextTokens);
  // A call that times out keeps only its reservation, so the reservation
  // must cover that upper bound.
  expect(workerReservationUsd(input)).toBeGreaterThanOrEqual(
    estimateRequestCost(provider, bytes, policy.maxOutputTokens)!,
  );
});
