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

export interface PrCheckLine {
  name: string;
  state: string;
  tone: "bad" | "warn" | "good";
}

const checkTone = (state: string): PrCheckLine["tone"] =>
  /fail|error|cancel|timed/i.test(state)
    ? "bad"
    : /success|pass/i.test(state)
      ? "good"
      : "warn";

/** A state in plain words: running, passed or failing. */
export const checkStateWord = (state: string): string =>
  /fail|error|timed/i.test(state)
    ? "failing"
    : /cancel/i.test(state)
      ? "cancelled"
      : /success|pass/i.test(state)
        ? "passed"
        : /pend|progress|queue|wait|running/i.test(state)
          ? "running"
          : state.toLowerCase();

/**
 * The required checks by name. An engine that sends no names gives the
 * failing names it does know, and the rest as counts.
 */
export function prCheckLines(pr: BoardPr): {
  lines: PrCheckLine[];
  named: boolean;
} {
  if (pr.checks && pr.checks.length > 0)
    return {
      named: true,
      lines: pr.checks.map((check) => ({
        name: check.name,
        state: checkStateWord(check.state),
        tone: checkTone(check.state),
      })),
    };
  return {
    named: false,
    lines: (pr.failing ?? []).map((name) => ({
      name,
      state: "failing",
      tone: "bad" as const,
    })),
  };
}

/** How far behind the main branch: null when the engine does not say. */
export const behindText = (pr: BoardPr): string | null =>
  typeof pr.behind !== "number"
    ? null
    : pr.behind > 0
      ? `Behind main by ${pr.behind}`
      : "Up to date with main";
