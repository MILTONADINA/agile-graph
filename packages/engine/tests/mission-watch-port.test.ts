import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createEndpoint, watcherPort } from "../src/mission/endpoint.js";
import { CHECK_IDS, type Collectors } from "../src/mission/types.js";
import {
  LOCK_HELD_EXIT,
  NO_PORT_EXIT,
  PORT_CHANGED_EXIT,
  runWatch,
  type WatchDeps,
} from "../src/mission/watch.js";

let base: string;
let root: string;
let keyDir: string;
let endpoint: ReturnType<typeof createEndpoint>;
let errs: string[];

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}
async function config(extra: Record<string, unknown> = {}) {
  await writeFile(
    path.join(root, ".graph", "mission.json"),
    JSON.stringify({
      accepted: CHECK_IDS.map((check) => ({
        check,
        reason: "toy",
        at: "2026-12-03T00:00:00.000Z",
        until: "2026-12-10",
      })),
      ...extra,
    }),
  );
}
const collectors = (): Collectors => ({
  now: () => new Date("2026-12-03T12:00:00.000Z"),
  git: async () => ({ code: 0, stdout: "" }),
  gh: async () => ({ code: 0, stdout: "[]" }),
  processes: async () => [],
  disk: async () => ({ freeBytes: 90, totalBytes: 100 }),
  cpuIdlePercent: async () => 95,
  probeWatcher: (watched, port) => endpoint.probe(watched, port),
});
const deps = (patch: Partial<WatchDeps> = {}): WatchDeps => ({
  collectors: collectors(),
  sleep: async () => undefined,
  runJudgement: async () => {
    throw new Error("no judgement");
  },
  write: () => undefined,
  error: (line) => errs.push(line),
  signal: new AbortController().signal,
  pid: process.pid,
  endpoint,
  ...patch,
});
/** A long-running watcher that parks in its sleep until `release` is called. */
function parked() {
  let release: () => void = () => undefined;
  let sleeping: () => void = () => undefined;
  const asleep = new Promise<void>((resolve) => (sleeping = resolve));
  const result = runWatch(
    { root, intervalSeconds: 60, once: false },
    deps({
      sleep: () =>
        new Promise<void>((resolve) => {
          release = resolve;
          sleeping();
        }),
    }),
  );
  return { result, asleep, wake: () => release() };
}
const once = () => runWatch({ root, intervalSeconds: 60, once: true }, deps());
const answers = async (port: number) =>
  (await endpoint.probe(root, port)) !== null;

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "mission-port-")));
  root = path.join(base, "project");
  await mkdir(path.join(root, ".graph", "mission"), { recursive: true });
  for (const name of [
    "jobs",
    "dispositions",
    "decisions",
    "reviews",
    "lessons",
    "anomalies",
    "answers",
    "check-log",
  ])
    await writeFile(path.join(root, ".graph", "mission", `${name}.jsonl`), "");
  keyDir = await mkdtemp(path.join(tmpdir(), "mission-key-"));
  endpoint = createEndpoint({
    keyPath: path.join(keyDir, "mission-watch.key"),
  });
  errs = [];
  await config();
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
  await rm(keyDir, { recursive: true, force: true });
});

describe("one watcher across a port change", () => {
  it("a watcher on the default port: a second starter with a new watchPort refuses and never binds; the first exits 6; then the new port binds", async () => {
    const first = parked();
    await first.asleep;
    const port = await freePort();
    await config({ watchPort: port });
    expect(await once()).toBe(LOCK_HELD_EXIT);
    expect(errs.at(-1)).toBe(
      `a watcher is already running on port ${watcherPort(root)} (pid ${process.pid}); stop it before changing watchPort`,
    );
    expect(await answers(port)).toBe(false); // the starter never bound it
    first.wake();
    expect(await first.result).toBe(PORT_CHANGED_EXIT);
    expect(errs.at(-1)).toBe(
      "the watch port changed in the configuration; restart the watcher",
    );
    expect(await answers(watcherPort(root))).toBe(false); // released
    // A new starter now holds the new port.
    const second = parked();
    await second.asleep;
    expect(await answers(port)).toBe(true);
    await config();
    second.wake();
    expect(await second.result).toBe(PORT_CHANGED_EXIT);
  });

  it("a watcher on a configured port: when the configuration returns to the default, a starter finds it through the status file", async () => {
    const port = await freePort();
    await config({ watchPort: port });
    const first = parked();
    await first.asleep;
    await config(); // back to the derived default
    expect(await once()).toBe(LOCK_HELD_EXIT);
    expect(errs.at(-1)).toContain(`on port ${port}`);
    expect(await answers(watcherPort(root))).toBe(false);
    first.wake();
    expect(await first.result).toBe(PORT_CHANGED_EXIT);
    expect(await once()).toBe(0);
  });

  it("a status file that names a port is only a place to look: a non-watcher there does not stop a starter", async () => {
    const sockets: net.Socket[] = [];
    const decoy = net.createServer((socket) => {
      // Silent, as a non-watcher is.
      sockets.push(socket);
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => decoy.listen(0, "127.0.0.1", resolve));
    const { port } = decoy.address() as net.AddressInfo;
    await writeFile(
      path.join(root, ".graph", "mission", "watch.lock"),
      JSON.stringify({ port }),
    );
    expect(await once()).toBe(0);
    expect(sockets.length).toBeGreaterThan(0); // the starter did look there
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => decoy.close(resolve));
  });
});

describe("a port that may not be bound", () => {
  it("exits 4 and says it is a permission problem, not that the port is busy", async () => {
    const denied: typeof endpoint = {
      probe: endpoint.probe,
      listen: async () => ({ held: false, reason: "denied", port: 80 }),
    };
    const code = await runWatch(
      { root, intervalSeconds: 60, once: true },
      deps({ endpoint: denied }),
    );
    expect(code).toBe(NO_PORT_EXIT);
    // Windows adds a hint about reserved port ranges after the same sentence.
    expect(errs).toHaveLength(1);
    expect(errs[0]).toMatch(
      /^could not bind port 80: permission denied; choose another watchPort(; Windows may reserve this port .*)?$/,
    );
    expect(errs[0]!.includes("Windows may reserve")).toBe(
      process.platform === "win32",
    );
  });
});
