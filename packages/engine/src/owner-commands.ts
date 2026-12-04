import type { GraphEngine } from "./service.js";
import type { MemoryRecord } from "@agile-graph/contracts";
import {
  ownerPresence,
  type OwnerGateDeps,
  type OwnerGateReason,
  type OwnerGateResult,
} from "./owner-gate.js";
import { assertExpectedPlans, type PlanApproval } from "./store.js";

/** The gate as the commands use it: the sentence to confirm in, the verdict out. */
export type OwnerGate = (action: string) => Promise<OwnerGateResult>;

/** A gate that asks through the given terminal, or the injected one in a test. */
export const ownerGateFor =
  (deps: OwnerGateDeps): OwnerGate =>
  (action) =>
    ownerPresence(action, deps);

/** The owner gate turned the request down; nothing was changed. */
export class OwnerGateRefusal extends Error {
  constructor(
    readonly reason: OwnerGateReason,
    message: string,
  ) {
    super(message);
    this.name = "OwnerGateRefusal";
  }
}

const WHY: Record<OwnerGateReason, string> = {
  worker:
    "this process is running as a Graph-managed worker (GRAPH_ENGINE_WORKER is set)",
  ci: "this process is running under CI (the CI environment variable is set)",
  "no-terminal":
    "standard input and standard error are not both a terminal, so there is nobody to type the confirmation code",
  "challenge-failed": "the confirmation code typed did not match",
  "challenge-timeout":
    "no confirmation code was typed within 60 seconds, or the input ended",
};

/**
 * Asks the owner gate and returns the channel it verified, or refuses with a
 * message naming the reason and the command to run in a terminal. Nothing
 * has been written by the time this refuses.
 */
export async function requireOwner(
  gate: OwnerGate,
  action: string,
  command: string,
): Promise<"owner-gate"> {
  const verdict = await gate(action);
  if (verdict.ok) return verdict.channel;
  throw new OwnerGateRefusal(
    verdict.reason,
    `This needs the project's owner at a terminal, and ${WHY[verdict.reason]}, so nothing was changed. Run it yourself in a terminal: ${command}`,
  );
}

const shortHash = (sha256: string) => sha256.slice(0, 12);
const item = (record: { id: string; textSha256: string }) =>
  `memory ${record.id} (content hash ${shortHash(record.textSha256)})`;
const firstLine = (text: string) => {
  const line = text.split(/\r?\n/, 1)[0]!.trim();
  return line.length > 120 ? `${line.slice(0, 117)}...` : line;
};

/** memory-accept: makes a proposed memory a binding project requirement. */
export async function memoryAcceptCommand(
  engine: GraphEngine,
  id: string,
  options: { validUntil?: string; validFrom?: string },
  gate: OwnerGate,
): Promise<MemoryRecord> {
  const review = await engine.context.memoryExportReview(id);
  // Already accepted: the call only reports it, or refuses a changed date.
  if (review.status !== "accepted")
    await requireOwner(
      gate,
      `You are about to accept ${review.kind} ${item(review)} beginning "${firstLine(review.text)}" as a binding requirement of this project${review.supersedes ? `, which retires memory ${review.supersedes}` : ""}, so context and workers treat its text as a rule.`,
      `graph-engine memory-accept ${review.id}`,
    );
  // The record the person confirmed is the one accepted: if it changed in
  // the meantime (for example its assertions), nothing is accepted.
  return engine.context.acceptMemory(id, {
    expectedPayloadSha256: review.payloadSha256,
    ...(options.validUntil !== undefined
      ? { validUntil: options.validUntil }
      : {}),
    ...(options.validFrom !== undefined
      ? { validFrom: options.validFrom }
      : {}),
  });
}

/** memory-export-authorize with --sha256: lets one memory's exact text reach a cloud client. */
export async function memoryExportAuthorizeCommand(
  engine: GraphEngine,
  id: string,
  sha256: string,
  gate: OwnerGate,
) {
  // Every refusal that does not depend on the person comes first.
  const record = await engine.context.checkMemoryExport(id, sha256);
  await requireOwner(
    gate,
    `You are about to allow the stored text of ${item({ id: record.id, textSha256: sha256 })} to be sent to cloud clients and cloud workers.`,
    `graph-engine memory-export-authorize ${record.id} --sha256 ${sha256}`,
  );
  return engine.context.authorizeMemoryExport(id, sha256);
}

/** plan-approve --yes: approves plans exactly as stored, each bound to its content. */
export async function planApproveCommand(
  engine: GraphEngine,
  planIds: string[],
  current: string[],
  expected: string[] | undefined,
  gate: OwnerGate,
): Promise<PlanApproval[]> {
  if (expected) assertExpectedPlans(planIds, current, expected);
  const named = planIds
    .map(
      (planId, index) => `${planId} (planSha256 ${shortHash(current[index]!)})`,
    )
    .join(", ");
  const channel = await requireOwner(
    gate,
    `You are about to approve ${planIds.length === 1 ? "plan" : "plans"} ${named}, so a run of ${planIds.length === 1 ? "it" : "them"} may start and publish what ${planIds.length === 1 ? "it" : "they"} describe.`,
    `graph-engine plan-approve ${planIds.join(" ")} --yes --expect ${current.join(",")}`,
  );
  return engine.store.approvePlans(planIds, expected ?? current, channel);
}
