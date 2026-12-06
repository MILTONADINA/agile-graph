import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  OWNER_CODE_ALPHABET,
  OWNER_CODE_LENGTH,
  OWNER_CODE_TIMEOUT_MS,
  ownerPresence,
  terminalOwnerGateDeps,
  type OwnerGateDeps,
} from "../src/owner-gate.js";

// A terminal the test controls: what was printed, what the person types, and
// the clock. `typed` receives the code that was printed.
function fakeTerminal(
  overrides: Partial<OwnerGateDeps> & {
    typed?: (code: string) => string | null;
    elapsedMs?: number;
    seed?: number;
  } = {},
) {
  const written: string[] = [];
  let clock = 1_000;
  let counter = overrides.seed ?? 0;
  let readCalls = 0;
  const deps: OwnerGateDeps = {
    stdinIsTerminal: true,
    stderrIsTerminal: true,
    env: {},
    writeStderr: (text) => {
      written.push(text);
    },
    readLine: async () => {
      readCalls++;
      clock += overrides.elapsedMs ?? 2_000;
      const code = /: ([A-Z2-9]{6})\nCode: /.exec(written.join(""))?.[1] ?? "";
      return (overrides.typed ?? ((printed) => printed))(code);
    },
    randomInt: (max) => (counter++ * 7 + 3) % max,
    now: () => clock,
    ...Object.fromEntries(
      Object.entries(overrides).filter(
        ([key]) => !["typed", "elapsedMs", "seed"].includes(key),
      ),
    ),
  };
  return { deps, written, reads: () => readCalls };
}

const ACTION = "You are about to approve plan p-1 (planSha256 0123456789ab).";

describe("owner gate", () => {
  it("passes through the terminal channel when the printed code is typed back", async () => {
    const terminal = fakeTerminal();
    expect(await ownerPresence(ACTION, terminal.deps)).toEqual({
      ok: true,
      channel: "owner-gate",
    });
    const printed = terminal.written.join("");
    expect(printed).toContain(ACTION);
    expect(printed).toContain("within 60 seconds");
  });

  it("accepts the code with the line ending a Windows console adds", async () => {
    const terminal = fakeTerminal({ typed: (code) => `${code}\r` });
    expect(await ownerPresence(ACTION, terminal.deps)).toMatchObject({
      ok: true,
    });
  });

  it("refuses with worker when GRAPH_ENGINE_WORKER is set to anything", async () => {
    for (const value of ["1", "0", "false", "x"]) {
      const terminal = fakeTerminal({ env: { GRAPH_ENGINE_WORKER: value } });
      expect(await ownerPresence(ACTION, terminal.deps)).toEqual({
        ok: false,
        reason: "worker",
      });
      expect(terminal.reads()).toBe(0);
      expect(terminal.written).toEqual([]);
    }
  });

  it("does not refuse for an empty GRAPH_ENGINE_WORKER", async () => {
    const terminal = fakeTerminal({ env: { GRAPH_ENGINE_WORKER: "" } });
    expect(await ownerPresence(ACTION, terminal.deps)).toMatchObject({
      ok: true,
    });
  });

  it("refuses with ci when CI is set to a value other than empty, 0 or false", async () => {
    for (const value of ["1", "true", "TRUE", "yes", "github"]) {
      const terminal = fakeTerminal({ env: { CI: value } });
      expect(await ownerPresence(ACTION, terminal.deps)).toEqual({
        ok: false,
        reason: "ci",
      });
      expect(terminal.reads()).toBe(0);
    }
  });

  it("does not refuse for CI=false, CI=FALSE, CI=0 or an empty CI", async () => {
    for (const value of ["false", "FALSE", "0", "", " "]) {
      const terminal = fakeTerminal({ env: { CI: value } });
      expect(await ownerPresence(ACTION, terminal.deps), value).toMatchObject({
        ok: true,
      });
    }
  });

  it("refuses with no-terminal when stdin or stderr is not a terminal", async () => {
    for (const piped of [
      { stdinIsTerminal: false },
      { stderrIsTerminal: false },
      { stdinIsTerminal: false, stderrIsTerminal: false },
    ]) {
      const terminal = fakeTerminal(piped);
      expect(await ownerPresence(ACTION, terminal.deps)).toEqual({
        ok: false,
        reason: "no-terminal",
      });
      expect(terminal.reads()).toBe(0);
      expect(terminal.written).toEqual([]);
    }
  });

  it("checks worker, then ci, then terminal, in that order", async () => {
    const all = fakeTerminal({
      env: { GRAPH_ENGINE_WORKER: "1", CI: "1" },
      stdinIsTerminal: false,
    });
    expect(await ownerPresence(ACTION, all.deps)).toMatchObject({
      reason: "worker",
    });
    const ciAndPiped = fakeTerminal({
      env: { CI: "1" },
      stdinIsTerminal: false,
    });
    expect(await ownerPresence(ACTION, ciAndPiped.deps)).toMatchObject({
      reason: "ci",
    });
  });

  it("refuses with challenge-failed for a wrong code, with one attempt", async () => {
    const terminal = fakeTerminal({
      typed: (code) => (code === "AAAAAA" ? "BBBBBB" : "AAAAAA"),
    });
    expect(await ownerPresence(ACTION, terminal.deps)).toEqual({
      ok: false,
      reason: "challenge-failed",
    });
    expect(terminal.reads()).toBe(1);
  });

  it("refuses a code that differs only in case or has extra characters", async () => {
    for (const typed of [
      (code: string) => code.toLowerCase(),
      (code: string) => `${code}A`,
      (code: string) => ` ${code}`,
      () => "",
    ]) {
      const terminal = fakeTerminal({ typed });
      expect(await ownerPresence(ACTION, terminal.deps)).toEqual({
        ok: false,
        reason: "challenge-failed",
      });
    }
  });

  it("refuses with challenge-timeout when no line arrives or the input ends", async () => {
    const terminal = fakeTerminal({ typed: () => null });
    expect(await ownerPresence(ACTION, terminal.deps)).toEqual({
      ok: false,
      reason: "challenge-timeout",
    });
  });

  it("refuses with challenge-timeout when the right code arrives after 60 seconds", async () => {
    const terminal = fakeTerminal({ elapsedMs: OWNER_CODE_TIMEOUT_MS + 1 });
    expect(await ownerPresence(ACTION, terminal.deps)).toEqual({
      ok: false,
      reason: "challenge-timeout",
    });
  });

  it("asks the line reader for the 60 second limit", async () => {
    const limits: number[] = [];
    const terminal = fakeTerminal();
    const inner = terminal.deps.readLine;
    terminal.deps.readLine = (timeoutMs) => {
      limits.push(timeoutMs);
      return inner(timeoutMs);
    };
    await ownerPresence(ACTION, terminal.deps);
    expect(limits).toEqual([60_000]);
  });

  it("prints a six character code from the unambiguous alphabet", async () => {
    expect(OWNER_CODE_LENGTH).toBe(6);
    expect(OWNER_CODE_ALPHABET).not.toMatch(/[01OIl]/);
    for (let seed = 0; seed < 20; seed++) {
      const terminal = fakeTerminal({ seed });
      await ownerPresence(ACTION, terminal.deps);
      const code = /: ([^\s:]+)\nCode: /.exec(terminal.written.join(""))?.[1];
      expect(code).toMatch(/^[ABCDEFGHJKMNPQRSTUVWXYZ2-9]{6}$/);
    }
  });

  it("generates a different code on each call from the random source", async () => {
    const seen = new Set<string>();
    let state = 12345;
    for (let call = 0; call < 5; call++) {
      const terminal = fakeTerminal({
        randomInt: (max) => {
          state = (state * 1103515245 + 12345) % 2147483648;
          return state % max;
        },
      });
      await ownerPresence(ACTION, terminal.deps);
      seen.add(/: ([A-Z2-9]{6})\nCode: /.exec(terminal.written.join(""))![1]!);
    }
    expect(seen.size).toBe(5);
  });

  it("takes no code from the environment or an argument", async () => {
    const terminal = fakeTerminal({
      env: {
        GRAPH_OWNER_CODE: "AAAAAA",
        GRAPH_ENGINE_OWNER_CODE: "AAAAAA",
      },
      typed: () => "AAAAAA",
    });
    expect(await ownerPresence(ACTION, terminal.deps)).toEqual({
      ok: false,
      reason: "challenge-failed",
    });
  });

  it("prints the code only to the terminal, once", async () => {
    const terminal = fakeTerminal();
    await ownerPresence(ACTION, terminal.deps);
    const code = /: ([A-Z2-9]{6})\nCode: /.exec(terminal.written.join(""))![1]!;
    expect(terminal.written.join("").split(code)).toHaveLength(2);
  });
});

describe("the real terminal's readLine", () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const streams = () => ({
    input: new PassThrough(),
    output: new PassThrough(),
  });

  it("resolves the first line typed and ignores the rest", async () => {
    const terminal = streams();
    const { readLine } = terminalOwnerGateDeps(terminal);
    const pending = readLine(60_000);
    terminal.input.write("ABC234\nsecond line\n");
    expect(await pending).toBe("ABC234");
  });

  it("resolves null when the input ends before a line", async () => {
    const terminal = streams();
    const { readLine } = terminalOwnerGateDeps(terminal);
    const pending = readLine(60_000);
    terminal.input.end();
    expect(await pending).toBeNull();
  });

  it("resolves null when no line arrives within the time", async () => {
    vi.useFakeTimers();
    const terminal = streams();
    const { readLine } = terminalOwnerGateDeps(terminal);
    const pending = readLine(60_000);
    await vi.advanceTimersByTimeAsync(59_999);
    terminal.input.write("late");
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBeNull();
  });
});
