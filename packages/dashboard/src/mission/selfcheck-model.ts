import type { MissionBoard, MissionCheck } from "../types";

export interface CheckGroups {
  red: MissionCheck[];
  accepted: MissionCheck[];
  passing: MissionCheck[];
  notSetUp: MissionCheck[];
}

export function groupChecks(checks: MissionCheck[]): CheckGroups {
  return {
    red: checks.filter((check) => check.status === "red"),
    accepted: checks.filter((check) => check.status === "accepted"),
    passing: checks.filter((check) => check.status === "green"),
    notSetUp: checks.filter((check) => check.status === "not-set-up"),
  };
}

/** Passing out of the checks that can pass: a check not set up is not counted. */
export function passCount(checks: MissionCheck[]): {
  passing: number;
  countable: number;
} {
  const groups = groupChecks(checks);
  return {
    passing: groups.passing.length,
    countable: checks.length - groups.notSetUp.length,
  };
}

/** Numbers in free text with more than one decimal, rounded to one. */
export const roundNumbers = (text: string): string =>
  text.replace(/\d+\.\d{2,}/g, (value) =>
    String(Math.round(Number(value) * 10) / 10),
  );

export function lessonGroups(lessons: MissionBoard["lessons"]) {
  return {
    answering: lessons.filter((lesson) => lesson.check),
    notes: lessons.filter((lesson) => !lesson.check),
  };
}

export const CHART = { w: 320, h: 64, pad: 4 };

export interface ScoreLine {
  points: string;
  first: { at: string; share: number };
  last: { at: string; share: number };
}

/** The score history as polyline points, or null with fewer than two points. */
export function scoreLine(
  history: { at: string; share: number }[] | undefined,
): ScoreLine | null {
  const rows = (history ?? []).filter(
    (row) => Number.isFinite(row.share) && Number.isFinite(Date.parse(row.at)),
  );
  if (rows.length < 2) return null;
  const sorted = [...rows].sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const first = sorted[0]!;
  const last = sorted[sorted.length - 1]!;
  const lo = Math.min(...sorted.map((row) => row.share));
  const hi = Math.max(...sorted.map((row) => row.share));
  const t0 = Date.parse(first.at);
  const span = Math.max(1, Date.parse(last.at) - t0);
  const { w, h, pad } = CHART;
  const points = sorted
    .map((row) => {
      const x = pad + ((Date.parse(row.at) - t0) / span) * (w - 2 * pad);
      const y =
        hi === lo
          ? h / 2
          : h - pad - ((row.share - lo) / (hi - lo)) * (h - 2 * pad);
      return `${Math.round(x * 10) / 10},${Math.round(y * 10) / 10}`;
    })
    .join(" ");
  return { points, first, last };
}

/** The owed-to-the-owner line is information, not a check that can pass. */
export const OWNER_OWED_ID = "owner-owed";

/** The checks the list shows: the informational owed line is not one. */
export const listedChecks = (checks: MissionCheck[]): MissionCheck[] =>
  checks.filter((check) => check.id !== OWNER_OWED_ID);

/** The red count: the engine's tally when sent, else counted from the list. */
export function redCountOf(board: MissionBoard): number {
  const sent = board.headline.checkCounts?.red ?? board.headline.redChecks;
  return typeof sent === "number" && Number.isFinite(sent)
    ? sent
    : listedChecks(board.checks).filter((check) => check.status === "red")
        .length;
}

/** What is owed to the owner: a number, or null when the engine could not count. */
export function ownerOwedOf(board: MissionBoard): number | null {
  const sent = board.headline.ownerOwed;
  if (sent === null) return null;
  return typeof sent === "number" && Number.isFinite(sent)
    ? sent
    : board.owed.length;
}

/** The sources an unknown owner count could not read, in words. */
export const ownerOwedUnknownText = (board: MissionBoard): string => {
  const flag = board.headline.ownerOwedUnknown;
  const names = Array.isArray(flag) ? flag.join(", ") : "";
  return `unknown: could not read ${names || "its sources"}`;
};
