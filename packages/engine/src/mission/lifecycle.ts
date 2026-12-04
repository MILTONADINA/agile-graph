import { isLive } from "./checks.js";
import { parseEvidence } from "./roadmap.js";
import type {
  BoardLaunch,
  EvaluatedItem,
  EvaluatedMilestone,
  EvaluatedStory,
  GraphEdge,
  GraphNode,
  Job,
  Lifecycle,
  LifecycleStage,
  MissionConfig,
  MissionSnapshot,
  StageId,
  StageState,
  Story,
  StoryStage,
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

export const UNLINKED = "names no known story";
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

/** The commit on main that names the story, newest first. */
function mergeOf(snapshot: MissionSnapshot, story: Story) {
  return snapshot.trailerIndex.find((entry) =>
    entry.stories.includes(story.id),
  );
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

function stagesOf(
  story: Story,
  snapshot: MissionSnapshot,
  config: MissionConfig,
): StoryStage[] {
  const jobs = snapshot.jobs.filter((job) => job.story === story.id);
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
  const reviews = reviewsOf(snapshot, story, prKnown)
    .map((entry, position) => ({ entry, position }))
    .sort(
      (a, b) => time(b.entry.at) - time(a.entry.at) || b.position - a.position,
    )
    .map(({ entry }) => entry);
  const latest = reviews[0];
  const rounds = `${reviews.length} review round${reviews.length === 1 ? "" : "s"}`;
  const review: StoryStage = latest
    ? latest.verdict === "approve"
      ? stage(
          "review",
          "done",
          `Approved by ${latest.by} after ${rounds}`,
          undefined,
          latest.at,
        )
      : stage(
          "review",
          "blocked",
          `${latest.by} requested changes (${rounds})`,
          undefined,
          latest.at,
        )
    : prKnown || finished.length > 0
      ? stage("review", "waiting", "Waiting for a review")
      : stage("review", "todo", "Nothing to review yet");

  const checks: StoryStage = merge
    ? stage("checks", "done", "Merged, so its checks passed", `PR #${story.pr}`)
    : story.pr === undefined
      ? stage("checks", "todo", "No PR is named")
      : githubOff
        ? stage("checks", "waiting", "GitHub reads are off", `PR #${story.pr}`)
        : !pr
          ? stage("checks", "todo", `PR #${story.pr} is not open`)
          : pr.requiredChecks.length > 0 &&
              pr.requiredChecks.every((c) => PASS.test(c.state))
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
    ? stage("release", "todo", "Not merged yet")
    : tags.length > 0
      ? stage("release", "done", `Released in ${tags[0]}`, `tag ${tags[0]}`)
      : stage("release", "waiting", "Merged; no release tag contains it yet");

  return [spec, build, review, checks, mergeStage, release];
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
    return {
      ...story,
      stages,
      current: first ? first.stage : "released",
      jobs: snapshot.jobs
        .filter((job) => job.story === story.id)
        .map((job) => job.id),
      reviews: reviewsOf(snapshot, story, prKnownOf(snapshot, story))
        .slice(-20)
        .map((entry) => ({
          verdict: entry.verdict!,
          by: entry.by,
          basis: entry.basis,
          at: entry.at,
        })),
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
): { nodes: GraphNode[]; edges: GraphEdge[] } {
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
  return {
    nodes: [...nodes.values(), ...tags, launchNode],
    edges: [...edges.values()],
  };
}
