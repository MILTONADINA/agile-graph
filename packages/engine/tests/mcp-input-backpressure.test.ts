import { afterEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { GraphEngine } from "../src/service.js";
import { initializeProject, projectDataDir } from "../src/project.js";
import {
  createMcpServer,
  MAX_BUFFERED_OUTPUT_BYTES,
  MAX_RUNNING_TOOL_CALLS,
  pauseInputWhileBusy,
} from "../src/mcp.js";

// A client may pipeline requests without waiting for replies, or stop reading
// the server's output. The stdio server stops reading its input while too many
// tool calls are running or too many reply bytes are waiting to be written,
// so neither grows its memory without bound.

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const step of cleanup.splice(0).reverse()) await step();
});

async function connected() {
  const root = await mkdtemp(path.join(os.tmpdir(), "graph-mcp-flow-"));
  const config = await initializeProject(root);
  const engine = await GraphEngine.open(root);
  cleanup.push(async () => {
    await engine.close();
    await rm(root, { recursive: true, force: true });
    await rm(projectDataDir(config.projectId), {
      recursive: true,
      force: true,
    });
  });
  const server = createMcpServer(engine, { client: "local" });
  const client = new Client({ name: "flow-test", version: "1.0.0" });
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  cleanup.push(async () => {
    await client.close();
    await server.close();
  });
  return { engine, server, client, serverTransport };
}

function flow() {
  const state = { paused: false, pauses: 0, resumes: 0 };
  return {
    state,
    input: {
      pause() {
        state.paused = true;
        state.pauses++;
        return this as unknown as NodeJS.ReadableStream;
      },
      resume() {
        state.paused = false;
        state.resumes++;
        return this as unknown as NodeJS.ReadableStream;
      },
    },
  };
}

describe("MCP stdio input backpressure", () => {
  it("stops reading input while the limit of tool calls is running", async () => {
    const { engine, server, client, serverTransport } = await connected();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    vi.spyOn(engine.context, "searchSymbols").mockImplementation(async () => {
      await gate;
      return [];
    });
    const output = Object.assign(new EventEmitter(), { writableLength: 0 });
    const { state, input } = flow();
    pauseInputWhileBusy(server, serverTransport, output, input);
    const calls = Array.from({ length: MAX_RUNNING_TOOL_CALLS }, (_, index) =>
      client.callTool({
        name: "symbol_search",
        arguments: { query: `q${index}` },
      }),
    );
    await vi.waitFor(() => expect(state.paused).toBe(true));
    release();
    await Promise.all(calls);
    await vi.waitFor(() => expect(state.paused).toBe(false));
    expect(state.pauses).toBe(1);
  });

  it("stops reading input while replies wait to be written out", async () => {
    const { server, client, serverTransport } = await connected();
    const output = Object.assign(new EventEmitter(), {
      writableLength: MAX_BUFFERED_OUTPUT_BYTES,
    });
    const { state, input } = flow();
    pauseInputWhileBusy(server, serverTransport, output, input);
    await client.ping();
    expect(state.paused).toBe(true);
    output.writableLength = 0;
    output.emit("drain");
    expect(state.paused).toBe(false);
  });
});
