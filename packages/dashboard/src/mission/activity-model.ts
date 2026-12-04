import type { TimelineEntry } from "../types";
import { duration } from "./board-model";
import { activityKey, parseKey } from "./entities";

export type ActivityFilter =
  "all" | "decisions" | "jobs" | "merges" | "lessons" | "owner";

export const ACTIVITY_FILTERS: { id: ActivityFilter; label: string }[] = [
  { id: "all", label: "All" },
  { id: "decisions", label: "Decisions" },
  { id: "jobs", label: "Jobs" },
  { id: "merges", label: "Merges" },
  { id: "lessons", label: "Lessons" },
  { id: "owner", label: "Owner" },
];

const GROUPS: Record<string, ActivityFilter> = {
  decision: "decisions",
  disposition: "decisions",
  review: "decisions",
  job: "jobs",
  "job-started": "jobs",
  "job-finished": "jobs",
  merge: "merges",
  lesson: "lessons",
  owner: "owner",
};

export const groupOf = (kind: string): ActivityFilter | null =>
  GROUPS[kind] ?? null;

export interface ActivityRow {
  id: string;
  /** The drawer key this row opens. */
  entity: string;
  at: string;
  kind: string;
  /** Plain subject or summary. */
  text: string;
  /** A short commit hash, for merges. */
  hash?: string;
  seconds?: number;
  state?: string;
  entry: TimelineEntry;
}

const HASH = /^([0-9a-f]{7,40})\s+(.*)$/s;
const JOB_LINE = /^Job (.+?) (started|finished)(?::\s*([^\s]+))?(.*)$/s;

/**
 * One row per entry, except that an older engine's started and finished lines
 * of one job become one row with the time between them.
 */
export function buildActivity(timeline: TimelineEntry[]): ActivityRow[] {
  const starts = new Map<string, TimelineEntry>();
  for (const entry of timeline) {
    const match = entry.kind === "job-started" && JOB_LINE.exec(entry.detail);
    if (match) starts.set(match[1]!, entry);
  }
  const rows: ActivityRow[] = [];
  for (const entry of timeline) {
    const base = {
      id: activityKey(entry),
      entity: entry.key && parseKey(entry.key) ? entry.key : activityKey(entry),
      at: entry.at,
      kind: entry.kind,
      entry,
    };
    if (entry.kind === "job-started") {
      const label = JOB_LINE.exec(entry.detail)?.[1];
      const finished = timeline.some(
        (other) =>
          other.kind === "job-finished" &&
          JOB_LINE.exec(other.detail)?.[1] === label,
      );
      if (finished) {
        continue;
      }
      rows.push({ ...base, kind: "job", text: entry.detail, state: "running" });
      continue;
    }
    if (entry.kind === "job-finished") {
      const match = JOB_LINE.exec(entry.detail);
      const start = match ? starts.get(match[1]!) : undefined;
      const seconds = start
        ? (Date.parse(entry.at) - Date.parse(start.at)) / 1000
        : undefined;
      rows.push({
        ...base,
        kind: "job",
        text: entry.detail,
        ...(seconds !== undefined && seconds >= 0 ? { seconds } : {}),
        ...(match?.[3] ? { state: match[3] } : {}),
      });
      continue;
    }
    if (entry.kind === "merge") {
      const parsed = HASH.exec(entry.detail);
      rows.push({
        ...base,
        text: entry.subject ?? parsed?.[2] ?? entry.detail,
        hash: (entry.sha ?? parsed?.[1])?.slice(0, 7),
      });
      continue;
    }
    rows.push({
      ...base,
      text: entry.subject ?? entry.detail,
      ...(entry.durationSeconds !== undefined
        ? { seconds: entry.durationSeconds }
        : {}),
      ...(entry.state ? { state: entry.state } : {}),
    });
  }
  return rows.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}

export function filterActivity(
  rows: ActivityRow[],
  filter: ActivityFilter,
): ActivityRow[] {
  return filter === "all"
    ? rows
    : rows.filter((row) => groupOf(row.kind) === filter);
}

/** The local calendar day of a time, as a heading. */
export const dayLabel = (iso: string): string => {
  const at = new Date(iso);
  return Number.isNaN(at.getTime())
    ? iso
    : at.toLocaleDateString(undefined, {
        weekday: "short",
        month: "short",
        day: "numeric",
      });
};

export function byDay(
  rows: ActivityRow[],
): { day: string; rows: ActivityRow[] }[] {
  const days: { day: string; rows: ActivityRow[] }[] = [];
  for (const row of rows) {
    const day = dayLabel(row.at);
    const last = days[days.length - 1];
    if (last && last.day === day) last.rows.push(row);
    else days.push({ day, rows: [row] });
  }
  return days;
}

export const rowDuration = (row: ActivityRow): string | null =>
  row.seconds !== undefined ? duration(row.seconds) : null;
