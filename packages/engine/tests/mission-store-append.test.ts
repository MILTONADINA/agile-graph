import { constants } from "node:fs";
import {
  link,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Runs once, just before the append's write handle is opened, so a test can
// change the tree between the path checks and the open.
const beforeWriteOpen: { run?: () => Promise<void> } = {};

vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...real,
    open: async (...args: Parameters<typeof real.open>) => {
      const flags = args[1];
      if (
        typeof flags === "number" &&
        (flags & constants.O_APPEND) !== 0 &&
        beforeWriteOpen.run
      ) {
        const run = beforeWriteOpen.run;
        beforeWriteOpen.run = undefined;
        await run();
      }
      return real.open(...args);
    },
  };
});

const { append } = await import("../src/mission/store.js");

let base: string;
let root: string;
let outside: string;

beforeEach(async () => {
  base = await mkdtemp(path.join(tmpdir(), "mission-store-"));
  root = path.join(base, "project");
  outside = path.join(base, "outside");
  await mkdir(path.join(root, ".graph", "mission"), { recursive: true });
  await mkdir(outside);
});

afterEach(async () => {
  beforeWriteOpen.run = undefined;
  await rm(base, { recursive: true, force: true });
});

describe("mission log append", () => {
  it("refuses a log that is hard-linked to another file", async () => {
    const other = path.join(outside, "notes.txt");
    await writeFile(other, "unchanged\n");
    await link(other, path.join(root, ".graph", "mission", "answers.jsonl"));
    await expect(
      append(root, ".graph/mission/answers.jsonl", () => ({ note: "x" })),
    ).rejects.toThrow(/link/i);
    expect(await readFile(other, "utf8")).toBe("unchanged\n");
  });

  it("writes nothing when a parent directory changes before the open", async () => {
    const mission = path.join(root, ".graph", "mission");
    await writeFile(path.join(mission, "lessons.jsonl"), "");
    await writeFile(path.join(outside, "lessons.jsonl"), "");
    beforeWriteOpen.run = async () => {
      await rename(mission, path.join(root, ".graph", "moved"));
      await symlink(outside, mission);
    };
    await expect(
      append(root, ".graph/mission/lessons.jsonl", () => ({ n: 1 })),
    ).rejects.toThrow();
    expect(await readFile(path.join(outside, "lessons.jsonl"), "utf8")).toBe(
      "",
    );
  });

  it("still appends to an ordinary log", async () => {
    await append(root, ".graph/mission/lessons.jsonl", () => ({ n: 1 }));
    await append(root, ".graph/mission/lessons.jsonl", () => ({ n: 2 }));
    expect(
      await readFile(path.join(root, ".graph/mission/lessons.jsonl"), "utf8"),
    ).toBe('{"n":1}\n{"n":2}\n');
  });
});
