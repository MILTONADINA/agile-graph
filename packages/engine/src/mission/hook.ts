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

const MAX_INPUT_BYTES = 64 * 1024;

/** Whether the harness's JSON says this stop follows an earlier stop hook; junk means no. */
export function stopHookActive(input: string | undefined): boolean {
  if (!input) return false;
  try {
    return (
      (JSON.parse(input) as { stop_hook_active?: unknown } | null)
        ?.stop_hook_active === true
    );
  } catch {
    return false;
  }
}

/** Up to 64 KiB of a stream, or what arrived within the time; never throws. */
export async function readHarnessInput(
  stream: AsyncIterable<Buffer | string>,
  timeoutMs = 1000,
): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  const reading = (async () => {
    for await (const piece of stream) {
      const chunk = Buffer.from(piece);
      size += chunk.length;
      chunks.push(chunk);
      if (size >= MAX_INPUT_BYTES) break;
    }
  })().catch(() => undefined);
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    reading,
    new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs))),
  ]);
  clearTimeout(timer);
  // An open pipe nobody writes to must not keep the process alive.
  (stream as { destroy?: () => void }).destroy?.();
  return Buffer.concat(chunks).subarray(0, MAX_INPUT_BYTES).toString("utf8");
}

/**
 * The stop hook's one line of output, or null to let the turn end: a live
 * watcher, or a project that does not use the board (no mission directory).
 * It never throws.
 */
export async function hookStop(
  root: string,
  collectors: Collectors,
  input?: string,
): Promise<string | null> {
  // Never block twice in a row.
  if (stopHookActive(input)) return null;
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
