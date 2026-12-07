import type { MissionBoard, MissionJob } from "../types";
import { missionTime } from "../view-model";
import { entityKey } from "./entities";
import {
  AUDIT_WORDS,
  agoOf,
  dispositionOf,
  dispositionText,
  duration,
  elapsedSeconds,
  flagWords,
  isLive,
  itemNameIfDifferent,
  jobSentence,
  reviewLine,
  storyOfJob,
  whoText,
} from "./board-model";
import { Hit, type Level } from "./parts";

export const NotSent = ({ what, level }: { what: string; level: Level }) =>
  level === "developer" ? (
    <small className="bd-notsent">{what}: not sent by this engine</small>
  ) : null;

const AUDIT_TONE: Record<string, string> = {
  CLEAN: "good",
  REVIEW: "warn",
  REJECT: "bad",
};

/** The verdict line: the auditor's word beside the lead's decision. */
export function Verdicts({
  board,
  job,
}: {
  board: MissionBoard;
  job: MissionJob;
}) {
  if (isLive(job)) return null;
  const decision = dispositionText(dispositionOf(board, job));
  const verdict = job.verdict;
  return (
    <span className="bd-verdicts">
      {verdict && (
        <span className={`bd-chip bd-tone-${AUDIT_TONE[verdict] ?? "warn"}`}>
          auditor: {AUDIT_WORDS[verdict] ?? verdict.toLowerCase()}
        </span>
      )}
      {(job.flags ?? []).map((flag) => (
        <span
          key={`${flag.code}-${flag.detail}`}
          className="bd-chip bd-tone-warn"
          title={flag.detail}
        >
          {flagWords(flag.code)}
        </span>
      ))}
      {decision !== null && (
        <span
          className={`bd-chip ${decision === "not decided yet" ? "bd-tone-warn" : "bd-tone-good"}`}
        >
          lead: {decision}
        </span>
      )}
    </span>
  );
}

export function ReviewedBy({
  board,
  job,
}: {
  board: MissionBoard;
  job: MissionJob;
}) {
  const story = storyOfJob(board, job);
  const review = reviewLine(board, job, story);
  if (!review) return null;
  return (
    <span className="bd-review">
      reviewed by {review.by}: {review.verdict}
      {review.sameModel && (
        <span className="bd-chip bd-tone-warn">same model as the author</span>
      )}
    </span>
  );
}

export function JobRow({
  board,
  job,
  level,
}: {
  board: MissionBoard;
  job: MissionJob;
  level: Level;
}) {
  const live = isLive(job);
  const now = Date.parse(board.observedAt);
  const story = storyOfJob(board, job);
  const itemName = itemNameIfDifferent(board, job, story);
  const ran = duration(elapsedSeconds(job, now));
  const when = live
    ? `started ${agoOf(board, job.started)} · running ${ran}`
    : `${job.finishedAt ? `finished ${agoOf(board, job.finishedAt)}` : `started ${agoOf(board, job.started)}`} · took ${ran}`;
  return (
    <li className={live ? "mission-job live" : "mission-job"}>
      <Hit entity={entityKey("job", job.id)}>
        <span className="bd-sentence">
          {live && <span className="spinner" aria-hidden="true" />}
          {jobSentence(job)}
        </span>
        <span className="mission-evidence">
          {whoText(job)} · {when}
        </span>
        <Verdicts board={board} job={job} />
        {(story || itemName) && (
          <span className="mission-evidence">
            {story ? `Story: ${story.title}` : ""}
            {story && itemName ? " · " : ""}
            {itemName ? `Roadmap item: ${itemName}` : ""}
          </span>
        )}
        <ReviewedBy board={board} job={job} />
        {level === "developer" && (
          <>
            <small>
              {job.id} · {job.state} · {job.provider} · started{" "}
              {missionTime(job.started)}
            </small>
            {(job.flags ?? []).map((flag) => (
              <small key={`${flag.code}-${flag.detail}`}>
                {flag.code}: {flag.detail}
              </small>
            ))}
            {job.role === undefined && <NotSent what="role" level={level} />}
            {job.summary === undefined && (
              <NotSent what="summary" level={level} />
            )}
          </>
        )}
      </Hit>
    </li>
  );
}
