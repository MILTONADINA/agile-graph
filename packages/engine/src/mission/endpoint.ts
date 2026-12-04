import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import { constants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { z } from "zod";
import { engineDataRoot } from "../project.js";
import type { WatcherReply } from "./types.js";

/**
 * The watcher's identity is a loopback TCP port it holds for as long as it
 * runs. The kernel releases the port when the process dies, so no artifact
 * outlives a watcher and nothing has to be taken over. Whether the process
 * behind a port is a watcher for this project is proved by a keyed handshake
 * (an HMAC under a key only this user can read), never by a file or a path.
 *
 * Limit (the threat model's boundary): a process of the same user can read
 * the key and so can pose as a watcher. A firewall is irrelevant: the port is
 * bound on 127.0.0.1 only.
 */
export const PORT_MIN = 49152;
export const PORT_COUNT = 16384;
export const CANDIDATES = 8;
export const KEY_FILE = "mission-watch.key";
const KEY_BYTES = 32;
/** Each candidate gets this long to connect and answer; eight take at most 2.4 s. */
export const PROBE_CONNECT_MS = 300;
/** A connection to the watcher lives at most this long, from accept to reply. */
export const SERVER_DEADLINE_MS = 1000;
export const MAX_CONNECTIONS = 16;
export const MAX_REQUEST_BYTES = 512;
const MAX_REPLY_BYTES = 2048;
const HOST = "127.0.0.1";

/** What the watcher reports; the wire reply adds the MAC. */
export interface WatcherStatus {
  root: string;
  pid: number;
  intervalSeconds: number;
  lastPollAt: string;
  judgement: boolean;
}

export interface EndpointHandle {
  /** The port this watcher holds. */
  readonly port: number;
  /** Close the port and every open connection. */
  release(): Promise<void>;
}
export type Listening =
  | { held: true; handle: EndpointHandle }
  | { held: false; reason: "running"; pid: number }
  | { held: false; reason: "no-port" };
export interface WatcherEndpoint {
  /** Start listening for this project, or say why not. */
  listen(root: string, status: () => WatcherStatus): Promise<Listening>;
  /** Handshake with the first candidate port that is a watcher for this root. */
  probe(root: string): Promise<WatcherReply | null>;
}

/**
 * Eight distinct ports in 49152..65535, in a fixed order derived from
 * sha256(root): 16-bit words of sha256(root NUL counter), duplicates skipped.
 */
export function candidatePorts(root: string): number[] {
  const ports: number[] = [];
  for (let counter = 0; ports.length < CANDIDATES; counter++) {
    const digest = createHash("sha256").update(`${root}\0${counter}`).digest();
    for (
      let at = 0;
      at + 1 < digest.length && ports.length < CANDIDATES;
      at += 2
    ) {
      const port = PORT_MIN + (digest.readUInt16BE(at) % PORT_COUNT);
      if (!ports.includes(port)) ports.push(port);
    }
  }
  return ports;
}

/** The default key location: the engine's per-user data directory. */
export const defaultKeyPath = (): string =>
  path.join(engineDataRoot(), KEY_FILE);

const isWindows = (platform: NodeJS.Platform) => platform === "win32";

/** Refuse a key file that is not a private regular file of this user. */
function checkKey(
  info: { isFile(): boolean; uid: number; mode: number; size: number },
  platform: NodeJS.Platform,
): void {
  if (!info.isFile()) throw new Error("The watcher key is not a regular file");
  if (!isWindows(platform)) {
    const uid = process.getuid?.();
    if (uid !== undefined && info.uid !== uid)
      throw new Error("The watcher key is not owned by this user");
    if ((info.mode & 0o077) !== 0)
      throw new Error("The watcher key is readable by group or others");
  }
  if (info.size !== KEY_BYTES)
    throw new Error("The watcher key is not 32 bytes");
}

async function readKey(
  file: string,
  platform: NodeJS.Platform,
): Promise<Buffer | null> {
  let handle: FileHandle | undefined;
  try {
    const entry = await lstat(file);
    if (entry.isSymbolicLink())
      throw new Error("The watcher key is a symbolic link");
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    checkKey(await handle.stat(), platform);
    const key = Buffer.alloc(KEY_BYTES);
    const { bytesRead } = await handle.read(key, 0, KEY_BYTES, 0);
    if (bytesRead !== KEY_BYTES)
      throw new Error("The watcher key is not 32 bytes");
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    if ((error as NodeJS.ErrnoException).code === "ELOOP")
      throw new Error("The watcher key is a symbolic link", { cause: error });
    throw error;
  } finally {
    await handle?.close();
  }
}

/**
 * The key, created on first use when `create` is set: written to a private
 * temporary file (O_EXCL, mode 0600) and linked into place, so a reader never
 * sees a partial key and two creators agree on one.
 */
async function loadKey(
  file: string,
  create: boolean,
  platform: NodeJS.Platform,
): Promise<Buffer | null> {
  const existing = await readKey(file, platform);
  if (existing || !create) return existing;
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const handle = await open(
    temporary,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(randomBytes(KEY_BYTES));
  } finally {
    await handle.close();
  }
  try {
    await link(temporary, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  const made = await readKey(file, platform);
  if (!made) throw new Error("The watcher key could not be created");
  return made;
}

const hex = (bytes: number) => new RegExp(`^[0-9a-f]{${bytes * 2}}$`);
const NONCE = hex(16);
const MAC = hex(32);

const requestSchema = z.object({
  nonce: z.string().regex(NONCE),
  root: z.string().min(1).max(4096),
});
const replySchema = z.object({
  root: z.string().min(1).max(4096),
  pid: z.number().int().positive(),
  intervalSeconds: z.number().finite(),
  lastPollAt: z.string().min(1).max(100),
  judgement: z.boolean(),
  mac: z.string().regex(MAC),
});

/** `nonce|root|pid|intervalSeconds|lastPollAt|judgement`, MAC'd under the key. */
const macOf = (key: Buffer, nonce: string, status: WatcherStatus): string =>
  createHmac("sha256", key)
    .update(
      [
        nonce,
        status.root,
        status.pid,
        status.intervalSeconds,
        status.lastPollAt,
        status.judgement,
      ].join("|"),
    )
    .digest("hex");

const sameMac = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** One handshake on one port, with an absolute deadline; null for anything but a valid reply. */
function handshake(
  port: number,
  root: string,
  key: Buffer,
  timeoutMs: number,
): Promise<WatcherReply | null> {
  return new Promise((resolve) => {
    const nonce = randomBytes(16).toString("hex");
    let done = false;
    let buffer = "";
    const socket = net.connect({ port, host: HOST });
    const finish = (value: WatcherReply | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    socket.on("error", () => finish(null));
    socket.on("close", () => finish(null));
    socket.on("connect", () =>
      socket.write(`${JSON.stringify({ nonce, root })}\n`),
    );
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > MAX_REPLY_BYTES) return finish(null);
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      try {
        const parsed = replySchema.safeParse(JSON.parse(buffer.slice(0, end)));
        if (!parsed.success) return finish(null);
        const { mac, ...status } = parsed.data;
        finish(
          status.root === root && sameMac(mac, macOf(key, nonce, status))
            ? status
            : null,
        );
      } catch {
        finish(null);
      }
    });
  });
}

/** Answer a request for this root only; every other connection is just closed. */
function serve(key: Buffer, root: string, status: () => WatcherStatus) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    // An absolute deadline from accept: trickling bytes do not extend it.
    const deadline = setTimeout(() => socket.destroy(), SERVER_DEADLINE_MS);
    socket.on("close", () => {
      clearTimeout(deadline);
      sockets.delete(socket);
    });
    socket.on("error", () => socket.destroy());
    let buffer = "";
    let answered = false;
    socket.on("data", (chunk: Buffer) => {
      try {
        if (answered) return socket.destroy();
        buffer += chunk.toString("utf8");
        const end = buffer.indexOf("\n");
        if (
          end < 0 ? buffer.length > MAX_REQUEST_BYTES : end > MAX_REQUEST_BYTES
        )
          return socket.destroy();
        if (end < 0) return;
        answered = true;
        const request = requestSchema.safeParse(
          JSON.parse(buffer.slice(0, end)),
        );
        if (!request.success || request.data.root !== root)
          return socket.destroy();
        const { pid, intervalSeconds, lastPollAt, judgement } = status();
        const current = { root, pid, intervalSeconds, lastPollAt, judgement };
        socket.end(
          `${JSON.stringify({ ...current, mac: macOf(key, request.data.nonce, current) })}\n`,
        );
      } catch {
        socket.destroy();
      }
    });
  });
  server.maxConnections = MAX_CONNECTIONS;
  return { server, sockets };
}

const bind = (
  port: number,
  served: ReturnType<typeof serve>,
): Promise<"busy" | "bound"> =>
  new Promise((resolve, reject) => {
    served.server.once("error", (error: NodeJS.ErrnoException) =>
      error.code === "EADDRINUSE" || error.code === "EACCES"
        ? resolve("busy")
        : reject(error),
    );
    served.server.listen({ port, host: HOST, exclusive: true }, () => {
      served.server.removeAllListeners("error");
      served.server.on("error", () => undefined);
      resolve("bound");
    });
  });

/**
 * The endpoint on this machine. `keyPath` and `platform` are for tests; the
 * key lives in the engine's per-user data directory by default.
 */
export function createEndpoint(
  options: { keyPath?: string; platform?: NodeJS.Platform } = {},
): WatcherEndpoint {
  const platform = options.platform ?? process.platform;
  const keyPath = () => options.keyPath ?? defaultKeyPath();

  /** The first candidate, after `from`, that answers as an authenticated watcher for this root. */
  const probeFrom = async (
    root: string,
    key: Buffer,
    from = 0,
  ): Promise<WatcherReply | null> => {
    for (const port of candidatePorts(root).slice(from)) {
      const found = await handshake(port, root, key, PROBE_CONNECT_MS);
      if (found) return found;
    }
    return null;
  };

  return {
    async probe(root) {
      // Without a key no watcher of this user was ever started.
      const key = await loadKey(keyPath(), false, platform);
      return key ? probeFrom(root, key) : null;
    },
    async listen(root, status) {
      const key = (await loadKey(keyPath(), true, platform))!;
      const running = await probeFrom(root, key);
      if (running) return { held: false, reason: "running", pid: running.pid };
      const candidates = candidatePorts(root);
      for (const [index, port] of candidates.entries()) {
        const served = serve(key, root, status);
        if ((await bind(port, served)) === "busy") {
          // A second starter that lost this port may have lost it to a watcher.
          const winner = await handshake(port, root, key, PROBE_CONNECT_MS);
          if (winner)
            return { held: false, reason: "running", pid: winner.pid };
          continue;
        }
        const handle: EndpointHandle = {
          port,
          async release() {
            for (const socket of served.sockets) socket.destroy();
            await new Promise<void>((resolve) =>
              served.server.close(() => resolve()),
            );
          },
        };
        // Two starters can bind different candidates; the one on the earlier
        // candidate yields to a watcher on a later one, so one always remains.
        const later = await probeFrom(root, key, index + 1);
        if (later) {
          await handle.release();
          return { held: false, reason: "running", pid: later.pid };
        }
        return { held: true, handle };
      }
      return { held: false, reason: "no-port" };
    },
  };
}

/** The endpoint every command uses unless a test injects another. */
export const defaultEndpoint: WatcherEndpoint = createEndpoint();
