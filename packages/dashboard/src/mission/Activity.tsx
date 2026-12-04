import { useState } from "react";
import { missionAgo, missionMatches, missionTime } from "../view-model";
import {
  ACTIVITY_FILTERS,
  buildActivity,
  byDay,
  filterActivity,
  rowDuration,
  type ActivityFilter,
} from "./activity-model";
import { emptyText } from "./empty";
import { Empty, Hit, Scoped, type ViewProps } from "./parts";

export function ActivityView({ board, scope, query, level }: ViewProps) {
  const [filter, setFilter] = useState<ActivityFilter>("all");
  const all = buildActivity(board.timeline);
  const rows = filterActivity(all, filter).filter((row) =>
    missionMatches(query, [row.kind, row.text, row.hash, row.entry.detail]),
  );
  const now = Date.parse(board.observedAt);
  return (
    <>
      <Scoped name={scope.milestone?.name ?? null} />
      <div className="bd-filter" role="group" aria-label="Show">
        {ACTIVITY_FILTERS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            aria-pressed={filter === entry.id}
            onClick={() => setFilter(entry.id)}
          >
            {entry.label}
          </button>
        ))}
      </div>
      {rows.length === 0 ? (
        <Empty>
          {emptyText({
            base: "Nothing is recorded yet.",
            noun: "entry",
            unfiltered: board.timeline.length,
            filters: { query, milestone: false },
          })}
        </Empty>
      ) : (
        byDay(rows).map(({ day, rows: list }) => (
          <section key={day}>
            <h3 className="mission-sec bd-day">{day}</h3>
            <ul className="mission-feed">
              {list.map((row) => (
                <li key={row.id}>
                  <time dateTime={row.at} title={missionTime(row.at)}>
                    {missionAgo(row.at, now)}
                  </time>
                  <span
                    className={`mission-kind mission-kind-${row.kind}`}
                    aria-hidden="true"
                  />
                  <Hit entity={row.entity}>
                    <span>
                      {row.text}
                      {rowDuration(row) && (
                        <span className="bd-chip">took {rowDuration(row)}</span>
                      )}
                      {row.hash && (
                        <small className="bd-hash"> {row.hash}</small>
                      )}
                    </span>
                  </Hit>
                  {level === "developer" && <small>{row.kind}</small>}
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
    </>
  );
}
