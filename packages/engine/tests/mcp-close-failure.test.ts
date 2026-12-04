import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { closeWhenInputEnds } from "../src/mcp.js";
import { checked } from "../src/util.js";

// A server close that fails while the input has ended must be reported on
// standard error, not escape as an unhandled promise rejection that crashes
// the process.
it("reports a failed close on stderr instead of an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const exitCode = process.exitCode;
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
    expect(process.exitCode).toBe(1);
  } finally {
    process.off("unhandledRejection", onUnhandled);
    stderr.mockRestore();
    process.exitCode = exitCode;
  }
});

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const ENGINE = fileURLToPath(new URL("../", import.meta.url));
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

// Through the CLI: the client ends stdin, the server's close fails, and the
// process reports that once and exits 1 rather than 0.
it("exits 1 after a failed close when its client closes stdin", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "graph-mcp-close-"));
  const data = await mkdtemp(path.join(tmpdir(), "graph-mcp-close-data-"));
  directories.push(root, data);
  await checked("git", ["init", "-q"], { cwd: root });
  // Loaded before the CLI: the SDK server's close finishes, then rejects.
  const preload = path.join(data, "failing-close.mjs");
  const sdk = import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js");
  await writeFile(
    preload,
    `import { McpServer } from ${JSON.stringify(sdk)};
const close = McpServer.prototype.close;
McpServer.prototype.close = async function () {
  await close.call(this);
  throw new Error("injected close failure");
};
`,
  );
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env))
    if (value !== undefined) env[key] = value;
  Object.assign(env, {
    GRAPH_ENGINE_DATA_DIR: data,
    CI: "",
    GRAPH_ENGINE_NO_FEEDBACK: "1",
  });
  const argv = (...args: string[]) => [
    "--import",
    "tsx",
    "--import",
    pathToFileURL(preload).href,
    CLI,
    "-C",
    root,
    ...args,
  ];
  await checked(process.execPath, argv("init"), { cwd: ENGINE, env });
  const child = spawn(process.execPath, argv("mcp", "--client", "cloud"), {
    cwd: ENGINE,
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => (stderr += chunk));
  child.stdout.resume();
  try {
    const exited = once(child, "exit");
    child.stdin.end();
    const [code, signal] = await exited;
    expect({ code, signal }, stderr).toEqual({ code: 1, signal: null });
    expect(stderr.match(/injected close failure/g), stderr).toHaveLength(1);
    expect(stderr, stderr).toContain(
      "graph-engine mcp: closing the server failed",
    );
    expect(stderr, stderr).not.toContain("Fatal error");
  } finally {
    child.kill("SIGKILL");
  }
}, 120_000);
