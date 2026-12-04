import type {
  ArchitectureBox,
  EvaluatedStory,
  MissionBoard,
  MissionCheck,
  MissionItem,
  MissionJob,
  MissionMilestone,
  StageState,
  StoryStage,
} from "../types";
import { missionTime, shortHash } from "../view-model";

export const LIVE = new Set(["starting", "running", "auditing"]);

export type EntityKind =
  | "milestone"
  | "item"
  | "story"
  | "job"
  | "pr"
  | "check"
  | "lesson"
  | "activity"
  | "box"
  | "stage"
  | "release";

/** A stable key for anything on the board; never built from a list position. */
export const entityKey = (kind: EntityKind, id: string | number): string =>
  `${kind}:${id}`;

export function parseKey(key: string): { kind: EntityKind; id: string } | null {
  const at = key.indexOf(":");
  if (at <= 0) return null;
  const kind = key.slice(0, at) as EntityKind;
  const known: EntityKind[] = [
    "milestone",
    "item",
    "story",
    "job",
    "pr",
    "check",
    "lesson",
    "activity",
    "box",
    "stage",
    "release",
  ];
  return known.includes(kind) ? { kind, id: key.slice(at + 1) } : null;
}

export const stageKey = (storyId: string, stage: string) =>
  entityKey("stage", `${storyId}/${stage}`);

export const activityKey = (entry: {
  kind: string;
  at: string;
  detail: string;
}) =>
  entityKey("activity", `${entry.at}~${entry.kind}~${shortHash(entry.detail)}`);

export interface Link {
  key: string;
  label: string;
  state?: StageState;
}
export interface Section {
  title: string;
  facts?: [string, string][];
  paragraphs?: string[];
  links?: Link[];
  empty?: string;
}
export interface DrawerModel {
  key: string;
  kind: EntityKind;
  title: string;
  status: { label: string; state: StageState };
  subtitle?: string;
  sections: Section[];
}

export const allItems = (board: MissionBoard) =>
  board.milestones.flatMap((milestone) =>
    milestone.items.map((item) => ({ item, milestone })),
  );

/** An item by id, or by name for older job lines that carry the name. */
export function findItem(board: MissionBoard, ref: string | undefined) {
  if (!ref) return undefined;
  const all = allItems(board);
  return (
    all.find((entry) => entry.item.id === ref) ??
    all.find((entry) => entry.item.name === ref)
  );
}

export const storiesOf = (board: MissionBoard) => board.stories ?? [];

export function storiesOfItem(board: MissionBoard, item: MissionItem) {
  return storiesOf(board).filter((story) => story.item === item.id);
}

export function jobsOfItem(board: MissionBoard, item: MissionItem) {
  const stories = new Set(storiesOfItem(board, item).map((story) => story.id));
  return board.jobs.filter((job) =>
    job.story
      ? stories.has(job.story)
      : job.roadmap_item === item.id || job.roadmap_item === item.name,
  );
}

export const latest = (jobs: MissionJob[]): MissionJob | undefined =>
  [...jobs].sort((a, b) => Date.parse(b.started) - Date.parse(a.started))[0];

export const itemState = (item: MissionItem): StageState =>
  item.countedProgress >= 100
    ? "done"
    : item.countedProgress > 0
      ? "active"
      : item.flags.length > 0
        ? "blocked"
        : "todo";

export const itemStatus = (item: MissionItem) => ({
  state: itemState(item),
  label:
    item.countedProgress >= 100
      ? "proven done"
      : item.countedProgress > 0
        ? `${Math.round(item.countedProgress)}% proven`
        : item.flags.length > 0
          ? "not counted"
          : "not started",
});

export const jobState = (job: MissionJob): StageState =>
  LIVE.has(job.state)
    ? "active"
    : job.verdict === "REJECT" ||
        job.state === "failed" ||
        job.state === "killed"
      ? "blocked"
      : job.verdict === "CLEAN"
        ? "done"
        : "waiting";

export const jobStatusLabel = (job: MissionJob): string =>
  LIVE.has(job.state) ? job.state : (job.verdict ?? job.state);

export const checkState = (check: MissionCheck): StageState =>
  check.status === "green"
    ? "done"
    : check.status === "red"
      ? "blocked"
      : "waiting";

export const storyState = (story: EvaluatedStory): StageState => {
  if (story.current === "released") return "done";
  return (
    story.stages.find((stage) => stage.stage === story.current)?.state ?? "todo"
  );
};

export const STAGE_TITLES: Record<string, string> = {
  spec: "Spec",
  build: "Build",
  review: "Review",
  checks: "Checks",
  merge: "Merge",
  release: "Release",
};

export const prState = (pr: MissionBoard["prs"][number]) => {
  const states = pr.requiredChecks.map((check) => check.state);
  const failing = states.filter((s) => /fail|error|cancel/i.test(s)).length;
  const passing = states.filter((s) => /success|pass/i.test(s)).length;
  return {
    failing,
    passing,
    total: states.length,
    state: (failing > 0
      ? "blocked"
      : states.length > 0 && passing === states.length
        ? "done"
        : "active") as StageState,
  };
};

const jobLink = (job: MissionJob): Link => ({
  key: entityKey("job", job.id),
  label: `${job.label} (${jobStatusLabel(job)})`,
  state: jobState(job),
});
const itemLink = (item: MissionItem): Link => ({
  key: entityKey("item", item.id),
  label: `${item.name} (${Math.round(item.countedProgress)}%)`,
  state: itemState(item),
});
const storyLink = (story: EvaluatedStory): Link => ({
  key: entityKey("story", story.id),
  label: `${story.title} (${STAGE_TITLES[story.current] ?? "released"})`,
  state: storyState(story),
});
const milestoneLink = (milestone: MissionMilestone): Link => ({
  key: entityKey("milestone", milestone.id),
  label: `${milestone.name} (${Math.round(milestone.score)}%)`,
  state:
    milestone.score >= 100 ? "done" : milestone.score > 0 ? "active" : "todo",
});

function jobSection(title: string, jobs: MissionJob[]): Section {
  const job = latest(jobs);
  if (!job) return { title, empty: "No job is recorded for this yet." };
  const flags = (job.flags ?? []).map((f) => `${f.code}: ${f.detail}`);
  return {
    title,
    facts: [
      ["Job", job.label],
      ["Verdict", job.verdict ?? job.state],
      ["Model", `${job.provider} ${job.model}`],
      ["Effort", job.effort ?? "not recorded"],
      ["Engine", job.engine],
      ["Audit flags", flags.length ? flags.join("; ") : "none"],
    ],
    links: [jobLink(job)],
  };
}

function itemEvidence(item: MissionItem): Section {
  const counts = item.resolved && item.countedProgress > 0;
  const paragraphs = [
    counts
      ? `Counts: the evidence resolves, so ${Math.round(item.countedProgress)}% is proven.`
      : item.evidence
        ? "Does not count yet: the evidence does not resolve to merged work."
        : "Does not count yet: no evidence is named.",
  ];
  if (item.flags.length > 0)
    paragraphs.push(
      `Claimed ${item.progress}% but counted ${item.countedProgress}%: ${item.flags.join("; ")}`,
    );
  if (!counts)
    paragraphs.push(
      `Evidence must be a commit on the main branch whose message has the trailer Roadmap: ${item.id}`,
    );
  return {
    title: "Evidence",
    facts: [
      ["Evidence", item.evidence ?? "none"],
      ["Counted", `${Math.round(item.countedProgress)}%`],
      ["Claimed", `${item.progress}%`],
      ["Resolved", item.resolved ? "yes" : "no"],
      ["Observed", missionTime(item.observedAt)],
    ],
    paragraphs,
  };
}

function describeItem(board: MissionBoard, id: string): DrawerModel | null {
  const found = allItems(board).find((entry) => entry.item.id === id);
  if (!found) return null;
  const { item, milestone } = found;
  const stories = storiesOfItem(board, item);
  const boxes = (board.architecture?.boxes ?? []).filter((box) =>
    box.items.includes(item.id),
  );
  return {
    key: entityKey("item", item.id),
    kind: "item",
    title: item.name,
    status: itemStatus(item),
    subtitle: `Roadmap item · weight ${item.weight}`,
    sections: [
      itemEvidence(item),
      jobSection("Latest job", jobsOfItem(board, item)),
      {
        title: "Stories",
        links: stories.map(storyLink),
        empty: "No story feeds this item yet.",
      },
      { title: "Milestone", links: [milestoneLink(milestone)] },
      ...(boxes.length
        ? [
            {
              title: "Shown in",
              links: boxes.map((box) => ({
                key: entityKey("box", box.id),
                label: box.title,
              })),
            },
          ]
        : []),
      {
        title: "Details",
        facts: [
          ["Id", item.id],
          ["Weight", String(item.weight)],
        ],
        paragraphs: item.note ? [item.note] : [],
      },
    ],
  };
}

function stageLine(stage: StoryStage): string {
  return `${STAGE_TITLES[stage.stage] ?? stage.stage}: ${stage.state}. ${stage.detail}`;
}

function describeStory(board: MissionBoard, id: string): DrawerModel | null {
  const story = storiesOf(board).find((entry) => entry.id === id);
  if (!story) return null;
  const jobs = board.jobs.filter(
    (job) => job.story === story.id || story.jobs.includes(job.id),
  );
  const item = allItems(board).find((e) => e.item.id === story.item)?.item;
  const pr =
    story.pr === undefined
      ? undefined
      : board.prs.find((p) => p.number === story.pr);
  const evidence = story.stages.filter((stage) => stage.evidence);
  const review = story.stages.find((stage) => stage.stage === "review");
  return {
    key: entityKey("story", story.id),
    kind: "story",
    title: story.title,
    status: {
      state: storyState(story),
      label:
        story.current === "released"
          ? "released"
          : `${STAGE_TITLES[story.current]?.toLowerCase()} ${storyState(story)}`,
    },
    subtitle: `Story${story.kind ? ` · ${story.kind}` : ""}`,
    sections: [
      {
        title: "Evidence",
        facts: evidence.map((stage): [string, string] => [
          STAGE_TITLES[stage.stage] ?? stage.stage,
          `${stage.evidence}${stage.at ? ` · ${missionTime(stage.at)}` : ""}`,
        ]),
        empty: "No evidence yet: nothing is merged for this story.",
        ...(story.pr !== undefined
          ? {
              links: [
                { key: entityKey("pr", story.pr), label: `PR #${story.pr}` },
              ],
            }
          : {}),
      },
      jobSection("Latest job", jobs),
      {
        title: "Review rounds",
        paragraphs: review ? [review.detail] : [],
        empty: "No review is recorded.",
        ...(review
          ? {
              links: [
                {
                  key: stageKey(story.id, "review"),
                  label: "Review stage",
                  state: review.state,
                },
              ],
            }
          : {}),
      },
      {
        title: "The six stages",
        paragraphs: story.stages.map(stageLine),
        links: story.stages.map((stage) => ({
          key: stageKey(story.id, stage.stage),
          label: `${STAGE_TITLES[stage.stage] ?? stage.stage}: ${stage.state}`,
          state: stage.state,
        })),
      },
      {
        title: "Roadmap item",
        links: item ? [itemLink(item)] : [],
        empty: `This story names an unknown roadmap item (${story.item}).`,
      },
      ...(jobs.length > 1
        ? [{ title: "All jobs", links: jobs.map(jobLink) }]
        : []),
      {
        title: "Details",
        facts: [
          ["Id", story.id],
          ["Spec", story.spec ?? "none named"],
          [
            "Pull request",
            pr
              ? `#${pr.number} ${pr.title ?? ""}`.trim()
              : story.pr === undefined
                ? "none"
                : `#${story.pr}`,
          ],
        ],
        paragraphs: [...story.flags, ...(story.why ? [story.why] : [])],
      },
    ],
  };
}

function describeStage(board: MissionBoard, id: string): DrawerModel | null {
  const [storyId, stageId] = id.split("/");
  const story = storiesOf(board).find((entry) => entry.id === storyId);
  const stage = story?.stages.find((entry) => entry.stage === stageId);
  if (!story || !stage) return null;
  const def = board.lifecycle?.stages.find((entry) => entry.id === stage.stage);
  return {
    key: stageKey(story.id, stage.stage),
    kind: "stage",
    title: `${STAGE_TITLES[stage.stage] ?? stage.stage}: ${story.title}`,
    status: { state: stage.state, label: stage.state },
    subtitle: "Story stage",
    sections: [
      {
        title: "Evidence",
        facts: [
          ["Evidence", stage.evidence ?? "none"],
          ["At", stage.at ? missionTime(stage.at) : "unknown"],
        ],
        paragraphs: [stage.detail],
      },
      ...(def
        ? [
            {
              title: "Who and what counts",
              facts: [
                ["Owner", def.owner],
                ["Gate", def.gate],
              ] as [string, string][],
            },
          ]
        : []),
      { title: "Story", links: [storyLink(story)] },
    ],
  };
}

function describeJob(board: MissionBoard, id: string): DrawerModel | null {
  const job = board.jobs.find((entry) => entry.id === id);
  if (!job) return null;
  const story = storiesOf(board).find((entry) => entry.id === job.story);
  const item = story
    ? allItems(board).find((e) => e.item.id === story.item)?.item
    : findItem(board, job.roadmap_item)?.item;
  const flags = (job.flags ?? []).map(
    (f) => `${f.level} ${f.code}: ${f.detail}`,
  );
  return {
    key: entityKey("job", job.id),
    kind: "job",
    title: job.label,
    status: { state: jobState(job), label: jobStatusLabel(job) },
    subtitle: "Job",
    sections: [
      {
        title: "Verdict",
        facts: [
          ["State", job.state],
          ["Verdict", job.verdict ?? "none yet"],
          ["Model", `${job.provider} ${job.model}`],
          ["Effort", job.effort ?? "not recorded"],
        ],
        paragraphs: flags,
        empty: "No audit flag.",
      },
      {
        title: "Builds",
        links: [
          ...(story ? [storyLink(story)] : []),
          ...(item ? [itemLink(item)] : []),
        ],
        empty: "This job names no story or roadmap item.",
      },
      {
        title: "Details",
        facts: [
          ["Id", job.id],
          ["Engine", job.engine],
          ["Started", missionTime(job.started)],
        ],
      },
    ],
  };
}

function describePr(board: MissionBoard, id: string): DrawerModel | null {
  const pr = board.prs.find((entry) => String(entry.number) === id);
  if (!pr) return null;
  const summary = prState(pr);
  return {
    key: entityKey("pr", pr.number),
    kind: "pr",
    title: `#${pr.number} ${pr.title ?? ""}`.trim(),
    status: {
      state: summary.state,
      label: `${summary.passing} of ${summary.total} checks passed`,
    },
    subtitle: "Pull request",
    sections: [
      {
        title: "Required checks",
        facts: pr.requiredChecks.map((check, index): [string, string] => [
          `Check ${index + 1}`,
          `${check.state}${check.completedAt ? ` · ${missionTime(check.completedAt)}` : ""}`,
        ]),
        empty: "No required check is recorded.",
      },
      {
        title: "Stories",
        links: storiesOf(board)
          .filter((story) => story.pr === pr.number)
          .map(storyLink),
        empty: "No story names this pull request.",
      },
    ],
  };
}

function describeCheck(board: MissionBoard, id: string): DrawerModel | null {
  const check = board.checks.find((entry) => entry.id === id);
  if (!check) return null;
  const lessons = board.lessons.filter((lesson) => lesson.check === check.id);
  return {
    key: entityKey("check", check.id),
    kind: "check",
    title: check.title,
    status: {
      state: checkState(check),
      label: check.status === "green" ? "pass" : check.status,
    },
    subtitle: "Self-check",
    sections: [
      {
        title: "Result",
        facts: [
          ["Detail", check.detail],
          [
            "Failing since",
            check.failingSince
              ? missionTime(check.failingSince)
              : "not failing or unknown",
          ],
          ["Lesson owed", check.lessonOwed ? "yes" : "no"],
          ["Observed", missionTime(check.observedAt)],
        ],
        paragraphs: [check.why],
      },
      {
        title: "Lessons from this check",
        links: lessons.map((lesson) => ({
          key: entityKey("lesson", lesson.n),
          label: `#${lesson.n} ${lesson.mistake}`,
        })),
        empty: check.lessonOwed
          ? "A lesson is owed: none is recorded since this check started failing."
          : "No lesson names this check.",
      },
    ],
  };
}

function describeLesson(board: MissionBoard, id: string): DrawerModel | null {
  const lesson = board.lessons.find((entry) => String(entry.n) === id);
  if (!lesson) return null;
  const check = board.checks.find((entry) => entry.id === lesson.check);
  return {
    key: entityKey("lesson", lesson.n),
    kind: "lesson",
    title: lesson.mistake,
    status: { state: "done", label: `lesson #${lesson.n}` },
    subtitle: "Lesson",
    sections: [
      {
        title: "Rule",
        paragraphs: [lesson.rule],
        facts: [["Recorded", missionTime(lesson.at)]],
      },
      {
        title: "Answers check",
        links: check
          ? [
              {
                key: entityKey("check", check.id),
                label: check.title,
                state: checkState(check),
              },
            ]
          : [],
        empty: lesson.check
          ? `Check ${lesson.check} is no longer on the board.`
          : "This lesson names no check.",
      },
    ],
  };
}

function describeMilestone(
  board: MissionBoard,
  id: string,
): DrawerModel | null {
  const milestone = board.milestones.find((entry) => entry.id === id);
  if (!milestone) return null;
  const finished = milestone.items.filter(
    (i) => i.countedProgress >= 100,
  ).length;
  return {
    key: entityKey("milestone", milestone.id),
    kind: "milestone",
    title: milestone.name,
    status: {
      state: milestoneLink(milestone).state ?? "todo",
      label: `${Math.round(milestone.score)}% proven`,
    },
    subtitle: `Milestone · by ${milestone.target}`,
    sections: [
      {
        title: "Evidence",
        facts: [
          ["Proven", `${Math.round(milestone.score)}%`],
          ["Finished items", `${finished} of ${milestone.items.length}`],
          ["Observed", missionTime(milestone.observedAt)],
        ],
      },
      {
        title: "Roadmap items",
        links: milestone.items.map(itemLink),
        empty: "No item.",
      },
    ],
  };
}

function describeBox(board: MissionBoard, id: string): DrawerModel | null {
  const box = board.architecture?.boxes.find((entry) => entry.id === id);
  if (!box) return null;
  const rows = box.items.map((ref) => ({
    ref,
    found: allItems(board).find((entry) => entry.item.id === ref)?.item,
  }));
  return {
    key: entityKey("box", box.id),
    kind: "box",
    title: box.title,
    status: boxStatus(box),
    subtitle: box.subtitle ?? `Box in ${box.band}`,
    sections: [
      {
        title: "Evidence",
        facts: [
          [
            "Progress",
            box.progress === null
              ? "no item listed"
              : `${Math.round(box.progress)}% (lowest of its items)`,
          ],
          ...rows.map(({ ref, found }): [string, string] => [
            ref,
            found
              ? `${Math.round(found.countedProgress)}% · ${found.evidence ?? "no evidence yet"}`
              : "not a roadmap item",
          ]),
        ],
        paragraphs: box.flags,
      },
      {
        title: "Roadmap items",
        links: rows.flatMap(({ found }) => (found ? [itemLink(found)] : [])),
        empty: "This box lists no roadmap item.",
      },
    ],
  };
}

export const boxStatus = (
  box: Pick<ArchitectureBox, "status">,
): { label: string; state: StageState } => ({
  state: box.status === "flagged" ? "blocked" : box.status,
  label: box.status,
});

function describeActivity(board: MissionBoard, id: string): DrawerModel | null {
  const entry = board.timeline.find(
    (e) => activityKey(e) === entityKey("activity", id),
  );
  if (!entry) return null;
  return {
    key: activityKey(entry),
    kind: "activity",
    title: entry.detail,
    status: { state: "waiting", label: entry.kind },
    subtitle: "Activity",
    sections: [
      {
        title: "Evidence",
        facts: [
          ["Kind", entry.kind],
          ["At", missionTime(entry.at)],
        ],
      },
    ],
  };
}

function describeRelease(board: MissionBoard, id: string): DrawerModel | null {
  const node = board.graph?.nodes.find(
    (n) => n.id === entityKey("release", id),
  );
  if (!node) return null;
  const from = new Set(
    (board.graph?.edges ?? [])
      .filter((e) => e.to === node.id)
      .map((e) => e.from),
  );
  return {
    key: node.id,
    kind: "release",
    title: node.label,
    status: { state: node.status, label: node.status },
    subtitle: "Release",
    sections: [
      {
        title: "Milestones",
        links: board.milestones
          .filter((m) => from.has(entityKey("milestone", m.id)))
          .map(milestoneLink),
        empty: "No milestone feeds this release.",
      },
      ...(node.detail ? [{ title: "Details", paragraphs: [node.detail] }] : []),
    ],
  };
}

/** The drawer content for a key, or null when it is no longer on the board. */
export function describeEntity(
  board: MissionBoard,
  key: string,
): DrawerModel | null {
  const parsed = parseKey(key);
  if (!parsed) return null;
  switch (parsed.kind) {
    case "item":
      return describeItem(board, parsed.id);
    case "story":
      return describeStory(board, parsed.id);
    case "stage":
      return describeStage(board, parsed.id);
    case "job":
      return describeJob(board, parsed.id);
    case "pr":
      return describePr(board, parsed.id);
    case "check":
      return describeCheck(board, parsed.id);
    case "lesson":
      return describeLesson(board, parsed.id);
    case "milestone":
      return describeMilestone(board, parsed.id);
    case "box":
      return describeBox(board, parsed.id);
    case "activity":
      return describeActivity(board, key.slice("activity:".length));
    case "release":
      return describeRelease(board, parsed.id);
  }
}
