import { expect, it } from "vitest";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { ContextDatabase } from "../src/context/database.js";
import { backupDatabase } from "../src/context/maintenance.js";

it("removes the reserved file when the backup fails so a retry can succeed", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "ag-maint-"));
  try {
    const dataDir = path.join(root, "data");
    const out = path.join(root, "out");
    await import("node:fs/promises").then((fs) =>
      Promise.all([fs.mkdir(dataDir), fs.mkdir(out)]),
    );
    const dest = path.join(out, "b.sqlite");
    const failing = {
      backup: async () => {
        throw new Error("disk full");
      },
    } as unknown as ContextDatabase;
    await expect(backupDatabase(failing, "p", dataDir, dest)).rejects.toThrow(
      "disk full",
    );
    expect(await readdir(out)).toEqual([]);
    const ok = {
      backup: async (p: string) => writeFile(p, "x"),
    } as unknown as ContextDatabase;
    const receipt = await backupDatabase(ok, "p", dataDir, dest);
    expect(receipt.bytes).toBe(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
