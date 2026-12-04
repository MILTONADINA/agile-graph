import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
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
import { createEndpoint } from "../src/mission/endpoint.js";
import { HOOK_BLOCK } from "../src/mission/hook.js";
import type { Collectors } from "../src/mission/types.js";

let root: string;
let out: string;
let err: string;
let priorExit: typeof process.exitCode;
const stdin = Object.getOwnPropertyDescriptor(process, "stdin");
const now = new Date("2026-12-03T12:00:00.000Z");
// A short directory: a Unix socket path is limited to about 100 characters.
let socketDir: string;
let endpoint = createEndpoint();
const collectors: Collectors = {
  now: () => now,
  git: async () => ({ code: 0, stdout: "" }),
  gh: async () => ({ code: 1, stdout: "" }),
  processes: async () => [],
  disk: async () => ({ freeBytes: 90, totalBytes: 100 }),
  cpuIdlePercent: async () => 95,
  probeWatcher: (watched) => endpoint.probe(watched),
};
let stdinSet = false;
let guard: WriteGuard = async () => undefined;
const mission = () => path.join(root, ".graph", "mission");
async function run(...args: string[]): Promise<number> {
  const program = new Command().exitOverride();
  registerMissionCommands(program, collectors, guard, {
    sleep: async () => undefined,
    endpoint,
  });
  process.exitCode = undefined;
  if (!stdinSet)
    Object.defineProperty(process, "stdin", {
      value: Readable.from([]),
      configurable: true,
    });
  stdinSet = false;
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
  socketDir = await mkdtemp("/tmp/agw-");
  endpoint = createEndpoint({ dir: socketDir });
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
  await rm(socketDir, { recursive: true, force: true });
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
  it("hook-stop prints nothing when the harness says a stop hook is already active", async () => {
    await mkdir(mission(), { recursive: true });
    stdinSet = true;
    Object.defineProperty(process, "stdin", {
      value: Readable.from(['{"session_id":"s","stop_hook_active": true}']),
      configurable: true,
    });
    expect(await run("hook-stop")).toBe(0);
    expect(out).toBe("");
  });
  it("hook-stop blocks as usual for stop_hook_active false, junk or empty input", async () => {
    await mkdir(mission(), { recursive: true });
    for (const input of ['{"stop_hook_active": false}', "not json", ""]) {
      out = "";
      stdinSet = true;
      Object.defineProperty(process, "stdin", {
        value: Readable.from([input]),
        configurable: true,
      });
      expect(await run("hook-stop"), input).toBe(0);
      expect(out, input).toBe(`${HOOK_BLOCK}\n`);
    }
  });
  it("refuses watch, accept, anomaly and judgement-record from a linked worktree, with exit 2 and nothing written", async () => {
    await run("init");
    guard = async () => {
      throw new Error(
        "Refused: the working directory is a linked git worktree",
      );
    };
    for (const args of [
      ["watch", "--once"],
      ["accept", "disk", "--reason", "toy", "--until", "2026-12-05"],
      ["anomaly", "--what", "W", "--next", "N", "--class", "orchestrator"],
      ["judgement-record"],
    ])
      expect(await run(...args), args[0]).toBe(2);
    expect(err).toContain("linked git worktree");
    const files = await readdir(mission());
    expect(files).not.toContain("watch.lock");
    expect(files).not.toContain("accepted.jsonl");
    expect(
      await readFile(path.join(mission(), "anomalies.jsonl"), "utf8"),
    ).toBe("");
    expect(
      await readFile(path.join(mission(), "check-log.jsonl"), "utf8"),
    ).toBe("");
    guard = async () => undefined;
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
    const listening = await endpoint.listen(root, () => ({
      pid: process.pid,
      startedAt: now.toISOString(),
      root,
      intervalSeconds: 60,
      lastPollAt: now.toISOString(),
    }));
    expect(listening.held).toBe(true);
    try {
      out = "";
      expect(await run("watch", "--once")).toBe(3);
      expect(err).toContain(
        `a watcher is already running (pid ${process.pid})`,
      );
      expect(await run("hook-stop")).toBe(0);
      expect(out).toBe("");
    } finally {
      if (listening.held) await listening.handle.release();
    }
  });
  it("a hand-written watch.lock with a live pid does not make hook-stop silent or stop a watcher", async () => {
    expect(await run("init")).toBe(0);
    await writeFile(
      path.join(mission(), "watch.lock"),
      JSON.stringify({
        pid: process.pid,
        startedAt: now.toISOString(),
        root,
        intervalSeconds: 60,
        heartbeatAt: now.toISOString(),
        lastPollAt: now.toISOString(),
      }),
    );
    out = "";
    expect(await run("hook-stop")).toBe(0);
    expect(out).toBe(`${HOOK_BLOCK}\n`);
    out = "";
    expect(await run("watch", "--once")).toBe(10);
    expect(err).not.toContain("already running");
  });
  it("hook-stop blocks with the reason when the board is set up but its configuration is bad", async () => {
    await run("init");
    await writeFile(path.join(root, ".graph", "mission.json"), "{ nope");
    out = "";
    expect(await run("hook-stop")).toBe(0);
    const decision = JSON.parse(out) as { decision: string; reason: string };
    expect(decision.decision).toBe("block");
    expect(decision.reason).toMatch(
      /^The mission board configuration could not be read: .+/,
    );
  });
  it("watch refuses an interval below 5 or above 3600 seconds, or not whole, with exit 2", async () => {
    await run("init");
    for (const interval of ["4", "3601", "5.5", "abc"]) {
      err = "";
      expect(
        await run("watch", "--once", "--interval", interval),
        interval,
      ).toBe(2);
      expect(err).toContain("--interval");
    }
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
    expect(out).toMatch(/^recorded a-[0-9a-z]+-[0-9a-f]{8}\n$/);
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
    expect(out.match(/recorded a-/g)).toHaveLength(2);
  });
  it("judgement-record reads ANOMALY lines from standard input and reports the rest", async () => {
    stdinSet = true;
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
