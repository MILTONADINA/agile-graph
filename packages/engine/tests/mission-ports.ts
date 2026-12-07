import { mkdtemp, realpath, rm } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { watcherPort } from "../src/mission/endpoint.js";

/** Whether a loopback port can be bound here (Windows reserves parts of 49152-65535). */
export const bindable = (port: number): Promise<boolean> =>
  new Promise((resolve) => {
    const probe = net.createServer();
    probe.once("error", () => resolve(false));
    probe.listen({ port, host: "127.0.0.1" }, () =>
      probe.close(() => resolve(true)),
    );
  });

/** A port the system hands out, found by listening on port 0. */
export const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", reject);
    probe.listen({ port: 0, host: "127.0.0.1" }, () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => resolve(port));
    });
  });

/**
 * A temporary base directory and a project root inside it whose derived
 * watcher port this machine lets us bind, so no test depends on one.
 */
export async function projectWithBindablePort(
  prefix: string,
  sub = "project",
): Promise<{ base: string; root: string }> {
  for (let i = 0; i < 100; i++) {
    const base = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
    const root = path.join(base, sub);
    if (await bindable(watcherPort(root))) return { base, root };
    await rm(base, { recursive: true, force: true });
  }
  throw new Error("no derived watcher port can be bound on this machine");
}

/** Removal that survives Windows holding a handle for a moment. */
export const removeTree = (directory: string): Promise<void> =>
  rm(directory, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });

/** A temporary directory, used as the project root, whose derived port is bindable. */
export async function bindableDirectory(prefix: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const directory = await realpath(
      await mkdtemp(path.join(tmpdir(), prefix)),
    );
    if (await bindable(watcherPort(directory))) return directory;
    await rm(directory, { recursive: true, force: true });
  }
  throw new Error("no derived watcher port can be bound on this machine");
}
