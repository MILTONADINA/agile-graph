import { GraphEngine } from "../src/service.js";
import {
  memoryAcceptCommand,
  memoryExportAuthorizeCommand,
  ownerGateFor,
  planApproveCommand,
  type OwnerGate,
} from "../src/owner-commands.js";
import type { OwnerGateDeps } from "../src/owner-gate.js";
import { planSha256 } from "../src/store.js";

/** Terminal dependencies for a test: a person at a terminal who types the printed code. */
export function terminalDeps(
  overrides: Partial<OwnerGateDeps> = {},
  typed: (code: string) => string | null = (code) => code,
): OwnerGateDeps & { printed: string[] } {
  const printed: string[] = [];
  let counter = 0;
  return {
    stdinIsTerminal: true,
    stderrIsTerminal: true,
    env: {},
    writeStderr: (text) => {
      printed.push(text);
    },
    readLine: async () =>
      typed(/: ([A-Z2-9]{6})\nCode: /.exec(printed.join(""))?.[1] ?? ""),
    randomInt: (max) => (counter++ * 11 + 5) % max,
    now: () => Date.now(),
    ...overrides,
    printed,
  };
}

/**
 * Runs `action` as the project's owner at a terminal, through the same
 * command handlers the command line uses, with an injected terminal. The
 * engine opens on `data`, as the command line would with GRAPH_ENGINE_DATA_DIR.
 */
export async function asOwner<T>(
  root: string,
  data: string,
  action: (engine: GraphEngine, gate: OwnerGate) => Promise<T>,
): Promise<T> {
  const previous = process.env.GRAPH_ENGINE_DATA_DIR;
  process.env.GRAPH_ENGINE_DATA_DIR = data;
  try {
    const engine = await GraphEngine.open(root);
    try {
      return await action(engine, ownerGateFor(terminalDeps()));
    } finally {
      await engine.close();
    }
  } finally {
    if (previous === undefined) delete process.env.GRAPH_ENGINE_DATA_DIR;
    else process.env.GRAPH_ENGINE_DATA_DIR = previous;
  }
}

export const ownerAccepts = (
  root: string,
  data: string,
  id: string,
  options: { validUntil?: string; validFrom?: string } = {},
) =>
  asOwner(root, data, (engine, gate) =>
    memoryAcceptCommand(engine, id, options, gate),
  );

export const ownerAuthorizes = (
  root: string,
  data: string,
  id: string,
  sha256: string,
) =>
  asOwner(root, data, (engine, gate) =>
    memoryExportAuthorizeCommand(engine, id, sha256, gate),
  );

export const ownerApproves = (
  root: string,
  data: string,
  planIds: string[],
  expected?: string[],
) =>
  asOwner(root, data, (engine, gate) =>
    planApproveCommand(
      engine,
      planIds,
      planIds.map((planId) => planSha256(engine.store.plan(planId))),
      expected,
      gate,
    ),
  );

/**
 * Starts a plan as the old command line did for a plan that publishes: a
 * person's approval of exactly this plan is stored first (`run` no longer
 * records one itself), then the run starts.
 */
export function startApproved(
  engine: GraphEngine,
  planId: string,
  approvedVia: "terminal" | "non-interactive" = "non-interactive",
) {
  if (!engine.store.planApproved(planId))
    engine.store.approvePlan(planId, approvedVia);
  return engine.start(planId);
}
