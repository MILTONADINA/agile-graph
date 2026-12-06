import { readFileSync } from "node:fs";
import os from "node:os";
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/mission/config.js";
import { evaluate } from "../src/mission/evaluate.js";
import {
  CHECK_IDS,
  type CheckId,
  type Job,
  type MissionSnapshot,
  type SourceId,
} from "../src/mission/types.js";

const now = new Date("2026-12-03T12:00:00-06:00");
function fixture(): MissionSnapshot {
  return JSON.parse(
    readFileSync(
      new URL("./fixtures/mission/healthy.json", import.meta.url),
      "utf8",
    ),
  ) as MissionSnapshot;
}
function job(patch: Partial<Job> = {}): Job {
  return {
    id: "toy-job",
    label: "Toy",
    engine: "toy",
    provider: "local",
    model: "toy",
    state: "running",
    started: "2026-12-03T11:30:00-06:00",
    cwd: "/toy/job",
    ...patch,
  };
}
function config() {
  const value = defaultConfig();
  value.github = true;
  value.batchBranch = "batch";
  return value;
}
function check(snapshot: MissionSnapshot, id: CheckId) {
  return evaluate(snapshot, config(), now).checks.find(
    (entry) => entry.id === id,
  )!;
}
const mutations: Record<
  Exclude<CheckId, "judgement">,
  (snapshot: MissionSnapshot) => void
> = {
  "merge-gap": (s) => {
    s.lastCommitAt = "2026-12-02T11:59:59-06:00";
  },
  "score-24h": (s) => {
    s.reviews[1]!.score = 75;
  },
  undispositioned: (s) => {
    s.jobs = Array.from(
      { length: config().undispositionedAllowance + 1 },
      (_, i) => job({ id: `ended-${i}`, state: "done" }),
    );
  },
  "jobs-waiting": (s) => {
    s.jobs = [job({ state: "auditing", started: "2026-12-03T10:29:59-06:00" })];
  },
  pipeline: (s) => {
    s.batchCommits = [
      { sha: "abcdef2", subject: "Toy", observedAt: s.observedAt },
    ];
  },
  "green-unmerged": (s) => {
    s.prs = [
      {
        number: 7,
        requiredChecks: [
          { state: "SUCCESS", completedAt: "2026-12-03T07:59:59-06:00" },
        ],
      },
    ];
  },
  "pr-checks-failing": (s) => {
    s.prs = [
      {
        number: 8,
        requiredChecks: [
          { name: "unit tests", state: "FAILURE", completedAt: s.observedAt },
        ],
      },
    ];
  },
  orphans: (s) => {
    s.jobs = [job({ state: "failed" })];
    s.processes.push({
      pid: 12,
      command: "toy",
      cpuPercent: 2,
      cwd: "/toy/job/sub",
    });
  },
  "roadmap-freshness": (s) => {
    s.roadmap!.updated = "2026-12-03T10:59:59-06:00";
  },
  "fix-ratio": (s) => {
    s.dispositions = ["FIX", "FIX", "REDO", "ACCEPT"].map((disposition, i) => ({
      id: `j${i}`,
      disposition: disposition as "FIX" | "REDO" | "ACCEPT",
      evidence: "toy",
      at: s.observedAt,
    }));
  },
  "review-age": (s) => {
    s.reviews = [
      { at: "2026-12-03T09:59:59-06:00", score: 75, findings: [], lessons: [] },
    ];
  },
  disk: (s) => {
    s.disk.freeBytes = 9;
  },
  "cpu-idle": (s) => {
    s.cpuIdlePercent = 9;
  },
  "quiet-job": (s) => {
    s.jobs = [job({ idle_s: 900 })];
  },
  watchdog: (s) => {
    s.watcher = { reply: null };
  },
  "unanswered-anomalies": (s) => {
    s.anomalies = [
      {
        id: "a1",
        class: "orchestrator",
        what: "Toy question",
        next: "Decide",
        at: s.observedAt,
      },
    ];
  },
  "malformed-log": (s) => {
    s.malformedLines = 1;
  },
  "owner-items-aging": (s) => {
    s.anomalies = [
      {
        id: "a1",
        class: "needs-owner",
        what: "Toy question",
        next: "Decide",
        at: "2026-11-20T12:00:00-06:00",
      },
    ];
  },
};

describe("mission checks from evidence", () => {
  it("rejects future heartbeats without hiding a silent overdue job", () => {
    const s = fixture();
    s.jobs = [
      job({
        started: "2026-12-03T09:00:00-06:00",
        lastEventAt: "2026-12-03T12:05:00.001-06:00",
      }),
    ];
    const before = JSON.stringify(s);
    const board = evaluate(s, config(), now);
    expect(board.checks.find((entry) => entry.id === "quiet-job")!.status).toBe(
      "red",
    );
    expect(
      board.checks.find((entry) => entry.id === "jobs-waiting")!.status,
    ).toBe("red");
    expect(board.jobs[0]!.lastEventAt).not.toBe(s.jobs[0]!.lastEventAt);
    expect(board.errors.join(" ")).toMatch(
      /jobs.*toy-job.*lastEventAt.*future/i,
    );
    expect(JSON.stringify(s)).toBe(before);
  });

  it("rejects future starts without dropping the live job or trusting its age", () => {
    const s = fixture();
    s.jobs = [job({ started: "2026-12-03T12:05:00.001-06:00" })];
    const board = evaluate(s, config(), now);
    expect(board.headline.liveJobs).toBe(1);
    expect(
      board.checks.find((entry) => entry.id === "jobs-waiting")!.status,
    ).toBe("red");
    expect(board.errors.join(" ")).toMatch(/jobs.*toy-job.*started.*future/i);
    expect(
      board.timeline.some((entry) => entry.at === s.jobs[0]!.started),
    ).toBe(false);
  });

  it("rejects future finishes, including a finish derived from elapsed time", () => {
    for (const patch of [
      { finishedAt: "2026-12-03T12:05:00.001-06:00" },
      { elapsed_s: 86_400 },
    ]) {
      const s = fixture();
      s.jobs = [job({ state: "done", ...patch })];
      const board = evaluate(s, config(), now);
      expect(board.errors.join(" ")).toMatch(
        /jobs.*toy-job.*finishedAt.*future/i,
      );
      expect(board.jobs[0]!.finishedAt).toBeUndefined();
      expect(
        board.timeline.every(
          (entry) => Date.parse(entry.at) <= now.getTime() + 300_000,
        ),
      ).toBe(true);
    }
  });

  it("does not let a future approval override a valid request for changes", () => {
    const s = fixture();
    s.stories = [{ id: "toy", title: "Toy", item: "core", noSpec: "Toy" }];
    s.jobs = [
      job({
        story: "toy",
        role: "engineer",
        state: "done",
        finishedAt: "2026-12-03T11:00:00-06:00",
        commits: ["abcdef1"],
      }),
    ];
    s.decisions = [
      {
        id: "changes",
        kind: "review",
        story: "toy",
        at: "2026-12-03T11:30:00-06:00",
        verdict: "request-changes",
        by: "reviewer",
        decision: "Fix",
        basis: "Toy",
      },
      {
        id: "approval",
        kind: "review",
        story: "toy",
        at: "2026-12-04T12:00:00-06:00",
        verdict: "approve",
        by: "reviewer",
        decision: "Approve",
        basis: "Toy",
      },
    ];
    const board = evaluate(s, config(), now);
    expect(
      board.stories[0]!.stages.find((entry) => entry.stage === "review")!.state,
    ).toBe("blocked");
    expect(board.stories[0]!.independence.effective!.verdict).toBe(
      "request-changes",
    );
    expect(board.errors.join(" ")).toMatch(/decisions.*approval.*at.*future/i);
    expect(
      board.lead.decisions.some((entry) => entry.action === "approve"),
    ).toBe(false);
  });

  it("does not let a future review make an overdue review look current", () => {
    const s = fixture();
    s.reviews = [
      { at: "2026-12-03T09:00:00-06:00", score: 10, findings: [], lessons: [] },
      {
        at: "2026-12-03T12:05:00.001-06:00",
        score: 100,
        findings: [],
        lessons: [],
      },
    ];
    const board = evaluate(s, config(), now);
    expect(
      board.checks.find((entry) => entry.id === "review-age")!.status,
    ).toBe("red");
    expect(board.lead.review).toMatchObject({
      at: s.reviews[0]!.at,
      overdue: true,
    });
    expect(board.errors.join(" ")).toMatch(/reviews.*at.*future/i);
  });

  it("accepts log timestamps at exactly the existing five-minute skew boundary", () => {
    const s = fixture();
    const at = "2026-12-03T12:05:00-06:00";
    s.jobs = [job({ started: at, lastEventAt: at, finishedAt: at })];
    s.reviews = [{ at, score: 75, findings: [], lessons: [] }];
    s.decisions = [
      { id: "boundary", at, decision: "Toy", basis: "Toy", by: "operator" },
    ];
    const board = evaluate(s, config(), now);
    expect(board.jobs[0]).toMatchObject({
      started: at,
      lastEventAt: at,
      finishedAt: at,
    });
    expect(board.errors).toEqual([]);
    expect(board.lead.review!.at).toBe(at);
  });

  // The judgement check needs configuration; see mission-watch.test.ts.
  for (const id of CHECK_IDS.filter((entry) => entry !== "judgement")) {
    it(`${id} turns red when its evidence violates the rule`, () => {
      const s = fixture();
      mutations[id](s);
      expect(check(s, id).status).toBe("red");
    });
    it(`${id} turns green when its evidence is healthy`, () => {
      expect(check(fixture(), id).status).toBe("green");
    });
  }
  it("returns exactly CHECK_IDS in the required order without mutating inputs", () => {
    const s = fixture();
    const c = config();
    const before = JSON.stringify({ s, c });
    expect(evaluate(s, c, now).checks.map((entry) => entry.id)).toEqual([
      ...CHECK_IDS,
    ]);
    expect(JSON.stringify({ s, c })).toBe(before);
    expect(evaluate(s, c, now)).toEqual(evaluate(s, c, now));
  });
  it("uses configured thresholds and includes exact threshold boundaries", () => {
    const s = fixture();
    s.lastCommitAt = "2026-12-02T12:00:00-06:00";
    s.roadmap!.updated = s.observedAt;
    s.jobs = [job({ state: "starting", started: "2026-12-03T10:30:00-06:00" })];
    s.disk.freeBytes = 10;
    s.cpuIdlePercent = 10;
    s.reviews[0]!.at = "2026-12-03T10:00:00-06:00";
    s.reviews[1]!.score = 74.5;
    expect(
      evaluate(s, config(), now).checks.every(
        (entry) => entry.status === "green" || entry.id === "judgement",
      ),
    ).toBe(true);
    const c = config();
    c.checks["merge-gap"].maxHours = 23;
    expect(evaluate(s, c, now).checks[0]!.status).toBe("red");
  });
  it("score-24h uses the newest review at least 24h old, not a newer review", () => {
    const s = fixture();
    s.reviews.push({
      at: "2026-12-01T12:00:00-06:00",
      score: 0,
      findings: [],
      lessons: [],
    });
    s.reviews[1]!.at = "2026-12-02T12:00:00-06:00";
    s.reviews[1]!.score = 75;
    expect(check(s, "score-24h").status).toBe("red");
    s.reviews = [s.reviews[0]!];
    expect(check(s, "score-24h")).toMatchObject({
      status: "not-set-up",
      detail:
        "not set up: no review is 24 hours old yet, so there is no gain to measure",
    });
  });
  it("undispositioned counts all finished states and reports ids, ignoring live states", () => {
    const s = fixture();
    s.jobs = [
      job({ id: "a", state: "done" }),
      job({ id: "b", state: "killed" }),
      job({ id: "c", state: "failed" }),
      job({ id: "live", state: "auditing" }),
    ];
    const c = config();
    c.undispositionedAllowance = 2;
    expect(
      evaluate(s, c, now).checks.find((v) => v.id === "undispositioned"),
    ).toMatchObject({
      status: "red",
      detail: "3 undispositioned jobs: a, b, c",
    });
    s.dispositions.push({
      id: "c",
      disposition: "NO-WORK",
      evidence: "toy",
      at: s.observedAt,
    });
    expect(
      evaluate(s, c, now).checks.find((v) => v.id === "undispositioned")!
        .status,
    ).toBe("green");
  });
  it("pipeline requires ACCEPT accounting and enforces the configured batch cap", () => {
    const s = fixture();
    mutations.pipeline(s);
    s.jobs = [job({ commits: ["abcdef2"] })];
    s.dispositions = [
      { id: "toy-job", disposition: "FIX", evidence: "toy", at: s.observedAt },
    ];
    expect(check(s, "pipeline").status).toBe("red");
    s.dispositions[0]!.disposition = "ACCEPT";
    expect(check(s, "pipeline").status).toBe("green");
    s.batchCommits = Array.from({ length: 13 }, (_, i) => ({
      sha: `abcdef${i}`,
      subject: "Toy",
      observedAt: s.observedAt,
    }));
    s.jobs[0]!.commits = s.batchCommits.map((v) => v.sha);
    expect(check(s, "pipeline").status).toBe("red");
    const c = config();
    delete c.batchBranch;
    expect(evaluate(s, c, now).pipeline.unaccounted).toEqual([]);
  });
  it("green-unmerged requires every required check passed and old, and respects holds and github off", () => {
    const s = fixture();
    mutations["green-unmerged"](s);
    s.prs[0]!.requiredChecks.push({
      state: "PENDING",
      completedAt: "2026-12-03T07:00:00-06:00",
    });
    expect(check(s, "green-unmerged").status).toBe("green");
    s.prs[0]!.requiredChecks.pop();
    s.decisions = [
      {
        id: "hold",
        at: s.observedAt,
        decision: "Hold",
        basis: "toy",
        by: "operator",
        holdsPr: 7,
      },
    ];
    expect(check(s, "green-unmerged").status).toBe("green");
    s.decisions = [];
    const c = config();
    c.github = false;
    expect(
      evaluate(s, c, now).checks.find((v) => v.id === "green-unmerged"),
    ).toMatchObject({
      status: "not-set-up",
      detail: "not set up: GitHub reads are off",
    });
    s.prs[0]!.requiredChecks = [];
    expect(check(s, "green-unmerged").status).toBe("green");
    s.githubError = "GitHub unavailable";
    expect(check(s, "green-unmerged").status).toBe("red");
  });
  it("orphans includes any time-limited job and avoids sibling-prefix directories", () => {
    const s = fixture();
    s.jobs = [job({ timeLimited: true })];
    s.processes.push({
      pid: 3,
      command: "toy",
      cpuPercent: 1,
      cwd: "/toy/job-extra",
    });
    expect(check(s, "orphans").status).toBe("green");
    s.processes[1]!.cwd = "/toy/job";
    expect(check(s, "orphans").status).toBe("red");
  });
  it("fix-ratio needs four recent dispositions and a share strictly over half", () => {
    const s = fixture();
    mutations["fix-ratio"](s);
    s.dispositions[0]!.disposition = "ACCEPT";
    expect(check(s, "fix-ratio").status).toBe("green");
    s.dispositions[0]!.disposition = "FIX";
    s.dispositions[3]!.at = "2026-11-25T12:00:00-06:00";
    expect(check(s, "fix-ratio").status).toBe("green");
  });
  it("review-age is red without reviews", () => {
    const s = fixture();
    s.reviews = [];
    expect(check(s, "review-age").status).toBe("red");
  });
  it("quiet-job is green with CPU, red at zero CPU, and only evaluates running jobs", () => {
    const s = fixture();
    mutations["quiet-job"](s);
    s.processes.push({
      pid: 2,
      command: "toy",
      cwd: "/toy/job/sub",
      cpuPercent: 0.1,
    });
    expect(check(s, "quiet-job").status).toBe("green");
    s.processes[1]!.cpuPercent = 0;
    expect(check(s, "quiet-job").status).toBe("red");
    s.jobs[0]!.state = "auditing";
    expect(check(s, "quiet-job").status).toBe("green");
  });
  it("owner-items-aging is red only for an old unacknowledged note, and an acknowledgement does not close it", () => {
    const s = fixture();
    expect(check(s, "owner-items-aging").status).toBe("green");
    mutations["owner-items-aging"](s);
    const red = check(s, "owner-items-aging");
    expect(red.status).toBe("red");
    expect(red.detail).toMatch(/a1 \(raised \d+ days ago\)/);
    expect(red.detail).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    s.acks = [{ anomaly: "a1", note: "seen", at: s.observedAt, ack: true }];
    expect(check(s, "owner-items-aging").status).toBe("green");
    // Still owed: seen is not answered.
    const b = evaluate(s, config(), now);
    expect(b.owed.map((v) => v.id)).toEqual(["a1"]);
    expect(b.owed[0]!.acknowledged).toMatchObject({ note: "seen" });
    s.acks = [];
    s.anomalies[0]!.at = s.observedAt;
    expect(check(s, "owner-items-aging").status).toBe("green");
    expect(CHECK_IDS).not.toContain("owner-owed");
  });
  it("unanswered-anomalies matches answer.anomaly and owed includes only unanswered needs-owner", () => {
    const s = fixture();
    mutations["unanswered-anomalies"](s);
    s.anomalies.push({ ...s.anomalies[0]!, id: "a2", class: "needs-owner" });
    expect(evaluate(s, config(), now).owed.map((v) => v.id)).toEqual(["a2"]);
    expect(check(s, "unanswered-anomalies")).toMatchObject({
      status: "red",
      detail: "1 anomalies need an answer",
    });
    s.answers = s.anomalies.map((v) => ({
      anomaly: v.id,
      note: "resolved",
      at: s.observedAt,
    }));
    expect(check(s, "unanswered-anomalies").status).toBe("green");
    expect(evaluate(s, config(), now).owed).toEqual([]);
  });
  it("acceptance includes the entire local until date and expires at the next local date", () => {
    const s = fixture();
    mutations.disk(s);
    const c = config();
    const local = new Date(2026, 11, 3, 23, 59, 59);
    c.accepted = [
      {
        check: "disk",
        reason: "Toy maintenance",
        until: "2026-12-03",
        at: "2026-12-03T00:00:00.000Z",
      },
    ];
    expect(
      evaluate(s, c, local).checks.find((v) => v.id === "disk")!.status,
    ).toBe("accepted");
    const expired = evaluate(s, c, new Date(2026, 11, 4)).checks.find(
      (v) => v.id === "disk",
    )!;
    expect(expired.status).toBe("red");
    expect(expired.detail).toContain("acceptance expired");
    s.disk.freeBytes = 50;
    expect(
      evaluate(s, c, local).checks.find((v) => v.id === "disk")!.status,
    ).toBe("green");
  });
  it("timeline and lessons show job starts, finishes, dispositions and lessons", () => {
    const s = fixture();
    s.merges = [];
    s.decisions = [];
    s.receipts = {};
    s.jobs = [
      {
        id: "job-a",
        label: "toy-task",
        engine: "hermes",
        provider: "example-provider",
        model: "example-model",
        state: "done",
        verdict: "CLEAN",
        started: "2026-12-01T10:00:00Z",
        elapsed_s: 600,
        roadmap_item: "Toy item",
      },
      {
        id: "job-b",
        label: "live-task",
        engine: "hermes",
        provider: "example-provider",
        model: "example-model",
        state: "running",
        started: "2026-12-01T11:00:00Z",
        elapsed_s: 60,
      },
    ];
    s.dispositions = [
      {
        id: "job-a",
        disposition: "ACCEPT",
        evidence: "tests passed",
        at: "2026-12-01T10:20:00Z",
      },
    ];
    s.lessons = [
      { n: 1, mistake: "old", rule: "old rule", at: "2026-11-30T09:00:00Z" },
      { n: 2, mistake: "new", rule: "new rule", at: "2026-12-01T10:30:00Z" },
    ];
    const board = evaluate(s, config(), now);
    expect(board.timeline.map((v) => [v.kind, v.detail])).toEqual([
      ["job", "live-task"],
      ["lesson", "Lesson 2: new rule"],
      ["disposition", "ACCEPT job-a: tests passed"],
      ["job", "toy-task"],
      ["lesson", "Lesson 1: old rule"],
    ]);
    expect(board.lessons.map((lesson) => lesson.n)).toEqual([2, 1]);
  });

  it("every check says in plain words what it measures and why", () => {
    for (const check of evaluate(fixture(), config(), now).checks) {
      expect(check.title).toMatch(/^[A-Z]/);
      expect(check.why).toMatch(/\.$/);
    }
  });

  it("timeline keeps the latest 40 merges, decisions and receipts in date order", () => {
    const s = fixture();
    s.jobs = [];
    s.dispositions = [];
    s.lessons = [];
    s.merges = Array.from({ length: 42 }, (_, i) => ({
      kind: "merge",
      at: new Date(Date.UTC(2026, 10, 1 + i)).toISOString(),
      detail: `merge ${i}`,
      observedAt: s.observedAt,
    }));
    s.decisions = [
      {
        at: "2026-12-23T00:00:00Z",
        id: "d",
        decision: "toy",
        basis: "toy",
        by: "operator",
      },
    ];
    s.receipts.toy = {
      at: "2026-12-24T00:00:00Z",
      command: "test",
      resultLine: "passed",
      exit: 0,
      commit: "abcdef1",
    };
    const timeline = evaluate(
      s,
      config(),
      new Date("2026-12-25T12:00:00-06:00"),
    ).timeline;
    expect(timeline).toHaveLength(40);
    expect(timeline.slice(0, 3).map((v) => v.kind)).toEqual([
      "receipt",
      "decision",
      "merge",
    ]);
    expect(
      timeline.every(
        (entry, i) =>
          !i || Date.parse(timeline[i - 1]!.at) >= Date.parse(entry.at),
      ),
    ).toBe(true);
  });
  it("Next ranks red checks in CHECK_IDS order before jobs and remaining weighted roadmap work", () => {
    const s = fixture();
    mutations.pipeline(s);
    mutations.disk(s);
    s.jobs = [job({ state: "done" })];
    const c = config();
    c.undispositionedAllowance = 0;
    const board = evaluate(s, c, now);
    expect(board.next.slice(0, 3).map((v) => v.evidence)).toEqual([
      "undispositioned",
      "pipeline",
      "disk",
    ]);
    expect(board.next.slice(3).map((v) => v.kind)).toEqual([
      "unaccounted",
      "undispositioned",
      "roadmap",
    ]);
    s.jobs = [
      job({ state: "starting" }),
      job({ id: "audit", state: "auditing" }),
    ];
    expect(evaluate(s, c, now).headline.liveJobs).toBe(2);
  });
  it("redacts the final board across raw and derived fields", () => {
    const s = fixture();
    s.errors = [
      "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
      "/Users/toy-person/repo",
      "toy@example.invalid",
    ];
    s.jobs = [job({ label: "password=toy-super-secret" })];
    s.roadmap!.milestones[0]!.items[0]!.note = "api_key=toy-super-secret";
    const serialized = JSON.stringify(evaluate(s, config(), now));
    expect(serialized).not.toContain(
      "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
    );
    expect(serialized).not.toContain("toy-super-secret");
    expect(serialized).not.toContain("toy-person");
    expect(serialized).not.toContain("toy@example.invalid");
  });

  it("orphans ignores a finished job whose directory is the project root or above it", () => {
    const s = fixture();
    s.processes.push({
      pid: 12,
      command: "toy",
      cpuPercent: 2,
      cwd: "/toy/project/sub",
    });
    for (const cwd of ["/toy/project", "/toy", "/"]) {
      s.jobs = [job({ state: "done", cwd })];
      expect(check(s, "orphans").status, cwd).toBe("green");
    }
    s.jobs = [job({ state: "done", cwd: "/toy/project/sub" })];
    expect(check(s, "orphans").status).toBe("red");
  });
  const dependencies: Record<string, [CheckId, SourceId][]> = {
    jobs: [
      ["undispositioned", "jobs"],
      ["jobs-waiting", "jobs"],
      ["orphans", "jobs"],
      ["quiet-job", "jobs"],
    ],
    other: [
      ["undispositioned", "dispositions"],
      ["fix-ratio", "dispositions"],
      ["pipeline", "dispositions"],
      ["pipeline", "git"],
      ["merge-gap", "git"],
      ["roadmap-freshness", "git"],
      ["roadmap-freshness", "roadmap"],
      ["unanswered-anomalies", "anomalies"],
      ["unanswered-anomalies", "answers"],
      ["score-24h", "reviews"],
      ["review-age", "reviews"],
      ["green-unmerged", "decisions"],
      ["green-unmerged", "github"],
      ["malformed-log", "lessons"],
      ["orphans", "processes"],
      ["quiet-job", "processes"],
      ["disk", "disk"],
      ["cpu-idle", "cpu"],
    ],
  };
  it("a check is red, naming the source, when a source it reads could not be read", () => {
    for (const [id, source] of Object.values(dependencies).flat()) {
      const s = fixture();
      expect(check(s, id).status, `${id} healthy`).toBe("green");
      s.failedSources = [source];
      const result = check(s, id);
      expect(result.status, `${id} with ${source}`).toBe("red");
      expect(result.detail).toContain(`could not read ${source}`);
    }
  });
  it("replaces the project root and the home directory with placeholders on the board", () => {
    const s = fixture();
    s.errors = [
      "failed at /toy/project/logs/jobs.jsonl",
      `${os.homedir()}/notes`,
    ];
    const serialized = JSON.stringify(evaluate(s, config(), now));
    expect(serialized).toContain("failed at [ROOT]/logs/jobs.jsonl");
    expect(serialized).toContain("[HOME]/notes");
    expect(serialized).not.toContain("/toy/project/logs");
  });
});
