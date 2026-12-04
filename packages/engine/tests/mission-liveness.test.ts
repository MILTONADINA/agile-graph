import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/mission/config.js";
import { evaluate } from "../src/mission/evaluate.js";
import { livenessWindowMs, watcherLiveness } from "../src/mission/liveness.js";
import type {
  CheckId,
  MissionSnapshot,
  WatcherReply,
} from "../src/mission/types.js";

const now = new Date("2026-12-03T12:00:00-06:00");
const reply = (patch: Partial<WatcherReply> = {}): WatcherReply => ({
  pid: 100,
  startedAt: "2026-12-03T11:00:00.000-06:00",
  root: "/toy/project",
  intervalSeconds: 60,
  lastPollAt: "2026-12-03T11:59:30-06:00",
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
  const state = (
    watcher: WatcherReply | null,
    judgement = false,
    root = "/toy/project",
  ) => watcherLiveness({ reply: watcher }, root, now, judgement);
  const at = (seconds: number) =>
    new Date(now.getTime() - seconds * 1000).toISOString();
  it("is live only when a reply names this project and is fresh", () => {
    expect(state(reply())).toMatchObject({ live: true, pid: 100 });
  });
  it("is not live without a reply", () => {
    expect(state(null)).toMatchObject({ live: false, reason: "missing" });
  });
  it("is not live when the reply names another project", () => {
    expect(state(reply({ root: "/other" }))).toMatchObject({
      live: false,
      reason: "wrong-root",
    });
  });
  it("is not live once the last poll is three intervals old, and is live just before", () => {
    expect(state(reply({ lastPollAt: at(179.9) })).live).toBe(true);
    expect(state(reply({ lastPollAt: at(180) }))).toMatchObject({
      live: false,
      reason: "stale-heartbeat",
    });
  });
  it("scales the limit with the reply's own interval", () => {
    const lastPollAt = at(100);
    expect(state(reply({ lastPollAt, intervalSeconds: 30 })).live).toBe(false);
    expect(state(reply({ lastPollAt, intervalSeconds: 40 })).live).toBe(true);
  });
  it("allows 130 more seconds only when a judgement command is configured", () => {
    const lastPollAt = at(180 + 129);
    expect(state(reply({ lastPollAt })).live).toBe(false);
    expect(state(reply({ lastPollAt }), true).live).toBe(true);
    expect(state(reply({ lastPollAt: at(180 + 130) }), true)).toMatchObject({
      live: false,
      reason: "stale-heartbeat",
    });
  });
  it("allows 130 more seconds when the watcher itself reports a judgement command", () => {
    const lastPollAt = at(180 + 129);
    expect(state(reply({ lastPollAt, judgement: false })).live).toBe(false);
    expect(state(reply({ lastPollAt, judgement: true })).live).toBe(true);
    expect(livenessWindowMs(60, false)).toBe(180_000);
    expect(livenessWindowMs(60, true)).toBe(310_000);
  });
  it("refuses a last poll more than 5 seconds in the future, and allows a little skew", () => {
    expect(state(reply({ lastPollAt: at(-4.9) })).live).toBe(true);
    expect(state(reply({ lastPollAt: at(-5.1) }))).toMatchObject({
      live: false,
      reason: "future",
    });
    expect(state(reply({ lastPollAt: "2099-01-01T00:00:00Z" }))).toMatchObject({
      live: false,
      reason: "future",
    });
  });
  it("refuses an interval that is not an integer from 5 to 3600, or a last poll that is not a time", () => {
    for (const intervalSeconds of [
      4,
      3601,
      5.5,
      0,
      -60,
      NaN,
      Infinity,
      1e308,
      Number.MAX_SAFE_INTEGER,
    ])
      expect(
        state(reply({ intervalSeconds }), true),
        String(intervalSeconds),
      ).toMatchObject({ live: false, reason: "invalid" });
    expect(state(reply({ lastPollAt: "soon" }))).toMatchObject({
      live: false,
      reason: "invalid",
    });
    expect(state(reply({ intervalSeconds: 5, lastPollAt: at(1) })).live).toBe(
      true,
    );
    expect(state(reply({ intervalSeconds: 3600 })).live).toBe(true);
  });
});

describe("the watchdog check", () => {
  it("is green and says how long ago the last poll was", () => {
    expect(check(fixture(), "watchdog")).toMatchObject({
      status: "green",
      detail: "watcher running (pid 100, last poll 1 min ago)",
    });
  });
  it("is red with the start instruction when no watcher answers", () => {
    const s = fixture();
    s.watcher = { reply: null };
    expect(check(s, "watchdog")).toMatchObject({
      status: "red",
      detail:
        "no watcher is running; start `graph-engine mission watch` as a background task",
    });
  });
  it("is red and stale when the last poll is old, or unusable when the state is", () => {
    const s = fixture();
    s.watcher = { reply: reply({ lastPollAt: "2026-12-03T11:50:00-06:00" }) };
    expect(check(s, "watchdog")).toMatchObject({
      status: "red",
      detail: "watcher heartbeat is stale (last poll 10 min ago)",
    });
    s.watcher = { reply: reply({ intervalSeconds: 1e308 }) };
    expect(check(s, "watchdog").detail).toBe(
      "watcher answered with unusable state (invalid)",
    );
  });
  it("no longer looks at the process list", () => {
    const s = fixture();
    s.processes = [];
    expect(check(s, "watchdog").status).toBe("green");
    s.watcher = { reply: null };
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
  it("is not set up when no command is configured, whatever the log says", () => {
    const s = fixture();
    expect(check(s, "judgement")).toMatchObject({
      status: "not-set-up",
      detail: "not set up: no judgement command is configured",
    });
    s.judgementLog = [run(999, { ok: false })];
    expect(check(s, "judgement").status).toBe("not-set-up");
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
      s.watcher = { reply: null };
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
