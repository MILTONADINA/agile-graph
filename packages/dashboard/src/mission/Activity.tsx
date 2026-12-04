import { missionAgo, missionMatches, missionTime } from "../view-model";
import { activityKey } from "./entities";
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
        <Empty>Nothing is recorded yet.</Empty>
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
