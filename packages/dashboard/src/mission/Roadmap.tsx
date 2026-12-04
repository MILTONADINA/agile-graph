import type { MissionItem } from "../types";
import { formatPercent, missionMatches } from "../view-model";
import { derivedSummary, entityKey, itemState } from "./entities";
import { emptyText } from "./empty";
import { inScope } from "./scope";
import { Bar, Empty, Hit, StateDot, type Level, type ViewProps } from "./parts";

export function ItemRow({ item, level }: { item: MissionItem; level: Level }) {
  const flagged = item.flags.length > 0;
  const derived = derivedSummary(item);
  return (
    <li className={flagged ? "mission-item flagged" : "mission-item"}>
      <Hit entity={entityKey("item", item.id)}>
        <span className="mission-item-head">
          <span>
            <StateDot state={itemState(item)} /> {item.name}
          </span>
          <b>{formatPercent(item.countedProgress)}</b>
        </span>
        <Bar share={item.countedProgress} label={item.name} decorative />
        <span className="mission-evidence">
          {item.evidence ? `Evidence: ${item.evidence}` : "No evidence yet"}
          {item.note ? ` · ${item.note}` : ""}
        </span>
        {derived && (
          <span className="mission-derived">
            {derived.summary} ({derived.label})
            {derived.reasons.length > 0 && (
              <ul>
                {derived.reasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            )}
          </span>
        )}
        {flagged && (
          <span className="mission-flag">
            Claimed {item.progress}% but counted {item.countedProgress}%:{" "}
            {item.flags.join("; ")}
          </span>
        )}
        {flagged && !derived && (
          <span className="mission-hint">
            Evidence must be a commit on the main branch whose message has the
            trailer <code>Roadmap: {item.id}</code>
          </span>
        )}
        {level === "developer" && (
          <small>
            id {item.id} · weight {item.weight}
          </small>
        )}
      </Hit>
    </li>
  );
}

export function RoadmapView({ board, scope, query, level }: ViewProps) {
  const sections = board.milestones
    .filter(
      (milestone) => !scope.milestone || milestone.id === scope.milestone.id,
    )
    .map((milestone) => {
      const items = milestone.items.filter((item) =>
        missionMatches(query, [
          item.name,
          item.id,
          item.evidence,
          item.note,
          milestone.name,
        ]),
      );
      if (items.length === 0) return null;
      const finished = milestone.items.filter(
        (item) => item.countedProgress >= 100,
      ).length;
      return (
        <section key={milestone.id} className="mission-mile">
          <h3 className="mission-sec">
            <Hit entity={entityKey("milestone", milestone.id)}>
              {milestone.name} · {formatPercent(milestone.score)} · {finished}{" "}
              of {milestone.items.length} finished · by {milestone.target}
            </Hit>
          </h3>
          <ul className="mission-list">
            {items
              .filter((item) => inScope(scope.items, item.id))
              .map((item) => (
                <ItemRow key={item.id} item={item} level={level} />
              ))}
          </ul>
        </section>
      );
    });
  return sections.some(Boolean) ? (
    <>{sections}</>
  ) : (
    <Empty>
      {emptyText({
        base: "No item matches.",
        noun: "item",
        unfiltered: board.milestones.reduce(
          (sum, milestone) => sum + milestone.items.length,
          0,
        ),
        filters: { query, milestone: scope.milestone !== null },
      })}
    </Empty>
  );
}
