import { afterEach, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rename, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { GraphEngine } from "../src/service.js";
import { initializeProject, projectDataDir } from "../src/project.js";
import { createServer } from "../src/server.js";
import { createMcpServer } from "../src/mcp.js";

// A failed Git listing names the project's absolute path and Git's own
// diagnostics. The dashboard's 4xx body and a cloud-backed MCP client get
// the refusal only; the detail stays with the person at this machine.
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function brokenRepository() {
  const root = await mkdtemp(path.join(os.tmpdir(), "graph-git-listing-"));
  await mkdir(path.join(root, "src"));
  await writeFile(path.join(root, "src", "a.ts"), "export const a = 1;\n");
  execFileSync("git", ["init", "-q"], { cwd: root });
  const config = await initializeProject(root);
  config.policy.inference = "allowlisted";
  config.policy.network = "allowlisted";
  config.policy.exportPaths = ["src/**"];
  await writeFile(
    path.join(root, ".graph", "project.json"),
    JSON.stringify(config),
  );
  const engine = await GraphEngine.open(root);
  cleanups.push(async () => {
    await engine.close();
    await rm(root, { recursive: true, force: true });
    await rm(projectDataDir(config.projectId), {
      recursive: true,
      force: true,
    });
  });
  // .git is still on disk, so the engine refuses rather than walking.
  await rename(path.join(root, ".git", "HEAD"), path.join(root, ".git", "X"));
  return { root, engine };
}

it("keeps the project path out of the dashboard's error body", async () => {
  const { root, engine } = await brokenRepository();
  const { app } = createServer(engine, "test-token");
  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/index",
      headers: { host: "127.0.0.1", authorization: "Bearer test-token" },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toContain(
      "Could not list repository files with git",
    );
    expect(response.body).not.toContain(root);
    expect(response.body).not.toContain("fatal:");
  } finally {
    await app.close();
  }
});

it("keeps the project path out of a cloud client's context_get error", async () => {
  const { root, engine } = await brokenRepository();
  const server = createMcpServer(engine, { client: "cloud" });
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "toy", version: "1.0.0" });
  await client.connect(clientSide);
  try {
    const result = await client.callTool({
      name: "context_get",
      arguments: { query: "a" },
    });
    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toContain("Could not list repository files with git");
    expect(text).not.toContain(root);
  } finally {
    await client.close();
  }
});
