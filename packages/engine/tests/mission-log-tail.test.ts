import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MAX_READ_BYTES, collect } from "../src/mission/collectors.js";
import { defaultConfig } from "../src/mission/config.js";
import { evaluate } from "../src/mission/evaluate.js";
import type { Collectors } from "../src/mission/types.js";

const now = new Date("2026-12-03T12:00:00-06:00");
const at = "2026-12-03T11:00:00-06:00";
let base: string;
let root: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(os.tmpdir(), "mission-log-tail-"));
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

const job = {
  id: "j1",
  label: "l",
  engine: "e",
  provider: "p",
  model: "m",
  state: "done",
  verdict: "CLEAN",
  started: at,
};

describe("a log whose newest line is longer than the read window", () => {
  for (const ending of ["", "\n"])
    it(`counts the unreadable line as malformed${ending ? " (newline-terminated)" : ""}`, async () => {
      await writeFile(
        path.join(root, ".graph/mission/jobs.jsonl"),
        `${JSON.stringify(job)}\n${"x".repeat(MAX_READ_BYTES + 1024)}${ending}`,
      );
      const config = defaultConfig();
      const snapshot = await collect(root, config, collectors);
      expect(snapshot.malformedLines).toBeGreaterThan(0);
      const board = evaluate(snapshot, config, now);
      expect(
        board.checks.find((check) => check.id === "malformed-log")?.status,
      ).toBe("red");
    });
  it("reads the complete lines after a cut one as before", async () => {
    await writeFile(
      path.join(root, ".graph/mission/jobs.jsonl"),
      `${"x".repeat(MAX_READ_BYTES + 1024)}\n${JSON.stringify(job)}\n`,
    );
    const snapshot = await collect(root, defaultConfig(), collectors);
    expect(snapshot.jobs.map((entry) => entry.id)).toEqual(["j1"]);
    expect(snapshot.malformedLines).toBe(0);
  });
});
