import { useState } from "react";
import type { MissionBoard } from "../types";
import { missionTime } from "../view-model";
import {
  DECISION_LIMIT,
  agoOf,
  decisionActions,
  decisionKey,
  filterDecisions,
  labelOfKey,
} from "./board-model";
import { entityKey } from "./entities";
import { Hit, Observed } from "./parts";

/** What the lead reviewed last, what it owes, and its latest decisions. */
export function LeadPanel({ board }: { board: MissionBoard }) {
  const lead = board.lead;
  const [action, setAction] = useState<string | null>(null);
  if (!lead) return null;
  const review = lead.review;
  const shown = filterDecisions(lead.decisions, action);
  return (
    <section className="bd-lead" aria-label="Lead panel">
      <h3 className="mission-sec">The lead: reviews and decisions</h3>
      <p
        className={review?.overdue ? "bd-review-line bd-bad" : "bd-review-line"}
      >
        {review ? (
          <>
            Last periodic review {agoOf(board, review.at)}
            {review.overdue ? " (overdue)" : ""} · {review.findings.length}{" "}
            {review.findings.length === 1 ? "finding" : "findings"} ·{" "}
            {review.lessonsOwed}{" "}
            {review.lessonsOwed === 1 ? "lesson" : "lessons"} owed
          </>
        ) : (
          <>No periodic review is recorded yet (overdue).</>
        )}
      </p>
      {review && review.findings.length > 0 && (
        <ul className="bd-findings">
          {review.findings.map((finding) => (
            <li key={finding}>{finding}</li>
          ))}
        </ul>
      )}
      {lead.decisions.length === 0 ? (
        <p className="mission-empty">The lead has logged no decision yet.</p>
      ) : (
        <>
          <div className="bd-filter" role="group" aria-label="Decision filter">
            {[null, ...decisionActions(lead.decisions)].map((value) => (
              <button
                key={value ?? "all"}
                type="button"
                aria-pressed={action === value}
                onClick={() => setAction(value)}
              >
                {value ?? "all"}
              </button>
            ))}
          </div>
          <p className="mission-note">
            Latest {Math.min(DECISION_LIMIT, shown.length)} of{" "}
            {lead.decisions.length} decisions
            {action ? ` (${action})` : ""}.
          </p>
          <ul className="mission-list">
            {shown.map((entry) => (
              <li key={decisionKey(entry)} className="mission-item">
                <Hit entity={entityKey("decision", decisionKey(entry))}>
                  <span className="mission-item-head">
                    <span>
                      <b>{entry.action}</b> · {labelOfKey(board, entry.key)}
                    </span>
                    <time dateTime={entry.at} title={missionTime(entry.at)}>
                      {agoOf(board, entry.at)}
                    </time>
                  </span>
                  <span className="mission-evidence">{entry.evidence}</span>
                </Hit>
              </li>
            ))}
          </ul>
        </>
      )}
      <Observed at={board.observedAt} />
    </section>
  );
}
