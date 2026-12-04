import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/mission/config.js";
import { evaluate } from "../src/mission/evaluate.js";
import type {
  Decision,
  Job,
  MissionSnapshot,
  PullRequest,
  Story,
  StageId,
} from "../src/mission/types.js";

const now = new Date("2026-12-03T12:00:00-06:00");
const SHA = "a".repeat(40);
function fixture(): MissionSnapshot {
  return JSON.parse(
    readFileSync(
      new URL("./fixtures/mission/healthy.json", import.meta.url),
      "utf8",
    ),
  ) as MissionSnapshot;
}
function config(github = true) {
  const value = defaultConfig();
  value.github = github;
  return value;
}
const story = (patch: Partial<Story> = {}): Story => ({
  id: "s1",
  title: "Story one",
  item: "core",
  ...patch,
});
function job(patch: Partial<Job> = {}): Job {
  return {
    id: "j1",
    label: "Toy job",
    engine: "toy",
    provider: "local",
    model: "toy-model",
    state: "running",
    started: "2026-12-03T11:30:00-06:00",
    story: "s1",
    ...patch,
  };
}
const review = (patch: Partial<Decision> = {}): Decision => ({
  at: "2026-12-03T11:00:00-06:00",
  id: "s1",
  decision: "approve",
  basis: "read the diff",
  by: "other-model",
  kind: "review",
  story: "s1",
  verdict: "approve",
  ...patch,
});
const pr = (states: string[], number = 7): PullRequest => ({
  number,
  requiredChecks: states.map((state) => ({
    state,
    completedAt: "2026-12-03T11:00:00-06:00",
  })),
});
function board(patch: Partial<MissionSnapshot>, github = true) {
  const snapshot = { ...fixture(), stories: [story()], ...patch };
  return evaluate(snapshot, config(github), now);
}
function stage(patch: Partial<MissionSnapshot>, id: StageId, github = true) {
  return board(patch, github).stories[0]!.stages.find((s) => s.stage === id)!;
}
const verified = {
  dispositions: [
    {
      id: "j1",
      disposition: "ACCEPT" as const,
      evidence: "Re-ran the suite.",
      break: "flipped an assertion",
      at: "2026-12-03T11:45:00-06:00",
    },
  ],
};
const merged = {
  trailerIndex: [
    {
      sha: SHA,
      at: "2026-12-03T10:00:00-06:00",
      roadmap: [],
      stories: ["s1"],
    },
  ],
};

describe("lifecycle stages", () => {
  it("always lists all seven stages in order, with the table", () => {
    const result = board({});
    expect(result.stories[0]!.stages.map((s) => s.stage)).toEqual([
      "spec",
      "build",
      "review",
      "verify",
      "checks",
      "merge",
      "release",
    ]);
    expect(result.lifecycle.stages.map((s) => [s.id, s.owner])).toEqual([
      ["spec", "Product owner"],
      ["build", "Worker"],
      ["review", "A different model"],
      ["verify", "Orchestrator (lead)"],
      ["checks", "CI"],
      ["merge", "Orchestrator"],
      ["release", "Product owner"],
    ]);
    expect(result.lifecycle.stages[3]!.gate).toBe(
      "Tests re-run by the lead and a deliberate break is caught",
    );
    expect(result.lifecycle.stages[4]!.gate).toBe(
      "Every required check passes on the exact commit",
    );
  });

  it("spec: done only for a spec file that exists", () => {
    const withSpec = { stories: [story({ spec: "specs/a.md" })] };
    expect(
      stage({ ...withSpec, specs: { "specs/a.md": true } }, "spec"),
    ).toMatchObject({
      state: "done",
      evidence: "specs/a.md",
    });
    expect(
      stage({ ...withSpec, specs: { "specs/a.md": false } }, "spec"),
    ).toMatchObject({
      state: "todo",
      detail: "The spec file was not found",
    });
    expect(stage({ ...withSpec, specs: {} }, "spec").state).toBe("todo");
    expect(stage({}, "spec")).toMatchObject({
      state: "todo",
      detail: "No spec is named",
    });
  });

  it("build: active for a live job, done for commits or a PR, else todo", () => {
    const live = stage({ jobs: [job({ effort: "high" })] }, "build");
    expect(live).toMatchObject({ state: "active", evidence: "job j1" });
    expect(live.detail).toContain("toy-model");
    expect(live.detail).toContain("high");
    expect(
      stage({ jobs: [job({ state: "done", commits: ["abc1234"] })] }, "build"),
    ).toMatchObject({ state: "done", evidence: "job j1" });
    // A bare PR number proves nothing: the PR must be observed open, or the story merged.
    expect(
      stage({ stories: [story({ pr: 7 })], prs: [pr([])] }, "build"),
    ).toMatchObject({ state: "done", evidence: "PR #7" });
    expect(
      stage({ stories: [story({ pr: 7 })], ...merged }, "build"),
    ).toMatchObject({ state: "done" });
    expect(
      stage({ stories: [story({ pr: 7 })], prs: [] }, "build"),
    ).toMatchObject({ state: "todo", detail: "PR #7 is not open" });
    expect(
      stage({ stories: [story({ pr: 7 })], prs: [pr([], 8)] }, "build").state,
    ).toBe("todo");
    expect(
      stage({ stories: [story({ pr: 7 })] }, "build", false),
    ).toMatchObject({
      state: "waiting",
      detail: "PR #7 is not verified: GitHub reads are off",
    });
    expect(
      stage(
        { stories: [story({ pr: 7 })], failedSources: ["github"] },
        "build",
      ),
    ).toMatchObject({
      state: "waiting",
      detail: "PR #7 is not verified: could not read GitHub",
    });
    // A finished job with no commits, or a job that only names the item, is nothing.
    expect(stage({ jobs: [job({ state: "done" })] }, "build").state).toBe(
      "todo",
    );
    expect(
      stage(
        {
          jobs: [
            job({
              story: undefined,
              roadmap_item: "core",
              state: "done",
              commits: ["abc1234"],
            }),
          ],
        },
        "build",
      ).state,
    ).toBe("todo");
    expect(stage({}, "build").state).toBe("todo");
  });

  it("review: approve, request-changes, waiting, todo, latest wins, rounds", () => {
    expect(stage({ decisions: [review()] }, "review")).toMatchObject({
      state: "done",
    });
    expect(stage({ decisions: [review()] }, "review").detail).toContain(
      "other-model",
    );
    expect(
      stage(
        { decisions: [review({ verdict: "request-changes", decision: "x" })] },
        "review",
      ).state,
    ).toBe("blocked");
    const rounds = stage(
      {
        decisions: [
          review({ at: "2026-12-03T09:00:00-06:00" }),
          review({
            at: "2026-12-03T10:00:00-06:00",
            verdict: "request-changes",
          }),
        ],
      },
      "review",
    );
    expect(rounds.state).toBe("blocked");
    expect(rounds.detail).toContain("2 review rounds");
    expect(
      stage({ stories: [story({ pr: 7 })], prs: [pr([])] }, "review").state,
    ).toBe("waiting");
    expect(stage({ stories: [story({ pr: 7 })] }, "review").state).toBe("todo");
    expect(stage({ jobs: [job({ state: "done" })] }, "review").state).toBe(
      "waiting",
    );
    expect(stage({}, "review").state).toBe("todo");
    // A review that names the PR counts; another kind of decision does not.
    expect(
      stage(
        {
          stories: [story({ pr: 7 })],
          prs: [pr([])],
          decisions: [review({ story: undefined, pr: 7 })],
        },
        "review",
      ).state,
    ).toBe("done");
    // A review naming a PR that cannot be shown to exist does not count.
    expect(
      stage(
        {
          stories: [story({ pr: 7 })],
          decisions: [review({ story: undefined, pr: 7 })],
        },
        "review",
      ).state,
    ).toBe("todo");
    // Equal timestamps: the later appended record wins, both ways round.
    const tie = (...verdicts: ("approve" | "request-changes")[]) =>
      stage(
        { decisions: verdicts.map((verdict) => review({ verdict })) },
        "review",
      ).state;
    expect(tie("approve", "request-changes")).toBe("blocked");
    expect(tie("request-changes", "approve")).toBe("done");
    // Review rounds are listed in append order, at most the last 20.
    const listed = board({
      decisions: Array.from({ length: 25 }, (_, i) =>
        review({
          basis: `round ${i}`,
          verdict: i % 2 ? "approve" : "request-changes",
        }),
      ),
    }).stories[0]!.reviews;
    expect(listed).toHaveLength(20);
    expect(listed[0]).toEqual({
      verdict: "approve",
      by: "other-model",
      basis: "round 5",
      at: "2026-12-03T11:00:00-06:00",
    });
    expect(listed.at(-1)!.basis).toBe("round 24");
    expect(
      stage({ decisions: [review({ kind: "hold" })] }, "review").state,
    ).toBe("todo");
  });

  it("checks: done, blocked, active, todo, waiting when GitHub is off, merged", () => {
    const withPr = (p: PullRequest) => ({
      stories: [story({ pr: 7 })],
      prs: [p],
    });
    expect(stage(withPr(pr(["SUCCESS", "SUCCESS"])), "checks").state).toBe(
      "done",
    );
    expect(stage(withPr(pr(["SUCCESS", "FAILURE"])), "checks").state).toBe(
      "blocked",
    );
    expect(stage(withPr(pr(["SUCCESS", "PENDING"])), "checks").state).toBe(
      "active",
    );
    expect(stage(withPr(pr([])), "checks").state).toBe("active");
    expect(stage({}, "checks").state).toBe("todo");
    expect(stage({ stories: [story({ pr: 7 })] }, "checks").state).toBe("todo");
    expect(stage(withPr(pr(["SUCCESS"])), "checks", false)).toMatchObject({
      state: "waiting",
      detail: "GitHub reads are off",
    });
    expect(
      stage({ ...withPr(pr(["SUCCESS"])), failedSources: ["github"] }, "checks")
        .state,
    ).toBe("waiting");
    expect(
      stage({ ...merged, stories: [story({ pr: 7 })] }, "checks").state,
    ).toBe("done");
  });

  it("merge: done with a commit naming the story, waiting on a green PR, else todo", () => {
    expect(stage(merged, "merge")).toMatchObject({
      state: "done",
      evidence: "commit aaaaaaa",
      at: "2026-12-03T10:00:00-06:00",
    });
    expect(
      stage({ stories: [story({ pr: 7 })], prs: [pr(["SUCCESS"])] }, "merge")
        .state,
    ).toBe("waiting");
    expect(
      stage({ stories: [story({ pr: 7 })], prs: [pr(["FAILURE"])] }, "merge")
        .state,
    ).toBe("todo");
    expect(stage({}, "merge").state).toBe("todo");
    // A commit that names another story proves nothing.
    expect(
      stage(
        { trailerIndex: [{ ...merged.trailerIndex[0]!, stories: ["s10"] }] },
        "merge",
      ).state,
    ).toBe("todo");
  });

  it("release: done with a tag, waiting when untagged, todo before the merge", () => {
    expect(
      stage(
        { ...merged, tagsByCommit: { [SHA]: ["v0.10.0", "v0.9.0"] } },
        "release",
      ),
    ).toMatchObject({ state: "done", evidence: "tag v0.9.0" });
    expect(stage(merged, "release").state).toBe("waiting");
    expect(stage({}, "release").state).toBe("todo");
  });
});

describe("current stage and funnel", () => {
  it("current is the first stage that is not done, or released", () => {
    expect(board({}).stories[0]!.current).toBe("spec");
    expect(
      board({
        stories: [story({ spec: "s.md" })],
        specs: { "s.md": true },
      }).stories[0]!.current,
    ).toBe("build");
    expect(
      board({
        stories: [story({ spec: "s.md" })],
        specs: { "s.md": true },
        jobs: [job({ state: "done", commits: ["abc1234"] })],
        decisions: [review()],
        ...verified,
        ...merged,
      }).stories[0]!.current,
    ).toBe("release");
    expect(
      board({
        stories: [story({ spec: "s.md" })],
        specs: { "s.md": true },
        jobs: [job({ state: "done", commits: ["abc1234"] })],
        decisions: [review()],
        ...verified,
      }).stories[0]!.current,
    ).toBe("checks");
    const all = board({
      stories: [story({ spec: "s.md", pr: 7 })],
      specs: { "s.md": true },
      jobs: [job({ state: "done", commits: ["abc1234"] })],
      decisions: [review()],
      ...verified,
      prs: [pr(["SUCCESS"])],
      ...merged,
      tagsByCommit: { [SHA]: ["v1.0.0"] },
    });
    expect(all.stories[0]!.current).toBe("released");
    expect(all.stories[0]!.jobs).toEqual(["j1"]);
  });

  it("the funnel counts done, active and blocked stories per stage", () => {
    const result = board({
      stories: [
        story({ id: "s1", pr: 7 }),
        story({ id: "s2", pr: 8 }),
        story({ id: "s3" }),
      ],
      jobs: [job({ id: "j3", story: "s3" })],
      prs: [pr(["SUCCESS"], 7), pr(["FAILURE"], 8)],
    });
    const funnel = (id: StageId) =>
      result.lifecycle.funnel.find((entry) => entry.stage === id)!;
    expect(funnel("build")).toEqual({
      stage: "build",
      done: 2,
      active: 1,
      blocked: 0,
    });
    expect(funnel("checks")).toEqual({
      stage: "checks",
      done: 1,
      active: 0,
      blocked: 1,
    });
    expect(result.lifecycle.funnel.map((entry) => entry.stage)).toHaveLength(7);
  });

  it("flags a story that names an unknown roadmap item", () => {
    const result = board({
      stories: [story({ item: "nope" }), story({ id: "s2" })],
    });
    expect(result.stories[0]!.flags).toEqual(["names an unknown roadmap item"]);
    expect(result.stories[1]!.flags).toEqual([]);
    expect(
      result.graph.edges.some(
        (e) => e.from === "story:s1" && e.to.startsWith("item:"),
      ),
    ).toBe(false);
  });
});

describe("the map", () => {
  const status = (result: ReturnType<typeof board>, id: string) =>
    result.graph.nodes.find((node) => node.id === id)?.status;
  it("builds typed nodes and edges, with statuses from derived state", () => {
    const result = board({
      jobs: [
        job({ id: "live" }),
        job({ id: "rej", state: "done", verdict: "REJECT" }),
        job({ id: "dead", state: "failed" }),
        job({ id: "wait", state: "done" }),
        job({ id: "ok", state: "done" }),
        job({ id: "stray", story: "unknown-story" }),
      ],
      dispositions: [
        {
          id: "ok",
          disposition: "ACCEPT",
          evidence: "e",
          at: "2026-12-03T11:00:00-06:00",
        },
      ],
      ...merged,
      tagsByCommit: { [SHA]: ["v1.0.0"] },
    });
    expect(status(result, "job:live")).toBe("active");
    expect(status(result, "job:rej")).toBe("blocked");
    expect(status(result, "job:dead")).toBe("blocked");
    expect(status(result, "job:wait")).toBe("waiting");
    expect(status(result, "job:ok")).toBe("done");
    expect(result.graph.nodes.find((n) => n.id === "job:stray")).toMatchObject({
      status: "blocked",
      detail: "names no known story",
    });
    expect(result.graph.edges.some((e) => e.from === "job:stray")).toBe(false);
    expect(result.jobs.find((j) => j.id === "stray")!.boardFlags).toEqual([
      "names no known story",
      "has no role",
    ]);
    expect(result.jobs.find((j) => j.id === "live")!.boardFlags).toEqual([
      "has no role",
    ]);
    expect(status(result, "item:core")).toBe("done");
    expect(status(result, "item:next")).toBe("todo");
    expect(status(result, "milestone:m1")).toBe("active");
    expect(
      result.graph.nodes.find((n) => n.id === "milestone:m1")!.progress,
    ).toBe(75);
    expect(result.graph.nodes.find((n) => n.id === "item:core")!.progress).toBe(
      100,
    );
    expect(status(result, "story:s1")).toBe("todo");
    expect(status(result, "release:tag:v1.0.0")).toBe("done");
    const edge = (from: string, to: string) =>
      result.graph.edges.find((e) => e.from === from && e.to === to);
    expect(edge("job:live", "story:s1")?.live).toBe(true);
    expect(edge("job:ok", "story:s1")?.live).toBe(false);
    expect(edge("story:s1", "item:core")?.live).toBe(true);
    expect(edge("item:core", "milestone:m1")?.live).toBe(true);
    expect(edge("item:next", "milestone:m1")?.live).toBe(false);
    expect(edge("milestone:m1", "release:tag:v1.0.0")).toBeDefined();
    expect(result.graph.nodes.map((n) => n.id)).toContain("job:live");
  });
  it("a released story's node is done", () => {
    const result = board({
      stories: [story({ spec: "s.md", pr: 7 })],
      specs: { "s.md": true },
      jobs: [job({ state: "done", commits: ["abc1234"] })],
      decisions: [review()],
      ...verified,
      prs: [pr(["SUCCESS"])],
      ...merged,
      tagsByCommit: { [SHA]: ["v1.0.0"] },
    });
    expect(status(result, "story:s1")).toBe("done");
  });
});

describe("architecture", () => {
  const file = (patch = {}) => ({
    bands: ["Top", "Bottom"],
    boxes: [
      { id: "a", title: "A", band: "Top", items: ["core"] },
      {
        id: "b",
        title: "B",
        subtitle: "sub",
        band: "Bottom",
        items: ["core", "next"],
      },
    ],
    arrows: [{ from: "a", to: "b", label: "uses" }],
    ...patch,
  });
  it("is null when there is no file", () => {
    expect(board({ architecture: null }).architecture).toBeNull();
  });
  it("computes progress as the weighted mean of its items and status from it", () => {
    const { architecture } = board({ architecture: file() });
    expect(architecture!.bands).toEqual(["Top", "Bottom"]);
    expect(architecture!.boxes[0]).toMatchObject({
      progress: 100,
      status: "done",
      flags: [],
    });
    // core weighs 3 at 100 and next weighs 1 at 0: (300 + 0) / 4.
    expect(architecture!.boxes[1]).toMatchObject({
      progress: 75,
      status: "active",
      itemNames: ["Core", "Next"],
      kind: "system",
    });
    expect(architecture!.arrows).toEqual([
      { from: "a", to: "b", label: "uses" },
    ]);
  });
  it("weights each item by its weight", () => {
    const snapshot = fixture();
    snapshot.roadmap!.milestones[0]!.items[1]!.progress = 40;
    const result = evaluate(
      { ...snapshot, architecture: file() },
      config(),
      now,
    );
    expect(result.architecture!.boxes[1]).toMatchObject({
      progress: 85,
      status: "active",
    });
  });
  it("flags unknown items, unknown bands, empty boxes and arrows to unknown boxes", () => {
    const result = board({
      architecture: file({
        boxes: [
          { id: "a", title: "A", band: "Nowhere", items: ["core", "ghost"] },
          { id: "b", title: "B", band: "Top", items: [] },
        ],
        arrows: [
          { from: "a", to: "zzz" },
          { from: "x", to: "y" },
        ],
      }),
    });
    const [a, b] = result.architecture!.boxes;
    expect(a!.status).toBe("flagged");
    expect(a!.progress).toBe(50); // an unknown item counts as no progress
    expect(a!.flags).toEqual(
      expect.arrayContaining([
        "lists unknown item ghost",
        "names unknown band Nowhere",
        "arrow to unknown box zzz",
      ]),
    );
    expect(b).toMatchObject({ status: "flagged", progress: null });
    expect(result.architecture!.arrows).toEqual([]);
    expect(result.errors.filter((e) => e.includes("unknown box"))).toHaveLength(
      2,
    );
  });
});

describe("check history", () => {
  const redDisk = (
    log: { check: string; status: string; at: string }[],
    lessons: MissionSnapshot["lessons"] = [],
  ) => {
    const snapshot = fixture();
    snapshot.disk.freeBytes = 1;
    snapshot.checkLog = log;
    snapshot.lessons = lessons;
    return evaluate(snapshot, config(), now).checks.find(
      (c) => c.id === "disk",
    )!;
  };
  const line = (status: string, at: string, check = "disk") => ({
    check,
    status,
    at,
  });
  it("failingSince is the latest transition to red with no later non-red line", () => {
    const result = redDisk([
      line("red", "2026-12-01T10:00:00-06:00"),
      line("green", "2026-12-01T11:00:00-06:00"),
      line("red", "2026-12-02T10:00:00-06:00"),
      line("red", "2026-12-03T10:00:00-06:00"),
    ]);
    expect(result.status).toBe("red");
    expect(result.failingSince).toBe("2026-12-02T10:00:00-06:00");
  });
  it("is unknown when the log ends non-red or has no line, and then no lesson is owed", () => {
    const stale = redDisk([
      line("red", "2026-12-01T10:00:00-06:00"),
      line("green", "2026-12-01T11:00:00-06:00"),
    ]);
    expect(stale.failingSince).toBeUndefined();
    expect(stale.lessonOwed).toBe(false);
    expect(redDisk([]).lessonOwed).toBe(false);
    expect(
      redDisk([line("red", "2026-12-01T10:00:00-06:00", "cpu-idle")])
        .failingSince,
    ).toBeUndefined();
  });
  it("a lesson owed until one for that check is newer than the failure's start", () => {
    const log = [line("red", "2026-12-02T10:00:00-06:00")];
    const lesson = (n: number, at: string, check?: string) => ({
      n,
      mistake: "m",
      rule: "r",
      at,
      ...(check ? { check } : {}),
    });
    expect(redDisk(log).lessonOwed).toBe(true);
    expect(
      redDisk(log, [lesson(1, "2026-12-02T11:00:00-06:00")]).lessonOwed,
    ).toBe(true);
    expect(
      redDisk(log, [lesson(1, "2026-12-02T11:00:00-06:00", "cpu-idle")])
        .lessonOwed,
    ).toBe(true);
    expect(
      redDisk(log, [lesson(1, "2026-12-02T09:00:00-06:00", "disk")]).lessonOwed,
    ).toBe(true);
    expect(
      redDisk(log, [lesson(1, "2026-12-02T11:00:00-06:00", "disk")]).lessonOwed,
    ).toBe(false);
  });
  it("green checks carry neither field", () => {
    const green = evaluate(fixture(), config(), now).checks.find(
      (c) => c.id === "disk",
    )!;
    expect(green.failingSince).toBeUndefined();
    expect(green.lessonOwed).toBeUndefined();
  });
});

describe("sources", () => {
  it("lists every source with its age and whether it was read", () => {
    const result = board({
      failedSources: ["stories", "git"],
      missingSources: ["jobs"],
      failureDetail: {
        stories: "invalid content",
        jobs: "jobs.jsonl is missing; run `graph-engine mission init`",
      },
    });
    expect(result.sources.map((s) => s.id)).toEqual([
      "roadmap",
      "stories",
      "jobs",
      "dispositions",
      "decisions",
      "reviews",
      "lessons",
      "anomalies",
      "answers",
      "check-log",
      "architecture",
      "git",
      "processes",
      "disk",
      "cpu",
      "github",
    ]);
    const get = (id: string) => result.sources.find((s) => s.id === id)!;
    expect(get("stories")).toMatchObject({
      ok: false,
      detail: "invalid content",
    });
    expect(get("jobs")).toMatchObject({
      ok: false,
      detail: "jobs.jsonl is missing; run `graph-engine mission init`",
    });
    expect(get("git").ok).toBe(false);
    expect(get("roadmap")).toMatchObject({
      ok: true,
      observedAt: fixture().observedAt,
    });
    expect(get("check-log").ok).toBe(true);
  });
});

describe("next release, unlinked jobs and stories without a spec", () => {
  it("has release:launch instead of release:next, linked from every milestone, with tagged releases as waypoints", () => {
    const idle = board({});
    expect(idle.graph.nodes.some((n) => n.id === "release:next")).toBe(false);
    expect(
      idle.graph.nodes.find((n) => n.id === "release:launch"),
    ).toMatchObject({ label: "Launch", type: "release" });
    expect(
      idle.graph.edges.some(
        (e) => e.from === "milestone:m1" && e.to === "release:launch",
      ),
    ).toBe(true);
    const tagged = board({ ...merged, tagsByCommit: { [SHA]: ["v1.0.0"] } });
    expect(tagged.graph.nodes.some((n) => n.id === "release:tag:v1.0.0")).toBe(
      true,
    );
    expect(
      tagged.graph.edges.some(
        (e) => e.from === "release:tag:v1.0.0" && e.to === "release:launch",
      ),
    ).toBe(true);
  });
  it("a job with no story is a blocked node with no edge", () => {
    const result = board({ jobs: [job({ id: "free", story: undefined })] });
    expect(result.graph.nodes.find((n) => n.id === "job:free")).toMatchObject({
      status: "blocked",
      detail: "names no known story",
    });
    expect(result.jobs[0]!.boardFlags).toEqual([
      "names no known story",
      "has no role",
    ]);
  });
  it("noSpec makes the spec stage done; with a spec too it is flagged", () => {
    const only = board({ stories: [story({ noSpec: "tiny fix" })] });
    expect(only.stories[0]!.stages[0]).toMatchObject({
      state: "done",
      detail: "No spec needed: tiny fix",
    });
    expect(only.stories[0]!.flags).toEqual([]);
    const both = board({
      stories: [story({ noSpec: "x", spec: "s.md" })],
      specs: { "s.md": false },
    });
    expect(both.stories[0]!.flags).toEqual(["names both a spec and noSpec"]);
    expect(both.stories[0]!.stages[0]!.state).toBe("todo");
  });
});
