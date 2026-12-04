import { createHmac, randomBytes } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  CANDIDATES,
  MAX_CONNECTIONS,
  PORT_MIN,
  candidatePorts,
  createEndpoint,
  type Listening,
  type WatcherStatus,
} from "../src/mission/endpoint.js";
import { HOOK_BLOCK, hookStop } from "../src/mission/hook.js";
import type { Collectors } from "../src/mission/types.js";

let dir: string;
let keyPath: string;
let root: string;
const status = (pid: number, patch: Partial<WatcherStatus> = {}) => ({
  root,
  pid,
  intervalSeconds: 60,
  lastPollAt: "2026-12-03T11:59:30.000Z",
  judgement: false,
  ...patch,
});
const open: Listening[] = [];
const servers: net.Server[] = [];
const sockets: net.Socket[] = [];
const endpoint = () => createEndpoint({ keyPath });
const listen = async (using = endpoint(), pid = 1) => {
  const result = await using.listen(root, () => status(pid));
  open.push(result);
  return result;
};
const held = (result: Listening) => {
  if (!result.held) throw new Error("expected to hold a port");
  return result.handle;
};
/** A server that is not a watcher, on a given port. */
const occupy = (
  port: number,
  behave: (socket: net.Socket) => void = (socket) => socket.destroy(),
) =>
  new Promise<net.Server>((resolve) => {
    const server = net.createServer(behave);
    servers.push(server);
    server.listen({ port, host: "127.0.0.1" }, () => resolve(server));
  });
/** Accepts and says nothing, but still notices the client leaving. */
const silent = (socket: net.Socket) => {
  socket.resume();
  socket.on("error", () => undefined);
};
const closeServer = (server: net.Server) =>
  new Promise((resolve) => server.close(resolve));
/** Send raw bytes and collect everything until the server closes. */
const converse = (port: number, ...writes: string[]) =>
  new Promise<{ data: string; closedAfterMs: number }>((resolve) => {
    const started = Date.now();
    let data = "";
    const socket = net.connect({ port, host: "127.0.0.1" }, () => {
      for (const piece of writes) socket.write(piece);
    });
    sockets.push(socket);
    socket.on("data", (chunk) => (data += chunk.toString()));
    socket.on("error", () => undefined);
    socket.on("close", () =>
      resolve({ data, closedAfterMs: Date.now() - started }),
    );
  });
const nonce = () => randomBytes(16).toString("hex");
const request = (extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ nonce: nonce(), root, ...extra })}\n`;
const mac = (key: Buffer, n: string, s: WatcherStatus) =>
  createHmac("sha256", key)
    .update(
      [n, s.root, s.pid, s.intervalSeconds, s.lastPollAt, s.judgement].join(
        "|",
      ),
    )
    .digest("hex");

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "agw-endpoint-"));
  keyPath = path.join(dir, "data", "mission-watch.key");
  root = path.join(dir, "project");
});
afterEach(async () => {
  for (const entry of open.splice(0))
    if (entry.held) await entry.handle.release();
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(servers.splice(0).map(closeServer));
  await rm(dir, { recursive: true, force: true });
});

describe("candidate ports", () => {
  it("are eight distinct ports in 49152..65535, the same every time, different per root", () => {
    const first = candidatePorts("/toy/project");
    expect(first).toHaveLength(CANDIDATES);
    expect(new Set(first).size).toBe(CANDIDATES);
    for (const port of first) {
      expect(Number.isInteger(port)).toBe(true);
      expect(port).toBeGreaterThanOrEqual(PORT_MIN);
      expect(port).toBeLessThanOrEqual(65535);
    }
    expect(candidatePorts("/toy/project")).toEqual(first);
    expect(candidatePorts("/toy/other")).not.toEqual(first);
    for (let index = 0; index < 500; index++) {
      const ports = candidatePorts(`/toy/p${index}`);
      expect(new Set(ports).size).toBe(CANDIDATES);
      expect(ports.every((port) => port >= PORT_MIN && port <= 65535)).toBe(
        true,
      );
    }
  });
});

describe("the key file", () => {
  it("is created 0600 on first use in a 0700 directory, once, and never by a probe", async () => {
    expect(await endpoint().probe(root)).toBeNull();
    await expect(lstat(keyPath)).rejects.toThrow();
    await listen();
    const entry = await lstat(keyPath);
    expect(entry.isFile()).toBe(true);
    expect(entry.mode & 0o777).toBe(0o600);
    expect(entry.size).toBe(32);
    expect((await lstat(path.dirname(keyPath))).mode & 0o777).toBe(0o700);
    const before = await readFile(keyPath);
    await listen(endpoint(), 2);
    expect(await readFile(keyPath)).toEqual(before);
  });
  it("is refused when it is a symlink, a directory, has group or other bits, or is the wrong size", async () => {
    await mkdir(path.dirname(keyPath), { recursive: true });
    const elsewhere = path.join(dir, "elsewhere");
    await writeFile(elsewhere, randomBytes(32), { mode: 0o600 });
    const cases: [string, () => Promise<void>, RegExp][] = [
      ["symlink", () => symlink(elsewhere, keyPath), /symbolic link/],
      ["directory", () => mkdir(keyPath), /regular file/],
      [
        "group-readable",
        async () => {
          await writeFile(keyPath, randomBytes(32));
          await chmod(keyPath, 0o640);
        },
        /group or others/,
      ],
      [
        "world-readable",
        async () => {
          await writeFile(keyPath, randomBytes(32));
          await chmod(keyPath, 0o604);
        },
        /group or others/,
      ],
      [
        "short",
        async () => {
          await writeFile(keyPath, randomBytes(16), { mode: 0o600 });
        },
        /32 bytes/,
      ],
    ];
    for (const [name, make, message] of cases) {
      await rm(keyPath, { recursive: true, force: true });
      await make();
      await expect(
        endpoint().listen(root, () => status(1)),
        name,
      ).rejects.toThrow(message);
      await expect(endpoint().probe(root), name).rejects.toThrow(message);
    }
  });
});

describe("the watcher port", () => {
  it("answers one keyed handshake on a candidate port, bound to loopback only", async () => {
    const result = await listen(endpoint(), 4242);
    const handle = held(result);
    expect(candidatePorts(root)[0]).toBe(handle.port);
    const key = await readFile(keyPath);
    const n = nonce();
    const { data } = await converse(
      handle.port,
      `${JSON.stringify({ nonce: n, root })}\n`,
    );
    const wire = JSON.parse(data) as Record<string, unknown>;
    expect(Object.keys(wire).sort()).toEqual(
      [
        "intervalSeconds",
        "judgement",
        "lastPollAt",
        "mac",
        "pid",
        "root",
      ].sort(),
    );
    expect(wire).toMatchObject(status(4242));
    expect(wire.mac).toBe(mac(key, n, status(4242)));
    expect(await endpoint().probe(root)).toEqual(status(4242));
    // Loopback only: neither IPv6 loopback nor a LAN address connects.
    const hosts = ["::1"];
    for (const list of Object.values(os.networkInterfaces()))
      for (const info of list ?? [])
        if (!info.internal && info.family === "IPv4") hosts.push(info.address);
    for (const host of hosts)
      await expect(
        new Promise((resolve, reject) => {
          const socket = net.connect({ port: handle.port, host }, () => {
            socket.destroy();
            resolve("connected");
          });
          socket.on("error", reject);
        }),
        host,
      ).rejects.toBeDefined();
  });
  it("refuses a second watcher for the same root and names the first", async () => {
    held(await listen(endpoint(), 1));
    expect(await listen(endpoint(), 2)).toEqual({
      held: false,
      reason: "running",
      pid: 1,
    });
    expect((await endpoint().probe(root))?.pid).toBe(1);
  });
  it("frees the port on release, so nothing is left to take over", async () => {
    const first = await listen();
    const { port } = held(first);
    await held(first).release();
    expect(await endpoint().probe(root)).toBeNull();
    const again = await occupy(port);
    expect(again.listening).toBe(true);
    await closeServer(again);
  });
  it("uses the next candidate when a non-watcher holds the first, and the probe still finds it", async () => {
    const [first, second] = candidatePorts(root);
    await occupy(first!);
    const handle = held(await listen(endpoint(), 7));
    expect(handle.port).toBe(second);
    expect((await endpoint().probe(root))?.pid).toBe(7);
  });
  it("finds a watcher that sits on a later candidate even when an earlier one has become free", async () => {
    const [first] = candidatePorts(root);
    const squatter = await occupy(first!);
    held(await listen(endpoint(), 7));
    expect(open.length).toBe(1);
    await closeServer(squatter);
    expect(await listen(endpoint(), 8)).toEqual({
      held: false,
      reason: "running",
      pid: 7,
    });
  });
  it("says there is no free port when all eight candidates are held by others", async () => {
    for (const port of candidatePorts(root)) await occupy(port);
    expect(await listen()).toEqual({ held: false, reason: "no-port" });
  });
  it("probes eight silent candidates in at most 2.5 seconds", async () => {
    await listen();
    // A key exists now; the real watcher is released and eight silent
    // servers hold every candidate.
    const handle = open.pop();
    if (handle?.held) await handle.handle.release();
    for (const port of candidatePorts(root)) await occupy(port, silent);
    const started = Date.now();
    expect(await endpoint().probe(root)).toBeNull();
    expect(Date.now() - started).toBeLessThan(2500);
  });
  it("two simultaneous starters leave exactly one watcher", async () => {
    for (let round = 0; round < 3; round++) {
      root = path.join(dir, `race-${round}`);
      const results = await Promise.all(
        [11, 12, 13, 14].map((pid) => listen(endpoint(), pid)),
      );
      const winners = results.filter((result) => result.held);
      expect(winners, `round ${round}`).toHaveLength(1);
      for (const entry of open.splice(0))
        if (entry.held) await entry.handle.release();
    }
  });
});

describe("a reply that is not a watcher for this root", () => {
  /** A fake server on the first candidate that signs with `signKey`. */
  const fake = async (
    signKey: Buffer,
    shape: (s: WatcherStatus, m: string) => Record<string, unknown> = (
      s,
      m,
    ) => ({ ...s, mac: m }),
    reportedRoot = root,
  ) => {
    await occupy(candidatePorts(root)[0]!, (socket) => {
      socket.on("data", (chunk) => {
        const asked = JSON.parse(chunk.toString()) as { nonce: string };
        const reply = status(99, { root: reportedRoot });
        socket.end(
          `${JSON.stringify(shape(reply, mac(signKey, asked.nonce, reply)))}\n`,
        );
      });
      socket.on("error", () => undefined);
    });
  };
  beforeEach(async () => {
    // A real key exists, as it would on a machine that ran a watcher.
    const mine = endpoint();
    const started = await mine.listen(root, () => status(1));
    if (started.held) await started.handle.release();
  });
  it("is live with the right key", async () => {
    await fake(await readFile(keyPath));
    expect((await endpoint().probe(root))?.pid).toBe(99);
  });
  it("is not live from a server that does not have the key", async () => {
    await fake(randomBytes(32));
    expect(await endpoint().probe(root)).toBeNull();
  });
  it("is not live with a wrong MAC", async () => {
    await fake(await readFile(keyPath), (s) => ({ ...s, mac: "0".repeat(64) }));
    expect(await endpoint().probe(root)).toBeNull();
  });
  it("is not live when a field was changed after signing", async () => {
    await fake(await readFile(keyPath), (s, m) => ({
      ...s,
      lastPollAt: "2026-12-03T12:00:00.000Z",
      mac: m,
    }));
    expect(await endpoint().probe(root)).toBeNull();
  });
  it("is not live for another root, even correctly signed", async () => {
    await fake(await readFile(keyPath), undefined, "/elsewhere");
    expect(await endpoint().probe(root)).toBeNull();
  });
  it("is not live with a malformed or incomplete reply", async () => {
    await fake(await readFile(keyPath), (s, m) => ({
      ...s,
      judgement: "no",
      mac: m,
    }));
    expect(await endpoint().probe(root)).toBeNull();
  });
});

describe("the server's hardening", () => {
  it("closes malformed, oversized and mismatched requests and keeps serving", async () => {
    const { port } = held(await listen(endpoint(), 5));
    const long = `${JSON.stringify({ nonce: nonce(), root, pad: "x".repeat(600) })}\n`;
    const cases: [string, string[]][] = [
      ["not json", ["hello\n"]],
      ["bad nonce", [request({ nonce: "short" })]],
      ["other root", [request({ root: "/elsewhere" })]],
      ["oversized with newline", [long]],
      ["oversized without newline", ["x".repeat(600)]],
      ["array", ["[]\n"]],
    ];
    for (const [name, writes] of cases) {
      const { data } = await converse(port, ...writes);
      expect(data, name).toBe("");
    }
    // One request per connection: a second line gets no second reply.
    const twice = await converse(port, request() + request());
    expect(twice.data.split("\n").filter(Boolean)).toHaveLength(1);
    expect((await endpoint().probe(root))?.pid).toBe(5);
  });
  it("cuts a connection one second after accept even when bytes keep trickling in", async () => {
    const { port } = held(await listen(endpoint(), 5));
    const trickle = new Promise<number>((resolve) => {
      const started = Date.now();
      const socket = net.connect({ port, host: "127.0.0.1" });
      sockets.push(socket);
      const timer = setInterval(() => socket.write("x"), 200);
      socket.on("error", () => undefined);
      socket.on("close", () => {
        clearInterval(timer);
        resolve(Date.now() - started);
      });
    });
    const closedAfter = await trickle;
    expect(closedAfter).toBeGreaterThanOrEqual(900);
    expect(closedAfter).toBeLessThan(1900);
  });
  it("survives holding all 16 connection slots, and answers again after the deadlines", async () => {
    const { port } = held(await listen(endpoint(), 5));
    const closed: Promise<void>[] = [];
    for (let index = 0; index < MAX_CONNECTIONS; index++) {
      const socket = net.connect({ port, host: "127.0.0.1" });
      sockets.push(socket);
      socket.on("error", () => undefined);
      closed.push(
        new Promise((resolve) => socket.on("close", () => resolve())),
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    // Saturated: a probe is turned away, but the watcher is not harmed.
    expect(await endpoint().probe(root)).toBeNull();
    await Promise.all(closed);
    expect((await endpoint().probe(root))?.pid).toBe(5);
  });
});

describe("hook-stop through the probe", () => {
  const collectorsFor = (using: ReturnType<typeof endpoint>) =>
    ({
      now: () => new Date("2026-12-03T12:00:00.000Z"),
      probeWatcher: (watched: string) => using.probe(watched),
    }) as Collectors;
  let project: string;
  beforeEach(async () => {
    project = await realpath(
      await mkdtemp(path.join(os.tmpdir(), "agw-project-")),
    );
    await mkdir(path.join(project, ".graph", "mission"), { recursive: true });
    root = project;
  });
  afterEach(() => rm(project, { recursive: true, force: true }));
  it("is silent for a live watcher and blocks without one", async () => {
    const using = endpoint();
    expect(await hookStop(project, collectorsFor(using))).toBe(HOOK_BLOCK);
    const handle = held(await listen(using, 3));
    expect(await hookStop(project, collectorsFor(using))).toBeNull();
    await handle.release();
    expect(await hookStop(project, collectorsFor(using))).toBe(HOOK_BLOCK);
  });
  it("is not fooled by a watch.lock naming a real, unrelated process", async () => {
    await writeFile(
      path.join(project, ".graph", "mission", "watch.lock"),
      JSON.stringify({
        ...status(process.pid),
        root: project,
        port: candidatePorts(project)[0],
        lastPollAt: "2026-12-03T12:00:00.000Z",
      }),
    );
    expect(await hookStop(project, collectorsFor(endpoint()))).toBe(HOOK_BLOCK);
  });
});
