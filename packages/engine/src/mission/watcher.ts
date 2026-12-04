import { constants } from "node:fs";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { logPath } from "./store.js";
import { observeWatcher, readLock } from "./collectors.js";
import { lockFile, watcherLiveness } from "./liveness.js";
import type { Collectors, MissionConfig, WatchLock } from "./types.js";

async function writeNew(file: string, lock: WatchLock): Promise<void> {
  const handle = await open(
    file,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await handle.writeFile(`${JSON.stringify(lock)}\n`);
  } finally {
    await handle.close();
  }
}

/**
 * Create the lock with O_EXCL. An existing lock that is live refuses; a stale
 * one is replaced. A symlink or special file at the lock path is an error.
 */
export async function acquireLock(
  root: string,
  config: MissionConfig,
  lock: WatchLock,
  collectors: Pick<Collectors, "processStart" | "now">,
): Promise<{ held: true } | { held: false; pid: number }> {
  const target = await logPath(root, lockFile(config));
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await writeNew(target.file, lock);
      return { held: true };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const entry = await lstat(target.file).catch(() => undefined);
    if (!entry) continue;
    if (entry.isSymbolicLink() || !entry.isFile())
      throw new Error("The watcher lock must be a regular file");
    const existing = await observeWatcher(root, config, collectors);
    const state = watcherLiveness(existing, lock.root, collectors.now());
    if (state.live && existing.lock)
      return { held: false, pid: existing.lock.pid };
    await unlink(target.file).catch(() => undefined);
  }
  throw new Error("Could not take the watcher lock");
}

/** Whether the lock on disk is still this process's own. */
async function owned(
  root: string,
  config: MissionConfig,
  mine: Pick<WatchLock, "pid" | "startedAt">,
): Promise<boolean> {
  try {
    const current = await readLock(root, config);
    return (
      !!current &&
      current.pid === mine.pid &&
      current.startedAt === mine.startedAt
    );
  } catch {
    return false;
  }
}

/** Rewrite the heartbeat by temp file and rename; false when the lock is no longer ours. */
export async function writeHeartbeat(
  root: string,
  config: MissionConfig,
  lock: WatchLock,
): Promise<boolean> {
  if (!(await owned(root, config, lock))) return false;
  const target = await logPath(root, lockFile(config));
  const temporary = (await logPath(root, `${lockFile(config)}.${lock.pid}.tmp`))
    .file;
  await unlink(temporary).catch(() => undefined);
  try {
    await writeNew(temporary, lock);
    await rename(temporary, target.file);
  } catch (error) {
    await unlink(temporary).catch(() => undefined);
    throw error;
  }
  return true;
}

/** Remove the lock only when it is still this process's own. */
export async function removeLock(
  root: string,
  config: MissionConfig,
  mine: Pick<WatchLock, "pid" | "startedAt">,
): Promise<void> {
  if (!(await owned(root, config, mine))) return;
  const target = await logPath(root, lockFile(config));
  await unlink(target.file).catch(() => undefined);
}
