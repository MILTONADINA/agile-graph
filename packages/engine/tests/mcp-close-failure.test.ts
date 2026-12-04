import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { closeWhenInputEnds } from "../src/mcp.js";

// A server close that fails while the input has ended must be reported on
// standard error, not escape as an unhandled promise rejection that crashes
// the process.
it("reports a failed close on stderr instead of an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  try {
    const server = {
      close: () => Promise.reject(new Error("close failed")),
    } as unknown as McpServer;
    const input = new EventEmitter();
    closeWhenInputEnds(
      server,
      { send: async () => {} } as never,
      input as never,
    );
    input.emit("end");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(unhandled).toEqual([]);
    expect(stderr.mock.calls.join("")).toContain("close failed");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    stderr.mockRestore();
  }
});
