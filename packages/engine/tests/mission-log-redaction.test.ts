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
  base = await mkdtemp(path.join(os.tmpdir(), "mission-log-redaction-"));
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

async function lessonBoard(mistake: string) {
  await writeFile(
    path.join(root, ".graph/mission/lessons.jsonl"),
    `${JSON.stringify({ n: 1, mistake, rule: "r", at })}\n`,
  );
  const config = defaultConfig();
  return evaluate(await collect(root, config, collectors), config, now);
}

describe("address redaction on long log text", () => {
  it("redacts addresses in log text", async () => {
    const board = await lessonBoard("mail dev@example.com about it");
    expect(board.lessons[0]?.mistake).toBe("mail [EMAIL] about it");
  });
  it("redacts a long run of address-like text in linear time", async () => {
    const started = Date.now();
    const board = await lessonBoard(`${"a.".repeat(100_000)}@b`);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(board.lessons).toHaveLength(1);
  }, 300_000);
});
