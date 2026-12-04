import { hasPosixPermissions } from "./platform.js";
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
import type { Stats } from "node:fs";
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
 * Exclusivity never depends on a handshake: a project has exactly one port,
 * and whoever listens on it is the watcher. A starter that cannot bind it
 * probes once to name the owner and then stops; it never tries another port.
 *
 * Limit (the threat model's boundary): a process of the same user can read
 * the key and so can pose as a watcher. A firewall is irrelevant: the port is
 * bound on 127.0.0.1 only.
 */
export const PORT_MIN = 49152;
export const PORT_COUNT = 16384;
export const KEY_FILE = "mission-watch.key";
const KEY_BYTES = 32;
/** A probe gets this long to connect and answer. */
export const PROBE_CONNECT_MS = 500;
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
  | { held: false; reason: "running"; pid: number; port: number }
  | { held: false; reason: "in-use"; port: number }
  | { held: false; reason: "denied"; port: number };
export interface WatcherEndpoint {
  /** Start listening for this project, or say why not. `port` is the configured `watchPort`. */
  listen(
    root: string,
    status: () => WatcherStatus,
    port?: number,
    /**
     * Other ports a watcher of this project may hold (a port the
     * configuration used to name). The default port is always tried too.
     */
    others?: number[],
  ): Promise<Listening>;
  /** Handshake with this project's port: the watcher's reply, or null. */
  probe(root: string, port?: number): Promise<WatcherReply | null>;
}

/** sha256 of the real project root, hex: what the wire carries instead of the path. */
export const projectDigest = (root: string): string =>
  createHash("sha256").update(root).digest("hex");

/**
 * The project's one port: 49152 plus the first four bytes of sha256(root) as
 * an unsigned integer, modulo 16384, unless the configuration names one.
 */
export function watcherPort(root: string, configured?: number): number {
  if (configured !== undefined) return configured;
  const digest = createHash("sha256").update(root).digest();
  return PORT_MIN + (digest.readUInt32BE(0) % PORT_COUNT);
}

/** The default key location: the engine's per-user data directory. */
export const defaultKeyPath = (): string =>
  path.join(engineDataRoot(), KEY_FILE);

/** Refuse a key file that is not a private regular file of this user. */
function checkKey(
  info: { isFile(): boolean; uid: number; mode: number; size: number },
  platform: NodeJS.Platform,
): void {
  if (!info.isFile()) throw new Error("The watcher key is not a regular file");
  if (hasPosixPermissions(platform)) {
    const uid = process.getuid?.();
    if (uid !== undefined && info.uid !== uid)
      throw new Error("The watcher key is not owned by this user");
    if ((info.mode & 0o077) !== 0)
      throw new Error("The watcher key is readable by group or others");
  }
  if (info.size !== KEY_BYTES)
    throw new Error("The watcher key is not 32 bytes");
}

const fixHint = (dir: string) => `run: chmod go-w ${JSON.stringify(dir)}`;

/**
 * The directory that holds the key must be a real directory (not a symlink),
 * owned by this user, that group and others cannot write to: otherwise
 * another user could unlink the key without ever reading it. Returns false
 * when the directory does not exist.
 */
async function checkKeyDirectory(
  dir: string,
  platform: NodeJS.Platform,
): Promise<boolean> {
  let info: Stats;
  try {
    info = await lstat(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  if (info.isSymbolicLink())
    throw new Error(
      `The watcher key directory ${dir} is a symbolic link; replace it with a real directory`,
    );
  if (!info.isDirectory())
    throw new Error(`The watcher key directory ${dir} is not a directory`);
  if (hasPosixPermissions(platform)) {
    const uid = process.getuid?.();
    if (uid !== undefined && info.uid !== uid)
      throw new Error(
        `The watcher key directory ${dir} is not owned by this user`,
      );
    if ((info.mode & 0o022) !== 0)
      throw new Error(
        `The watcher key directory ${dir} is writable by group or others; ${fixHint(dir)}`,
      );
  }
  return true;
}

async function readKey(
  file: string,
  platform: NodeJS.Platform,
): Promise<Buffer | null> {
  let handle: FileHandle | undefined;
  try {
    if (!(await checkKeyDirectory(path.dirname(file), platform))) return null;
    // Refuse anything that is not a regular file before opening it: opening a
    // FIFO without a writer would otherwise wait for ever.
    const entry = await lstat(file);
    if (entry.isSymbolicLink())
      throw new Error("The watcher key is a symbolic link");
    if (!entry.isFile())
      throw new Error("The watcher key is not a regular file");
    handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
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
  await checkKeyDirectory(path.dirname(file), platform);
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

const DIGEST = hex(32);
const requestSchema = z.object({
  nonce: z.string().regex(NONCE),
  project: z.string().regex(DIGEST),
});
const replySchema = z.object({
  pid: z.number().int().positive(),
  intervalSeconds: z.number().finite(),
  lastPollAt: z.string().min(1).max(100),
  judgement: z.boolean(),
  mac: z.string().regex(MAC),
});

type Reported = Omit<WatcherStatus, "root">;

/** The MAC covers a JSON array, so no field can run into the next: nonce, project digest, then the status. */
const macOf = (
  key: Buffer,
  nonce: string,
  project: string,
  status: Reported,
): string =>
  createHmac("sha256", key)
    .update(
      JSON.stringify([
        nonce,
        project,
        status.pid,
        status.intervalSeconds,
        status.lastPollAt,
        status.judgement,
      ]),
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
    const project = projectDigest(root);
    socket.on("connect", () =>
      socket.write(`${JSON.stringify({ nonce, project })}\n`),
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
          sameMac(mac, macOf(key, nonce, project, status))
            ? { ...status, root }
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
  const project = projectDigest(root);
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    // At the bound the oldest connection is closed, not the new one: idle
    // connections that reopen as they close cannot keep a probe out.
    if (sockets.size >= MAX_CONNECTIONS) {
      const oldest = sockets.values().next().value!;
      sockets.delete(oldest);
      oldest.destroy();
    }
    sockets.add(socket);
    // An absolute deadline from accept: trickling bytes do not extend it.
    const deadline = setTimeout(() => socket.destroy(), SERVER_DEADLINE_MS);
    socket.on("close", () => {
      clearTimeout(deadline);
      sockets.delete(socket);
    });
    socket.on("error", () => socket.destroy());
    let buffer = Buffer.alloc(0);
    let answered = false;
    socket.on("data", (chunk: Buffer) => {
      try {
        if (answered) return socket.destroy();
        // Bytes, not characters: the bound is on the wire.
        buffer = Buffer.concat([buffer, chunk]);
        const end = buffer.indexOf(0x0a);
        if (
          end < 0 ? buffer.length > MAX_REQUEST_BYTES : end > MAX_REQUEST_BYTES
        )
          return socket.destroy();
        if (end < 0) return;
        answered = true;
        const request = requestSchema.safeParse(
          JSON.parse(buffer.subarray(0, end).toString("utf8")),
        );
        if (!request.success || request.data.project !== project)
          return socket.destroy();
        const { pid, intervalSeconds, lastPollAt, judgement } = status();
        const current = { pid, intervalSeconds, lastPollAt, judgement };
        socket.end(
          `${JSON.stringify({ ...current, mac: macOf(key, request.data.nonce, project, current) })}\n`,
        );
      } catch {
        socket.destroy();
      }
    });
  });
  return { server, sockets };
}

/** Only EADDRINUSE means busy; a permission error is its own answer. */
export const bindFailure = (code?: string): "busy" | "denied" | undefined =>
  code === "EADDRINUSE" ? "busy" : code === "EACCES" ? "denied" : undefined;

const bind = (
  port: number,
  served: ReturnType<typeof serve>,
): Promise<"busy" | "denied" | "bound"> =>
  new Promise((resolve, reject) => {
    served.server.once("error", (error: NodeJS.ErrnoException) => {
      const outcome = bindFailure(error.code);
      if (outcome) resolve(outcome);
      else reject(error);
    });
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

  return {
    async probe(root, configured) {
      // Without a key no watcher of this user was ever started.
      const key = await loadKey(keyPath(), false, platform);
      return key
        ? handshake(watcherPort(root, configured), root, key, PROBE_CONNECT_MS)
        : null;
    },
    async listen(root, status, configured, others = []) {
      const key = (await loadKey(keyPath(), true, platform))!;
      const port = watcherPort(root, configured);
      // Before binding: a watcher of this project may already hold another
      // port it could have (the default, or one the status file names).
      const elsewhere = [...new Set([watcherPort(root), ...others])].filter(
        (candidate) => candidate !== port,
      );
      for (const candidate of elsewhere) {
        const running = await handshake(candidate, root, key, PROBE_CONNECT_MS);
        if (running)
          return {
            held: false,
            reason: "running",
            pid: running.pid,
            port: candidate,
          };
      }
      const served = serve(key, root, status);
      const outcome = await bind(port, served);
      if (outcome === "denied") return { held: false, reason: "denied", port };
      if (outcome === "busy") {
        // Someone else holds the port: this process is not the watcher. One
        // probe says whether the holder is this project's watcher.
        const winner = await handshake(port, root, key, PROBE_CONNECT_MS);
        return winner
          ? { held: false, reason: "running", pid: winner.pid, port }
          : { held: false, reason: "in-use", port };
      }
      return {
        held: true,
        handle: {
          port,
          async release() {
            for (const socket of served.sockets) socket.destroy();
            await new Promise<void>((resolve) =>
              served.server.close(() => resolve()),
            );
          },
        },
      };
    },
  };
}

/** The endpoint every command uses unless a test injects another. */
export const defaultEndpoint: WatcherEndpoint = createEndpoint();
