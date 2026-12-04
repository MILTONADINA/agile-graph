import { afterEach, describe, expect, it } from "vitest";
import net from "node:net";
import type { GraphEngine } from "../src/service.js";
import { createServer } from "../src/server.js";

const TOKEN = "test-token";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function listen() {
  const engine = {
    store: {
      run: () => ({}),
      eventsAfter: (_id: string, after: number) => ({
        events: [],
        seqs: [],
        lastSeq: after,
      }),
    },
    context: { getContext: () => ({ ok: true }) },
    refresh: async () => ({}),
  } as unknown as GraphEngine;
  const { app } = createServer(engine, TOKEN, { requestTimeoutMs: 1000 });
  await app.listen({ host: "127.0.0.1", port: 0 });
  const { port } = app.server.address() as net.AddressInfo;
  cleanups.push(async () => {
    app.server.closeAllConnections();
    await app.close();
  });
  return port;
}

/** Open a socket, send `head`, then trickle one byte every 200 ms. */
function trickle(port: number, head: string) {
  const socket = net.connect(port, "127.0.0.1");
  let data = "";
  const closed = new Promise<string>((resolve) =>
    socket.on("close", () => resolve(data)),
  );
  socket.on("data", (chunk) => (data += chunk));
  socket.on("error", () => {});
  socket.write(head);
  const timer = setInterval(() => socket.write(" "), 200);
  cleanups.push(async () => {
    clearInterval(timer);
    socket.destroy();
  });
  return { socket, closed };
}

const within = <T>(promise: Promise<T>, ms: number) =>
  Promise.race([
    promise,
    new Promise<"timeout">((resolve) =>
      setTimeout(() => resolve("timeout"), ms),
    ),
  ]);

describe("dashboard server request timeout", () => {
  it("closes a connection whose request body never finishes arriving", async () => {
    const port = await listen();
    // Unauthenticated: the 401 is sent, but the unread body kept the socket.
    const anonymous = trickle(
      port,
      "POST /api/context HTTP/1.1\r\nHost: 127.0.0.1\r\n" +
        "Content-Type: application/json\r\nContent-Length: 900000\r\n\r\n",
    );
    const authorized = trickle(
      port,
      `POST /api/context HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${TOKEN}\r\n` +
        "Content-Type: application/json\r\nContent-Length: 900000\r\n\r\n",
    );
    const headers = trickle(
      port,
      "GET /api/health HTTP/1.1\r\nHost: 127.0.0.1\r\nX-Slow: ",
    );
    expect(await within(anonymous.closed, 6000)).not.toBe("timeout");
    expect(await within(authorized.closed, 6000)).not.toBe("timeout");
    expect(await within(headers.closed, 6000)).not.toBe("timeout");
  }, 20_000);

  it("keeps an event stream open past the request timeout", async () => {
    const port = await listen();
    const response = await fetch(
      `http://127.0.0.1:${port}/api/runs/r1/events`,
      {
        headers: { authorization: `Bearer ${TOKEN}` },
      },
    );
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const ended = reader.read().then(() => "ended");
    expect(await within(ended, 3000)).toBe("timeout");
    await reader.cancel();
  }, 20_000);
});
