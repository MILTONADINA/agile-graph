import type { EvaluatedStory, StoryStage } from "../types";
import { cellModel } from "./lifecycle-cell-model";
import { Hit } from "./parts";

export { cellModel };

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
      {cell.detail !== null && <span>{cell.detail}</span>}
      {cell.lines.map((line) => (
        <span key={line.label} className="bd-cell-line">
          <span className="bd-cell-label">{line.label}:</span> {line.text}
        </span>
      ))}
      {cell.next && <span className="bd-next-action">{cell.next}</span>}
    </Hit>
  );
}
