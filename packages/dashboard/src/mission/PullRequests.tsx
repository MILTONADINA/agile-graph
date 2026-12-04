import { missionMatches } from "../view-model";
import { entityKey, prState } from "./entities";
import { emptyText } from "./empty";
import { inScope } from "./scope";
import { useState } from "react";
import type { BoardPr } from "../types";
import { Empty, Hit, Observed, type ViewProps } from "./parts";
import {
  behindText,
  prAge,
  prCheckLines,
  prFacts,
  prSubject,
} from "./pr-model";

function PrDetail({ pr }: { pr: BoardPr }) {
  const [open, setOpen] = useState(false);
  const { lines, named } = prCheckLines(pr);
  const behind = behindText(pr);
  return (
    <div className="bd-pr-detail">
      <button
        type="button"
        className="bd-toggle"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <span aria-hidden="true">{open ? "▾" : "▸"}</span>{" "}
        {open ? "Hide" : "Show"} checks of #{pr.number}
      </button>
      <div hidden={!open}>
        {lines.length > 0 ? (
          <ul
            className="bd-pr-checks"
            aria-label={`Required checks of #${pr.number}`}
          >
            {lines.map((line) => (
              <li key={line.name}>
                <span className={`bd-chip bd-tone-${line.tone}`}>
                  {line.state}
                </span>{" "}
                {line.name}
              </li>
            ))}
          </ul>
        ) : (
          <p className="mission-evidence">
            This engine sent no check names for this pull request.
          </p>
        )}
        {!named && (pr.pending ?? 0) > 0 && (
          <p className="mission-evidence">
            {pr.pending} more {pr.pending === 1 ? "check is" : "checks are"}{" "}
            still running.
          </p>
        )}
        {behind && <p className="bd-behind">{behind}</p>}
      </div>
    </div>
  );
}

export function PullRequestsView({ board, scope, query, level }: ViewProps) {
  const prs = board.prs.filter(
    (pr) =>
      inScope(scope.prs, pr.number) &&
      missionMatches(query, [
        String(pr.number),
        pr.title,
        pr.why,
        ...(pr.failing ?? []),
      ]),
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
            const { story, item } = prSubject(board, pr);
            const age = prAge(board, pr);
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
                  {(story || item || age) && (
                    <span className="mission-evidence">
                      {[
                        story ? `Story: ${story.title}` : "",
                        item ? `Roadmap item: ${item.name}` : "",
                        age ?? "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  )}
                  {pr.why && <span className="bd-why">{pr.why}</span>}
                  {pr.actor && (
                    <span className="mission-evidence">
                      Moves next: {pr.actor.text}{" "}
                      <span className="bd-chip">{pr.actor.kind}</span>
                    </span>
                  )}
                  <span className="bd-verdicts">
                    {prFacts(pr).map((fact) => (
                      <span
                        key={fact.text}
                        className={`bd-chip bd-tone-${fact.tone}`}
                      >
                        {fact.text}
                      </span>
                    ))}
                  </span>
                  {level === "developer" && (
                    <>
                      <Observed at={pr.observedAt ?? board.observedAt} />
                      {pr.why === undefined && (
                        <small className="bd-notsent">
                          why and actor: not sent by this engine
                        </small>
                      )}
                    </>
                  )}
                </Hit>
                <PrDetail pr={pr} />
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
