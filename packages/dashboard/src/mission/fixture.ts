import type {
  EvaluatedStory,
  Lifecycle,
  MissionBoard,
  StageId,
  StageState,
} from "../types";

export const at = "2026-12-03T18:00:00-06:00";

/** A toy board in the shape an older engine sends: none of the new fields. */
export const oldBoard: MissionBoard = {
  observedAt: at,
  headline: {
    provenShare: 37.5,
    liveJobs: 1,
    nextMilestone: { name: "Toy milestone", target: "2027-01-10" },
    observedAt: at,
  },
  milestones: [
    {
      id: "m1",
      name: "Toy milestone",
      target: "2027-01-10",
      score: 37.5,
      observedAt: at,
      items: [
        {
          id: "proven-item",
          name: "Proven item",
          weight: 3,
          progress: 50,
          evidence: "commit:abc1234",
          countedProgress: 50,
          flags: [],
          resolved: true,
          observedAt: at,
        },
        {
          id: "claimed-item",
          name: "Claimed item",
          weight: 1,
          progress: 80,
          countedProgress: 0,
          flags: ["no evidence reference"],
          resolved: false,
          observedAt: at,
        },
      ],
    },
    {
      id: "m2",
      name: "Second toy milestone",
      target: "2027-03-01",
      score: 0,
      observedAt: at,
      items: [
        {
          id: "later-item",
          name: "Later item",
          weight: 2,
          progress: 0,
          countedProgress: 0,
          flags: [],
          resolved: false,
          observedAt: at,
        },
      ],
    },
  ],
  jobs: [
    {
      id: "job-1",
      label: "toy-task",
      engine: "hermes",
      provider: "example-provider",
      model: "example-model",
      state: "running",
      started: at,
      roadmap_item: "Proven item",
    },
    {
      id: "job-2",
      label: "finished-task",
      engine: "hermes",
      provider: "example-provider",
      model: "example-model",
      state: "done",
      verdict: "REVIEW",
      started: at,
      flags: [
        { level: "review", code: "UNGROUNDED_CLAIM", detail: "no result line" },
      ],
    },
  ],
  checks: [
    {
      id: "watchdog",
      title: "Watchdog is running",
      why: "Without it, red checks go unseen.",
      status: "red",
      detail: "no watcher is running",
      observedAt: at,
    },
    {
      id: "disk",
      title: "Free disk space",
      why: "Builds fail when the disk is full.",
      status: "green",
      detail: "40% free",
      observedAt: at,
    },
  ],
  lessons: [
    {
      n: 2,
      mistake: "Counted failure lines",
      rule: "Read the verdict line",
      at,
    },
  ],
  timeline: [
    {
      kind: "job-started",
      at: "2026-12-03T17:53:00-06:00",
      detail: "Job toy-task started",
      observedAt: at,
    },
  ],
  next: [
    {
      kind: "check",
      action: "Resolve watchdog",
      why: "not running",
      evidence: "watchdog",
      observedAt: at,
    },
  ],
  owed: [],
  pipeline: { commits: [], unaccounted: [], observedAt: at },
  prs: [
    {
      number: 7,
      title: "Toy change",
      requiredChecks: [
        { state: "SUCCESS", completedAt: at },
        { state: "FAILURE", completedAt: at },
      ],
      observedAt: at,
    },
    {
      number: 9,
      title: "Other toy change",
      requiredChecks: [{ state: "SUCCESS", completedAt: at }],
      observedAt: at,
    },
  ],
  errors: [],
};

const ORDER: StageId[] = [
  "spec",
  "build",
  "review",
  "checks",
  "merge",
  "release",
];

function stages(
  states: StageState[],
  evidence: Partial<Record<StageId, string>> = {},
) {
  return ORDER.map((stage, index) => ({
    stage,
    state: states[index] ?? "todo",
    detail: `${stage} is ${states[index] ?? "todo"}`,
    ...(evidence[stage] ? { evidence: evidence[stage] } : {}),
  }));
}

const story = (
  id: string,
  title: string,
  item: string,
  current: EvaluatedStory["current"],
  states: StageState[],
  extra: Partial<EvaluatedStory> = {},
): EvaluatedStory => ({
  id,
  title,
  item,
  current,
  jobs: [],
  flags: [],
  observedAt: at,
  stages: stages(states),
  ...extra,
});

export const lifecycle: Lifecycle = {
  stages: [
    {
      id: "spec",
      title: "Spec",
      owner: "Product owner",
      gate: "A spec file exists",
    },
    {
      id: "build",
      title: "Build",
      owner: "Worker",
      gate: "One accountable job",
    },
    {
      id: "review",
      title: "Review",
      owner: "A different model",
      gate: "Findings answered",
    },
    {
      id: "checks",
      title: "Checks",
      owner: "CI",
      gate: "Required checks pass",
    },
    {
      id: "merge",
      title: "Merge",
      owner: "Orchestrator",
      gate: "On the main branch",
    },
    {
      id: "release",
      title: "Release",
      owner: "Product owner",
      gate: "A tag has it",
    },
  ],
  funnel: [],
};

/** The same toy board with every field of the full contract. */
export const fullBoard: MissionBoard = {
  ...oldBoard,
  jobs: [
    {
      ...oldBoard.jobs[0]!,
      story: "toy-build",
      effort: "high",
      roadmap_item: undefined,
    },
    { ...oldBoard.jobs[1]!, story: "toy-done", effort: "low" },
  ],
  checks: [
    {
      ...oldBoard.checks[0]!,
      failingSince: "2026-12-03T15:00:00-06:00",
      lessonOwed: true,
    },
    { ...oldBoard.checks[1]! },
  ],
  lessons: [{ ...oldBoard.lessons[0]!, check: "watchdog" }],
  stories: [
    story(
      "toy-build",
      "Toy build",
      "proven-item",
      "build",
      ["done", "active", "todo", "todo", "todo", "todo"],
      {
        kind: "feature",
        pr: 7,
        spec: "specs/toy.md",
        jobs: ["job-1"],
        why: "A long reason that comes last.",
      },
    ),
    {
      ...story(
        "toy-done",
        "Toy done",
        "proven-item",
        "released",
        ["done", "done", "done", "done", "done", "done"],
        { jobs: ["job-2"] },
      ),
      stages: stages(["done", "done", "done", "done", "done", "done"], {
        merge: "commit abc1234",
        release: "tag v1.0.0",
      }),
    },
    story("toy-orphan", "Toy orphan", "missing-item", "spec", ["todo"], {
      flags: ["names an unknown roadmap item"],
    }),
    story("toy-later", "Toy later", "later-item", "review", [
      "done",
      "done",
      "blocked",
    ]),
  ],
  lifecycle,
  graph: {
    nodes: [
      { id: "job:job-1", type: "job", label: "toy-task", status: "active" },
      {
        id: "job:job-2",
        type: "job",
        label: "finished-task",
        status: "waiting",
      },
      {
        id: "story:toy-build",
        type: "story",
        label: "Toy build",
        status: "active",
      },
      {
        id: "story:toy-done",
        type: "story",
        label: "Toy done",
        status: "done",
      },
      {
        id: "story:toy-later",
        type: "story",
        label: "Toy later",
        status: "blocked",
      },
      {
        id: "item:proven-item",
        type: "item",
        label: "Proven item",
        status: "active",
        progress: 50,
      },
      {
        id: "item:claimed-item",
        type: "item",
        label: "Claimed item",
        status: "todo",
        progress: 0,
      },
      {
        id: "item:later-item",
        type: "item",
        label: "Later item",
        status: "todo",
        progress: 0,
      },
      {
        id: "milestone:m1",
        type: "milestone",
        label: "Toy milestone",
        status: "active",
        progress: 37.5,
      },
      {
        id: "milestone:m2",
        type: "milestone",
        label: "Second toy milestone",
        status: "todo",
        progress: 0,
      },
      { id: "release:v1", type: "release", label: "Release", status: "todo" },
    ],
    edges: [
      { from: "job:job-1", to: "story:toy-build", live: true },
      { from: "job:job-2", to: "story:toy-done", live: false },
      { from: "story:toy-build", to: "item:proven-item", live: false },
      { from: "story:toy-done", to: "item:proven-item", live: false },
      { from: "story:toy-later", to: "item:later-item", live: false },
      { from: "item:proven-item", to: "milestone:m1", live: false },
      { from: "item:claimed-item", to: "milestone:m1", live: false },
      { from: "item:later-item", to: "milestone:m2", live: false },
      { from: "milestone:m1", to: "release:v1", live: false },
      { from: "milestone:m2", to: "release:v1", live: false },
    ],
  },
  architecture: {
    bands: ["Interface", "Core"],
    boxes: [
      {
        id: "page",
        title: "Board page",
        band: "Interface",
        items: ["proven-item"],
        progress: 50,
        status: "active",
        flags: [],
      },
      {
        id: "shipped",
        title: "Shipped piece",
        subtitle: "Done already",
        band: "Interface",
        items: ["proven-item"],
        progress: 100,
        status: "done",
        flags: [],
      },
      {
        id: "reader",
        title: "Reader",
        band: "Core",
        items: ["claimed-item"],
        progress: 0,
        status: "todo",
        flags: [],
      },
      {
        id: "lonely",
        title: "Lonely box",
        band: "Core",
        items: [],
        progress: null,
        status: "flagged",
        flags: ["lists no roadmap item"],
      },
    ],
    arrows: [{ from: "page", to: "reader", label: "reads" }],
  },
  sources: [
    { id: "git", observedAt: "2026-12-03T17:50:00-06:00", ok: true },
    {
      id: "github",
      observedAt: "2026-12-03T16:00:00-06:00",
      ok: false,
      detail: "reads are off",
    },
  ],
};

/** The full toy board with a launch, a derived item and a released tag. */
export const launchBoard: MissionBoard = (() => {
  const m1 = fullBoard.milestones[0]!;
  const m2 = fullBoard.milestones[1]!;
  const derivedItem = {
    id: "derived-item",
    name: "Derived item",
    weight: 2,
    progress: 0,
    evidence: "specs:toy-area",
    countedProgress: 66.7,
    flags: [],
    resolved: true,
    derived: {
      kind: "specs" as const,
      met: 2,
      total: 3,
      reasons: ["spec toy-b is not implemented"],
    },
    observedAt: at,
  };
  const taggedItem = {
    id: "tagged-item",
    name: "Tagged item",
    weight: 2,
    progress: 0,
    evidence: "tag:v1.0.0",
    countedProgress: 100,
    flags: [],
    resolved: true,
    derived: { kind: "tag" as const, met: 1, total: 1, reasons: [] },
    observedAt: at,
  };
  const graph = fullBoard.graph!;
  return {
    ...fullBoard,
    headline: {
      ...fullBoard.headline,
      provenShare: 60,
      launch: { name: "Toy 1.0", target: "2027-06-01" },
    },
    milestones: [
      { ...m1, score: 49.9, items: [...m1.items, derivedItem] },
      { ...m2, score: 99, items: [...m2.items, taggedItem] },
    ],
    launch: {
      name: "Toy 1.0",
      target: "2027-06-01",
      provenShare: 60,
      definition: [
        {
          id: "core-works",
          text: "The core flow works end to end",
          met: false,
          detail: "item proven-item is at 50%; check watchdog is red",
          items: [
            {
              id: "proven-item",
              name: "Proven item",
              countedProgress: 50,
              met: false,
            },
            { id: "gone-item", name: null, countedProgress: 0, met: false },
          ],
          checks: [{ id: "watchdog", status: "red" as const, met: false }],
        },
        {
          id: "tagged",
          text: "The first tag is released",
          met: true,
          detail: "1 items proven, 1 checks green",
          items: [
            {
              id: "tagged-item",
              name: "Tagged item",
              countedProgress: 100,
              met: true,
            },
          ],
          checks: [{ id: "disk", status: "green" as const, met: true }],
        },
      ],
    },
    graph: {
      nodes: [
        ...graph.nodes.filter((node) => node.id !== "release:v1"),
        {
          id: "release:v1.0.0",
          type: "release" as const,
          label: "v1.0.0",
          status: "done" as const,
        },
        {
          id: "release:launch",
          type: "release" as const,
          label: "Toy 1.0",
          status: "active" as const,
          progress: 60,
          detail: "1 of 2 definition lines met",
        },
      ],
      edges: [
        ...graph.edges.filter((edge) => edge.to !== "release:v1"),
        { from: "milestone:m1", to: "release:v1.0.0", live: false },
        { from: "release:v1.0.0", to: "release:launch", live: false },
        { from: "milestone:m1", to: "release:launch", live: false },
        { from: "milestone:m2", to: "release:launch", live: false },
      ],
    },
  };
})();
