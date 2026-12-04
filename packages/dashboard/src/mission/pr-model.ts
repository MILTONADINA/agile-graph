import type { BoardPr, MissionBoard } from "../types";
import { agoOf } from "./board-model";
import { findItem, storiesOf } from "./entities";

export interface PrFact {
  text: string;
  tone: "bad" | "warn" | "good" | "plain";
}

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** Why a pull request is not merged, as short plain facts. */
export function prFacts(pr: BoardPr): PrFact[] {
  const facts: PrFact[] = [];
  const failing = pr.failing ?? [];
  if (failing.length > 0)
    facts.push({ text: `failing: ${failing.join(", ")}`, tone: "bad" });
  if (pr.pending)
    facts.push({
      text: `${plural(pr.pending, "check")} still running`,
      tone: "warn",
    });
  if (pr.behind) facts.push({ text: `${pr.behind} behind main`, tone: "warn" });
  if (pr.findingsOpen)
    facts.push({
      text: plural(pr.findingsOpen, "open review finding"),
      tone: "bad",
    });
  return facts;
}

/** The story and roadmap item a pull request belongs to, by name. */
export function prSubject(board: MissionBoard, pr: BoardPr) {
  const story = storiesOf(board).find(
    (entry) => entry.id === pr.story || entry.pr === pr.number,
  );
  const item = findItem(board, pr.item ?? story?.item)?.item;
  return { story, item };
}

export const prAge = (board: MissionBoard, pr: BoardPr): string | null =>
  pr.createdAt
    ? `open ${agoOf(board, pr.createdAt).replace(" ago", "")}`
    : null;
