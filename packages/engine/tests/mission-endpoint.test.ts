import { spawn } from "node:child_process";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createEndpoint,
  endpointName,
  type Listening,
} from "../src/mission/endpoint.js";
import { HOOK_BLOCK, hookStop } from "../src/mission/hook.js";
import type { Collectors, WatcherReply } from "../src/mission/types.js";

// A short directory: a Unix socket path is limited to about 100 characters.
let dir: string;
const root = "/toy/project";
const status = (pid: number): WatcherReply => ({
  pid,
  startedAt: "2026-12-03T11:00:00.000Z",
  root,
  intervalSeconds: 60,
  lastPollAt: "2026-12-03T11:59:30.000Z",
});
const socketPath = () => path.join(dir, `${endpointName(root)}.sock`);
const open: Listening[] = [];
const listen = async (
  endpoint: ReturnType<typeof createEndpoint>,
  pid: number,
) => {
  const result = await endpoint.listen(root, () => status(pid));
  open.push(result);
  return result;
};

beforeEach(async () => {
  dir = await mkdtemp("/tmp/agw-");
});
afterEach(async () => {
  for (const entry of open.splice(0))
    if (entry.held) await entry.handle.release();
  await rm(dir, { recursive: true, force: true });
});

/** A real process that binds the socket and is killed without cleaning up. */
async function leaveStaleSocket(file: string): Promise<void> {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `require("net").createServer().listen(process.argv[1],()=>console.log("up"))`,
      file,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  await new Promise<void>((resolve) =>
    child.stdout.once("data", () => resolve()),
  );
  const gone = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await gone;
}

describe("the watcher endpoint", () => {
  it("answers a handshake with the nonce, the root and the poll state", async () => {
    const endpoint = createEndpoint({ dir });
    expect((await listen(endpoint, 4242)).held).toBe(true);
    expect(await endpoint.probe(root)).toEqual(status(4242));
    // The wire format: a nonce line in, one JSON line out echoing it.
    const line = await new Promise<string>((resolve) => {
      const socket = net.connect(socketPath(), () =>
        socket.write("abcdefgh12345678\n"),
      );
      socket.once("data", (chunk) => {
        socket.destroy();
        resolve(chunk.toString());
      });
    });
    expect(JSON.parse(line)).toMatchObject({
      ...status(4242),
      nonce: "abcdefgh12345678",
    });
  });
  it("names the socket by the first 24 hex digits of the root's hash, mode 0600", async () => {
    const endpoint = createEndpoint({ dir });
    await listen(endpoint, 1);
    expect(endpointName(root)).toMatch(/^agile-graph-watch-[0-9a-f]{24}$/);
    expect(endpointName(root)).not.toBe(endpointName("/other"));
    const entry = await lstat(socketPath());
    expect(entry.isSocket()).toBe(true);
    expect(entry.mode & 0o777).toBe(0o600);
    expect(createEndpoint({ platform: "win32" })).toBeDefined();
  });
  it("refuses a second watcher for the same root and names the first", async () => {
    const endpoint = createEndpoint({ dir });
    expect((await listen(endpoint, 1)).held).toBe(true);
    expect(await listen(endpoint, 2)).toEqual({ held: false, pid: 1 });
    expect((await endpoint.probe(root))?.pid).toBe(1);
  });
  it("removes the endpoint on release and then reports no watcher", async () => {
    const endpoint = createEndpoint({ dir });
    const first = await listen(endpoint, 1);
    if (first.held) await first.handle.release();
    expect(await readdir(dir)).toEqual([]);
    expect(await endpoint.probe(root)).toBeNull();
  });
  it("counts a watcher as gone when nothing valid answers", async () => {
    const endpoint = createEndpoint({ dir });
    expect(await endpoint.probe(root)).toBeNull();
    for (const behave of [
      (socket: net.Socket) => {
        socket.resume();
        socket.end("not json\n");
      },
      (socket: net.Socket) =>
        socket.on("data", (chunk) =>
          socket.end(
            `${JSON.stringify({ ...status(1), nonce: `${chunk.toString().trim()}x` })}\n`,
          ),
        ),
      (socket: net.Socket) => {
        socket.resume();
      },
    ]) {
      const server = net.createServer(behave).listen(socketPath());
      await new Promise((resolve) => server.once("listening", resolve));
      expect(await endpoint.probe(root)).toBeNull();
      await new Promise((resolve) => server.close(resolve));
    }
    await writeFile(socketPath(), "plain file");
    expect(await endpoint.probe(root)).toBeNull();
  });
  it("proves its own identity: a reply from another server is not this process", async () => {
    const endpoint = createEndpoint({ dir });
    const mine = await listen(endpoint, 1);
    expect(mine.held && (await mine.handle.verify())).toBe(true);
    // Another server takes the path over; its reply is valid but not ours.
    await rm(socketPath());
    const other = createEndpoint({ dir });
    const theirs = await listen(other, 2);
    expect(theirs.held).toBe(true);
    expect(mine.held && (await mine.handle.verify())).toBe(false);
    expect(theirs.held && (await theirs.handle.verify())).toBe(true);
    // Releasing the displaced watcher leaves the other's endpoint alone.
    if (mine.held) await mine.handle.release();
    expect((await other.probe(root))?.pid).toBe(2);
    expect((await lstat(socketPath())).isSocket()).toBe(true);
  });
  it("replaces a stale socket left by a killed process", async () => {
    await leaveStaleSocket(socketPath());
    expect((await lstat(socketPath())).isSocket()).toBe(true);
    const endpoint = createEndpoint({ dir });
    expect(await endpoint.probe(root)).toBeNull();
    const taken = await listen(endpoint, 7);
    expect(taken.held).toBe(true);
    expect((await endpoint.probe(root))?.pid).toBe(7);
    // The takeover mutex is gone.
    expect(await readdir(dir)).toEqual([`${endpointName(root)}.sock`]);
  });
  it("lets exactly one of several starters racing over a stale socket go live", async () => {
    for (let round = 0; round < 4; round++) {
      await leaveStaleSocket(socketPath());
      const starters = [11, 12, 13, 14].map((pid) => ({
        pid,
        endpoint: createEndpoint({ dir }),
      }));
      const results = await Promise.all(
        starters.map(({ pid, endpoint }) => listen(endpoint, pid)),
      );
      const winners = results.flatMap((result, index) =>
        result.held ? [starters[index]!.pid] : [],
      );
      expect(winners, `round ${round}`).toHaveLength(1);
      expect((await createEndpoint({ dir }).probe(root))?.pid).toBe(winners[0]);
      for (const [index, result] of results.entries())
        if (!result.held) expect(result.pid).toBe(winners[0]);
        else expect(await result.handle.verify(), String(index)).toBe(true);
      for (const entry of open.splice(0))
        if (entry.held) await entry.handle.release();
      expect(await readdir(dir)).toEqual([]);
    }
  });
  it("refuses to replace a path that is not a socket", async () => {
    await writeFile(socketPath(), "not a socket");
    await expect(
      createEndpoint({ dir }).listen(root, () => status(1)),
    ).rejects.toThrow(/not a socket/);
  });
  it("uses a private subdirectory when the temporary directory is world-writable", async () => {
    await chmod(dir, 0o777);
    const endpoint = createEndpoint({ dir });
    expect((await listen(endpoint, 3)).held).toBe(true);
    expect((await endpoint.probe(root))?.pid).toBe(3);
    const [sub] = await readdir(dir);
    expect(sub).toMatch(/^agile-graph-/);
    expect((await lstat(path.join(dir, sub!))).mode & 0o077).toBe(0);
  });
  it("refuses a private subdirectory that is a symlink", async () => {
    await chmod(dir, 0o777);
    const elsewhere = await mkdtemp("/tmp/agw-");
    try {
      await symlink(
        elsewhere,
        path.join(dir, `agile-graph-${process.getuid!()}`),
      );
      await expect(
        createEndpoint({ dir }).listen(root, () => status(1)),
      ).rejects.toThrow(/not private/);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  });
  it("is not fooled by a watch.lock naming a real, unrelated process", async () => {
    const project = await mkdtemp("/tmp/agw-");
    const child = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], {
      stdio: "ignore",
    });
    try {
      await mkdir(path.join(project, ".graph", "mission"), { recursive: true });
      await writeFile(
        path.join(project, ".graph", "mission", "watch.lock"),
        JSON.stringify({
          ...status(child.pid!),
          root: project,
          heartbeatAt: new Date().toISOString(),
          lastPollAt: new Date().toISOString(),
        }),
      );
      const endpoint = createEndpoint({ dir });
      const collectors = {
        now: () => new Date(),
        probeWatcher: (watched: string) => endpoint.probe(watched),
      } as Collectors;
      expect(await hookStop(project, collectors)).toBe(HOOK_BLOCK);
    } finally {
      child.kill("SIGKILL");
      await rm(project, { recursive: true, force: true });
    }
  });
});
