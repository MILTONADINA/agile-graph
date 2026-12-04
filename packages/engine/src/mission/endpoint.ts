import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";
import type { Stats } from "node:fs";
import { chmod, lstat, mkdir, rmdir, unlink } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { WatcherReply } from "./types.js";

/** How long a probe waits for a complete handshake before the endpoint counts as stale. */
export const HANDSHAKE_MS = 1000;
const TAKEOVER_WAIT_MS = 3000;
const TAKEOVER_STALE_MS = 10_000;

const wireSchema = z.object({
  root: z.string().min(1).max(4096),
  pid: z.number().int().positive(),
  startedAt: z.string().min(1).max(100),
  intervalSeconds: z.number().finite(),
  lastPollAt: z.string().min(1).max(100),
  nonce: z.string(),
  proof: z.string().optional(),
});
type Wire = z.infer<typeof wireSchema>;

/**
 * The watcher's identity is an OS-held resource: it listens on a local
 * endpoint for as long as it runs, and the OS drops that when the process
 * dies. A file a worker can write never proves a watcher.
 */
export interface EndpointHandle {
  /** Whether the endpoint still reaches this very process (not a successor). */
  verify(): Promise<boolean>;
  /** Close the endpoint when it is still this process's own; otherwise touch nothing of the other's. */
  release(): Promise<void>;
}
export type Listening =
  { held: true; handle: EndpointHandle } | { held: false; pid: number | null };
export interface WatcherEndpoint {
  /** Bind the endpoint for this project; binding is the acquisition. */
  listen(root: string, status: () => WatcherReply): Promise<Listening>;
  /** Connect and complete a handshake; null when nothing valid answers. */
  probe(root: string): Promise<WatcherReply | null>;
}

const proofOf = (secret: string, nonce: string) =>
  createHmac("sha256", secret).update(nonce).digest("hex");
const equal = (a: string, b: string) =>
  a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** `agile-graph-watch-<first 24 hex of sha256(real path)>`. */
export const endpointName = (root: string): string =>
  `agile-graph-watch-${createHash("sha256").update(root).digest("hex").slice(0, 24)}`;

const reply = ({
  root,
  pid,
  startedAt,
  intervalSeconds,
  lastPollAt,
}: Wire) => ({
  root,
  pid,
  startedAt,
  intervalSeconds,
  lastPollAt,
});

/** Send a nonce line, read one JSON line, and check the nonce comes back. */
function exchange(
  file: string,
  nonce: string,
  timeoutMs: number,
): Promise<Wire | null> {
  return new Promise((resolve) => {
    let done = false;
    let buffer = "";
    const socket = net.connect(file);
    const finish = (value: Wire | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    socket.on("error", () => finish(null));
    socket.on("close", () => finish(null));
    socket.on("connect", () => socket.write(`${nonce}\n`));
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 4096) return finish(null);
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      try {
        const parsed = wireSchema.safeParse(JSON.parse(buffer.slice(0, end)));
        finish(
          parsed.success && parsed.data.nonce === nonce ? parsed.data : null,
        );
      } catch {
        finish(null);
      }
    });
  });
}

function serve(secret: string, status: () => WatcherReply) {
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    socket.setTimeout(2000, () => socket.destroy());
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 256) return socket.destroy();
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      const nonce = buffer.slice(0, end).trim();
      if (!/^[A-Za-z0-9_-]{8,128}$/.test(nonce)) return socket.destroy();
      socket.end(
        `${JSON.stringify({ ...status(), nonce, proof: proofOf(secret, nonce) })}\n`,
      );
    });
  });
  server.maxConnections = 32;
  return { server, sockets };
}

const isUnix = (platform: NodeJS.Platform) => platform !== "win32";

/**
 * The directory for the socket: the temporary directory when it is owned by
 * this user and not world-writable (the macOS per-user directory), otherwise
 * a private `agile-graph-<uid>` directory inside it (a shared `/tmp`).
 */
async function socketDirectory(base: string, create: boolean): Promise<string> {
  const uid = process.getuid?.();
  const own = (stat: Stats, mask: number) =>
    stat.isDirectory() &&
    !stat.isSymbolicLink() &&
    (uid === undefined || stat.uid === uid) &&
    (Number(stat.mode) & mask) === 0;
  const stat = await lstat(base);
  if (own(stat, 0o002)) return base;
  const fallback = path.join(base, `agile-graph-${uid ?? "user"}`);
  if (create)
    await mkdir(fallback, { mode: 0o700 }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    });
  if (!own(await lstat(fallback), 0o077))
    throw new Error("The watcher socket directory is not private to this user");
  return fallback;
}

/**
 * The endpoint on this machine: a Unix domain socket in the temporary
 * directory (mode 0600), or a named pipe on Windows. `dir` and `platform`
 * are for tests.
 */
export function createEndpoint(
  options: { dir?: string; platform?: NodeJS.Platform } = {},
): WatcherEndpoint {
  const platform = options.platform ?? process.platform;
  const endpointFile = async (root: string, create: boolean) =>
    isUnix(platform)
      ? path.join(
          await socketDirectory(options.dir ?? os.tmpdir(), create),
          `${endpointName(root)}.sock`,
        )
      : `\\\\.\\pipe\\${endpointName(root)}`;

  const probe = async (root: string): Promise<WatcherReply | null> => {
    let file: string;
    try {
      file = await endpointFile(root, false);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const wire = await exchange(
      file,
      randomBytes(16).toString("hex"),
      HANDSHAKE_MS,
    );
    return wire ? reply(wire) : null;
  };

  const bind = (
    file: string,
    secret: string,
    status: () => WatcherReply,
  ): Promise<ReturnType<typeof serve> | "busy"> =>
    new Promise((resolve, reject) => {
      const served = serve(secret, status);
      served.server.once("error", (error: NodeJS.ErrnoException) =>
        error.code === "EADDRINUSE" ? resolve("busy") : reject(error),
      );
      served.server.listen(file, () => {
        served.server.removeAllListeners("error");
        served.server.on("error", () => undefined);
        resolve(served);
      });
    });

  /** A short-lived mutex (an atomic mkdir) so only one starter replaces a stale socket. */
  const takeover = async (
    file: string,
  ): Promise<(() => Promise<void>) | null> => {
    const lock = `${file}.takeover`;
    const deadline = Date.now() + TAKEOVER_WAIT_MS;
    for (;;) {
      try {
        await mkdir(lock, { mode: 0o700 });
        return () => rmdir(lock).catch(() => undefined);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const held = await lstat(lock).catch(() => null);
      if (held && Date.now() - held.mtimeMs > TAKEOVER_STALE_MS)
        await rmdir(lock).catch(() => undefined);
      if (Date.now() > deadline) return null;
      await sleep(50);
    }
  };

  return {
    probe,
    async listen(root, status) {
      const file = await endpointFile(root, true);
      const secret = randomBytes(32).toString("hex");
      const own = async (
        served: ReturnType<typeof serve>,
      ): Promise<Listening> => {
        if (isUnix(platform)) await chmod(file, 0o600);
        const verify = async () => {
          const nonce = randomBytes(16).toString("hex");
          const wire = await exchange(file, nonce, HANDSHAKE_MS);
          return (
            !!wire && !!wire.proof && equal(wire.proof, proofOf(secret, nonce))
          );
        };
        const handle: EndpointHandle = {
          verify,
          async release() {
            for (const socket of served.sockets) socket.destroy();
            if (await verify())
              await new Promise<void>((resolve) =>
                served.server.close(() => resolve()),
              );
            // Closing a socket server unlinks its path, so a server that lost
            // the path is left open and unreferenced: the other owner's
            // endpoint is not touched.
            else served.server.unref();
          },
        };
        if (await verify()) return { held: true, handle };
        await handle.release();
        return { held: false, pid: null };
      };
      for (let attempt = 0; attempt < 5; attempt++) {
        const bound = await bind(file, secret, status);
        if (bound !== "busy") return own(bound);
        const existing = await probe(root);
        if (existing) return { held: false, pid: existing.pid };
        // No valid handshake: a stale socket left by a dead watcher. Replace
        // it under the takeover mutex, so two starters cannot both unlink.
        if (!isUnix(platform)) {
          await sleep(100);
          continue;
        }
        const release = await takeover(file);
        if (!release) continue;
        try {
          const again = await probe(root);
          if (again) return { held: false, pid: again.pid };
          const entry = await lstat(file).catch(() => null);
          if (entry && !entry.isSocket())
            throw new Error("The watcher endpoint path is not a socket");
          if (entry) await unlink(file);
          const rebound = await bind(file, secret, status);
          if (rebound !== "busy") return await own(rebound);
        } finally {
          await release();
        }
      }
      throw new Error("Could not take the watcher endpoint");
    },
  };
}

/** The endpoint every command uses unless a test injects another. */
export const defaultEndpoint: WatcherEndpoint = createEndpoint();
