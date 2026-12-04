import { constants } from "node:fs";
import { open, rename, unlink } from "node:fs/promises";
import { safeRead } from "./collectors.js";
import { lockFile } from "./liveness.js";
import { logPath } from "./store.js";
import type { MissionConfig, WatcherReply } from "./types.js";

/**
 * `watch.lock` is a status file for people: the watcher rewrites it after
 * every poll. It is not a lock and nothing trusts it; whether a watcher runs
 * is decided only by an authenticated handshake on its loopback port (see
 * `endpoint.ts`). It lists the pid, start time, port and last poll for people.
 */
async function writeNew(file: string, text: string): Promise<void> {
  const handle = await open(
    file,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(text);
  } finally {
    await handle.close();
  }
}

/** Rewrite the status file by temp file and rename. */
export async function writeStatusFile(
  root: string,
  config: MissionConfig,
  status: WatcherReply & { port?: number },
): Promise<void> {
  const target = await logPath(root, lockFile(config));
  const temporary = (
    await logPath(root, `${lockFile(config)}.${status.pid}.tmp`)
  ).file;
  await unlink(temporary).catch(() => undefined);
  try {
    await writeNew(
      temporary,
      `${JSON.stringify({ ...status, note: "status only; not a lock" })}\n`,
    );
    await rename(temporary, target.file);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
}

/** Remove the status file only when it still names this process. */
export async function removeStatusFile(
  root: string,
  config: MissionConfig,
  mine: Pick<WatcherReply, "pid" | "startedAt">,
): Promise<void> {
  try {
    const raw = await safeRead(root, lockFile(config));
    const current = raw === null ? null : (JSON.parse(raw) as WatcherReply);
    if (current?.pid !== mine.pid || current.startedAt !== mine.startedAt)
      return;
    await unlink((await logPath(root, lockFile(config))).file);
  } catch {
    /* a status file that cannot be read or removed is left alone */
  }
}
