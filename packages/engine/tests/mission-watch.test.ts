import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  truncate,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { acceptCheck } from "../src/mission/accept.js";
import { loadBoard } from "../src/mission/board.js";
import { loadConfig } from "../src/mission/config.js";
import net from "node:net";
import { createEndpoint, watcherPort } from "../src/mission/endpoint.js";
import {
  HOOK_BLOCK,
  hookStop,
  readHarnessInput,
  stopHookActive,
} from "../src/mission/hook.js";
import {
  addAnomaly,
  defaultJudgementRunner,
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
  FENCE_EXIT,
  LOCK_HELD_EXIT,
  NO_PORT_EXIT,
  WAKE_EXIT,
  runWatch,
  wakeReasons,
  type WatchDeps,
} from "../src/mission/watch.js";
import { bindableDirectory, removeTree } from "./mission-ports.js";
import { hasPosixPermissions, isWindows } from "../src/mission/platform.js";

const directories: string[] = [];
// The judgement command is refused on Windows by design (see mission-judgement-runner
// and mission-platform tests for the refusal), so tests that configure one run
// elsewhere. Symlinks need a privilege on Windows and modes do not exist there.
const noJudgement = isWindows();
const posix = hasPosixPermissions();
let clock: number;
let keyDir: string;
let endpoint: ReturnType<typeof createEndpoint>;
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
  probeWatcher: (watched) => endpoint.probe(watched),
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
    endpoint,
    ...patch,
  };
}
const once = (patch: Partial<WatchDeps> = {}, interval = 60) =>
  runWatch({ root, intervalSeconds: interval, once: true }, deps(patch));

beforeEach(async () => {
  root = await bindableDirectory("mission-watch-");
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
  keyDir = await mkdtemp(path.join(tmpdir(), "mission-key-"));
  directories.push(keyDir);
  endpoint = createEndpoint({
    keyPath: path.join(keyDir, "mission-watch.key"),
  });
  out = [];
  errs = [];
  await project();
});
afterEach(async () => {
  await Promise.all(directories.splice(0).map((d) => removeTree(d)));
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
  it("wakes once per unanswered orchestrator anomaly; needs-owner items never wake", async () => {
    await project(["unanswered-anomalies"]);
    const at = "2026-12-03T10:00:00.000Z";
    await write("anomalies.jsonl", [
      { id: "a1", class: "orchestrator", what: "x".repeat(200), next: "n", at },
      { id: "a2", class: "needs-owner", what: "Second", next: "n", at },
      { id: "a3", class: "needs-owner", what: "Answered", next: "n", at },
    ]);
    await write("answers.jsonl", [{ anomaly: "a3", note: "done", at }]);
    expect(await once()).toBe(WAKE_EXIT);
    expect(out).toEqual([`anomaly a1 [orchestrator]: ${"x".repeat(120)}`]);
  });
  it("a needs-owner anomaly alone leaves watch --once at exit 0 with no output, and an orchestrator one wakes", async () => {
    await project();
    const at = "2026-12-03T10:00:00.000Z";
    await write("anomalies.jsonl", [
      { id: "a2", class: "needs-owner", what: "Owner call", next: "n", at },
    ]);
    expect(await once()).toBe(0);
    expect(out).toEqual([]);
    await write("anomalies.jsonl", [
      { id: "a2", class: "needs-owner", what: "Owner call", next: "n", at },
      { id: "a3", class: "orchestrator", what: "Agent call", next: "n", at },
    ]);
    expect(await once()).toBe(WAKE_EXIT);
    expect(out).toEqual(["anomaly a3 [orchestrator]: Agent call"]);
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

/** A watcher as another process would present itself. */
const status = (patch: Record<string, unknown> = {}) => ({
  pid: 4242,
  root,
  intervalSeconds: 60,
  lastPollAt: new Date(clock - 10_000).toISOString(),
  judgement: false,
  ...patch,
});
const listenAs = async (
  patch: Record<string, unknown> = {},
  using = endpoint,
) => {
  const result = await using.listen(root, () => status(patch) as never);
  if (!result.held) throw new Error("expected to hold the endpoint");
  return result.handle;
};

describe("the endpoint and the status file", () => {
  const statusPath = () => path.join(mission, "watch.lock");
  it("listens for the whole run and rewrites the status file after each poll", async () => {
    const seen: Record<string, unknown>[] = [];
    const probed: (string | undefined)[] = [];
    let polls = 0;
    const stop = new AbortController();
    await runWatch(
      { root, intervalSeconds: 30, once: false },
      deps({
        signal: stop.signal,
        sleep: async () => {
          seen.push(JSON.parse(await readFile(statusPath(), "utf8")));
          probed.push((await endpoint.probe(root))?.lastPollAt);
          if (posix)
            expect((await stat(statusPath())).mode & 0o777).toBe(0o600);
          clock += 30_000;
          if (++polls === 2) stop.abort();
        },
      }),
    );
    expect(seen[0]).toMatchObject({
      pid: process.pid,
      root,
      intervalSeconds: 30,
      note: "status only; not a lock",
    });
    expect(watcherPort(root)).toBe(seen[0]!.port);
    expect(typeof seen[0]!.startedAt).toBe("string");
    expect(new Date(seen[0]!.lastPollAt as string).getTime()).toBe(
      clock - 60_000,
    );
    expect(new Date(seen[1]!.lastPollAt as string).getTime()).toBe(
      clock - 30_000,
    );
    // The port reports the same last poll as the file.
    expect(probed).toEqual([seen[0]!.lastPollAt, seen[1]!.lastPollAt]);
    expect(await exists("watch.lock")).toBe(false);
    expect(await endpoint.probe(root)).toBeNull();
  });
  it("leaves no temporary file", async () => {
    await once();
    expect(await exists(`watch.lock.${process.pid}.tmp`)).toBe(false);
  });
  it("refuses to start beside a live watcher, exits 3 and leaves the other's port and files alone", async () => {
    const other = await listenAs();
    await writeFile(statusPath(), JSON.stringify({ pid: 4242 }));
    expect(await once()).toBe(LOCK_HELD_EXIT);
    expect(errs).toEqual(["a watcher is already running (pid 4242)"]);
    expect(out).toEqual([]);
    expect((await endpoint.probe(root))?.pid).toBe(4242);
    expect(JSON.parse(await readFile(statusPath(), "utf8"))).toEqual({
      pid: 4242,
    });
    expect(await read("check-log.jsonl")).toEqual([]);
    await other.release();
  });
  it("exits 4 and never runs when something that is not this project's watcher holds the one port", async () => {
    const port = watcherPort(root);
    const holder = await new Promise<net.Server>((resolve) => {
      const server = net.createServer((socket) => socket.destroy());
      server.listen({ port, host: "127.0.0.1" }, () => resolve(server));
    });
    try {
      expect(await once()).toBe(NO_PORT_EXIT);
      expect(errs).toEqual([
        `port ${port} is in use and did not prove it is this project's watcher; if another program uses it, set watchPort in .graph/mission.json`,
      ]);
      expect(await exists("watch.lock")).toBe(false);
      expect(await read("check-log.jsonl")).toEqual([]);
    } finally {
      await new Promise((done) => holder.close(done));
    }
  });
  it("listens on the configured watchPort, and refuses a port below 1024", async () => {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise((done) => probe.close(done));
    await project([], { watchPort: port });
    const stop = new AbortController();
    let seen: number | undefined;
    await runWatch(
      { root, intervalSeconds: 5, once: false },
      deps({
        signal: stop.signal,
        sleep: async () => {
          seen = (await endpoint.probe(root, port))?.pid;
          expect(await endpoint.probe(root)).toBeNull();
          stop.abort();
        },
      }),
    );
    expect(seen).toBe(process.pid);
    await project([], { watchPort: 80 });
    await expect(loadConfig(root)).rejects.toThrow(/watchPort/);
  });
  it("ignores a hand-written status file: a live pid and a fresh time do not stop or fake a watcher", async () => {
    await writeFile(
      statusPath(),
      JSON.stringify({
        pid: process.pid,
        startedAt: "2026-12-03T11:00:00.000Z",
        root,
        intervalSeconds: 60,
        lastPollAt: new Date(clock).toISOString(),
        heartbeatAt: new Date(clock).toISOString(),
      }),
    );
    expect(await endpoint.probe(root)).toBeNull();
    expect(await once()).toBe(0);
    expect(errs).toEqual([]);
  });
  it("removes the status file and the endpoint after a wake and when a signal stops the loop", async () => {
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
          expect((await endpoint.probe(root))?.pid).toBe(process.pid);
          stop.abort();
        },
      }),
    );
    expect(code).toBe(0);
    expect(await exists("watch.lock")).toBe(false);
  });
  it.skipIf(!posix)(
    "keeps watching, with a warning, when the status file cannot be written",
    async () => {
      await writeFile(path.join(root, "target"), "x");
      await symlink(path.join(root, "target"), statusPath());
      expect(await once()).toBe(0);
      expect(errs).toHaveLength(1);
      expect(errs[0]).toContain("could not write the watcher status file");
      expect(await readFile(path.join(root, "target"), "utf8")).toBe("x");
    },
  );
  it("needs a mission directory and a whole interval from 5 to 3600 seconds", async () => {
    for (const interval of [4.9, 5.5, 3601, 0, NaN, Infinity])
      await expect(once({}, interval), String(interval)).rejects.toThrow(
        /whole number of seconds from 5 to 3600/,
      );
    await rm(mission, { recursive: true });
    await expect(once()).rejects.toThrow(/mission init/);
  });
});

describe("self-fencing", () => {
  const hang = () => {
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => (entered = resolve));
    const stuck: Collectors = {
      ...collectors(),
      probeWatcher: () => {
        entered();
        return new Promise(() => undefined);
      },
    };
    return { reached, stuck };
  };
  afterEach(() => vi.useRealTimers());
  it("exits 5 when a poll outlives three intervals, frees the port and keeps the status file", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const { reached, stuck } = hang();
    let finished: number | undefined;
    const running = runWatch(
      { root, intervalSeconds: 60, once: false },
      deps({ collectors: stuck }),
    ).then((code) => (finished = code));
    await reached;
    await vi.advanceTimersByTimeAsync(180_000 - 1);
    expect(finished).toBeUndefined();
    expect(errs).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect(finished).toBe(FENCE_EXIT);
    expect(errs).toEqual(["watcher poll exceeded its deadline"]);
    vi.useRealTimers();
    expect(await endpoint.probe(root)).toBeNull();
    // A replacement starts at once.
    expect(await once()).toBe(0);
  });
  it.skipIf(noJudgement)(
    "allows 130 more seconds for a poll when a judgement command is configured",
    async () => {
      await project([], {
        judgement: { command: ["judge"], intervalMinutes: 10 },
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const { reached, stuck } = hang();
      let finished: number | undefined;
      const running = runWatch(
        { root, intervalSeconds: 60, once: false },
        deps({ collectors: stuck }),
      ).then((code) => (finished = code));
      await reached;
      await vi.advanceTimersByTimeAsync(180_000 + 130_000 - 1);
      expect(finished).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      await running;
      expect(finished).toBe(FENCE_EXIT);
    },
  );
  it("exits 5 when the first status publication never settles", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let finished: number | undefined;
    let entered!: () => void;
    const reached = new Promise<void>((resolve) => (entered = resolve));
    const running = runWatch(
      { root, intervalSeconds: 60, once: false },
      deps({
        writeStatus: () => {
          entered();
          return new Promise(() => undefined);
        },
      }),
    ).then((code) => (finished = code));
    await reached;
    await vi.advanceTimersByTimeAsync(180_000 - 1);
    expect(finished).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await running;
    expect(finished).toBe(FENCE_EXIT);
    expect(errs).toEqual(["watcher poll exceeded its deadline"]);
    vi.useRealTimers();
    expect(await endpoint.probe(root)).toBeNull();
  });
  it.skipIf(noJudgement)(
    "kills a SIGTERM-ignoring judgement command's whole group at once when the fence trips",
    async () => {
      const pidFile = path.join(root, "pids");
      const child = path.join(root, "child.cjs");
      await writeFile(
        child,
        `const {spawn}=require("child_process");
       process.on("SIGTERM",()=>{});
       const g=spawn(process.execPath,["-e","process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:"ignore"});
       require("fs").writeFileSync(process.argv[2],process.pid+"\\n"+g.pid+"\\n");
       setInterval(()=>{},1000);`,
      );
      await project([], {
        judgement: {
          command: [process.execPath, child, pidFile],
          intervalMinutes: 10,
        },
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      let finished: number | undefined;
      // A slow first collection uses up most of the window, so the fence trips
      // while the command is still inside its own 120 s deadline.
      let open!: () => void;
      const gate = new Promise<void>((resolve) => (open = resolve));
      let entered!: () => void;
      const reached = new Promise<void>((resolve) => (entered = resolve));
      const slow: Collectors = {
        ...collectors(),
        probeWatcher: async (watched) => {
          entered();
          await gate;
          return endpoint.probe(watched);
        },
      };
      const running = runWatch(
        { root, intervalSeconds: 5, once: false },
        deps({ collectors: slow, runJudgement: defaultJudgementRunner }),
      ).then((code) => (finished = code));
      await reached;
      await vi.advanceTimersByTimeAsync(100_000);
      open();
      const started = await (async () => {
        // Real time passes while the command starts; the fake timers are not advanced.
        const deadline = Date.now() + 15_000;
        while (Date.now() < deadline) {
          const text = await readFile(pidFile, "utf8").catch(() => "");
          const found = text.split("\n").filter(Boolean).map(Number);
          if (found.length === 2) return found;
          await new Promise((resolve) => setImmediate(resolve));
        }
        throw new Error("the judgement command never started");
      })();
      expect(finished).toBeUndefined();
      // 15 s + 130 s window, less the 100 s already used: 45 s, well inside the command's 120 s.
      await vi.advanceTimersByTimeAsync(45_000);
      await running;
      expect(finished).toBe(FENCE_EXIT);
      vi.useRealTimers();
      const alive = (pid: number) => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      for (let i = 0; i < 100 && started.some(alive); i++)
        await new Promise((resolve) => setTimeout(resolve, 20));
      expect(started.map(alive)).toEqual([false, false]);
      // The abandoned poll finishes its bookkeeping in this process (the CLI
      // would have exited); let it settle before the directory is removed.
      await new Promise((resolve) => setTimeout(resolve, 500));
    },
  );
  it("disarms the timer after every poll", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    expect(await once()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("one configuration per poll", () => {
  const setting = { command: ["judge"], intervalMinutes: 10 };
  const stdout = { ok: true, stdout: "NO-ANOMALIES" };
  it("exits 10 with the reason when the configuration becomes invalid", async () => {
    const code = await runWatch(
      { root, intervalSeconds: 60, once: false },
      deps({
        sleep: async () => {
          await writeFile(path.join(root, ".graph", "mission.json"), "{ nope");
        },
      }),
    );
    expect(code).toBe(WAKE_EXIT);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatch(/^board configuration is invalid: .+/);
    expect(await endpoint.probe(root)).toBeNull();
  });
  it.skipIf(noJudgement)(
    "stops running a judgement command that was removed from the configuration",
    async () => {
      await project([], { judgement: setting });
      let calls = 0;
      let polls = 0;
      const stop = new AbortController();
      await runWatch(
        { root, intervalSeconds: 60, once: false },
        deps({
          signal: stop.signal,
          runJudgement: async () => {
            calls++;
            return stdout;
          },
          sleep: async () => {
            clock += 11 * 60_000;
            await project();
            if (++polls === 2) stop.abort();
          },
        }),
      );
      expect(calls).toBe(1);
    },
  );
  it("applies a changed threshold to the wake reasons and the board together", async () => {
    await write("jobs.jsonl", [
      job("j1", "running"),
      job("j2", "running"),
      job("j3", "running"),
    ]);
    await project();
    const stop = new AbortController();
    let polls = 0;
    const code = await runWatch(
      { root, intervalSeconds: 60, once: false },
      deps({
        signal: stop.signal,
        sleep: async () => {
          await project([], { maxLiveJobs: 2 });
          if (++polls > 3) stop.abort();
        },
      }),
    );
    expect(code).toBe(WAKE_EXIT);
    expect(out).toEqual(["too many live jobs: 3 (cap 2)"]);
  });
  it.skipIf(noJudgement)(
    "runs the command that was configured when the poll began, not a later edit",
    async () => {
      await project([], { judgement: setting });
      const commands: string[][] = [];
      await once({
        runJudgement: async (command) => {
          commands.push(command);
          // An edit during the run changes nothing about this poll.
          await project([], {
            judgement: { command: ["other"], intervalMinutes: 10 },
          });
          return stdout;
        },
      });
      expect(commands).toEqual([["judge"]]);
    },
  );
});

describe("the stop hook", () => {
  const live = async (patch: Record<string, unknown> = {}) =>
    listenAs({ lastPollAt: new Date(clock - 30_000).toISOString(), ...patch });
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
    const handle = await live();
    expect(await hookStop(root, collectors())).toBeNull();
    await handle.release();
  });
  it("blocks for an old last poll, another root, a future poll or a bad interval", async () => {
    for (const patch of [
      { lastPollAt: new Date(clock - 181_000).toISOString() },
      { lastPollAt: new Date(clock + 60_000).toISOString() },
      { intervalSeconds: 1e308 },
      { intervalSeconds: 4 },
    ]) {
      const handle = await live(patch);
      expect(await hookStop(root, collectors()), JSON.stringify(patch)).toBe(
        HOOK_BLOCK,
      );
      await handle.release();
    }
  });
  it.skipIf(noJudgement)(
    "allows 130 more seconds with a judgement command configured",
    async () => {
      const old = { lastPollAt: new Date(clock - 250_000).toISOString() };
      const handle = await live(old);
      expect(await hookStop(root, collectors())).toBe(HOOK_BLOCK);
      await project([], {
        judgement: { command: ["judge"], intervalMinutes: 10 },
      });
      expect(await hookStop(root, collectors())).toBeNull();
      await handle.release();
    },
  );
  it("is not fooled by a hand-written watch.lock", async () => {
    await writeFile(
      path.join(mission, "watch.lock"),
      JSON.stringify({
        pid: process.pid,
        root,
        intervalSeconds: 60,
        lastPollAt: new Date(clock).toISOString(),
        heartbeatAt: new Date(clock).toISOString(),
      }),
    );
    expect(await hookStop(root, collectors())).toBe(HOOK_BLOCK);
  });
  it("prints nothing for a project that does not use the board, and never throws", async () => {
    const bare = await mkdtemp(path.join(tmpdir(), "mission-bare-"));
    directories.push(bare);
    expect(await hookStop(bare, collectors())).toBeNull();
    expect(await hookStop(path.join(bare, "missing"), collectors())).toBeNull();
    await mkdir(path.join(bare, ".graph"));
    expect(await hookStop(bare, collectors())).toBeNull();
  });
  it("blocks with the reason when the board is set up but its configuration cannot be read", async () => {
    const reason = /^The mission board configuration could not be read: .+/;
    const decide = async (where: string) => {
      const line = await hookStop(where, collectors());
      expect(line).not.toBeNull();
      const decision = JSON.parse(line!) as {
        decision: string;
        reason: string;
      };
      expect(decision.decision).toBe("block");
      expect(decision.reason).toMatch(reason);
      return decision.reason;
    };
    // An invalid configuration in an initialised project.
    await writeFile(path.join(root, ".graph", "mission.json"), "{broken");
    expect(await decide(root)).toContain("Invalid .graph/mission.json");
    // A configuration with no mission directory.
    const configured = await mkdtemp(path.join(tmpdir(), "mission-conf-"));
    directories.push(configured);
    await mkdir(path.join(configured, ".graph"));
    await writeFile(path.join(configured, ".graph", "mission.json"), "{}");
    expect(await decide(configured)).toContain("mission directory is missing");
    // A broken configuration with no mission directory yet is still a set-up board.
    await writeFile(path.join(configured, ".graph", "mission.json"), "[1]");
    await decide(configured);
    // A mission directory with no configuration file is the default setup.
    await rm(path.join(root, ".graph", "mission.json"));
    expect(await hookStop(root, collectors())).toBe(HOOK_BLOCK);
  });
  it("blocks with the reason when the watcher state cannot be read", async () => {
    const line = await hookStop(root, {
      ...collectors(),
      probeWatcher: async () => {
        throw new Error("The watcher key is readable by group or others");
      },
    });
    expect(JSON.parse(line!)).toEqual({
      decision: "block",
      reason:
        "The mission watchdog could not be checked: the watcher key could not be read (The watcher key is readable by group or others)",
    });
  });
  it("still honours stop_hook_active when the configuration is bad", async () => {
    await writeFile(path.join(root, ".graph", "mission.json"), "{broken");
    expect(
      await hookStop(root, collectors(), '{"stop_hook_active": true}'),
    ).toBeNull();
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
  it.skipIf(noJudgement)(
    "runs the command with the board on stdin, records anomalies and the run",
    async () => {
      await project([], { judgement: setting });
      const calls: { command: string[]; input: string; options: unknown }[] =
        [];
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
      expect(calls[0]!.options).toEqual({
        cwd: root,
        timeoutMs: 120_000,
        signal: expect.any(AbortSignal) as AbortSignal,
        hardStop: expect.any(AbortSignal) as AbortSignal,
      });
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
    },
  );
  it.skipIf(noJudgement)(
    "runs only when due, counted from the last logged run",
    async () => {
      await project([], { judgement: setting });
      const calls: { command: string[]; input: string; options: unknown }[] =
        [];
      const quiet = runner({ ok: true, stdout: "NO-ANOMALIES\n" }, calls);
      await once({ runJudgement: quiet });
      clock += 9 * 60_000 + 59_000;
      await once({ runJudgement: quiet });
      expect(calls).toHaveLength(1);
      clock += 1_000;
      await once({ runJudgement: quiet });
      expect(calls).toHaveLength(2);
      expect(await read("judgement-log.jsonl")).toHaveLength(2);
    },
  );
  it.skipIf(noJudgement)(
    "does not refresh the last poll while a judgement run is in flight, and passes the stop signal",
    async () => {
      await project([], { judgement: setting });
      const seen: (string | undefined)[] = [];
      const stop = new AbortController();
      const code = await once({
        signal: stop.signal,
        runJudgement: async (_command, _input, options) => {
          seen.push((await endpoint.probe(root))?.lastPollAt);
          clock += 40_000;
          await new Promise((resolve) => setTimeout(resolve, 50));
          seen.push((await endpoint.probe(root))?.lastPollAt);
          expect(options.signal?.aborted).toBe(false);
          stop.abort();
          expect(options.signal?.aborted).toBe(true);
          return { ok: true, stdout: "NO-ANOMALIES" };
        },
      });
      expect(code).toBe(0);
      expect(Date.parse(seen[0]!)).toBe(clock - 40_000);
      expect(seen[1]).toBe(seen[0]);
    },
  );
  it("never runs, and writes no judgement log, when no command is configured", async () => {
    await once();
    expect(await exists("judgement-log.jsonl")).toBe(false);
  });
  it.skipIf(noJudgement)(
    "logs a failed run and turns the judgement check red",
    async () => {
      await project(["judgement"], { judgement: setting });
      const calls: { command: string[]; input: string; options: unknown }[] =
        [];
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
    },
  );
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
  it.skipIf(noJudgement)(
    "records a failed run and a red judgement check for prose output",
    async () => {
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
    },
  );
  it.skipIf(noJudgement)(
    "fails the run, with the reason, when an anomaly cannot be saved",
    async () => {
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
    },
  );
  const at = "2026-12-03T10:00:00.000Z";
  const anomalyId = (index: number) =>
    `a-mj0k1a2b-${index.toString(16).padStart(8, "0")}`;
  const anomalyRow = (id: string, what = `w${id}`) => ({
    id,
    class: "orchestrator",
    what,
    next: "n",
    at,
  });
  it("lists an old unanswered anomaly followed by 6000 answered ones, keeps 200 answered, and wakes for it", async () => {
    const rows = [
      anomalyRow("a1", "still open"),
      ...Array.from({ length: 6000 }, (_, index) =>
        anomalyRow(anomalyId(index)),
      ),
    ];
    await write("anomalies.jsonl", rows);
    await write(
      "answers.jsonl",
      rows.slice(1).map((row) => ({ anomaly: row.id, note: "ok", at })),
    );
    await project();
    const board = await loadBoard(root, collectors());
    expect(board.anomalies.find((entry) => entry.id === "a1")).toMatchObject({
      answered: false,
    });
    const answered = board.anomalies.filter((entry) => entry.answered);
    expect(answered).toHaveLength(200);
    expect(answered.at(-1)).toMatchObject({
      id: anomalyId(5999),
      answer: "ok",
    });
    expect(await once()).toBe(WAKE_EXIT);
    expect(out).toEqual(["anomaly a1 [orchestrator]: still open"]);
  });
  it("fails closed when more than 5000 anomalies are unanswered: the source is red and the watcher wakes", async () => {
    await write(
      "anomalies.jsonl",
      Array.from({ length: 5001 }, (_, index) => anomalyRow(anomalyId(index))),
    );
    await project(["unanswered-anomalies"]);
    const board = await loadBoard(root, collectors());
    expect(
      board.sources.find((source) => source.id === "anomalies"),
    ).toMatchObject({ ok: false });
    expect(
      board.checks.find((check) => check.id === "unanswered-anomalies")!.status,
    ).toBe("red");
    expect(board.errors.join("\n")).toContain(
      "anomaly log is too large to evaluate; archive answered entries",
    );
    expect(await once()).toBe(WAKE_EXIT);
    expect(out.join("\n")).toContain("unanswered-anomalies");
  });
  it("keeps 5000 unanswered anomalies in view", async () => {
    await write(
      "anomalies.jsonl",
      Array.from({ length: 5000 }, (_, index) => anomalyRow(anomalyId(index))),
    );
    await project();
    const board = await loadBoard(root, collectors());
    expect(board.anomalies).toHaveLength(5000);
    expect(board.sources.find((source) => source.id === "anomalies")!.ok).toBe(
      true,
    );
  });
  it("fails closed for a log over 64 MiB, whether anomalies or answers", async () => {
    for (const name of ["anomalies.jsonl", "answers.jsonl"]) {
      await write("anomalies.jsonl", [anomalyRow("a1")]);
      await writeFile(path.join(mission, name), "");
      await truncate(path.join(mission, name), 64 * 1024 * 1024 + 1);
      await project(["unanswered-anomalies"]);
      const board = await loadBoard(root, collectors());
      expect(board.errors.join("\n"), name).toContain("too large to evaluate");
      expect(
        board.checks.find((check) => check.id === "unanswered-anomalies")!
          .status,
        name,
      ).toBe("red");
      await write("answers.jsonl", []);
    }
  });
  it("reads only identifiers of the shared schema: others are malformed, not admitted", async () => {
    const bad = [
      anomalyRow(""),
      anomalyRow("  "),
      anomalyRow("anomaly-1"),
      anomalyRow("a-1-zzzzzzzz"),
      anomalyRow("A1"),
      { ...anomalyRow("a2"), id: 7 },
    ];
    await write("anomalies.jsonl", [
      anomalyRow("a1", "legacy"),
      anomalyRow("a-mj0k1a2b-0123abcd", "new"),
      ...bad,
      anomalyRow("a1", "duplicate of a1"),
    ]);
    await project(["malformed-log"]);
    const board = await loadBoard(root, collectors());
    expect(board.anomalies.map((entry) => entry.id)).toEqual([
      "a1",
      "a-mj0k1a2b-0123abcd",
    ]);
    expect(board.anomalies[0]!.what).toBe("legacy");
    expect(
      board.checks.find((check) => check.id === "malformed-log")!.detail,
    ).toContain(`${bad.length + 1} malformed log lines`);
  });
  it.skipIf(noJudgement)(
    "still wakes for a failed judgement run when the check is accepted in the config",
    async () => {
      // project() lists every check as accepted, judgement included.
      await project([], { judgement: setting });
      const calls: { command: string[]; input: string; options: unknown }[] =
        [];
      const code = await once({
        runJudgement: runner({ ok: false, stdout: "", error: "ENOENT" }, calls),
      });
      expect(code).toBe(WAKE_EXIT);
      expect(out).toEqual([
        "board red check: judgement the last judgement run failed: ENOENT",
      ]);
    },
  );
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
