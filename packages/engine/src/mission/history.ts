import type {
  Lesson,
  CheckLogEntry,
  MissionCheck,
  SourceStatus,
  MissionConfig,
  MissionSnapshot,
} from "./types.js";
import { SOURCE_IDS } from "./types.js";

const time = (value: string): number => {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : NaN;
};

/**
 * When a red check began failing: the time of the latest transition to red
 * with no later non-red line. Unknown when the log does not end in red.
 */
export function failingSince(
  log: CheckLogEntry[],
  check: string,
): string | undefined {
  const lines = log
    .filter((entry) => entry.check === check && Number.isFinite(time(entry.at)))
    .sort((a, b) => time(a.at) - time(b.at));
  let since: string | undefined;
  for (const line of lines) {
    if (line.status === "red") since ??= line.at;
    else since = undefined;
  }
  return since;
}

/** Red checks gain `failingSince` and `lessonOwed`; the log is only read. */
export function withHistory(
  checks: MissionCheck[],
  log: CheckLogEntry[],
  lessons: Lesson[],
): MissionCheck[] {
  return checks.map((entry) => {
    if (entry.status !== "red") return entry;
    const since = failingSince(log, entry.id);
    const owed =
      since !== undefined &&
      !lessons.some(
        (lesson) => lesson.check === entry.id && time(lesson.at) > time(since),
      );
    return {
      ...entry,
      ...(since ? { failingSince: since } : {}),
      lessonOwed: owed,
    };
  });
}

/** The age of each data source, and whether it could be read. */
export function sourceStatuses(
  snapshot: MissionSnapshot,
  config: MissionConfig,
): SourceStatus[] {
  const failed = new Set(snapshot.failedSources);
  const missing = new Set(snapshot.missingSources);
  return SOURCE_IDS.map((id) => {
    const bad = failed.has(id) || missing.has(id);
    const detail = bad
      ? (snapshot.failureDetail[id] ??
        (missing.has(id) ? `${id} is missing` : "could not be read"))
      : id === "github" && !config.github
        ? "GitHub reads are off"
        : undefined;
    return {
      id,
      observedAt: snapshot.observedAt,
      ok: !bad,
      ...(detail ? { detail } : {}),
    };
  });
}
