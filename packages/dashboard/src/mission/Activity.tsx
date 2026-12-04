import { missionAgo, missionMatches, missionTime } from "../view-model";
import { activityKey } from "./entities";
import { emptyText } from "./empty";
import { Empty, Hit, Scoped, type ViewProps } from "./parts";

export function ActivityView({ board, scope, query, level }: ViewProps) {
  const entries = board.timeline.filter((entry) =>
    missionMatches(query, [entry.kind, entry.detail]),
  );
  const now = Date.parse(board.observedAt);
  return (
    <>
      <Scoped name={scope.milestone?.name ?? null} />
      {entries.length === 0 ? (
        <Empty>
          {emptyText({
            base: "Nothing is recorded yet.",
            noun: "entry",
            unfiltered: board.timeline.length,
            filters: { query, milestone: false },
          })}
        </Empty>
      ) : (
        <ul className="mission-feed">
          {entries.map((entry) => (
            <li key={activityKey(entry)}>
              <time dateTime={entry.at} title={missionTime(entry.at)}>
                {missionAgo(entry.at, now)}
              </time>
              <span
                className={`mission-kind mission-kind-${entry.kind}`}
                aria-hidden="true"
              />
              <Hit entity={activityKey(entry)}>{entry.detail}</Hit>
              {level === "developer" && <small>{entry.kind}</small>}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
