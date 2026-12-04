import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerMissionCommands } from "../src/mission/cli.js";
import { defaultConfig } from "../src/mission/config.js";
import { evaluate } from "../src/mission/evaluate.js";
import type {
  Collectors,
  Decision,
  Disposition,
  Job,
  MissionBoard,
  MissionSnapshot,
  PullRequest,
} from "../src/mission/types.js";

const fixture = () =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/mission/healthy.json", import.meta.url),
      "utf8",
    ),
  ) as MissionSnapshot;
const now = new Date("2026-12-03T12:00:00-06:00");
const ago = (h: number) =>
  new Date(now.getTime() - h * 3_600_000).toISOString();
const job = (patch: Partial<Job> = {}): Job => ({
  id: "j1",
  label: "t",
  engine: "e",
  provider: "p",
  model: "model-a",
  state: "done",
  role: "engineer",
  story: "s1",
  started: ago(5),
  elapsed_s: 3600,
  commits: ["abc1234"],
  ...patch,
});
const snap = () => {
  const s = fixture();
  s.observedAt = now.toISOString();
  s.stories = [{ id: "s1", title: "Toy", item: "next" }];
  return s;
};
const board = (s: MissionSnapshot, patch = {}): MissionBoard =>
  evaluate(s, { ...defaultConfig(), ...patch }, now);
const accept = (patch: Partial<Disposition> = {}): Disposition => ({
  id: "j1",
  disposition: "ACCEPT",
  evidence: "Re-ran the suite. All green.",
  at: ago(3),
  ...patch,
});
const verify = (b: MissionBoard) =>
  b.stories[0]!.stages.find((x) => x.stage === "verify")!;
const role = (b: MissionBoard, id: string) => b.roles.find((r) => r.id === id)!;
const review = (patch: Partial<Decision> = {}): Decision => ({
  at: ago(2),
  id: "s1",
  decision: "approve",
  basis: "ok",
  by: "model-b",
  kind: "review",
  story: "s1",
  verdict: "approve",
  ...patch,
});
const pr = (number: number, states: string[]): PullRequest => ({
  number,
  title: `PR ${number}`,
  requiredChecks: states.map((state, i) => ({
    name: `check-${i}`,
    state,
    completedAt: ago(10),
  })),
});

describe("the verify stage needs two facts", () => {
  it("a re-run with a caught break is done; with a reason no break applies it is done", () => {
    const s = snap();
    s.jobs = [job()];
    s.dispositions = [accept({ break: "flipped the assertion" })];
    expect(verify(board(s))).toMatchObject({
      state: "done",
      detail: "Verified by lead: Re-ran the suite.",
      breakCaught: "flipped the assertion",
      rerun: "Re-ran the suite.",
      verifiedBy: "the orchestrating session",
    });
    s.dispositions = [accept({ noBreak: "documents only" })];
    expect(verify(board(s))).toMatchObject({
      state: "done",
      breakNotApplicable: "documents only",
    });
  });
  it("a re-run alone is partial, never done", () => {
    const s = snap();
    s.jobs = [job()];
    s.dispositions = [accept()];
    expect(verify(board(s))).toMatchObject({
      state: "active",
      detail: "Partial: no break shown",
    });
    expect(role(board(s), "verifier").items[0]!.state).toBe("partial");
  });
  it("FIX and REDO block, no disposition waits, no finished job is todo", () => {
    const s = snap();
    expect(verify(board(s)).state).toBe("todo");
    s.jobs = [job()];
    expect(verify(board(s)).state).toBe("waiting");
    s.dispositions = [accept({ disposition: "FIX" })];
    expect(verify(board(s)).state).toBe("blocked");
    s.dispositions = [accept({ disposition: "REDO" })];
    expect(verify(board(s)).state).toBe("blocked");
  });
  it("a disposition recorded before the job finished does not count, nor does one for an older job", () => {
    const s = snap();
    s.jobs = [job()];
    s.dispositions = [accept({ at: ago(9), break: "x" })];
    expect(verify(board(s)).state).toBe("waiting");
    s.jobs = [job(), job({ id: "j2", started: ago(2), elapsed_s: 60 })];
    s.dispositions = [accept({ break: "x" })];
    expect(verify(board(s)).state).toBe("waiting");
  });
  it("the verifier owes stories waiting, blocked or partial, and counts today's dispositions", () => {
    const s = snap();
    s.jobs = [job()];
    expect(role(board(s), "verifier").owes).toMatchObject({ count: 1 });
    s.dispositions = [accept({ break: "x" })];
    const card = role(
      board(s, { orchestrator: { engine: "claude", model: "opus" } }),
      "verifier",
    );
    expect(card.owes.count).toBe(0);
    expect(card.today).toEqual({ jobs: 1, seconds: 0 });
    expect(card.filledBy).toEqual([
      { engine: "claude", model: "opus", jobs: 1 },
    ]);
    expect(board(s).lead.decisions[0]).toMatchObject({
      action: "accept",
      break: "x",
    });
  });
});

describe("the disposition command takes --break or --no-break", () => {
  let base: string;
  let root: string;
  const collectors: Collectors = {
    now: () => now,
    git: async () => ({ code: 0, stdout: "" }),
    gh: async () => ({ code: 0, stdout: "[]" }),
    processes: async () => [],
    disk: async () => ({ freeBytes: 90, totalBytes: 100 }),
    cpuIdlePercent: async () => 95,
    probeWatcher: async () => null,
  };
  const cli = async (...args: string[]) => {
    const program = new Command().exitOverride();
    registerMissionCommands(program, collectors, async () => undefined);
    process.exitCode = 0;
    const quiet = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
      await program.parseAsync(["mission", ...args, "--root", root], {
        from: "user",
      });
    } finally {
      process.stderr.write = quiet;
    }
    const code = process.exitCode ?? 0;
    process.exitCode = 0;
    return code;
  };
  const rows = async (file: string) =>
    (await readFile(path.join(root, ".graph/mission", file), "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((row) => JSON.parse(row) as Record<string, unknown>);
  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), "mission-r3-")));
    root = path.join(base, "p");
    await mkdir(path.join(root, ".graph/mission"), { recursive: true });
    for (const name of ["jobs", "dispositions", "decisions"])
      await writeFile(path.join(root, ".graph/mission", `${name}.jsonl`), "");
    await writeFile(
      path.join(root, ".graph/mission/jobs.jsonl"),
      `${JSON.stringify(job())}\n`,
    );
  });
  afterEach(() => rm(base, { recursive: true, force: true }));

  it("records break, noBreak, or neither, and refuses both or either on a non-ACCEPT", async () => {
    expect(
      await cli(
        "disposition",
        "j1",
        "ACCEPT",
        "--evidence",
        "ran",
        "--break",
        "flipped it",
      ),
    ).toBe(0);
    expect(
      await cli(
        "disposition",
        "j1",
        "ACCEPT",
        "--evidence",
        "ran",
        "--no-break",
        "docs only",
      ),
    ).toBe(0);
    expect(await cli("disposition", "j1", "ACCEPT", "--evidence", "ran")).toBe(
      0,
    );
    expect(
      await cli(
        "disposition",
        "j1",
        "ACCEPT",
        "--evidence",
        "ran",
        "--break",
        "a",
        "--no-break",
        "b",
      ),
    ).toBe(2);
    expect(
      await cli("disposition", "j1", "FIX", "--evidence", "no", "--break", "a"),
    ).toBe(2);
    const written = await rows("dispositions.jsonl");
    expect(written).toHaveLength(3);
    expect(written[0]).toMatchObject({ break: "flipped it" });
    expect(written[0]).not.toHaveProperty("noBreak");
    expect(written[1]).toMatchObject({ noBreak: "docs only" });
    expect(written[2]).not.toHaveProperty("break");
  });

  it("hold records a stacking line, refuses a PR held under itself, and --release ends it", async () => {
    expect(await cli("hold", "5", "--under", "5", "--reason", "x")).toBe(2);
    expect(await cli("hold", "5", "--reason", "x")).toBe(2);
    expect(await cli("hold", "5", "--under", "6")).toBe(2);
    expect(await rows("decisions.jsonl")).toEqual([]);
    expect(
      await cli("hold", "5", "--under", "6", "--reason", "CI runs on the top"),
    ).toBe(0);
    expect(await cli("hold", "5", "--release")).toBe(0);
    expect(await cli("hold", "5", "--release", "--under", "6")).toBe(2);
    const [held, released] = await rows("decisions.jsonl");
    expect(held).toMatchObject({
      kind: "hold",
      holdsPr: 5,
      under: 6,
      reason: "CI runs on the top",
    });
    expect(released).toMatchObject({ kind: "hold-release", holdsPr: 5 });
  });
});

describe("a pull request stacked under another is not counted while the upper one is open", () => {
  const hold = (patch: Partial<Decision> = {}): Decision => ({
    at: ago(1),
    id: "hold-5",
    kind: "hold",
    holdsPr: 5,
    under: 6,
    reason: "CI runs on #6",
    decision: "hold",
    basis: "stacked",
    by: "orchestrator",
    ...patch,
  });
  const stacked = (
    decisions: Decision[],
    prs = [pr(5, ["FAILURE"]), pr(6, ["SUCCESS"])],
  ) => {
    const s = snap();
    s.stories = [
      { id: "s1", title: "Low", item: "next", pr: 5 },
      { id: "s2", title: "Top", item: "core", pr: 6 },
    ];
    s.prs = prs;
    s.decisions = decisions;
    return board(s, { github: true });
  };
  const check = (b: MissionBoard, id: string) =>
    b.checks.find((c) => c.id === id)!;
  it("without a hold the lower PR's failing check is red", () => {
    expect(check(stacked([]), "pr-checks-failing").status).toBe("red");
  });
  it("held under an open PR: excluded from the checks, the release debt and annotated", () => {
    const b = stacked([hold()]);
    expect(check(b, "pr-checks-failing").status).toBe("green");
    const low = b.prs.find((p) => p.number === 5)!;
    expect(low.held).toEqual({ under: 6, reason: "CI runs on #6" });
    expect(low.why).toBe("stacked under #6: its checks run there");
    expect(low.actor).toMatchObject({ kind: "pr", pr: 6 });
    // Only the top PR is green-unmerged; the stacked one is left out.
    expect(check(b, "green-unmerged").detail).toBe("green unmerged PRs: 6");
  });
  it("green-unmerged and the release debt skip a stacked green PR", () => {
    const green = [pr(5, ["SUCCESS"]), pr(6, ["SUCCESS"])];
    const open = stacked(
      [review({ story: "s1", id: "s1" }), review({ story: "s2", id: "s2" })],
      green,
    );
    expect(role(open, "release").owes.count).toBe(2);
    const held = stacked(
      [
        hold(),
        review({ story: "s1", id: "s1" }),
        review({ story: "s2", id: "s2" }),
      ],
      green,
    );
    expect(role(held, "release").owes.count).toBe(1);
    expect(role(held, "release").items.map((i) => i.key)).toEqual(["pr:6"]);
  });
  it("a release line ends the hold; the newest line wins", () => {
    const b = stacked([
      hold(),
      hold({ id: "r", kind: "hold-release", at: ago(0.5) }),
    ]);
    expect(check(b, "pr-checks-failing").status).toBe("red");
    expect(b.prs.find((p) => p.number === 5)!.held).toBeUndefined();
  });
  it("when the upper PR is merged or closed nothing is excluded any more", () => {
    const b = stacked([hold()], [pr(5, ["FAILURE"])]);
    expect(check(b, "pr-checks-failing").status).toBe("red");
    expect(b.prs[0]!.held).toBeUndefined();
  });
  it("a decision with holdsPr and no kind keeps its old meaning", () => {
    const b = stacked([{ ...hold(), kind: undefined, under: undefined }]);
    expect(check(b, "pr-checks-failing").status).toBe("red");
    expect(b.prs.find((p) => p.number === 5)!.why).toMatch(
      /^Held by a decision/,
    );
  });
});

describe("release readiness needs every check passed and an approving review", () => {
  const withPr = (states: string[], decisions: Decision[]) => {
    const s = snap();
    s.stories = [{ id: "s1", title: "Toy", item: "next", pr: 7 }];
    s.prs = [pr(7, states)];
    s.decisions = decisions;
    return role(board(s, { github: true }), "release");
  };
  it("pending, failing, unreviewed and change-requested are not ready", () => {
    expect(withPr(["SUCCESS", "PENDING"], [review()]).owes.count).toBe(0);
    expect(withPr(["SUCCESS", "FAILURE"], [review()]).owes.count).toBe(0);
    expect(withPr(["SUCCESS"], []).owes.count).toBe(0);
    expect(
      withPr(["SUCCESS"], [review({ verdict: "request-changes" })]).owes.count,
    ).toBe(0);
    const ready = withPr(["SUCCESS", "SUCCESS"], [review()]);
    expect(ready.owes).toEqual({
      count: 1,
      label: "ready to merge or release",
    });
  });
});

describe("role cards say what each role is", () => {
  it("kinds, the lead's identity and decisions today, and a plain watcher", () => {
    const s = snap();
    s.dispositions = [accept({ at: ago(1) }), accept({ at: ago(2), id: "j9" })];
    s.reviews = [{ at: ago(1), findings: [], lessons: [] }];
    s.decisions = [
      review({ by: "orchestrator", at: ago(1) }),
      review({ by: "model-b", at: ago(1) }),
    ];
    const b = board(s, {
      orchestrator: { engine: "claude", model: "opus", effort: "high" },
    });
    expect(b.roles.map((r) => [r.id, r.kind])).toEqual([
      ["owner", "person"],
      ["orchestrator", "session"],
      ["engineer", "jobs"],
      ["analyst", "jobs"],
      ["reviewer", "jobs"],
      ["verifier", "jobs"],
      ["release", "jobs"],
      ["watch", "service"],
    ]);
    const lead = role(b, "orchestrator");
    expect(lead.filledBy).toEqual([
      { engine: "claude", model: "opus", effort: "high", jobs: 4 },
    ]);
    expect(lead.today).toEqual({ jobs: 4, seconds: 0 });
    expect(lead.todayLabel).toBe("4 decisions today");
    expect(role(board(snap()), "orchestrator").filledBy[0]!.model).toBe(
      "the orchestrating session",
    );
    const text = role(b, "watch").filledBy[0]!.model;
    expect(text).toMatch(/^running (for .*, )?last poll .* ago$/);
    expect(text).not.toMatch(/\d{4}-\d{2}|unknown/);
    const off = snap();
    off.watcher = { reply: null };
    expect(role(board(off), "watch").filledBy[0]!.model).toBe("not running");
  });
});

describe("next entries say what is needed", () => {
  const items = (s: MissionSnapshot) =>
    board(s).next.filter((n) => n.kind === "roadmap");
  it("names the story and its first open stage, or says plan it", () => {
    const s = snap();
    s.stories = [{ id: "s1", title: "Toy", item: "next", noSpec: "none" }];
    s.jobs = [job()];
    s.decisions = [];
    const next = items(s).find((n) => n.key === "item:next")!;
    expect(next.why).toBe("its story Toy waits for review");
    expect(next.rank).toBeGreaterThan(0);
    s.stories = [];
    expect(items(s).find((n) => n.key === "item:next")!.why).toBe(
      "no story yet: plan it",
    );
  });
  it("owner items say what the owner does; blocked items sort after, with blockedBy", () => {
    const s = snap();
    s.roadmap!.milestones[0]!.items = [
      {
        id: "act",
        name: "Cut the tag",
        weight: 1,
        progress: 0,
        owner: true,
        note: "Tag v1",
        observedAt: s.observedAt,
      },
      {
        id: "late",
        name: "Late",
        weight: 9,
        progress: 0,
        after: ["act"],
        observedAt: s.observedAt,
      },
      {
        id: "free",
        name: "Free",
        weight: 1,
        progress: 0,
        observedAt: s.observedAt,
      },
    ] as never;
    s.stories = [];
    const next = items(s);
    expect(next.find((n) => n.key === "item:act")!.why).toBe(
      "needs the owner: Tag v1",
    );
    const late = next.find((n) => n.key === "item:late")!;
    expect(late.blockedBy).toEqual([{ key: "item:act", title: "Cut the tag" }]);
    expect(next.indexOf(late)).toBeGreaterThan(
      next.findIndex((n) => n.key === "item:free"),
    );
    expect(next.map((n) => n.rank)).toEqual(
      next.map((_, i) => next[0]!.rank + i),
    );
  });
});

describe("the map and the architecture", () => {
  it("unplanned is only for unfinished items with no story", () => {
    const s = snap();
    s.stories = [];
    const nodes = board(s).graph.nodes.filter((n) => n.type === "item");
    expect(nodes.find((n) => n.id === "item:next")).toMatchObject({
      unplanned: true,
      detail: "no story yet",
    });
    expect(nodes.find((n) => n.id === "item:core")).toMatchObject({
      unplanned: false,
      detail: "proven, no story",
      status: "done",
    });
    expect(board(s).graph.summary.unplannedItems).toBe(1);
  });
  it("a people box reads its role and has no progress", () => {
    const s = snap();
    s.architecture = {
      bands: ["People"],
      boxes: [
        {
          id: "owner",
          title: "Owner",
          band: "People",
          items: [],
          kind: "people",
          role: "owner",
        },
      ],
      arrows: [],
    };
    const box = board(s).architecture!.boxes[0]!;
    expect(box).toMatchObject({
      kind: "people",
      role: "owner",
      progress: null,
      itemNames: [],
    });
    expect(box.owes).toEqual({
      count: 0,
      label: "acts only the owner can take",
    });
  });
});

describe("a merged pull request closes checks and merge", () => {
  let base: string;
  let root: string;
  const MAIN = "c".repeat(40);
  const MERGE = "d".repeat(40);
  beforeEach(async () => {
    base = await realpath(
      await mkdtemp(path.join(tmpdir(), "mission-merged-")),
    );
    root = path.join(base, "p");
    await mkdir(path.join(root, ".graph/mission"), { recursive: true });
    await writeFile(
      path.join(root, ".graph/mission/stories.json"),
      JSON.stringify({
        stories: [{ id: "s1", title: "Toy", item: "core", pr: 5 }],
      }),
    );
  });
  afterEach(() => rm(base, { recursive: true, force: true }));
  const read = async (view: string, ancestor: number, reads: string[] = []) => {
    const { collect } = await import("../src/mission/collectors.js");
    const config = { ...defaultConfig(), github: true };
    const collectors: Collectors = {
      now: () => now,
      git: async (args) => {
        if (args[0] === "show-ref") return { code: 0, stdout: MAIN };
        if (args[0] === "cat-file") return { code: 0, stdout: "commit" };
        if (args[0] === "merge-base") return { code: ancestor, stdout: "" };
        return { code: 0, stdout: "" };
      },
      gh: async (args) => {
        reads.push(args.slice(0, 3).join(" "));
        return args[1] === "view"
          ? { code: 0, stdout: view }
          : { code: 0, stdout: "[]" };
      },
      processes: async () => [],
      disk: async () => ({ freeBytes: 90, totalBytes: 100 }),
      cpuIdlePercent: async () => 95,
      probeWatcher: async () => null,
    };
    return evaluate(await collect(root, config, collectors), config, now);
  };
  const stages = (b: MissionBoard) => b.stories[0]!.stages;
  const merged = JSON.stringify({
    state: "MERGED",
    mergeCommit: { oid: MERGE },
    mergedAt: "2026-12-03T09:00:00Z",
  });
  it("done when GitHub says MERGED and git says the commit is on main", async () => {
    const b = await read(merged, 0);
    expect(stages(b).find((s) => s.stage === "checks")).toMatchObject({
      state: "done",
      detail: "Merged, checks passed at merge",
    });
    expect(stages(b).find((s) => s.stage === "merge")).toMatchObject({
      state: "done",
      detail: `Commit ${MERGE.slice(0, 7)} on main, 2026-12-03T09:00:00Z`,
    });
  });
  it("not done when the commit is not on main, when the pull request is only closed, or when it cannot be read", async () => {
    for (const [view, ancestor] of [
      [merged, 1],
      [
        JSON.stringify({ state: "CLOSED", mergeCommit: null, mergedAt: null }),
        0,
      ],
      ["not json", 0],
    ] as const) {
      const b = await read(view, ancestor);
      expect(stages(b).find((s) => s.stage === "merge")!.state).not.toBe(
        "done",
      );
      expect(stages(b).find((s) => s.stage === "checks")!.state).not.toBe(
        "done",
      );
    }
  });
  it("is not read with GitHub off", async () => {
    const reads: string[] = [];
    const { collect } = await import("../src/mission/collectors.js");
    const collectors: Collectors = {
      now: () => now,
      git: async () => ({ code: 0, stdout: "" }),
      gh: async (args) => {
        reads.push(args[1]!);
        return { code: 0, stdout: "[]" };
      },
      processes: async () => [],
      disk: async () => ({ freeBytes: 1, totalBytes: 2 }),
      cpuIdlePercent: async () => 50,
      probeWatcher: async () => null,
    };
    await collect(root, defaultConfig(), collectors);
    expect(reads).toEqual([]);
  });
});

describe("check details speak in human times", () => {
  it("no check detail carries a raw timestamp", () => {
    const s = snap();
    s.jobs = [job({ state: "running", cwd: "/toy/w", started: ago(1) })];
    s.jobActivity = { j1: { changedAt: null, paths: 0 } };
    s.anomalies = [
      { id: "a1", class: "needs-owner", what: "q", next: "n", at: ago(24 * 9) },
    ];
    for (const entry of board(s).checks)
      expect(entry.detail, entry.id).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
    expect(
      board(s).checks.find((c) => c.id === "roadmap-freshness")!.detail,
    ).toMatch(/^roadmap updated .* ago, last merge .* ago$/);
    expect(board(s).checks.find((c) => c.id === "score-24h")!.detail).toMatch(
      /since the review .* ago$/,
    );
  });
});

describe("the orphans check names processes and spares live jobs", () => {
  const orphanBoard = (extra: Partial<MissionSnapshot>) => {
    const s = snap();
    s.jobs = [job({ id: "old", state: "done", cwd: "/toy/old" })];
    s.processes = [
      {
        pid: 10,
        ppid: 1,
        command: "node",
        cpuPercent: 1,
        cwd: "/toy/old/sub",
        ageSeconds: 7200,
      },
    ];
    Object.assign(s, extra);
    return board(s).checks.find((c) => c.id === "orphans")!;
  };
  it("names the command, its age and its folder, not a bare pid", () => {
    const result = orphanBoard({});
    expect(result.status).toBe("red");
    expect(result.detail).toBe(
      "1 process left by finished jobs: node (running 2 h, in [ROOT]/../old/sub)".replace(
        "[ROOT]/../old/sub",
        "/toy/old/sub",
      ),
    );
  });
  it("a process whose ancestor is in a live job's folder or is its recorded process is not an orphan", () => {
    const live = job({
      id: "live",
      state: "running",
      cwd: "/toy/live",
      pid: 99,
    });
    const old = job({ id: "old", state: "done", cwd: "/toy/old" });
    const child = {
      pid: 10,
      ppid: 99,
      command: "node",
      cpuPercent: 1,
      cwd: "/toy/old/sub",
    };
    expect(
      orphanBoard({
        jobs: [old, live],
        processes: [
          { pid: 99, ppid: 1, command: "agent", cpuPercent: 1 },
          child,
        ],
      }).status,
    ).toBe("green");
    const inFolder = job({ id: "live", state: "running", cwd: "/toy/old/sub" });
    expect(
      orphanBoard({
        jobs: [old, inFolder],
        processes: [child],
      }).status,
    ).toBe("green");
    expect(
      orphanBoard({ jobs: [old, live], processes: [{ ...child, ppid: 1 }] })
        .status,
    ).toBe("red");
  });
  it("reads ps elapsed time", async () => {
    const { etimeSeconds } = await import("../src/mission/collectors.js");
    expect(etimeSeconds("00:05")).toBe(5);
    expect(etimeSeconds("01:02:03")).toBe(3723);
    expect(etimeSeconds("2-00:00:00")).toBe(172800);
    expect(etimeSeconds("nonsense")).toBeUndefined();
  });
});

describe("owner notes: acknowledge and wake once a day", () => {
  let base: string;
  let root: string;
  beforeEach(async () => {
    base = await realpath(await mkdtemp(path.join(tmpdir(), "mission-owed-")));
    root = path.join(base, "p");
    await mkdir(path.join(root, ".graph/mission"), { recursive: true });
    for (const name of ["jobs", "dispositions", "decisions", "answers"])
      await writeFile(path.join(root, ".graph/mission", `${name}.jsonl`), "");
    await writeFile(
      path.join(root, ".graph/mission/anomalies.jsonl"),
      `${JSON.stringify({
        id: "a1",
        class: "needs-owner",
        what: "Choose",
        next: "Decide",
        at: new Date(now.getTime() - 9 * 86_400_000).toISOString(),
      })}\n`,
    );
  });
  afterEach(() => rm(base, { recursive: true, force: true }));
  const cli = async (...args: string[]) => {
    const collectors: Collectors = {
      now: () => now,
      git: async () => ({ code: 0, stdout: "" }),
      gh: async () => ({ code: 0, stdout: "[]" }),
      processes: async () => [],
      disk: async () => ({ freeBytes: 90, totalBytes: 100 }),
      cpuIdlePercent: async () => 95,
      probeWatcher: async () => null,
    };
    const program = new Command().exitOverride();
    registerMissionCommands(program, collectors, async () => undefined);
    process.exitCode = 0;
    const quiet = process.stderr.write.bind(process.stderr);
    process.stderr.write = (() => true) as typeof process.stderr.write;
    const out = process.stdout.write.bind(process.stdout);
    process.stdout.write = (() => true) as typeof process.stdout.write;
    try {
      await program.parseAsync(["mission", ...args, "--root", root], {
        from: "user",
      });
    } finally {
      process.stderr.write = quiet;
      process.stdout.write = out;
    }
    const code = process.exitCode ?? 0;
    process.exitCode = 0;
    return code;
  };
  const load = async () => {
    const { collect } = await import("../src/mission/collectors.js");
    const config = defaultConfig();
    const collectors: Collectors = {
      now: () => now,
      git: async () => ({ code: 0, stdout: "" }),
      gh: async () => ({ code: 0, stdout: "[]" }),
      processes: async () => [],
      disk: async () => ({ freeBytes: 90, totalBytes: 100 }),
      cpuIdlePercent: async () => 95,
      probeWatcher: async () => null,
    };
    return evaluate(await collect(root, config, collectors), config, now);
  };
  it("ages red, an ack records seen without closing, and the item stays owed", async () => {
    const before = await load();
    expect(
      before.checks.find((c) => c.id === "owner-items-aging")!.status,
    ).toBe("red");
    expect(before.owed[0]).toMatchObject({ id: "a1", ageDays: 9, aging: true });
    expect(await cli("owed", "--ack", "nope", "--note", "seen")).toBe(2);
    expect(await cli("owed", "--ack", "a1")).toBe(2);
    expect(await cli("owed", "--ack", "a1", "--note", "seen it")).toBe(0);
    const after = await load();
    expect(after.checks.find((c) => c.id === "owner-items-aging")!.status).toBe(
      "green",
    );
    expect(after.owed).toHaveLength(1);
    expect(after.owed[0]).toMatchObject({
      aging: false,
      acknowledged: { note: "seen it" },
    });
    expect(after.anomalies![0]!.answered).toBe(false);
  });
  it("wakes the watcher for an aging note once a day, not on every poll", async () => {
    const { wakeReasons } = await import("../src/mission/watch.js");
    const b = await load();
    const config = defaultConfig();
    const named = (woken?: Set<string>) =>
      wakeReasons(b, config, {}, woken).filter((r) =>
        r.includes("owner-items-aging"),
      );
    expect(named()).toHaveLength(1);
    expect(named(new Set())).toHaveLength(1);
    expect(named(new Set(["a1"]))).toHaveLength(0);
  });
});

describe("the plain contract fields", () => {
  it("a red check says what is wrong in at most 80 characters, with no timestamp", () => {
    const s = snap();
    s.watcher = { reply: null };
    s.failedSources = ["anomalies"];
    s.prs = [pr(12, ["FAILURE"])];
    s.stories = [{ id: "s1", title: "Toy", item: "next", pr: 12 }];
    const red = board(s, { github: true }).checks.filter(
      (c) => c.status === "red",
    );
    expect(red.length).toBeGreaterThan(2);
    for (const entry of red) {
      expect(entry.cause, entry.id).toBeTruthy();
      expect(entry.cause!.length).toBeLessThanOrEqual(80);
      expect(entry.cause).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
    }
    const byId = (id: string) => red.find((c) => c.id === id)!;
    expect(byId("watchdog").cause).toBe("no watcher is running");
    expect(byId("pr-checks-failing").cause).toBe("#12: check-0 failing");
    expect(byId("unanswered-anomalies").cause).toBe("could not read anomalies");
  });
  it("pull request checks read pass, fail or pending, and a finished job with no verdict is preAudit", () => {
    const s = snap();
    s.prs = [pr(3, ["SUCCESS", "FAILURE", "IN_PROGRESS"])];
    s.jobs = [
      job({ id: "old", verdict: undefined }),
      job({ id: "new", verdict: "CLEAN" }),
      job({ id: "live", state: "running", verdict: undefined }),
    ];
    const result = board(s, { github: true });
    expect(result.prs[0]!.checks.map((c) => c.state)).toEqual([
      "pass",
      "fail",
      "pending",
    ]);
    expect(result.jobs.find((j) => j.id === "old")!.preAudit).toBe(true);
    expect(result.jobs.find((j) => j.id === "new")!.preAudit).toBeUndefined();
    expect(result.jobs.find((j) => j.id === "live")!.preAudit).toBeUndefined();
  });
});
