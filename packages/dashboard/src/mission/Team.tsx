import type { MissionBoard, MissionJob } from "../types";
import { missionMatches, missionTime } from "../view-model";
import {
  LIVE,
  entityKey,
  findItem,
  jobAge,
  jobState,
  jobStatusLabel,
  storiesOf,
} from "./entities";
import { emptyText } from "./empty";
import { inScope } from "./scope";
import { Empty, Hit, Pill, type Level, type ViewProps } from "./parts";

export function jobMatches(job: MissionJob, query: string): boolean {
  return missionMatches(query, [
    job.label,
    job.id,
    job.roadmap_item,
    job.story,
    job.model,
    job.provider,
    job.effort,
    job.state,
    job.verdict,
  ]);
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
  const live = LIVE.has(job.state);
  const story = storiesOf(board).find((entry) => entry.id === job.story);
  const item = findItem(board, story?.item ?? job.roadmap_item)?.item;
  return (
    <li className={live ? "mission-job live" : "mission-job"}>
      <Hit entity={entityKey("job", job.id)}>
        <span className="mission-item-head">
          <span>
            {live && <span className="spinner" aria-hidden="true" />}
            {job.label}
          </span>
          <Pill state={jobState(job)}>{jobStatusLabel(job)}</Pill>
        </span>
        <span className="mission-evidence">
          {job.engine} · {job.provider} {job.model}
          {job.effort ? ` · effort ${job.effort}` : ""}
          {live
            ? ` · running for ${jobAge(job, Date.parse(board.observedAt))}`
            : ""}
        </span>
        <span className="mission-evidence">
          {story ? `builds “${story.title}”` : "no story"}
          {item ? ` · moves “${item.name}”` : " · no roadmap item"}
        </span>
        {(job.flags ?? []).length > 0 && (
          <span className="mission-flag">
            {(job.flags ?? []).length} audit{" "}
            {(job.flags ?? []).length === 1 ? "flag" : "flags"}
          </span>
        )}
        {level === "developer" && (
          <>
            <small>
              {job.id} · {job.state} · started {missionTime(job.started)}
            </small>
            {(job.flags ?? []).map((flag) => (
              <span
                className="mission-flag"
                key={`${flag.code}-${flag.detail}`}
              >
                {flag.code}: {flag.detail}
              </span>
            ))}
          </>
        )}
      </Hit>
    </li>
  );
}

export function TeamView({ board, scope, query, level }: ViewProps) {
  const jobs = board.jobs.filter(
    (job) => inScope(scope.jobs, job.id) && jobMatches(job, query),
  );
  return jobs.length === 0 ? (
    <Empty>
      {emptyText({
        base: "No job is recorded.",
        noun: "job",
        unfiltered: board.jobs.length,
        filters: { query, milestone: scope.milestone !== null },
      })}
    </Empty>
  ) : (
    <ul className="mission-list">
      {jobs.map((job) => (
        <JobRow key={job.id} board={board} job={job} level={level} />
      ))}
    </ul>
  );
}
