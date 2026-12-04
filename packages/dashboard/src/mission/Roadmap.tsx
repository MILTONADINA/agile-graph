import { useState } from "react";
import type { MissionItem } from "../types";
import { formatPercent, missionMatches } from "../view-model";
import { claimFailed, derivedSummary, entityKey, itemState } from "./entities";
import { emptyText } from "./empty";
import { inScope } from "./scope";
import { Bar, Empty, Hit, StateDot, type Level, type ViewProps } from "./parts";

export const EARNING_RULE =
  "An item earns progress only when its evidence resolves to merged work on the main branch (a commit with a Roadmap: trailer) or to specs and tags the main branch shows. A claim alone counts for nothing.";

export const pointsText = (item: Pick<MissionItem, "points">): string | null =>
  typeof item.points === "number" && Number.isFinite(item.points)
    ? `${Math.round(item.points * 10) / 10} pts`
    : null;

/** The one warning an item can carry: it claims more than it has proven. */
export const claimWarning = (item: MissionItem): string | null =>
  claimFailed(item)
    ? `Claimed ${Math.round(item.progress)}% but counted ${Math.round(item.countedProgress)}%${
        item.flags.length > 0 ? `: ${item.flags.join("; ")}` : ""
      }`
    : null;

export function ItemRow({ item, level }: { item: MissionItem; level: Level }) {
  const [open, setOpen] = useState(false);
  const derived = derivedSummary(item);
  const warning = claimWarning(item);
  const pts = pointsText(item);
  const notStarted = itemState(item) === "todo";
  // "No evidence yet" is said once, in the row; the detail does not repeat it.
  const flags = item.evidence
    ? item.flags
    : item.flags.filter((flag) => !/no evidence/i.test(flag));
  return (
    <li
      className={`mission-item bd-line${warning ? " flagged" : ""}${
        notStarted ? " bd-notstarted" : ""
      }`}
    >
      <div className="bd-line-row">
        <button
          type="button"
          className="bd-toggle"
          aria-expanded={open}
          aria-label={`${open ? "Hide" : "Show"} detail of ${item.name}`}
          onClick={() => setOpen(!open)}
        >
          <span aria-hidden="true">{open ? "▾" : "▸"}</span>
        </button>
        <span className="bd-line-name">
          <StateDot state={itemState(item)} /> {item.name}
        </span>
        <span className="bd-line-bar">
          <Bar share={item.countedProgress} label={item.name} decorative />
        </span>
        <b className="bd-line-pct">{formatPercent(item.countedProgress)}</b>
        <span className="bd-line-pts">{pts ?? ""}</span>
        <Hit
          entity={entityKey("item", item.id)}
          className="bd-line-link"
          label={`Evidence of ${item.name}`}
        >
          {item.evidence ?? "no evidence yet"}
        </Hit>
      </div>
      <div className="bd-line-detail" hidden={!open}>
        {item.note && <p className="mission-evidence">{item.note}</p>}
        {derived && (
          <div className="mission-derived">
            {derived.summary} ({derived.label})
            {derived.reasons.length > 0 && (
              <ul>
                {derived.reasons.map((reason) => (
                  <li key={reason}>{reason}</li>
                ))}
              </ul>
            )}
          </div>
        )}
        {warning ? (
          <p className="mission-flag">{warning}</p>
        ) : (
          flags.length > 0 && (
            <p className="mission-evidence">{flags.join("; ")}</p>
          )
        )}
        {level === "developer" && (
          <small>
            id {item.id} · weight {item.weight}
            {pts === null ? " · points: not sent by this engine" : ""}
          </small>
        )}
      </div>
    </li>
  );
}

export function RoadmapView({ board, scope, query, level }: ViewProps) {
  const searching = query.trim() !== "";
  const sections = board.milestones
    .filter(
      (milestone) => !scope.milestone || milestone.id === scope.milestone.id,
    )
    .map((milestone) => {
      const items = milestone.items.filter(
        (item) =>
          inScope(scope.items, item.id) &&
          missionMatches(query, [
            item.name,
            item.id,
            item.evidence,
            item.note,
            milestone.name,
          ]),
      );
      if (items.length === 0) return null;
      const done = items.filter((item) => item.countedProgress >= 100);
      const open = items.filter((item) => item.countedProgress < 100);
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
            {open.map((item) => (
              <ItemRow key={item.id} item={item} level={level} />
            ))}
          </ul>
          {done.length > 0 && (
            <details className="bd-finished" open={searching}>
              <summary>Finished ({done.length})</summary>
              <ul className="mission-list">
                {done.map((item) => (
                  <ItemRow key={item.id} item={item} level={level} />
                ))}
              </ul>
            </details>
          )}
        </section>
      );
    });
  return sections.some(Boolean) ? (
    <>
      <p className="mission-note">{EARNING_RULE}</p>
      {sections}
    </>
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
