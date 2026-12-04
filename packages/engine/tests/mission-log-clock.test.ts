import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collect } from "../src/mission/collectors.js";
import { defaultConfig } from "../src/mission/config.js";
import { evaluate } from "../src/mission/evaluate.js";
import type { Collectors } from "../src/mission/types.js";

const now = new Date("2026-12-03T12:00:00-06:00");
const at = "2026-12-03T11:00:00-06:00";
let base: string;
let root: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "mission-log-clock-"));
  root = path.join(base, "project");
  await mkdir(path.join(root, ".graph/mission"), { recursive: true });
  for (const name of [
    "jobs.jsonl",
    "dispositions.jsonl",
    "decisions.jsonl",
    "reviews.jsonl",
    "lessons.jsonl",
    "anomalies.jsonl",
    "answers.jsonl",
    "check-log.jsonl",
  ])
    await writeFile(path.join(root, ".graph/mission", name), "");
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

const collectors: Collectors = {
  now: () => now,
  git: async () => ({ code: 0, stdout: "" }),
  gh: async () => ({ code: 0, stdout: "[]" }),
  processes: async () => [],
  disk: async () => ({ freeBytes: 50, totalBytes: 100 }),
  cpuIdlePercent: async () => 70,
  probeWatcher: async () => null,
};

const recent = "2026-12-03T11:50:00-06:00";
const future = "2099-01-01T00:00:00Z";
const log = (name: string, entry: object) =>
  writeFile(
    path.join(root, ".graph/mission", name),
    `${JSON.stringify(entry)}\n`,
  );
/** Git that reports `main` with a last commit at `date`. */
const dated = (date: string): Collectors => ({
  ...collectors,
  git: async (args) => {
    if (args[0] === "show-ref")
      return args[args.length - 1] === "refs/heads/main"
        ? { code: 0, stdout: `${"a".repeat(40)}\n` }
        : { code: 1, stdout: "" };
    if (args[0] === "cat-file") return { code: 0, stdout: "commit\n" };
    if (args[0] === "log" && args.includes("-1"))
      return { code: 0, stdout: `${date}\n` };
    return { code: 0, stdout: "" };
  },
});
async function status(id: string, config = defaultConfig(), git = at) {
  const board = evaluate(await collect(root, config, dated(git)), config, now);
  return board.checks.find((check) => check.id === id)?.status;
}

describe("evidence dated in the future", () => {
  it("a review dated in the future does not keep review-age green", async () => {
    await log("reviews.jsonl", { at: recent, findings: [], lessons: [] });
    expect(await status("review-age")).toBe("green");
    await log("reviews.jsonl", { at: future, findings: [], lessons: [] });
    expect(await status("review-age")).toBe("red");
  });
  it("a judgement run dated in the future does not keep judgement green", async () => {
    const config = defaultConfig();
    config.judgement = { command: ["judge"], intervalMinutes: 30 };
    await log("judgement-log.jsonl", { at: recent, ok: true, anomalies: 0 });
    expect(await status("judgement", config)).toBe("green");
    await log("judgement-log.jsonl", { at: future, ok: true, anomalies: 0 });
    expect(await status("judgement", config)).toBe("red");
  });
  it("a last commit dated in the future does not keep merge-gap green", async () => {
    expect(await status("merge-gap", defaultConfig(), at)).toBe("green");
    expect(await status("merge-gap", defaultConfig(), future)).toBe("red");
  });
  it("a few seconds of clock difference is tolerated", async () => {
    const ahead = new Date(now.getTime() + 30_000).toISOString();
    await log("reviews.jsonl", { at: ahead, findings: [], lessons: [] });
    expect(await status("review-age")).toBe("green");
  });
});
