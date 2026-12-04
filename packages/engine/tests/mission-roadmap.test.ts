import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/mission/config.js";
import { evaluate } from "../src/mission/evaluate.js";
import {
  evaluateRoadmap,
  parseEvidence,
  weightedScore,
} from "../src/mission/roadmap.js";
import type { MissionSnapshot, Receipt } from "../src/mission/types.js";

function fixture(): MissionSnapshot {
  return JSON.parse(
    readFileSync(
      new URL("./fixtures/mission/healthy.json", import.meta.url),
      "utf8",
    ),
  ) as MissionSnapshot;
}
const receipt: Receipt = {
  commit: "abcdef1",
  item: "core",
  command: "npm test",
  exit: 0,
  resultLine: "Tests passed",
  at: "2026-12-03T11:00:00-06:00",
};
function first(s: MissionSnapshot) {
  return evaluateRoadmap(s)[0]!.items[0]!;
}

describe("mission roadmap evidence", () => {
  it("counts only a commit that is an ancestor on main", () => {
    const s = fixture();
    expect(first(s)).toMatchObject({
      countedProgress: 100,
      resolved: true,
      flags: [],
    });
    s.ancestors.abcdef1 = false;
    expect(first(s)).toMatchObject({ countedProgress: 0, resolved: false });
    expect(first(s).flags.length).toBeGreaterThan(0);
  });
  it("requires strict 7..40 hex commit references before looking up ancestors", () => {
    for (const ref of [
      "abcdef",
      "a".repeat(41),
      "abcdefg",
      "--help",
      "abcdef1/extra",
      "abcdef1 trailing",
      "abcdef1..",
      "abcdef1\n",
    ]) {
      const s = fixture();
      s.roadmap!.milestones[0]!.items[0]!.evidence = `commit:${ref}`;
      s.ancestors[ref] = true;
      expect(first(s).resolved, ref).toBe(false);
    }
    expect(parseEvidence(`commit:${"A".repeat(40)}`)).toEqual({
      kind: "commit",
      ref: "A".repeat(40),
    });
  });
  it("requires a valid positive PR reference and collected merged-main evidence", () => {
    const s = fixture();
    s.roadmap!.milestones[0]!.items[0]!.evidence = "pr:#12@abcdef2";
    s.prs = [
      {
        number: 12,
        requiredChecks: [{ state: "SUCCESS", completedAt: s.observedAt }],
      },
    ];
    expect(first(s).resolved).toBe(false);
    s.ancestors.abcdef2 = true;
    expect(first(s).resolved).toBe(false);
    s.trailers.abcdef2 = ["core"];
    expect(first(s).resolved).toBe(true);
    for (const ref of [
      "0",
      "-1",
      "01",
      "12/path",
      "12..",
      "12abc",
      "https://example.invalid/12",
    ]) {
      s.roadmap!.milestones[0]!.items[0]!.evidence = `pr:${ref}`;
      s.ancestors[`pr:${ref}`] = true;
      expect(first(s).resolved).toBe(false);
    }
  });
  it("requires successful receipt command, resultLine, timestamp and ancestor commit", () => {
    const s = fixture();
    s.roadmap!.milestones[0]!.items[0]!.evidence = "receipt:toy.json";
    s.receipts["toy.json"] = { ...receipt };
    expect(first(s).resolved).toBe(true);
    const invalid: Partial<Receipt>[] = [
      { exit: 1 },
      { command: " " },
      { resultLine: "" },
      { at: "nonsense" },
      { commit: "abcdef" },
    ];
    for (const patch of invalid) {
      s.receipts["toy.json"] = { ...receipt, ...patch };
      expect(first(s).resolved).toBe(false);
    }
    s.receipts["toy.json"] = { ...receipt };
    s.ancestors.abcdef1 = false;
    expect(first(s).resolved).toBe(false);
  });
  it("refuses receipt slashes, traversal, whitespace and inherited names even if a matching receipt exists", () => {
    const s = fixture();
    for (const ref of [
      "../toy.json",
      "dir/toy.json",
      "dir\\toy.json",
      "toy..json",
      ".",
      "toy.json trailing",
      "toy.json\n",
      "__proto__",
      "constructor",
    ]) {
      s.roadmap!.milestones[0]!.items[0]!.evidence = `receipt:${ref}`;
      if (ref !== "__proto__" && ref !== "constructor")
        s.receipts[ref] = { ...receipt };
      expect(first(s).resolved, ref).toBe(false);
    }
  });
  it("flags absent, malformed and unresolved evidence with zero counted progress", () => {
    const s = fixture();
    for (const evidence of [
      undefined,
      "",
      "tests passed",
      "abcdef1",
      "commit:abcdef2",
      "receipt:missing.json",
      "commit:abcdef1;pr:1",
    ]) {
      const item = s.roadmap!.milestones[0]!.items[0]!;
      if (evidence === undefined) delete item.evidence;
      else item.evidence = evidence;
      expect(first(s).countedProgress).toBe(0);
      expect(first(s).flags).not.toEqual([]);
    }
  });
  it("computes weighted milestone and overall scores instead of averaging milestones", () => {
    const s = fixture();
    s.roadmap!.milestones.push({
      id: "m2",
      name: "Heavy",
      target: "2026-12-20",
      items: [
        {
          id: "heavy-toy",
          name: "Heavy toy",
          weight: 6,
          progress: 50,
          evidence: "commit:abcdef1",
        },
      ],
    });
    s.trailers.abcdef1!.push("heavy-toy");
    const board = evaluate(s, defaultConfig(), new Date(s.observedAt));
    expect(board.milestones.map((m) => m.score)).toEqual([75, 50]);
    expect(board.headline.provenShare).toBe(60);
    expect(board.headline.nextMilestone).toEqual({
      name: "First",
      target: "2026-12-10",
    });
    expect(weightedScore([])).toBe(0);
    expect(weightedScore([{ weight: 0, countedProgress: 100 }])).toBe(0);
  });
  it("handles absent roadmap and rejects invalid weights or progress without NaN scores", () => {
    const s = fixture();
    for (const patch of [
      { progress: 101 },
      { progress: -1 },
      { weight: -1 },
      { weight: NaN },
      { progress: Infinity },
    ]) {
      const copy = structuredClone(s);
      Object.assign(copy.roadmap!.milestones[0]!.items[0]!, patch);
      expect(first(copy).countedProgress).toBe(0);
      expect(Number.isFinite(evaluateRoadmap(copy)[0]!.score)).toBe(true);
    }
    s.roadmap = null;
    const board = evaluate(s, defaultConfig(), new Date(s.observedAt));
    expect(board.milestones).toEqual([]);
    expect(board.headline.provenShare).toBe(0);
    expect(board.headline.nextMilestone).toBeNull();
  });
  it("ranks roadmap work by weight times remaining counted progress and preserves observation stamps", () => {
    const s = fixture();
    const items = s.roadmap!.milestones[0]!.items;
    items.push({
      id: "largest",
      name: "Largest",
      weight: 10,
      progress: 90,
      evidence: "commit:abcdef2",
      observedAt: "2026-12-03T09:00:00-06:00",
    });
    const board = evaluate(s, defaultConfig(), new Date(s.observedAt));
    const hints = board.next.filter((v) => v.kind === "roadmap");
    expect(hints[0]!.action).toBe("Advance Largest");
    expect(hints[0]!.observedAt).toBe("2026-12-03T09:00:00-06:00");
    expect(board.milestones[0]!.items[0]!.observedAt).toBe(s.observedAt);
  });
  it("does not let an old commit on main prove an item that it does not name", () => {
    const s = fixture();
    s.trailers.abcdef1 = [];
    expect(first(s)).toMatchObject({ countedProgress: 0, resolved: false });
    expect(first(s).flags).toEqual([
      "commit abcdef1 has no `Roadmap: core` trailer",
    ]);
    s.trailers.abcdef1 = ["another-item"];
    expect(first(s)).toMatchObject({ countedProgress: 0, resolved: false });
    delete (s.trailers as Record<string, unknown>).abcdef1;
    expect(first(s).resolved).toBe(false);
    s.trailers.abcdef1 = ["another-item", "core"];
    expect(first(s).resolved).toBe(true);
  });
  it("says a commit off main is not on main, in a short sentence", () => {
    const s = fixture();
    s.ancestors.abcdef1 = false;
    expect(first(s).flags).toEqual(["commit abcdef1 is not on main"]);
  });
  it("does not let a receipt for another item or an unnamed pr commit prove an item", () => {
    const s = fixture();
    const item = s.roadmap!.milestones[0]!.items[0]!;
    item.evidence = "receipt:toy.json";
    s.receipts["toy.json"] = { ...receipt, item: "next" };
    expect(first(s)).toMatchObject({ countedProgress: 0, resolved: false });
    expect(first(s).flags).toEqual(["receipt toy.json is not for item core"]);
    s.receipts["toy.json"] = { ...receipt, item: undefined };
    expect(first(s).resolved).toBe(false);
    s.receipts["toy.json"] = { ...receipt };
    expect(first(s).resolved).toBe(true);
    item.evidence = "pr:#3@abcdef1";
    s.trailers.abcdef1 = ["next"];
    expect(first(s).resolved).toBe(false);
  });
  it("a receipt naming the item cannot bypass the trailer rule", () => {
    const s = fixture();
    s.roadmap!.milestones[0]!.items[0]!.evidence = "receipt:toy.json";
    s.receipts["toy.json"] = { ...receipt, commit: "1234567" };
    s.ancestors["1234567"] = true;
    s.trailers["1234567"] = ["unrelated"];
    expect(first(s)).toMatchObject({ countedProgress: 0, resolved: false });
    expect(first(s).flags).toEqual([
      "commit 1234567 has no `Roadmap: core` trailer",
    ]);
    s.trailers["1234567"] = ["core"];
    expect(first(s).resolved).toBe(true);
    s.ancestors["1234567"] = false;
    expect(first(s).resolved).toBe(false);
    s.ancestors["1234567"] = true;
    s.unknownCommits = ["1234567"];
    expect(first(s).flags).toEqual(["commit 1234567 is unknown or ambiguous"]);
  });
  it("counts nothing for a missing, malformed or duplicated item id", () => {
    const s = fixture();
    const items = s.roadmap!.milestones[0]!.items;
    items[1]!.id = "core";
    const both = evaluateRoadmap(s)[0]!.items;
    expect(both.map((entry) => entry.resolved)).toEqual([false, false]);
    expect(both[0]!.flags).toEqual(["item id core is used more than once"]);
    items[1]!.id = "next";
    for (const id of ["", "Core", "-core", "has space", "a".repeat(65)]) {
      items[0]!.id = id;
      const flags = evaluateRoadmap(s)[0]!.items[0]!;
      expect(flags.countedProgress, id).toBe(0);
      expect(flags.flags, id).toHaveLength(1);
    }
    delete (items[0] as { id?: string }).id;
    expect(evaluateRoadmap(s)[0]!.items[0]!.flags).toEqual(["item has no id"]);
    items[0]!.id = "a".repeat(64);
    s.trailers.abcdef1 = ["a".repeat(64)];
    expect(evaluateRoadmap(s)[0]!.items[0]!.resolved).toBe(true);
  });
});
