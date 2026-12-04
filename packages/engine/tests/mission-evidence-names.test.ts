import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { safeRead } from "../src/mission/collectors.js";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "mission-names-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("evidence reads refuse the names that log writes refuse", () => {
  it.each([
    [".git", "config"],
    ["keys", "id_ed25519"],
    ["conf", ".npmrc"],
    ["conf", "providers.json"],
    ["conf", "tokens.json"],
    [".ssh", "known_hosts"],
  ])("refuses %s/%s without opening it", async (dir, name) => {
    await mkdir(path.join(root, dir), { recursive: true });
    await writeFile(path.join(root, dir, name), "{}\n");
    await expect(safeRead(root, `${dir}/${name}`)).rejects.toThrow(
      "Unsafe or secret mission evidence path",
    );
  });

  it("still reads an ordinary evidence file", async () => {
    await mkdir(path.join(root, ".graph/mission"), { recursive: true });
    await writeFile(path.join(root, ".graph/mission/roadmap.json"), "{}\n");
    await expect(safeRead(root, ".graph/mission/roadmap.json")).resolves.toBe(
      "{}\n",
    );
  });
});
