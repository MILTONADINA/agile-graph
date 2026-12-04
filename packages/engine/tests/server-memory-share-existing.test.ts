import { it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { GraphEngine } from "../src/service.js";
import { initializeProject } from "../src/project.js";
import { createServer } from "../src/server.js";

const headers = { host: "localhost", authorization: "Bearer test-token" };

it.skipIf(process.platform === "win32")(
  "refuses to share over a .graph/knowledge file that is not a regular file instead of reading through it",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "graph-share-existing-"));
    const config = await initializeProject(root);
    const engine = await GraphEngine.open(root);
    const { app } = createServer(engine, "test-token");
    try {
      // A shared memory arrives in the repository and is imported.
      const id = "shared-note-0001";
      const directory = path.join(root, ".graph", "knowledge");
      const file = path.join(directory, `${id}.json`);
      await mkdir(directory, { recursive: true });
      await writeFile(
        file,
        `${JSON.stringify(
          {
            version: "1.0.0",
            id,
            projectId: config.projectId,
            kind: "observation",
            text: "A shared toy note.",
            visibility: "shared",
            status: "accepted",
            createdAt: "2026-01-01T00:00:00.000Z",
            sources: [],
          },
          null,
          2,
        )}\n`,
      );
      await app.inject({ method: "POST", url: "/api/index", headers });
      // A later checkout replaces the file with a link to something that
      // never finishes reading (a FIFO here; /dev/zero has the same effect).
      await rm(file);
      const fifo = path.join(root, "never-ends");
      execFileSync("mkfifo", [fifo]);
      await symlink(fifo, file);
      const outcome = await Promise.race([
        app.inject({
          method: "POST",
          url: `/api/memories/${id}/promote`,
          headers,
        }),
        new Promise<"hung">((resolve) =>
          setTimeout(() => resolve("hung"), 3000),
        ),
      ]);
      expect(outcome).not.toBe("hung");
      if (outcome === "hung") return;
      expect(outcome.statusCode).toBe(400);
      expect(outcome.json().error).toContain(`.graph/knowledge/${id}.json`);
    } finally {
      await app.close();
      await engine.close();
      await rm(root, { recursive: true, force: true });
    }
  },
  20000,
);
