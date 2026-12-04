import { useState } from "react";
import type { MissionBoard } from "../types";
import { formatPercent } from "../view-model";
import { Hit, Observed } from "./parts";
import { NEXT_LIMIT, visibleNext, type NextRow } from "./next-model";

const points = (value: number) =>
  `adds ${formatPercent(value).replace("%", "")} points`;

function NextItem({ row, board }: { row: NextRow; board: MissionBoard }) {
  const body = (
    <>
      <span className="bd-next-head">
        <b>{row.title}</b>
        <span className={`bd-chip ${row.who === "owner" ? "bd-owner" : ""}`}>
          {row.who === "owner" ? "for you, the owner" : "an agent can do this"}
        </span>
      </span>
      {row.why && <span className="mission-why">{row.why}</span>}
      {(row.missing.length > 0 || row.points !== null) && (
        <span className="bd-next-chips">
          {row.missing.map((word) => (
            <span key={word} className="bd-chip">
              needs {word}
            </span>
          ))}
          {row.points !== null && (
            <span className="bd-chip bd-tone-good">{points(row.points)}</span>
          )}
        </span>
      )}
      {!row.ranked && (
        <span className="mission-evidence">
          {row.kind} · <Observed at={board.observedAt} />
        </span>
      )}
    </>
  );
  return (
    <li
      className={
        [
          row.who === "owner" ? "bd-next-owner" : "",
          row.blocked ? "bd-next-blocked" : "",
        ]
          .filter(Boolean)
          .join(" ") || undefined
      }
      value={row.rank}
      data-rank={row.rank}
    >
      {row.target ? <Hit entity={row.target}>{body}</Hit> : body}
      {row.blockedBy.length > 0 && (
        <span className="bd-blocked">
          blocked by{" "}
          {row.blockedBy.map((entry, index) => (
            <span key={entry.key}>
              {index > 0 ? ", " : ""}
              <Hit entity={entry.key} className="bd-inline">
                {entry.title}
              </Hit>
            </span>
          ))}
        </span>
      )}
    </li>
  );
}

/** The top of the queue, with a control to see the rest. */
export function NextList({
  board,
  rows,
}: {
  board: MissionBoard;
  rows: NextRow[];
}) {
  const [all, setAll] = useState(false);
  return (
    <>
      <ol className="mission-next bd-next">
        {visibleNext(rows, all).map((row) => (
          <NextItem key={row.id} row={row} board={board} />
        ))}
      </ol>
      {rows.length > NEXT_LIMIT && (
        <button
          type="button"
          className="bd-more"
          aria-expanded={all}
          onClick={() => setAll(!all)}
        >
          {all ? `Show the top ${NEXT_LIMIT}` : `Show all (${rows.length})`}
        </button>
      )}
    </>
  );
}
