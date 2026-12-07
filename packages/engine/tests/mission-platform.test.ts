import { chmod, mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { inside } from "../src/mission/checks.js";
import { collect, defaultCollectors } from "../src/mission/collectors.js";
import { defaultConfig } from "../src/mission/config.js";
import {
  createEndpoint,
  type WatcherEndpoint,
} from "../src/mission/endpoint.js";
import { evaluate } from "../src/mission/evaluate.js";
import { defaultJudgementRunner } from "../src/mission/judgement.js";
import {
  NotAvailableError,
  PROCESSES_UNAVAILABLE,
  canInspectProcesses,
  hasPosixPermissions,
  hasProcessGroups,
  isWindows,
  pathFor,
  portReservedHint,
} from "../src/mission/platform.js";
import type { Collectors } from "../src/mission/types.js";
import { runWatch, type WatchDeps } from "../src/mission/watch.js";
import { removeTree } from "./mission-ports.js";

const onPosix = hasPosixPermissions();

describe("the platform helper decides in one place", () => {
  it("says what each platform has", () => {
    for (const platform of ["linux", "darwin"] as const) {
      expect(isWindows(platform)).toBe(false);
      expect(hasPosixPermissions(platform)).toBe(true);
      expect(hasProcessGroups(platform)).toBe(true);
      expect(canInspectProcesses(platform)).toBe(true);
      expect(portReservedHint(platform)).toBe("");
    }
    expect(isWindows("win32")).toBe(true);
    expect(hasPosixPermissions("win32")).toBe(false);
    expect(hasProcessGroups("win32")).toBe(false);
    expect(canInspectProcesses("win32")).toBe(false);
    expect(portReservedHint("win32")).toMatch(/Windows may reserve this port/);
  });
  it("compares paths as the platform does", () => {
    expect(pathFor("win32").sep).toBe("\\");
    expect(
      inside("C:\\Users\\Me\\Proj\\sub", "c:\\users\\me\\proj", "win32"),
    ).toBe(true);
    expect(inside("C:/Users/Me/Proj/sub", "C:\\Users\\Me\\Proj", "win32")).toBe(
      true,
    );
    expect(
      inside("C:\\Users\\Me\\Proj-extra", "C:\\Users\\Me\\Proj", "win32"),
    ).toBe(false);
    expect(inside("D:\\Proj", "C:\\Proj", "win32")).toBe(false);
    expect(inside("/A/b", "/a", "linux")).toBe(false);
    expect(inside("/a/b", "/a", "linux")).toBe(true);
  });
});

describe("file modes are not checked on Windows", () => {
  let dir: string;
  let keyPath: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), "mission-plat-")));
    keyPath = path.join(dir, "data", "mission-watch.key");
    await mkdir(path.dirname(keyPath), { recursive: true });
    await writeFile(keyPath, randomBytes(32));
  });
  afterEach(() => removeTree(dir));
  it("a key that group and others can read, in a directory they can write, is accepted for win32", async () => {
    await chmod(keyPath, 0o666).catch(() => undefined);
    await chmod(path.dirname(keyPath), 0o777).catch(() => undefined);
    // No watcher answers, so the probe is null: it is not refused.
    expect(
      await createEndpoint({ keyPath, platform: "win32" }).probe(dir),
    ).toBeNull();
  });
  it.skipIf(!onPosix)(
    "the same key is refused for a POSIX platform",
    async () => {
      await chmod(keyPath, 0o666);
      await expect(
        createEndpoint({ keyPath, platform: "linux" }).probe(dir),
      ).rejects.toThrow(/group or others/);
    },
  );
  it.skipIf(!onPosix)(
    "a group-writable key directory is refused for a POSIX platform only",
    async () => {
      await chmod(keyPath, 0o600);
      await chmod(path.dirname(keyPath), 0o770);
      await expect(
        createEndpoint({ keyPath, platform: "linux" }).probe(dir),
      ).rejects.toThrow(/chmod go-w/);
      expect(
        await createEndpoint({ keyPath, platform: "win32" }).probe(dir),
      ).toBeNull();
    },
  );
});

describe("a Windows machine has no process inspection", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), "mission-plat-")));
    await mkdir(path.join(dir, ".graph/mission"), { recursive: true });
    await writeFile(path.join(dir, ".graph/mission/jobs.jsonl"), "");
  });
  afterEach(() => removeTree(dir));
  it("the process probe says not available, and the checks that need it are not set up, not red", async () => {
    await expect(defaultCollectors(dir, "win32").processes()).rejects.toThrow(
      NotAvailableError,
    );
    const real = defaultCollectors(dir, "win32");
    const collectors: Collectors = {
      ...real,
      now: () => new Date("2026-12-03T12:00:00.000Z"),
      git: async () => ({ code: 0, stdout: "" }),
      gh: async () => ({ code: 0, stdout: "[]" }),
      disk: async () => ({ freeBytes: 90, totalBytes: 100 }),
      cpuIdlePercent: async () => 95,
      probeWatcher: async () => null,
    };
    const config = defaultConfig();
    const snapshot = await collect(dir, config, collectors);
    expect(snapshot.failedSources).not.toContain("processes");
    expect(snapshot.processesUnavailable).toBe(PROCESSES_UNAVAILABLE);
    const board = evaluate(snapshot, config, new Date(collectors.now()));
    for (const id of ["orphans", "quiet-job"]) {
      const check = board.checks.find((c) => c.id === id)!;
      expect(check.status).toBe("not-set-up");
      expect(check.detail).toBe(
        "not set up: process inspection is not available on Windows yet",
      );
    }
    expect(board.sources.find((s) => s.id === "processes")!.ok).toBe(true);
  });
  it("other platforms still list processes", async () => {
    if (process.platform === "win32") return;
    expect(
      (await defaultCollectors(dir, "linux").processes()).length,
    ).toBeGreaterThan(0);
  });
});

describe("the judgement runner on Windows does not use process groups", () => {
  const script = [process.execPath, "-e", "setInterval(()=>{},1000)"];
  const run = async (platform: NodeJS.Platform) => {
    const targets: number[] = [];
    const result = await defaultJudgementRunner(script, "", {
      cwd: tmpdir(),
      timeoutMs: 300,
      killGraceMs: 300,
      platform,
      killGroup: (pid, name) => {
        targets.push(pid);
        try {
          process.kill(Math.abs(pid), name === "SIGTERM" ? "SIGKILL" : name);
        } catch {
          /* already gone */
        }
      },
    });
    return { result, targets };
  };
  it("signals the process itself on win32, never a negative pid", async () => {
    const { result, targets } = await run("win32");
    expect(result.ok).toBe(false);
    expect(targets.length).toBeGreaterThan(0);
    expect(targets.every((pid) => pid > 0)).toBe(true);
  });
  it.skipIf(!hasProcessGroups())("signals the group on POSIX", async () => {
    const { targets } = await run("linux");
    expect(targets.every((pid) => pid < 0)).toBe(true);
  });
});

describe("a refused port says Windows may reserve it", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), "mission-plat-")));
    await mkdir(path.join(dir, ".graph/mission"), { recursive: true });
  });
  afterEach(() => removeTree(dir));
  const denied: WatcherEndpoint = {
    probe: async () => null,
    listen: async (_root, _status, _port) => ({
      held: false,
      reason: "denied",
      port: 50000,
    }),
  };
  const attempt = async (platform: NodeJS.Platform) => {
    const errors: string[] = [];
    const deps: WatchDeps = {
      collectors: {
        now: () => new Date(),
        git: async () => ({ code: 0, stdout: "" }),
        gh: async () => ({ code: 0, stdout: "[]" }),
        processes: async () => [],
        disk: async () => ({ freeBytes: 90, totalBytes: 100 }),
        cpuIdlePercent: async () => 95,
        probeWatcher: async () => null,
      },
      sleep: async () => undefined,
      runJudgement: async () => ({ ok: true, stdout: "" }),
      write: () => undefined,
      error: (line) => errors.push(line),
      signal: new AbortController().signal,
      endpoint: denied,
      platform,
    };
    const code = await runWatch(
      { root: dir, intervalSeconds: 60, once: true },
      deps,
    );
    return { code, errors };
  };
  it("exits 4 naming watchPort, with the hint on win32 only", async () => {
    const windows = await attempt("win32");
    expect(windows.code).toBe(4);
    expect(windows.errors[0]).toMatch(
      /choose another watchPort; Windows may reserve this port/,
    );
    const linux = await attempt("linux");
    expect(linux.code).toBe(4);
    expect(linux.errors[0]).toMatch(/choose another watchPort$/);
  });
});
