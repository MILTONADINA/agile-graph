import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  registerMissionCommands,
  type WriteGuard,
} from "../src/mission/cli.js";
import { HOOK_BLOCK } from "../src/mission/hook.js";
import type { Collectors } from "../src/mission/types.js";

const START = "Thu Dec 3 18:00:00 2026";
let root: string;
let out: string;
let err: string;
let priorExit: typeof process.exitCode;
const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
const now = new Date("2026-12-03T12:00:00.000Z");
const collectors: Collectors = {
  now: () => now,
  git: async () => ({ code: 0, stdout: "" }),
  gh: async () => ({ code: 1, stdout: "" }),
  processes: async () => [],
  disk: async () => ({ freeBytes: 90, totalBytes: 100 }),
  cpuIdlePercent: async () => 95,
  processStart: async (pid) => (pid === process.pid ? START : null),
};
let guard: WriteGuard = async () => undefined;
const mission = () => path.join(root, ".graph", "mission");
async function run(...args: string[]): Promise<number> {
  const program = new Command().exitOverride();
  registerMissionCommands(program, collectors, guard, {
    sleep: async () => undefined,
  });
  process.exitCode = undefined;
  await program.parseAsync([
    "node",
    "graph-engine",
    "mission",
    ...args,
    "--root",
    root,
  ]);
  return Number(process.exitCode ?? 0);
}

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "mission-wcli-")));
  out = "";
  err = "";
  priorExit = process.exitCode;
  vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    out += String(chunk);
    return true;
  });
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    err += String(chunk);
    return true;
  });
});
afterEach(async () => {
  vi.restoreAllMocks();
  process.exitCode = priorExit;
  if (stdin) Object.defineProperty(process, "stdin", stdin);
  await rm(root, { recursive: true, force: true });
});

describe("mission watch and hook-stop commands", () => {
  it("hook-stop prints nothing in a project without a mission directory", async () => {
    expect(await run("hook-stop")).toBe(0);
    expect(out).toBe("");
  });
  it("hook-stop prints exactly one JSON line and exits 0 when no watcher runs", async () => {
    await mkdir(mission(), { recursive: true });
    expect(await run("hook-stop")).toBe(0);
    expect(out).toBe(`${HOOK_BLOCK}\n`);
  });
  it("watch --once exits 10 with reasons after init and 3 beside a live watcher", async () => {
    expect(await run("init")).toBe(0);
    out = "";
    expect(await run("watch", "--once")).toBe(10);
    expect(out).toContain("board red check: ");
    expect(
      out
        .trimEnd()
        .split("\n")
        .every((l) => /^(board red check|anomaly|unattended|too many)/.test(l)),
    ).toBe(true);
    await writeFile(
      path.join(mission(), "watch.lock"),
      JSON.stringify({
        pid: process.pid,
        startedAt: START,
        root,
        intervalSeconds: 60,
        heartbeatAt: now.toISOString(),
      }),
    );
    out = "";
    expect(await run("watch", "--once")).toBe(3);
    expect(err).toContain(`a watcher is already running (pid ${process.pid})`);
    expect(await run("hook-stop")).toBe(0);
    expect(out).toBe("");
  });
  it("watch refuses an interval below 5 seconds with exit 2", async () => {
    await run("init");
    expect(await run("watch", "--once", "--interval", "4")).toBe(2);
    expect(err).toContain("--interval");
  });
});

describe("mission accept, anomaly and judgement commands", () => {
  beforeEach(async () => {
    await run("init");
    out = "";
  });
  it("accept writes one line, and exits 2 writing nothing on refusal", async () => {
    expect(
      await run("accept", "disk", "--reason", "toy", "--until", "2026-12-05"),
    ).toBe(0);
    const rows = (
      await readFile(path.join(mission(), "accepted.jsonl"), "utf8")
    )
      .trim()
      .split("\n");
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!)).toMatchObject({
      check: "disk",
      reason: "toy",
      until: "2026-12-05",
    });
    for (const args of [
      ["accept", "nope", "--reason", "toy", "--until", "2026-12-05"],
      ["accept", "disk", "--until", "2026-12-05"],
      ["accept", "disk", "--reason", "toy", "--until", "2026-12-01"],
      ["accept", "disk", "--reason", "toy", "--until", "2027-01-30"],
    ])
      expect(await run(...args), args.join(" ")).toBe(2);
    expect(
      (await readFile(path.join(mission(), "accepted.jsonl"), "utf8"))
        .trim()
        .split("\n"),
    ).toHaveLength(1);
  });
  it("anomaly appends with a generated id", async () => {
    expect(
      await run(
        "anomaly",
        "--what",
        "W",
        "--next",
        "N",
        "--class",
        "needs-owner",
      ),
    ).toBe(0);
    expect(out).toBe("recorded a1\n");
    expect(
      await run("anomaly", "--what", "W2", "--next", "N", "--class", "bad"),
    ).toBe(2);
    expect(
      await run(
        "anomaly",
        "--what",
        "W3",
        "--next",
        "N",
        "--class",
        "orchestrator",
      ),
    ).toBe(0);
    expect(out).toContain("recorded a2");
  });
  it("judgement-record reads ANOMALY lines from standard input and reports the rest", async () => {
    Object.defineProperty(process, "stdin", {
      value: Readable.from([
        "ANOMALY: One Next: Two Class: orchestrator\nchatter\n",
      ]),
      configurable: true,
    });
    expect(await run("judgement-record")).toBe(0);
    expect(out).toBe("recorded 1; 1 lines did not parse; 0 repeats skipped\n");
  });
  it("judgement-prompt prints the prompt", async () => {
    expect(await run("judgement-prompt")).toBe(0);
    expect(out).toContain("Class: orchestrator|needs-owner");
  });
});
