import { afterEach, expect, it } from "vitest";
import type { GraphEngine } from "../src/service.js";
import { createServer } from "../src/server.js";

const TOKEN = "test-token";
const auth = { authorization: `Bearer ${TOKEN}` };
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

// A store whose event reads fail from the given call on, as a busy or
// damaged database would.
async function listen(failFromCall: number) {
  let calls = 0;
  const engine = {
    store: {
      run: () => ({}),
      eventsAfter: (_id: string, after: number) => {
        calls += 1;
        if (calls >= failFromCall)
          throw Object.assign(new Error("database is locked"), {
            code: "SQLITE_BUSY",
          });
        return { events: [], seqs: [], lastSeq: after };
      },
    },
  } as unknown as GraphEngine;
  const { app } = createServer(engine, TOKEN, { maxEventStreams: 1 });
  const address = await app.listen({ host: "127.0.0.1", port: 0 });
  cleanups.push(async () => {
    app.server.closeAllConnections();
    await app.close();
  });
  return address;
}

async function drain(response: Response): Promise<"ended"> {
  const reader = response.body!.getReader();
  try {
    for (;;) if ((await reader.read()).done) return "ended";
  } catch {
    return "ended";
  }
}

it("ends only the event stream whose later read fails, not the server", async () => {
  const address = await listen(2);
  const stream = await fetch(`${address}/api/runs/r1/events`, {
    headers: auth,
  });
  expect(stream.status).toBe(200);
  // The failing poll ends this stream and frees its slot.
  expect(await drain(stream)).toBe("ended");
  const health = await fetch(`${address}/api/health`, { headers: auth });
  expect(health.status).toBe(200);
  const next = await fetch(`${address}/api/runs/r1/events`, { headers: auth });
  expect(next.status).toBe(200);
  await drain(next);
}, 10_000);

it("ends an event stream whose first read fails instead of leaving it open", async () => {
  const address = await listen(1);
  const stream = await fetch(`${address}/api/runs/r1/events`, {
    headers: auth,
  });
  expect(stream.status).toBe(200);
  expect(await drain(stream)).toBe("ended");
}, 10_000);
