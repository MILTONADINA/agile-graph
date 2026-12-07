import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { hasProcessGroups } from "../src/mission/platform.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/mission/config.js";
import { defaultJudgementRunner } from "../src/mission/judgement.js";

let directory: string;
beforeEach(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "mission-runner-"));
});
afterEach(async () => {
  await rm(directory, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 50,
  });
});

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
const waitDead = async (pid: number) => {
  for (let i = 0; i < 100 && alive(pid); i++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  return !alive(pid);
};
const script = async (source: string) => {
  const file = path.join(directory, "child.cjs");
  await writeFile(file, source);
  return [process.execPath, file, path.join(directory, "pids")];
};
const pids = async () =>
  (await readFile(path.join(directory, "pids"), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map(Number);

// Windows has no POSIX signals or process groups, and the judgement command is
// refused there by design; the tests that need a SIGTERM-ignoring child or a
// group kill run on POSIX only. The Windows branch of the runner is covered with
// an injected platform in mission-platform.test.ts.
const groups = hasProcessGroups();

describe("the default judgement runner", () => {
  it("returns the standard output of a command that reads the board on stdin", async () => {
    const command = await script(
      `let t="";process.stdin.on("data",d=>t+=d).on("end",()=>console.log("got "+t));`,
    );
    const result = await defaultJudgementRunner(command, "board", {
      cwd: directory,
      timeoutMs: 10_000,
    });
    expect(result).toEqual({ ok: true, stdout: "got board\n" });
  });
  it("fails a nonzero exit and a missing program", async () => {
    const command = await script("process.exit(3)");
    expect(
      await defaultJudgementRunner(command, "", {
        cwd: directory,
        timeoutMs: 10_000,
      }),
    ).toMatchObject({ ok: false, error: "exit 3" });
    expect(
      await defaultJudgementRunner(["/no/such/program"], "", {
        cwd: directory,
        timeoutMs: 10_000,
      }),
    ).toMatchObject({ ok: false, error: "ENOENT" });
  });
  it.skipIf(!groups)(
    "settles as timed out and kills the whole group of a command that ignores SIGTERM",
    async () => {
      const command = await script(
        `const {spawn}=require("child_process");
       process.on("SIGTERM",()=>{});
       const g=spawn(process.execPath,["-e","process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:"ignore"});
       require("fs").writeFileSync(process.argv[2],process.pid+"\\n"+g.pid+"\\n");
       setInterval(()=>{},1000);`,
      );
      const started = Date.now();
      const result = await defaultJudgementRunner(command, "board", {
        cwd: directory,
        timeoutMs: 400,
        killGraceMs: 300,
      });
      expect(result).toEqual({
        ok: false,
        stdout: "",
        error: "timed out after 0 s",
      });
      // Deadline plus grace, with room for a slow machine, and not a moment of waiting for the child.
      expect(Date.now() - started).toBeLessThan(3000);
      for (const pid of await pids()) expect(await waitDead(pid)).toBe(true);
    },
  );
  it("fails with the signalling error when the group cannot be stopped (EPERM), even if the command exited 0", async () => {
    const command = await script(`console.log("NO-ANOMALIES");`);
    const result = await defaultJudgementRunner(command, "", {
      cwd: directory,
      timeoutMs: 10_000,
      killGroup: () => {
        throw Object.assign(new Error("not permitted"), { code: "EPERM" });
      },
    });
    expect(result).toEqual({
      ok: false,
      stdout: "",
      error: "could not stop the judgement command (EPERM)",
    });
  });
  it("ignores only ESRCH when signalling the group", async () => {
    const command = await script(`console.log("NO-ANOMALIES");`);
    const result = await defaultJudgementRunner(command, "", {
      cwd: directory,
      timeoutMs: 10_000,
      killGroup: () => {
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      },
    });
    expect(result).toEqual({ ok: true, stdout: "NO-ANOMALIES\n" });
  });
  it("fails a run whose output passes 1 MiB and stops the command", async () => {
    const command = await script(
      `require("fs").writeFileSync(process.argv[2],process.pid+"\\n");
       const chunk="x".repeat(65536);const t=setInterval(()=>process.stdout.write(chunk),1);`,
    );
    const result = await defaultJudgementRunner(command, "", {
      cwd: directory,
      timeoutMs: 20_000,
    });
    expect(result).toEqual({
      ok: false,
      stdout: "",
      error: "output over 1 MiB",
    });
    for (const pid of await pids()) expect(await waitDead(pid)).toBe(true);
  });
  it.skipIf(!groups)(
    "stops a command when the stop signal is aborted",
    async () => {
      const command = await script(
        `require("fs").writeFileSync(process.argv[2],process.pid+"\\n");
       process.on("SIGTERM",()=>{});setInterval(()=>{},1000);`,
      );
      const stop = new AbortController();
      const running = defaultJudgementRunner(command, "", {
        cwd: directory,
        timeoutMs: 60_000,
        killGraceMs: 200,
        signal: stop.signal,
      });
      await new Promise((resolve) => setTimeout(resolve, 500));
      stop.abort();
      expect(await running).toEqual({
        ok: false,
        stdout: "",
        error: "stopped by a signal",
      });
      for (const pid of await pids()) expect(await waitDead(pid)).toBe(true);
    },
  );
  // A grandchild with ignored stdio that ignores SIGTERM: nothing holds a pipe
  // open and nothing stops it but the group SIGKILL.
  const grandchild = `const {spawn}=require("child_process");
    const g=spawn(process.execPath,["-e","process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"],{stdio:"ignore"});
    g.unref();require("fs").writeFileSync(process.argv[2],g.pid+"\\n");`;
  it("kills a SIGTERM-ignoring grandchild with ignored stdio after the command exits normally", async () => {
    const command = await script(`${grandchild}
      console.log("done");`);
    const result = await defaultJudgementRunner(command, "", {
      cwd: directory,
      timeoutMs: 10_000,
    });
    expect(result).toEqual({ ok: true, stdout: "done\n" });
    const [pid] = await pids();
    expect(pid).toBeGreaterThan(0);
    expect(await waitDead(pid!)).toBe(true);
  });
  it.skipIf(!groups)(
    "kills the same kind of grandchild when the command times out and exits on SIGTERM",
    async () => {
      const command = await script(`${grandchild}
      process.on("SIGTERM",()=>process.exit(0));setInterval(()=>{},1000);`);
      const result = await defaultJudgementRunner(command, "", {
        cwd: directory,
        timeoutMs: 600,
        killGraceMs: 5_000,
      });
      expect(result).toMatchObject({ ok: false, error: "timed out after 1 s" });
      const [pid] = await pids();
      expect(await waitDead(pid!)).toBe(true);
    },
  );
  it("kills the grandchild of a command that fails", async () => {
    const command = await script(`${grandchild}
      process.exit(4);`);
    expect(
      await defaultJudgementRunner(command, "", {
        cwd: directory,
        timeoutMs: 10_000,
      }),
    ).toMatchObject({ ok: false, error: "exit 4" });
    expect(await waitDead((await pids())[0]!)).toBe(true);
  });
});

describe("a judgement command on Windows", () => {
  const configured = { judgement: { command: ["judge"], intervalMinutes: 10 } };
  it("is refused when the configuration loads, and allowed elsewhere", () => {
    expect(() => parseConfig(configured, "win32")).toThrow(
      "the judgement command is not supported on Windows yet",
    );
    expect(parseConfig(configured, "linux").judgement?.command).toEqual([
      "judge",
    ]);
    expect(parseConfig(configured, "darwin").judgement).toBeDefined();
    expect(parseConfig({}, "win32").judgement).toBeUndefined();
  });
});
