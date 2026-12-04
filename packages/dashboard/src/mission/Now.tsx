import { missionMatches } from "../view-model";
import { LIVE, entityKey, nextTarget } from "./entities";
import { emptyText } from "./empty";
import { inScope, nextGroup } from "./scope";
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
  const queued = board.next.filter((entry) =>
    missionMatches(query, [entry.action, entry.why, entry.evidence]),
  );
  const next = queued.filter(
    (entry) => nextGroup(board, scope, entry) === "scoped",
  );
  const projectWide = queued.filter(
    (entry) => nextGroup(board, scope, entry) === "project",
  );
  const owed = board.owed.filter((entry) =>
    missionMatches(query, [entry.what, entry.next, entry.id]),
  );
  const judged = (board.anomalies ?? []).filter((entry) =>
    missionMatches(query, [entry.what, entry.next, entry.id]),
  );
  const unanswered = judged.filter((entry) => !entry.answered);
  const answered = judged.filter((entry) => entry.answered);
  const filters = { query, milestone: scope.milestone !== null };
  const nextItem = (entry: (typeof board.next)[number]) => {
    const target = nextTarget(board, entry);
    const body = (
      <>
        <b>{entry.action}</b>
        <span className="mission-why">{entry.why}</span>
        <span className="mission-evidence">
          {entry.kind} · {entry.evidence} · <Observed at={entry.observedAt} />
        </span>
      </>
    );
    return (
      <li key={`${entry.kind}-${entry.action}`}>
        {target ? <Hit entity={target}>{body}</Hit> : body}
      </li>
    );
  };
  return (
    <>
      <h3 className="mission-sec">Working now ({live.length})</h3>
      {live.length === 0 ? (
        <Empty>
          {emptyText({
            base: "No job is running.",
            noun: "running job",
            unfiltered: board.jobs.filter((job) => LIVE.has(job.state)).length,
            filters,
          })}
        </Empty>
      ) : (
        <ul className="mission-list">
          {live.map((job) => (
            <JobRow key={job.id} board={board} job={job} level={level} />
          ))}
        </ul>
      )}
      <h3 className="mission-sec">Red checks ({red.length})</h3>
      {red.length === 0 ? (
        <Empty>
          {emptyText({
            base: "Every self-evaluation check is green.",
            noun: "red check",
            unfiltered: board.checks.filter((check) => check.status === "red")
              .length,
            filters: { query, milestone: false },
          })}
        </Empty>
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
        <Empty>
          {emptyText({
            base: "Nothing is queued.",
            noun: "queued action",
            unfiltered: board.next.length,
            filters,
          })}
        </Empty>
      ) : (
        <ol className="mission-next">{next.map(nextItem)}</ol>
      )}
      {projectWide.length > 0 && (
        <>
          <h3 className="mission-sec">Project-wide ({projectWide.length})</h3>
          <p className="mission-note">
            These actions belong to no milestone, so the milestone filter does
            not narrow them.
          </p>
          <ol className="mission-next">{projectWide.map(nextItem)}</ol>
        </>
      )}
      {unanswered.length > 0 && (
        <>
          <h3 className="mission-sec">
            Judgement anomalies ({unanswered.length})
          </h3>
          <ul className="mission-list">
            {unanswered.map((entry) => (
              <li
                key={entry.id}
                className={`mission-item flagged${
                  entry.class === "needs-owner" ? " needs-owner" : ""
                }`}
              >
                <Hit entity={entityKey("anomaly", entry.id)}>
                  <span className="mission-item-head">
                    <span>{entry.what}</span>
                    <b>{entry.class ?? entry.id}</b>
                  </span>
                  <span className="mission-evidence">Next: {entry.next}</span>
                </Hit>
              </li>
            ))}
          </ul>
        </>
      )}
      {level === "developer" && answered.length > 0 && (
        <>
          <h3 className="mission-sec">
            Answered anomalies ({answered.length})
          </h3>
          <ul className="mission-list">
            {answered.map((entry) => (
              <li key={entry.id} className="mission-item">
                <Hit entity={entityKey("anomaly", entry.id)}>
                  <span className="mission-item-head">
                    <span>{entry.what}</span>
                    <b>answered</b>
                  </span>
                  {entry.answer && (
                    <span className="mission-evidence">{entry.answer}</span>
                  )}
                </Hit>
              </li>
            ))}
          </ul>
        </>
      )}
      <h3 className="mission-sec">Owed to the owner ({owed.length})</h3>
      {owed.length === 0 ? (
        <Empty>
          {emptyText({
            base: "Nothing is waiting on the owner.",
            noun: "owed item",
            unfiltered: board.owed.length,
            filters: { query, milestone: false },
          })}
        </Empty>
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
