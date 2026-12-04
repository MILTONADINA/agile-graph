import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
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
  MAX_CONNECTIONS,
  MAX_REQUEST_BYTES,
  PORT_COUNT,
  PORT_MIN,
  createEndpoint,
  projectDigest,
  watcherPort,
  type Listening,
  type WatcherStatus,
} from "../src/mission/endpoint.js";
import { HOOK_BLOCK, hookStop } from "../src/mission/hook.js";
import { hasPosixPermissions } from "../src/mission/platform.js";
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
  `${JSON.stringify({ nonce: nonce(), project: projectDigest(root), ...extra })}\n`;
const mac = (key: Buffer, n: string, s: WatcherStatus, forRoot = s.root) =>
  createHmac("sha256", key)
    .update(
      JSON.stringify([
        n,
        projectDigest(forRoot),
        s.pid,
        s.intervalSeconds,
        s.lastPollAt,
        s.judgement,
      ]),
    )
    .digest("hex");
/** Whether a port can be bound here; Windows reserves parts of 49152-65535. */
const bindable = (port: number) =>
  new Promise<boolean>((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen({ port, host: "127.0.0.1" }, () =>
      probe.close(() => resolve(true)),
    );
  });
/** A project root whose derived port this machine lets us bind. */
const rootWithBindablePort = async (parent: string) => {
  for (let i = 0; i < 200; i++) {
    const candidate = path.join(parent, i === 0 ? "project" : `project-${i}`);
    if (await bindable(watcherPort(candidate))) return candidate;
  }
  throw new Error("no derived port can be bound on this machine");
};
// File modes, owners and FIFOs belong to POSIX; the Windows branches are
// covered with an injected platform in mission-platform.test.ts.
const posix = hasPosixPermissions();
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "agw-endpoint-"));
  keyPath = path.join(dir, "data", "mission-watch.key");
  root = await rootWithBindablePort(dir);
});
afterEach(async () => {
  for (const entry of open.splice(0))
    if (entry.held) await entry.handle.release();
  for (const socket of sockets.splice(0)) socket.destroy();
  await Promise.all(servers.splice(0).map(closeServer));
  await rm(dir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
});

describe("the project's port", () => {
  it("is 49152 plus the first four digest bytes modulo 16384, the same every time, different per root", () => {
    for (const toy of ["/toy/project", "/toy/other", "/", "/a|b"]) {
      const digest = createHash("sha256").update(toy).digest();
      const port = watcherPort(toy);
      expect(port).toBe(PORT_MIN + (digest.readUInt32BE(0) % PORT_COUNT));
      expect(port).toBeGreaterThanOrEqual(49152);
      expect(port).toBeLessThanOrEqual(65535);
      expect(watcherPort(toy)).toBe(port);
    }
    expect(watcherPort("/toy/project")).not.toBe(watcherPort("/toy/other"));
  });
  it("is the configured watchPort when there is one", () => {
    expect(watcherPort("/toy/project", 5000)).toBe(5000);
  });
});

describe("the key file", () => {
  it("is created 0600 on first use in a 0700 directory, once, and never by a probe", async () => {
    expect(await endpoint().probe(root)).toBeNull();
    await expect(lstat(keyPath)).rejects.toThrow();
    await listen();
    const entry = await lstat(keyPath);
    expect(entry.isFile()).toBe(true);
    expect(entry.size).toBe(32);
    if (posix) {
      expect(entry.mode & 0o777).toBe(0o600);
      expect((await lstat(path.dirname(keyPath))).mode & 0o777).toBe(0o700);
    }
    const before = await readFile(keyPath);
    await listen(endpoint(), 2);
    expect(await readFile(keyPath)).toEqual(before);
  });
  // Symlinks need a privilege on Windows and chmod does nothing there.
  it.skipIf(!posix)(
    "is refused when it is a symlink, a directory, has group or other bits, or is the wrong size",
    async () => {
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
    },
  );
});

describe("the key's directory", () => {
  // chmod has no effect on Windows; the platform branch is tested with an injected platform.
  it.skipIf(!posix)(
    "is refused when group or others can write to it, naming the directory and the fix",
    async () => {
      await mkdir(path.dirname(keyPath), { recursive: true });
      await chmod(path.dirname(keyPath), 0o770);
      const message = new RegExp(
        `${path.dirname(keyPath).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*chmod go-w`,
      );
      await expect(endpoint().probe(root)).rejects.toThrow(message);
      await expect(endpoint().listen(root, () => status(1))).rejects.toThrow(
        message,
      );
      await chmod(path.dirname(keyPath), 0o702);
      await expect(endpoint().probe(root)).rejects.toThrow(/chmod go-w/);
      await expect(lstat(keyPath)).rejects.toThrow();
    },
  );
  // Creating a symlink needs a privilege on Windows.
  it.skipIf(!posix)(
    "is refused when it is a symbolic link, even to a private directory",
    async () => {
      const real = path.join(dir, "real");
      await mkdir(real, { mode: 0o700 });
      await symlink(real, path.dirname(keyPath));
      await expect(endpoint().probe(root)).rejects.toThrow(/symbolic link/);
      await expect(endpoint().listen(root, () => status(1))).rejects.toThrow(
        /symbolic link/,
      );
    },
  );
  it.skipIf(!posix)(
    "is checked again on every read: a directory made unsafe after the key exists is refused",
    async () => {
      held(await listen(endpoint(), 1));
      await chmod(path.dirname(keyPath), 0o770);
      await expect(endpoint().probe(root)).rejects.toThrow(/chmod go-w/);
    },
  );
});

describe("a key path that is not a regular file", () => {
  // mkfifo does not exist on Windows.
  it.skipIf(!posix)(
    "is refused at once for a FIFO, before any open can wait",
    async () => {
      await mkdir(path.dirname(keyPath), { recursive: true, mode: 0o700 });
      execFileSync("mkfifo", [keyPath]);
      const started = Date.now();
      await expect(endpoint().probe(root)).rejects.toThrow(/regular file/);
      await expect(endpoint().listen(root, () => status(1))).rejects.toThrow(
        /regular file/,
      );
      expect(Date.now() - started).toBeLessThan(1000);
    },
  );
});

describe("the watcher port", () => {
  it("answers one keyed handshake on a candidate port, bound to loopback only", async () => {
    const result = await listen(endpoint(), 4242);
    const handle = held(result);
    expect(watcherPort(root)).toBe(handle.port);
    const key = await readFile(keyPath);
    const n = nonce();
    const { data } = await converse(
      handle.port,
      `${JSON.stringify({ nonce: n, project: projectDigest(root) })}\n`,
    );
    const reply = JSON.parse(data) as Record<string, unknown>;
    expect(Object.keys(reply).sort()).toEqual(
      ["intervalSeconds", "judgement", "lastPollAt", "mac", "pid"].sort(),
    );
    expect(reply.mac).toBe(mac(key, n, status(4242)));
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
      port: watcherPort(root),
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
  it("never moves to another port: a non-watcher on the port means in-use, not a second watcher", async () => {
    const port = watcherPort(root);
    await occupy(port);
    expect(await listen(endpoint(), 7)).toEqual({
      held: false,
      reason: "in-use",
      port,
    });
    expect(await endpoint().probe(root)).toBeNull();
  });
  it("uses the configured watchPort for listening and probing", async () => {
    const free = await occupy(0);
    const port = (free.address() as net.AddressInfo).port;
    await closeServer(free);
    const handle = held(await endpoint().listen(root, () => status(7), port));
    open.push({ held: true, handle });
    expect(handle.port).toBe(port);
    expect((await endpoint().probe(root, port))?.pid).toBe(7);
    expect(await endpoint().probe(root)).toBeNull();
  });
  it("with every connection slot of the watcher held, a second starter exits as running or in-use and never runs", async () => {
    const { port } = held(await listen(endpoint(), 5));
    for (let index = 0; index < MAX_CONNECTIONS; index++) {
      const socket = net.connect({ port, host: "127.0.0.1" });
      sockets.push(socket);
      socket.on("error", () => undefined);
    }
    await new Promise((resolve) => setTimeout(resolve, 150));
    const second = await endpoint().listen(root, () => status(6));
    if (second.held) open.push(second);
    expect(second.held).toBe(false);
    expect(second).toMatchObject({
      reason: expect.stringMatching(/^(running|in-use)$/),
    });
    // The first watcher still holds the one port.
    expect(open[0]!.held).toBe(true);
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
  /** A fake server on the project's port that signs with `signKey`. */
  const fake = async (
    signKey: Buffer,
    shape: (
      s: Omit<WatcherStatus, "root">,
      m: string,
    ) => Record<string, unknown> = (s, m) => ({ ...s, mac: m }),
    signedRoot = root,
  ) => {
    await occupy(watcherPort(root), (socket) => {
      socket.on("data", (chunk) => {
        const asked = JSON.parse(chunk.toString()) as { nonce: string };
        const reply = status(99);
        const { root: _root, ...rest } = reply;
        socket.end(
          `${JSON.stringify(shape(rest, mac(signKey, asked.nonce, reply, signedRoot)))}\n`,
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
    const long = `${JSON.stringify({ nonce: nonce(), project: projectDigest(root), pad: "x".repeat(600) })}\n`;
    const cases: [string, string[]][] = [
      ["not json", ["hello\n"]],
      ["bad nonce", [request({ nonce: "short" })]],
      ["other root", [request({ project: projectDigest("/elsewhere") })]],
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
  it("answers a probe while idle connections hold every slot, and closes the oldest", async () => {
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
    // Saturated by connections that send nothing: a probe still gets through.
    expect((await endpoint().probe(root))?.pid).toBe(5);
    await Promise.all(closed);
    expect((await endpoint().probe(root))?.pid).toBe(5);
  });
  it("answers probes while idle connections that reopen as they close hold every slot", async () => {
    const { port } = held(await listen(endpoint(), 5));
    let holding = true;
    const hold = () => {
      if (!holding) return;
      const socket = net.connect({ port, host: "127.0.0.1" });
      sockets.push(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => setImmediate(hold));
    };
    for (let index = 0; index < MAX_CONNECTIONS * 4; index++) hold();
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      for (let attempt = 0; attempt < 3; attempt++)
        expect((await endpoint().probe(root))?.pid).toBe(5);
    } finally {
      holding = false;
    }
  });
});

describe("the wire protocol", () => {
  const roots: [string, string][] = [
    ["a 3,000 character root", `/${"d".repeat(2999)}`],
    ["a root containing the old separator", "/toy/a|b|c|4242|x"],
    ["a root with quotes and newlines", '/toy/"q"\n/\u2603'],
  ];
  for (const [name, odd] of roots)
    it(`handshakes for ${name}, and the request stays under the bound`, async () => {
      root = odd;
      const { port } = held(await listen(endpoint(), 8));
      expect(Buffer.byteLength(request())).toBeLessThan(MAX_REQUEST_BYTES);
      expect(await endpoint().probe(root)).toEqual(status(8));
      expect(port).toBe(watcherPort(root));
    });
  it("does not let a root that differs only across a separator share a MAC", () => {
    const key = randomBytes(32);
    const n = nonce();
    expect(mac(key, n, status(1), "/a|b")).not.toBe(
      mac(key, n, status(1), "/a"),
    );
    expect(mac(key, n, status(1, { lastPollAt: "x|1" }))).not.toBe(
      mac(key, n, status(1, { lastPollAt: "x" })),
    );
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
  // mkfifo does not exist on Windows.
  it.skipIf(!posix)(
    "blocks within its budget when the key path is a FIFO",
    async () => {
      await mkdir(path.dirname(keyPath), { recursive: true, mode: 0o700 });
      execFileSync("mkfifo", [keyPath]);
      const started = Date.now();
      const line = await hookStop(project, collectorsFor(endpoint()));
      expect(Date.now() - started).toBeLessThan(2000);
      expect(JSON.parse(line!)).toMatchObject({ decision: "block" });
      expect(line).toContain("the watcher key could not be read");
    },
  );
  it("is not fooled by a watch.lock naming a real, unrelated process", async () => {
    await writeFile(
      path.join(project, ".graph", "mission", "watch.lock"),
      JSON.stringify({
        ...status(process.pid),
        root: project,
        port: watcherPort(project),
        lastPollAt: "2026-12-03T12:00:00.000Z",
      }),
    );
    expect(await hookStop(project, collectorsFor(endpoint()))).toBe(HOOK_BLOCK);
  });
});
