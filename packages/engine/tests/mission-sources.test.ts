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
import { collect, roadmapTrailers } from "../src/mission/collectors.js";
import { defaultConfig } from "../src/mission/config.js";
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
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

function fakes(patch: Partial<Collectors> = {}): Collectors {
  return {
    now: () => now,
    git: async (args) => ({
      code: 0,
      stdout: args[0] === "log" && args.includes("-1") ? `${commitDate}\n` : "",
    }),
    gh: async () => ({ code: 0, stdout: "[]" }),
    processes: async () => [],
    disk: async () => ({ freeBytes: 50, totalBytes: 100 }),
    cpuIdlePercent: async () => 70,
    ...patch,
  };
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
    it(`${source}: a symlinked ${file} is red, a missing one is an empty log`, async () => {
      const missing = await board(fakes());
      for (const id of checks)
        expect(find(missing, id).detail, `${id} missing`).not.toContain(
          "could not read",
        );
      // Missing evidence is an empty log: nothing is flagged on its account.
      if (source !== "roadmap" && source !== "reviews")
        for (const id of checks)
          expect(find(missing, id).status, `${id} missing`).toBe("green");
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

  it("score-24h is green with no 24h-old review only while the review log is readable", async () => {
    const readable = find(await board(fakes()), "score-24h");
    expect(readable.status).toBe("green");
    expect(readable.detail).toContain("review log was read");
    await writeFile(
      at("reviews.jsonl"),
      `${JSON.stringify({ at: commitDate, score: 50, findings: [], lessons: [] })}\n`,
    );
    expect(find(await board(fakes()), "score-24h").status).toBe("green");
    await rm(at("reviews.jsonl"));
    await breakLog("reviews.jsonl");
    expect(find(await board(fakes()), "score-24h").status).toBe("red");
  });

  it.skipIf(process.getuid?.() === 0)(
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
            return { code: args[2] === "abcdef1" ? 0 : 1, stdout: "" };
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
      ["show", "-s", "--format=%B", "abcdef1"],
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

  it("parses only exact trailer lines", () => {
    expect(
      roadmapTrailers(
        "S\n\nRoadmap: a-1\nRoadmap: a-1\nRoadmap: b\r\nroadmap: c\nRoadmap: d e\n Roadmap: f\nRoadmap: Upper\n",
      ),
    ).toEqual(["a-1", "b"]);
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
