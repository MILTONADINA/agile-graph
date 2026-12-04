import type {
  ArchitectureBox,
  EvaluatedStory,
  GraphNode,
  MissionBoard,
  RoleCard,
  StoryStage,
} from "../types";
import { depthBoard } from "./fixture-board";

const ISO = /\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})/g;
const HOUR = 3_600_000;

/** The depth board with every time moved to midday UTC, so "today" is one day in every zone. */
const midday: MissionBoard = JSON.parse(
  JSON.stringify(depthBoard).replace(ISO, (iso) =>
    new Date(Date.parse(iso) - 12 * HOUR).toISOString(),
  ),
);
export const noon = midday.observedAt;
export const minutesAgo = (minutes: number) =>
  new Date(Date.parse(noon) - minutes * 60_000).toISOString();

const stage = (
  id: StoryStage["stage"],
  state: StoryStage["state"],
  detail: string,
  extra: Partial<StoryStage> = {},
): StoryStage => ({ stage: id, state, detail, ...extra });

const withVerify = (
  story: EvaluatedStory,
  verify: StoryStage,
): EvaluatedStory => ({
  ...story,
  stages: story.stages.flatMap((entry) =>
    entry.stage === "review" ? [entry, verify] : [entry],
  ),
});

const verifyOf: Record<string, StoryStage> = {
  "toy-build": stage("verify", "todo", "Waiting for a finished build"),
  "toy-orphan": stage("verify", "todo", "Waiting for a finished build"),
  "toy-later": stage("verify", "waiting", "Waiting for the lead to re-run"),
  "toy-done": stage("verify", "done", "Verified by lead: 412 tests re-run", {
    verifiedBy: "model-lead",
    rerun: "412 tests re-run and green",
    breakCaught: "removed the null guard; the reader test failed",
  }),
};

const copy = (
  base: EvaluatedStory,
  id: string,
  title: string,
  verify: StoryStage,
): EvaluatedStory =>
  withVerify(
    {
      ...base,
      id,
      title,
      stages: base.stages.filter((entry) => entry.stage !== "verify"),
    },
    verify,
  );

const done = midday.stories!.find((story) => story.id === "toy-done")!;
const stories: EvaluatedStory[] = [
  ...midday.stories!.map((story) =>
    withVerify(story, verifyOf[story.id] ?? verifyOf["toy-build"]!),
  ),
  copy(
    {
      ...done,
      stages: done.stages.filter((entry) => entry.stage !== "verify"),
    },
    "toy-partial",
    "Toy partial",
    stage("verify", "done", "Verified by lead: 12 tests re-run", {
      verifiedBy: "model-lead",
      rerun: "12 tests re-run and green",
    }),
  ),
  copy(
    {
      ...done,
      stages: done.stages.filter((entry) => entry.stage !== "verify"),
    },
    "toy-docs",
    "Toy docs",
    stage("verify", "done", "Verified by lead: links checked", {
      verifiedBy: "model-lead",
      rerun: "all links checked",
      breakNotApplicable: "documents only, no behaviour to break",
    }),
  ),
];

const role = (
  id: RoleCard["id"],
  title: string,
  extra: Partial<RoleCard> & { owes?: Partial<RoleCard["owes"]> } = {},
): RoleCard => ({
  id,
  title,
  does: `${title} does its part.`,
  filledBy: [],
  live: 0,
  today: { jobs: 0, seconds: 0 },
  items: [],
  ...extra,
  owes: { count: 0, label: "waiting", ...extra.owes },
});

const roles: RoleCard[] = [
  role("owner", "Product owner", {
    kind: "person",
    filledBy: [{ engine: "person", model: "the product owner", jobs: 0 }],
    owes: { count: 2, label: "acts only the owner can take" },
  }),
  role("orchestrator", "Orchestrator (lead)", {
    kind: "session",
    filledBy: [
      { engine: "toy-session", model: "model-lead", effort: "max", jobs: 1 },
    ],
    owes: { count: 3, label: "decisions owed" },
    today: { jobs: 50, seconds: 0 },
    todayLabel: "50 decisions today",
  }),
  role("engineer", "Engineers", {
    kind: "jobs",
    filledBy: [
      { engine: "toy-engine", model: "model-a", effort: "high", jobs: 3 },
      { engine: "toy-engine", model: "model-b", jobs: 2 },
      { engine: "toy-engine", model: "model-c", jobs: 1 },
      { engine: "toy-engine", model: "model-d", jobs: 1 },
    ],
    owes: { count: 1, label: "fix rounds waiting" },
    live: 1,
    today: { jobs: 2, seconds: 1300 },
  }),
  role("analyst", "Analysts", { kind: "jobs" }),
  role("reviewer", "Code reviewers", {
    kind: "jobs",
    filledBy: [{ engine: "toy-engine", model: "model-a", jobs: 1 }],
    owes: {
      count: 0,
      label: "changes waiting for review",
      unknown: ["GitHub"],
    },
  }),
  role("verifier", "Verifier", {
    kind: "jobs",
    filledBy: [{ engine: "toy-session", model: "model-lead", jobs: 2 }],
    owes: { count: 1, label: "results to verify" },
    today: { jobs: 2, seconds: 0 },
  }),
  role("release", "Release manager", {
    kind: "jobs",
    owes: { count: 0, label: "ready to merge or release" },
  }),
  role("watch", "On-call watcher", {
    kind: "service",
    filledBy: [
      {
        engine: "watcher",
        model: `running since ${minutesAgo(120)}, last poll ${minutesAgo(3)}`,
        jobs: 0,
      },
    ],
    owes: { count: 0, label: "red checks" },
  }),
];

const base = midday;
const m = (n: number) => ({
  id: `m${n}`,
  name: `Toy milestone ${n}`,
  target: `2027-0${n}-15`,
  score: 0,
  observedAt: noon,
  items: [],
});
const firstMilestone = base.milestones[0]!;
const milestones = [
  {
    ...firstMilestone,
    items: [
      ...firstMilestone.items,
      {
        id: "fresh-item",
        name: "Fresh item",
        weight: 1,
        progress: 0,
        countedProgress: 0,
        flags: ["no evidence reference"],
        resolved: false,
        observedAt: noon,
      },
      {
        id: "found-item",
        name: "Found item",
        weight: 1,
        progress: 100,
        evidence: "commit:fff0001",
        countedProgress: 100,
        flags: [],
        resolved: true,
        observedAt: noon,
      },
    ],
  },
  ...base.milestones.slice(1),
  m(3),
  m(4),
  m(5),
  m(6),
];

const graphNodes: GraphNode[] = [
  ...base.graph!.nodes,
  {
    id: "item:found-item",
    type: "item",
    label: "Found item",
    status: "done",
    progress: 100,
    detail: "proven, no story",
  },
  {
    id: "item:fresh-item",
    type: "item",
    label: "Fresh item",
    status: "todo",
    progress: 0,
    unplanned: true,
    detail: "no story yet",
  },
];

const boxAt = (
  id: string,
  title: string,
  band: string,
  extra: Partial<ArchitectureBox> = {},
): ArchitectureBox => ({
  id,
  title,
  band,
  items: [],
  progress: 50,
  status: "active",
  flags: [],
  ...extra,
});
const boxes: ArchitectureBox[] = [
  boxAt("team", "The team", "People", {
    kind: "people",
    role: "engineer",
    progress: null,
    owes: { count: 3, label: "fix rounds waiting" },
  }),
  boxAt("owner-box", "The owner", "People", {
    kind: "people",
    role: "owner",
    progress: null,
    owes: { count: 2, label: "acts only the owner can take" },
  }),
  boxAt("page", "Board page", "Interface", { items: ["proven-item"] }),
  boxAt("cli", "Command line", "Interface"),
  boxAt("mcp", "Tool server", "Interface"),
  boxAt("reader", "Reader", "Core", { items: ["claimed-item"] }),
  boxAt("engine", "Engine", "Core"),
  boxAt("judge", "Judge", "Core"),
  boxAt("store", "Store", "Data"),
  boxAt("index", "Index", "Data"),
  boxAt("watch-box", "Watcher", "Operations"),
  boxAt("ci", "CI", "Operations"),
];
const arrows = [
  ["team", "page", "uses"],
  ["owner-box", "cli", "asks"],
  ["page", "reader", "reads"],
  ["cli", "engine", "runs"],
  ["mcp", "engine"],
  ["engine", "judge", "asks"],
  ["reader", "store", "reads"],
  ["engine", "store", "writes"],
  ["judge", "index"],
  ["store", "watch-box", "watched by"],
  ["watch-box", "ci", "polls"],
  ["ci", "page", "feeds back"],
  ["team", "ci"],
].map(([from, to, label]) => ({
  from: from!,
  to: to!,
  ...(label ? { label } : {}),
}));

export const round3Board: MissionBoard = {
  ...base,
  headline: {
    ...base.headline,
    redChecks: 2,
    checkCounts: { red: 2, total: 5 },
    ownerOwed: 2,
  },
  milestones,
  stories,
  lifecycle: {
    ...base.lifecycle!,
    stages: base.lifecycle!.stages.flatMap((entry) =>
      entry.id === "review"
        ? [
            entry,
            {
              id: "verify" as const,
              title: "Verify",
              owner: "Orchestrator (lead)",
              gate: "Tests re-run by the lead and a deliberate break is caught",
            },
          ]
        : [entry],
    ),
  },
  roles,
  jobs: [
    ...base.jobs,
    {
      id: "j-old-a",
      label: "old-a",
      engine: "toy-engine",
      provider: "toy-provider",
      model: "model-a",
      state: "done",
      role: "engineer",
      started: minutesAgo(200),
      finishedAt: minutesAgo(190),
    },
    {
      id: "j-old-b",
      label: "old-b",
      engine: "toy-engine",
      provider: "toy-provider",
      model: "model-a",
      state: "done",
      role: "engineer",
      started: minutesAgo(180),
      finishedAt: minutesAgo(170),
    },
  ],
  checks: [
    ...base.checks,
    {
      id: "owner-owed",
      title: "Items owed to the owner",
      why: "It cannot fail.",
      status: "green",
      detail: "2 owed",
      observedAt: noon,
    },
    {
      id: "owner-items-aging",
      title: "No owner item is older than 7 days",
      why: "Waiting on the owner stalls the roadmap.",
      status: "red",
      detail: `roadmap updated ${minutesAgo(300)}, last merge ${minutesAgo(180)}`,
      cause: `note o2 has waited since ${minutesAgo(60 * 24 * 9)}`,
      failingSince: minutesAgo(600),
      observedAt: noon,
    },
  ],
  owed: [
    {
      id: "o1",
      what: "Approve the toy plan",
      next: "Reply yes or no",
      at: noon,
      kind: "act",
      key: "owed:o1",
    },
    {
      id: "o2",
      class: "needs-owner",
      what: "Answer a toy question",
      next: "Answer it",
      at: noon,
      kind: "note",
    },
  ],
  anomalies: [
    {
      id: "o2",
      class: "needs-owner",
      what: "Answer a toy question",
      next: "Answer it",
      at: noon,
      answered: false,
    },
    {
      id: "a3",
      class: "orchestrator",
      what: "An agent must answer this",
      next: "Answer it",
      at: noon,
      answered: false,
    },
    {
      id: "a4",
      class: "orchestrator",
      what: "Settled already",
      next: "Nothing",
      at: noon,
      answered: true,
      answer: "Settled in review",
    },
  ],
  next: [
    {
      kind: "roadmap",
      rank: 1,
      key: "item:fresh-item",
      title: "Fresh item",
      why: "no story yet: plan it",
      who: "agent",
      missing: ["spec"],
      points: 2,
      blockedBy: [],
    },
    {
      kind: "roadmap",
      rank: 2,
      key: "item:later-item",
      title: "Later item",
      why: "its story Toy later waits for review",
      who: "agent",
      missing: ["review"],
      points: 1,
      blockedBy: [],
    },
    {
      kind: "roadmap",
      rank: 3,
      key: "item:claimed-item",
      title: "Claimed item",
      why: "needs the owner to approve the plan",
      who: "owner",
      missing: ["evidence"],
      points: 3,
      blockedBy: [{ key: "item:proven-item", title: "Proven item" }],
    },
  ],
  prs: base.prs.map((pr) =>
    pr.number === 7
      ? {
          ...pr,
          behind: 4,
          checks: [
            { name: "unit tests", state: "FAILURE" },
            { name: "lint", state: "IN_PROGRESS" },
            { name: "build", state: "SUCCESS" },
          ],
        }
      : pr,
  ),
  graph: {
    ...base.graph!,
    nodes: graphNodes,
    edges: [...base.graph!.edges],
  },
  architecture: {
    bands: ["People", "Interface", "Core", "Data", "Operations"],
    boxes,
    arrows,
  },
};

/** The same board as an engine that sends none of the round 3 fields. */
export const bareBoard: MissionBoard = (() => {
  const board = structuredClone(round3Board);
  board.lifecycle!.stages = board.lifecycle!.stages.filter(
    (entry) => entry.id !== "verify",
  );
  board.stories = board.stories!.map((story) => ({
    ...story,
    stages: story.stages.filter((entry) => entry.stage !== "verify"),
  }));
  board.roles = board.roles!.map((card) => {
    const copyCard: Partial<RoleCard> = { ...card };
    delete copyCard.kind;
    delete copyCard.todayLabel;
    delete copyCard.incomplete;
    return { ...(copyCard as RoleCard), owes: { ...card.owes } };
  });
  for (const card of board.roles) delete card.owes.unknown;
  delete board.headline.checkCounts;
  for (const pr of board.prs) delete pr.checks;
  for (const check of board.checks) delete check.cause;
  return board;
})();
