import type { WatcherReply } from "./types.js";

export const WATCH_LOCK = "watch.lock";
export const ACCEPTED_LOG = "accepted.jsonl";
export const JUDGEMENT_LOG = "judgement-log.jsonl";
export const SCORE_HISTORY_LOG = "score-history.jsonl";
/** When each aging owner note last woke the watcher. */
export const OWNER_WAKES_LOG = "owner-wakes.jsonl";
/** The longest an acceptance may run, counted from the day it was made. */
export const MAX_ACCEPT_DAYS = 14;
/** Monitoring-integrity checks: a red one can never be accepted. */
export const NOT_ACCEPTABLE: readonly string[] = ["watchdog", "judgement"];
export const MIN_INTERVAL_SECONDS = 5;
export const MAX_INTERVAL_SECONDS = 3600;
/** A watcher counts as running while its last poll is younger than this many intervals. */
export const HEARTBEAT_INTERVALS = 3;
/** Extra allowance with a judgement command: its 120 s deadline plus 5 s to kill it, rounded up. */
export const JUDGEMENT_ALLOWANCE_MS = 130_000;
/** A last poll further in the future than this is refused. */
export const FUTURE_SKEW_MS = 5_000;

export type Liveness =
  | { live: true; pid: number; ageMs: number }
  | {
      live: false;
      reason:
        "missing" | "wrong-root" | "invalid" | "future" | "stale-heartbeat";
      ageMs: number;
    };

/** How long a watcher may go without completing a poll before it counts as not running. */
export const livenessWindowMs = (
  intervalSeconds: number,
  judgement: boolean,
): number =>
  HEARTBEAT_INTERVALS * intervalSeconds * 1000 +
  (judgement ? JUDGEMENT_ALLOWANCE_MS : 0);

/** Whether a watcher's interval is one the watcher itself would accept. */
export const validInterval = (value: unknown): value is number =>
  typeof value === "number" &&
  Number.isInteger(value) &&
  value >= MIN_INTERVAL_SECONDS &&
  value <= MAX_INTERVAL_SECONDS;

/**
 * The one rule for "a watcher is running", shared by the watcher, the
 * `watchdog` check and the stop hook. The reply must come from a completed
 * authenticated handshake on a loopback port (the caller checked the MAC), name this
 * project, carry an integer interval from 5 to 3600 seconds, and report a
 * last poll that is not more than 5 seconds in the future and younger than
 * three intervals (plus 130 seconds when a judgement command is configured).
 */
export function watcherLiveness(
  watcher: { reply: WatcherReply | null },
  root: string,
  now: Date,
  judgement = false,
): Liveness {
  const { reply } = watcher;
  if (!reply) return { live: false, reason: "missing", ageMs: NaN };
  const ageMs = now.getTime() - Date.parse(reply.lastPollAt);
  if (reply.root !== root) return { live: false, reason: "wrong-root", ageMs };
  if (!validInterval(reply.intervalSeconds) || !Number.isFinite(ageMs))
    return { live: false, reason: "invalid", ageMs };
  if (ageMs < -FUTURE_SKEW_MS) return { live: false, reason: "future", ageMs };
  const windowMs = livenessWindowMs(
    reply.intervalSeconds,
    judgement || reply.judgement === true,
  );
  if (!(ageMs < windowMs))
    return { live: false, reason: "stale-heartbeat", ageMs };
  return { live: true, pid: reply.pid, ageMs };
}

/** The human-readable status file the watcher writes; nothing trusts it. */
export const lockFile = (config: { dir: string }): string =>
  `${config.dir}/${WATCH_LOCK}`;
