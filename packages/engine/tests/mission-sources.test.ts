import { execFileSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  collect,
  parseTrailerIndex,
  roadmapTrailers,
  storyTrailers,
} from "../src/mission/collectors.js";
import { defaultConfig } from "../src/mission/config.js";
import { runGit } from "../src/mission/git.js";
import { evaluate } from "../src/mission/evaluate.js";
import type {
  CheckId,
  Collectors,
  MissionConfig,
} from "../src/mission/types.js";

const now = new Date("2026-12-03T12:00:00-06:00");
const commitDate = "2026-12-03T11:00:00-06:00";
let base: string;
let root: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "mission-sources-"));
  root = path.join(base, "project");
  await mkdir(path.join(root, ".graph/mission"), { recursive: true });
  // The required logs exist, empty, as `mission init` leaves them.
  for (const name of LOGS) await writeFile(at(name), "");
});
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
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const MAIN_ID = "a".repeat(40);
const BATCH_ID = "b".repeat(40);
/** Answers the exact-ref lookups for the toy branches; everything else goes to `git`. */
function withBranches(git: Collectors["git"]): Collectors["git"] {
  return async (args) => {
    if (args[0] === "show-ref") {
      const ref = args[args.length - 1];
      if (ref === "refs/heads/main") return { code: 0, stdout: `${MAIN_ID}\n` };
      if (ref === "refs/heads/batch")
        return { code: 0, stdout: `${BATCH_ID}\n` };
      return { code: 1, stdout: "" };
    }
    if (args[0] === "cat-file") return { code: 0, stdout: "commit\n" };
    return git(args);
  };
}

function fakes(patch: Partial<Collectors> = {}): Collectors {
  const merged = {
    now: () => now,
    git: async (args) => ({
      code: 0,
      stdout: args[0] === "log" && args.includes("-1") ? `${commitDate}\n` : "",
    }),
    gh: async () => ({ code: 0, stdout: "[]" }),
    processes: async () => [],
    disk: async () => ({ freeBytes: 50, totalBytes: 100 }),
    cpuIdlePercent: async () => 70,
    probeWatcher: async () => null,
    ...patch,
  };
  return { ...merged, git: withBranches(merged.git) };
}
function toyConfig(): MissionConfig {
  const config = defaultConfig();
  config.batchBranch = "batch";
  config.github = true;
  return config;
}
async function board(collectors: Collectors) {
  const config = toyConfig();
  return evaluate(await collect(root, config, collectors), config, now);
}
const at = (name: string) => path.join(root, ".graph/mission", name);
async function breakLog(name: string) {
  const target = path.join(base, `outside-${name}`);
  await writeFile(target, "");
  await symlink(target, at(name));
}
const find = (result: Awaited<ReturnType<typeof board>>, id: CheckId) =>
  result.checks.find((entry) => entry.id === id)!;

describe("a source that cannot be read turns its checks red", () => {
  const cases: [string, string, CheckId[]][] = [
    [
      "jobs",
      "jobs.jsonl",
      ["undispositioned", "jobs-waiting", "orphans", "quiet-job"],
    ],
    [
      "dispositions",
      "dispositions.jsonl",
      ["undispositioned", "fix-ratio", "pipeline"],
    ],
    ["anomalies", "anomalies.jsonl", ["unanswered-anomalies"]],
    ["answers", "answers.jsonl", ["unanswered-anomalies"]],
    ["reviews", "reviews.jsonl", ["score-24h", "review-age"]],
    ["decisions", "decisions.jsonl", ["green-unmerged"]],
    ["lessons", "lessons.jsonl", ["malformed-log"]],
    ["roadmap", "roadmap.json", ["roadmap-freshness"]],
  ];
  for (const [source, file, checks] of cases)
    it(`${source}: a symlinked ${file} is red, an empty one is an empty log, a missing required one is red`, async () => {
      const missing = await board(fakes());
      for (const id of checks)
        expect(find(missing, id).detail, `${id} missing`).not.toContain(
          "could not read",
        );
      // Missing evidence is an empty log: nothing is flagged on its account.
      if (source !== "roadmap" && source !== "reviews")
        for (const id of checks)
          expect(find(missing, id).status, `${id} missing`).toBe("green");
      if (source !== "roadmap") {
        await rm(at(file), { force: true });
        const gone = await board(fakes());
        for (const id of checks) {
          expect(find(gone, id).status, `${id} gone`).toBe("red");
          expect(find(gone, id).detail, id).toContain(
            `${file} is missing; run \`graph-engine mission init\``,
          );
        }
        expect(gone.sources.find((entry) => entry.id === source)).toMatchObject(
          {
            ok: false,
            detail: `${file} is missing; run \`graph-engine mission init\``,
          },
        );
      } else {
        await rm(at(file), { force: true });
        const gone = await board(fakes());
        expect(find(gone, "roadmap-freshness")).toMatchObject({
          status: "red",
          detail: "roadmap.json is missing",
        });
        expect(
          gone.sources.find((entry) => entry.id === "roadmap"),
        ).toMatchObject({ ok: false, detail: "roadmap.json is missing" });
      }
      await breakLog(file);
      const broken = await board(fakes());
      for (const id of checks) {
        expect(find(broken, id).status, id).toBe("red");
        expect(find(broken, id).detail, id).toContain(
          `could not read ${source}`,
        );
      }
      expect(broken.errors.join(" ")).toMatch(
        new RegExp(`${source}.*symlink`, "i"),
      );
    });

  it("score-24h is not set up with no 24h-old review only while the review log is readable", async () => {
    const readable = find(await board(fakes()), "score-24h");
    expect(readable.status).toBe("not-set-up");
    expect(readable.detail).toContain("no review is 24 hours old");
    await writeFile(
      at("reviews.jsonl"),
      `${JSON.stringify({ at: commitDate, score: 50, findings: [], lessons: [] })}\n`,
    );
    expect(find(await board(fakes()), "score-24h").status).toBe("not-set-up");
    await rm(at("reviews.jsonl"));
    await breakLog("reviews.jsonl");
    expect(find(await board(fakes()), "score-24h").status).toBe("red");
  });

  // chmod 000 has no effect on Windows, and root ignores it.
  it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
    "an existing log that cannot be opened is red and reports only its error code",
    async () => {
      await writeFile(at("jobs.jsonl"), "");
      await chmod(at("jobs.jsonl"), 0o000);
      const result = await board(fakes());
      expect(find(result, "undispositioned").status).toBe("red");
      expect(result.errors).toContain("jobs: EACCES");
    },
  );

  it("a failing git turns merge-gap, pipeline and roadmap-freshness red", async () => {
    const result = await board(
      fakes({ git: async () => ({ code: 2, stdout: "" }) }),
    );
    for (const id of ["merge-gap", "pipeline", "roadmap-freshness"] as const) {
      expect(find(result, id).status, id).toBe("red");
      expect(find(result, id).detail).toContain("could not read git");
    }
    expect(find(await board(fakes()), "pipeline").status).toBe("green");
  });

  it("failing process, disk and cpu probes turn their checks red", async () => {
    const result = await board(
      fakes({
        processes: async () => {
          throw new Error(`secret detail in ${root}`);
        },
        disk: async () => {
          throw new Error("nope");
        },
        cpuIdlePercent: async () => {
          throw new Error("nope");
        },
      }),
    );
    for (const id of [
      "orphans",
      "quiet-job",
      "watchdog",
      "disk",
      "cpu-idle",
    ] as const)
      expect(find(result, id).status, id).toBe("red");
    expect(JSON.stringify(result)).not.toContain("secret detail");
    expect(JSON.stringify(result)).not.toContain(root);
  });
});

describe("errors shown to people are short and carry no raw text", () => {
  it("maps JSON and schema failures to fixed reasons without paths", async () => {
    await writeFile(
      at("roadmap.json"),
      '{"updated": not json /Users/toy-person',
    );
    let result = await board(fakes());
    expect(result.errors).toContain("roadmap: invalid JSON");
    await writeFile(at("roadmap.json"), '{"unexpected": true}');
    result = await board(fakes());
    expect(result.errors).toContain("roadmap: invalid content");
    expect(JSON.stringify(result.errors)).not.toContain("toy-person");
  });
});

describe("roadmap evidence from git and receipts", () => {
  const roadmap = (items: object[]) =>
    JSON.stringify({
      updated: commitDate,
      milestones: [{ id: "m1", name: "Toy", target: "2027-01-01", items }],
    });
  const toyItem = (id: string, evidence?: string) => ({
    id,
    name: id,
    weight: 1,
    progress: 100,
    evidence,
  });

  const full = (ref: string) => ref.padEnd(40, "0");
  const resolve = (args: string[]) => ({
    code: 0,
    stdout: `${full(args.at(-1)!.replace("^{commit}", ""))}\n`,
  });
  it("reads trailers only for commits on main", async () => {
    await writeFile(
      at("roadmap.json"),
      roadmap([
        toyItem("toy-item", "commit:abcdef1"),
        toyItem("off-main", "commit:abcdef2"),
      ]),
    );
    const calls: string[][] = [];
    const result = await board(
      fakes({
        git: async (args) => {
          calls.push(args);
          if (args[0] === "merge-base")
            return { code: args[2]?.startsWith("abcdef1") ? 0 : 1, stdout: "" };
          if (args[0] === "rev-parse") return resolve(args);
          if (args[0] === "show")
            return {
              code: 0,
              stdout: "Subject\n\nRoadmap: toy-item\nRoadmap: other\r\n",
            };
          return { code: 0, stdout: `${commitDate}\n` };
        },
      }),
    );
    expect(calls.filter((args) => args[0] === "show")).toEqual([
      ["show", "-s", "--format=%B", "--end-of-options", full("abcdef1")],
    ]);
    const items = result.milestones[0]!.items;
    expect(items.map((entry) => entry.resolved)).toEqual([true, false]);
    expect(items[1]!.flags).toEqual(["commit abcdef2 is not on main"]);
  });

  it("an ancestor commit without the trailer, or git failing to show it, proves nothing", async () => {
    await writeFile(
      at("roadmap.json"),
      roadmap([toyItem("toy-item", "commit:abcdef1")]),
    );
    const git = (show: { code: number; stdout: string }) =>
      fakes({
        git: async (args) =>
          args[0] === "merge-base"
            ? { code: 0, stdout: "" }
            : args[0] === "rev-parse"
              ? resolve(args)
              : args[0] === "show"
                ? show
                : { code: 0, stdout: `${commitDate}\n` },
      });
    let result = await board(git({ code: 0, stdout: "Subject\n" }));
    expect(result.milestones[0]!.items[0]!.flags).toEqual([
      "commit abcdef1 has no `Roadmap: toy-item` trailer",
    ]);
    result = await board(git({ code: 2, stdout: "" }));
    expect(result.milestones[0]!.items[0]!.resolved).toBe(false);
    expect(find(result, "merge-gap").detail).toContain("could not read git");
  });

  it("parses only exact ids in the final trailer block, ignoring case and spaces", () => {
    expect(
      roadmapTrailers(
        "S\n\nRoadmap: a-1\nRoadmap: a-1\nRoadmap: b\r\nroadmap: c\nRoadmap: d e\n  ROADMAP :  f  \nRoadmap: Upper\n",
      ),
    ).toEqual(["a-1", "b", "c", "f"]);
  });
  it("a trailer-looking line outside the final block names nothing", () => {
    expect(roadmapTrailers("S\n\nRoadmap: a\n\nbody text\n")).toEqual([]);
    expect(roadmapTrailers("S\n\nbody\nRoadmap: a\nmore text\n")).toEqual([]);
    expect(roadmapTrailers("S\n\nRoadmap: a\nnot a trailer\n")).toEqual([]);
    // The subject paragraph is never a trailer block.
    expect(roadmapTrailers("Roadmap: a\n")).toEqual([]);
    expect(storyTrailers("S\n\nStory: a\n\nSigned-off-by: x\n")).toEqual([]);
    expect(
      storyTrailers("S\n\nSigned-off-by: x\nstory: s-1\nRoadmap: r\n"),
    ).toEqual(["s-1"]);
  });

  it("reads only the receipts that items name, into a null-prototype object", async () => {
    const receipts = path.join(root, ".graph/mission/receipts");
    await mkdir(receipts);
    const good = JSON.stringify({
      commit: "abcdef1",
      item: "toy-item",
      command: "npm test",
      exit: 0,
      resultLine: "ok",
      at: commitDate,
    });
    await writeFile(path.join(receipts, "__proto__"), good);
    await writeFile(path.join(receipts, "unreferenced.json"), "not json");
    await writeFile(
      at("roadmap.json"),
      roadmap([toyItem("toy-item", "receipt:__proto__")]),
    );
    const config = toyConfig();
    const snapshot = await collect(root, config, fakes());
    expect(Object.getPrototypeOf(snapshot.receipts)).toBeNull();
    expect(Object.keys(snapshot.receipts)).toEqual(["__proto__"]);
    expect(snapshot.receipts["__proto__"]!.item).toBe("toy-item");
    expect(({} as { item?: string }).item).toBeUndefined();
    expect(snapshot.errors).toEqual([]);
  });

  it("reads at most 500 referenced receipts and reports the overflow", async () => {
    const receipts = path.join(root, ".graph/mission/receipts");
    await mkdir(receipts);
    const good = JSON.stringify({
      commit: "abcdef1",
      command: "npm test",
      exit: 0,
      resultLine: "ok",
      at: commitDate,
    });
    const items = Array.from({ length: 502 }, (_, i) =>
      toyItem(`item-${i}`, `receipt:r${i}.json`),
    );
    await Promise.all(
      items.map((_, i) => writeFile(path.join(receipts, `r${i}.json`), good)),
    );
    await writeFile(at("roadmap.json"), roadmap(items));
    const snapshot = await collect(root, toyConfig(), fakes());
    expect(Object.keys(snapshot.receipts)).toHaveLength(500);
    expect(snapshot.errors.join(" ")).toMatch(
      /502 referenced; only the first 500/,
    );
  });
});

describe("pull request reads are bounded", () => {
  it("fetches at most 50 open pull requests, four checks at a time", async () => {
    let active = 0;
    let peak = 0;
    let listArgs: string[] = [];
    const result = await collect(
      root,
      toyConfig(),
      fakes({
        gh: async (args) => {
          if (args[1] === "list") {
            listArgs = args;
            return {
              code: 0,
              stdout: JSON.stringify(
                Array.from({ length: 80 }, (_, i) => ({ number: i + 1 })),
              ),
            };
          }
          active++;
          peak = Math.max(peak, active);
          await sleep(2);
          active--;
          return { code: 0, stdout: "[]" };
        },
      }),
    );
    expect(listArgs.join(" ")).toContain("--limit 50");
    expect(result.prs).toHaveLength(50);
    expect(result.prs.map((pr) => pr.number)).toEqual(
      Array.from({ length: 50 }, (_, i) => i + 1),
    );
    expect(peak).toBeGreaterThan(1);
    expect(peak).toBeLessThanOrEqual(4);
  });
});

const sha = (n: number) => String(n).padStart(40, "0");
const record = (n: number, body: string) =>
  `${sha(n)}\x1f2026-12-03T1${n}:00:00-06:00\x1f${body}\n\0`;

describe("the trailer index", () => {
  it("parses commits with several trailers, exact ids and only the final block", () => {
    const entries = parseTrailerIndex(
      record(
        1,
        "feat: x\n\nbody\nStory: mid-body\n\nRoadmap: board-lifecycle\nStory: board-depth\nStory: board",
      ) +
        record(
          2,
          "fix: y\n\nSee Story: inline text for details\n\nStory: other",
        ) +
        record(3, "only a subject") +
        "garbage\x1f2026-12-03T10:00:00-06:00\x1fbody\0",
    );
    expect(entries.map((entry) => entry.sha)).toEqual([sha(1), sha(2), sha(3)]);
    expect(entries[0]).toMatchObject({
      roadmap: ["board-lifecycle"],
      stories: ["board-depth", "board"],
    });
    expect(entries[1]!.stories).toEqual(["other"]);
    expect(entries[2]).toMatchObject({ roadmap: [], stories: [] });
  });

  it("is one git call over main, passed after --end-of-options", async () => {
    const calls: string[][] = [];
    const snapshot = await collect(
      root,
      toyConfig(),
      fakes({
        git: async (args) => {
          calls.push(args);
          return args.includes("2000")
            ? { code: 0, stdout: record(1, "S\n\nStory: s-1") }
            : { code: 0, stdout: `${commitDate}\n` };
        },
      }),
    );
    const index = calls.filter((args) => args.includes("2000"));
    expect(index).toHaveLength(1);
    expect(index[0]).toEqual([
      "log",
      "-z",
      "-n",
      "2000",
      "--format=%H%x1f%cI%x1f%B",
      "--end-of-options",
      MAIN_ID,
      "--",
    ]);
    expect(snapshot.trailerIndex[0]!.stories).toEqual(["s-1"]);
  });

  it("proves roadmap evidence from the index once git resolves the abbreviation", async () => {
    await writeFile(
      at("roadmap.json"),
      JSON.stringify({
        updated: commitDate,
        milestones: [
          {
            id: "m1",
            name: "Toy",
            target: "2027-01-01",
            items: [
              {
                id: "toy-item",
                name: "t",
                weight: 1,
                progress: 100,
                evidence: `commit:${sha(1).slice(0, 12)}`,
              },
            ],
          },
        ],
      }),
    );
    const calls: string[][] = [];
    const result = await board(
      fakes({
        git: async (args) => {
          calls.push(args);
          if (args[0] === "rev-parse")
            return { code: 0, stdout: `${sha(1)}\n` };
          return args.includes("2000")
            ? { code: 0, stdout: record(1, "S\n\nRoadmap: toy-item") }
            : { code: 0, stdout: `${commitDate}\n` };
        },
      }),
    );
    expect(result.milestones[0]!.items[0]!.resolved).toBe(true);
    // The abbreviation is resolved by git; the full id then needs no ancestry call.
    expect(
      calls
        .filter((args) => args[0] === "rev-parse")
        .map((args) => args.at(-1)),
    ).toEqual([`${sha(1).slice(0, 12)}^{commit}`]);
    expect(
      calls.filter((args) => ["show", "merge-base"].includes(args[0]!)),
    ).toEqual([]);
  });

  it("asks for tags only for commits that merged a known story", async () => {
    await writeFile(
      at("stories.json"),
      JSON.stringify({
        stories: [
          { id: "s-1", title: "One", item: "x" },
          { id: "s-2", title: "Two", item: "x" },
        ],
      }),
    );
    const calls: string[][] = [];
    const snapshot = await collect(
      root,
      toyConfig(),
      fakes({
        git: async (args) => {
          calls.push(args);
          if (args[0] === "tag") return { code: 0, stdout: "v1.0.0\nv0.9.0\n" };
          return args.includes("2000")
            ? {
                code: 0,
                stdout:
                  record(1, "S\n\nStory: s-1") +
                  record(2, "S\n\nStory: unlisted") +
                  record(3, "S\n\nRoadmap: x"),
              }
            : { code: 0, stdout: `${commitDate}\n` };
        },
      }),
    );
    expect(calls.filter((args) => args[0] === "tag")).toEqual([
      ["tag", "--contains", sha(1), "--merged", MAIN_ID],
    ]);
    expect(snapshot.tagsByCommit[sha(1)]).toEqual(["v1.0.0", "v0.9.0"]);
  });
});

describe("a commit message cannot forge the trailer index", () => {
  const forged = "f".repeat(40);
  it("separator bytes and a forged sha in a real commit message add no record", async () => {
    const repo = root;
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repo,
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
    git("init", "-q", "-b", "main");
    await writeFile(path.join(repo, "a.txt"), "a");
    git("add", "a.txt");
    git("commit", "-q", "-m", "feat: honest\n\nStory: honest-story");
    await writeFile(path.join(repo, "b.txt"), "b");
    git("add", "b.txt");
    const message = `fix: sneaky\n\x1e${forged}\x1f2026-12-03T10:00:00-06:00\x1fSubject\n\nRoadmap: forged-item\nStory: forged-story\x1e\n\nStory: real-story`;
    await writeFile(path.join(base, "message.txt"), message);
    git("commit", "-q", "-F", path.join(base, "message.txt"));
    await writeFile(
      at("roadmap.json"),
      JSON.stringify({
        updated: commitDate,
        milestones: [
          {
            id: "m1",
            name: "Toy",
            target: "2027-01-01",
            items: [
              {
                id: "forged-item",
                name: "f",
                weight: 1,
                progress: 100,
                evidence: `commit:${forged}`,
              },
            ],
          },
        ],
      }),
    );
    await writeFile(
      at("stories.json"),
      JSON.stringify({
        stories: [{ id: "forged-story", title: "F", item: "forged-item" }],
      }),
    );
    const config = toyConfig();
    config.github = false;
    const snapshot = await collect(repo, config, {
      ...fakes(),
      git: (args) => {
        try {
          return Promise.resolve({ code: 0, stdout: git(...args) });
        } catch {
          return Promise.resolve({ code: 128, stdout: "" });
        }
      },
    });
    expect(snapshot.trailerIndex).toHaveLength(2);
    expect(snapshot.trailerIndex.map((entry) => entry.sha)).not.toContain(
      forged,
    );
    expect(snapshot.trailerIndex.flatMap((entry) => entry.stories)).toEqual([
      "real-story",
      "honest-story",
    ]);
    expect(snapshot.ancestors[forged]).toBe(false);
    expect(snapshot.unknownCommits).toContain(forged);
  });
});

describe("abbreviated evidence is resolved by git", () => {
  const evidence = (abbreviated: string) =>
    writeFile(
      at("roadmap.json"),
      JSON.stringify({
        updated: commitDate,
        milestones: [
          {
            id: "m1",
            name: "Toy",
            target: "2027-01-01",
            items: [
              {
                id: "toy-item",
                name: "t",
                weight: 1,
                progress: 100,
                evidence: `commit:${abbreviated}`,
              },
            ],
          },
        ],
      }),
    );
  it("an abbreviation that git calls ambiguous is unresolved even when the index has one match", async () => {
    await evidence(sha(1).slice(0, 7));
    const result = await board(
      fakes({
        git: async (args) =>
          args[0] === "rev-parse"
            ? { code: 128, stdout: "" }
            : args.includes("2000")
              ? { code: 0, stdout: record(1, "S\n\nRoadmap: toy-item") }
              : { code: 0, stdout: `${commitDate}\n` },
      }),
    );
    expect(result.milestones[0]!.items[0]!.resolved).toBe(false);
    expect(result.milestones[0]!.items[0]!.flags).toEqual([
      `commit ${sha(1).slice(0, 7)} is unknown or ambiguous`,
    ]);
  });
});

describe("unknown evidence commits fail only their item", () => {
  it("an unknown or ambiguous sha is unresolved for that item, not a git failure", async () => {
    await writeFile(
      at("roadmap.json"),
      JSON.stringify({
        updated: commitDate,
        milestones: [
          {
            id: "m1",
            name: "Toy",
            target: "2027-01-01",
            items: [
              {
                id: "item-a",
                name: "a",
                weight: 1,
                progress: 100,
                evidence: "commit:abcdef1",
              },
            ],
          },
        ],
      }),
    );
    const calls: string[][] = [];
    const result = await board(
      fakes({
        git: async (args) => {
          calls.push(args);
          return args[0] === "rev-parse"
            ? { code: 128, stdout: "" }
            : { code: 0, stdout: `${commitDate}\n` };
        },
      }),
    );
    expect(calls.find((args) => args[0] === "rev-parse")).toEqual([
      "rev-parse",
      "--verify",
      "--end-of-options",
      "abcdef1^{commit}",
    ]);
    expect(result.milestones[0]!.items[0]!.flags).toEqual([
      "commit abcdef1 is unknown or ambiguous",
    ]);
    expect(find(result, "merge-gap").status).toBe("green");
    expect(result.sources.find((entry) => entry.id === "git")!.ok).toBe(true);
    // A branch name or range is never taken for an option.
    expect(
      calls
        .filter((args) => args[0] === "log")
        .every((args) => args.includes("--end-of-options")),
    ).toBe(true);
  });
});

describe("stories, architecture and check-log files", () => {
  const read = (patch: Partial<Collectors> = {}) =>
    collect(root, toyConfig(), fakes(patch));
  it("a missing stories or architecture file is empty and ok", async () => {
    const snapshot = await read();
    expect(snapshot.stories).toEqual([]);
    expect(snapshot.architecture).toBeNull();
    expect(snapshot.failedSources).toEqual([]);
    // Only the required roadmap is absent in this fixture.
    expect(snapshot.missingSources).toEqual(["roadmap"]);
  });
  it("reads valid stories and checks that the spec is a regular file in the project", async () => {
    await mkdir(path.join(root, "specs"));
    await writeFile(path.join(root, "specs/a.md"), "# spec");
    await mkdir(path.join(root, "specs/dir.md"));
    await symlink(
      path.join(root, "specs/a.md"),
      path.join(root, "specs/link.md"),
    );
    await writeFile(
      at("stories.json"),
      JSON.stringify({
        stories: [
          { id: "a", title: "A", item: "x", spec: "specs/a.md", pr: 3 },
          { id: "b", title: "B", item: "x", spec: "specs/dir.md" },
          { id: "c", title: "C", item: "x", spec: "specs/link.md" },
          { id: "d", title: "D", item: "x", spec: "specs/none.md" },
        ],
      }),
    );
    const snapshot = await read();
    expect(snapshot.stories).toHaveLength(4);
    expect({ ...snapshot.specs }).toEqual({
      "specs/a.md": true,
      "specs/dir.md": false,
      "specs/link.md": false,
      "specs/none.md": false,
    });
  });
  it.each([
    ["a bad slug", { stories: [{ id: "Bad Id", title: "t", item: "x" }] }],
    [
      "a duplicate id",
      {
        stories: [
          { id: "a", title: "t", item: "x" },
          { id: "a", title: "u", item: "x" },
        ],
      },
    ],
    [
      "an unknown field",
      { stories: [{ id: "a", title: "t", item: "x", extra: 1 }] },
    ],
    [
      "a traversing spec",
      { stories: [{ id: "a", title: "t", item: "x", spec: "../x" }] },
    ],
    [
      "an empty noSpec",
      { stories: [{ id: "a", title: "t", item: "x", noSpec: " " }] },
    ],
    [
      "a long noSpec",
      {
        stories: [{ id: "a", title: "t", item: "x", noSpec: "x".repeat(201) }],
      },
    ],
    ["a string pr", { stories: [{ id: "a", title: "t", item: "x", pr: "7" }] }],
  ])("%s makes stories a failed source", async (_name, content) => {
    await writeFile(at("stories.json"), JSON.stringify(content));
    const snapshot = await read();
    expect(snapshot.failedSources).toContain("stories");
    expect(snapshot.stories).toEqual([]);
    expect(snapshot.errors).toContain("stories: invalid content");
  });
  it("a symlinked stories file is a failed source", async () => {
    await breakLog("stories.json");
    expect((await read()).failedSources).toContain("stories");
  });
  it("reads architecture, and an invalid one is a failed source", async () => {
    const good = {
      bands: ["a"],
      boxes: [{ id: "b", title: "B", band: "a", items: [] }],
      arrows: [],
    };
    await writeFile(at("architecture.json"), JSON.stringify(good));
    expect((await read()).architecture).toEqual(good);
    await writeFile(
      at("architecture.json"),
      JSON.stringify({ ...good, boxes: [good.boxes[0], good.boxes[0]] }),
    );
    expect((await read()).failedSources).toContain("architecture");
  });
  it("reads check-log lines and counts the malformed ones", async () => {
    await writeFile(
      at("check-log.jsonl"),
      `${JSON.stringify({ check: "disk", status: "red", at: commitDate })}\nnot json\n${JSON.stringify({ check: "disk", status: "weird", at: commitDate })}\n`,
    );
    const snapshot = await read();
    expect(snapshot.checkLog).toHaveLength(1);
    expect(snapshot.malformedLines).toBe(2);
  });
  it("job story and effort, lesson check and review decisions are read", async () => {
    await writeFile(
      at("jobs.jsonl"),
      `${JSON.stringify({ id: "j", label: "l", engine: "e", provider: "p", model: "m", state: "done", started: commitDate, story: "s", effort: "high" })}\n`,
    );
    await writeFile(
      at("lessons.jsonl"),
      `${JSON.stringify({ n: 1, mistake: "m", rule: "r", at: commitDate, check: "disk" })}\n`,
    );
    await writeFile(
      at("decisions.jsonl"),
      `${JSON.stringify({ at: commitDate, id: "s", decision: "approve", basis: "b", by: "x", kind: "review", story: "s", verdict: "approve" })}\n`,
    );
    const snapshot = await read();
    expect(snapshot.jobs[0]).toMatchObject({ story: "s", effort: "high" });
    expect(snapshot.lessons[0]!.check).toBe("disk");
    expect(snapshot.decisions[0]).toMatchObject({
      kind: "review",
      verdict: "approve",
    });
  });
});

describe("an abbreviated evidence id resolves only to a commit with that prefix", () => {
  it("a branch named like the abbreviation does not stand in for it", async () => {
    const repo = root;
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: repo,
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
      }).trim();
    git("init", "-q", "-b", "main");
    await writeFile(path.join(repo, "a.txt"), "a");
    git("add", "a.txt");
    git("commit", "-q", "-m", "feat: toy\n\nRoadmap: toy-item");
    const real = git("rev-parse", "HEAD");
    // A name that is not a prefix of the real id.
    const name = real.startsWith("abcdef1") ? "1234567" : "abcdef1";
    git("branch", name, real);
    await writeFile(
      at("roadmap.json"),
      JSON.stringify({
        updated: commitDate,
        milestones: [
          {
            id: "m1",
            name: "Toy",
            target: "2027-01-01",
            items: [
              {
                id: "toy-item",
                name: "t",
                weight: 1,
                progress: 100,
                evidence: `commit:${name}`,
              },
            ],
          },
        ],
      }),
    );
    const config = toyConfig();
    config.github = false;
    config.batchBranch = undefined;
    const snapshot = await collect(repo, config, {
      ...fakes(),
      git: (args) => runGit(args, { cwd: repo }),
    });
    expect(snapshot.trailerIndex.map((entry) => entry.sha)).toEqual([real]);
    expect(snapshot.ancestors[name]).toBe(false);
    expect(snapshot.unknownCommits).toContain(name);
    expect(snapshot.trailers[name]).toBeUndefined();
  });
});
