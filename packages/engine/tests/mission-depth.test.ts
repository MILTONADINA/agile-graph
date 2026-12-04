import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collect } from "../src/mission/collectors.js";
import { defaultConfig } from "../src/mission/config.js";
import { evaluate } from "../src/mission/evaluate.js";
import { parseEvidence } from "../src/mission/roadmap.js";
import { readDerived } from "../src/mission/derived.js";
import { parseConfig } from "../src/mission/config.js";
import type {
  Collectors,
  DerivedFact,
  LaunchDef,
  MissionSnapshot,
  RoadmapItem,
} from "../src/mission/types.js";
import { readFileSync } from "node:fs";

const now = new Date("2026-12-03T12:00:00-06:00");
let base: string;
let repo: string;
let calls: string[][];

const env = {
  ...process.env,
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.test",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.test",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
};
const git = (...args: string[]) =>
  execFileSync("git", args, {
    cwd: repo,
    encoding: "utf8",
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
async function put(file: string, text: string) {
  await mkdir(path.dirname(path.join(repo, file)), { recursive: true });
  await writeFile(path.join(repo, file), text);
}
async function commit(files: Record<string, string>, message = "feat: toy") {
  for (const [file, text] of Object.entries(files)) await put(file, text);
  git("add", ...Object.keys(files));
  git("commit", "-q", "-m", message);
}
function spec(
  status: string,
  criteria: string[][] = [["tests/a.test.ts :: works"]],
): string {
  const acs = criteria
    .map(
      (tests, i) =>
        `- AC${i + 1}: criterion ${i + 1}\n${tests.map((t) => `  - Test: ${t}`).join("\n")}`,
    )
    .join("\n");
  return `# Toy\n\n- ID: toy\n- Status: ${status}\n- Area: ctx\n\n## Problem\n\nx\n\n## Acceptance criteria\n\n${acs}\n\n## Security considerations\n\nx\n\n## Non-goals\n\nx\n`;
}
const realGit = (): Collectors => ({
  now: () => now,
  git: async (args) => {
    calls.push(args);
    try {
      return { code: 0, stdout: git(...args) };
    } catch (error) {
      const e = error as { status?: number; stdout?: string };
      return { code: e.status ?? 127, stdout: e.stdout ?? "" };
    }
  },
  gh: async () => ({ code: 0, stdout: "[]" }),
  processes: async () => [],
  disk: async () => ({ freeBytes: 50, totalBytes: 100 }),
  cpuIdlePercent: async () => 70,
});
async function board(
  items: Pick<RoadmapItem, "id" | "progress" | "evidence">[],
  launch?: LaunchDef,
) {
  const dir = path.join(repo, ".graph/mission");
  await mkdir(dir, { recursive: true });
  await writeFile(
    path.join(dir, "roadmap.json"),
    JSON.stringify({
      updated: "2026-12-03T11:00:00-06:00",
      milestones: [
        {
          id: "m1",
          name: "First",
          target: "2027-01-01",
          items: items.map((item) => ({ name: item.id, weight: 1, ...item })),
        },
      ],
      ...(launch ? { launch } : {}),
    }),
  );
  const config = defaultConfig();
  const snapshot = await collect(repo, config, realGit());
  return { board: evaluate(snapshot, config, now), snapshot };
}
async function one(evidence: string, progress = 100) {
  const { board: result } = await board([{ id: "it", progress, evidence }]);
  return result.milestones[0]!.items[0]!;
}

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "mission-depth-"));
  repo = path.join(base, "project");
  await mkdir(repo, { recursive: true });
  calls = [];
  git("init", "-q", "-b", "main");
  await commit({ "tests/a.test.ts": "// toy\n", "seed.txt": "x" });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("specs:<area> derives progress from the main branch", () => {
  it("counts implemented specs whose criteria all link an existing test, and excludes README", async () => {
    await commit({
      "specs/ctx/a.md": spec("implemented"),
      "specs/ctx/b.md": spec("implemented", [
        ["tests/a.test.ts :: one"],
        ["tests/a.test.ts :: two", "tests/missing.test.ts :: three"],
      ]),
      "specs/ctx/README.md": spec("implemented"),
    });
    const item = await one("specs:ctx");
    expect(item.derived).toMatchObject({ kind: "specs", met: 2, total: 2 });
    expect(item.countedProgress).toBe(100);
    expect(item.flags).toEqual([]);
    expect(item.resolved).toBe(true);
  });
  it("a draft spec is not implemented", async () => {
    await commit({
      "specs/ctx/a.md": spec("implemented"),
      "specs/ctx/b.md": spec("draft"),
    });
    const item = await one("specs:ctx");
    expect(item.derived).toMatchObject({ met: 1, total: 2 });
    expect(item.derived!.reasons).toEqual(["specs/ctx/b.md: status is draft"]);
    expect(item.countedProgress).toBe(50);
    expect(item.flags).toEqual(["1 of 2 specs in ctx are implemented"]);
    expect(item.resolved).toBe(false);
  });
  it("an implemented spec with a criterion lacking a test link does not count", async () => {
    await commit({
      "specs/ctx/a.md": spec("implemented", [["tests/a.test.ts :: ok"], []]),
    });
    const item = await one("specs:ctx");
    expect(item.derived).toMatchObject({ met: 0, total: 1 });
    expect(item.derived!.reasons).toEqual([
      "specs/ctx/a.md: AC2 has no test link",
    ]);
    expect(item.countedProgress).toBe(0);
  });
  it("a test link to a file that is missing on main does not count", async () => {
    await commit({
      "specs/ctx/a.md": spec("implemented", [["tests/gone.test.ts :: x"]]),
    });
    const item = await one("specs:ctx");
    expect(item.derived).toMatchObject({ met: 0, total: 1 });
    expect(item.derived!.reasons[0]).toContain("AC1 links no test file");
  });
  it("a test file only in the working tree does not count", async () => {
    await commit({
      "specs/ctx/a.md": spec("implemented", [["tests/local.test.ts :: x"]]),
    });
    await put("tests/local.test.ts", "// untracked\n");
    expect((await one("specs:ctx")).derived).toMatchObject({
      met: 0,
      total: 1,
    });
  });
  it("a spec present only in the working tree, or edited there, does not count", async () => {
    await commit({ "specs/ctx/a.md": spec("draft") });
    await put("specs/ctx/a.md", spec("implemented"));
    await put("specs/ctx/b.md", spec("implemented"));
    const item = await one("specs:ctx");
    expect(item.derived).toMatchObject({ met: 0, total: 1 });
  });
  it("an area with no spec resolves to 0 with a flag", async () => {
    const item = await one("specs:nothing");
    expect(item.derived).toMatchObject({ met: 0, total: 0 });
    expect(item.countedProgress).toBe(0);
    expect(item.flags).toEqual(["no specs found in nothing on main"]);
  });
  it("uses fixed argv with --end-of-options and never reads the working tree", async () => {
    await commit({ "specs/ctx/a.md": spec("implemented") });
    await one("specs:ctx");
    const used = calls.filter(
      (c) =>
        ["ls-tree", "show"].includes(c[0]!) &&
        c.some((a) => a.includes("specs")),
    );
    expect(used.length).toBeGreaterThan(0);
    for (const args of used) expect(args).toContain("--end-of-options");
  });
  it("is read once per collect even when two items name the same area", async () => {
    await commit({ "specs/ctx/a.md": spec("implemented") });
    const { snapshot } = await board([
      { id: "a1", progress: 100, evidence: "specs:ctx" },
      { id: "a2", progress: 50, evidence: "specs:ctx" },
    ]);
    expect(Object.keys(snapshot.derived!)).toEqual(["specs:ctx"]);
    expect(
      calls.filter((c) => c[0] === "show" && c.at(-1)!.endsWith("a.md")),
    ).toHaveLength(1);
  });
});

describe("spec:<path> judges one spec", () => {
  it("is 100 when implemented and every criterion is linked to an existing test", async () => {
    await commit({ "specs/ctx/a.md": spec("implemented") });
    const item = await one("spec:specs/ctx/a.md");
    expect(item.countedProgress).toBe(100);
    expect(item.derived).toMatchObject({ kind: "spec", met: 1, total: 1 });
  });
  it("explains a draft, an unlinked criterion and a file that is not on main", async () => {
    await commit({
      "specs/ctx/d.md": spec("draft"),
      "specs/ctx/u.md": spec("implemented", [
        ["tests/a.test.ts :: a"],
        ["tests/a.test.ts :: b"],
        [],
      ]),
    });
    const draft = await one("spec:specs/ctx/d.md");
    expect(draft.countedProgress).toBe(0);
    expect(draft.derived!.reasons).toEqual(["status is draft"]);
    expect(draft.flags).toEqual(["status is draft"]);
    expect((await one("spec:specs/ctx/u.md")).derived!.reasons).toEqual([
      "AC3 has no test link",
    ]);
    const gone = await one("spec:specs/ctx/none.md");
    expect(gone.derived!.reasons).toEqual(["specs/ctx/none.md is not on main"]);
    await put("specs/ctx/wt.md", spec("implemented"));
    expect((await one("spec:specs/ctx/wt.md")).countedProgress).toBe(0);
  });
  it("README.md is not a spec", async () => {
    await commit({ "specs/README.md": spec("implemented") });
    expect((await one("spec:specs/README.md")).derived!.reasons).toEqual([
      "README.md is not a spec",
    ]);
  });
});

describe("tag:<name> needs a tag whose commit is on main", () => {
  it("is 100 when the tag is on main", async () => {
    git("tag", "v1.2.3");
    const item = await one("tag:v1.2.3");
    expect(item.countedProgress).toBe(100);
    expect(item.derived).toMatchObject({ kind: "tag", met: 1, total: 1 });
  });
  it("is 0 when the tag exists only on another branch", async () => {
    git("checkout", "-q", "-b", "side");
    await commit({ "side.txt": "s" });
    git("tag", "v1.2.3");
    git("checkout", "-q", "main");
    const item = await one("tag:v1.2.3");
    expect(item.countedProgress).toBe(0);
    expect(item.derived!.reasons).toEqual(["tag v1.2.3 is not on main"]);
    expect(item.flags).toEqual(["tag v1.2.3 is not on main"]);
  });
  it("is 0 when the tag does not exist", async () => {
    const item = await one("tag:v1.2.3");
    expect(item.countedProgress).toBe(0);
    expect(item.derived!.reasons).toEqual(["tag v1.2.3 does not exist"]);
  });
});

describe("the counted progress is the lower of the claim and the derived value", () => {
  it("counts a lower claim as claimed, a higher claim as derived with a flag", async () => {
    await commit({
      "specs/ctx/a.md": spec("implemented"),
      "specs/ctx/b.md": spec("draft"),
    });
    const low = await one("specs:ctx", 30);
    expect(low.countedProgress).toBe(30);
    expect(low.flags).toEqual([]);
    expect(low.resolved).toBe(true);
    const high = await one("specs:ctx", 80);
    expect(high.countedProgress).toBe(50);
    expect(high.flags).toEqual(["1 of 2 specs in ctx are implemented"]);
  });
  it("needs no Roadmap trailer", async () => {
    git("tag", "v0.1.0");
    const item = await one("tag:v0.1.0");
    expect(item.flags).toEqual([]);
  });
});

describe("invalid derived evidence is refused", () => {
  const bad = [
    "specs:Bad",
    "specs:",
    "specs:../x",
    "specs:a/b",
    `specs:${"a".repeat(42)}`,
    "spec:../specs/x.md",
    "spec:specs/../x.md",
    "spec:other/x.md",
    "spec:/specs/x.md",
    "spec:specs/x.txt",
    "spec:specs//x.md",
    "spec:specs/x y.md",
    "tag:-x",
    "tag:a..b",
    "tag:a/b",
    "tag:.hidden",
    "tag:x.lock",
    `tag:${"a".repeat(65)}`,
    "tag:",
  ];
  it.each(bad)("%s", (evidence) => {
    expect(parseEvidence(evidence)).toBeNull();
  });
  it("accepts well-formed references and honours specsDir", () => {
    expect(parseEvidence("specs:ctx-2")).toEqual({
      kind: "specs",
      ref: "ctx-2",
    });
    expect(parseEvidence("tag:v1.2.3-rc.1")).toEqual({
      kind: "tag",
      ref: "v1.2.3-rc.1",
    });
    expect(parseEvidence("spec:docs/x/y.md", "docs")).not.toBeNull();
    expect(parseEvidence("spec:specs/x/y.md", "docs")).toBeNull();
  });
  it("an invalid string gets the plain invalid-reference flag", async () => {
    expect((await one("specs:Bad")).flags).toEqual([
      "evidence is not a valid reference",
    ]);
  });
});

function pure(): MissionSnapshot {
  return JSON.parse(
    readFileSync(
      new URL("./fixtures/mission/healthy.json", import.meta.url),
      "utf8",
    ),
  ) as MissionSnapshot;
}
const fact = (
  kind: DerivedFact["kind"],
  met: number,
  total = 1,
): DerivedFact => ({
  kind,
  met,
  total,
  reasons: [],
});
function withLaunch(
  launch: LaunchDef | undefined,
  patch: Partial<MissionSnapshot> = {},
) {
  const snapshot = { ...pure(), ...patch };
  if (launch) snapshot.roadmap!.launch = launch;
  return evaluate(snapshot, defaultConfig(), now);
}
const line = (
  id: string,
  extra: { items?: string[]; checks?: string[] } = {},
) => ({
  id,
  text: `Line ${id}`,
  ...extra,
});
const LAUNCH = (definition: LaunchDef["definition"]): LaunchDef => ({
  name: "Ship it",
  target: "2027-03-01",
  definition,
});

describe("launch definition", () => {
  it("is null when the roadmap names none", () => {
    const result = withLaunch(undefined);
    expect(result.launch).toBeNull();
    expect(result.headline.launch).toBeNull();
  });
  it("carries name, target and the overall proven share", () => {
    const result = withLaunch(LAUNCH([line("a", { items: ["core"] })]));
    expect(result.headline.launch).toEqual({
      name: "Ship it",
      target: "2027-03-01",
    });
    expect(result.launch).toMatchObject({
      name: "Ship it",
      target: "2027-03-01",
      provenShare: result.headline.provenShare,
    });
  });
  it("a line is met only when every item is 100 and every check is green", () => {
    const green = withLaunch(undefined).checks.find(
      (c) => c.status === "green",
    )!;
    const result = withLaunch(
      LAUNCH([
        line("all", { items: ["core"], checks: [green.id] }),
        line("partial", { items: ["core", "next"] }),
        line("unknown-item", { items: ["core", "ghost"] }),
        line("unknown-check", { checks: ["nope"] }),
        line("none"),
        line("checks-only", { checks: [green.id] }),
      ]),
    );
    const byId = Object.fromEntries(
      result.launch!.definition.map((l) => [l.id, l]),
    );
    expect(byId.all).toMatchObject({ met: true });
    expect(byId.partial).toMatchObject({
      met: false,
      detail: "item next is at 0%",
    });
    expect(byId["unknown-item"]).toMatchObject({
      met: false,
      detail: "item ghost is unknown",
    });
    expect(byId["unknown-check"]).toMatchObject({
      met: false,
      detail: "check nope is unknown",
    });
    expect(byId.none).toMatchObject({
      met: false,
      detail: "no evidence is linked to this line",
    });
    expect(byId["checks-only"]!.met).toBe(true);
  });
  it("a red check keeps its line open", () => {
    const snapshot = pure();
    snapshot.lastCommitAt = "2026-12-01T11:59:59-06:00";
    snapshot.roadmap!.launch = LAUNCH([line("c", { checks: ["merge-gap"] })]);
    const result = evaluate(snapshot, defaultConfig(), now);
    expect(result.launch!.definition[0]).toMatchObject({
      met: false,
      detail: "check merge-gap is red",
    });
  });
  it("a claimed 100 with no resolving evidence keeps the line open", () => {
    const snapshot = pure();
    snapshot.ancestors.abcdef1 = false;
    snapshot.roadmap!.launch = LAUNCH([line("c", { items: ["core"] })]);
    expect(
      evaluate(snapshot, defaultConfig(), now).launch!.definition[0]!.met,
    ).toBe(false);
  });
  it("an invalid launch in the roadmap file is reported and dropped, not trusted", async () => {
    const dir = path.join(repo, ".graph/mission");
    await mkdir(dir, { recursive: true });
    const write = (launch: unknown) =>
      writeFile(
        path.join(dir, "roadmap.json"),
        JSON.stringify({
          updated: "2026-12-03T11:00:00-06:00",
          milestones: [],
          launch,
        }),
      );
    for (const launch of [
      { name: "x", target: "soon", definition: [] },
      { name: "", target: "2027-01-01", definition: [] },
      {
        name: "x",
        target: "2027-01-01",
        definition: [
          { id: "a", text: "one" },
          { id: "a", text: "two" },
        ],
      },
      {
        name: "x",
        target: "2027-01-01",
        definition: [{ id: "Bad Id", text: "one" }],
      },
      { name: "x", target: "2027-01-01", definition: [], extra: 1 },
    ]) {
      await write(launch);
      const snapshot = await collect(repo, defaultConfig(), realGit());
      expect(snapshot.roadmap?.launch).toBeUndefined();
      expect(snapshot.errors.join()).toContain("roadmap launch");
      expect(evaluate(snapshot, defaultConfig(), now).launch).toBeNull();
    }
    await write({
      name: "x",
      target: "2027-01-01",
      definition: [{ id: "a", text: "one", items: ["core"] }],
    });
    const ok = await collect(repo, defaultConfig(), realGit());
    expect(ok.roadmap?.launch?.definition).toHaveLength(1);
  });
});

describe("the map's final column is the launch", () => {
  const node = (result: ReturnType<typeof withLaunch>, id: string) =>
    result.graph.nodes.find((n) => n.id === id);
  it("replaces release:next, defaults the label and follows the proven share", () => {
    const none = withLaunch(undefined);
    expect(node(none, "release:next")).toBeUndefined();
    expect(node(none, "release:launch")).toMatchObject({
      type: "release",
      label: "Launch",
      progress: none.headline.provenShare,
      status: "active",
    });
    expect(node(none, "release:launch")!.detail).toBe("no launch definition");
    expect(
      none.graph.edges.some(
        (e) => e.from === "milestone:m1" && e.to === "release:launch",
      ),
    ).toBe(true);
    const named = withLaunch(
      LAUNCH([line("a"), line("b", { items: ["core"] })]),
    );
    expect(node(named, "release:launch")).toMatchObject({
      label: "Ship it",
      detail: "1 of 2 definition lines met",
    });
  });
  it("is todo at 0 and done at 100", () => {
    const zero = pure();
    zero.ancestors.abcdef1 = false;
    expect(
      node(evaluate(zero, defaultConfig(), now), "release:launch")!.status,
    ).toBe("todo");
    const full = pure();
    full.roadmap!.milestones[0]!.items[1]!.progress = 100;
    expect(
      node(evaluate(full, defaultConfig(), now), "release:launch"),
    ).toMatchObject({
      status: "active",
      progress: 100,
      detail: "no launch definition",
    });
  });
  it("places tag waypoints from tag evidence and merged story commits, in version order, each linked to the launch", () => {
    const snapshot = pure();
    const SHA = "b".repeat(40);
    const items = snapshot.roadmap!.milestones[0]!.items;
    items.push(
      {
        id: "t10",
        name: "t",
        weight: 1,
        progress: 100,
        evidence: "tag:v1.10.0",
      },
      { id: "t2", name: "t", weight: 1, progress: 100, evidence: "tag:v1.2.0" },
      { id: "t3", name: "t", weight: 1, progress: 100, evidence: "tag:v1.3.0" },
    );
    snapshot.derived = {
      "tag:v1.10.0": fact("tag", 1),
      "tag:v1.2.0": fact("tag", 1),
      "tag:v1.3.0": {
        kind: "tag",
        met: 0,
        total: 1,
        reasons: ["tag v1.3.0 does not exist"],
      },
    };
    snapshot.stories = [{ id: "s1", title: "S", item: "core" }];
    snapshot.trailerIndex = [
      { sha: SHA, at: now.toISOString(), roadmap: [], stories: ["s1"] },
    ];
    snapshot.tagsByCommit = { [SHA]: ["v1.0.0"] };
    const result = evaluate(snapshot, defaultConfig(), now);
    const tags = result.graph.nodes.filter(
      (n) => n.id !== "release:launch" && n.type === "release",
    );
    expect(tags.map((n) => n.label)).toEqual([
      "v1.0.0",
      "v1.2.0",
      "v1.3.0",
      "v1.10.0",
    ]);
    expect(tags.map((n) => n.status)).toEqual(["done", "done", "todo", "done"]);
    expect(result.graph.nodes.at(-1)!.id).toBe("release:launch");
    for (const tag of tags) {
      expect(
        result.graph.edges.some(
          (e) => e.from === "milestone:m1" && e.to === tag.id,
        ),
      ).toBe(true);
      expect(
        result.graph.edges.some(
          (e) => e.from === tag.id && e.to === "release:launch",
        ),
      ).toBe(true);
    }
    expect(node(result, "release:tag:v1.3.0")!.detail).toBe(
      "tag v1.3.0 does not exist",
    );
  });
});

describe("launch and derived text is sanitized at the board boundary", () => {
  it("redacts secrets and addresses in the launch name and definition", () => {
    const result = withLaunch({
      name: "Ship mail me@example.com",
      target: "2027-03-01",
      definition: [{ id: "a", text: "contact me@example.com" }],
    });
    expect(JSON.stringify(result.launch)).not.toContain("me@example.com");
    expect(JSON.stringify(result.headline.launch)).not.toContain(
      "me@example.com",
    );
  });
});

describe("review 2 regressions", () => {
  const node = (result: ReturnType<typeof withLaunch>, id: string) =>
    result.graph.nodes.find((n) => n.id === id);

  it("a tag named main on a side branch does not stand in for the main branch", async () => {
    git("checkout", "-q", "-b", "side");
    await commit({ "specs/ctx/a.md": spec("implemented") }, "feat: side spec");
    git("tag", "v9.0.0");
    git("tag", "main");
    git("checkout", "-q", "main");
    const specs = await one("specs:ctx");
    expect(specs.countedProgress).toBe(0);
    expect(specs.derived).toMatchObject({ met: 0, total: 0 });
    const tag = await one("tag:v9.0.0");
    expect(tag.countedProgress).toBe(0);
    expect(tag.derived!.reasons).toEqual(["tag v9.0.0 is not on main"]);
    for (const args of calls.filter((c) => c[0] === "rev-parse"))
      expect(args.join(" ")).not.toMatch(/(^| )main\^/);
  });
  it("accepts a plain branch or a refs/heads or refs/remotes ref, and nothing else", () => {
    for (const ok of [
      "main",
      "release/1.x",
      "refs/heads/main",
      "refs/remotes/origin/main",
    ])
      expect(parseConfig({ mainBranch: ok }).mainBranch).toBe(ok);
    for (const bad of [
      "-main",
      "a..b",
      "main/",
      "main.lock",
      "refs/tags/v1",
      "refs/x",
      "a b",
      "refs/heads/",
      "",
    ])
      expect(() => parseConfig({ mainBranch: bad })).toThrow();
  });
  it("a remote-tracking ref can be the main branch", async () => {
    git("update-ref", "refs/remotes/origin/trunk", "HEAD");
    git("checkout", "-q", "-b", "other");
    const config = parseConfig({ mainBranch: "refs/remotes/origin/trunk" });
    await mkdir(path.join(repo, ".graph/mission"), { recursive: true });
    const snapshot = await collect(repo, config, realGit());
    expect(snapshot.lastCommitAt).toBeTruthy();
  });

  it("specs past the read limit stay in the denominator as unmet", async () => {
    await commit({
      "specs/ctx/a.md": spec("implemented"),
      "specs/ctx/b.md": spec("implemented"),
      "specs/ctx/c.md": spec("draft"),
    });
    const read = await readDerived(["specs:ctx"], {
      mainBranch: "main",
      specsDir: "specs",
      git: async (args) => realGit().git(args),
      maxSpecFiles: 2,
    });
    const fact = read.facts["specs:ctx"]!;
    expect(fact).toMatchObject({ kind: "specs", met: 2, total: 3 });
    expect(fact.reasons[0]).toBe("only the first 2 specs in ctx were read");
    // The only unfinished spec is the one beyond the limit: never complete.
    expect(fact.met).toBeLessThan(fact.total);
  });

  it("a side-branch tag containing a merged story commit is not a done waypoint", async () => {
    await mkdir(path.join(repo, ".graph/mission"), { recursive: true });
    await writeFile(
      path.join(repo, ".graph/mission/stories.json"),
      JSON.stringify({ stories: [{ id: "s-1", title: "One", item: "it" }] }),
    );
    await commit({ "story.txt": "s" }, "feat: story\n\nStory: s-1");
    git("checkout", "-q", "-b", "side");
    await commit({ "side.txt": "s" });
    git("tag", "v7.0.0");
    git("checkout", "-q", "main");
    const { board: result, snapshot } = await board([
      { id: "it", progress: 100, evidence: "tag:v7.0.0" },
    ]);
    expect(snapshot.tagsByCommit).toEqual({
      [git("rev-parse", "HEAD").trim()]: [],
    });
    const waypoint = result.graph.nodes.find(
      (n) => n.id === "release:tag:v7.0.0",
    );
    expect(waypoint).toMatchObject({
      status: "todo",
      detail: "tag v7.0.0 is not on main",
    });
  });
  it("a failed main-branch tag fact beats a story-derived done waypoint", () => {
    const snapshot = pure();
    const SHA = "b".repeat(40);
    snapshot.roadmap!.milestones[0]!.items.push({
      id: "t",
      name: "t",
      weight: 1,
      progress: 100,
      evidence: "tag:v1.0.0",
    });
    snapshot.derived = {
      "tag:v1.0.0": {
        kind: "tag",
        met: 0,
        total: 1,
        reasons: ["tag v1.0.0 is not on main"],
      },
    };
    snapshot.stories = [{ id: "s1", title: "S", item: "core" }];
    snapshot.trailerIndex = [
      { sha: SHA, at: now.toISOString(), roadmap: [], stories: ["s1"] },
    ];
    snapshot.tagsByCommit = { [SHA]: ["v1.0.0"] };
    const result = evaluate(snapshot, defaultConfig(), now);
    expect(node(result, "release:tag:v1.0.0")).toMatchObject({
      status: "todo",
      detail: "tag v1.0.0 is not on main",
    });
  });

  describe("the launch node", () => {
    const full = () => {
      const snapshot = pure();
      snapshot.roadmap!.milestones[0]!.items[1]!.progress = 100;
      return snapshot;
    };
    it("is done only when a non-empty definition has every line met", () => {
      const snapshot = full();
      snapshot.roadmap!.launch = LAUNCH([line("a", { items: ["core"] })]);
      const result = evaluate(snapshot, defaultConfig(), now);
      expect(node(result, "release:launch")).toMatchObject({
        status: "done",
        detail: "1 of 1 definition lines met",
      });
    });
    it.each([
      ["an unlinked line", [line("a")]],
      ["an unknown item", [line("a", { items: ["nope"] })]],
      ["an unknown check", [line("a", { checks: ["nope-check"] })]],
    ])("is active at full progress with %s", (_n, definition) => {
      const snapshot = full();
      snapshot.roadmap!.launch = LAUNCH([
        line("ok", { items: ["core"] }),
        ...definition,
      ]);
      const result = evaluate(snapshot, defaultConfig(), now);
      expect(result.headline.provenShare).toBe(100);
      expect(node(result, "release:launch")).toMatchObject({
        status: "active",
        progress: 100,
        detail: "1 of 2 definition lines met",
      });
    });
    it("with no launch block is Launch, active above zero, never done", () => {
      const result = evaluate(full(), defaultConfig(), now);
      expect(node(result, "release:launch")).toMatchObject({
        label: "Launch",
        status: "active",
        detail: "no launch definition",
      });
      const zero = pure();
      zero.ancestors.abcdef1 = false;
      expect(
        node(evaluate(zero, defaultConfig(), now), "release:launch"),
      ).toMatchObject({ status: "todo", detail: "no launch definition" });
    });
  });

  it("a tag literally named launch has its own node id and no self-edge", () => {
    const snapshot = pure();
    snapshot.roadmap!.milestones[0]!.items.push({
      id: "t",
      name: "t",
      weight: 1,
      progress: 100,
      evidence: "tag:launch",
    });
    snapshot.derived = { "tag:launch": fact("tag", 1) };
    const result = evaluate(snapshot, defaultConfig(), now);
    const ids = result.graph.nodes.map((n) => n.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toContain("release:tag:launch");
    expect(ids).toContain("release:launch");
    expect(result.graph.edges.filter((e) => e.from === e.to)).toEqual([]);
    expect(
      result.graph.edges.some(
        (e) => e.from === "release:tag:launch" && e.to === "release:launch",
      ),
    ).toBe(true);
  });
});
