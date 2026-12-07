import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { redact } from "../policy.js";
import { loadConfig } from "./config.js";
import { watcherLiveness } from "./liveness.js";
import type { MissionConfig } from "./types.js";
import type { Collectors, WatcherReply } from "./types.js";

export const HOOK_BLOCK = JSON.stringify({
  decision: "block",
  reason:
    "The mission watchdog is not running. Start it as a background task: graph-engine mission watch",
});

/** The block decision for a board that is set up but cannot be checked. */
export const unreadableBlock = (reason: string): string =>
  JSON.stringify({
    decision: "block",
    reason: `The mission board configuration could not be read: ${redact(reason).replace(/\s+/g, " ").trim().slice(0, 160)}`,
  });

/** The block decision for a watcher that could not be checked because its key was refused. */
export const keyBlock = (reason: string): string =>
  JSON.stringify({
    decision: "block",
    reason: `The mission watchdog could not be checked: the watcher key could not be read (${redact(reason).replace(/\s+/g, " ").trim().slice(0, 200)})`,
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

const entry = (file: string) =>
  lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return null;
    throw error;
  });

/**
 * The stop hook's one line of output, or null to let the turn end: a live
 * watcher, or a project that does not use the board (no `.graph/mission.json`
 * and no mission directory). A board that is set up but whose configuration
 * or watcher state cannot be read blocks, with the reason; it does not fail
 * open. It never throws.
 */
export async function hookStop(
  root: string,
  collectors: Collectors,
  input?: string,
): Promise<string | null> {
  // Never block twice in a row.
  if (stopHookActive(input)) return null;
  try {
    const real = await realpath(path.resolve(root)).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      },
    );
    if (real === null) return null;
    const configured =
      (await entry(path.join(real, ".graph/mission.json"))) !== null;
    let config: MissionConfig;
    try {
      config = await loadConfig(real);
    } catch (error) {
      // An unreadable configuration names no directory: the default one tells
      // whether this project uses the board at all.
      const initialised = await entry(path.join(real, ".graph/mission"));
      if (!configured && !initialised) return null;
      return unreadableBlock(
        error instanceof Error ? error.message : String(error),
      );
    }
    const directory = await entry(path.join(real, config.dir));
    if (!directory?.isDirectory()) {
      if (!configured && !directory) return null;
      return unreadableBlock("the mission directory is missing");
    }
    let reply: WatcherReply | null;
    try {
      reply = await collectors.probeWatcher(real, config.watchPort);
    } catch (error) {
      return keyBlock(error instanceof Error ? error.message : String(error));
    }
    return watcherLiveness(
      { reply },
      real,
      collectors.now(),
      !!config.judgement,
    ).live
      ? null
      : HOOK_BLOCK;
  } catch (error) {
    return unreadableBlock(
      error instanceof Error ? error.message : String(error),
    );
  }
}
