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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collect } from "../src/mission/collectors.js";
import { defaultConfig } from "../src/mission/config.js";
import { evaluate } from "../src/mission/evaluate.js";
import { addAnomaly, recordAnomalies } from "../src/mission/judgement.js";
import type { Anomaly, Collectors } from "../src/mission/types.js";
import { wakeReasons } from "../src/mission/watch.js";

let base: string;
let root: string;
const config = defaultConfig();
const t = (n: number) => new Date(Date.UTC(2026, 11, 3, 12, 0, n));
const NOW = t(59);
const collectors: Collectors = {
  now: () => NOW,
  git: async () => ({ code: 0, stdout: "" }),
  gh: async () => ({ code: 0, stdout: "[]" }),
  processes: async () => [],
  disk: async () => ({ freeBytes: 90, totalBytes: 100 }),
  cpuIdlePercent: async () => 95,
  probeWatcher: async () => null,
};
const lines = async (): Promise<Anomaly[]> =>
  (await readFile(path.join(root, ".graph/mission/anomalies.jsonl"), "utf8"))
    .split("\n")
    .filter(Boolean)
    .map((row) => JSON.parse(row) as Anomaly);
const board = async () =>
  evaluate(await collect(root, config, collectors), config, NOW);

beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "mission-esc-")));
  root = path.join(base, "p");
  await mkdir(path.join(root, ".graph/mission"), { recursive: true });
  for (const name of [
    "jobs",
    "dispositions",
    "decisions",
    "reviews",
    "lessons",
    "anomalies",
    "answers",
    "check-log",
  ])
    await writeFile(path.join(root, ".graph/mission", `${name}.jsonl`), "");
  // With the roadmap read, the owner's debt is known rather than unknown.
  await writeFile(
    path.join(root, ".graph/mission/roadmap.json"),
    JSON.stringify({ updated: "2026-12-03T00:00:00Z", milestones: [] }),
  );
});
afterEach(() => rm(base, { recursive: true, force: true }));

const LINE = (cls: string) =>
  `ANOMALY: Disk fills up on the build machine Next: Free space Class: ${cls}`;

describe("an orchestrator problem first classed needs-owner", () => {
  it("a later orchestrator report is kept as an escalation, and wakes", async () => {
    const first = await recordAnomalies(
      root,
      config,
      t(1),
      LINE("needs-owner"),
    );
    expect(first.stored).toHaveLength(1);
    const second = await recordAnomalies(
      root,
      config,
      t(2),
      LINE("orchestrator"),
    );
    expect(second).toMatchObject({ duplicates: 0 });
    expect(second.stored).toHaveLength(1);
    const [early, late] = await lines();
    expect(late).toMatchObject({ class: "orchestrator", escalates: early!.id });
    // Said again, it is a plain repeat now.
    expect(
      (await recordAnomalies(root, config, t(3), LINE("orchestrator")))
        .duplicates,
    ).toBe(1);

    const b = await board();
    expect(b.owed).toEqual([]); // the earlier one is closed, not owed
    const shown = b.anomalies!.find((a) => a.id === early!.id)!;
    expect(shown).toMatchObject({
      answered: true,
      answer: `superseded by ${late!.id}`,
    });
    expect(b.anomalies!.find((a) => a.id === late!.id)!.answered).toBe(false);
    expect(wakeReasons(b, config).join("\n")).toContain(late!.id);
    expect(b.headline.ownerOwed).toBe(0);
  });

  it("the reverse stays a duplicate: orchestrator recorded, later needs-owner", async () => {
    await recordAnomalies(root, config, t(1), LINE("orchestrator"));
    const again = await recordAnomalies(
      root,
      config,
      t(2),
      LINE("needs-owner"),
    );
    expect(again).toMatchObject({ duplicates: 1, stored: [] });
    expect(await lines()).toHaveLength(1);
  });

  it("the same class stays a duplicate", async () => {
    await recordAnomalies(root, config, t(1), LINE("needs-owner"));
    expect(
      (await recordAnomalies(root, config, t(2), LINE("needs-owner")))
        .duplicates,
    ).toBe(1);
  });

  it("`mission anomaly` escalates the same way", async () => {
    const early = await addAnomaly(root, config, t(1), {
      what: "Disk fills up on the build machine",
      next: "Free space",
      class: "needs-owner",
    });
    const late = await addAnomaly(root, config, t(2), {
      what: "Disk fills up on the build machine",
      next: "Free space",
      class: "orchestrator",
    });
    expect(late.escalates).toBe(early.id);
    const plain = await addAnomaly(root, config, t(3), {
      what: "Something unrelated",
      next: "Look",
      class: "orchestrator",
    });
    expect(plain.escalates).toBeUndefined();
    expect((await board()).owed).toEqual([]);
  });
});
