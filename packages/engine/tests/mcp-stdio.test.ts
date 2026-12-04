import { describe, expect, it } from "vitest";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { screenJsonRpcLine, screenJsonRpcLines } from "../src/mcp-stdio.js";

describe("JSON-RPC stdio screening (#297)", () => {
  it("answers each malformed frame with the JSON-RPC error code and a fixed message", () => {
    expect(screenJsonRpcLine("{not json")).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
    expect(screenJsonRpcLine('{"jsonrpc":"2.0","id":77}')).toMatchObject({
      id: 77,
      error: { code: -32600 },
    });
    expect(
      screenJsonRpcLine(
        '{"jsonrpc":"2.0","id":21,"method":"tools/call","params":null}',
      ),
    ).toMatchObject({ id: 21, error: { code: -32600 } });
    expect(screenJsonRpcLine("[]")).toMatchObject({
      id: null,
      error: { code: -32600 },
    });
    const strings = screenJsonRpcLine(
      '{"jsonrpc":"2.0","id":22,"method":"tools/call","params":{"name":"symbol_search","arguments":"x"}}',
    );
    expect(strings).toEqual({
      jsonrpc: "2.0",
      id: 22,
      error: {
        code: -32602,
        message: "Invalid params: arguments must be an object",
      },
    });
  });

  it("passes valid messages through unchanged, including notifications", () => {
    for (const line of [
      '{"jsonrpc":"2.0","id":1,"method":"ping"}',
      '{"jsonrpc":"2.0","method":"notifications/initialized"}',
      '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"x","arguments":{}}}',
      '{"jsonrpc":"2.0","id":3,"result":{}}',
    ])
      expect(screenJsonRpcLine(line), line).toBeUndefined();
  });

  it("forwards valid lines, answers the rest, and ends only after the last answer", async () => {
    const input = new PassThrough();
    const replies: unknown[] = [];
    const output = screenJsonRpcLines(input, async (message) => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      replies.push(message);
    });
    let forwarded = "";
    output.on("data", (chunk) => (forwarded += chunk));
    input.write('{"jsonrpc":"2.0","id":1,"method":"ping"}\r\n{not');
    input.write(" json\n\n");
    input.end('{"jsonrpc":"2.0","id":9}');
    await once(output, "end");
    expect(forwarded).toBe('{"jsonrpc":"2.0","id":1,"method":"ping"}\n');
    expect(replies).toMatchObject([
      { id: null, error: { code: -32700 } },
      { id: 9, error: { code: -32600 } },
    ]);
  });

  it("lets go of its input once its output closes", () => {
    const input = new PassThrough();
    const output = screenJsonRpcLines(input, async () => {});
    expect(input.listenerCount("data")).toBe(1);
    output.destroy();
    return new Promise<void>((resolve) =>
      setImmediate(() => {
        expect(input.listenerCount("data")).toBe(0);
        expect(input.listenerCount("end")).toBe(0);
        expect(input.isPaused()).toBe(true);
        resolve();
      }),
    );
  });
  it("refuses a line over 10 MB even when its newline arrives in the same chunk", async () => {
    const input = new PassThrough();
    const replies: unknown[] = [];
    const output = screenJsonRpcLines(input, async (message) => {
      replies.push(message);
    });
    let forwarded = "";
    output.on("data", (chunk) => (forwarded += chunk));
    input.write("x".repeat(10 * 1024 * 1024 - 1));
    input.write("xx\n");
    input.end('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
    await once(output, "end");
    expect(replies).toMatchObject([
      { id: null, error: { code: -32600, message: "Request too large" } },
    ]);
    expect(forwarded).toBe('{"jsonrpc":"2.0","id":2,"method":"ping"}\n');
  });

  it("forwards only lines the SDK transport accepts, so one message cannot close it", async () => {
    // Invalid UTF-8 decodes to three-byte U+FFFD, and a line of exactly
    // 10 MB plus its newline is one byte over the SDK's buffer; either one
    // made the SDK transport close, ending the whole server with no reply.
    const prefix =
      '{"jsonrpc":"2.0","id":1,"method":"ping","params":{"_meta":{"x":"';
    const suffix = '"}}}';
    const invalid = Buffer.concat([
      Buffer.from(prefix),
      Buffer.alloc(4 * 1024 * 1024, 0xff),
      Buffer.from(`${suffix}\n`),
    ]);
    const exact = `${prefix.replace('"id":1', '"id":2')}${"a".repeat(
      10 * 1024 * 1024 - prefix.length - suffix.length,
    )}${suffix}\n`;
    const input = new PassThrough();
    const replies: unknown[] = [];
    const output = screenJsonRpcLines(input, async (message) => {
      replies.push(message);
    });
    const transport = new StdioServerTransport(output, new PassThrough());
    const received: unknown[] = [];
    let closed = false;
    const settled = new Promise<void>((resolve) => {
      transport.onclose = () => {
        closed = true;
        resolve();
      };
      output.once("end", () => resolve());
    });
    transport.onmessage = (message) => received.push(message);
    await transport.start();
    input.write(invalid);
    input.write(exact);
    input.end('{"jsonrpc":"2.0","id":3,"method":"ping"}\n');
    await settled;
    expect(closed).toBe(false);
    expect(received.map((message) => (message as { id: unknown }).id)).toEqual([
      1, 3,
    ]);
    expect(replies).toMatchObject([
      { id: null, error: { code: -32600, message: "Request too large" } },
    ]);
  });
});
