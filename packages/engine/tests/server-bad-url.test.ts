import { afterEach, describe, expect, it, vi } from "vitest";
import type { GraphEngine } from "../src/service.js";
import { createServer } from "../src/server.js";

const TOKEN = "test-token";
const auth = { authorization: `Bearer ${TOKEN}` };
afterEach(() => vi.restoreAllMocks());

// Fastify answers a path it cannot decode before any hook runs, so this
// refusal needs the same headers, body shape and log line as the others.
describe("dashboard server: undecodable request path", () => {
  it("answers with the security headers, no echoed path, and one log line", async () => {
    const lines: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(((
      chunk: string | Uint8Array,
    ) => {
      lines.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    const { app } = createServer({} as GraphEngine, TOKEN, {
      logRequests: true,
    });
    const response = await app.inject({
      url: "/api/%E0%A4%A/reflected-segment?token=secret",
      headers: auth,
    });
    await app.close();
    expect(response.statusCode).toBe(400);
    expect(response.headers["referrer-policy"]).toBe("no-referrer");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(String(response.headers["content-security-policy"])).toContain(
      "default-src 'self'",
    );
    expect(response.json()).toEqual({ error: "Bad request path" });
    expect(response.body).not.toContain("reflected-segment");
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(entry).toMatchObject({
      level: "warn",
      method: "GET",
      route: "(unmatched)",
      status: 400,
    });
    for (const leak of ["reflected-segment", "secret", TOKEN])
      expect(lines.join("")).not.toContain(leak);
  });
});
