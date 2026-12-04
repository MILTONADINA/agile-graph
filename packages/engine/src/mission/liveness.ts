import { z } from "zod";
import type { WatchLock } from "./types.js";

export const WATCH_LOCK = "watch.lock";
export const ACCEPTED_LOG = "accepted.jsonl";
export const JUDGEMENT_LOG = "judgement-log.jsonl";
/** The longest an acceptance may run, counted from the day it was made. */
export const MAX_ACCEPT_DAYS = 14;
/** Monitoring-integrity checks: a red one can never be accepted. */
export const NOT_ACCEPTABLE: readonly string[] = ["watchdog", "judgement"];
/** A watcher counts as running while its heartbeat is younger than this many intervals. */
export const HEARTBEAT_INTERVALS = 3;

const timestamp = z
  .string()
  .refine((v) => Number.isFinite(Date.parse(v)), "Invalid timestamp");
export const watchLockSchema = z.object({
  pid: z.number().int().positive(),
  startedAt: z.string().min(1).max(100),
  root: z.string().min(1).max(4096),
  intervalSeconds: z.number().finite().positive(),
  heartbeatAt: timestamp,
});

export type Liveness =
  | { live: true; pid: number; ageMs: number }
  | {
      live: false;
      reason:
        "missing" | "wrong-root" | "dead" | "restarted" | "stale-heartbeat";
      ageMs: number;
    };

/**
 * The one rule for "a watcher is running", shared by the watcher, the
 * `watchdog` check and the stop hook: the lock parses, it names this
 * project, its process still exists with the same start time, and its
 * heartbeat is less than three intervals old.
 */
export function watcherLiveness(
  watcher: { lock: WatchLock | null; processStart: string | null },
  root: string,
  now: Date,
): Liveness {
  const { lock, processStart } = watcher;
  if (!lock) return { live: false, reason: "missing", ageMs: NaN };
  const ageMs = now.getTime() - Date.parse(lock.heartbeatAt);
  if (lock.root !== root) return { live: false, reason: "wrong-root", ageMs };
  if (processStart === null) return { live: false, reason: "dead", ageMs };
  if (processStart !== lock.startedAt)
    return { live: false, reason: "restarted", ageMs };
  if (!(ageMs < HEARTBEAT_INTERVALS * lock.intervalSeconds * 1000))
    return { live: false, reason: "stale-heartbeat", ageMs };
  return { live: true, pid: lock.pid, ageMs };
}

export const lockFile = (config: { dir: string }): string =>
  `${config.dir}/${WATCH_LOCK}`;
