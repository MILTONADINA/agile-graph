import type { MissionBoard, MissionNext } from "../types";
import { nextTarget } from "./entities";

export const NEXT_LIMIT = 5;

export interface NextRow {
  id: string;
  title: string;
  why: string;
  who: "agent" | "owner";
  /** Stages or evidence still missing, as plain words. */
  missing: string[];
  points: number | null;
  blockedBy: { key: string; title: string }[];
  kind: string;
  target: string | null;
  ranked: boolean;
  /** The place in the queue: the engine's rank, else the position. */
  rank: number;
  /** Waiting on something unproven: shown set back from the rest. */
  blocked: boolean;
}

export const MISSING_WORDS: Record<string, string> = {
  spec: "a spec",
  build: "the build",
  review: "a review",
  checks: "passing checks",
  merge: "a merge",
  release: "a release",
  evidence: "evidence",
};

/** A title without the verb the older engines put in front of it. */
export const plainTitle = (text: string): string =>
  text.replace(/^(advance|resolve)\s+/i, "");

export function normalizeNext(
  board: MissionBoard,
  entry: MissionNext,
  index: number,
): NextRow {
  const ranked = entry.title !== undefined;
  return {
    id: `${entry.kind}-${entry.key ?? entry.action ?? entry.title ?? index}`,
    title: ranked ? entry.title! : (entry.action ?? "").trim(),
    why: entry.why ?? "",
    who: entry.who === "owner" ? "owner" : "agent",
    missing: (entry.missing ?? []).map((word) => MISSING_WORDS[word] ?? word),
    points:
      typeof entry.points === "number" && Number.isFinite(entry.points)
        ? entry.points
        : null,
    blockedBy: entry.blockedBy ?? [],
    kind: entry.kind,
    target: nextTarget(board, entry),
    ranked,
    rank:
      typeof entry.rank === "number" && Number.isFinite(entry.rank)
        ? entry.rank
        : index + 1,
    blocked: (entry.blockedBy ?? []).length > 0,
  };
}

/** The first rows, or all of them once the reader asks. */
export const visibleNext = (
  rows: NextRow[],
  showAll: boolean,
  limit = NEXT_LIMIT,
): NextRow[] => (showAll ? rows : rows.slice(0, limit));
