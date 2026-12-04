import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/mission/config.js";
import { evaluate } from "../src/mission/evaluate.js";
import { watcherLiveness } from "../src/mission/liveness.js";
import type {
  CheckId,
  MissionSnapshot,
  WatchLock,
} from "../src/mission/types.js";

const now = new Date("2026-12-03T12:00:00-06:00");
const START = "Thu Dec 3 18:00:00 2026";
const lock = (patch: Partial<WatchLock> = {}): WatchLock => ({
  pid: 100,
  startedAt: START,
  root: "/toy/project",
  intervalSeconds: 60,
  heartbeatAt: "2026-12-03T11:59:30-06:00",
  ...patch,
});
const fixture = (): MissionSnapshot =>
  JSON.parse(
    readFileSync(
      new URL("./fixtures/mission/healthy.json", import.meta.url),
      "utf8",
    ),
  ) as MissionSnapshot;
const check = (
  snapshot: MissionSnapshot,
  id: CheckId,
  setting?: ReturnType<typeof defaultConfig>["judgement"],
) => {
  const config = defaultConfig();
  config.github = true;
  config.batchBranch = "batch";
  if (setting) config.judgement = setting;
  return evaluate(snapshot, config, now).checks.find(
    (entry) => entry.id === id,
  )!;
};

describe("watcher liveness", () => {
  const live = (
    watcher: Parameters<typeof watcherLiveness>[0],
    root = "/toy/project",
  ) => watcherLiveness(watcher, root, now).live;
  it("is live only when every condition holds", () => {
    expect(live({ lock: lock(), processStart: START })).toBe(true);
  });
  it("is not live without a lock", () => {
    const result = watcherLiveness(
      { lock: null, processStart: null },
      "/toy/project",
      now,
    );
    expect(result).toMatchObject({ live: false, reason: "missing" });
  });
  it("is not live when the lock names another project", () => {
    expect(
      watcherLiveness(
        { lock: lock({ root: "/other" }), processStart: START },
        "/toy/project",
        now,
      ),
    ).toMatchObject({ live: false, reason: "wrong-root" });
  });
  it("is not live when the process is gone", () => {
    expect(
      watcherLiveness(
        { lock: lock(), processStart: null },
        "/toy/project",
        now,
      ),
    ).toMatchObject({ live: false, reason: "dead" });
  });
  it("is not live when the pid was reused by a process that started later", () => {
    expect(
      watcherLiveness(
        { lock: lock(), processStart: "Thu Dec 3 19:00:00 2026" },
        "/toy/project",
        now,
      ),
    ).toMatchObject({ live: false, reason: "restarted" });
  });
  it("is not live once the heartbeat is three intervals old, and is live just before", () => {
    const at = (seconds: number) =>
      new Date(now.getTime() - seconds * 1000).toISOString();
    expect(
      live({
        lock: lock({ heartbeatAt: at(179.9) }),
        processStart: START,
      }),
    ).toBe(true);
    expect(
      watcherLiveness(
        { lock: lock({ heartbeatAt: at(180) }), processStart: START },
        "/toy/project",
        now,
      ),
    ).toMatchObject({ live: false, reason: "stale-heartbeat" });
  });
  it("scales the heartbeat limit with the lock's own interval", () => {
    const heartbeatAt = new Date(now.getTime() - 100_000).toISOString();
    expect(
      live({
        lock: lock({ heartbeatAt, intervalSeconds: 30 }),
        processStart: START,
      }),
    ).toBe(false);
    expect(
      live({
        lock: lock({ heartbeatAt, intervalSeconds: 40 }),
        processStart: START,
      }),
    ).toBe(true);
  });
});

describe("the watchdog check", () => {
  it("is green and says how long ago the last poll was", () => {
    expect(check(fixture(), "watchdog")).toMatchObject({
      status: "green",
      detail: "watcher running (pid 100, last poll 1 min ago)",
    });
  });
  it("is red with the start instruction when there is no lock", () => {
    const s = fixture();
    s.watcher = { lock: null, processStart: null };
    expect(check(s, "watchdog")).toMatchObject({
      status: "red",
      detail:
        "no watcher is running; start `graph-engine mission watch` as a background task",
    });
  });
  it("is red and stale when the lock is old or its process is gone", () => {
    const s = fixture();
    s.watcher = {
      lock: lock({ heartbeatAt: "2026-12-03T11:50:00-06:00" }),
      processStart: START,
    };
    expect(check(s, "watchdog")).toMatchObject({
      status: "red",
      detail: "watcher lock is stale (last poll 10 min ago)",
    });
    s.watcher = { lock: lock(), processStart: null };
    expect(check(s, "watchdog").detail).toBe(
      "watcher lock is stale (last poll 1 min ago)",
    );
  });
  it("no longer looks at the process list", () => {
    const s = fixture();
    s.processes = [];
    expect(check(s, "watchdog").status).toBe("green");
    s.watcher = { lock: null, processStart: null };
    s.processes = [
      {
        pid: 5,
        cpuPercent: 0,
        command: "graph-engine",
        argv: ["graph-engine", "mission", "watch"],
        cwd: "/toy/project",
      },
    ];
    expect(check(s, "watchdog").status).toBe("red");
  });
});

describe("the judgement check", () => {
  const setting = { command: ["judge"], intervalMinutes: 10 };
  const run = (agoMinutes: number, patch = {}) => ({
    at: new Date(now.getTime() - agoMinutes * 60_000).toISOString(),
    ok: true,
    anomalies: 2,
    ...patch,
  });
  it("is green when no command is configured, whatever the log says", () => {
    const s = fixture();
    expect(check(s, "judgement")).toMatchObject({
      status: "green",
      detail: "no judgement command is configured",
    });
    s.judgementLog = [run(999, { ok: false })];
    expect(check(s, "judgement").status).toBe("green");
  });
  it("is red when configured and there is no run", () => {
    expect(check(fixture(), "judgement", setting).status).toBe("red");
  });
  it("is red when the last run failed, with the reason", () => {
    const s = fixture();
    s.judgementLog = [run(1, { ok: false, error: "timed out after 120 s" })];
    expect(check(s, "judgement", setting)).toMatchObject({
      status: "red",
      detail: "the last judgement run failed: timed out after 120 s",
    });
  });
  it("judges only the last run", () => {
    const s = fixture();
    s.judgementLog = [run(30, { ok: false }), run(1)];
    expect(check(s, "judgement", setting).status).toBe("green");
    s.judgementLog = [run(1), run(0, { ok: false })];
    expect(check(s, "judgement", setting).status).toBe("red");
  });
  it("is green up to twice the interval and red from it", () => {
    const s = fixture();
    s.judgementLog = [run(19.99)];
    expect(check(s, "judgement", setting).status).toBe("green");
    s.judgementLog = [run(20)];
    expect(check(s, "judgement", setting)).toMatchObject({ status: "red" });
    expect(check(s, "judgement", setting).detail).toContain("due every 10 min");
  });
});

describe("accepted.jsonl", () => {
  const entry = (until: string) => ({
    check: "disk" as const,
    reason: "toy reason",
    until,
    at: "2026-12-03T10:00:00-06:00",
  });
  it("accepts a red check until the date, keeping the red detail", () => {
    const s = fixture();
    s.disk.freeBytes = 9;
    s.acceptedLog = [entry("2026-12-03")];
    const result = check(s, "disk");
    expect(result.status).toBe("accepted");
    expect(result.detail).toContain("minimum 10%");
    expect(result.detail).toContain("accepted: toy reason until 2026-12-03");
  });
  it("is red again after the day passes", () => {
    const s = fixture();
    s.disk.freeBytes = 9;
    s.acceptedLog = [entry("2026-12-02")];
    const result = check(s, "disk");
    expect(result.status).toBe("red");
    expect(result.detail).toContain("acceptance expired");
  });
  it("works beside the config's own acceptances", () => {
    const s = fixture();
    s.disk.freeBytes = 9;
    s.cpuIdlePercent = 1;
    s.acceptedLog = [entry("2026-12-05")];
    const config = defaultConfig();
    config.github = true;
    config.batchBranch = "batch";
    config.accepted = [
      {
        check: "cpu-idle",
        reason: "toy",
        until: "2026-12-05",
        at: "2026-12-03T10:00:00-06:00",
      },
    ];
    const checks = evaluate(s, config, now).checks;
    expect(checks.find((c) => c.id === "disk")!.status).toBe("accepted");
    expect(checks.find((c) => c.id === "cpu-idle")!.status).toBe("accepted");
  });
  describe("validity where it is read", () => {
    const red = () => {
      const s = fixture();
      s.disk.freeBytes = 9;
      return s;
    };
    const errors = (s: MissionSnapshot, config = defaultConfig()) => {
      config.github = true;
      config.batchBranch = "batch";
      const board = evaluate(s, config, now);
      return {
        status: board.checks.find((c) => c.id === "disk")!.status,
        errors: board.errors.filter((e) => e.startsWith("acceptance for")),
      };
    };
    it("ignores and reports an entry that runs more than 14 days after it was made", () => {
      const s = red();
      s.acceptedLog = [{ ...entry("2099-01-01") }];
      expect(errors(s)).toEqual({
        status: "red",
        errors: [
          "acceptance for disk is invalid: until is more than 14 days after at",
        ],
      });
      s.acceptedLog = [entry("2026-12-17")];
      expect(errors(s)).toEqual({ status: "accepted", errors: [] });
    });
    it("ignores an entry without at, with an empty reason or made in the future", () => {
      for (const bad of [
        { ...entry("2026-12-05"), at: undefined },
        { ...entry("2026-12-05"), reason: "  " },
        { ...entry("2026-12-05"), at: "2026-12-10T10:00:00-06:00" },
        { ...entry("2026-12-05"), until: "soon" },
      ]) {
        const s = red();
        s.acceptedLog = [bad];
        const result = errors(s);
        expect(result.status, JSON.stringify(bad)).toBe("red");
        expect(result.errors).toHaveLength(1);
      }
      const s = red();
      s.acceptedLog = [
        { ...entry("2026-12-05"), at: "2026-12-04T10:00:00-06:00" },
      ];
      expect(errors(s).status).toBe("accepted");
    });
    it("applies the same rules to the config's acceptances", () => {
      for (const bad of [
        { check: "disk" as const, reason: "toy", until: "2026-12-05" },
        {
          check: "disk" as const,
          reason: "toy",
          until: "2099-01-01",
          at: "2026-12-03T10:00:00-06:00",
        },
      ]) {
        const config = defaultConfig();
        config.accepted = [bad];
        const result = errors(red(), config);
        expect(result.status).toBe("red");
        expect(result.errors).toHaveLength(1);
      }
    });
    it("never lets the watchdog or judgement check be accepted, from the log or the config", () => {
      const s = fixture();
      s.watcher = { lock: null, processStart: null };
      s.judgementLog = [];
      const config = defaultConfig();
      config.github = true;
      config.batchBranch = "batch";
      config.judgement = { command: ["judge"], intervalMinutes: 10 };
      const make = (check: "watchdog" | "judgement") => ({
        check,
        reason: "toy",
        until: "2026-12-05",
        at: "2026-12-03T10:00:00-06:00",
      });
      s.acceptedLog = [make("watchdog")];
      config.accepted = [make("judgement")];
      const board = evaluate(s, config, now);
      expect(board.checks.find((c) => c.id === "watchdog")!.status).toBe("red");
      expect(board.checks.find((c) => c.id === "judgement")!.status).toBe(
        "red",
      );
      expect(board.errors).toEqual(
        expect.arrayContaining([
          "acceptance for watchdog is invalid: the watchdog check cannot be accepted",
          "acceptance for judgement is invalid: the judgement check cannot be accepted",
        ]),
      );
    });
  });
});
