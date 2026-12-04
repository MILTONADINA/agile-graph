import os from "node:os";
import { redact } from "../policy.js";
import {
  acceptanceReport,
  evaluateChecks,
  isLive,
  unaccounted,
  undispositioned,
} from "./checks.js";
import { evaluateArchitecture } from "./architecture.js";
import { withHistory, sourceStatuses } from "./history.js";
import {
  UNLINKED,
  buildGraph,
  evaluateLifecycle,
  evaluateStories,
} from "./lifecycle.js";
import { evaluateLaunch } from "./launch.js";
import { evaluateRoadmap, weightedScore } from "./roadmap.js";
import type {
  MissionBoard,
  MissionConfig,
  MissionSnapshot,
  NextAction,
  TimelineEntry,
} from "./types.js";

/** How many answered anomalies the board lists. */
const ANSWERED_HISTORY = 200;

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

export function evaluate(
  snapshot: MissionSnapshot,
  config: MissionConfig,
  now: Date,
): MissionBoard {
  if (!Number.isFinite(now.getTime()))
    throw new Error("Invalid mission evaluation clock");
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
  const { architecture, problems } = evaluateArchitecture(
    snapshot.architecture,
    items,
  );
  const missing = config.batchBranch ? unaccounted(snapshot) : [];
  const pending = undispositioned(snapshot);
  const nextMilestone = milestones
    .filter((milestone) => milestone.score < 100)
    .sort((a, b) => Date.parse(a.target) - Date.parse(b.target))[0];
  const timeline: TimelineEntry[] = [
    ...snapshot.merges,
    ...snapshot.decisions.map((entry) => ({
      kind: "decision",
      at: entry.at,
      detail: `${entry.id}: ${entry.decision}; ${entry.basis}`,
      observedAt: entry.observedAt ?? at,
    })),
    ...snapshot.jobs.flatMap((job) => {
      const started = Date.parse(job.started);
      const about = job.roadmap_item ? ` on “${job.roadmap_item}”` : "";
      const entries = [
        {
          kind: "job-started",
          at: job.started,
          detail: `Job ${job.label} started${about}`,
          observedAt: job.observedAt ?? at,
        },
      ];
      if (
        !isLive(job) &&
        Number.isFinite(started) &&
        typeof job.elapsed_s === "number"
      )
        entries.push({
          kind: "job-finished",
          at: new Date(started + job.elapsed_s * 1000).toISOString(),
          detail: `Job ${job.label} finished: ${job.verdict ?? job.state}${about}`,
          observedAt: job.observedAt ?? at,
        });
      return entries;
    }),
    ...snapshot.dispositions.map((entry) => ({
      kind: "disposition",
      at: entry.at,
      detail: `${entry.disposition} ${entry.id}: ${entry.evidence}`,
      observedAt: entry.observedAt ?? at,
    })),
    ...snapshot.lessons.map((entry) => ({
      kind: "lesson",
      at: entry.at,
      detail: `Lesson ${entry.n}: ${entry.rule}`,
      observedAt: entry.observedAt ?? at,
    })),
    ...Object.entries(snapshot.receipts).map(([name, entry]) => ({
      kind: "receipt",
      at: entry.at,
      detail: `${name}: ${entry.command}; exit ${entry.exit}; ${entry.resultLine}; ${entry.commit}`,
      observedAt: entry.observedAt ?? at,
    })),
  ]
    .filter((entry) => Number.isFinite(Date.parse(entry.at)))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, 40);
  const next: NextAction[] = [
    ...checks
      .filter((check) => check.status === "red")
      .map((check) => ({
        kind: "check",
        action: `Resolve ${check.id}`,
        why: check.detail,
        evidence: check.id,
        observedAt: check.observedAt,
      })),
    ...missing.map((sha) => ({
      kind: "unaccounted",
      action: `Account for commit ${sha}`,
      why: "No ACCEPT job accounts for this batch commit",
      evidence: sha,
      observedAt:
        snapshot.batchCommits.find((entry) => entry.sha === sha)?.observedAt ??
        at,
    })),
    ...pending.map((job) => ({
      kind: "undispositioned",
      action: `Disposition job ${job.id}`,
      why: `Finished job is ${job.state} without a disposition`,
      evidence: job.id,
      observedAt: job.observedAt ?? at,
    })),
    ...items
      .filter((item) => item.countedProgress < 100 && item.weight > 0)
      .sort(
        (a, b) =>
          b.weight * (100 - b.countedProgress) -
          a.weight * (100 - a.countedProgress),
      )
      .map((item) => ({
        kind: "roadmap",
        action: `Advance ${item.name}`,
        why: `Remaining weighted progress ${item.weight * (100 - item.countedProgress)}`,
        evidence: item.evidence ?? "unresolved evidence",
        observedAt: item.observedAt,
      })),
  ];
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
      nextMilestone: nextMilestone
        ? { name: nextMilestone.name, target: nextMilestone.target }
        : null,
      launch: launch ? { name: launch.name, target: launch.target } : null,
      observedAt: at,
    },
    milestones,
    launch,
    lessons: [...snapshot.lessons].sort((a, b) => b.n - a.n).slice(0, 30),
    jobs: snapshot.jobs.map((job) => ({
      ...job,
      ...(job.story && stories.some((entry) => entry.id === job.story)
        ? {}
        : { boardFlags: [UNLINKED] }),
      observedAt: job.observedAt ?? at,
    })),
    checks,
    timeline,
    next,
    owed: snapshot.anomalies
      .filter(
        (anomaly) =>
          anomaly.class === "needs-owner" &&
          !snapshot.answers.some((answer) => answer.anomaly === anomaly.id),
      )
      .map((anomaly) => ({ ...anomaly, observedAt: anomaly.observedAt ?? at })),
    anomalies: (() => {
      const all = snapshot.anomalies.map((anomaly) => {
        const answer = snapshot.answers.find(
          (entry) => entry.anomaly === anomaly.id,
        );
        return {
          ...anomaly,
          observedAt: anomaly.observedAt ?? at,
          answered: !!answer,
          ...(answer ? { answer: answer.note } : {}),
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
    prs: snapshot.prs.map((pr) => ({ ...pr, observedAt: pr.observedAt ?? at })),
    errors: [
      ...snapshot.errors,
      ...problems,
      ...acceptanceReport(config, snapshot.acceptedLog, now).problems,
      ...(snapshot.githubError ? [snapshot.githubError] : []),
    ],
  };
  return sanitize(board, snapshot.projectRoot) as MissionBoard;
}
