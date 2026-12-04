import type { EvaluatedStory, StoryStage } from "../types";
import { missionAgo } from "../view-model";
import { entityKey, stageKey } from "./entities";
import { Hit } from "./parts";

export interface CellModel {
  /** Release before merge is not a state at all: the cell is a dash. */
  dash: boolean;
  state: StoryStage["state"];
  detail: string;
  since: string | null;
  next: string | null;
  review: string | null;
  verification: string | null;
  sameModel: boolean;
  /** What the cell opens: the findings or the checks when it is stuck. */
  entity: string;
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
  const independence = story.independence;
  const reviewed =
    stage.stage === "review" && independence && independence.reviewers.length
      ? `reviewed by ${independence.reviewers.join(", ")}, written by ${
          independence.authors.join(", ") || "unknown"
        }`
      : null;
  return {
    dash: stage.stage === "release" && merge?.state !== "done",
    state: stage.state,
    detail: stage.detail,
    since: stage.since
      ? missionAgo(stage.since, now).replace(" ago", "")
      : null,
    next:
      stuck && stage.nextAction
        ? `Next: ${stage.nextAction}${who ? ` (${who})` : ""}`
        : null,
    review: reviewed,
    verification:
      stage.stage === "review" ? (stage.verification ?? null) : null,
    sameModel:
      stage.stage === "review" &&
      Boolean(independence) &&
      !independence!.independent &&
      independence!.reviewers.length > 0,
    entity:
      stuck && stage.stage === "checks" && story.pr !== undefined
        ? entityKey("pr", story.pr)
        : stageKey(story.id, stage.stage),
  };
}

export function LifecycleCell({
  story,
  stage,
  now,
}: {
  story: EvaluatedStory;
  stage: StoryStage;
  now: number;
}) {
  const cell = cellModel(story, stage, now);
  if (cell.dash)
    return (
      <span className="mission-evidence" title="Not until the merge is done">
        —
      </span>
    );
  return (
    <Hit entity={cell.entity} className={`mission-cell st-${cell.state}`}>
      <b>
        {cell.state}
        {cell.since ? ` · ${cell.since}` : ""}
      </b>
      <span>{cell.detail}</span>
      {cell.review && (
        <span>
          {cell.review}
          {cell.sameModel ? " (same model)" : ""}
        </span>
      )}
      {cell.verification && <span>{cell.verification}</span>}
      {cell.next && <span className="bd-next-action">{cell.next}</span>}
    </Hit>
  );
}
