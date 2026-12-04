import type { LaunchLine as Line, MissionBoard } from "../types";
import { formatPercent, missionMatches } from "../view-model";
import { entityKey } from "./entities";
import { emptyText } from "./empty";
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

type Row = Line["items"][number] | Line["checks"][number];

function Chips({ board, line }: { board: MissionBoard; line: Line }) {
  const known = new Set(board.checks.map((check) => check.id));
  const chip = (kind: "item" | "check", row: Row) => {
    const item = "countedProgress" in row;
    const name = item ? row.name : null;
    const text = item
      ? name === null
        ? `${row.id} · not on the roadmap`
        : `${name} · ${formatPercent(row.countedProgress)}`
      : `${board.checks.find((check) => check.id === row.id)?.title ?? row.id} · ${row.status === "not-set-up" ? "not set up" : row.status}`;
    const linked = item ? name !== null : known.has(row.id);
    return (
      <li key={`${kind}-${row.id}`}>
        {linked ? (
          <Hit
            entity={entityKey(kind, row.id)}
            className={`launch-chip ${row.met ? "met" : "open"}`}
          >
            {text}
          </Hit>
        ) : (
          <span className="launch-chip open">{text}</span>
        )}
      </li>
    );
  };
  const all = [
    ...line.items.map((row) => ["item", row] as const),
    ...line.checks.map((row) => ["check", row] as const),
  ];
  const open = all.filter(([, row]) => !row.met);
  const proven = all.filter(([, row]) => row.met);
  const green = line.checks.filter((row) => row.met).length;
  const titleOf = (id: string) =>
    board.checks.find((check) => check.id === id)?.title ?? id;
  return (
    <div className="launch-groups">
      <p className="launch-counts">
        {line.items.filter((row) => row.met).length} of {line.items.length}{" "}
        {line.items.length === 1 ? "item" : "items"} proven
        {line.checks.length > 0
          ? ` · ${green} of ${line.checks.length} ${line.checks.length === 1 ? "check" : "checks"} green`
          : ""}
      </p>
      {open.length > 0 && (
        <div>
          <b className="launch-group">Open ({open.length})</b>
          <ul className="launch-chips" aria-label="Open items and checks">
            {open.map(([kind, row]) => chip(kind, row))}
          </ul>
        </div>
      )}
      {line.checks.length > 0 && (
        <details className="launch-checks">
          <summary>
            {green} of {line.checks.length}{" "}
            {line.checks.length === 1 ? "check" : "checks"} green
          </summary>
          <ul className="launch-chips" aria-label="Checks">
            {line.checks.map((row) => (
              <li key={row.id}>
                <span className={`launch-chip ${row.met ? "met" : "open"}`}>
                  {titleOf(row.id)} ·{" "}
                  {row.status === "not-set-up"
                    ? "not set up"
                    : row.status === "green"
                      ? "passing"
                      : row.status}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
      {proven.length > 0 && (
        <details className="launch-proven">
          <summary>Proven ({proven.length})</summary>
          <ul className="launch-chips" aria-label="Proven items and checks">
            {proven.map(([kind, row]) => chip(kind, row))}
          </ul>
        </details>
      )}
    </div>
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
              <Chips board={board} line={line} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
