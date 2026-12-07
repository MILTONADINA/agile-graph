import type { MissionBoard, MissionJob } from "../types";
import {
  agoOf,
  duration,
  elapsedAgainstLimit,
  itemNameIfDifferent,
  jobSentence,
  storyOfJob,
  whoText,
} from "./board-model";
import { entityKey } from "./entities";
import { Hit, type Level } from "./parts";
import { NotSent } from "./TeamJobs";

/** A running job: how long against its limit, and its last sign of life. */
export function LiveRow({
  board,
  job,
  level,
}: {
  board: MissionBoard;
  job: MissionJob;
  level: Level;
}) {
  const now = Date.parse(board.observedAt);
  const run = elapsedAgainstLimit(job, now);
  const story = storyOfJob(board, job);
  const itemName = itemNameIfDifferent(board, job, story);
  return (
    <li className="mission-job live">
      <Hit entity={entityKey("job", job.id)}>
        <span className="bd-sentence">
          <span className="spinner" aria-hidden="true" />
          {jobSentence(job)}
        </span>
        <span className="mission-evidence">
          {whoText(job)}
          {story ? ` · story: ${story.title}` : ""}
          {itemName ? ` · roadmap item: ${itemName}` : ""}
        </span>
        <span className="bd-elapsed">
          {run.share !== null ? (
            <span
              className="bd-thin"
              role="progressbar"
              aria-label="Time used of the limit"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(run.share)}
            >
              <i
                className={run.share >= 90 ? "late" : undefined}
                style={{ width: `${run.share}%` }}
              />
            </span>
          ) : null}
          <span>
            running {duration(run.elapsed)}
            {run.limit ? ` of ${duration(run.limit)}` : " (no limit set)"}
          </span>
        </span>
        <span className="mission-evidence">
          {job.lastEventAt
            ? `last sign of life ${agoOf(board, job.lastEventAt)}${job.lastNote ? `: ${job.lastNote}` : ""}`
            : level === "developer"
              ? ""
              : "no sign of life recorded yet"}
        </span>
        {job.lastEventAt === undefined && (
          <NotSent what="last event" level={level} />
        )}
      </Hit>
    </li>
  );
}
