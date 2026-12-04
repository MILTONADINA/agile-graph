import { afterEach, describe, expect, it } from "vitest";
import type { GraphEngine } from "../src/service.js";
import { createServer } from "../src/server.js";

const TOKEN = "test-token";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe("event stream store faults", () => {
  it("ends the stream instead of throwing from the poll timer when the store fails", async () => {
    let calls = 0;
    const engine = {
      store: {
        run: () => ({}),
        eventsAfter: (_id: string, after: number) => {
          calls += 1;
          if (calls > 1)
            throw Object.assign(new Error("database is locked"), {
              code: "SQLITE_BUSY",
            });
          return { events: [], seqs: [], lastSeq: after };
        },
      },
    } as unknown as GraphEngine;
    const { app } = createServer(engine, TOKEN);
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    cleanups.push(async () => {
      app.server.closeAllConnections();
      await app.close();
    });
    const response = await fetch(`${address}/api/runs/r1/events`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const outcome = await Promise.race([
      reader.read().then((r) => (r.done ? "ended" : "data")),
      new Promise((resolve) => setTimeout(() => resolve("open"), 2500)),
    ]);
    expect(outcome).toBe("ended");
  }, 10000);
});
