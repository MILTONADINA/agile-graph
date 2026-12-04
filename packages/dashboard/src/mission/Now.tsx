import { missionMatches } from "../view-model";
import { LIVE, entityKey, nextTarget } from "./entities";
import { inScope } from "./scope";
import { Empty, Hit, Observed, type ViewProps } from "./parts";
import { JobRow, jobMatches } from "./Team";
import { CheckRow } from "./SelfCheck";

export function NowView({ board, scope, query, level }: ViewProps) {
  const live = board.jobs.filter(
    (job) =>
      LIVE.has(job.state) &&
      inScope(scope.jobs, job.id) &&
      jobMatches(job, query),
  );
  const red = board.checks.filter(
    (check) =>
      check.status === "red" &&
      missionMatches(query, [check.id, check.title, check.detail]),
  );
  const next = board.next.filter((entry) =>
    missionMatches(query, [entry.action, entry.why, entry.evidence]),
  );
  const owed = board.owed.filter((entry) =>
    missionMatches(query, [entry.what, entry.next, entry.id]),
  );
  return (
    <>
      <h3 className="mission-sec">Working now ({live.length})</h3>
      {live.length === 0 ? (
        <Empty>No job is running.</Empty>
      ) : (
        <ul className="mission-list">
          {live.map((job) => (
            <JobRow key={job.id} board={board} job={job} level={level} />
          ))}
        </ul>
      )}
      <h3 className="mission-sec">Red checks ({red.length})</h3>
      {red.length === 0 ? (
        <Empty>Every self-evaluation check is green.</Empty>
      ) : (
        <ul className="mission-list">
          {red.map((check) => (
            <CheckRow
              key={check.id}
              board={board}
              check={check}
              level={level}
            />
          ))}
        </ul>
      )}
      <h3 className="mission-sec">Next, in order ({next.length})</h3>
      {next.length === 0 ? (
        <Empty>Nothing is queued.</Empty>
      ) : (
        <ol className="mission-next">
          {next.map((entry) => {
            const target = nextTarget(board, entry);
            const body = (
              <>
                <b>{entry.action}</b>
                <span className="mission-why">{entry.why}</span>
                <span className="mission-evidence">
                  {entry.kind} · {entry.evidence} ·{" "}
                  <Observed at={entry.observedAt} />
                </span>
              </>
            );
            return (
              <li key={`${entry.kind}-${entry.action}`}>
                {target ? <Hit entity={target}>{body}</Hit> : body}
              </li>
            );
          })}
        </ol>
      )}
      <h3 className="mission-sec">Owed to the owner ({owed.length})</h3>
      {owed.length === 0 ? (
        <Empty>Nothing is waiting on the owner.</Empty>
      ) : (
        <ul className="mission-list">
          {owed.map((anomaly) => (
            <li key={anomaly.id} className="mission-item flagged">
              <Hit entity={entityKey("owed", anomaly.id)}>
                <span className="mission-item-head">
                  <span>{anomaly.what}</span>
                  <b>{anomaly.id}</b>
                </span>
                <span className="mission-evidence">Next: {anomaly.next}</span>
              </Hit>
            </li>
          ))}
        </ul>
      )}
      {board.errors.length > 0 && (
        <>
          <h3 className="mission-sec">Errors ({board.errors.length})</h3>
          <ul className="mission-list">
            {board.errors.map((error) => (
              <li key={error} className="mission-item flagged">
                {error}
              </li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
