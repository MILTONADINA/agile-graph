import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { acceptCheck } from "../src/mission/accept.js";
import { loadBoard } from "../src/mission/board.js";
import { loadConfig } from "../src/mission/config.js";
import {
  HOOK_BLOCK,
  hookStop,
  readHarnessInput,
  stopHookActive,
} from "../src/mission/hook.js";
import {
  addAnomaly,
  recordAnomalies,
  recordRun,
  type JudgementRunner,
} from "../src/mission/judgement.js";
import { JUDGEMENT_PROMPT } from "../src/mission/judgement-prompt.js";
import {
  CHECK_IDS,
  type CheckId,
  type Collectors,
  type MissionBoard,
} from "../src/mission/types.js";
import {
  LOCK_HELD_EXIT,
  WAKE_EXIT,
  runWatch,
  wakeReasons,
  type WatchDeps,
} from "../src/mission/watch.js";

const START = "Thu Dec 3 18:00:00 2026";
const directories: string[] = [];
let clock: number;
let starts: Map<number, string>;
let root: string;
let mission: string;
let out: string[];
let errs: string[];

const collectors = (): Collectors => ({
  now: () => new Date(clock),
  git: async () => ({ code: 0, stdout: "" }),
  gh: async () => {
    throw new Error("Tests must not call gh");
  },
  processes: async () => [],
  disk: async () => ({ freeBytes: 90, totalBytes: 100 }),
  cpuIdlePercent: async () => 95,
  processStart: async (pid) => starts.get(pid) ?? null,
});

/** Settings for the toy project; every check not listed in `red` is accepted. */
async function project(
  red: CheckId[] = [],
  extra: Record<string, unknown> = {},
) {
  await writeFile(
    path.join(root, ".graph", "mission.json"),
    JSON.stringify({
      accepted: CHECK_IDS.filter((id) => !red.includes(id)).map((check) => ({
        check,
        reason: "toy",
        at: "2026-12-03T00:00:00.000Z",
        until: "2026-12-10",
      })),
      ...extra,
    }),
  );
}
const write = (name: string, rows: unknown[]) =>
  writeFile(
    path.join(mission, name),
    rows.map((row) => `${JSON.stringify(row)}\n`).join(""),
  );
const read = async (name: string): Promise<Record<string, unknown>[]> =>
  (await readFile(path.join(mission, name), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((row) => JSON.parse(row) as Record<string, unknown>);
const exists = (name: string) =>
  stat(path.join(mission, name)).then(
    () => true,
    () => false,
  );
const job = (id: string, state: string) => ({
  id,
  label: id,
  engine: "toy",
  provider: "local",
  model: "toy",
  state,
  started: "2026-12-03T10:00:00.000Z",
});

function deps(patch: Partial<WatchDeps> = {}): WatchDeps {
  return {
    collectors: collectors(),
    sleep: async () => undefined,
    runJudgement: async () => {
      throw new Error("no judgement command expected");
    },
    write: (line) => out.push(line),
    error: (line) => errs.push(line),
    signal: new AbortController().signal,
    pid: process.pid,
    ...patch,
  };
}
const once = (patch: Partial<WatchDeps> = {}, interval = 60) =>
  runWatch({ root, intervalSeconds: interval, once: true }, deps(patch));

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "mission-watch-")));
  directories.push(root);
  mission = path.join(root, ".graph", "mission");
  await mkdir(mission, { recursive: true });
  for (const name of [
    "jobs",
    "dispositions",
    "decisions",
    "reviews",
    "lessons",
    "anomalies",
    "answers",
    "check-log",
  ])
    await writeFile(path.join(mission, `${name}.jsonl`), "");
  clock = Date.parse("2026-12-03T12:00:00.000Z");
  starts = new Map([[process.pid, START]]);
  out = [];
  errs = [];
  await project();
});
afterEach(async () => {
  await Promise.all(
    directories.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

describe("wake reasons", () => {
  it("is quiet and exits 0 with --once when nothing is wrong", async () => {
    expect(await once()).toBe(0);
    expect(out).toEqual([]);
    expect(errs).toEqual([]);
  });
  it("wakes on a red check that is not accepted", async () => {
    await project(["review-age"]);
    expect(await once()).toBe(WAKE_EXIT);
    expect(out).toEqual([
      "board red check: review-age no orchestrator review is recorded; limit 2 h",
    ]);
  });
  it("does not wake on a red check that is accepted", async () => {
    // review-age is red in an empty project, and project() accepts it.
    expect(await once()).toBe(0);
    const board = await loadBoard(root, collectors());
    expect(board.checks.find((c) => c.id === "review-age")!.status).toBe(
      "accepted",
    );
  });
  it("wakes on finished jobs past the allowance and not within it", async () => {
    await project(["undispositioned"], { undispositionedAllowance: 1 });
    await write("jobs.jsonl", [job("j1", "done")]);
    expect(await once()).toBe(0);
    expect(out).toEqual([]);
    await write("jobs.jsonl", [job("j1", "done"), job("j2", "failed")]);
    expect(await once()).toBe(WAKE_EXIT);
    expect(out).toEqual([
      "unattended: 2 finished jobs need a disposition: j1, j2",
    ]);
  });
  it("lists at most eight job ids", async () => {
    await project(["undispositioned"]);
    await write(
      "jobs.jsonl",
      Array.from({ length: 10 }, (_, i) => job(`j${i}`, "done")),
    );
    await once();
    expect(out).toEqual([
      "unattended: 10 finished jobs need a disposition: j0, j1, j2, j3, j4, j5, j6, j7",
    ]);
  });
  it("wakes when live jobs pass the cap and not at it", async () => {
    await project([], { maxLiveJobs: 2 });
    await write("jobs.jsonl", [job("a", "running"), job("b", "starting")]);
    expect(await once()).toBe(0);
    await write("jobs.jsonl", [
      job("a", "running"),
      job("b", "starting"),
      job("c", "auditing"),
    ]);
    expect(await once()).toBe(WAKE_EXIT);
    expect(out).toEqual(["too many live jobs: 3 (cap 2)"]);
  });
  it("wakes once per anomaly with no answer, of either class", async () => {
    await project(["unanswered-anomalies"]);
    const at = "2026-12-03T10:00:00.000Z";
    await write("anomalies.jsonl", [
      { id: "a1", class: "orchestrator", what: "x".repeat(200), next: "n", at },
      { id: "a2", class: "needs-owner", what: "Second", next: "n", at },
      { id: "a3", class: "needs-owner", what: "Answered", next: "n", at },
    ]);
    await write("answers.jsonl", [{ anomaly: "a3", note: "done", at }]);
    expect(await once()).toBe(WAKE_EXIT);
    expect(out).toEqual([
      `anomaly a1 [orchestrator]: ${"x".repeat(120)}`,
      "anomaly a2 [needs-owner]: Second",
    ]);
  });
  it("prints every reason, one per line, in order", async () => {
    await project(["review-age", "undispositioned", "unanswered-anomalies"], {
      maxLiveJobs: 0,
    });
    await write("jobs.jsonl", [job("d", "done"), job("r", "running")]);
    await write("anomalies.jsonl", [
      {
        id: "a1",
        class: "orchestrator",
        what: "w",
        next: "n",
        at: "2026-12-03T10:00:00.000Z",
      },
    ]);
    expect(await once()).toBe(WAKE_EXIT);
    expect(out.map((line) => line.split(":")[0])).toEqual([
      "board red check",
      "unattended",
      "too many live jobs",
      "anomaly a1 [orchestrator]",
    ]);
  });
  it("keeps polling while quiet and wakes when the evidence changes", async () => {
    let sleeps = 0;
    const code = await runWatch(
      { root, intervalSeconds: 30, once: false },
      deps({
        sleep: async (ms) => {
          sleeps++;
          expect(ms).toBe(30_000);
          if (sleeps === 2)
            await write("anomalies.jsonl", [
              {
                id: "a1",
                class: "orchestrator",
                what: "late",
                next: "n",
                at: "2026-12-03T10:00:00.000Z",
              },
            ]);
          clock += 30_000;
        },
      }),
    );
    // Anomalies are accepted by project(), so only the anomaly line wakes.
    expect(code).toBe(WAKE_EXIT);
    expect(sleeps).toBe(2);
    expect(out).toEqual(["anomaly a1 [orchestrator]: late"]);
  });
});

describe("wake reasons from a board", () => {
  const board = (patch: Partial<MissionBoard>): MissionBoard =>
    ({
      checks: [],
      sources: [],
      next: [],
      anomalies: [],
      headline: { liveJobs: 0 },
      ...patch,
    }) as unknown as MissionBoard;
  const config = async () => loadConfig(root);
  const check = (id: string, status: string, detail = "d") => ({
    id,
    status,
    detail,
  });
  it("never wakes for the watchdog check, even when it is red", async () => {
    const reasons = wakeReasons(
      board({ checks: [check("watchdog", "red")] as never }),
      await config(),
    );
    expect(reasons).toEqual([]);
  });
  it("wakes for any other red check and cuts the detail to 160 characters", async () => {
    const reasons = wakeReasons(
      board({
        checks: [check("disk", "red", `a\n${"b".repeat(300)}`)] as never,
      }),
      await config(),
    );
    expect(reasons).toEqual([`board red check: disk a ${"b".repeat(158)}`]);
  });
  it("leaves a red undispositioned check to the unattended reason, unless its evidence is unreadable", async () => {
    const red = board({ checks: [check("undispositioned", "red")] as never });
    expect(wakeReasons(red, await config())).toEqual([]);
    const unreadable = board({
      checks: [check("undispositioned", "red", "could not read jobs")] as never,
      sources: [{ id: "jobs", ok: false }] as never,
    });
    expect(wakeReasons(unreadable, await config())).toEqual([
      "board red check: undispositioned could not read jobs",
    ]);
  });
  it("does not report finished jobs once the check is accepted", async () => {
    const accepted = board({
      checks: [check("undispositioned", "accepted")] as never,
      next: [{ kind: "undispositioned", evidence: "j1" }] as never,
    });
    expect(wakeReasons(accepted, await config())).toEqual([]);
  });
});

describe("the check log", () => {
  it("records every check on first sight, then only transitions, once", async () => {
    expect(await once()).toBe(0);
    const first = await read("check-log.jsonl");
    expect(first.map((row) => row.check)).toEqual([...CHECK_IDS]);
    for (const row of first)
      expect(Object.keys(row).sort()).toEqual(["at", "check", "status"]);
    // The same evidence again, from a new watcher: nothing new is logged.
    expect(await once()).toBe(0);
    expect(await read("check-log.jsonl")).toHaveLength(first.length);
    await project(["review-age"]);
    await once();
    const after = await read("check-log.jsonl");
    expect(after).toHaveLength(first.length + 1);
    expect(after.at(-1)).toMatchObject({ check: "review-age", status: "red" });
  });
  it("does not report the same transition again or wake on its own writes", async () => {
    let polls = 0;
    const code = await runWatch(
      { root, intervalSeconds: 5, once: false },
      deps({
        sleep: async () => {
          if (++polls === 3) stop.abort();
        },
        signal: (stop = new AbortController()).signal,
      }),
    );
    expect(code).toBe(0);
    expect(polls).toBe(3);
    expect(out).toEqual([]);
    expect(await read("check-log.jsonl")).toHaveLength(CHECK_IDS.length);
    const board = await loadBoard(root, collectors());
    expect(board.checks.find((c) => c.id === "malformed-log")!.status).not.toBe(
      "red",
    );
  });
  let stop: AbortController;
  it("adds failingSince once a red check is logged", async () => {
    await project(["review-age"]);
    await once();
    const board = await loadBoard(root, collectors());
    expect(board.checks.find((c) => c.id === "review-age")!.failingSince).toBe(
      (await read("check-log.jsonl")).find((r) => r.check === "review-age")!.at,
    );
  });
});

describe("the lock", () => {
  const lockPath = () => path.join(mission, "watch.lock");
  it("is created exclusively with the process details and a heartbeat after each poll", async () => {
    const seen: Record<string, unknown>[] = [];
    let polls = 0;
    const stop = new AbortController();
    await runWatch(
      { root, intervalSeconds: 30, once: false },
      deps({
        signal: stop.signal,
        sleep: async () => {
          seen.push(JSON.parse(await readFile(lockPath(), "utf8")));
          expect((await stat(lockPath())).mode & 0o777).toBe(0o600);
          clock += 30_000;
          if (++polls === 2) stop.abort();
        },
      }),
    );
    expect(seen[0]).toMatchObject({
      pid: process.pid,
      startedAt: START,
      root,
      intervalSeconds: 30,
    });
    expect(new Date(seen[0]!.heartbeatAt as string).getTime()).toBe(
      clock - 60_000,
    );
    expect(new Date(seen[1]!.heartbeatAt as string).getTime()).toBe(
      clock - 30_000,
    );
    expect(await exists("watch.lock")).toBe(false);
  });
  it("writes the heartbeat by rename and leaves no temporary file", async () => {
    await once();
    expect(await exists(`watch.lock.${process.pid}.tmp`)).toBe(false);
  });
  it("refuses to start beside a live watcher, exits 3 and keeps the other lock", async () => {
    starts.set(4242, "Thu Dec 3 17:00:00 2026");
    const held = {
      pid: 4242,
      startedAt: "Thu Dec 3 17:00:00 2026",
      root,
      intervalSeconds: 60,
      heartbeatAt: new Date(clock - 10_000).toISOString(),
    };
    await writeFile(lockPath(), JSON.stringify(held));
    expect(await once()).toBe(LOCK_HELD_EXIT);
    expect(errs).toEqual(["a watcher is already running (pid 4242)"]);
    expect(out).toEqual([]);
    expect(JSON.parse(await readFile(lockPath(), "utf8"))).toEqual(held);
    expect(await exists("check-log.jsonl")).toBe(true);
    expect(await read("check-log.jsonl")).toEqual([]);
  });
  it("replaces a stale lock: dead process, reused pid, old heartbeat, other root, junk", async () => {
    const base = {
      pid: 4242,
      startedAt: "Thu Dec 3 17:00:00 2026",
      root,
      intervalSeconds: 60,
      heartbeatAt: new Date(clock - 10_000).toISOString(),
    };
    starts.set(4242, "Thu Dec 3 17:00:00 2026");
    const stale: string[] = [
      JSON.stringify({
        ...base,
        heartbeatAt: new Date(clock - 180_000).toISOString(),
      }),
      JSON.stringify({ ...base, startedAt: "Thu Dec 3 09:00:00 2026" }),
      JSON.stringify({ ...base, root: "/elsewhere" }),
      JSON.stringify({ ...base, pid: 4243 }),
      "not json",
    ];
    for (const content of stale) {
      await writeFile(lockPath(), content);
      expect(await once(), content).toBe(0);
      expect(errs).toEqual([]);
      expect(await exists("watch.lock")).toBe(false);
    }
  });
  it("is removed after a wake and when a signal stops the loop", async () => {
    await project(["review-age"]);
    expect(await once()).toBe(WAKE_EXIT);
    expect(await exists("watch.lock")).toBe(false);
    await project();
    const stop = new AbortController();
    const code = await runWatch(
      { root, intervalSeconds: 5, once: false },
      deps({
        signal: stop.signal,
        sleep: async () => {
          expect(await exists("watch.lock")).toBe(true);
          stop.abort();
        },
      }),
    );
    expect(code).toBe(0);
    expect(await exists("watch.lock")).toBe(false);
  });
  it("does not remove a lock that another watcher took over", async () => {
    const other = {
      pid: 4242,
      startedAt: "Thu Dec 3 17:00:00 2026",
      root,
      intervalSeconds: 60,
      heartbeatAt: new Date(clock).toISOString(),
    };
    starts.set(4242, other.startedAt);
    const code = await runWatch(
      { root, intervalSeconds: 60, once: false },
      deps({
        sleep: async () => {
          await writeFile(lockPath(), JSON.stringify(other));
        },
      }),
    );
    expect(code).toBe(LOCK_HELD_EXIT);
    expect(JSON.parse(await readFile(lockPath(), "utf8"))).toEqual(other);
  });
  it("refuses a symlink in place of the lock", async () => {
    await writeFile(path.join(root, "target"), "x");
    await symlink(path.join(root, "target"), lockPath());
    await expect(once()).rejects.toThrow();
    expect(await readFile(path.join(root, "target"), "utf8")).toBe("x");
  });
  it("needs a mission directory, a start time and an interval of 5 seconds", async () => {
    await expect(once({}, 4.9)).rejects.toThrow(/at least 5 seconds/);
    starts.clear();
    await expect(once()).rejects.toThrow(/start time/);
    await rm(mission, { recursive: true });
    await expect(once()).rejects.toThrow(/mission init/);
  });
});

describe("the stop hook", () => {
  const lock = (patch = {}) => ({
    pid: process.pid,
    startedAt: START,
    root,
    intervalSeconds: 60,
    heartbeatAt: new Date(clock - 30_000).toISOString(),
    ...patch,
  });
  it("blocks with exactly one JSON line when no watcher is running", async () => {
    const line = await hookStop(root, collectors());
    expect(line).toBe(HOOK_BLOCK);
    expect(JSON.parse(line!)).toEqual({
      decision: "block",
      reason:
        "The mission watchdog is not running. Start it as a background task: graph-engine mission watch",
    });
    expect(line).not.toContain("\n");
  });
  it("prints nothing for a live watcher", async () => {
    await writeFile(path.join(mission, "watch.lock"), JSON.stringify(lock()));
    expect(await hookStop(root, collectors())).toBeNull();
  });
  it("blocks for a stale lock, a dead process or a reused pid", async () => {
    for (const patch of [
      { heartbeatAt: new Date(clock - 181_000).toISOString() },
      { pid: 999_999 },
      { startedAt: "Thu Dec 3 01:00:00 2026" },
      { root: "/elsewhere" },
    ]) {
      await writeFile(
        path.join(mission, "watch.lock"),
        JSON.stringify(lock(patch)),
      );
      expect(await hookStop(root, collectors()), JSON.stringify(patch)).toBe(
        HOOK_BLOCK,
      );
    }
  });
  it("never throws and prints nothing without a mission directory or with a bad config", async () => {
    const bare = await mkdtemp(path.join(tmpdir(), "mission-bare-"));
    directories.push(bare);
    expect(await hookStop(bare, collectors())).toBeNull();
    expect(await hookStop(path.join(bare, "missing"), collectors())).toBeNull();
    await mkdir(path.join(bare, ".graph"));
    await writeFile(path.join(bare, ".graph", "mission.json"), "{broken");
    expect(await hookStop(bare, collectors())).toBeNull();
  });
});

describe("reading the harness input", () => {
  it("returns what arrived, bounded, and releases a stream that never ends", async () => {
    let destroyed = false;
    const stream = {
      async *[Symbol.asyncIterator]() {
        yield Buffer.from('{"stop_hook_active": true}');
        await new Promise(() => undefined);
      },
      destroy() {
        destroyed = true;
      },
    };
    const input = await readHarnessInput(stream, 30);
    expect(destroyed).toBe(true);
    expect(stopHookActive(input)).toBe(true);
    const big = await readHarnessInput(
      (async function* () {
        yield Buffer.alloc(100_000, "a");
      })(),
      30,
    );
    expect(big.length).toBe(64 * 1024);
  });
  it("treats only a literal true as active", () => {
    for (const input of [
      undefined,
      "",
      "x",
      "[]",
      "null",
      '{"stop_hook_active":"true"}',
      '{"stop_hook_active":false}',
    ])
      expect(stopHookActive(input), String(input)).toBe(false);
    expect(stopHookActive('{"stop_hook_active":true}')).toBe(true);
  });
});

describe("accepting a red check", () => {
  const accept = async (input: Record<string, unknown>) =>
    acceptCheck(root, await loadConfig(root), new Date(clock), {
      check: "review-age",
      reason: "toy reason",
      until: "2026-12-10",
      ...input,
    });
  it("appends the acceptance and the evaluator honours it", async () => {
    await project(["review-age"]);
    await accept({});
    const rows = await read("accepted.jsonl");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      check: "review-age",
      reason: "toy reason",
      until: "2026-12-10",
    });
    expect(typeof rows[0]!.at).toBe("string");
    expect(await once()).toBe(0);
    const board = await loadBoard(root, collectors());
    const found = board.checks.find((c) => c.id === "review-age")!;
    expect(found.status).toBe("accepted");
    expect(found.detail).toContain("no orchestrator review is recorded");
    expect(found.detail).toContain("accepted: toy reason until 2026-12-10");
  });
  it("is red again once the date has passed", async () => {
    await project(["review-age"]);
    await accept({});
    clock = Date.parse("2026-12-11T12:00:00.000Z");
    expect(await once()).toBe(WAKE_EXIT);
    expect(out[0]).toContain("acceptance expired");
  });
  it("refuses bad input and writes nothing", async () => {
    const refused: [Record<string, unknown>, RegExp][] = [
      [{ check: "no-such-check" }, /Unknown check id/],
      [{ check: "watchdog" }, /cannot be accepted/],
      [{ check: "judgement" }, /cannot be accepted/],
      [{ reason: "" }, /Reason/],
      [{ reason: "   " }, /Reason/],
      [
        { reason: "key sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" },
        /secret/,
      ],
      [{ until: "2026-12-02" }, /past/],
      [{ until: "2026-12-18" }, /14 days/],
      [{ until: "2026-02-30" }, /YYYY-MM-DD/],
      [{ until: "tomorrow" }, /YYYY-MM-DD/],
      [{ until: undefined }, /YYYY-MM-DD/],
    ];
    for (const [input, message] of refused) {
      await expect(accept(input), JSON.stringify(input)).rejects.toThrow(
        message,
      );
    }
    expect(await exists("accepted.jsonl")).toBe(false);
  });
  it("allows today and exactly 14 days ahead", async () => {
    await accept({ until: "2026-12-03" });
    await accept({ until: "2026-12-17" });
    expect(await read("accepted.jsonl")).toHaveLength(2);
  });
});

describe("anomalies", () => {
  const config = () => loadConfig(root);
  const add = async (what: string, kind = "orchestrator") =>
    addAnomaly(root, await config(), new Date(clock), {
      what,
      next: "do it",
      class: kind,
    });
  const ID = /^a-[0-9a-z]+-[0-9a-f]{8}$/;
  it("generates collision-resistant ids and keeps reading old a<number> ids", async () => {
    const one = await add("one");
    expect(one.id).toMatch(ID);
    const id = (await read("anomalies.jsonl"))[0]!.id;
    expect(id).toBe(one.id);
    await writeFile(
      path.join(mission, "anomalies.jsonl"),
      `${JSON.stringify({ id: "a9", class: "orchestrator", what: "w", next: "n", at: "2026-12-03T10:00:00.000Z" })}\n`,
    );
    const next = await add("three");
    expect(next.id).toMatch(ID);
    expect((await read("anomalies.jsonl")).map((row) => row.id)).toEqual([
      "a9",
      next.id,
    ]);
    const board = await loadBoard(root, collectors());
    expect(board.anomalies.map((entry) => entry.id)).toEqual(["a9", next.id]);
  });
  it("gives concurrent appends different ids, so answering one leaves the other open", async () => {
    const stored = await Promise.all(
      Array.from({ length: 12 }, (_, index) => add(`concurrent ${index}`)),
    );
    expect(new Set(stored.map((entry) => entry.id)).size).toBe(12);
    await write("answers.jsonl", [
      { anomaly: stored[0]!.id, note: "done", at: "2026-12-03T10:00:00.000Z" },
    ]);
    const board = await loadBoard(root, collectors());
    expect(board.anomalies.filter((entry) => !entry.answered)).toHaveLength(11);
  });
  it("refuses an empty text, a secret and an unknown class", async () => {
    await expect(add("")).rejects.toThrow();
    await expect(
      add("sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"),
    ).rejects.toThrow();
    await expect(add("fine", "owner")).rejects.toThrow(/Class/);
    expect(await read("anomalies.jsonl")).toEqual([]);
  });
  it("records only ANOMALY lines, counts the rest and skips repeats", async () => {
    const result = await recordAnomalies(
      root,
      await config(),
      new Date(clock),
      [
        "ANOMALY: A pass is cited for commit abc but the log says def Next: Re-run the check on def Class: orchestrator",
        "Here is my analysis:",
        "ANOMALY: Deleting the old runs would free space Next: Ask the owner Class: needs-owner",
        "ANOMALY: missing the class Next: nothing",
        "ANOMALY: Class first Class: orchestrator Next: x",
        "",
        "ANOMALY: a pass is cited for commit abc but the log says def Next: again Class: orchestrator",
        "anomaly: lower case prefix is fine Next: act Class: Orchestrator",
        "ANOMALY: leak sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 Next: x Class: orchestrator",
      ].join("\n"),
    );
    expect(result.stored.map((a) => a.class)).toEqual([
      "orchestrator",
      "needs-owner",
      "orchestrator",
    ]);
    expect(result.duplicates).toBe(1);
    expect(result.unparsed).toBe(4);
    const rows = await read("anomalies.jsonl");
    expect(rows).toHaveLength(3);
    expect(JSON.stringify(rows)).not.toContain("sk-ant");
    expect(rows[0]).toMatchObject({
      what: "A pass is cited for commit abc but the log says def",
      next: "Re-run the check on def",
    });
  });
});

describe("the judgement agent", () => {
  const setting = { command: ["judge", "--fast"], intervalMinutes: 10 };
  const runner =
    (
      result: { ok: boolean; stdout: string; error?: string },
      calls: { command: string[]; input: string; options: unknown }[],
    ): JudgementRunner =>
    async (command, input, options) => {
      calls.push({ command, input, options });
      return result;
    };
  it("prints a prompt that fixes the answer format and the owner-only classes", () => {
    for (const phrase of [
      "ANOMALY: <",
      "Next: <",
      "Class: orchestrator|needs-owner",
      "answered",
      "change a system setting, delete data, or act outside this machine",
      "a pass or receipt cited for the wrong commit",
      "a process that belongs to no job",
      "progress that has no evidence",
    ])
      expect(JUDGEMENT_PROMPT.toLowerCase()).toContain(phrase.toLowerCase());
  });
  it("runs the command with the board on stdin, records anomalies and the run", async () => {
    await project([], { judgement: setting });
    const calls: { command: string[]; input: string; options: unknown }[] = [];
    const code = await once({
      runJudgement: runner(
        {
          ok: true,
          stdout: "ANOMALY: Count is off Next: Recount Class: orchestrator\n",
        },
        calls,
      ),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.command).toEqual(["judge", "--fast"]);
    expect(calls[0]!.options).toEqual({ cwd: root, timeoutMs: 120_000 });
    const sent = JSON.parse(calls[0]!.input) as MissionBoard;
    expect(sent.checks.map((c) => c.id)).toEqual([...CHECK_IDS]);
    expect(sent.anomalies).toEqual([]);
    expect(await read("judgement-log.jsonl")).toEqual([
      {
        at: expect.any(String) as string,
        ok: true,
        anomalies: 1,
      },
    ]);
    const stored = (await read("anomalies.jsonl"))[0]!;
    expect(stored).toMatchObject({ what: "Count is off" });
    // The new anomaly wakes in the same poll, and the judgement check is green.
    expect(code).toBe(WAKE_EXIT);
    expect(out).toEqual([
      `anomaly ${String(stored.id)} [orchestrator]: Count is off`,
    ]);
  });
  it("runs only when due, counted from the last logged run", async () => {
    await project([], { judgement: setting });
    const calls: { command: string[]; input: string; options: unknown }[] = [];
    const quiet = runner({ ok: true, stdout: "NO-ANOMALIES\n" }, calls);
    await once({ runJudgement: quiet });
    clock += 9 * 60_000 + 59_000;
    await once({ runJudgement: quiet });
    expect(calls).toHaveLength(1);
    clock += 1_000;
    await once({ runJudgement: quiet });
    expect(calls).toHaveLength(2);
    expect(await read("judgement-log.jsonl")).toHaveLength(2);
  });
  it("keeps the heartbeat fresh on a timer during a judgement run and stops the timer after", async () => {
    await project([], { judgement: setting });
    const beats: string[] = [];
    let tick: (() => void) | undefined;
    let every = 0;
    let cleared = false;
    await once(
      {
        every: (ms, fn) => {
          every = ms;
          tick = fn;
          return () => {
            cleared = true;
          };
        },
        runJudgement: async () => {
          const heartbeat = async () =>
            (
              JSON.parse(
                await readFile(path.join(mission, "watch.lock"), "utf8"),
              ) as { heartbeatAt: string }
            ).heartbeatAt;
          for (let i = 1; i <= 2; i++) {
            const before = await heartbeat();
            clock += 40_000;
            tick!();
            // The write is asynchronous: wait for the lock to change.
            for (let n = 0; n < 200 && (await heartbeat()) === before; n++)
              await new Promise((resolve) => setTimeout(resolve, 10));
            beats.push(await heartbeat());
          }
          expect(cleared).toBe(false);
          return { ok: true, stdout: "" };
        },
      },
      60,
    );
    expect(every).toBe(30_000);
    expect(cleared).toBe(true);
    expect(beats).toHaveLength(2);
    expect(new Date(beats[1]!).getTime() - new Date(beats[0]!).getTime()).toBe(
      40_000,
    );
  });
  it("beats every interval when it is shorter than 30 seconds", async () => {
    await project([], { judgement: setting });
    let every = 0;
    await once(
      {
        every: (ms) => {
          every = ms;
          return () => undefined;
        },
        runJudgement: async () => ({ ok: true, stdout: "" }),
      },
      10,
    );
    expect(every).toBe(10_000);
  });
  it("never runs, and writes no judgement log, when no command is configured", async () => {
    await once();
    expect(await exists("judgement-log.jsonl")).toBe(false);
  });
  it("logs a failed run and turns the judgement check red", async () => {
    await project(["judgement"], { judgement: setting });
    const calls: { command: string[]; input: string; options: unknown }[] = [];
    const code = await once({
      runJudgement: runner({ ok: false, stdout: "", error: "ENOENT" }, calls),
    });
    expect(await read("judgement-log.jsonl")).toEqual([
      {
        at: expect.any(String) as string,
        ok: false,
        anomalies: 0,
        error: "ENOENT",
      },
    ]);
    expect(code).toBe(WAKE_EXIT);
    expect(out).toEqual([
      "board red check: judgement the last judgement run failed: ENOENT",
    ]);
  });
  it("is ok only for ANOMALY lines or the single line NO-ANOMALIES; anything else fails the run", async () => {
    const cases: [string, boolean, RegExp?][] = [
      ["NO-ANOMALIES\n", true],
      ["\n  NO-ANOMALIES  \n\n", true],
      ["ANOMALY: One Next: Two Class: orchestrator", true],
      ["", false, /empty/],
      ["Nothing looks wrong to me.", false, /line 1 is not an ANOMALY/],
      [
        "ANOMALY: One Next: Two Class: orchestrator\nsome noise",
        false,
        /line 2 is not an ANOMALY/,
      ],
      [
        "NO-ANOMALIES\nANOMALY: One Next: Two Class: orchestrator",
        false,
        /mixed/,
      ],
      [
        "ANOMALY: leak sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 Next: x Class: orchestrator",
        false,
        /not an ANOMALY/,
      ],
      [
        Array.from(
          { length: 21 },
          (_, index) => `ANOMALY: w${index} Next: n Class: orchestrator`,
        ).join("\n"),
        false,
        /more than 20/,
      ],
    ];
    for (const [stdout, ok, error] of cases) {
      await rm(path.join(mission, "anomalies.jsonl"), { force: true });
      await writeFile(path.join(mission, "anomalies.jsonl"), "");
      const run = await recordRun(
        root,
        await loadConfig(root),
        new Date(clock),
        stdout,
      );
      expect(run.ok, stdout).toBe(ok);
      if (error) expect(run.error).toMatch(error);
      // Output that breaks the protocol stores nothing.
      if (!ok) expect(await read("anomalies.jsonl")).toEqual([]);
    }
  });
  it("records a failed run and a red judgement check for prose output", async () => {
    await project([], { judgement: setting });
    const code = await once({
      runJudgement: runner({ ok: true, stdout: "All good here." }, []),
    });
    expect(await read("judgement-log.jsonl")).toEqual([
      {
        at: expect.any(String) as string,
        ok: false,
        anomalies: 0,
        error: "output line 1 is not an ANOMALY line",
      },
    ]);
    expect(code).toBe(WAKE_EXIT);
    expect(out[0]).toContain("board red check: judgement");
  });
  it("fails the run, with the reason, when an anomaly cannot be saved", async () => {
    await project([], { judgement: setting });
    // A log that does not end in a newline refuses every append.
    await writeFile(path.join(mission, "anomalies.jsonl"), "{}");
    const code = await once({
      runJudgement: runner(
        {
          ok: true,
          stdout: "ANOMALY: One Next: Two Class: orchestrator",
        },
        [],
      ),
    });
    const [entry] = await read("judgement-log.jsonl");
    expect(entry).toMatchObject({ ok: false, anomalies: 0 });
    expect(String(entry!.error)).toContain("could not save an anomaly");
    expect(code).toBe(WAKE_EXIT);
    expect(out.join("\n")).toContain("judgement");
  });
  it("lists an old unanswered anomaly beyond 250 answered ones and wakes for it", async () => {
    const at = "2026-12-03T10:00:00.000Z";
    const rows = [
      { id: "old", class: "orchestrator", what: "still open", next: "n", at },
      ...Array.from({ length: 250 }, (_, index) => ({
        id: `x${index}`,
        class: "orchestrator",
        what: `w${index}`,
        next: "n",
        at,
      })),
    ];
    await write("anomalies.jsonl", rows);
    await write(
      "answers.jsonl",
      rows.slice(1).map((row) => ({ anomaly: row.id, note: "ok", at })),
    );
    await project();
    const board = await loadBoard(root, collectors());
    expect(board.anomalies.find((entry) => entry.id === "old")).toMatchObject({
      answered: false,
    });
    expect(board.anomalies.filter((entry) => entry.answered)).toHaveLength(200);
    expect(await once()).toBe(WAKE_EXIT);
    expect(out).toEqual(["anomaly old [orchestrator]: still open"]);
  });
  it("still wakes for a failed judgement run when the check is accepted in the config", async () => {
    // project() lists every check as accepted, judgement included.
    await project([], { judgement: setting });
    const calls: { command: string[]; input: string; options: unknown }[] = [];
    const code = await once({
      runJudgement: runner({ ok: false, stdout: "", error: "ENOENT" }, calls),
    });
    expect(code).toBe(WAKE_EXIT);
    expect(out).toEqual([
      "board red check: judgement the last judgement run failed: ENOENT",
    ]);
  });
  it("the board shows every anomaly with whether it was answered", async () => {
    const at = "2026-12-03T10:00:00.000Z";
    await write("anomalies.jsonl", [
      { id: "a1", class: "orchestrator", what: "w", next: "n", at },
      { id: "a2", class: "needs-owner", what: "w2", next: "n", at },
    ]);
    await write("answers.jsonl", [{ anomaly: "a1", note: "fixed", at }]);
    const board = await loadBoard(root, collectors());
    expect(board.anomalies).toMatchObject([
      { id: "a1", answered: true, answer: "fixed" },
      { id: "a2", answered: false },
    ]);
  });
});
