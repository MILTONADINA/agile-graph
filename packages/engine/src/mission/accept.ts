import { localDay, validDay } from "./checks.js";
import { localTimestamp } from "./collectors.js";
import { ACCEPTED_LOG, MAX_ACCEPT_DAYS, NOT_ACCEPTABLE } from "./liveness.js";
import { append, text } from "./store.js";
import { CHECK_IDS, type CheckId, type MissionConfig } from "./types.js";

export { MAX_ACCEPT_DAYS };

/**
 * Record that a red check is accepted until a date. Nothing is written when
 * any input is refused: an unknown check, the watchdog or judgement check
 * (which can never be accepted), an empty or secret-shaped reason, a date in
 * the past or more than 14 days ahead.
 */
export async function acceptCheck(
  root: string,
  config: MissionConfig,
  now: Date,
  input: { check: unknown; reason: unknown; until: unknown },
): Promise<void> {
  const check = String(input.check);
  if (!(CHECK_IDS as readonly string[]).includes(check))
    throw new Error(`Unknown check id: ${check.slice(0, 64)}`);
  if (NOT_ACCEPTABLE.includes(check))
    throw new Error(`The ${check} check cannot be accepted`);
  const reason = text(input.reason, "Reason").trim();
  const until = typeof input.until === "string" ? input.until : "";
  if (!validDay(until)) throw new Error("--until must be a date, YYYY-MM-DD");
  if (until < localDay(now)) throw new Error("--until is in the past");
  const latest = localDay(
    new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate() + MAX_ACCEPT_DAYS,
    ),
  );
  if (until > latest)
    throw new Error(`--until is more than ${MAX_ACCEPT_DAYS} days ahead`);
  await append(root, `${config.dir}/${ACCEPTED_LOG}`, () => ({
    check: check as CheckId,
    reason,
    until,
    at: localTimestamp(now),
  }));
}
