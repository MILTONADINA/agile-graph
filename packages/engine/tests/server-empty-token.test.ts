import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { GraphEngine } from "../src/service.js";
import { initializeProject } from "../src/project.js";
import { createServer } from "../src/server.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function openEngine() {
  const root = await mkdtemp(path.join(os.tmpdir(), "graph-http-empty-"));
  await initializeProject(root);
  const engine = await GraphEngine.open(root);
  cleanups.push(async () => {
    await engine.close();
    await rm(root, { recursive: true, force: true });
  });
  return engine;
}

describe("dashboard server access token", () => {
  it("refuses an empty token instead of serving the API without one", async () => {
    const engine = await openEngine();
    expect(() => createServer(engine, "")).toThrow(/token/i);
  });

  it("still generates a strong token by default", async () => {
    const engine = await openEngine();
    const { app, token } = createServer(engine);
    cleanups.push(() => app.close());
    expect(token).toMatch(/^[0-9a-f]{64}$/);
    const response = await app.inject({
      url: "/api/memories",
      headers: { host: "localhost" },
    });
    expect(response.statusCode).toBe(401);
  });
});
