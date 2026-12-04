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
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerMissionCommands } from "../src/mission/cli.js";
import type { Collectors } from "../src/mission/types.js";

const now = new Date("2026-12-03T12:00:00-06:00");
const collectors: Collectors = {
  now: () => now,
  git: async () => ({ code: 0, stdout: "" }),
  gh: async () => ({ code: 0, stdout: "[]" }),
  processes: async () => [],
  disk: async () => ({ freeBytes: 90, totalBytes: 100 }),
  cpuIdlePercent: async () => 95,
  probeWatcher: async () => null,
};
let base: string;
let root: string;
let errors = "";

async function cli(...args: string[]): Promise<number> {
  const program = new Command().exitOverride();
  registerMissionCommands(program, collectors, async () => undefined);
  process.exitCode = 0;
  const write = process.stderr.write.bind(process.stderr);
  errors = "";
  process.stderr.write = ((chunk: string | Uint8Array) => {
    errors += String(chunk);
    return true;
  }) as typeof process.stderr.write;
  try {
    await program.parseAsync(["mission", ...args, "--root", root], {
      from: "user",
    });
  } finally {
    process.stderr.write = write;
  }
  const code = process.exitCode ?? 0;
  process.exitCode = 0;
  return code;
}
const job = (id: string, verdict: string) => ({
  id,
  label: "l",
  engine: "e",
  provider: "p",
  model: "m",
  state: "done",
  verdict,
  started: "2026-12-03T11:00:00-06:00",
});
const dispositions = async () =>
  (
    await readFile(
      path.join(root, ".graph/mission/dispositions.jsonl"),
      "utf8",
    ).catch(() => "")
  )
    .split("\n")
    .filter(Boolean);

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "mission-accept-")));
  root = path.join(base, "p");
  await mkdir(path.join(root, ".graph/mission"), { recursive: true });
  await writeFile(
    path.join(root, ".graph/mission/jobs.jsonl"),
    [job("clean", "CLEAN"), job("rejected", "REJECT")]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
  );
});
afterEach(() => rm(base, { recursive: true, force: true }));

describe("ACCEPT follows the job's audit verdict", () => {
  it("refuses ACCEPT for a job whose newest audit verdict is REJECT", async () => {
    expect(
      await cli("disposition", "rejected", "ACCEPT", "--evidence", "e"),
    ).toBe(2);
    expect(errors).toMatch(/REJECT/);
    expect(await dispositions()).toEqual([]);
  });
  it("still records FIX for a rejected job and ACCEPT for a clean one", async () => {
    expect(await cli("disposition", "rejected", "FIX", "--evidence", "e")).toBe(
      0,
    );
    expect(await cli("disposition", "clean", "ACCEPT", "--evidence", "e")).toBe(
      0,
    );
    expect(await dispositions()).toHaveLength(2);
  });
});
