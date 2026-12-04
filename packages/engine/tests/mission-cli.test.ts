import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  registerMissionCommands,
  writeContextGuard,
  type WriteGuard,
} from "../src/mission/cli.js";
import { evaluate } from "../src/mission/evaluate.js";
import { hasPosixPermissions } from "../src/mission/platform.js";
import { collect } from "../src/mission/collectors.js";
import { loadConfig } from "../src/mission/config.js";
import type {
  Collectors,
  MissionBoard,
  MissionConfig,
  MissionSnapshot,
} from "../src/mission/types.js";

vi.mock("../src/mission/evaluate.js", () => ({ evaluate: vi.fn() }));
vi.mock("../src/mission/config.js", () => ({ loadConfig: vi.fn() }));
vi.mock("../src/mission/collectors.js", async (original) => ({
  ...(await original<typeof import("../src/mission/collectors.js")>()),
  collect: vi.fn(),
}));
const directories: string[] = [];
const now = new Date("2026-12-03T12:00:00Z");
let root: string;
let collectors: Collectors;
let output: string;
let errors: string;
let result: MissionBoard;
let configuration: MissionConfig;
let snapshot: MissionSnapshot;
let priorExit: typeof process.exitCode;
// Unit tests do not depend on where this repository is checked out.
let guard: WriteGuard;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "mission-cli-"));
  directories.push(root);
  priorExit = process.exitCode;
  guard = async () => {};
  output = "";
  errors = "";
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    errors += String(chunk);
    return true;
  });
  collectors = {
    now: () => now,
    git: vi.fn(async () => ({ code: 0, stdout: "" })),
    gh: vi.fn(async () => {
      throw new Error("Tests must not call gh");
    }),
    processes: vi.fn(async () => []),
    disk: vi.fn(async () => ({ freeBytes: 90, totalBytes: 100 })),
    cpuIdlePercent: vi.fn(async () => 95),
    probeWatcher: vi.fn(async () => null),
  };
  result = {
    stories: [],
    lifecycle: { stages: [], funnel: [] },
    graph: { nodes: [], edges: [] },
    architecture: null,
    sources: [],
    lessons: [],
    observedAt: now.toISOString(),
    headline: {
      provenShare: 25,
      liveJobs: 0,
      nextMilestone: null,
      launch: null,
      observedAt: now.toISOString(),
    },
    milestones: [],
    launch: null,
    jobs: [],
    checks: [],
    timeline: [],
    next: [],
    owed: [],
    pipeline: { commits: [], unaccounted: [], observedAt: now.toISOString() },
    prs: [],
    errors: [],
  };
  // These are CLI unit tests: sibling config/collection/evaluation contracts
  // are isolated so no real process, git, or GitHub probe can run.
  configuration = {
    dir: ".graph/mission",
    roadmap: "roadmap.json",
    decisions: "decisions.jsonl",
    reviews: "reviews.jsonl",
    lessons: "lessons.jsonl",
    dispositions: "dispositions.jsonl",
    anomalies: "anomalies.jsonl",
    answers: "answers.jsonl",
    jobs: "jobs.jsonl",
    checkLog: "check-log.jsonl",
    stories: "stories.json",
    architecture: "architecture.json",
    receipts: "receipts",
    specsDir: "specs",
    mainBranch: "main",
    github: false,
    maxLiveJobs: 4,
    undispositionedAllowance: 10,
    checks: {
      "merge-gap": { maxHours: 4 },
      "score-24h": { minGain: 1 },
      "jobs-waiting": { maxMinutes: 30 },
      pipeline: { maxCommits: 8 },
      "green-unmerged": { maxHours: 1 },
      "fix-ratio": { maxShare: 0.3 },
      "review-age": { maxHours: 4 },
      disk: { minFreeShare: 0.1 },
      "cpu-idle": { minIdlePercent: 10 },
      "quiet-job": { quietMinutes: 10 },
    },
    accepted: [],
  };
  snapshot = {
    observedAt: now.toISOString(),
    roadmap: null,
    jobs: [],
    dispositions: [],
    lessons: [],
    answers: [],
    anomalies: [],
    reviews: [],
    decisions: [],
    receipts: {},
    ancestors: {},
    trailers: {},
    stories: [],
    checkLog: [],
    architecture: null,
    specs: {},
    trailerIndex: [],
    tagsByCommit: {},
    unknownCommits: [],
    missingSources: [],
    failureDetail: {},
    projectRoot: "/toy/project",
    failedSources: [],
    lastCommitAt: null,
    merges: [],
    batchCommits: [],
    prs: [],
    processes: [],
    disk: { freeBytes: 90, totalBytes: 100 },
    cpuIdlePercent: 95,
    watcher: { reply: null },
    acceptedLog: [],
    judgementLog: [],
    malformedLines: 0,
    errors: [],
  };
  vi.mocked(loadConfig).mockResolvedValue(configuration);
  vi.mocked(collect).mockResolvedValue(snapshot);
  vi.mocked(evaluate).mockImplementation(() => result);
});

afterEach(async () => {
  process.exitCode = priorExit;
  vi.restoreAllMocks();
  for (const directory of directories.splice(0))
    await rm(directory, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
});

async function run(...args: string[]) {
  const program = new Command().exitOverride();
  registerMissionCommands(program, collectors, guard);
  await program.parseAsync(["mission", ...args, "--root", root], {
    from: "user",
  });
  return process.exitCode ?? 0;
}
async function config(paths: Record<string, string>) {
  Object.assign(configuration, { dir: "evidence-base" }, paths);
  await mkdir(path.join(root, ".graph"), { recursive: true });
  await writeFile(
    path.join(root, ".graph/mission.json"),
    JSON.stringify(paths),
  );
}
async function seed(relative: string, records: unknown[]) {
  const file = path.join(root, relative);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(
    file,
    records.map((record) => `${JSON.stringify(record)}\n`).join(""),
  );
}
const toyJob = { id: "job-1" };
async function lines(relative: string) {
  const raw = await readFile(path.join(root, relative), "utf8");
  expect(raw.endsWith("\n")).toBe(true);
  return raw
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
}

/** File modes mean nothing on Windows: the user profile's ACL is the boundary there. */
const expectMode = async (file: string, mode: number) => {
  if (hasPosixPermissions())
    expect((await lstat(file)).mode & 0o777).toBe(mode);
};

describe("mission CLI", () => {
  it("owed prints one line per unanswered needs-owner item and exits zero, even with nothing owed", async () => {
    expect(await run("owed")).toBe(0);
    expect(output).toBe("");
    result.owed = [
      {
        id: "a-mj0k1a2b-0123abcd",
        class: "needs-owner",
        what: "Pick a licence",
        next: "Owner decides",
        at: result.observedAt,
        observedAt: result.observedAt,
      },
    ];
    expect(await run("owed")).toBe(0);
    expect(output).toBe(
      "a-mj0k1a2b-0123abcd  Pick a licence  Next: Owner decides\n",
    );
  });
  it("prints nothing and exits zero when all checks are green, using only injected collectors", async () => {
    result.checks = [
      {
        id: "disk",
        status: "green",
        detail: "healthy",
        observedAt: result.observedAt,
      },
    ];
    expect(await run("status")).toBe(0);
    expect(output).toBe("");
    expect(errors).toBe("");
    expect(collect).toHaveBeenCalledWith(root, configuration, collectors);
    expect(collectors.gh).not.toHaveBeenCalled();
    expect(evaluate).toHaveBeenCalledWith(snapshot, configuration, now);
  });

  it("prints only non-green checks with two spaces and details capped at 160, exits one only for red", async () => {
    result.checks = [
      {
        id: "disk",
        status: "green",
        detail: "hidden",
        observedAt: result.observedAt,
      },
      {
        id: "merge-gap",
        status: "red",
        detail: "x".repeat(200),
        observedAt: result.observedAt,
      },
      {
        id: "cpu-idle",
        status: "accepted",
        detail: "until tomorrow",
        observedAt: result.observedAt,
      },
    ];
    expect(await run("status")).toBe(1);
    expect(output).toBe(
      `merge-gap  ${"x".repeat(160)}\ncpu-idle  until tomorrow\n`,
    );
    result.checks = result.checks.filter(
      (check) => check.status === "accepted",
    );
    expect(await run("status")).toBe(0);
  });

  it("redacts a complete secret before cutting the detail", async () => {
    const secret = `ghp_${"A".repeat(36)}`;
    result.checks = [
      {
        id: "disk",
        status: "red",
        detail: `${"x".repeat(140)} ${secret}`,
        observedAt: result.observedAt,
      },
    ];
    await run("status");
    expect(output).not.toContain(secret);
    expect(output).toContain("REDACTED");
  });

  it("prints the full board JSON", async () => {
    expect(await run("board", "--json")).toBe(0);
    expect(JSON.parse(output)).toEqual(result);
  });

  it("prints overall and one 20-character bar per milestone", async () => {
    result.milestones = [
      {
        id: "m1",
        name: "First",
        target: "2027-01-01",
        items: [],
        score: 50,
        observedAt: result.observedAt,
      },
    ];
    expect(await run("bars")).toBe(0);
    expect(output).toBe(
      "Overall  [#####---------------] 25.0%\nFirst 2027-01-01  [##########----------] 50.0%\n",
    );
  });

  it("starts with the launch line when a launch is set", async () => {
    result.headline.launch = { name: "Ship it", target: "2027-03-01" };
    expect(await run("bars")).toBe(0);
    expect(output.split("\n")[0]).toBe("To launch: Ship it by 2027-03-01");
    expect(output.split("\n")[1]).toBe("Overall  [#####---------------] 25.0%");
  });

  it("launch prints each definition line as met or open and exits 1 while any is open", async () => {
    const row = (id: string, met: boolean, detail: string) => ({
      id,
      text: `Line ${id}`,
      met,
      detail,
      items: [],
      checks: [],
    });
    result.launch = {
      name: "Ship it",
      target: "2027-03-01",
      provenShare: 25,
      definition: [
        row("a", true, "1 items proven"),
        row("b", false, "item x is at 40%"),
      ],
    };
    expect(await run("launch")).toBe(1);
    expect(output).toBe(
      "[met] Line a  1 items proven\n[open] Line b  item x is at 40%\n",
    );
  });

  it("launch exits 0 when every line is met, and 1 with no launch or no lines", async () => {
    result.launch = {
      name: "Ship it",
      target: "2027-03-01",
      provenShare: 100,
      definition: [
        { id: "a", text: "A", met: true, detail: "ok", items: [], checks: [] },
      ],
    };
    expect(await run("launch")).toBe(0);
    output = "";
    result.launch.definition = [];
    expect(await run("launch")).toBe(1);
    output = "";
    result.launch = null;
    expect(await run("launch")).toBe(1);
    expect(output).toBe("No launch is set in the roadmap\n");
  });

  it("reports each unresolved roadmap item and fails", async () => {
    result.milestones = [
      {
        id: "m1",
        name: "First",
        target: "2027-01-01",
        score: 0,
        observedAt: result.observedAt,
        items: [
          {
            id: "unproven",
            name: "Unproven",
            weight: 1,
            progress: 50,
            countedProgress: 0,
            flags: ["unknown commit"],
            resolved: false,
            observedAt: result.observedAt,
          },
          {
            id: "proven",
            name: "Proven",
            weight: 1,
            progress: 100,
            countedProgress: 100,
            flags: [],
            resolved: true,
            observedAt: result.observedAt,
          },
        ],
      },
    ];
    expect(await run("roadmap-check")).toBe(1);
    expect(output).toBe("First / Unproven  unknown commit\n");
    result.milestones[0]!.items.shift();
    output = "";
    expect(await run("roadmap-check")).toBe(0);
    expect(output).toBe("");
  });

  it("refuses MAYBE with exit two and no writes, even with no configuration directory", async () => {
    expect(
      await run("disposition", "job-1", "MAYBE", "--evidence", "review"),
    ).toBe(2);
    expect(await readdir(root)).toEqual([]);
    expect(output).toBe("");
    expect(errors).toContain("ACCEPT");
  });

  it.each([
    ["disposition", "job-1", "ACCEPT", "--evidence", " "],
    ["lesson", "--mistake", "bad"],
    ["answer", "a-mj0k1a2b-0123abcd", "--note", ""],
  ])(
    "validates all record fields before creating any directories: %j",
    async (...args) => {
      expect(await run(...args)).toBe(2);
      expect(await readdir(root)).toEqual([]);
    },
  );

  it.each(["ACCEPT", "FIX", "REDO", "NO-WORK"])(
    "appends exactly one disposition line for %s",
    async (kind) => {
      await seed(".graph/mission/jobs.jsonl", [toyJob]);
      expect(
        await run(
          "disposition",
          "job-1",
          kind,
          "--evidence",
          "review\nreceipt",
        ),
      ).toBe(0);
      const records = await lines(".graph/mission/dispositions.jsonl");
      expect(records).toHaveLength(1);
      expect(records[0]).toEqual({
        id: "job-1",
        disposition: kind,
        evidence: "review\nreceipt",
        at: expect.any(String),
      });
      expect(Date.parse(records[0].at)).toBe(now.getTime());
      await expectMode(path.join(root, ".graph/mission"), 0o700);
      await expectMode(
        path.join(root, ".graph/mission/dispositions.jsonl"),
        0o600,
      );
    },
  );

  it("preserves existing lines byte-for-byte and uses the maximum lesson number plus one", async () => {
    await mkdir(path.join(root, ".graph/mission"), { recursive: true });
    const prior = `${JSON.stringify({ n: 9, mistake: "a", rule: "b", at: now.toISOString() })}\n${JSON.stringify({ n: 2, mistake: "c", rule: "d", at: now.toISOString() })}\n`;
    const file = path.join(root, ".graph/mission/lessons.jsonl");
    await writeFile(file, prior);
    expect(
      await run("lesson", "--mistake", "guessing", "--rule", "verify"),
    ).toBe(0);
    const raw = await readFile(file, "utf8");
    expect(raw.startsWith(prior)).toBe(true);
    const appended = raw.slice(prior.length).split("\n");
    expect(appended).toHaveLength(2);
    expect(appended[1]).toBe("");
    expect(JSON.parse(appended[0]!)).toEqual({
      n: 10,
      mistake: "guessing",
      rule: "verify",
      at: expect.any(String),
    });
  });

  it("starts lessons at one and appends exactly one answer line", async () => {
    await seed(".graph/mission/anomalies.jsonl", [
      { id: "a-mj0k1a2b-0123abcd" },
    ]);
    expect(await run("lesson", "--mistake", "a", "--rule", "b")).toBe(0);
    expect((await lines(".graph/mission/lessons.jsonl"))[0].n).toBe(1);
    expect(
      await run("answer", "a-mj0k1a2b-0123abcd", "--note", "reviewed\nnow"),
    ).toBe(0);
    expect(await lines(".graph/mission/answers.jsonl")).toEqual([
      {
        anomaly: "a-mj0k1a2b-0123abcd",
        note: "reviewed\nnow",
        at: expect.any(String),
      },
    ]);
  });

  it("uses configured log locations", async () => {
    await config({ dispositions: "evidence/jobs.jsonl" });
    await seed("evidence-base/jobs.jsonl", [toyJob]);
    expect(
      await run("disposition", "job-1", "ACCEPT", "--evidence", "review"),
    ).toBe(0);
    expect(await lines("evidence-base/evidence/jobs.jsonl")).toHaveLength(1);
  });

  it.each([
    "../escape.jsonl",
    ".env",
    "evidence/private-key.pem",
    "evidence/secrets/log.jsonl",
  ])(
    "refuses unsafe log path %s without creating log parents",
    async (relative) => {
      await config({ dispositions: relative });
      await seed("evidence-base/jobs.jsonl", [toyJob]);
      expect(
        await run("disposition", "job-1", "ACCEPT", "--evidence", "review"),
      ).toBe(2);
      expect(await readdir(root)).toEqual([".graph", "evidence-base"]);
      expect(await readdir(path.join(root, "evidence-base"))).toEqual([
        "jobs.jsonl",
      ]);
      expect(await readdir(path.join(root, ".graph"))).toEqual([
        "mission.json",
      ]);
    },
  );

  it.each(["parent", "file"])(
    "refuses a symlink %s without touching the target",
    async (kind) => {
      const outside = await mkdtemp(path.join(tmpdir(), "mission-target-"));
      directories.push(outside);
      const target = path.join(outside, "log.jsonl");
      await writeFile(target, "existing\n");
      await config({ dispositions: "evidence/log.jsonl" });
      await seed("evidence-base/jobs.jsonl", [toyJob]);
      if (kind === "parent")
        await symlink(outside, path.join(root, "evidence-base/evidence"));
      else {
        await mkdir(path.join(root, "evidence-base/evidence"));
        await symlink(
          target,
          path.join(root, "evidence-base/evidence/log.jsonl"),
        );
      }
      expect(
        await run("disposition", "job-1", "ACCEPT", "--evidence", "review"),
      ).toBe(2);
      expect(await readFile(target, "utf8")).toBe("existing\n");
    },
  );

  it("refuses a partial existing line instead of corrupting an append-only log", async () => {
    await config({ dispositions: "evidence/log.jsonl" });
    await seed("evidence-base/jobs.jsonl", [toyJob]);
    await mkdir(path.join(root, "evidence-base/evidence"), { recursive: true });
    const file = path.join(root, "evidence-base/evidence/log.jsonl");
    await writeFile(file, "partial");
    expect(
      await run("disposition", "job-1", "ACCEPT", "--evidence", "review"),
    ).toBe(2);
    expect(await readFile(file, "utf8")).toBe("partial");
  });

  it("refuses a job id that is not in the jobs log, writing nothing", async () => {
    const args = ["disposition", "ghost", "ACCEPT", "--evidence", "review"];
    expect(await run(...args)).toBe(2);
    expect(await readdir(root)).toEqual([]);
    await seed(".graph/mission/jobs.jsonl", [toyJob]);
    expect(await run(...args)).toBe(2);
    expect(errors).toMatch(/unknown job id/i);
    expect(await readdir(path.join(root, ".graph/mission"))).toEqual([
      "jobs.jsonl",
    ]);
  });

  it("refuses an anomaly id that is not in the anomalies log, writing nothing", async () => {
    const args = ["answer", "a-mj0k1a2b-ffffffff", "--note", "seen"];
    expect(await run(...args)).toBe(2);
    expect(await readdir(root)).toEqual([]);
    await seed(".graph/mission/anomalies.jsonl", [
      { id: "a-mj0k1a2b-0123abcd" },
    ]);
    expect(await run(...args)).toBe(2);
    expect(errors).toMatch(/unknown anomaly id/i);
    expect(await readdir(path.join(root, ".graph/mission"))).toEqual([
      "anomalies.jsonl",
    ]);
  });

  it("answers only with an id of the shared schema: the new format or a legacy a<number>", async () => {
    await seed(".graph/mission/anomalies.jsonl", [
      { id: "a-mj0k1a2b-0123abcd" },
      { id: "a42" },
      { id: " " },
    ]);
    const before = await readdir(path.join(root, ".graph/mission"));
    for (const bad of [" ", "ghost", "anomaly-1", "a-1-xyz", "a", "A1"])
      expect(await run("answer", bad, "--note", "n"), bad).toBe(2);
    expect(errors).toMatch(/not valid/i);
    expect(await readdir(path.join(root, ".graph/mission"))).toEqual(before);
    expect(await run("answer", "a42", "--note", "legacy")).toBe(0);
    expect(await run("answer", "a-mj0k1a2b-0123abcd", "--note", "new")).toBe(0);
    expect(
      (await lines(".graph/mission/answers.jsonl")).map((row) => row.anomaly),
    ).toEqual(["a42", "a-mj0k1a2b-0123abcd"]);
  });

  it("refuses values that contain a secret, writing nothing", async () => {
    const secret = "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    await seed(".graph/mission/jobs.jsonl", [toyJob]);
    await seed(".graph/mission/anomalies.jsonl", [
      { id: "a-mj0k1a2b-0123abcd" },
    ]);
    const before = await readdir(path.join(root, ".graph/mission"));
    for (const args of [
      ["disposition", "job-1", "ACCEPT", "--evidence", secret],
      ["lesson", "--mistake", secret, "--rule", "verify"],
      ["lesson", "--mistake", "guess", "--rule", secret],
      ["answer", "a-mj0k1a2b-0123abcd", "--note", secret],
    ])
      expect(await run(...args), args.join(" ")).toBe(2);
    expect(await readdir(path.join(root, ".graph/mission"))).toEqual(before);
  });

  it("appends to a log larger than 4 MiB, numbering lessons from its tail", async () => {
    const line = (n: number) =>
      JSON.stringify({
        n,
        mistake: "x".repeat(900),
        rule: "y",
        at: now.toISOString(),
      });
    const count = 5000;
    await mkdir(path.join(root, ".graph/mission"), { recursive: true });
    const file = path.join(root, ".graph/mission/lessons.jsonl");
    await writeFile(
      file,
      Array.from({ length: count }, (_, i) => `${line(i + 1)}\n`).join(""),
    );
    expect((await lstat(file)).size).toBeGreaterThan(4 * 1024 * 1024);
    expect(await run("lesson", "--mistake", "late", "--rule", "ok")).toBe(0);
    const raw = (await readFile(file, "utf8")).trimEnd().split("\n");
    expect(raw).toHaveLength(count + 1);
    expect(JSON.parse(raw.at(-1)!).n).toBe(count + 1);
  });

  it("roadmap-check lists only claims above the counted progress and invalid items", async () => {
    const item = (patch: object) => ({
      id: "ok",
      name: "Item",
      weight: 1,
      progress: 0,
      countedProgress: 0,
      flags: [] as string[],
      resolved: false,
      observedAt: result.observedAt,
      ...patch,
    });
    const set = (...items: object[]) => {
      result.milestones = [
        {
          id: "m1",
          name: "First",
          target: "2027-01-01",
          score: 0,
          observedAt: result.observedAt,
          items: items as never,
        },
      ];
      output = "";
    };
    // No evidence at progress 0 claims nothing.
    set(item({ flags: ["no evidence yet"] }));
    expect(await run("roadmap-check")).toBe(0);
    expect(output).toBe("");
    set(item({ progress: 10, flags: ["no evidence yet"] }));
    expect(await run("roadmap-check")).toBe(1);
    expect(output).toBe("First / Item  no evidence yet\n");
    set(item({ id: "Bad Id" }));
    expect(await run("roadmap-check")).toBe(1);
    set(item({ id: "dup" }), item({ id: "dup", name: "Two" }));
    expect(await run("roadmap-check")).toBe(1);
    expect(output.split("\n").filter(Boolean)).toHaveLength(2);
    set(item({ progress: 100, countedProgress: 100, resolved: true }));
    expect(await run("roadmap-check")).toBe(0);
  });

  it("stories prints one line per story with its current stage and state", async () => {
    const stage = (name: string, state: string) => ({
      stage: name,
      state,
      detail: "d",
    });
    result.stories = [
      {
        id: "s1",
        title: "One",
        item: "x",
        stages: [stage("spec", "done"), stage("build", "active")],
        current: "build",
        jobs: [],
        flags: [],
        observedAt: result.observedAt,
      },
      {
        id: "s2",
        title: "Two",
        item: "x",
        stages: [stage("release", "done")],
        current: "released",
        jobs: [],
        flags: [],
        observedAt: result.observedAt,
      },
    ] as never;
    expect(await run("stories")).toBe(0);
    expect(output).toBe("s1  build  active\ns2  released  done\n");
  });

  describe("review", () => {
    const stories = { stories: [{ id: "s1", title: "One", item: "x" }] };
    const base = [
      "review",
      "s1",
      "approve",
      "--by",
      "other-model",
      "--basis",
      "read the diff",
    ];
    it("appends one review decision for a known story", async () => {
      await seed(".graph/mission/stories.json", [stories]);
      await seed(".graph/mission/decisions.jsonl", []);
      expect(await run(...base)).toBe(0);
      const records = await lines(".graph/mission/decisions.jsonl");
      expect(records).toEqual([
        {
          at: expect.any(String),
          id: "s1",
          kind: "review",
          story: "s1",
          verdict: "approve",
          decision: "approve",
          basis: "read the diff",
          by: "other-model",
        },
      ]);
      expect(
        await run(
          "review",
          "s1",
          "request-changes",
          "--by",
          "me",
          "--basis",
          "x",
        ),
      ).toBe(0);
      expect(await lines(".graph/mission/decisions.jsonl")).toHaveLength(2);
    });
    it.each([
      [
        "an unknown story",
        ["review", "ghost", "approve", "--by", "a", "--basis", "b"],
      ],
      ["a bad verdict", ["review", "s1", "maybe", "--by", "a", "--basis", "b"]],
      ["a missing by", ["review", "s1", "approve", "--basis", "b"]],
      [
        "an empty basis",
        ["review", "s1", "approve", "--by", "a", "--basis", " "],
      ],
      [
        "a secret",
        [
          "review",
          "s1",
          "approve",
          "--by",
          "a",
          "--basis",
          "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789",
        ],
      ],
    ])("refuses %s and writes nothing", async (_name, args) => {
      expect(await run(...args)).toBe(2);
      expect(await readdir(root)).toEqual([]);
      await seed(".graph/mission/stories.json", [stories]);
      expect(await run(...args)).toBe(2);
      expect(await readdir(path.join(root, ".graph/mission"))).toEqual([
        "stories.json",
      ]);
    });
  });

  describe("review validation", () => {
    const decisions = ".graph/mission/decisions.jsonl";
    const args = ["review", "s1", "approve", "--by", "a", "--basis", "b"];
    it.each([
      ["an entry with only an id", { stories: [{ id: "s1" }] }],
      [
        "a duplicate id",
        {
          stories: [
            { id: "s1", title: "One", item: "x" },
            { id: "s1", title: "Two", item: "x" },
          ],
        },
      ],
      [
        "an unknown field",
        { stories: [{ id: "s1", title: "One", item: "x", extra: 1 }] },
      ],
    ])(
      "refuses %s in the stories file and keeps the decisions bytes",
      async (_n, stories) => {
        await seed(".graph/mission/stories.json", [stories]);
        await seed(decisions, [{ keep: 1 }]);
        const before = await readFile(path.join(root, decisions));
        expect(await run(...args)).toBe(2);
        expect(await readFile(path.join(root, decisions))).toEqual(before);
      },
    );
    it("refuses unparseable and missing stories files and an id outside the id pattern", async () => {
      await seed(decisions, [{ keep: 1 }]);
      const before = await readFile(path.join(root, decisions));
      expect(await run(...args)).toBe(2);
      await writeFile(path.join(root, ".graph/mission/stories.json"), "{nope");
      expect(await run(...args)).toBe(2);
      await seed(".graph/mission/stories.json", [
        { stories: [{ id: "s1", title: "One", item: "x" }] },
      ]);
      expect(
        await run("review", "S 1", "approve", "--by", "a", "--basis", "b"),
      ).toBe(2);
      expect(await readFile(path.join(root, decisions))).toEqual(before);
    });
  });

  describe("write-context guard", () => {
    const refusing: WriteGuard = async () => {
      throw new Error("Refused: linked worktree");
    };
    it.each([
      ["init", ["init"]],
      ["lesson", ["lesson", "--mistake", "m", "--rule", "r"]],
      ["answer", ["answer", "a1", "--note", "n"]],
      ["disposition", ["disposition", "job-1", "ACCEPT", "--evidence", "e"]],
      ["review", ["review", "s1", "approve", "--by", "a", "--basis", "b"]],
    ])(
      "%s is refused with exit two before anything is written",
      async (_n, args) => {
        guard = refusing;
        expect(await run(...args)).toBe(2);
        expect(errors).toContain("Refused");
        expect(await readdir(root)).toEqual([]);
      },
    );
    describe("with real git checkouts", () => {
      let primary: string;
      let linked: string;
      const git = (cwd: string, ...args: string[]) =>
        execFileSync("git", args, {
          cwd,
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "t",
            GIT_AUTHOR_EMAIL: "t@example.test",
            GIT_COMMITTER_NAME: "t",
            GIT_COMMITTER_EMAIL: "t@example.test",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_SYSTEM: "/dev/null",
          },
        });
      beforeEach(async () => {
        const parent = await mkdtemp(path.join(tmpdir(), "mission-guard-"));
        directories.push(parent);
        primary = path.join(parent, "primary");
        linked = path.join(parent, "linked");
        await mkdir(primary);
        git(primary, "init", "-q", "-b", "main");
        git(primary, "commit", "-q", "--allow-empty", "-m", "init");
        git(primary, "worktree", "add", "-q", linked);
      });
      it("allows the primary checkout and refuses a linked worktree as the working directory or the root", async () => {
        await expect(
          writeContextGuard({ cwd: () => primary })(primary),
        ).resolves.toBeUndefined();
        // Not a repository at all: nothing to refuse.
        await expect(
          writeContextGuard({ cwd: () => root })(root),
        ).resolves.toBeUndefined();
        await expect(
          writeContextGuard({ cwd: () => linked })(primary),
        ).rejects.toThrow(/working directory is a linked git worktree/);
        await expect(
          writeContextGuard({ cwd: () => primary })(linked),
        ).rejects.toThrow(/target root is a linked git worktree/);
      });
      describe("environment overrides cannot steer the guard", () => {
        const saved = { ...process.env };
        afterEach(() => {
          for (const key of Object.keys(process.env))
            if (!(key in saved)) delete process.env[key];
          Object.assign(process.env, saved);
        });
        it("still refuses a linked worktree when GIT_DIR names the common directory", async () => {
          process.env.GIT_DIR = path.join(primary, ".git");
          process.env.GIT_WORK_TREE = primary;
          await expect(
            writeContextGuard({ cwd: () => linked })(linked),
          ).rejects.toThrow(/linked git worktree/);
          await expect(
            writeContextGuard({ cwd: () => primary })(linked),
          ).rejects.toThrow(/target root is a linked git worktree/);
        });
        it("is not fooled by GIT_DIR naming a missing directory, and does not crash", async () => {
          process.env.GIT_DIR = path.join(primary, "no-such-git-dir");
          process.env.GIT_COMMON_DIR = path.join(primary, "no-such-git-dir");
          await expect(
            writeContextGuard({ cwd: () => linked })(primary),
          ).rejects.toThrow(/linked git worktree/);
          await expect(
            writeContextGuard({ cwd: () => primary })(primary),
          ).resolves.toBeUndefined();
        });
        it("allows a plain directory that is no repository even with GIT_DIR set", async () => {
          process.env.GIT_DIR = path.join(primary, ".git");
          await expect(
            writeContextGuard({ cwd: () => root })(root),
          ).resolves.toBeUndefined();
        });
      });
      it("refuses when a .git entry exists but the checkout cannot be verified", async () => {
        const broken = path.join(path.dirname(primary), "broken");
        await mkdir(path.join(broken, "sub"), { recursive: true });
        await writeFile(path.join(broken, ".git"), "gitdir: /no/such/place\n");
        await expect(
          writeContextGuard({ cwd: () => primary })(path.join(broken, "sub")),
        ).rejects.toThrow(/could not verify the checkout/);
      });
      it("refuses a repository nested inside a linked worktree", async () => {
        const nested = path.join(linked, "nested");
        await mkdir(nested);
        git(nested, "init", "-q", "-b", "main");
        await expect(
          writeContextGuard({ cwd: () => nested })(nested),
        ).rejects.toThrow(/linked git worktree/);
        await expect(
          writeContextGuard({ cwd: () => primary })(nested),
        ).rejects.toThrow(/target root is a linked git worktree/);
      });
      it("refuses a checkout whose .git file borrows another checkout's git directory", async () => {
        await writeFile(
          path.join(linked, ".git"),
          `gitdir: ${path.join(primary, ".git")}\n`,
        );
        await expect(
          writeContextGuard({ cwd: () => linked })(linked),
        ).rejects.toThrow(/linked git worktree/);
        await expect(
          writeContextGuard({ cwd: () => primary })(linked),
        ).rejects.toThrow(/target root is a linked git worktree/);
        // The primary checkout itself is still allowed.
        await expect(
          writeContextGuard({ cwd: () => primary })(primary),
        ).resolves.toBeUndefined();
      });
      it("a worker in a linked checkout cannot write to the primary checkout with --root", async () => {
        guard = writeContextGuard({ cwd: () => linked });
        root = primary;
        expect(
          await run("review", "s1", "approve", "--by", "a", "--basis", "b"),
        ).toBe(2);
        expect(await run("init")).toBe(2);
        expect(await readdir(primary)).toEqual([".git"]);
        expect(await readdir(linked)).toEqual([".git"]);
        guard = writeContextGuard({ cwd: () => primary });
        expect(await run("init")).toBe(0);
      });
    });
  });

  describe("init", () => {
    const LOGS = [
      "jobs.jsonl",
      "dispositions.jsonl",
      "decisions.jsonl",
      "reviews.jsonl",
      "lessons.jsonl",
      "anomalies.jsonl",
      "answers.jsonl",
      "check-log.jsonl",
    ];
    it("creates the directory and empty private logs, and never overwrites", async () => {
      expect(await run("init")).toBe(0);
      const dir = path.join(root, ".graph/mission");
      expect((await readdir(dir)).sort()).toEqual([...LOGS].sort());
      await expectMode(dir, 0o700);
      for (const name of LOGS) {
        const stat = await lstat(path.join(dir, name));
        await expectMode(path.join(dir, name), 0o600);
        expect(stat.size).toBe(0);
      }
      await writeFile(path.join(dir, "jobs.jsonl"), "keep\n");
      expect(await run("init")).toBe(0);
      expect(await readFile(path.join(dir, "jobs.jsonl"), "utf8")).toBe(
        "keep\n",
      );
    });
    it("creates private parents for nested configured log paths", async () => {
      configuration.decisions = "nested/deeper/decisions.jsonl";
      configuration.lessons = "other/lessons.jsonl";
      expect(await run("init")).toBe(0);
      const dir = path.join(root, ".graph/mission");
      for (const parent of ["nested", "nested/deeper", "other"])
        await expectMode(path.join(dir, parent), 0o700);
      await expectMode(path.join(dir, "nested/deeper/decisions.jsonl"), 0o600);
      expect((await readdir(dir)).sort()).toEqual(
        [
          ...LOGS.filter(
            (name) => !["decisions.jsonl", "lessons.jsonl"].includes(name),
          ),
          "nested",
          "other",
        ].sort(),
      );
    });
    // chmod has no effect on Windows, so the failing creation cannot be provoked there.
    it.skipIf(!hasPosixPermissions())(
      "leaves no partial state when a configured path is refused or fails",
      async () => {
        // One path inside another can never both be created.
        configuration.decisions = "clash";
        configuration.lessons = "clash/lessons.jsonl";
        expect(await run("init")).toBe(2);
        expect(await readdir(root)).toEqual([]);
        // A bad path later in the list refuses before the earlier logs exist.
        configuration.decisions = "decisions.jsonl";
        configuration.lessons = "lessons.jsonl";
        configuration.answers = "../escape.jsonl";
        expect(await run("init")).toBe(2);
        expect(await readdir(root)).toEqual([]);
        // A creation failure removes what this run made.
        configuration.answers = "answers.jsonl";
        configuration.anomalies = "sub/anomalies.jsonl";
        await mkdir(path.join(root, ".graph/mission"), { recursive: true });
        await chmod(path.join(root, ".graph/mission"), 0o500);
        const code = await run("init");
        await chmod(path.join(root, ".graph/mission"), 0o700);
        if (process.getuid?.() !== 0) {
          expect(code).toBe(2);
          expect(await readdir(path.join(root, ".graph/mission"))).toEqual([]);
        }
      },
    );
    it("refuses a path that is inside, or holds, another in either order", async () => {
      configuration.jobs = "clash/jobs.jsonl";
      configuration.decisions = "clash";
      expect(await run("init")).toBe(2);
      expect(await readdir(root)).toEqual([]);
      configuration.jobs = "clash";
      configuration.decisions = "clash/decisions.jsonl";
      expect(await run("init")).toBe(2);
      expect(await readdir(root)).toEqual([]);
    });
    it("refuses an existing target that is not a regular file and leaves nothing it made", async () => {
      const dir = path.join(root, ".graph/mission");
      await mkdir(path.join(dir, "answers.jsonl"), { recursive: true });
      expect(await run("init")).toBe(2);
      expect(await readdir(dir)).toEqual(["answers.jsonl"]);
      expect((await lstat(path.join(dir, "answers.jsonl"))).isDirectory()).toBe(
        true,
      );
    });
    it("refuses a symlinked log or directory and creates nothing else", async () => {
      const dir = path.join(root, ".graph/mission");
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(root, "outside"), "");
      await symlink(
        path.join(root, "outside"),
        path.join(dir, "answers.jsonl"),
      );
      expect(await run("init")).toBe(2);
      expect(await readdir(dir)).toEqual(["answers.jsonl"]);
      await rm(dir, {
        recursive: true,
        maxRetries: 10,
        retryDelay: 50,
      });
      await symlink(root, dir);
      expect(await run("init")).toBe(2);
      expect(await readdir(root)).toEqual([".graph", "outside"]);
    });
  });
});
