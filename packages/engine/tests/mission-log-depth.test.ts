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
  base = await mkdtemp(path.join(os.tmpdir(), "mission-log-depth-"));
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

describe("review log nesting", () => {
  it("counts a deeply nested review line as malformed instead of failing the board", async () => {
    const depth = 20_000;
    const nested = "[".repeat(depth) + "]".repeat(depth);
    const good = { at, score: 10, findings: ["one"], lessons: [] };
    await writeFile(
      path.join(root, ".graph/mission/reviews.jsonl"),
      `${JSON.stringify(good)}\n{"at":"${at}","findings":[${nested}],"lessons":[]}\n`,
    );
    const config = defaultConfig();
    const snapshot = await collect(root, config, collectors);
    expect(snapshot.reviews).toHaveLength(1);
    expect(snapshot.malformedLines).toBe(1);
    const board = evaluate(snapshot, config, now);
    expect(
      board.checks.find((check) => check.id === "malformed-log")?.status,
    ).toBe("red");
  });
  it("still reads ordinary nested findings", async () => {
    const finding = { severity: "low", where: { file: "a.ts", lines: [1, 2] } };
    await writeFile(
      path.join(root, ".graph/mission/reviews.jsonl"),
      `${JSON.stringify({ at, findings: [finding], lessons: [] })}\n`,
    );
    const snapshot = await collect(root, defaultConfig(), collectors);
    expect(snapshot.reviews).toHaveLength(1);
    expect(snapshot.malformedLines).toBe(0);
  });
});
