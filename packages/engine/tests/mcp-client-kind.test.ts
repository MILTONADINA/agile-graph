import { afterEach, expect, it } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GraphEngine } from "../src/service.js";
import { initializeProject, projectDataDir } from "../src/project.js";
import { createMcpServer, type McpServerOptions } from "../src/mcp.js";

// createMcpServer is a public export. Its export filtering applies when the
// client kind is "cloud", so a kind that is neither "local" nor "cloud" (a
// missing field, or a differently cased value read from a configuration
// file) must be refused rather than served as an unfiltered local client.
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

it.each([undefined, "Cloud", "remote", ""])(
  "refuses an MCP server whose client kind is %j",
  async (client) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "graph-mcp-kind-"));
    const config = await initializeProject(root);
    await writeFile(
      path.join(root, "math.ts"),
      "export const add = (a: number, b: number) => a + b;\n",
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
    expect(() =>
      createMcpServer(engine, { client } as unknown as McpServerOptions),
    ).toThrow(/client must be "local" or "cloud"/);
  },
);
