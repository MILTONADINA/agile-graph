import type { LaunchLine as Line, MissionBoard } from "../types";
import { formatPercent, missionMatches } from "../view-model";
import { entityKey } from "./entities";
import { emptyText } from "./empty";
import { LaunchLine } from "./LaunchLine";
import { Empty, Hit, type ViewProps } from "./parts";

export const LAUNCH_EXAMPLE = `{
  "launch": {
    "name": "Toy 1.0",
    "target": "2027-06-01",
    "definition": [
      {
        "id": "core-works",
        "text": "The core flow works end to end",
        "items": ["core-flow"],
        "checks": ["watchdog"]
      }
    ]
  }
}`;

export function LaunchEmpty() {
  return (
    <div className="mission-empty mission-launch-empty">
      <p>
        No launch is defined yet. The roadmap file can carry a{" "}
        <code>launch</code> block: a name, a target date and definition lines,
        each linked to roadmap items and checks. The board then shows the whole
        path to that launch and which conditions are met.
      </p>
      <pre>{LAUNCH_EXAMPLE}</pre>
    </div>
  );
}

function Chips({ board, line }: { board: MissionBoard; line: Line }) {
  const known = new Set(board.checks.map((check) => check.id));
  return (
    <ul className="launch-chips" aria-label="Linked items and checks">
      {line.items.map((row) => (
        <li key={`item-${row.id}`}>
          {row.name === null ? (
            <span className="launch-chip open">
              {row.id} · not on the roadmap
            </span>
          ) : (
            <Hit
              entity={entityKey("item", row.id)}
              className={`launch-chip ${row.met ? "met" : "open"}`}
            >
              {row.name} · {formatPercent(row.countedProgress)}
            </Hit>
          )}
        </li>
      ))}
      {line.checks.map((row) => (
        <li key={`check-${row.id}`}>
          {known.has(row.id) ? (
            <Hit
              entity={entityKey("check", row.id)}
              className={`launch-chip ${row.met ? "met" : "open"}`}
            >
              {row.id} · {row.status}
            </Hit>
          ) : (
            <span className="launch-chip open">
              {row.id} · {row.status}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

/** The definition of done: one card per launch condition. */
export function LaunchView({ board, query }: ViewProps) {
  const launch = board.launch;
  if (!launch) return <LaunchEmpty />;
  const met = launch.definition.filter((line) => line.met).length;
  const lines = launch.definition.filter((line) =>
    missionMatches(query, [line.text, line.detail, line.id]),
  );
  return (
    <>
      <h3 className="mission-sec">
        {met} of {launch.definition.length} conditions met
      </h3>
      <p className="mission-note">
        {launch.name}, target {launch.target}. A condition is met only when
        every linked item is fully proven and every linked check is green.
      </p>
      <LaunchLine board={board} compact />
      {lines.length === 0 ? (
        <Empty>
          {emptyText({
            base: "The roadmap lists no launch condition yet.",
            noun: "launch condition",
            unfiltered: launch.definition.length,
            filters: { query, milestone: false },
          })}
        </Empty>
      ) : (
        <ul className="launch-cards">
          {lines.map((line) => (
            <li
              key={line.id}
              className={`launch-card ${line.met ? "met" : "open"}`}
            >
              <div className="launch-card-head">
                <b className="launch-state">{line.met ? "MET" : "OPEN"}</b>
                <span className="launch-text">{line.text}</span>
              </div>
              <p className="launch-detail">{line.detail}</p>
              <Chips board={board} line={line} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
