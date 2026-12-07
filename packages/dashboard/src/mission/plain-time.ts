import { missionAgo } from "../view-model";

const ISO =
  "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:Z|[+-]\\d{2}:?\\d{2})?";

/** Raw ISO times in free text become "2 h ago"; nothing else changes. */
export function humanizeTimes(text: string, now: number): string {
  return text.replace(new RegExp(ISO, "g"), (iso) =>
    Number.isFinite(Date.parse(iso)) ? missionAgo(iso, now) : iso,
  );
}

/**
 * The watcher's state in plain words: a start time becomes how long it has
 * run, a poll time becomes how long ago, and an unknown start is left out.
 */
export function plainWatchState(text: string, now: number): string {
  const ago = (iso: string) => missionAgo(iso, now);
  return humanizeTimes(
    text
      .replace(/\s*since (?:an )?unknown(?: time)?/gi, "")
      .replace(new RegExp(`since (${ISO})`, "g"), (_, iso: string) =>
        Number.isFinite(Date.parse(iso))
          ? `for ${ago(iso).replace(/ ago$/, "")}`
          : "",
      ),
    now,
  )
    .replace(/\s+,/g, ",")
    .replace(/\s{2,}/g, " ")
    .trim();
}
