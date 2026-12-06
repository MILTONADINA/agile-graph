import os from "node:os";
import { redact } from "../policy.js";
import {
  acceptanceReport,
  evaluateChecks,
  inside,
  isLive,
  unaccounted,
} from "./checks.js";
import { evaluateArchitecture } from "./architecture.js";
import { withHistory, sourceStatuses } from "./history.js";
import {
  UNASSIGNED,
  UNLINKED,
  buildGraph,
  evaluateLifecycle,
  evaluateStories,
  finishedAtOf,
} from "./lifecycle.js";
import { evaluateLaunch } from "./launch.js";
import { evaluateRoadmap, round1, weightedScore } from "./roadmap.js";
import {
  evaluateFlow,
  evaluateLead,
  evaluateNext,
  evaluateOwed,
  evaluatePrs,
  evaluateRoles,
  evaluateTimeline,
  isRole,
} from "./board-parts.js";
import type {
  EvaluatedStory,
  Job,
  MissionBoard,
  MissionCheck,
  MissionConfig,
  MissionSnapshot,
  RoleCard,
} from "./types.js";

/** How many answered anomalies the board lists. */
const ANSWERED_HISTORY = 200;

/** How far ahead of the clock an observed time may be before it is not believed. */
export const FUTURE_SKEW_MS = 5 * 60_000;

/** An observed time, or undefined when it is later than now plus a small skew (a worker chose it). */
export function notFuture(
  value: string | null | undefined,
  now: Date,
): string | undefined {
  if (!value) return undefined;
  const at = Date.parse(value);
  return Number.isFinite(at) && at <= now.getTime() + FUTURE_SKEW_MS
    ? value
    : undefined;
}

/** Reject worker-chosen log times before any consumer ranks or ages evidence. */
function trustedLogTimes(
  snapshot: MissionSnapshot,
  now: Date,
): MissionSnapshot {
  const errors = [...snapshot.errors];
  const trusted = (value: string, field: string): boolean => {
    if (notFuture(value, now)) return true;
    errors.push(`${field}: invalid or future timestamp ${value}`);
    return false;
  };
  const jobs = snapshot.jobs.map((entry) => {
    const job = { ...entry };
    const label = `jobs ${job.id}`;
    if (!trusted(job.started, `${label}.started`)) job.started = "";
    if (
      job.lastEventAt !== undefined &&
      !trusted(job.lastEventAt, `${label}.lastEventAt`)
    ) {
      // Keep an explicit unknown heartbeat distinct from legacy logs that never
      // recorded one. Neither an invalid heartbeat nor start proves liveness.
      job.lastEventAt = "";
    }
    const finish = job.finishedAt ?? finishedAtOf(job);
    if (finish !== undefined && !trusted(finish, `${label}.finishedAt`)) {
      delete job.finishedAt;
      // Do not recreate a rejected finish from elapsed time downstream.
      delete job.elapsed_s;
    }
    return job;
  });
  const decisions = snapshot.decisions.filter((entry) =>
    trusted(entry.at, `decisions ${entry.id}.at`),
  );
  const reviews = snapshot.reviews.filter((entry, index) =>
    trusted(entry.at, `reviews ${index}.at`),
  );
  return { ...snapshot, jobs, decisions, reviews, errors };
}

/** A live job as seen from outside: files changing in its worktree, and CPU. */
function observed(job: Job, snapshot: MissionSnapshot, now: Date): Job {
  if (!isLive(job)) return job;
  const seen = snapshot.jobActivity?.[job.id];
  const latest = [
    job.lastEventAt,
    notFuture(seen?.changedAt, now),
    notFuture(seen?.committedAt, now),
  ]
    .filter(
      (value): value is string => !!value && Number.isFinite(Date.parse(value)),
    )
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
  const busy = snapshot.processes.filter((entry) =>
    inside(entry.cwd, job.cwd, snapshot.platform),
  );
  return {
    ...job,
    ...(seen?.failed
      ? { observation: "failed", observationReason: seen.failed }
      : {}),
    ...(latest ? { lastEventAt: latest } : {}),
    ...(busy.length
      ? {
          cpuPercent: round1(
            busy.reduce((sum, entry) => sum + entry.cpuPercent, 0),
          ),
        }
      : {}),
  };
}
function boardFlags(job: Job, stories: EvaluatedStory[]): string[] {
  return [
    ...(job.story && stories.some((entry) => entry.id === job.story)
      ? []
      : [UNLINKED]),
    ...(isRole(job.role) ? [] : [UNASSIGNED]),
  ];
}

/** Redact every string, including keys and derived detail text, at the boundary. */
function sanitize(value: unknown, root: string): unknown {
  const literal = (text: string, from: string, to: string) =>
    from.length > 1 ? text.split(from).join(to) : text;
  const clean = (input: string) =>
    redact(literal(literal(input, root, "[ROOT]"), os.homedir(), "[HOME]"))
      .replace(/\/(?:Users|home)\/[^/\s"']+/g, "[HOME]")
      .replace(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi, "[EMAIL]");
  if (typeof value === "string") return clean(value);
  if (Array.isArray(value)) return value.map((entry) => sanitize(entry, root));
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        clean(key),
        /^(?:password|secret|token|apiKey|privateKey|authorization)$/i.test(key)
          ? "[REDACTED]"
          : sanitize(entry, root),
      ]),
    );
  return value;
}

/** The owner's debt for the header: null, never zero, when a source failed. */
function ownerOwedOf(
  roles: RoleCard[],
  established: number,
): Pick<
  MissionBoard["headline"],
  "ownerOwed" | "ownerOwedUnknown" | "ownerOwedText"
> {
  const unread = roles.find((role) => role.id === "owner")?.incomplete ?? [];
  if (unread.length)
    return {
      ownerOwed: null,
      ownerOwedUnknown: unread,
      ownerOwedText: `unknown: could not read ${unread.join(", ")}`,
    };
  return {
    ownerOwed: established,
    ownerOwedText:
      established === 0
        ? "nothing is owed to the owner"
        : `${established} item${established === 1 ? " is" : "s are"} owed to the owner`,
  };
}

export function evaluate(
  snapshot: MissionSnapshot,
  config: MissionConfig,
  now: Date,
): MissionBoard {
  if (!Number.isFinite(now.getTime()))
    throw new Error("Invalid mission evaluation clock");
  snapshot = trustedLogTimes(snapshot, now);
  const at = snapshot.observedAt;
  const milestones = evaluateRoadmap(snapshot, config.specsDir);
  const items = milestones.flatMap((milestone) => milestone.items);
  const provenShare = weightedScore(items);
  const checks = withHistory(
    evaluateChecks(snapshot, config, now, provenShare),
    snapshot.checkLog,
    snapshot.lessons,
  );
  const launch = evaluateLaunch(snapshot, items, checks, provenShare);
  const stories = evaluateStories(snapshot, config, items);
  const prs = evaluatePrs(snapshot, stories, at);
  const lead = evaluateLead(snapshot, config, checks, now);
  const roles = evaluateRoles(
    snapshot,
    config,
    now,
    stories,
    items,
    checks,
    prs,
    lead,
  );
  const { architecture, problems } = evaluateArchitecture(
    snapshot.architecture,
    items,
    checks,
    roles,
  );
  const missing = config.batchBranch ? unaccounted(snapshot) : [];
  const nextMilestone = milestones
    .filter((milestone) => milestone.score < 100)
    .sort((a, b) => Date.parse(a.target) - Date.parse(b.target))[0];
  const owed = evaluateOwed(snapshot, items, at, config, now);
  const count = (status: MissionCheck["status"]) =>
    checks.filter((check) => check.status === status).length;
  const board: MissionBoard = {
    observedAt: at,
    stories,
    lifecycle: evaluateLifecycle(stories),
    graph: buildGraph(snapshot, milestones, stories, launch, provenShare),
    architecture,
    sources: sourceStatuses(snapshot, config),
    headline: {
      provenShare,
      liveJobs: snapshot.jobs.filter(isLive).length,
      redChecks: count("red"),
      ...ownerOwedOf(roles, owed.length),
      checkCounts: {
        pass: count("green"),
        red: count("red"),
        accepted: count("accepted"),
        notSetUp: count("not-set-up"),
        total: checks.length,
      },
      nextMilestone: nextMilestone
        ? { name: nextMilestone.name, target: nextMilestone.target }
        : null,
      launch: launch ? { name: launch.name, target: launch.target } : null,
      observedAt: at,
    },
    milestones,
    launch,
    lessons: [...snapshot.lessons].sort((a, b) => b.n - a.n).slice(0, 30),
    jobs: snapshot.jobs
      .map((job) => observed(job, snapshot, now))
      .map((job) => ({
        ...job,
        ...(boardFlags(job, stories).length
          ? { boardFlags: boardFlags(job, stories) }
          : {}),
        ...(!isLive(job) && !job.verdict ? { preAudit: true as const } : {}),
        observedAt: job.observedAt ?? at,
      })),
    checks,
    timeline: evaluateTimeline(snapshot, at),
    next: evaluateNext(snapshot, checks, items, stories, missing, at),
    owed,
    roles,
    flow: evaluateFlow(snapshot, now),
    lead,
    scoreHistory: (snapshot.scoreHistory ?? []).slice(-90),
    anomalies: (() => {
      const all = snapshot.anomalies.map((anomaly) => {
        const answer = snapshot.answers.find(
          (entry) => entry.anomaly === anomaly.id,
        );
        return {
          ...anomaly,
          observedAt: anomaly.observedAt ?? at,
          answered: !!answer || !!anomaly.supersededBy,
          ...(answer
            ? { answer: answer.note }
            : anomaly.supersededBy
              ? { answer: `superseded by ${anomaly.supersededBy}` }
              : {}),
        };
      });
      // Every unanswered anomaly stays (the watcher wakes from them); only
      // the answered history is bounded.
      const keep = new Set(
        all.filter((anomaly) => anomaly.answered).slice(-ANSWERED_HISTORY),
      );
      return all.filter((anomaly) => !anomaly.answered || keep.has(anomaly));
    })(),
    pipeline: {
      commits: snapshot.batchCommits,
      unaccounted: missing,
      observedAt: at,
    },
    prs,
    errors: [
      ...snapshot.errors,
      ...problems,
      ...acceptanceReport(config, snapshot.acceptedLog, now).problems,
      ...(snapshot.githubError ? [snapshot.githubError] : []),
    ],
  };
  return sanitize(board, snapshot.projectRoot) as MissionBoard;
}
