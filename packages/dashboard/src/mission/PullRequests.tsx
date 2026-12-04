import { missionMatches } from "../view-model";
import { entityKey, prState } from "./entities";
import { emptyText } from "./empty";
import { inScope } from "./scope";
import { Empty, Hit, Observed, type ViewProps } from "./parts";

export function PullRequestsView({ board, scope, query, level }: ViewProps) {
  const prs = board.prs.filter(
    (pr) =>
      inScope(scope.prs, pr.number) &&
      missionMatches(query, [String(pr.number), pr.title]),
  );
  const commits = (board.pipeline.commits ?? []).filter((commit) =>
    missionMatches(query, [commit.sha, commit.subject]),
  );
  return (
    <>
      {prs.length === 0 ? (
        <Empty>
          {emptyText({
            base: "No open pull request is recorded. If GitHub reads are off in .graph/mission.json, this list stays empty.",
            noun: "open pull request",
            unfiltered: board.prs.length,
            filters: { query, milestone: scope.milestone !== null },
          })}
        </Empty>
      ) : (
        <ul className="mission-list">
          {prs.map((pr) => {
            const summary = prState(pr);
            const tone =
              summary.state === "blocked"
                ? "bad"
                : summary.state === "done"
                  ? "good"
                  : "warn";
            return (
              <li key={pr.number} className="mission-item">
                <Hit entity={entityKey("pr", pr.number)}>
                  <span className="mission-item-head">
                    <span>
                      #{pr.number} {pr.title}
                    </span>
                    <b className={`mission-tone-${tone}`}>
                      {summary.passing} of {summary.total} required checks
                      passed
                      {summary.failing > 0
                        ? `, ${summary.failing} failing`
                        : ""}
                    </b>
                  </span>
                  {level === "developer" && (
                    <Observed at={pr.observedAt ?? board.observedAt} />
                  )}
                </Hit>
              </li>
            );
          })}
        </ul>
      )}
      {commits.length > 0 && (
        <>
          <h3 className="mission-sec">Batch branch ({commits.length})</h3>
          <ul className="mission-list">
            {commits.map((commit) => {
              const loose = board.pipeline.unaccounted.includes(commit.sha);
              return (
                <li
                  key={commit.sha}
                  className={loose ? "mission-item flagged" : "mission-item"}
                >
                  <span className="mission-item-head">
                    <span>{commit.subject}</span>
                    <b>{loose ? "unaccounted" : "accounted"}</b>
                  </span>
                  <small>{commit.sha.slice(0, 10)}</small>
                </li>
              );
            })}
          </ul>
        </>
      )}
    </>
  );
}
