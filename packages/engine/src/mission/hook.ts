import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "./config.js";
import { observeWatcher } from "./collectors.js";
import { watcherLiveness } from "./liveness.js";
import type { Collectors } from "./types.js";

export const HOOK_BLOCK = JSON.stringify({
  decision: "block",
  reason:
    "The mission watchdog is not running. Start it as a background task: graph-engine mission watch",
});

/**
 * The stop hook's one line of output, or null to let the turn end: a live
 * watcher, or a project that does not use the board (no mission directory).
 * It never throws.
 */
export async function hookStop(
  root: string,
  collectors: Collectors,
): Promise<string | null> {
  try {
    const real = await realpath(path.resolve(root));
    const config = await loadConfig(real);
    const directory = await lstat(path.join(real, config.dir)).catch(
      () => null,
    );
    if (!directory?.isDirectory()) return null;
    const watcher = await observeWatcher(real, config, collectors).catch(
      () => ({ lock: null, processStart: null }),
    );
    return watcherLiveness(watcher, real, collectors.now()).live
      ? null
      : HOOK_BLOCK;
  } catch {
    return null;
  }
}
