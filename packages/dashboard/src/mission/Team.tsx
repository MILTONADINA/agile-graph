import type { MissionJob } from "../types";
import { missionMatches } from "../view-model";
import {
  duration,
  groupJobsByRole,
  preAuditCount,
  preAuditText,
} from "./board-model";
import { emptyText } from "./empty";
import { inScope } from "./scope";
import { LeadPanel } from "./LeadPanel";
import { Empty, NoData, type ViewProps } from "./parts";
import { FlowTiles, RoleCards } from "./RoleCards";
import { JobRow } from "./TeamJobs";

export { JobRow };

export function jobMatches(job: MissionJob, query: string): boolean {
  return missionMatches(query, [
    job.label,
    job.summary,
    job.resultSummary,
    job.role,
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

export function TeamView({ board, scope, query, level }: ViewProps) {
  const jobs = board.jobs.filter(
    (job) => inScope(scope.jobs, job.id) && jobMatches(job, query),
  );
  const roles = board.roles ?? [];
  const groups = groupJobsByRole(roles, jobs);
  const preAudit = preAuditCount(board, jobs);
  return (
    <div className="mission-stack">
      {roles.length > 0 ? (
        <RoleCards roles={roles} board={board} />
      ) : (
        <NoData what="role" />
      )}
      {board.flow && <FlowTiles flow={board.flow} />}
      <LeadPanel board={board} />
      <h3 className="mission-sec">Jobs ({jobs.length})</h3>
      {preAudit > 0 && <p className="mission-note">{preAuditText(preAudit)}</p>}
      {jobs.length === 0 ? (
        <Empty>
          {emptyText({
            base: "No job is recorded.",
            noun: "job",
            unfiltered: board.jobs.length,
            filters: { query, milestone: scope.milestone !== null },
          })}
        </Empty>
      ) : roles.length === 0 ? (
        <ul className="mission-list">
          {jobs.map((job) => (
            <JobRow key={job.id} board={board} job={job} level={level} />
          ))}
        </ul>
      ) : (
        groups.map((group) => (
          <section key={group.id} className="bd-group">
            <h4 className="bd-group-title">
              {group.title}
              <small>
                {group.jobs.length} {group.jobs.length === 1 ? "job" : "jobs"}
                {group.today
                  ? ` · today: ${group.today.jobs} finished, ${duration(group.today.seconds)} run time`
                  : ""}
              </small>
            </h4>
            <ul className="mission-list">
              {group.jobs.map((job) => (
                <JobRow key={job.id} board={board} job={job} level={level} />
              ))}
            </ul>
          </section>
        ))
      )}
    </div>
  );
}
