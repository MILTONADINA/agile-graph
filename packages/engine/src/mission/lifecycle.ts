import { isLive } from "./checks.js";
import { sentence } from "./human.js";
import { parseEvidence } from "./roadmap.js";
import type {
  BoardLaunch,
  EvaluatedItem,
  EvaluatedMilestone,
  Decision,
  EvaluatedStory,
  GraphEdge,
  GraphNode,
  Job,
  Lifecycle,
  LifecycleStage,
  MissionBoard,
  MissionConfig,
  MissionSnapshot,
  StageId,
  StageState,
  Story,
  StoryStage,
  TrailerEntry,
} from "./types.js";

export const LIFECYCLE_STAGES: LifecycleStage[] = [
  {
    id: "spec",
    title: "Spec",
    owner: "Product owner",
    gate: "A spec file with acceptance criteria exists",
  },
  {
    id: "build",
    title: "Build",
    owner: "Worker",
    gate: "One accountable job; tests written with the change",
  },
  {
    id: "review",
    title: "Review",
    owner: "A different model",
    gate: "Every finding fixed or answered with evidence",
  },
  {
    id: "verify",
    title: "Verify",
    owner: "Orchestrator (lead)",
    gate: "Tests re-run by the lead and a deliberate break is caught",
  },
  {
    id: "checks",
    title: "Checks",
    owner: "CI",
    gate: "Every required check passes on the exact commit",
  },
  {
    id: "merge",
    title: "Merge",
    owner: "Orchestrator",
    gate: "The commit is on the main branch and names the story",
  },
  {
    id: "release",
    title: "Release",
    owner: "Product owner",
    gate: "A release tag contains the commit",
  },
];

/** A job that builds a story: an engineer, or an older job with no role. */
export const isBuilder = (job: Job): boolean =>
  !job.role || job.role === "engineer";
export const UNLINKED = "names no known story";
export const UNASSIGNED = "has no role";
/** When a finished job ended: the recorded time, else its start plus its run time. */
export function finishedAtOf(job: Job): string | undefined {
  if (isLive(job)) return undefined;
  if (job.finishedAt && Number.isFinite(Date.parse(job.finishedAt)))
    return job.finishedAt;
  const started = Date.parse(job.started);
  return Number.isFinite(started) && typeof job.elapsed_s === "number"
    ? new Date(started + job.elapsed_s * 1000).toISOString()
    : undefined;
}
const newest = (values: (string | undefined)[]): string | undefined =>
  values
    .filter(
      (value): value is string => !!value && Number.isFinite(Date.parse(value)),
    )
    .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
const time = (value: string | undefined): number => {
  const parsed = value ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : -Infinity;
};
const short = (sha: string) => sha.slice(0, 7);
const PASS = /^(?:SUCCESS|PASSED|PASS)$/i;
const FAIL =
  /^(?:FAILURE|FAILED|FAIL|ERROR|CANCELLED|TIMED_OUT|ACTION_REQUIRED|STARTUP_FAILURE)$/i;
const byVersion = (a: string, b: string) =>
  a.localeCompare(b, "en", { numeric: true });

/**
 * The commit on main that lands the story: the newest one naming it in a
 * `Story:` trailer, else the merge commit of its pull request that GitHub
 * reports as merged and git confirms is on main.
 */
function mergeOf(
  snapshot: MissionSnapshot,
  story: Story,
): (TrailerEntry & { viaPr?: true }) | undefined {
  const named = snapshot.trailerIndex.find((entry) =>
    entry.stories.includes(story.id),
  );
  if (named) return named;
  const landed =
    story.pr === undefined
      ? undefined
      : snapshot.mergedPrs?.find((entry) => entry.number === story.pr);
  return landed
    ? {
        sha: landed.sha,
        at: landed.at,
        roadmap: [],
        stories: [story.id],
        viaPr: true,
      }
    : undefined;
}
/** A tag waypoint has its own id namespace, apart from `release:launch`. */
export const tagId = (name: string): string => `release:tag:${name}`;

export function tagsOf(snapshot: MissionSnapshot, sha: string): string[] {
  return Object.hasOwn(snapshot.tagsByCommit, sha)
    ? [...snapshot.tagsByCommit[sha]!].sort(byVersion)
    : [];
}

/**
 * Review records for a story in append order. A record that names only a PR
 * counts when that PR is known to exist.
 */
function reviewsOf(snapshot: MissionSnapshot, story: Story, prKnown: boolean) {
  return snapshot.decisions.filter(
    (entry) =>
      entry.kind === "review" &&
      entry.verdict !== undefined &&
      (entry.story === story.id ||
        (prKnown && story.pr !== undefined && entry.pr === story.pr)),
  );
}
const prKnownOf = (snapshot: MissionSnapshot, story: Story): boolean =>
  story.pr !== undefined &&
  (mergeOf(snapshot, story) !== undefined ||
    snapshot.prs.some((entry) => entry.number === story.pr));

/**
 * The lead's own check, from the newest build job of the story and the newest
 * disposition recorded for it after it finished. Two facts make it done: the
 * tests were re-run (ACCEPT) and a deliberate break was caught (`break`) or
 * shown not to be meaningful (`noBreak`). A re-run alone is partial.
 */
function verifyStage(
  story: Story,
  snapshot: MissionSnapshot,
  config: MissionConfig,
  jobs: Job[],
  stage: (
    id: StageId,
    state: StageState,
    detail: string,
    evidence?: string,
    at?: string,
  ) => StoryStage,
): StoryStage {
  void story;
  const newest = [...jobs].sort((a, b) => time(b.started) - time(a.started))[0];
  if (!newest)
    return stage("verify", "todo", "No build job has finished to verify");
  if (isLive(newest))
    return stage(
      "verify",
      "todo",
      "A build job is still running",
      `job ${newest.id}`,
    );
  const finished = finishedAtOf(newest);
  const decision = snapshot.dispositions
    .filter(
      (entry) =>
        entry.id === newest.id &&
        (finished === undefined || time(entry.at) >= time(finished)),
    )
    .sort((a, b) => time(b.at) - time(a.at))[0];
  const evidence = `job ${newest.id}`;
  if (!decision || decision.disposition === "NO-WORK")
    return stage(
      "verify",
      "waiting",
      "Waiting for the lead to re-run the tests",
      evidence,
    );
  if (decision.disposition !== "ACCEPT")
    return stage(
      "verify",
      "blocked",
      `The lead sent it back (${decision.disposition}): ${sentence(decision.evidence, 120)}`,
      evidence,
      decision.at,
    );
  const who = config.orchestrator
    ? `${config.orchestrator.engine} ${config.orchestrator.model}`
    : "the orchestrating session";
  const result = stage(
    "verify",
    decision.break !== undefined || decision.noBreak !== undefined
      ? "done"
      : "active",
    decision.break !== undefined || decision.noBreak !== undefined
      ? `Verified by lead: ${sentence(decision.evidence)}`
      : "Partial: no break shown",
    evidence,
    decision.at,
  );
  result.verifiedBy = who;
  result.rerun = sentence(decision.evidence);
  if (decision.break !== undefined) result.breakCaught = decision.break;
  if (decision.noBreak !== undefined)
    result.breakNotApplicable = decision.noBreak;
  return result;
}

function stagesOf(
  story: Story,
  snapshot: MissionSnapshot,
  config: MissionConfig,
): StoryStage[] {
  const jobs = snapshot.jobs.filter(
    (job) => job.story === story.id && isBuilder(job),
  );
  const live = jobs.find(isLive);
  const finished = jobs.filter((job) => !isLive(job));
  const built = finished.find((job) => (job.commits?.length ?? 0) > 0);
  const merge = mergeOf(snapshot, story);
  const pr =
    story.pr === undefined
      ? undefined
      : snapshot.prs.find((entry) => entry.number === story.pr);
  const githubOff = !config.github || snapshot.failedSources.includes("github");
  // A named PR counts only when it is observed open or the story is merged.
  const prKnown = story.pr !== undefined && (merge !== undefined || !!pr);

  const stage = (
    id: StageId,
    state: StageState,
    detail: string,
    evidence?: string,
    at?: string,
  ): StoryStage => ({
    stage: id,
    state,
    detail,
    ...(evidence ? { evidence } : {}),
    ...(at ? { at } : {}),
  });

  // Spec: only a regular file inside the project counts.
  const spec: StoryStage =
    story.spec === undefined && story.noSpec !== undefined
      ? stage("spec", "done", `No spec needed: ${story.noSpec}`)
      : story.spec === undefined
        ? stage("spec", "todo", "No spec is named")
        : Object.hasOwn(snapshot.specs, story.spec) &&
            snapshot.specs[story.spec] === true
          ? stage("spec", "done", "The spec file exists", story.spec)
          : stage("spec", "todo", "The spec file was not found", story.spec);

  const build: StoryStage = live
    ? stage(
        "build",
        "active",
        `Job ${live.label} is running on ${live.model}${live.effort ? ` at ${live.effort} effort` : ""}`,
        `job ${live.id}`,
        live.started,
      )
    : built
      ? stage(
          "build",
          "done",
          `Job ${built.label} finished with commits`,
          `job ${built.id}`,
          built.started,
        )
      : story.pr === undefined
        ? stage("build", "todo", "No job has built this story yet")
        : prKnown
          ? stage(
              "build",
              "done",
              pr ? `PR #${story.pr} exists` : `PR #${story.pr} is merged`,
              `PR #${story.pr}`,
            )
          : githubOff
            ? stage(
                "build",
                "waiting",
                `PR #${story.pr} is not verified: ${
                  config.github
                    ? "could not read GitHub"
                    : "GitHub reads are off"
                }`,
                `PR #${story.pr}`,
              )
            : stage("build", "todo", `PR #${story.pr} is not open`);

  // Newest first; equal timestamps go to the later appended record.
  const recorded = reviewsOf(snapshot, story, prKnown);
  const reviews = recorded
    .map((entry, position) => ({ entry, position }))
    .sort(
      (a, b) => time(b.entry.at) - time(a.entry.at) || b.position - a.position,
    )
    .map(({ entry }) => entry);
  // An approval finishes this stage only when it is the review the
  // independence gate accepts for the current revision; an older approval is
  // history. A request for changes keeps the stage blocked until a new review.
  const effective = independenceOf(snapshot, story, recorded).effective;
  const latest = reviews[0];
  const rounds = `${reviews.length} review round${reviews.length === 1 ? "" : "s"}`;
  const review: StoryStage =
    latest?.verdict === "request-changes"
      ? stage(
          "review",
          "blocked",
          `${latest.by} requested changes (${rounds})`,
          undefined,
          latest.at,
        )
      : effective?.verdict === "approve"
        ? stage(
            "review",
            "done",
            `Approved by ${effective.by} after ${rounds}`,
            undefined,
            effective.at,
          )
        : prKnown || finished.length > 0
          ? stage("review", "waiting", "Waiting for a review")
          : stage("review", "todo", "Nothing to review yet");

  const verify = verifyStage(story, snapshot, config, jobs, stage);

  const checks: StoryStage = merge
    ? stage(
        "checks",
        "done",
        merge.viaPr
          ? "Merged, checks passed at merge"
          : "Merged, so its checks passed",
        `PR #${story.pr}`,
      )
    : story.pr === undefined
      ? stage("checks", "todo", "No pull request yet")
      : githubOff
        ? stage("checks", "waiting", "GitHub reads are off", `PR #${story.pr}`)
        : !pr
          ? stage("checks", "todo", `PR #${story.pr} is not open`)
          : pr.requiredChecks.length === 0
            ? stage(
                "checks",
                "active",
                "No checks reported yet",
                `PR #${pr.number}`,
              )
            : pr.requiredChecks.every((c) => PASS.test(c.state))
              ? stage(
                  "checks",
                  "done",
                  "Every required check passes",
                  `PR #${pr.number}`,
                )
              : pr.requiredChecks.some((c) => FAIL.test(c.state))
                ? stage(
                    "checks",
                    "blocked",
                    "A required check is failing",
                    `PR #${pr.number}`,
                  )
                : stage(
                    "checks",
                    "active",
                    "Required checks are still running",
                    `PR #${pr.number}`,
                  );
  // Merged stories already said so above; the evidence is the PR when named.
  if (merge && story.pr === undefined) delete checks.evidence;

  const mergeStage: StoryStage = merge
    ? stage(
        "merge",
        "done",
        `Commit ${short(merge.sha)} on main, ${merge.at}`,
        `commit ${short(merge.sha)}`,
        merge.at,
      )
    : checks.state === "done"
      ? stage("merge", "waiting", "Checks are green; not merged yet")
      : stage("merge", "todo", "No commit on main names this story");

  const tags = merge ? tagsOf(snapshot, merge.sha) : [];
  const release: StoryStage = !merge
    ? stage("release", "todo", "—")
    : tags.length > 0
      ? stage("release", "done", `Released in ${tags[0]}`, `tag ${tags[0]}`)
      : stage("release", "waiting", "Merged; no release tag contains it yet");

  // When each stage last changed, from evidence times only.
  build.since ??= built ? finishedAtOf(built) : undefined;
  if (!build.since) delete build.since;
  if (latest) review.since = latest.at;
  const checkTimes = pr?.requiredChecks.map((c) => c.completedAt);
  const checksSince = merge
    ? merge.at
    : (newest(checkTimes ?? []) ?? pr?.createdAt);
  if (checksSince) checks.since = checksSince;
  if (merge) {
    mergeStage.since = merge.at;
    release.since = merge.at;
  } else if (checks.state === "done" && checksSince)
    mergeStage.since = checksSince;
  if (live) build.since = live.started;
  // What happens next for a stage that is stuck, and who does it.
  const next = (target: StoryStage, text: string, who: "agent" | "owner") => {
    if (target.state === "blocked" || target.state === "waiting") {
      target.nextAction = text;
      target.who = who;
    }
  };
  next(
    build,
    "Reconnect GitHub reads so the pull request can be checked",
    "owner",
  );
  next(review, "A reviewer from a different model reviews the change", "agent");
  if (latest?.verdict === "request-changes")
    next(
      review,
      "An engineer job fixes the findings, then it is reviewed again",
      "agent",
    );
  next(
    checks,
    githubOff
      ? "Turn on GitHub reads so the checks can be seen"
      : "An engineer job fixes the failing check",
    githubOff ? "owner" : "agent",
  );
  next(mergeStage, "The orchestrator merges the pull request", "agent");
  next(release, "The owner cuts a release tag", "owner");
  next(
    verify,
    verify.state === "blocked"
      ? "An engineer job fixes it, then the lead verifies again"
      : "The lead re-runs the tests and breaks them on purpose",
    "agent",
  );
  if (verify.state === "active")
    verify.nextAction =
      "The lead breaks the tests on purpose, or records why a break is not meaningful";
  return [spec, build, review, verify, checks, mergeStage, release];
}

/** The models that built a story: its engineer jobs, or older jobs that made commits. */
export function authorModels(jobs: Job[], story: string): string[] {
  return [
    ...new Set(
      jobs
        .filter(
          (job) =>
            job.story === story &&
            (job.role === "engineer" || (!job.role && job.commits?.length)),
        )
        .map((job) => job.model),
    ),
  ];
}

const buildersOf = (jobs: Job[], story: string) =>
  jobs.filter(
    (job) =>
      job.story === story &&
      (job.role === "engineer" || (!job.role && job.commits?.length)),
  );

/** Whether a build job of the story is still running. */
export function hasLiveBuild(jobs: Job[], story: string): boolean {
  return buildersOf(jobs, story).some(isLive);
}

/**
 * The newest finished build job of a story, or undefined when none finished or
 * one is still running. A review counts only when it names this job.
 */
export function latestBuildOf(jobs: Job[], story: string): Job | undefined {
  const builders = buildersOf(jobs, story);
  if (builders.some(isLive)) return undefined;
  let latest: Job | undefined;
  for (const job of builders)
    if (!latest || time(finishedAtOf(job)) >= time(finishedAtOf(latest)))
      latest = job;
  return latest;
}

/**
 * Who wrote and who reviewed a story, and whether the CURRENT revision had an
 * independent review. The effective review is the newest review record that
 * is newer than the finish of the newest build job and that comes from a
 * finished reviewer or verifier job (or names a person, with no job). It is
 * independent only when its model is not one that built the story. Older
 * records stay in the history and never satisfy the gate.
 */
function independenceOf(
  snapshot: MissionSnapshot,
  story: Story,
  records: Decision[],
): EvaluatedStory["independence"] {
  const mine = snapshot.jobs.filter((job) => job.story === story.id);
  const jobOf = (id: string | undefined) =>
    id === undefined ? undefined : snapshot.jobs.find((job) => job.id === id);
  const authors = authorModels(snapshot.jobs, story.id);
  const builders = mine.filter(
    (job) => job.role === "engineer" || (!job.role && job.commits?.length),
  );
  const rebuilding = builders.some(isLive);
  const builtAt = Math.max(
    -Infinity,
    ...builders
      .filter((job) => !isLive(job))
      .map((job) => time(finishedAtOf(job))),
  );
  const latestBuild = latestBuildOf(snapshot.jobs, story.id);
  const qualifies = (entry: Decision): boolean => {
    if (entry.job === undefined) return true;
    const reviewer = jobOf(entry.job);
    return (
      !!reviewer &&
      reviewer.state === "done" &&
      (reviewer.role === "reviewer" || reviewer.role === "verifier") &&
      (!latestBuild || reviewer.reviews === latestBuild.id)
    );
  };
  const describe = (entry: Decision) => ({
    by: entry.by,
    model: jobOf(entry.job)?.model ?? entry.by,
    at: entry.at,
    verdict: entry.verdict!,
    ...(entry.job ? { job: entry.job } : {}),
  });
  const newestFirst = records
    .map((entry, position) => ({ entry, position }))
    .sort(
      (a, b) => time(b.entry.at) - time(a.entry.at) || b.position - a.position,
    )
    .map(({ entry }) => entry);
  const effective = rebuilding
    ? undefined
    : newestFirst.find((entry) => qualifies(entry) && time(entry.at) > builtAt);
  const reviewers = [
    ...new Set([
      ...snapshot.jobs
        .filter(
          (job) =>
            (job.role === "reviewer" || job.role === "verifier") &&
            !isLive(job) &&
            (job.story === story.id ||
              (job.reviews !== undefined &&
                mine.some((entry) => entry.id === job.reviews))),
        )
        .map((job) => job.model),
      ...records.map((entry) => jobOf(entry.job)?.model ?? entry.by),
    ]),
  ];
  const shown = effective ? describe(effective) : undefined;
  return {
    authors,
    reviewers,
    independent: !!shown && !authors.includes(shown.model),
    ...(shown ? { effective: shown } : {}),
    history: newestFirst
      .filter((entry) => entry !== effective)
      .slice(0, 20)
      .map(describe),
  };
}

export function evaluateStories(
  snapshot: MissionSnapshot,
  config: MissionConfig,
  items: EvaluatedItem[],
): EvaluatedStory[] {
  const known = new Set(items.map((item) => item.id));
  return snapshot.stories.map((story) => {
    const stages = stagesOf(story, snapshot, config);
    const first = stages.find((entry) => entry.state !== "done");
    const records = reviewsOf(snapshot, story, prKnownOf(snapshot, story));
    const liveJob = snapshot.jobs.find(
      (job) => job.story === story.id && isLive(job),
    );
    return {
      ...story,
      stages,
      current: first ? first.stage : "released",
      jobs: snapshot.jobs
        .filter((job) => job.story === story.id)
        .map((job) => job.id),
      reviews: records.slice(-20).map((entry) => ({
        verdict: entry.verdict!,
        by: entry.by,
        basis: entry.basis,
        at: entry.at,
        ...(entry.job ? { job: entry.job } : {}),
      })),
      independence: independenceOf(snapshot, story, records),
      points: items.find((item) => item.id === story.item)?.points ?? 0,
      ...(liveJob
        ? {
            liveJob: {
              id: liveJob.id,
              ...(liveJob.summary ? { summary: liveJob.summary } : {}),
              model: liveJob.model,
              ...(liveJob.effort ? { effort: liveJob.effort } : {}),
            },
          }
        : {}),
      flags: [
        ...(known.has(story.item) ? [] : ["names an unknown roadmap item"]),
        ...(story.spec !== undefined && story.noSpec !== undefined
          ? ["names both a spec and noSpec"]
          : []),
      ],
      observedAt: snapshot.observedAt,
    };
  });
}

export function evaluateLifecycle(stories: EvaluatedStory[]): Lifecycle {
  return {
    stages: LIFECYCLE_STAGES.map((entry) => ({ ...entry })),
    funnel: LIFECYCLE_STAGES.map(({ id }) => {
      const states = stories.map(
        (story) => story.stages.find((entry) => entry.stage === id)!.state,
      );
      const count = (state: StageState) =>
        states.filter((value) => value === state).length;
      return {
        stage: id,
        done: count("done"),
        active: count("active"),
        blocked: count("blocked"),
      };
    }),
  };
}

export const storyStatus = (story: EvaluatedStory): StageState =>
  story.current === "released"
    ? "done"
    : story.stages.find((entry) => entry.stage === story.current)!.state;
const progressStatus = (progress: number): GraphNode["status"] =>
  progress >= 100 ? "done" : progress > 0 ? "active" : "todo";

function jobStatus(job: Job, snapshot: MissionSnapshot): GraphNode["status"] {
  if (isLive(job)) return "active";
  if (
    job.state === "failed" ||
    job.state === "killed" ||
    job.verdict === "REJECT"
  )
    return "blocked";
  const last = snapshot.dispositions
    .filter((entry) => entry.id === job.id)
    .sort((a, b) => time(b.at) - time(a.at))[0];
  if (!last) return "waiting";
  return last.disposition === "ACCEPT" || last.disposition === "NO-WORK"
    ? "done"
    : "blocked";
}

export function buildGraph(
  snapshot: MissionSnapshot,
  milestones: EvaluatedMilestone[],
  stories: EvaluatedStory[],
  launch: BoardLaunch | null,
  provenShare: number,
): MissionBoard["graph"] {
  const nodes = new Map<string, GraphNode>();
  const tagNodes = new Map<string, GraphNode>();
  const edges = new Map<string, GraphEdge>();
  const edge = (from: string, to: string, live: boolean) => {
    const key = `${from}\u0000${to}`;
    const prior = edges.get(key);
    if (prior) prior.live ||= live;
    else edges.set(key, { from, to, live });
  };
  const milestoneOf = new Map<string, string>();
  for (const milestone of milestones) {
    nodes.set(`milestone:${milestone.id}`, {
      id: `milestone:${milestone.id}`,
      type: "milestone",
      label: milestone.name,
      status: progressStatus(milestone.score),
      progress: milestone.score,
      detail: `Target ${milestone.target}`,
    });
    for (const item of milestone.items) {
      if (!item.id || nodes.has(`item:${item.id}`)) continue;
      milestoneOf.set(item.id, milestone.id);
      nodes.set(`item:${item.id}`, {
        id: `item:${item.id}`,
        type: "item",
        label: item.name,
        status: progressStatus(item.countedProgress),
        progress: item.countedProgress,
        ...(item.flags.length ? { detail: item.flags.join("; ") } : {}),
        // Only unfinished work with no story is unplanned; a proven item
        // with no story is solid and says so.
        ...(stories.some((story) => story.item === item.id)
          ? {}
          : item.countedProgress < 100
            ? {
                status: "todo" as const,
                unplanned: true,
                detail: "no story yet",
              }
            : { unplanned: false, detail: "proven, no story" }),
      });
      edge(`item:${item.id}`, `milestone:${milestone.id}`, false);
    }
  }
  const byId = new Map(stories.map((story) => [story.id, story]));
  for (const story of stories) {
    const current = story.stages.find((entry) => entry.stage === story.current);
    const live = snapshot.jobs.some(
      (job) => job.story === story.id && isLive(job),
    );
    nodes.set(`story:${story.id}`, {
      id: `story:${story.id}`,
      type: "story",
      label: story.title,
      status: storyStatus(story),
      detail: current?.detail ?? "Released",
    });
    if (nodes.has(`item:${story.item}`)) {
      edge(`story:${story.id}`, `item:${story.item}`, live);
      if (live) {
        edge(
          `item:${story.item}`,
          `milestone:${milestoneOf.get(story.item)}`,
          true,
        );
      }
    }
    const merge = mergeOf(snapshot, story);
    if (merge)
      for (const tag of tagsOf(snapshot, merge.sha)) {
        tagNodes.set(tagId(tag), {
          id: tagId(tag),
          type: "release",
          label: tag,
          status: "done",
        });
        const milestone = milestoneOf.get(story.item);
        if (milestone) edge(`milestone:${milestone}`, tagId(tag), live);
      }
  }
  // A tag that an item names as evidence is a waypoint of its milestone.
  for (const milestone of milestones)
    for (const item of milestone.items) {
      const ref = parseEvidence(item.evidence);
      if (ref?.kind !== "tag") continue;
      const id = tagId(ref.ref);
      const verified = item.derived?.met ? true : item.derived ? false : null;
      // A failed main-branch check beats a tag that merely contains a story.
      if (!tagNodes.has(id) || verified === false)
        tagNodes.set(id, {
          id,
          type: "release",
          label: ref.ref,
          status: verified ? "done" : "todo",
          ...(verified !== false || !item.derived?.reasons[0]
            ? {}
            : { detail: item.derived.reasons[0] }),
        });
      edge(`milestone:${milestone.id}`, id, false);
    }
  const tags = [...tagNodes.values()].sort((a, b) =>
    byVersion(a.label, b.label),
  );
  for (const tag of tags) edge(tag.id, "release:launch", false);
  const total = launch?.definition.length ?? 0;
  const metLines = launch?.definition.filter((line) => line.met).length ?? 0;
  // Roadmap progress is its own metric; done needs every definition line met.
  nodes.set("release:launch", {
    id: "release:launch",
    type: "release",
    label: launch?.name ?? "Launch",
    status:
      total > 0 && metLines === total
        ? "done"
        : provenShare > 0
          ? "active"
          : "todo",
    progress: provenShare,
    detail:
      total > 0
        ? `${metLines} of ${total} definition lines met`
        : "no launch definition",
  });
  for (const milestone of milestones)
    edge(
      `milestone:${milestone.id}`,
      "release:launch",
      stories.some(
        (s) =>
          milestoneOf.get(s.item) === milestone.id &&
          snapshot.jobs.some((j) => j.story === s.id && isLive(j)),
      ),
    );
  for (const job of snapshot.jobs) {
    const linked = !!job.story && byId.has(job.story);
    nodes.set(`job:${job.id}`, {
      id: `job:${job.id}`,
      type: "job",
      label: job.label,
      status: linked ? jobStatus(job, snapshot) : "blocked",
      detail: linked
        ? `${job.engine} ${job.model}${job.effort ? `, ${job.effort}` : ""}`
        : UNLINKED,
    });
    if (linked) edge(`job:${job.id}`, `story:${job.story}`, isLive(job));
  }
  // Tags sit between the milestones and the launch, in version order.
  const launchNode = nodes.get("release:launch")!;
  nodes.delete("release:launch");
  const all = [...nodes.values(), ...tags, launchNode];
  return {
    nodes: all,
    edges: [...edges.values()],
    summary: {
      jobs: all.filter((node) => node.type === "job").length,
      stories: all.filter((node) => node.type === "story").length,
      items: all.filter((node) => node.type === "item").length,
      unplannedItems: all.filter((node) => node.unplanned).length,
    },
  };
}
