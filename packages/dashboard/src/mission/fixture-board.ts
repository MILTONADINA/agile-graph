import type {
  BoardFlow,
  EvaluatedStory,
  LeadDecision,
  MissionBoard,
  MissionJob,
  RoleCard,
  StageState,
} from "../types";
import { at, fullBoard, launchBoard } from "./fixture";

const ago = (minutes: number) =>
  new Date(Date.parse(at) - minutes * 60_000).toISOString();

const stage = (
  stageId: EvaluatedStory["stages"][number]["stage"],
  state: StageState,
  detail: string,
  extra: Partial<EvaluatedStory["stages"][number]> = {},
) => ({ stage: stageId, state, detail, ...extra });

const job = (id: string, extra: Partial<MissionJob>): MissionJob => ({
  id,
  label: id,
  engine: "toy-engine",
  provider: "toy-provider",
  model: "model-a",
  state: "done",
  started: ago(120),
  ...extra,
});

const role = (
  id: RoleCard["id"],
  title: string,
  owes: number,
  label: string,
  extra: Partial<RoleCard> = {},
): RoleCard => ({
  id,
  title,
  does: `${title} does its part of the work.`,
  filledBy: [],
  owes: { count: owes, label },
  live: 0,
  today: { jobs: 0, seconds: 0 },
  items: [],
  ...extra,
});

const decisions: LeadDecision[] = [
  ["accept", "job:j-build-0", 5],
  ["fix", "job:j-fix", 12],
  ["merge", "story:toy-done", 20],
  ["approve", "story:toy-done", 25],
  ["request-changes", "story:toy-later", 30],
  ["accept", "job:j-review-0", 40],
  ["redo", "job:j-older", 50],
  ["lesson", "check:watchdog", 60],
  ["accept", "job:j-old-2", 70],
  ["decision", "story:toy-build", 80],
].map(([action, key, minutes]) => ({
  at: ago(minutes as number),
  action: action as string,
  target: (key as string).split(":")[1]!,
  key: key as string,
  evidence: `evidence for ${action as string} ${key as string}`,
  by: "model-lead",
}));

const flow: BoardFlow = {
  mergedToday: { count: 2, keys: ["story:toy-done"] },
  openPrs: { count: 2, keys: ["pr:7", "pr:9"] },
  inProgress: { count: 1, keys: ["job:j-build-1"] },
  rejectedToday: { count: 0, keys: [] },
  fixRoundsToday: { count: 1, keys: ["job:j-fix"] },
};

/** A toy board in the shape of the newest engine: every optional field set. */
export const depthBoard: MissionBoard = (() => {
  const base = launchBoard;
  return {
    ...base,
    headline: { ...base.headline, redChecks: 2, ownerOwed: 2 },
    milestones: base.milestones.map((milestone) => ({
      ...milestone,
      items: milestone.items.map((item, index) => ({
        ...item,
        points: 5 - index,
        ...(item.id === "claimed-item" ? { owner: true } : {}),
      })),
    })),
    jobs: [
      job("j-build-1", {
        role: "engineer",
        story: "toy-build",
        state: "running",
        started: ago(10),
        elapsed_s: 600,
        limitSeconds: 1800,
        lastEventAt: ago(2),
        lastNote: "running the parser tests",
        summary: "Write the toy parser",
        effort: "high",
      }),
      job("j-build-0", {
        role: "engineer",
        story: "toy-done",
        verdict: "CLEAN",
        summary: "Write the toy reader",
        resultSummary: "reader added with tests",
        effort: "default (not set)",
        started: ago(100),
        elapsed_s: 900,
        finishedAt: ago(90),
      }),
      job("j-review-0", {
        role: "reviewer",
        story: "toy-done",
        reviews: "j-build-0",
        model: "model-a",
        verdict: "CLEAN",
        summary: "Review the toy reader",
        resultSummary: "no findings",
        elapsed_s: 300,
        finishedAt: ago(60),
      }),
      job("j-fix", {
        role: "engineer",
        story: "toy-later",
        verdict: "REVIEW",
        summary: "Repair the later piece",
        effort: "medium",
        started: ago(45),
        elapsed_s: 400,
        finishedAt: ago(30),
        flags: [
          { level: "review", code: "NO_SUMMARY", detail: "no result summary" },
          {
            level: "review",
            code: "SUPPRESSION_ADDED",
            detail: "adds @ts-ignore",
          },
        ],
      }),
      job("j-old", { label: "old-line", state: "done", verdict: "CLEAN" }),
    ],
    checks: [
      ...base.checks,
      {
        id: "judgement",
        title: "Judgement is configured",
        why: "Without it nothing is judged.",
        status: "not-set-up",
        detail: "no judgement command",
        observedAt: at,
      },
      {
        id: "pr-checks-failing",
        title: "No open pull request has a failing required check",
        why: "A failing required check blocks a merge.",
        status: "red",
        detail: "#7: unit tests failing; coverage 12.3456% is low",
        failingSince: ago(90),
        observedAt: at,
      },
    ],
    lessons: [
      ...base.lessons,
      { n: 3, mistake: "A loose note", rule: "Write it down", at },
    ],
    scoreHistory: [
      { at: ago(2880), share: 20.123 },
      { at: ago(1440), share: 31 },
      { at: ago(5), share: 37.5 },
    ],
    roles: [
      role("owner", "Product owner", 2, "acts only the owner can take", {
        items: [{ key: "owed:o1", text: "Approve the toy plan" }],
      }),
      role("orchestrator", "Orchestrator (lead)", 3, "decisions owed", {
        filledBy: [
          { engine: "toy-engine", model: "model-lead", effort: "max", jobs: 1 },
        ],
        items: [{ key: "job:j-fix", text: "Decide on the repair job" }],
      }),
      role("engineer", "Engineers", 1, "fix rounds waiting", {
        filledBy: [
          { engine: "toy-engine", model: "model-a", effort: "high", jobs: 3 },
        ],
        live: 1,
        today: { jobs: 2, seconds: 1300 },
        items: [{ key: "story:toy-later", text: "Toy later needs a fix" }],
      }),
      role("analyst", "Analysts", 0, "research waiting"),
      role("reviewer", "Code reviewers", 1, "changes waiting for review", {
        filledBy: [{ engine: "toy-engine", model: "model-a", jobs: 1 }],
        today: { jobs: 1, seconds: 300 },
      }),
      role("verifier", "Verifier", 1, "results to verify"),
      role("release", "Release manager", 0, "ready to merge or release"),
      role("watch", "On-call watcher", 2, "red checks"),
    ],
    flow,
    lead: {
      review: {
        at: ago(60 * 30),
        ageSeconds: 60 * 60 * 30,
        overdue: true,
        findings: ["The toy reader has no error path"],
        lessonsOwed: 1,
      },
      decisions,
    },
    next: [
      ...[1, 2, 3, 4, 5, 6, 7].map((n) => ({
        kind: "roadmap",
        rank: n,
        key: n === 1 ? "item:proven-item" : `item:toy-${n}`,
        title: n === 1 ? "Proven item" : `Toy piece ${n}`,
        why: `Toy reason ${n}`,
        who: (n === 2 ? "owner" : "agent") as "owner" | "agent",
        missing: n === 1 ? ["build", "review"] : ["spec"],
        points: n + 0.5,
        blockedBy:
          n === 3 ? [{ key: "item:proven-item", title: "Proven item" }] : [],
      })),
    ],
    owed: [
      {
        id: "o1",
        what: "Approve the toy plan",
        next: "Reply yes or no",
        at,
        kind: "act" as const,
        key: "owed:o1",
      },
      {
        id: "o2",
        class: "needs-owner" as const,
        what: "Answer a toy question",
        next: "Answer it",
        at,
        kind: "note" as const,
      },
    ],
    stories: (base.stories ?? []).map((story) => {
      if (story.id === "toy-build")
        return {
          ...story,
          points: 4.2,
          liveJob: {
            id: "j-build-1",
            summary: "Write the toy parser",
            model: "model-a",
          },
          independence: {
            authors: ["model-a"],
            reviewers: [],
            independent: false,
          },
          stages: [
            stage("spec", "done", "spec is done"),
            stage("build", "active", "build is active", { since: ago(10) }),
            stage("review", "todo", "review is todo"),
            stage("checks", "todo", "No pull request yet"),
            stage("merge", "todo", "merge is todo"),
            stage("release", "todo", "—"),
          ],
        };
      if (story.id === "toy-done")
        return {
          ...story,
          points: 2,
          reviews: [
            {
              verdict: "approve" as const,
              by: "model-a",
              basis: "read the diff",
              at: ago(60),
              job: "j-review-0",
            },
          ],
          independence: {
            authors: ["model-a"],
            reviewers: ["model-a"],
            independent: false,
          },
          jobs: ["j-build-0", "j-review-0"],
        };
      if (story.id === "toy-later")
        return {
          ...story,
          points: 1,
          independence: {
            authors: ["model-a"],
            reviewers: ["model-b"],
            independent: true,
          },
          stages: [
            stage("spec", "done", "spec is done"),
            stage("build", "done", "build is done"),
            stage("review", "blocked", "changes requested", {
              since: ago(180),
              nextAction: "fix the error path",
              who: "agent",
              verification: "verified by lead: tests re-run",
            }),
            stage("checks", "todo", "No pull request yet"),
            stage("merge", "todo", "merge is todo"),
            stage("release", "todo", "release is todo"),
          ],
        };
      return story;
    }),
    prs: [
      {
        number: 7,
        title: "Toy change",
        requiredChecks: [
          { state: "SUCCESS", completedAt: at },
          { state: "FAILURE", completedAt: at },
        ],
        observedAt: at,
        createdAt: ago(60 * 26),
        story: "toy-build",
        item: "proven-item",
        failing: ["unit tests"],
        pending: 1,
        passing: 3,
        behind: 4,
        findingsOpen: 1,
        actor: { kind: "job", text: "the repair job fixes the unit tests" },
        why: "The unit tests fail on the toy change.",
      },
      {
        number: 9,
        title: "Other toy change",
        requiredChecks: [{ state: "SUCCESS", completedAt: at }],
        observedAt: at,
      },
    ],
    timeline: [
      {
        kind: "job",
        at: ago(30),
        detail: "Repair the later piece: failed audit",
        observedAt: at,
        key: "job:j-fix",
        durationSeconds: 400,
        state: "done",
        subject: "Repair the later piece",
      },
      {
        kind: "merge",
        at: ago(24 * 60),
        detail: "abc1234567 feat: toy reader",
        observedAt: at,
        subject: "feat: toy reader",
        sha: "abc1234567890",
      },
      {
        kind: "decision",
        at: ago(90),
        detail: "d1: yes; because",
        observedAt: at,
      },
      {
        kind: "lesson",
        at: ago(95),
        detail: "Lesson 3: Write it down",
        observedAt: at,
      },
      {
        kind: "owner",
        at: ago(100),
        detail: "Owner approved the plan",
        observedAt: at,
      },
    ],
    architecture: {
      bands: ["People", "Interface", "Core"],
      boxes: [
        {
          id: "team",
          title: "The team",
          band: "People",
          items: [],
          progress: null,
          status: "active",
          flags: [],
          kind: "people",
          role: "engineer",
          owes: { count: 3, label: "fix rounds waiting" },
        },
        {
          id: "page",
          title: "Board page",
          band: "Interface",
          items: ["proven-item", "claimed-item", "later-item"],
          itemNames: ["Proven item", "Claimed item", "Later item"],
          progress: 40,
          status: "active",
          flags: [],
          kind: "system",
          live: { check: "watchdog" },
        },
        {
          id: "reader",
          title: "Reader",
          band: "Core",
          items: ["claimed-item"],
          itemNames: ["Claimed item"],
          progress: 0,
          status: "todo",
          flags: [],
        },
      ],
      arrows: [{ from: "page", to: "reader", label: "reads" }],
    },
    graph: {
      nodes: [
        ...base.graph!.nodes.map((node) =>
          node.id === "item:claimed-item"
            ? { ...node, unplanned: true, detail: "no story yet" }
            : node,
        ),
        {
          id: "job:j-extra",
          type: "job" as const,
          label: "extra-task",
          status: "waiting" as const,
        },
      ],
      edges: [
        ...base.graph!.edges,
        { from: "job:j-extra", to: "story:toy-build", live: false },
      ],
      summary: { jobs: 2, stories: 3, items: 3, unplannedItems: 1 },
    },
  };
})();

/** A board with every new field removed, as an older engine sends it. */
export const strippedBoard: MissionBoard = (() => {
  const board = structuredClone(fullBoard) as MissionBoard;
  return board;
})();
