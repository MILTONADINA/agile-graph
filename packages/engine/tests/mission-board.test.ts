import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { cachedBoard, loadBoard } from "../src/mission/board.js";
import type { MissionBoard } from "../src/mission/types.js";

const board = (observedAt: string) => ({ observedAt }) as MissionBoard;

describe("cached mission board", () => {
  it("shares one read within the interval and reads again after it", async () => {
    let now = 0;
    let reads = 0;
    const read = cachedBoard(
      "/toy",
      10_000,
      async () => board(`read-${++reads}`),
      () => now,
    );
    expect((await read()).observedAt).toBe("read-1");
    now = 9_999;
    expect((await read()).observedAt).toBe("read-1");
    now = 10_000;
    expect((await read()).observedAt).toBe("read-2");
    expect(reads).toBe(2);
  });

  it("keeps one read in flight when it is slower than the interval", async () => {
    let now = 0;
    let reads = 0;
    let finish!: (value: MissionBoard) => void;
    const read = cachedBoard(
      "/toy",
      10,
      () => {
        reads++;
        return new Promise<MissionBoard>((resolve) => (finish = resolve));
      },
      () => now,
    );
    const first = read();
    for (const at of [5, 50, 500, 5_000]) {
      now = at;
      expect(read()).toBe(first);
    }
    expect(reads).toBe(1);
    now = 6_000;
    finish(board("slow"));
    expect((await first).observedAt).toBe("slow");
    // The interval runs from when the read settled, not from when it began.
    now = 6_009;
    expect((await read()).observedAt).toBe("slow");
    expect(reads).toBe(1);
    now = 6_010;
    void read();
    expect(reads).toBe(2);
    finish(board("second"));
  });

  it("does not keep a failed read", async () => {
    let reads = 0;
    const read = cachedBoard(
      "/toy",
      10_000,
      async () => {
        if (++reads === 1) throw new Error("evidence unreadable");
        return board("read-2");
      },
      () => 0,
    );
    await expect(read()).rejects.toThrow("evidence unreadable");
    expect((await read()).observedAt).toBe("read-2");
  });
});

describe("mission board evidence paths", () => {
  const roadmap = JSON.stringify({
    updated: "2027-01-01T10:00:00+00:00",
    milestones: [
      {
        id: "m1",
        name: "Toy milestone",
        target: "2027-02-01",
        items: [{ name: "Toy item", weight: 1, progress: 0 }],
      },
    ],
  });

  it("reads a project whose root is reached through a symlink", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "mission-root-"));
    try {
      const real = path.join(base, "real");
      await mkdir(path.join(real, ".graph/mission"), { recursive: true });
      await writeFile(path.join(real, ".graph/mission/roadmap.json"), roadmap);
      const linked = path.join(base, "linked");
      await symlink(real, linked);
      const board = await loadBoard(linked);
      expect(board.milestones.map((milestone) => milestone.name)).toEqual([
        "Toy milestone",
      ]);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });

  it("refuses an evidence file that is a symlink below the root", async () => {
    const base = await mkdtemp(path.join(os.tmpdir(), "mission-link-"));
    try {
      const root = path.join(base, "project");
      await mkdir(path.join(root, ".graph/mission"), { recursive: true });
      const outside = path.join(base, "outside.json");
      await writeFile(outside, roadmap);
      await symlink(outside, path.join(root, ".graph/mission/roadmap.json"));
      const board = await loadBoard(root);
      expect(board.milestones).toEqual([]);
      expect(board.errors.join(" ")).toMatch(/symlink/i);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  });
});
