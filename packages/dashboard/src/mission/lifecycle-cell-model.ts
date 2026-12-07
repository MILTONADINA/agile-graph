import type { EvaluatedStory, StageState, StoryStage } from "../types";
import { missionAgo } from "../view-model";
import { entityKey, stageKey } from "./entities";

export interface CellLine {
  label: string;
  text: string;
}

export interface CellModel {
  /** Release before merge is not a state at all: the cell is a dash. */
  dash: boolean;
  /** What the cell shows: a re-run alone is never done. */
  state: StageState;
  /** The stage's own sentence; null when labelled lines replace it. */
  detail: string | null;
  /** At most three labelled lines; long text lives in the drawer. */
  lines: CellLine[];
  since: string | null;
  next: string | null;
  /** What the cell opens: the findings or the checks when it is stuck. */
  entity: string;
}

const clip = (text: string, max = 90): string => {
  const one = text.replace(/\s+/g, " ").trim();
  if (one.length <= max) return one;
  const cut = one.slice(0, max - 1);
  const edge = cut.lastIndexOf(" ");
  return `${(edge > 20 ? cut.slice(0, edge) : cut).trimEnd()}…`;
};

const plural = (n: number, one: string, many = `${one}s`) =>
  `${n} ${n === 1 ? one : many}`;

/** True when a verify stage shows both facts: a re-run and a break outcome. */
export const hasBreakFact = (stage: StoryStage): boolean =>
  Boolean(stage.breakCaught?.trim() || stage.breakNotApplicable?.trim());

/**
 * The state the page shows. The engine may say a verify stage is done, but a
 * re-run with no deliberate break is only partial, so it is never green.
 */
export function shownState(stage: StoryStage): StageState {
  if (
    stage.stage === "verify" &&
    stage.state === "done" &&
    !hasBreakFact(stage)
  )
    return "active";
  return stage.state;
}

function reviewLines(story: EvaluatedStory, stage: StoryStage): CellLine[] {
  const lines: CellLine[] = [];
  const independence = story.independence;
  if (independence && independence.reviewers.length > 0) {
    const writer = independence.authors.join(", ") || "unknown";
    lines.push({
      label: "Reviewed by",
      text: `${independence.reviewers.join(", ")} (writer: ${writer})${
        independence.independent ? "" : ", same model"
      }`,
    });
  }
  const rounds = story.reviews ?? [];
  if (rounds.length > 0) {
    const latest = rounds[rounds.length - 1]!;
    lines.push({
      label: "Findings",
      text: `${plural(rounds.length, "round")}, latest: ${
        latest.verdict === "approve" ? "approved" : "changes requested"
      }`,
    });
  }
  const hasVerify = story.stages.some((entry) => entry.stage === "verify");
  if (stage.verification && !hasVerify && lines.length < 3)
    lines.push({
      label: "Verified by lead",
      text: clip(stage.verification.replace(/^verified by lead:\s*/i, "")),
    });
  return lines;
}

function verifyLines(stage: StoryStage): CellLine[] {
  const lines: CellLine[] = [];
  if (stage.state === "todo") return lines;
  const proof = stage.rerun ?? stage.evidence;
  if (proof)
    lines.push({
      label: "Verified by lead",
      text: clip(proof.replace(/^verified by lead:\s*/i, "")),
    });
  if (stage.breakCaught?.trim())
    lines.push({ label: "Break caught", text: clip(stage.breakCaught) });
  else if (stage.breakNotApplicable?.trim())
    lines.push({
      label: "Break not applicable",
      text: clip(stage.breakNotApplicable),
    });
  else if (stage.state === "done" || stage.state === "active")
    lines.push({ label: "Partial", text: "no break shown" });
  return lines;
}

export function cellModel(
  story: EvaluatedStory,
  stage: StoryStage,
  now: number,
): CellModel {
  const merge = story.stages.find((entry) => entry.stage === "merge");
  const stuck = stage.state === "blocked" || stage.state === "waiting";
  const who =
    stage.who === "owner"
      ? "the owner"
      : stage.who === "agent"
        ? "an agent"
        : "";
  const lines =
    stage.stage === "review"
      ? reviewLines(story, stage)
      : stage.stage === "verify"
        ? verifyLines(stage)
        : [];
  const labelled =
    lines.length > 0 &&
    !stuck &&
    (stage.stage === "review" ||
      (stage.stage === "verify" &&
        (stage.state === "done" || stage.state === "active")));
  return {
    dash: stage.stage === "release" && merge?.state !== "done",
    state: shownState(stage),
    detail: labelled ? null : stage.detail,
    lines,
    since: stage.since
      ? missionAgo(stage.since, now).replace(" ago", "")
      : null,
    next:
      stuck && stage.nextAction
        ? `Next: ${stage.nextAction}${who ? ` (${who})` : ""}`
        : null,
    entity:
      stuck && stage.stage === "checks" && story.pr !== undefined
        ? entityKey("pr", story.pr)
        : stageKey(story.id, stage.stage),
  };
}
