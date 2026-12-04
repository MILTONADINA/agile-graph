import type {
  EvaluatedStory,
  LeadDecision,
  MissionBoard,
  MissionJob,
  RoleCard,
  StageState,
} from "../types";
import { missionAgo } from "../view-model";
import { LIVE, allItems, findItem, jobState, storiesOf } from "./entities";

/** The effort levels an engine really has; anything else is not shown. */
const EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);
export const effortLabel = (effort?: string): string | undefined =>
  effort && EFFORTS.has(effort.trim().toLowerCase()) ? effort : undefined;

/** A length of time in the largest unit that reads naturally. */
export function duration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "unknown";
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/** "model · effort", leaving the effort out when it is not a real level. */
export const whoText = (job: { model: string; effort?: string }): string =>
  [job.model, effortLabel(job.effort)].filter(Boolean).join(" · ");

export const isLive = (job: MissionJob): boolean => LIVE.has(job.state);

/** Seconds a job has run, as of the board's own time. */
export function elapsedSeconds(job: MissionJob, now: number): number {
  if (job.elapsed_s !== undefined && Number.isFinite(job.elapsed_s))
    return job.elapsed_s;
  const start = Date.parse(job.started);
  return Number.isFinite(start) ? Math.max(0, (now - start) / 1000) : 0;
}

/** A job's run time against its limit; the share is null without a limit. */
export function elapsedAgainstLimit(
  job: MissionJob,
  now: number,
): { elapsed: number; limit: number | null; share: number | null } {
  const elapsed = elapsedSeconds(job, now);
  const limit =
    job.limitSeconds && job.limitSeconds > 0 ? job.limitSeconds : null;
  return {
    elapsed,
    limit,
    share: limit ? Math.min(100, (elapsed / limit) * 100) : null,
  };
}

export const AUDIT_WORDS: Record<string, string> = {
  CLEAN: "clean",
  REVIEW: "review",
  REJECT: "reject",
};

/** What the engine's mechanical audit found, in plain words. */
export const FLAG_WORDS: Record<string, string> = {
  ENGINE_EXIT: "the engine exited with an error",
  NO_COMMITS: "no commit was made",
  DIRTY_WORKTREE: "uncommitted changes were left behind",
  PROTECTED_PATH: "a protected file was changed",
  BASELINE_CHANGED: "a baseline file was changed",
  ASSERTIONS_REMOVED: "tests lost more checks than they gained",
  SUPPRESSION_ADDED: "a lint or type check was switched off",
  NO_SUMMARY: "no result was written down",
  AUDIT_INCOMPLETE: "the change was too large to audit fully",
};
export const flagWords = (code: string): string =>
  FLAG_WORDS[code] ?? code.toLowerCase().replace(/_/g, " ");

const DISPOSITIONS = new Set(["accept", "fix", "redo", "no-work"]);
export interface Disposition {
  action: string;
  evidence: string;
  at: string;
}

/**
 * The lead's decision on a job, from the lead's decision log. Null means the
 * engine does not send the log, so nothing may be claimed; "undecided" means
 * the log exists and holds no decision on this job.
 */
export function dispositionOf(
  board: MissionBoard,
  job: MissionJob,
): Disposition | "undecided" | null {
  if (!board.lead) return null;
  const found = board.lead.decisions.find(
    (entry) => entry.target === job.id && DISPOSITIONS.has(entry.action),
  );
  return found
    ? { action: found.action, evidence: found.evidence, at: found.at }
    : "undecided";
}

export const dispositionText = (
  value: Disposition | "undecided" | null,
): string | null =>
  value === null
    ? null
    : value === "undecided"
      ? "not decided yet"
      : value.action;

/** The job that reviews a build job, when one is recorded. */
export const reviewJobOf = (
  board: MissionBoard,
  job: MissionJob,
): MissionJob | undefined =>
  board.jobs.find((entry) => entry.reviews === job.id);

export interface ReviewLine {
  job: MissionJob;
  by: string;
  verdict: string;
  sameModel: boolean;
}

/** The review of a build job, its verdict, and whether the author reviewed itself. */
export function reviewLine(
  board: MissionBoard,
  job: MissionJob,
  story?: EvaluatedStory,
): ReviewLine | null {
  const reviewer = reviewJobOf(board, job);
  if (!reviewer) return null;
  const record = story?.reviews?.find((round) => round.job === reviewer.id);
  const verdict = record
    ? record.verdict === "approve"
      ? "approve"
      : "request changes"
    : isLive(reviewer)
      ? "still reviewing"
      : (AUDIT_WORDS[reviewer.verdict ?? ""] ?? "no verdict recorded");
  const independence = story?.independence;
  return {
    job: reviewer,
    by: reviewer.model,
    verdict,
    sameModel: independence
      ? !independence.independent &&
        independence.authors.includes(reviewer.model)
      : reviewer.model === job.model,
  };
}

export const storyOfJob = (board: MissionBoard, job: MissionJob) =>
  storiesOf(board).find(
    (entry) => entry.id === job.story || entry.jobs.includes(job.id),
  );

/** The roadmap item of a job, only when its name differs from its story. */
export function itemNameIfDifferent(
  board: MissionBoard,
  job: MissionJob,
  story?: EvaluatedStory,
): string | undefined {
  const found = findItem(board, story?.item ?? job.roadmap_item)?.item;
  return found && found.name !== story?.title ? found.name : undefined;
}

/** The plain sentence a job row leads with. */
export function jobSentence(job: MissionJob): string {
  const head = job.summary?.trim() || job.label;
  const result = job.resultSummary?.trim();
  return !isLive(job) && result ? `${head}: ${result}` : head;
}

export const jobTime = (job: MissionJob): number =>
  Date.parse(job.finishedAt ?? job.started) || 0;

/** Live jobs first, then newest first. */
export const byNewest = (a: MissionJob, b: MissionJob): number =>
  Number(isLive(b)) - Number(isLive(a)) ||
  (Date.parse(b.started) || 0) - (Date.parse(a.started) || 0);

export interface RoleGroup {
  id: string;
  title: string;
  jobs: MissionJob[];
  today: { jobs: number; seconds: number } | null;
}

/** Jobs grouped by role in the order the board sends the roles. */
export function groupJobsByRole(
  roles: RoleCard[],
  jobs: MissionJob[],
): RoleGroup[] {
  const known = new Set(roles.map((role) => role.id as string));
  const groups: RoleGroup[] = roles.map((role) => ({
    id: role.id,
    title: role.title,
    jobs: jobs.filter((job) => job.role === role.id).sort(byNewest),
    today: role.today,
  }));
  const loose = jobs.filter((job) => !job.role || !known.has(job.role));
  if (loose.length > 0)
    groups.push({
      id: "unassigned",
      title: "Unassigned (older job lines without a role)",
      jobs: loose.sort(byNewest),
      today: null,
    });
  return groups.filter((group) => group.jobs.length > 0);
}

export const DECISION_LIMIT = 8;
/** The newest decisions, optionally of one action. */
export function filterDecisions(
  decisions: LeadDecision[],
  action: string | null,
  limit = DECISION_LIMIT,
): LeadDecision[] {
  return decisions
    .filter((entry) => !action || entry.action === action)
    .slice(0, limit);
}

export const decisionActions = (decisions: LeadDecision[]): string[] => [
  ...new Set(decisions.map((entry) => entry.action)),
];

export const decisionKey = (entry: LeadDecision): string =>
  `${entry.at}~${entry.action}~${entry.target}`;

/** A short human label for any drawer key, without opening it. */
export function labelOfKey(board: MissionBoard, key: string): string {
  const at = key.indexOf(":");
  const kind = key.slice(0, at);
  const id = key.slice(at + 1);
  if (kind === "story")
    return storiesOf(board).find((s) => s.id === id)?.title ?? id;
  if (kind === "job") {
    const job = board.jobs.find((j) => j.id === id);
    return job ? jobSentence(job) : id;
  }
  if (kind === "pr") {
    const pr = board.prs.find((p) => String(p.number) === id);
    return pr ? `#${pr.number} ${pr.title ?? ""}`.trim() : `#${id}`;
  }
  if (kind === "item")
    return allItems(board).find((e) => e.item.id === id)?.item.name ?? id;
  if (kind === "check")
    return board.checks.find((c) => c.id === id)?.title ?? id;
  return id;
}

export const agoOf = (board: MissionBoard, at: string): string =>
  missionAgo(at, Date.parse(board.observedAt));

export const jobTone = (job: MissionJob): StageState => jobState(job);

const sameDay = (iso: string, observedAt: string): boolean => {
  const a = new Date(iso);
  const b = new Date(observedAt);
  return (
    Number.isFinite(a.getTime()) &&
    Number.isFinite(b.getTime()) &&
    a.toDateString() === b.toDateString()
  );
};

/**
 * Finished jobs of today that carry no audit verdict: the audit did not exist
 * when they were recorded. Said once above the list, never on each row.
 */
export const preAuditCount = (
  board: MissionBoard,
  jobs: MissionJob[],
): number =>
  jobs.filter(
    (job) =>
      job.state === "done" &&
      job.verdict === undefined &&
      sameDay(job.finishedAt ?? job.started, board.observedAt),
  ).length;

export const preAuditText = (count: number): string =>
  `${count} ${count === 1 ? "job" : "jobs"} today ${
    count === 1 ? "was" : "were"
  } recorded before the audit existed`;
