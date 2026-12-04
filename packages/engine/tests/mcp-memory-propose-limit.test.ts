import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { GraphEngine } from "../src/service.js";
import { initializeProject, projectDataDir } from "../src/project.js";
import { createMcpServer } from "../src/mcp.js";
import { MAX_PENDING_MCP_MEMORY_PROPOSALS } from "../src/context/index.js";

// An MCP client could call memory_propose without limit, each call storing
// up to 16000 characters, and fill the operator's disk with proposals that
// only a person can clear. Proposals awaiting review are now capped.
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function connect(client: "cloud" | "local") {
  const root = await mkdtemp(path.join(os.tmpdir(), "graph-propose-limit-"));
  const config = await initializeProject(root);
  config.policy.inference = "allowlisted";
  config.policy.network = "allowlisted";
  await writeFile(
    path.join(root, ".graph", "project.json"),
    JSON.stringify(config),
  );
  const engine = await GraphEngine.open(root);
  const server = createMcpServer(engine, { client });
  const mcp = new Client({ name: "propose-limit-test", version: "1.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await mcp.connect(clientTransport);
  cleanups.push(async () => {
    await mcp.close();
    await server.close();
    await engine.close();
    await rm(root, { recursive: true, force: true });
    await rm(projectDataDir(config.projectId), {
      recursive: true,
      force: true,
    });
  });
  const propose = async (index: number) =>
    (await mcp.callTool({
      name: "memory_propose",
      arguments: { text: `Toy observation ${index}`, kind: "observation" },
    })) as { isError?: boolean; content: { text: string }[] };
  return { engine, propose };
}

const pending = async (engine: GraphEngine) =>
  (await engine.context.listMemories()).filter(
    (memory) => memory.status === "proposed",
  );

describe("memory_propose pending limit", () => {
  it("refuses a proposal once the cap of MCP proposals awaits review, and accepts again after one is reviewed", async () => {
    const { engine, propose } = await connect("cloud");
    for (let index = 0; index < MAX_PENDING_MCP_MEMORY_PROPOSALS; index++)
      expect((await propose(index)).isError).toBeFalsy();
    const refused = await propose(-1);
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toMatch(/awaiting review/);
    expect(await pending(engine)).toHaveLength(
      MAX_PENDING_MCP_MEMORY_PROPOSALS,
    );
    const [first] = await pending(engine);
    await engine.context.rejectMemory(first!.id, "toy review");
    expect((await propose(-2)).isError).toBeFalsy();
    // A person's own proposals are not limited by the MCP cap.
    await engine.context.proposeMemory({
      text: "Toy operator observation",
      kind: "observation",
    });
  }, 60_000);

  it("holds the cap under concurrent calls", async () => {
    const { engine, propose } = await connect("local");
    const results = await Promise.all(
      Array.from(
        { length: MAX_PENDING_MCP_MEMORY_PROPOSALS + 40 },
        (_, index) => propose(index),
      ),
    );
    expect(results.filter((result) => !result.isError)).toHaveLength(
      MAX_PENDING_MCP_MEMORY_PROPOSALS,
    );
    expect(await pending(engine)).toHaveLength(
      MAX_PENDING_MCP_MEMORY_PROPOSALS,
    );
  }, 60_000);
});
