import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/mission/config.js";
import { evaluate } from "../src/mission/evaluate.js";
import { redStreak, wakeReasons } from "../src/mission/watch.js";
import type {
  Decision,
  Job,
  MissionBoard,
  MissionSnapshot,
  Story,
} from "../src/mission/types.js";

/** Local noon, so "today" means the same calendar day in any time zone. */
const now = new Date(2026, 11, 3, 12, 0, 0);
const ago = (hours: number) =>
  new Date(now.getTime() - hours * 3_600_000).toISOString();
const SHA = "a".repeat(40);

function fixture(): MissionSnapshot {
  const s = JSON.parse(
    readFileSync(
      new URL("./fixtures/mission/healthy.json", import.meta.url),
      "utf8",
    ),
  ) as MissionSnapshot;
  s.observedAt = now.toISOString();
  s.watcher.reply!.lastPollAt = ago(0.001);
  s.roadmap!.updated = ago(0.5);
  s.lastCommitAt = ago(1);
  s.reviews = [
    { at: ago(1), score: 75, findings: [], lessons: [] },
    { at: ago(30), score: 70, findings: [], lessons: [] },
  ];
  return s;
}
const config = () => {
  const c = defaultConfig();
  c.github = true;
  return c;
};
const story = (patch: Partial<Story> = {}): Story => ({
  id: "s1",
  title: "Toy story",
  item: "next",
  ...patch,
});
function job(patch: Partial<Job> = {}): Job {
  return {
    id: "j1",
    label: "toy",
    engine: "toy",
    provider: "local",
    model: "model-a",
    state: "done",
    role: "engineer",
    story: "s1",
    started: ago(3),
    elapsed_s: 600,
    commits: ["abc1234"],
    ...patch,
  };
}
const review = (patch: Partial<Decision> = {}): Decision => ({
  at: ago(1),
  id: "s1",
  decision: "approve",
  basis: "reads well",
  by: "model-b",
  kind: "review",
  story: "s1",
  verdict: "approve",
  ...patch,
});
function board(patch: Partial<MissionSnapshot> = {}): MissionBoard {
  return evaluate({ ...fixture(), ...patch }, config(), now);
}
const role = (b: MissionBoard, id: string) =>
  b.roles.find((card) => card.id === id)!;

describe("roles: what each card owes now", () => {
  it("lists the roles in a fixed order", () => {
    expect(board().roles.map((r) => r.id)).toEqual([
      "owner",
      "orchestrator",
      "engineer",
      "analyst",
      "reviewer",
      "verifier",
      "release",
      "watch",
    ]);
  });

  it("owner: unanswered needs-owner notes and unproven roadmap acts", () => {
    const s = fixture();
    s.roadmap!.milestones[0]!.items[1]!.owner = true; // "next", progress 0
    s.anomalies = [
      {
        id: "a1",
        class: "needs-owner",
        what: "Pick a name",
        next: "Reply",
        at: ago(2),
      },
      {
        id: "a2",
        class: "needs-owner",
        what: "Answered",
        next: "-",
        at: ago(2),
      },
      {
        id: "a3",
        class: "orchestrator",
        what: "Not the owner's",
        next: "-",
        at: ago(2),
      },
    ];
    s.answers = [{ anomaly: "a2", note: "done", at: ago(1) }];
    const b = evaluate(s, config(), now);
    expect(role(b, "owner").owes).toEqual({
      count: 2,
      label: "acts only the owner can take",
    });
    expect(role(b, "owner").items.map((i) => i.key)).toEqual([
      "owed:a1",
      "owed:act-next",
    ]);
    expect(b.owed.map((o) => [o.id, o.kind])).toEqual([
      ["a1", "note"],
      ["act-next", "act"],
    ]);
    expect(b.headline.ownerOwed).toBe(2);
    // Proven acts are no longer owed.
    s.roadmap!.milestones[0]!.items[1]!.progress = 100;
    expect(evaluate(s, config(), now).owed.map((o) => o.id)).toEqual(["a1"]);
  });

  it("orchestrator: jobs without a decision, its own anomalies and an overdue review", () => {
    const s = fixture();
    s.jobs = [job()];
    s.anomalies = [
      { id: "a3", class: "orchestrator", what: "Odd", next: "-", at: ago(2) },
    ];
    expect(role(evaluate(s, config(), now), "orchestrator").owes.count).toBe(2);
    s.reviews = [];
    const b = evaluate(s, config(), now);
    expect(role(b, "orchestrator").owes.count).toBe(3);
    expect(role(b, "orchestrator").items.map((i) => i.key)).toContain(
      "check:review-age",
    );
  });

  it("engineer: a fix round is owed after request-changes or FIX, unless an engineer is already on it", () => {
    const s = fixture();
    s.stories = [story(), story({ id: "s2", title: "Other", item: "core" })];
    s.jobs = [job(), job({ id: "j2", story: "s2" })];
    s.decisions = [
      review({ verdict: "request-changes", decision: "request-changes" }),
    ];
    s.dispositions = [
      { id: "j2", disposition: "FIX", evidence: "bug", at: ago(1) },
    ];
    const owed = evaluate(s, config(), now);
    expect(role(owed, "engineer").owes).toEqual({
      count: 2,
      label: "fix rounds waiting",
    });
    s.jobs.push(
      job({ id: "j3", state: "running", story: "s1", cwd: undefined }),
    );
    expect(role(evaluate(s, config(), now), "engineer").owes.count).toBe(1);
    expect(role(evaluate(s, config(), now), "engineer").live).toBe(1);
  });

  it("analyst: owes only a story flagged for research", () => {
    const s = fixture();
    s.stories = [story({ research: true })];
    expect(role(evaluate(s, config(), now), "analyst").owes.count).toBe(1);
    s.stories = [story()];
    expect(role(evaluate(s, config(), now), "analyst").owes.count).toBe(0);
  });

  it("reviewer: built and unreviewed, reviewed before the latest work, or reviewed by its own author", () => {
    const s = fixture();
    s.stories = [story()];
    s.jobs = [job({ started: ago(5), elapsed_s: 3600 })]; // finished 4 h ago
    expect(role(evaluate(s, config(), now), "reviewer").owes.count).toBe(1);
    s.decisions = [review({ at: ago(6) })]; // before the work
    expect(role(evaluate(s, config(), now), "reviewer").owes.count).toBe(1);
    s.decisions = [review({ at: ago(1), by: "model-a" })]; // its own author
    const own = evaluate(s, config(), now);
    expect(role(own, "reviewer").items[0]!.text).toContain("own author");
    s.decisions = [review({ at: ago(1), by: "model-b" })];
    expect(role(evaluate(s, config(), now), "reviewer").owes.count).toBe(0);
  });

  it("verifier: a failing required check and results that need review", () => {
    const s = fixture();
    s.stories = [story({ pr: 7 })];
    s.prs = [
      {
        number: 7,
        requiredChecks: [
          { name: "unit", state: "FAILURE", completedAt: ago(1) },
        ],
      },
    ];
    s.jobs = [job({ verdict: "REVIEW" })];
    const b = evaluate(s, config(), now);
    // The build job finished and the lead has not re-run the tests yet.
    expect(role(b, "verifier").owes).toEqual({
      count: 1,
      label: "results to verify",
    });
  });

  it("release: green pull requests not held, and merged stories with no release", () => {
    const s = fixture();
    s.stories = [
      story({ pr: 7 }),
      story({ id: "s2", title: "Merged", item: "core" }),
    ];
    s.prs = [
      {
        number: 7,
        title: "Toy",
        requiredChecks: [
          { name: "unit", state: "SUCCESS", completedAt: ago(1) },
        ],
      },
    ];
    s.trailerIndex = [{ sha: SHA, at: ago(2), roadmap: [], stories: ["s2"] }];
    // Not ready until the review approves: pending approval it owes only the merge.
    expect(role(evaluate(s, config(), now), "release").owes.count).toBe(1);
    s.decisions = [review({ at: ago(1), by: "model-b" })];
    expect(role(evaluate(s, config(), now), "release").owes.count).toBe(2);
    s.decisions = [
      review({ at: ago(1), by: "model-b" }),
      {
        at: ago(1),
        id: "h",
        decision: "hold",
        basis: "wait",
        by: "owner",
        holdsPr: 7,
      },
    ];
    expect(role(evaluate(s, config(), now), "release").owes.count).toBe(1);
  });

  it("watch: counts red checks that are not accepted, and shows the watcher", () => {
    const s = fixture();
    s.disk.freeBytes = 1;
    const b = evaluate(s, config(), now);
    expect(role(b, "watch").owes).toEqual({ count: 1, label: "red checks" });
    expect(role(b, "watch").filledBy[0]!.model).toMatch(
      /^running for .*last poll .* ago$/,
    );
    expect(b.headline.redChecks).toBe(1);
  });

  it("filledBy, live and today count the jobs of each role", () => {
    const s = fixture();
    s.jobs = [
      job({ id: "e1", started: ago(2), elapsed_s: 600, effort: "high" }),
      job({ id: "e2", started: ago(1.5), elapsed_s: 300, effort: "high" }),
      job({ id: "e3", state: "running", started: ago(0.2), cwd: undefined }),
      job({ id: "old", started: ago(40), elapsed_s: 1000 }),
      job({
        id: "r1",
        role: "reviewer",
        model: "model-b",
        started: ago(1),
        elapsed_s: 100,
      }),
    ];
    const b = evaluate(s, config(), now);
    expect(role(b, "engineer").today).toEqual({ jobs: 2, seconds: 900 });
    expect(role(b, "engineer").live).toBe(1);
    expect(role(b, "engineer").filledBy).toEqual([
      { engine: "toy", model: "model-a", effort: "high", jobs: 2 },
      { engine: "toy", model: "model-a", jobs: 1 },
    ]);
    expect(role(b, "reviewer").today.jobs).toBe(1);
  });
});

describe("independence on stories", () => {
  const withReview = (by: string | null) => {
    const s = fixture();
    s.stories = [story()];
    s.jobs = [job()];
    s.decisions = by ? [review({ by })] : [];
    return evaluate(s, config(), now).stories[0]!.independence;
  };
  it("is true when a reviewer is not an author, false when every reviewer wrote it, false with no review", () => {
    expect(withReview("model-b")).toMatchObject({
      authors: ["model-a"],
      reviewers: ["model-b"],
      independent: true,
    });
    expect(withReview("model-a").independent).toBe(false);
    expect(withReview(null)).toEqual({
      authors: ["model-a"],
      reviewers: [],
      independent: false,
      history: [],
    });
  });
  it("takes the reviewer from the review job's model", () => {
    const s = fixture();
    s.stories = [story()];
    s.jobs = [
      job(),
      job({
        id: "r",
        role: "reviewer",
        model: "model-c",
        reviews: "j1",
        story: "s1",
      }),
    ];
    s.decisions = [review({ by: "someone", job: "r" })];
    expect(
      evaluate(s, config(), now).stories[0]!.independence.reviewers,
    ).toEqual(["model-c"]);
  });
});

describe("flow for today", () => {
  it("counts only today, with drawer keys", () => {
    const s = fixture();
    s.stories = [story(), story({ id: "s2", item: "core", title: "Two" })];
    s.trailerIndex = [
      { sha: SHA, at: ago(2), roadmap: [], stories: ["s1"] },
      { sha: "b".repeat(40), at: ago(30), roadmap: [], stories: ["s2"] },
    ];
    s.prs = [{ number: 9, requiredChecks: [] }];
    s.jobs = [
      job({ id: "live", state: "running", cwd: undefined }),
      job({ id: "rej", verdict: "REJECT", started: ago(2), elapsed_s: 60 }),
      job({ id: "rejold", verdict: "REJECT", started: ago(40), elapsed_s: 60 }),
    ];
    s.decisions = [
      review({
        verdict: "request-changes",
        decision: "request-changes",
        at: ago(1),
      }),
      review({
        id: "s2",
        story: "s2",
        verdict: "request-changes",
        at: ago(29),
      }),
    ];
    s.dispositions = [
      { id: "rej", disposition: "FIX", evidence: "x", at: ago(1) },
      { id: "rejold", disposition: "REDO", evidence: "x", at: ago(31) },
    ];
    expect(evaluate(s, config(), now).flow).toEqual({
      mergedToday: { count: 1, keys: ["story:s1"] },
      openPrs: { count: 1, keys: ["pr:9"] },
      inProgress: { count: 1, keys: ["job:live"] },
      rejectedToday: { count: 2, keys: ["story:s1", "job:rej"] },
      fixRoundsToday: { count: 1, keys: ["job:rej"] },
    });
  });
});

describe("lead panel", () => {
  it("shows the newest review, whether it is overdue, and one decision stream", () => {
    const s = fixture();
    s.reviews = [
      {
        at: ago(5),
        score: 50,
        findings: [
          { severity: "high", finding: "no tests", action: "add" },
          "plain",
        ],
        lessons: [],
      },
    ];
    s.lessons = [{ n: 1, mistake: "m", rule: "r", at: ago(3), check: "disk" }];
    s.dispositions = [
      { id: "j1", disposition: "ACCEPT", evidence: "tests pass", at: ago(4) },
    ];
    s.decisions = [
      review({ at: ago(2) }),
      {
        at: ago(6),
        id: "d1",
        decision: "hold",
        basis: "wait",
        by: "lead",
        holdsPr: 3,
      },
    ];
    s.trailerIndex = [{ sha: SHA, at: ago(1), roadmap: [], stories: ["s1"] }];
    const { lead } = evaluate(s, config(), now);
    expect(lead.review).toMatchObject({
      overdue: true,
      ageSeconds: 5 * 3600,
      findings: ["high: no tests", "plain"],
    });
    expect(lead.decisions.map((d) => [d.action, d.key])).toEqual([
      ["merge", "story:s1"],
      ["approve", "story:s1"],
      ["lesson", "check:disk"],
      ["accept", "job:j1"],
      ["decision", "pr:3"],
    ]);
  });
  it("is not overdue when the review is recent; null with no review", () => {
    expect(board().lead.review!.overdue).toBe(false);
    expect(board({ reviews: [] }).lead.review).toBeNull();
  });
  it("keeps at most 50 decisions", () => {
    const s = fixture();
    s.dispositions = Array.from({ length: 70 }, (_, i) => ({
      id: `j${i}`,
      disposition: "ACCEPT" as const,
      evidence: "x",
      at: ago(i / 10),
    }));
    expect(evaluate(s, config(), now).lead.decisions).toHaveLength(50);
  });
});

describe("next", () => {
  function roadmapBoard() {
    const s = fixture();
    s.roadmap!.milestones[0]!.items = [
      {
        id: "core",
        name: "Core",
        weight: 3,
        progress: 100,
        evidence: "commit:abcdef1",
      },
      { id: "b", name: "Blocked", weight: 2, progress: 0, after: ["a"] },
      { id: "a", name: "First", weight: 1, progress: 0 },
      { id: "c", name: "Owner act", weight: 2, progress: 0, owner: true },
    ];
    s.stories = [story({ id: "sa", item: "a", spec: "specs/a.md" })];
    s.specs = { "specs/a.md": true };
    return evaluate(s, config(), now);
  }
  it("puts unblocked items before blocked ones, then by points; points sum to what is left", () => {
    const b = roadmapBoard();
    const items = b.next.filter((n) => n.kind === "roadmap");
    expect(items.map((n) => n.key)).toEqual(["item:c", "item:a", "item:b"]);
    const ranks = items.map((n) => n.rank);
    expect(ranks).toEqual([...ranks].sort((a, b) => a - b));
    expect(new Set(b.next.map((n) => n.rank)).size).toBe(b.next.length);
    const left = 100 - b.headline.provenShare;
    expect(items.reduce((sum, n) => sum + n.points, 0)).toBeCloseTo(left, 0);
    expect(items[2]).toMatchObject({
      blockedBy: [{ key: "item:a", title: "First" }],
      title: "Blocked",
    });
    expect(items[0]!.who).toBe("owner");
  });
  it("names what is missing from the stories that feed an item", () => {
    const items = roadmapBoard().next.filter((n) => n.kind === "roadmap");
    expect(items.find((n) => n.key === "item:a")!.missing).toEqual(["build"]);
    expect(items.find((n) => n.key === "item:c")!.missing).toEqual([
      "evidence",
    ]);
  });
  it("lists red checks first, then jobs needing a decision", () => {
    const s = fixture();
    s.disk.freeBytes = 1;
    s.jobs = [job()];
    const c = config();
    c.undispositionedAllowance = 5;
    const kinds = evaluate(s, c, now).next.map((n) => n.kind);
    expect(kinds.slice(0, 2)).toEqual(["check", "undispositioned"]);
  });
});

describe("pull requests", () => {
  const prBoard = (
    checks: { name?: string; state: string }[],
    extra = {},
    patch: Partial<MissionSnapshot> = {},
  ) => {
    const s = fixture();
    s.stories = [story({ pr: 7 })];
    s.prs = [
      {
        number: 7,
        title: "Toy",
        createdAt: ago(5),
        requiredChecks: checks.map((c) => ({ ...c, completedAt: ago(1) })),
        ...extra,
      },
    ];
    Object.assign(s, patch);
    return evaluate(s, config(), now).prs[0]!;
  };
  it("a failing check names itself and asks an engineer job", () => {
    const pr = prBoard([
      { name: "unit", state: "FAILURE" },
      { name: "lint", state: "SUCCESS" },
    ]);
    expect(pr).toMatchObject({
      story: "s1",
      item: "next",
      failing: ["unit"],
      passing: 1,
      pending: 0,
      title: "Toy",
      why: "A required check is failing: unit",
      actor: { kind: "job" },
    });
  });
  it("pending, no checks yet, behind, findings open, not reviewed and ready each read as one sentence", () => {
    expect(prBoard([{ name: "a", state: "PENDING" }]).why).toMatch(
      /still running/,
    );
    expect(prBoard([]).why).toBe("No checks have been reported yet");
    expect(
      prBoard([{ name: "a", state: "SUCCESS" }], { behind: 3 }).why,
    ).toMatch(/3 commits behind/);
    const changes = prBoard(
      [{ name: "a", state: "SUCCESS" }],
      {},
      {
        decisions: [
          review({ verdict: "request-changes", decision: "request-changes" }),
        ],
      },
    );
    expect(changes).toMatchObject({
      findingsOpen: 1,
      why: "The review asked for changes",
    });
    expect(prBoard([{ name: "a", state: "SUCCESS" }]).why).toBe(
      "It has not been reviewed yet",
    );
    const ready = prBoard(
      [{ name: "a", state: "SUCCESS" }],
      {},
      { decisions: [review()] },
    );
    expect(ready.actor).toEqual({
      kind: "orchestrator",
      text: "The orchestrator merges it",
    });
  });
});

describe("stories", () => {
  it("carry since, nextAction, who, verification, points and the live job", () => {
    const s = fixture();
    s.stories = [story({ pr: 7, spec: "specs/s.md" })];
    s.specs = { "specs/s.md": true };
    s.jobs = [
      job({ started: ago(6), elapsed_s: 3600 }),
      job({
        id: "live",
        state: "running",
        started: ago(0.1),
        summary: "Fix it",
        effort: "max",
        cwd: undefined,
      }),
    ];
    s.dispositions = [
      {
        id: "j1",
        disposition: "ACCEPT",
        evidence: "ran the suite",
        at: ago(4),
      },
    ];
    s.decisions = [
      review({
        at: ago(3),
        verdict: "request-changes",
        decision: "request-changes",
      }),
    ];
    s.prs = [
      {
        number: 7,
        requiredChecks: [{ name: "u", state: "FAILURE", completedAt: ago(2) }],
      },
    ];
    const st = evaluate(s, config(), now).stories[0]!;
    const stage = (id: string) => st.stages.find((x) => x.stage === id)!;
    expect(stage("review")).toMatchObject({
      state: "blocked",
      since: ago(3),
      who: "agent",
    });
    // A newer build job is still running, so there is nothing to verify yet.
    expect(stage("verify")).toMatchObject({ state: "todo" });
    expect(stage("review").nextAction).toMatch(/engineer job fixes/);
    expect(stage("checks")).toMatchObject({ state: "blocked", since: ago(2) });
    expect(stage("build").since).toBe(ago(0.1));
    expect(stage("release")).toMatchObject({ state: "todo", detail: "—" });
    expect(st.points).toBe(25);
    expect(st.liveJob).toEqual({
      id: "live",
      summary: "Fix it",
      model: "model-a",
      effort: "max",
    });
  });
  it("a checks stage with no pull request reads 'No pull request yet'; a release waits on the owner", () => {
    const s = fixture();
    s.stories = [story()];
    const st = evaluate(s, config(), now).stories[0]!;
    expect(st.stages.find((x) => x.stage === "checks")!.detail).toBe(
      "No pull request yet",
    );
    s.trailerIndex = [{ sha: SHA, at: ago(2), roadmap: [], stories: ["s1"] }];
    const merged = evaluate(s, config(), now).stories[0]!;
    expect(merged.stages.find((x) => x.stage === "release")).toMatchObject({
      state: "waiting",
      who: "owner",
    });
  });
});

describe("architecture and map", () => {
  const arch = {
    bands: ["Top"],
    boxes: [
      {
        id: "team",
        title: "Team",
        band: "Top",
        items: [],
        kind: "people" as const,
        role: "reviewer" as const,
      },
      { id: "sys", title: "System", band: "Top", items: ["core", "next"] },
      {
        id: "watch",
        title: "Watch",
        band: "Top",
        items: [],
        live: { check: "disk" as const },
      },
    ],
    arrows: [],
  };
  it("people boxes show what the role owes; progress is weighted; a bound box shows the live check", () => {
    const s = fixture();
    s.architecture = arch;
    s.stories = [story()];
    s.jobs = [job()];
    const boxes = evaluate(s, config(), now).architecture!.boxes;
    expect(boxes[0]).toMatchObject({
      kind: "people",
      progress: null,
      owes: { count: 1, label: "changes waiting for review" },
    });
    expect(boxes[1]).toMatchObject({
      progress: 75,
      itemNames: ["Core", "Next"],
      kind: "system",
    });
    expect(boxes[2]).toMatchObject({ status: "done", live: { check: "disk" } });
    s.disk.freeBytes = 1;
    expect(evaluate(s, config(), now).architecture!.boxes[2]!.status).toBe(
      "flagged",
    );
  });
  it("marks items with no story unplanned and summarises the graph", () => {
    const s = fixture();
    s.stories = [story({ item: "core" })]; // feeds "core"; "next" has none
    s.jobs = [job()];
    const { graph } = evaluate(s, config(), now);
    expect(graph.nodes.find((n) => n.id === "item:next")).toMatchObject({
      status: "todo",
      unplanned: true,
      detail: "no story yet",
    });
    expect(
      graph.nodes.find((n) => n.id === "item:core")!.unplanned,
    ).toBeUndefined();
    expect(graph.summary).toEqual({
      jobs: 1,
      stories: 1,
      items: 2,
      unplannedItems: 1,
    });
  });
  it("roadmap items carry points and needs", () => {
    const s = fixture();
    s.roadmap!.milestones[0]!.items[1]!.after = ["core"];
    const items = evaluate(s, config(), now).milestones[0]!.items;
    expect(items.map((i) => i.points)).toEqual([75, 25]);
    expect(items[1]!.needs).toEqual(["core"]);
  });
});

describe("timeline and headline", () => {
  it("has one entry per job and the other kinds, each with a key", () => {
    const s = fixture();
    s.stories = [story()];
    s.jobs = [
      job({
        summary: "Build",
        resultSummary: "built",
        started: ago(3),
        elapsed_s: 600,
      }),
    ];
    s.dispositions = [
      { id: "j1", disposition: "ACCEPT", evidence: "ok", at: ago(2) },
    ];
    s.decisions = [review({ at: ago(1.5) })];
    s.lessons = [{ n: 1, mistake: "m", rule: "r", at: ago(1), check: "disk" }];
    s.anomalies = [
      { id: "a1", class: "needs-owner", what: "q", next: "n", at: ago(2) },
    ];
    s.answers = [{ anomaly: "a1", note: "yes", at: ago(0.5) }];
    s.merges = [
      {
        kind: "merge",
        at: ago(0.2),
        detail: `${SHA} Toy change`,
        observedAt: s.observedAt,
      },
    ];
    s.trailerIndex = [{ sha: SHA, at: ago(0.2), roadmap: [], stories: ["s1"] }];
    const t = evaluate(s, config(), now).timeline;
    expect(t.filter((e) => e.kind === "job")).toHaveLength(1);
    expect(t.find((e) => e.kind === "job")).toMatchObject({
      key: "job:j1",
      durationSeconds: 600,
      detail: "Build: built",
    });
    expect(t.find((e) => e.kind === "merge")).toMatchObject({
      key: "story:s1",
      sha: SHA,
      subject: "Toy change",
    });
    expect(t.map((e) => e.kind).sort()).toEqual(
      ["disposition", "job", "lesson", "merge", "owner", "review"].sort(),
    );
    expect(t.every((e) => !!e.key)).toBe(true);
  });
  it("counts red checks and keeps checks that are not set up out of the pass count", () => {
    const b = board();
    const counts = b.headline.checkCounts;
    expect(counts.notSetUp).toBeGreaterThan(0);
    expect(counts.pass + counts.red + counts.accepted + counts.notSetUp).toBe(
      b.checks.length,
    );
    expect(counts.total).toBe(b.checks.length);
    expect(counts.pass).toBe(
      b.checks.filter((c) => c.status === "green").length,
    );
  });
});

describe("checks: pr-checks-failing, not-set-up and rounded numbers", () => {
  const find = (b: MissionBoard, id: string) =>
    b.checks.find((c) => c.id === id)!;
  it("pr-checks-failing is red and names the failing checks", () => {
    const s = fixture();
    s.prs = [
      {
        number: 8,
        requiredChecks: [
          { name: "unit tests", state: "FAILURE", completedAt: ago(1) },
          { name: "lint", state: "SUCCESS", completedAt: ago(1) },
        ],
      },
    ];
    expect(find(evaluate(s, config(), now), "pr-checks-failing")).toMatchObject(
      {
        status: "red",
        detail: "#8: unit tests",
      },
    );
    s.prs = [];
    expect(find(evaluate(s, config(), now), "pr-checks-failing").status).toBe(
      "green",
    );
  });
  it("each unconfigured check is not-set-up, never red, and never wakes", () => {
    const s = fixture();
    s.reviews = [{ at: ago(1), score: 75, findings: [], lessons: [] }];
    const off = defaultConfig(); // no github, no batch branch, no judgement
    const b = evaluate(s, off, now);
    for (const id of [
      "judgement",
      "pipeline",
      "score-24h",
      "green-unmerged",
      "pr-checks-failing",
    ])
      expect(find(b, id).status, id).toBe("not-set-up");
    expect(wakeReasons(b, off)).toEqual([]);
  });
  it("rounds the numbers in details to one decimal", () => {
    const s = fixture();
    s.reviews = [{ at: ago(30), score: 74.123456, findings: [], lessons: [] }];
    s.cpuIdlePercent = 3.14159;
    const b = evaluate(s, config(), now);
    expect(find(b, "cpu-idle").detail).toContain("3.1% idle");
    expect(find(b, "score-24h").detail).toMatch(
      /score gain -?\d+(\.\d)? since/,
    );
  });
  it("lessons with a check answer it; others are notes", () => {
    const s = fixture();
    s.lessons = [
      { n: 1, mistake: "m", rule: "r", at: ago(1), check: "disk" },
      { n: 2, mistake: "m", rule: "r", at: ago(1) },
    ];
    const lessons = evaluate(s, config(), now).lessons;
    expect(lessons.find((l) => l.n === 1)!.check).toBe("disk");
    expect(lessons.find((l) => l.n === 2)!.check).toBeUndefined();
  });
});

describe("the watcher's streak counter", () => {
  it("counts the red lines at the end of the log, per check", () => {
    const log = [
      { check: "disk", status: "red" },
      { check: "cpu-idle", status: "red" },
      { check: "disk", status: "green" },
      { check: "disk", status: "red" },
      { check: "disk", status: "red" },
    ];
    expect(redStreak(log, "disk")).toBe(2);
    expect(redStreak(log, "cpu-idle")).toBe(1);
    expect(redStreak(log, "merge-gap")).toBe(0);
  });
});
