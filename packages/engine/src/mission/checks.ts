import { ago, span } from "./human.js";
import { pathFor } from "./platform.js";
import { round1 } from "./roadmap.js";
import {
  CHECK_IDS,
  type Job,
  type MissionCheck,
  type MissionConfig,
  type MissionSnapshot,
  type ProcessInfo,
  type SourceId,
} from "./types.js";
import {
  MAX_ACCEPT_DAYS,
  NOT_ACCEPTABLE,
  watcherLiveness,
} from "./liveness.js";

export const isLive = (job: Job): boolean =>
  ["starting", "running", "auditing"].includes(job.state);
export function inside(
  cwd: string | undefined,
  root: string | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!cwd || !root) return false;
  // On Windows paths compare case-insensitively and separators are either kind.
  const p = pathFor(platform);
  const relative = p.relative(p.resolve(root), p.resolve(cwd));
  return (
    relative === "" ||
    (!relative.startsWith(`..${p.sep}`) &&
      relative !== ".." &&
      !p.isAbsolute(relative))
  );
}
/** The evidence sources a check reads; if one is unreadable the check cannot pass. */
function dependencies(
  id: MissionCheck["id"],
  config: MissionConfig,
): SourceId[] {
  const logs: SourceId[] = [
    "jobs",
    "dispositions",
    "lessons",
    "answers",
    "anomalies",
    "reviews",
    "decisions",
  ];
  switch (id) {
    case "merge-gap":
      return ["git"];
    case "score-24h":
    case "review-age":
      return ["reviews"];
    case "undispositioned":
      return ["jobs", "dispositions"];
    case "jobs-waiting":
      return ["jobs"];
    case "pipeline":
      return config.batchBranch ? ["git", "jobs", "dispositions"] : [];
    case "green-unmerged":
      return config.github ? ["github", "decisions"] : [];
    case "pr-checks-failing":
      return config.github ? ["github"] : [];
    case "orphans":
    case "quiet-job":
      return ["jobs", "processes"];
    case "roadmap-freshness":
      return ["roadmap", "git"];
    case "fix-ratio":
      return ["dispositions"];
    case "disk":
      return ["disk"];
    case "cpu-idle":
      return ["cpu"];
    case "watchdog":
    case "judgement":
      return [];
    case "unanswered-anomalies":
      return ["anomalies", "answers"];
    case "malformed-log":
      return logs;
    case "owner-items-aging":
      return ["anomalies", "answers"];
  }
}

/** A finished job's own directory counts, unless it is the project root or above it. */
const ownsOrphans = (
  job: Job,
  root: string,
  platform: NodeJS.Platform = process.platform,
): boolean => !!job.cwd && !inside(root, job.cwd, platform);

/** Pull requests held by a plain decision: a decision line with `holdsPr` and no stacking kind. */
export function plainHolds(snapshot: MissionSnapshot): Set<number> {
  return new Set(
    snapshot.decisions
      .filter(
        (entry) =>
          entry.holdsPr !== undefined &&
          entry.kind !== "hold" &&
          entry.kind !== "hold-release",
      )
      .map((entry) => entry.holdsPr!),
  );
}
/**
 * Pull requests stacked under another: the newest hold line of a PR wins, a
 * release line ends it, and it counts only while the PR it is held under is
 * still open. Once that one is merged or closed nothing is excluded.
 */
export function stackHolds(
  snapshot: MissionSnapshot,
): Map<number, { under: number; reason: string }> {
  const holds = new Map<number, { under: number; reason: string }>();
  for (const entry of snapshot.decisions) {
    if (entry.holdsPr === undefined) continue;
    if (entry.kind === "hold-release") holds.delete(entry.holdsPr);
    else if (entry.kind === "hold" && entry.under !== undefined)
      holds.set(entry.holdsPr, {
        under: entry.under,
        reason: entry.reason ?? entry.basis,
      });
  }
  for (const [number, hold] of holds)
    if (!snapshot.prs.some((pr) => pr.number === hold.under))
      holds.delete(number);
  return holds;
}

export function undispositioned(snapshot: MissionSnapshot): Job[] {
  return snapshot.jobs.filter(
    (job) =>
      !isLive(job) &&
      !snapshot.dispositions.some((entry) => entry.id === job.id),
  );
}
export function unaccounted(snapshot: MissionSnapshot): string[] {
  const accepted = new Set(
    snapshot.dispositions
      .filter((entry) => entry.disposition === "ACCEPT")
      .map((entry) => entry.id),
  );
  const commits = new Set(
    snapshot.jobs
      .filter((job) => accepted.has(job.id))
      .flatMap((job) =>
        (job.commits ?? []).map((commit) => commit.split(/\s+/)[0]!),
      ),
  );
  return snapshot.batchCommits
    .filter((entry) => !commits.has(entry.sha))
    .map((entry) => entry.sha);
}

export function localDay(now: Date): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}
export function validDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T12:00:00Z`);
  return (
    Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value
  );
}

const DAY_MS = 86_400_000;

/** Why an acceptance cannot count, or null when it can. Applied wherever one is read. */
function acceptanceProblem(
  entry: { check: string; reason: string; until: string; at?: string },
  now: Date,
): string | null {
  if (NOT_ACCEPTABLE.includes(entry.check))
    return `the ${entry.check} check cannot be accepted`;
  if (!entry.reason.trim()) return "the reason is empty";
  if (!validDay(entry.until)) return "until is not a date, YYYY-MM-DD";
  const made = entry.at === undefined ? NaN : Date.parse(entry.at);
  if (!Number.isFinite(made)) return "it has no valid at timestamp";
  if (made > now.getTime() + DAY_MS) return "at is more than a day ahead";
  const span =
    Date.parse(`${entry.until}T00:00:00Z`) -
    Date.parse(`${localDay(new Date(made))}T00:00:00Z`);
  if (span > MAX_ACCEPT_DAYS * DAY_MS)
    return `until is more than ${MAX_ACCEPT_DAYS} days after at`;
  return null;
}

/**
 * The acceptances that count, from the config and `accepted.jsonl`, and a
 * line for each one that does not. Invalid entries are ignored, never honoured.
 */
export function acceptanceReport(
  config: Pick<MissionConfig, "accepted">,
  logged: MissionSnapshot["acceptedLog"],
  now: Date,
): {
  valid: { check: string; reason: string; until: string }[];
  problems: string[];
} {
  const valid: { check: string; reason: string; until: string }[] = [];
  const problems: string[] = [];
  for (const entry of [...config.accepted, ...logged]) {
    const problem = acceptanceProblem(entry, now);
    if (problem)
      problems.push(`acceptance for ${entry.check} is invalid: ${problem}`);
    else valid.push(entry);
  }
  return { valid, problems };
}

/** Each check in plain words: what it measures, and why it matters. */
export const CHECK_TEXT: Record<MissionCheck["id"], [string, string]> = {
  "merge-gap": [
    "Time since the last merge",
    "Progress moves only on merges. A long gap means work is piling up unmerged.",
  ],
  "score-24h": [
    "Progress gained in 24 hours",
    "Progress is measured in proven roadmap points, not in jobs run.",
  ],
  undispositioned: [
    "Finished jobs without a decision",
    "Every finished job needs ACCEPT, FIX, REDO or NO-WORK, with evidence.",
  ],
  "jobs-waiting": [
    "Jobs running too long",
    "A job far past its usual time is probably stuck.",
  ],
  pipeline: [
    "Batch size and unaccounted commits",
    "Every commit in a batch must come from an accepted job.",
  ],
  "green-unmerged": [
    "Green pull requests not merged",
    "Accepted work that sits unmerged goes stale and blocks what follows.",
  ],
  orphans: [
    "Processes left by finished jobs",
    "A process that belongs to no live job wastes the machine and can corrupt later runs.",
  ],
  "roadmap-freshness": [
    "Roadmap updated since the last merge",
    "After a merge the roadmap must be updated, or the bars show old progress.",
  ],
  "fix-ratio": [
    "Share of jobs sent back",
    "A high share of FIX and REDO means tasks are too large or too vague.",
  ],
  "review-age": [
    "Time since the last orchestrator review",
    "The orchestrator walks every section on a schedule and records what it found.",
  ],
  disk: [
    "Free disk space",
    "Builds and test runs fail in confusing ways when the disk is nearly full.",
  ],
  "cpu-idle": [
    "CPU headroom",
    "Tests time out and give false failures when the machine has no headroom.",
  ],
  "quiet-job": [
    "Running jobs that went silent",
    "A job with no output and no CPU is waiting on something that will not come.",
  ],
  judgement: [
    "Judgement agent has run recently",
    "The judgement agent cross-checks the records; when it is configured and silent, nobody is checking the numbers.",
  ],
  watchdog: [
    "Watchdog is running",
    "The watchdog wakes the orchestrator when a check turns red. Without it, red checks go unseen.",
  ],
  "unanswered-anomalies": [
    "Anomalies without an answer",
    "Each anomaly the judgement agent reports is answered by acting or by recording why not.",
  ],
  "pr-checks-failing": [
    "Pull requests with a failing check",
    "A failing required check blocks a merge until someone fixes it.",
  ],
  "owner-items-aging": [
    "Items waiting on the owner for too long",
    "A note only the owner can answer that sits unseen for days blocks work; the owner records that it was seen with `mission owed --ack`.",
  ],
  "malformed-log": [
    "Evidence lines that could not be read",
    "A skipped line is evidence the board did not count.",
  ],
};

/** Sources outside the project: when one fails, the check says nothing about the work. */
export const EXTERNAL_SOURCES: readonly SourceId[] = [
  "github",
  "processes",
  "cpu",
  "disk",
];
const FAILING_CHECK =
  /^(?:FAILURE|FAILED|FAIL|ERROR|CANCELLED|TIMED_OUT|ACTION_REQUIRED|STARTUP_FAILURE)$/i;
const gigabytes = (bytes: number) => `${Math.round(bytes / 1e9)} GB`;
const share = (part: number, whole: number) =>
  whole > 0 ? `${((part / whole) * 100).toFixed(1)}%` : "an unknown share";

/** How far ahead of the board's clock a recorded time may be. */
export const MAX_CLOCK_AHEAD_MS = 5 * 60_000;
export function evaluateChecks(
  snapshot: MissionSnapshot,
  config: MissionConfig,
  now: Date,
  score: number,
): MissionCheck[] {
  const platform = snapshot.platform ?? process.platform;
  // A stamp further ahead than a small clock difference is not a valid age:
  // it is NaN, so a check that needs recent evidence cannot pass on it.
  const age = (at: string | null) => {
    if (at === null) return Infinity;
    const ms = now.getTime() - Date.parse(at);
    return ms < -MAX_CLOCK_AHEAD_MS ? NaN : ms;
  };
  const hours = 60 * 60 * 1000;
  const pending = undispositioned(snapshot);
  const missing = config.batchBranch ? unaccounted(snapshot) : [];
  const oldReview = [...snapshot.reviews]
    .filter(
      (review) => age(review.at) >= 24 * hours && Number.isFinite(review.score),
    )
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))[0];
  const newestReview = [...snapshot.reviews].sort(
    (a, b) => Date.parse(b.at) - Date.parse(a.at),
  )[0];
  const waiting = snapshot.jobs.filter(
    (job) =>
      isLive(job) &&
      (age(job.started) > config.checks["jobs-waiting"].maxMinutes * 60000 ||
        !Number.isFinite(age(job.started))),
  );
  const held = plainHolds(snapshot);
  const stacked = stackHolds(snapshot);
  const greenPrs = snapshot.prs.filter(
    (pr) =>
      !held.has(pr.number) &&
      !stacked.has(pr.number) &&
      pr.requiredChecks.length > 0 &&
      pr.requiredChecks.every((check) =>
        /^(?:SUCCESS|PASSED|PASS)$/i.test(check.state),
      ) &&
      pr.requiredChecks.every(
        (check) =>
          age(check.completedAt) >
          config.checks["green-unmerged"].maxHours * hours,
      ),
  );
  const failingPrs = snapshot.prs.flatMap((pr) => {
    if (stacked.has(pr.number)) return [];
    const names = pr.requiredChecks
      .filter((check) => FAILING_CHECK.test(check.state))
      .map((check) => check.name ?? "unnamed check");
    return names.length ? [{ number: pr.number, names }] : [];
  });
  // A process that is, or descends from, a live job's own process or sits in
  // a live job's folder belongs to that job and is never an orphan.
  const liveJobs = snapshot.jobs.filter(
    (job) =>
      isLive(job) &&
      !job.timeLimited &&
      (job.pid !== undefined ||
        ownsOrphans(job, snapshot.projectRoot, platform)),
  );
  const byPid = new Map(snapshot.processes.map((entry) => [entry.pid, entry]));
  const belongsToLiveJob = (start: ProcessInfo): boolean => {
    const seen = new Set<number>();
    for (
      let current: ProcessInfo | undefined = start;
      current && !seen.has(current.pid);
      current = current.ppid === undefined ? undefined : byPid.get(current.ppid)
    ) {
      seen.add(current.pid);
      const here = current;
      if (
        liveJobs.some(
          (job) =>
            (job.pid !== undefined && job.pid === here.pid) ||
            (ownsOrphans(job, snapshot.projectRoot, platform) &&
              inside(here.cwd, job.cwd, platform)),
        )
      )
        return true;
    }
    return false;
  };
  const orphaned = snapshot.processes.filter(
    (process) =>
      snapshot.jobs.some(
        (job) =>
          (!isLive(job) || job.timeLimited) &&
          ownsOrphans(job, snapshot.projectRoot, platform) &&
          inside(process.cwd, job.cwd, platform),
      ) && !belongsToLiveJob(process),
  );
  const watching = watcherLiveness(
    snapshot.watcher,
    snapshot.projectRoot,
    now,
    !!config.judgement,
  );
  const accepted = acceptanceReport(config, snapshot.acceptedLog, now).valid;
  const lastJudgement = snapshot.judgementLog.at(-1);
  const judgementAge = lastJudgement ? age(lastJudgement.at) : Infinity;
  const recent = snapshot.dispositions.filter(
    (entry) => age(entry.at) >= 0 && age(entry.at) <= 7 * 24 * hours,
  );
  const fixShare = recent.length
    ? recent.filter(
        (entry) => entry.disposition === "FIX" || entry.disposition === "REDO",
      ).length / recent.length
    : 0;
  const unobservable = snapshot.jobs.flatMap((job) => {
    const failed = snapshot.jobActivity?.[job.id]?.failed;
    return (job.state === "running" || job.state === "starting") && failed
      ? [{ job, reason: failed }]
      : [];
  });
  // A live job is quiet only when ALL of its signs of life are older than the
  // threshold: its last heartbeat, the newest change in its folder (files, or
  // a commit on its HEAD) and CPU in processes working inside it.
  const quietLimit = config.checks["quiet-job"].quietMinutes * 60_000;
  const signs = (job: Job) => {
    const seen = snapshot.jobActivity?.[job.id];
    const heartbeat = Date.parse(job.lastEventAt ?? "");
    // Older lines have no heartbeat time: use the idle time they reported,
    // else the start.
    const beat = Number.isFinite(heartbeat)
      ? heartbeat
      : job.idle_s !== undefined
        ? now.getTime() - job.idle_s * 1000
        : seen
          ? Date.parse(job.started)
          : now.getTime(); // an older line with no heartbeat and nothing observed: no evidence of silence
    const change = Math.max(
      seen?.changedAt ? Date.parse(seen.changedAt) : -Infinity,
      seen?.committedAt ? Date.parse(seen.committedAt) : -Infinity,
    );
    const cpu = snapshot.processes.some(
      (process) =>
        inside(process.cwd, job.cwd, platform) && process.cpuPercent > 0,
    );
    const newest = Math.max(beat, change);
    return {
      beat,
      change,
      cpu,
      quiet: cpu
        ? false
        : !Number.isFinite(newest) || now.getTime() - newest >= quietLimit,
    };
  };
  const quiet = snapshot.jobs.filter((job) => {
    if (job.state !== "running" && job.state !== "starting") return false;
    // A folder that cannot be observed is red whatever the heartbeats say.
    if (snapshot.jobActivity?.[job.id]?.failed) return true;
    return signs(job).quiet;
  });
  const quietWords = (job: Job): string => {
    const sign = signs(job);
    const since = (at: number) => span(now.getTime() - at);
    return `job ${job.id}: ${
      Number.isFinite(sign.beat)
        ? `no heartbeat for ${since(sign.beat)}`
        : "no heartbeat"
    }, ${
      Number.isFinite(sign.change)
        ? `no file change for ${since(sign.change)}`
        : "no file change seen"
    }, no process`;
  };
  const open = snapshot.anomalies.filter(
    (anomaly) =>
      !anomaly.supersededBy &&
      !snapshot.answers.some((answer) => answer.anomaly === anomaly.id),
  );
  // Only the orchestrator can answer its own class; the owner's are listed.
  const unanswered = open.filter((anomaly) => anomaly.class === "orchestrator");
  const agingLimit = config.checks["owner-items-aging"].maxDays * 24 * hours;
  const aging = open
    .filter(
      (anomaly) =>
        anomaly.class === "needs-owner" &&
        !snapshot.acks?.some((entry) => entry.anomaly === anomaly.id) &&
        age(anomaly.at) > agingLimit,
    )
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  const outcomes: Record<MissionCheck["id"], [boolean, string]> = {
    "merge-gap": [
      age(snapshot.lastCommitAt) >
        config.checks["merge-gap"].maxHours * hours ||
        !Number.isFinite(age(snapshot.lastCommitAt)),
      snapshot.lastCommitAt
        ? `last commit on ${config.mainBranch} was ${span(age(snapshot.lastCommitAt))} ago; limit ${config.checks["merge-gap"].maxHours} h`
        : `no commit found on ${config.mainBranch}`,
    ],
    "score-24h": [
      !!oldReview &&
        score - oldReview.score! < config.checks["score-24h"].minGain,
      oldReview
        ? `score gain ${round1(score - oldReview.score!)} since the review ${ago(oldReview.at, now)}`
        : "no 24h-old review; the review log was read",
    ],
    undispositioned: [
      pending.length > config.undispositionedAllowance,
      `${pending.length} undispositioned jobs: ${pending.map((job) => job.id).join(", ") || "none"}`,
    ],
    "jobs-waiting": [
      waiting.length > 0,
      `jobs waiting: ${waiting.map((job) => job.id).join(", ") || "none"}`,
    ],
    pipeline: [
      !!config.batchBranch &&
        (missing.length > 0 ||
          snapshot.batchCommits.length > config.checks.pipeline.maxCommits),
      config.batchBranch
        ? `${snapshot.batchCommits.length} batch commits; unaccounted: ${missing.join(", ") || "none"}`
        : "batch pipeline off",
    ],
    "green-unmerged": [
      config.github && (!!snapshot.githubError || greenPrs.length > 0),
      !config.github
        ? "github off"
        : (snapshot.githubError ??
          `green unmerged PRs: ${greenPrs.map((pr) => pr.number).join(", ") || "none"}`),
    ],
    "pr-checks-failing": [
      failingPrs.length > 0,
      failingPrs.length
        ? failingPrs
            .map((pr) => `#${pr.number}: ${pr.names.join("; ")}`)
            .join(", ")
        : "no open pull request has a failing required check",
    ],
    orphans: [
      orphaned.length > 0,
      orphaned.length
        ? `${orphaned.length} process${orphaned.length === 1 ? "" : "es"} left by finished jobs: ${orphaned
            .slice(0, 8)
            .map(
              (process) =>
                `${process.command}${
                  process.ageSeconds !== undefined || process.cwd
                    ? ` (${[
                        process.ageSeconds !== undefined
                          ? `running ${span(process.ageSeconds * 1000)}`
                          : undefined,
                        process.cwd ? `in ${process.cwd}` : undefined,
                      ]
                        .filter(Boolean)
                        .join(", ")})`
                    : ""
                }`,
            )
            .join(
              "; ",
            )}${orphaned.length > 8 ? `; and ${orphaned.length - 8} more` : ""}`
        : "no process is left behind by a finished job",
    ],
    "roadmap-freshness": [
      !snapshot.roadmap ||
        !Number.isFinite(Date.parse(snapshot.roadmap.updated)) ||
        (!!snapshot.lastCommitAt &&
          Date.parse(snapshot.roadmap.updated) <
            Date.parse(snapshot.lastCommitAt)),
      snapshot.roadmap
        ? `roadmap updated ${ago(snapshot.roadmap.updated, now)}, last merge ${snapshot.lastCommitAt ? ago(snapshot.lastCommitAt, now) : "not found"}`
        : "no roadmap file",
    ],
    "fix-ratio": [
      recent.length >= 4 && fixShare > config.checks["fix-ratio"].maxShare,
      `FIX/REDO share ${round1(fixShare * 100)}% across ${recent.length} dispositions in 7 days`,
    ],
    "review-age": [
      !newestReview ||
        !Number.isFinite(age(newestReview.at)) ||
        age(newestReview.at) > config.checks["review-age"].maxHours * hours,
      newestReview
        ? `last orchestrator review was ${span(age(newestReview.at))} ago; limit ${config.checks["review-age"].maxHours} h`
        : `no orchestrator review is recorded; limit ${config.checks["review-age"].maxHours} h`,
    ],
    disk: [
      snapshot.disk.totalBytes <= 0 ||
        !Number.isFinite(snapshot.disk.freeBytes / snapshot.disk.totalBytes) ||
        snapshot.disk.freeBytes / snapshot.disk.totalBytes <
          config.checks.disk.minFreeShare,
      `${share(snapshot.disk.freeBytes, snapshot.disk.totalBytes)} of the disk is free (${gigabytes(snapshot.disk.freeBytes)} of ${gigabytes(snapshot.disk.totalBytes)}); minimum ${Math.round(config.checks.disk.minFreeShare * 100)}%`,
    ],
    "cpu-idle": [
      !Number.isFinite(snapshot.cpuIdlePercent) ||
        snapshot.cpuIdlePercent < config.checks["cpu-idle"].minIdlePercent,
      `CPU is ${round1(snapshot.cpuIdlePercent)}% idle; minimum ${config.checks["cpu-idle"].minIdlePercent}%`,
    ],
    "quiet-job": [
      quiet.length > 0,
      [
        ...unobservable.map(
          ({ job, reason }) => `cannot observe job ${job.id}: ${reason}`,
        ),
        ...(quiet.some(
          (job) => !unobservable.some((entry) => entry.job.id === job.id),
        )
          ? quiet
              .filter(
                (job) => !unobservable.some((entry) => entry.job.id === job.id),
              )
              .map(quietWords)
          : []),
      ].join("; ") || "quiet jobs without CPU: none",
    ],
    watchdog: [
      !watching.live,
      watching.live
        ? `watcher running (pid ${watching.pid}, last poll ${span(watching.ageMs)} ago)`
        : watching.reason === "missing"
          ? "no watcher is running; start `graph-engine mission watch` as a background task"
          : watching.reason === "stale-heartbeat"
            ? `watcher heartbeat is stale (last poll ${span(watching.ageMs)} ago)`
            : `watcher answered with unusable state (${watching.reason})`,
    ],
    judgement: judgementOutcome(config, lastJudgement, judgementAge),
    "unanswered-anomalies": [
      unanswered.length > 0,
      `${unanswered.length} anomalies need an answer`,
    ],
    "owner-items-aging": [
      aging.length > 0,
      aging.length
        ? `${aging.length} note${aging.length === 1 ? "" : "s"} for the owner ${aging.length === 1 ? "has" : "have"} waited more than ${config.checks["owner-items-aging"].maxDays} days with no acknowledgement: ${aging
            .slice(0, 5)
            .map((anomaly) => `${anomaly.id} (raised ${ago(anomaly.at, now)})`)
            .join(", ")}`
        : `no note for the owner has waited more than ${config.checks["owner-items-aging"].maxDays} days unseen`,
    ],
    "malformed-log": [
      snapshot.malformedLines > 0,
      `${snapshot.malformedLines} malformed log lines`,
    ],
  };
  // What is wrong when a check is red, in a few plain words (at most 80
  // characters, no timestamps), for headers that name red checks.
  const wrong: Record<MissionCheck["id"], string> = {
    "merge-gap": "no merge on the main branch for too long",
    "score-24h": "progress did not move in 24 hours",
    undispositioned: `${pending.length} finished jobs have no decision`,
    "jobs-waiting": `${waiting.length} jobs have run too long`,
    pipeline: "commits in the batch no accepted job accounts for",
    "green-unmerged": `${greenPrs.length} green pull requests are not merged`,
    "pr-checks-failing": failingPrs[0]
      ? `#${failingPrs[0].number}: ${failingPrs[0].names[0]} failing${failingPrs.length > 1 ? ` (+${failingPrs.length - 1} more)` : ""}`
      : "a pull request has a failing check",
    orphans: `${orphaned.length} processes left by finished jobs`,
    "roadmap-freshness": "the roadmap is older than the last merge",
    "fix-ratio": "too many jobs were sent back",
    "review-age": "no recent orchestrator review",
    disk: "the disk is nearly full",
    "cpu-idle": "the machine has no CPU headroom",
    "quiet-job": "a running job has gone silent",
    watchdog: watching.live
      ? "no watcher is running"
      : watching.reason === "stale-heartbeat"
        ? "the watcher stopped polling"
        : "no watcher is running",
    judgement: "the judgement agent is not running well",
    "unanswered-anomalies": `${unanswered.length} anomalies need an answer`,
    "owner-items-aging": `${aging.length} notes have waited on the owner too long`,
    "malformed-log": `${snapshot.malformedLines} log lines could not be read`,
  };
  const notSetUp: Partial<Record<MissionCheck["id"], string>> = {
    ...(snapshot.processesUnavailable
      ? {
          orphans: snapshot.processesUnavailable,
          "quiet-job": snapshot.processesUnavailable,
        }
      : {}),
    ...(oldReview
      ? {}
      : {
          "score-24h":
            "no review is 24 hours old yet, so there is no gain to measure",
        }),
    ...(config.batchBranch
      ? {}
      : { pipeline: "no batch branch is configured" }),
    ...(config.github
      ? {}
      : {
          "green-unmerged": "GitHub reads are off",
          "pr-checks-failing": "GitHub reads are off",
        }),
    ...(config.judgement
      ? {}
      : { judgement: "no judgement command is configured" }),
  };
  const failed = new Set<SourceId>(snapshot.failedSources);
  const absent = new Set<SourceId>(snapshot.missingSources);
  return CHECK_IDS.map((id) => {
    const deps = dependencies(id, config);
    const down = deps.filter((source) => failed.has(source));
    const gone = deps.filter((source) => absent.has(source));
    const unset = down.length || gone.length ? undefined : notSetUp[id];
    // A missing or failed internal source is a reason of its own: a check is
    // external only when EVERY reason it is red is an outside source failing.
    const unreadable = down.length > 0 || gone.length > 0;
    const [red, detail] = unreadable
      ? ([
          true,
          [
            ...(down.length
              ? [`could not read ${down.join(", ")}, so this check cannot pass`]
              : []),
            ...gone.map(
              (source) =>
                snapshot.failureDetail[source] ?? `${source} is missing`,
            ),
          ].join("; "),
        ] as [boolean, string])
      : outcomes[id];
    const acceptance = accepted.find(
      (entry) =>
        entry.check === id &&
        validDay(entry.until) &&
        entry.until >= localDay(now),
    );
    const expired = accepted.some(
      (entry) =>
        entry.check === id &&
        (!validDay(entry.until) || entry.until < localDay(now)),
    );
    if (unset !== undefined)
      return {
        id,
        title: CHECK_TEXT[id][0],
        why: CHECK_TEXT[id][1],
        status: "not-set-up" as const,
        detail: `not set up: ${unset}`,
        observedAt: snapshot.observedAt,
      };
    return {
      id,
      title: CHECK_TEXT[id][0],
      why: CHECK_TEXT[id][1],
      ...(red
        ? {
            cause: (unreadable
              ? `could not read ${[...down, ...gone].join(", ")}`
              : wrong[id]
            ).slice(0, 80),
            causeKind:
              down.length > 0 &&
              gone.length === 0 &&
              down.every((source) => EXTERNAL_SOURCES.includes(source))
                ? ("external" as const)
                : ("evidence" as const),
          }
        : {}),
      status: red ? (acceptance ? "accepted" : "red") : "green",
      detail:
        detail +
        (red && acceptance
          ? `; accepted: ${acceptance.reason} until ${acceptance.until}`
          : red && expired
            ? "; acceptance expired"
            : ""),
      observedAt: snapshot.observedAt,
    };
  });
}

/** Green with no judgement command; otherwise the last run must be ok and recent. */
function judgementOutcome(
  config: MissionConfig,
  last: MissionSnapshot["judgementLog"][number] | undefined,
  ageMs: number,
): [boolean, string] {
  const setting = config.judgement;
  if (!setting) return [false, "no judgement command is configured"];
  const limit = 2 * setting.intervalMinutes * 60_000;
  if (!last)
    return [true, "a judgement command is configured but has never run"];
  if (!last.ok)
    return [
      true,
      `the last judgement run failed${last.error ? `: ${last.error.slice(0, 120)}` : ""}`,
    ];
  if (!Number.isFinite(ageMs) || ageMs >= limit)
    return [
      true,
      `the last judgement run was ${span(ageMs)} ago; it is due every ${setting.intervalMinutes} min`,
    ];
  return [
    false,
    `the last judgement run was ${span(ageMs)} ago and found ${last.anomalies} anomalies`,
  ];
}
