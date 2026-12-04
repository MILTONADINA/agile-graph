import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { GraphEngine } from "../src/service.js";
import {
  configureProvider,
  initializeProject,
  PROJECT_FILE,
  projectDataDir,
} from "../src/project.js";
import {
  memoryAcceptCommand,
  memoryExportAuthorizeCommand,
  OwnerGateRefusal,
  ownerGateFor,
  planApproveCommand,
} from "../src/owner-commands.js";
import { planSha256 } from "../src/store.js";
import type { OwnerGateReason } from "../src/owner-gate.js";
import { checked, writeJson } from "../src/util.js";
import { terminalDeps } from "./owner-consent.js";

// The three owner-only actions, each through its command handler with an
// injected terminal, and through the real command line with piped stdio.
// Everything happens in a throwaway project and data directory.

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const ENGINE = fileURLToPath(new URL("../", import.meta.url));
const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

const cleanup: (() => Promise<void>)[] = [];
let data = "";
let previousData: string | undefined;
beforeEach(async () => {
  data = await mkdtemp(path.join(os.tmpdir(), "graph-owner-data-"));
  previousData = process.env.GRAPH_ENGINE_DATA_DIR;
  process.env.GRAPH_ENGINE_DATA_DIR = data;
});
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
  if (previousData === undefined) delete process.env.GRAPH_ENGINE_DATA_DIR;
  else process.env.GRAPH_ENGINE_DATA_DIR = previousData;
  await rm(data, { recursive: true, force: true });
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "graph-owner-"));
  await checked("git", ["init", "-q"], { cwd: root });
  await mkdir(path.join(root, "public"));
  await writeFile(
    path.join(root, "public", "rule.ts"),
    "// Public API\nexport const rule = true;\n",
  );
  const config = await initializeProject(root);
  config.policy.providers = ["local"];
  config.policy.exportPaths = ["public/**"];
  await writeJson(path.join(root, PROJECT_FILE), config);
  await configureProvider(projectDataDir(config.projectId), {
    id: "local",
    kind: "local",
    model: "fixture",
  });
  const engine = await GraphEngine.open(root);
  cleanup.push(async () => {
    await engine.close();
    await rm(root, { recursive: true, force: true });
  });
  const graph = (...args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
      const child = execFile(
        process.execPath,
        ["--import", "tsx", CLI, "-C", root, ...args],
        {
          cwd: ENGINE,
          env: {
            ...process.env,
            GRAPH_ENGINE_DATA_DIR: data,
            CI: "",
            GRAPH_ENGINE_WORKER: "",
            GRAPH_ENGINE_NO_FEEDBACK: "1",
          },
          timeout: 60_000,
          maxBuffer: 1_000_000,
        },
        (error, stdout, stderr) =>
          resolve({
            code: error ? Number((error as { code?: number }).code ?? 1) : 0,
            stdout,
            stderr,
          }),
      );
      child.stdin?.end();
    });
  return { root, engine, graph };
}

async function sharedMemory(engine: GraphEngine, text: string) {
  const proposed = await engine.context.proposeMemory({
    text,
    kind: "constraint",
    sources: [{ path: "public/rule.ts", startLine: 1, endLine: 2 }],
  });
  await engine.context.acceptMemory(proposed.id);
  await engine.context.promoteMemory(proposed.id);
  return proposed.id;
}

const status = async (engine: GraphEngine, id: string) =>
  (await engine.context.listMemories()).find((memory) => memory.id === id)
    ?.status;
const authorized = async (engine: GraphEngine, id: string) =>
  (await engine.context.memoryExportReview(id)).exportAuthorized;

const REFUSALS: [
  string,
  Parameters<typeof terminalDeps>[0],
  OwnerGateReason,
][] = [
  ["a worker process", { env: { GRAPH_ENGINE_WORKER: "1" } }, "worker"],
  ["CI", { env: { CI: "true" } }, "ci"],
  ["piped standard input", { stdinIsTerminal: false }, "no-terminal"],
];

describe("memory-accept", () => {
  it("accepts a proposed memory for a person at a terminal, naming the memory and its content hash", async () => {
    const { engine } = await fixture();
    const memory = await engine.context.proposeMemory({
      text: "Keep the API stable",
      kind: "constraint",
    });
    const terminal = terminalDeps();
    const accepted = await memoryAcceptCommand(
      engine,
      memory.id,
      {},
      ownerGateFor(terminal),
    );
    expect(accepted.status).toBe("accepted");
    const printed = terminal.printed.join("");
    expect(printed).toContain(`memory ${memory.id}`);
    expect(printed).toContain(sha256("Keep the API stable").slice(0, 12));
    expect(printed).not.toContain(sha256("Keep the API stable").slice(0, 13));
  });

  it("names the kind, the memory it retires and the first line of its text in the sentence the person confirms", async () => {
    const { engine } = await fixture();
    const first = await engine.context.proposeMemory({
      text: "Use SQLite",
      kind: "decision",
    });
    await engine.context.acceptMemory(first.id);
    const successor = await engine.context.proposeMemory({
      text: "Use Postgres for storage\nSecond line stays out of the prompt",
      kind: "decision",
      supersedes: first.id,
    });
    const terminal = terminalDeps();
    await memoryAcceptCommand(engine, successor.id, {}, ownerGateFor(terminal));
    const printed = terminal.printed.join("");
    expect(printed).toContain("decision");
    expect(printed).toContain(`retires memory ${first.id}`);
    expect(printed).toContain("Use Postgres for storage");
    expect(printed).not.toContain("Second line");
  });

  it("refuses when the memory changed while the person was confirming, and accepts nothing", async () => {
    const { engine } = await fixture();
    const memory = await engine.context.proposeMemory({
      text: "Keep the API stable",
      kind: "constraint",
    });
    const terminal = terminalDeps();
    const gate = ownerGateFor(terminal);
    const refusal = await memoryAcceptCommand(
      engine,
      memory.id,
      {},
      async (action) => {
        // What `memory-assertions` could do during the 60-second window.
        await (engine.context as any).db.run(
          "UPDATE memories SET payload=json_set(payload,'$.createdAt','2026-01-01T00:00:00.000Z') WHERE id=?",
          [memory.id],
        );
        return gate(action);
      },
    ).catch((error: unknown) => error);
    expect((refusal as Error).message).toContain(
      "changed while you were confirming",
    );
    expect(await status(engine, memory.id)).toBe("proposed");
  });

  it.each(REFUSALS)(
    "refuses %s and leaves the memory proposed",
    async (_name, overrides, reason) => {
      const { engine } = await fixture();
      const memory = await engine.context.proposeMemory({
        text: "Keep the API stable",
        kind: "constraint",
      });
      const refusal = await memoryAcceptCommand(
        engine,
        memory.id,
        {},
        ownerGateFor(terminalDeps(overrides)),
      ).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(OwnerGateRefusal);
      expect((refusal as OwnerGateRefusal).reason).toBe(reason);
      expect((refusal as Error).message).toContain(
        `Run it yourself in a terminal: graph-engine memory-accept ${memory.id}`,
      );
      expect(await status(engine, memory.id)).toBe("proposed");
    },
  );

  it("refuses a wrong code and a timeout and leaves the memory proposed", async () => {
    const { engine } = await fixture();
    const memory = await engine.context.proposeMemory({
      text: "Keep the API stable",
      kind: "constraint",
    });
    for (const [typed, reason] of [
      [() => "ZZZZZZ", "challenge-failed"],
      [() => null, "challenge-timeout"],
    ] as const) {
      const refusal = await memoryAcceptCommand(
        engine,
        memory.id,
        {},
        ownerGateFor(terminalDeps({}, typed)),
      ).catch((error: unknown) => error);
      expect((refusal as OwnerGateRefusal).reason).toBe(reason);
      expect(await status(engine, memory.id)).toBe("proposed");
    }
  });

  it("does not ask again for a memory that is already accepted", async () => {
    const { engine } = await fixture();
    const memory = await engine.context.proposeMemory({
      text: "Keep the API stable",
      kind: "constraint",
    });
    await engine.context.acceptMemory(memory.id);
    const terminal = terminalDeps({ stdinIsTerminal: false });
    await expect(
      memoryAcceptCommand(engine, memory.id, {}, ownerGateFor(terminal)),
    ).resolves.toMatchObject({ status: "accepted" });
    expect(terminal.printed).toEqual([]);
  });

  it("refuses an unknown memory before asking anything", async () => {
    const { engine } = await fixture();
    const terminal = terminalDeps();
    await expect(
      memoryAcceptCommand(engine, "NOPE", {}, ownerGateFor(terminal)),
    ).rejects.toThrow("No memory named NOPE");
    expect(terminal.printed).toEqual([]);
  });

  it("memory-accept refuses on the command line with piped stdio, changing nothing", async () => {
    const { engine, graph } = await fixture();
    const memory = await engine.context.proposeMemory({
      text: "Keep the API stable",
      kind: "constraint",
    });
    const result = await graph("memory-accept", memory.id);
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("needs the project's owner at a terminal");
    expect(result.stderr).toContain(`graph-engine memory-accept ${memory.id}`);
    expect(await status(engine, memory.id)).toBe("proposed");
  }, 60_000);

  it("memory-accept refuses on the command line in a worker or CI environment, even without prompting", async () => {
    const { engine } = await fixture();
    const memory = await engine.context.proposeMemory({
      text: "Keep the API stable",
      kind: "constraint",
    });
    for (const [name, value, expected] of [
      ["GRAPH_ENGINE_WORKER", "1", "Graph-managed worker"],
      ["CI", "true", "CI environment variable"],
    ] as const) {
      const result = await new Promise<{ code: number; stderr: string }>(
        (resolve) =>
          execFile(
            process.execPath,
            [
              "--import",
              "tsx",
              CLI,
              "-C",
              engine.root,
              "memory-accept",
              memory.id,
            ],
            {
              cwd: ENGINE,
              env: {
                ...process.env,
                GRAPH_ENGINE_DATA_DIR: data,
                GRAPH_ENGINE_NO_FEEDBACK: "1",
                CI: "",
                GRAPH_ENGINE_WORKER: "",
                [name]: value,
              },
              timeout: 60_000,
            },
            (error, _stdout, stderr) =>
              resolve({
                code: error
                  ? Number((error as { code?: number }).code ?? 1)
                  : 0,
                stderr,
              }),
          ),
      );
      expect(result.code).toBe(1);
      expect(result.stderr).toContain(expected);
      expect(await status(engine, memory.id)).toBe("proposed");
    }
  }, 120_000);
});

describe("memory-export-authorize --sha256", () => {
  it("records consent for a person at a terminal, naming the memory and its content hash", async () => {
    const { engine } = await fixture();
    const text = "Keep the public rule exported";
    const id = await sharedMemory(engine, text);
    const terminal = terminalDeps();
    await memoryExportAuthorizeCommand(
      engine,
      id,
      sha256(text),
      ownerGateFor(terminal),
    );
    expect(await authorized(engine, id)).toBe(true);
    const printed = terminal.printed.join("");
    expect(printed).toContain(`memory ${id}`);
    expect(printed).toContain(sha256(text).slice(0, 12));
  });

  it.each(REFUSALS)(
    "refuses %s and records no consent",
    async (_name, overrides, reason) => {
      const { engine } = await fixture();
      const text = "Keep the public rule exported";
      const id = await sharedMemory(engine, text);
      const refusal = await memoryExportAuthorizeCommand(
        engine,
        id,
        sha256(text),
        ownerGateFor(terminalDeps(overrides)),
      ).catch((error: unknown) => error);
      expect((refusal as OwnerGateRefusal).reason).toBe(reason);
      expect((refusal as Error).message).toContain(
        `graph-engine memory-export-authorize ${id} --sha256 ${sha256(text)}`,
      );
      expect(await authorized(engine, id)).toBe(false);
    },
  );

  it("refuses a wrong code and records no consent", async () => {
    const { engine } = await fixture();
    const text = "Keep the public rule exported";
    const id = await sharedMemory(engine, text);
    await expect(
      memoryExportAuthorizeCommand(
        engine,
        id,
        sha256(text),
        ownerGateFor(terminalDeps({}, () => "ZZZZZZ")),
      ),
    ).rejects.toMatchObject({ reason: "challenge-failed" });
    expect(await authorized(engine, id)).toBe(false);
  });

  it("refuses a hash that does not match before asking anything", async () => {
    const { engine } = await fixture();
    const id = await sharedMemory(engine, "Keep the public rule exported");
    const terminal = terminalDeps();
    await expect(
      memoryExportAuthorizeCommand(
        engine,
        id,
        sha256("other"),
        ownerGateFor(terminal),
      ),
    ).rejects.toThrow("The SHA-256 does not match");
    expect(terminal.printed).toEqual([]);
  });

  it("memory-export-authorize refuses on the command line with piped stdio, changing nothing, and still reviews without a terminal", async () => {
    const { engine, graph } = await fixture();
    const text = "Keep the public rule exported";
    const id = await sharedMemory(engine, text);
    const review = await graph("memory-export-authorize", id);
    expect(review.code).toBe(0);
    expect(JSON.parse(review.stdout)).toMatchObject({
      text,
      textSha256: sha256(text),
      exportAuthorized: false,
    });
    const result = await graph(
      "memory-export-authorize",
      id,
      "--sha256",
      sha256(text),
    );
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("needs the project's owner at a terminal");
    expect(await authorized(engine, id)).toBe(false);
  }, 120_000);
});

describe("plan-approve --yes", () => {
  async function planned(engine: GraphEngine, objective = "Fix addition") {
    return engine.createPlan({
      objective,
      acceptance: ["2 + 3 is 5"],
      providerId: "local",
    });
  }

  it("approves for a person at a terminal, records the terminal channel and names the plan", async () => {
    const { engine } = await fixture();
    const plan = await planned(engine);
    const current = planSha256(engine.store.plan(plan.id));
    const terminal = terminalDeps();
    const [approval] = await planApproveCommand(
      engine,
      [plan.id],
      [current],
      undefined,
      ownerGateFor(terminal),
    );
    expect(approval).toMatchObject({
      planId: plan.id,
      planSha256: current,
      approvedVia: "owner-gate",
    });
    expect(engine.store.planApproved(plan.id)).toBe(true);
    expect(terminal.printed.join("")).toContain(plan.id);
    expect(terminal.printed.join("")).toContain(current.slice(0, 12));
  });

  it.each(REFUSALS)(
    "refuses %s and approves nothing",
    async (_name, overrides, reason) => {
      const { engine } = await fixture();
      const plan = await planned(engine);
      const refusal = await planApproveCommand(
        engine,
        [plan.id],
        [planSha256(engine.store.plan(plan.id))],
        undefined,
        ownerGateFor(terminalDeps(overrides)),
      ).catch((error: unknown) => error);
      expect((refusal as OwnerGateRefusal).reason).toBe(reason);
      expect((refusal as Error).message).toContain(
        `graph-engine plan-approve ${plan.id} --yes`,
      );
      expect(engine.store.planApproved(plan.id)).toBe(false);
      expect(engine.store.planApproval(plan.id).approval).toBeNull();
    },
  );

  it("refuses a wrong code and a timeout and approves nothing", async () => {
    const { engine } = await fixture();
    const plan = await planned(engine);
    const current = [planSha256(engine.store.plan(plan.id))];
    for (const [typed, reason] of [
      [() => "ZZZZZZ", "challenge-failed"],
      [() => null, "challenge-timeout"],
    ] as const) {
      await expect(
        planApproveCommand(
          engine,
          [plan.id],
          current,
          undefined,
          ownerGateFor(terminalDeps({}, typed)),
        ),
      ).rejects.toMatchObject({ reason });
      expect(engine.store.planApproved(plan.id)).toBe(false);
    }
  });

  it("refuses an --expect that does not match before asking anything", async () => {
    const { engine } = await fixture();
    const plan = await planned(engine);
    const terminal = terminalDeps();
    await expect(
      planApproveCommand(
        engine,
        [plan.id],
        [planSha256(engine.store.plan(plan.id))],
        ["0".repeat(64)],
        ownerGateFor(terminal),
      ),
    ).rejects.toThrow("so nothing was approved");
    expect(terminal.printed).toEqual([]);
  });

  it("plan-approve refuses on the command line with piped stdio, changing nothing, and still shows the plan", async () => {
    const { engine, graph } = await fixture();
    const plan = await planned(engine);
    const shown = await graph("plan-approve", plan.id);
    expect(shown.code).toBe(0);
    expect(JSON.parse(shown.stdout)).toMatchObject({ planId: plan.id });
    const result = await graph("plan-approve", plan.id, "--yes");
    expect(result.code).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("needs the project's owner at a terminal");
    expect(engine.store.planApproved(plan.id)).toBe(false);
  }, 120_000);
});
