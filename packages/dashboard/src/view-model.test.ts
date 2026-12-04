import { describe, expect, it } from "vitest";
import type { AccountingGroup, AccountingSummary } from "./types";
import {
  MAP_MIN_SCALE,
  MAP_NODE,
  accountingCost,
  chainOf,
  date,
  dataAge,
  drawerReducer,
  formatMissionHash,
  layoutMap,
  mapFit,
  parseMissionHash,
  rectEdgePoint,
  routeArrows,
} from "./view-model";

const emptyGroup = (): AccountingGroup => ({
  totals: {
    inputTokens: 0,
    outputTokens: 0,
    cachedTokens: 0,
    costUsd: 0,
    estimated: false,
  },
  callCount: 0,
  settledCallCount: 0,
  unresolvedCallCount: 0,
  unknownCostCallCount: 0,
  estimatedCallCount: 0,
  knownCostUsd: 0,
  unresolvedReservedCostUsd: 0,
});
const fixture = (): AccountingSummary => ({
  ...emptyGroup(),
  source: "inference-call-ledger",
  untrackedRunCount: 0,
  planningOnly: {
    ...emptyGroup(),
    savedPlanCallCount: 0,
    unsavedPlanCallCount: 0,
  },
});

describe("ledger usage reporting", () => {
  it("does not present absent measurements as a measured zero", () => {
    expect(accountingCost(null).value).toBe("—");
    expect(accountingCost(fixture())).toMatchObject({
      value: "—",
      detail: "No inference calls recorded",
    });
  });
  it("distinguishes a measured zero, estimated totals, and a partial known subtotal", () => {
    const summary = fixture();
    summary.callCount = 1;
    expect(accountingCost(summary)).toMatchObject({
      label: "Reported total cost",
      value: "$0.0000",
    });
    summary.totals = { ...summary.totals, costUsd: 0.25, estimated: true };
    expect(accountingCost(summary)).toMatchObject({
      label: "Estimated total + reserves",
      value: "$0.2500",
    });
    summary.totals.costUsd = null;
    summary.knownCostUsd = 0.25;
    summary.unknownCostCallCount = 1;
    expect(accountingCost(summary)).toEqual({
      label: "Total cost unknown",
      value: "Unknown",
      detail: "Known subtotal $0.2500; some usage is unreported",
    });
  });
  it("keeps legacy untracked runs unknown even when there are no ledger calls", () => {
    const summary = fixture();
    summary.untrackedRunCount = 1;
    summary.totals.costUsd = null;
    expect(accountingCost(summary).value).toBe("Unknown");
  });
});

describe("date", () => {
  const at = "2026-10-19T21:02:00Z";
  const zoneName = (timeZone: string) =>
    new Intl.DateTimeFormat(undefined, { timeZone, timeZoneName: "short" })
      .formatToParts(new Date(at))
      .find((part) => part.type === "timeZoneName")?.value;
  it("labels the time zone", () => {
    for (const zone of ["UTC", "America/Chicago"]) {
      const label = zoneName(zone);
      expect(label).toBeTruthy();
      expect(date(at, zone).endsWith(label as string)).toBe(true);
    }
  });
  it("shows different local times per zone", () => {
    expect(date(at, "UTC")).not.toBe(date(at, "America/Chicago"));
  });
  it("keeps the fallbacks", () => {
    expect(date()).toBe("Not yet");
    expect(date("garbage")).toBe("garbage");
  });
});

describe("mission hash and drawer state", () => {
  it("round-trips the tab and entity through the hash", () => {
    const hash = formatMissionHash("", "Map", "story:toy-build");
    expect(hash).toBe("#m=Map&e=story%3Atoy-build");
    expect(parseMissionHash(hash)).toEqual({
      tab: "Map",
      entity: "story:toy-build",
    });
    // No chosen tab leaves the hash empty; a chosen Now is kept.
    expect(formatMissionHash("#m=Map", null, null)).toBe("");
    expect(formatMissionHash("#m=Map", "Now", null)).toBe("#m=Now");
    expect(parseMissionHash("#m=Nowhere")).toEqual({ tab: null, entity: null });
  });

  it("never writes the token back and keeps other parameters", () => {
    const hash = formatMissionHash("#token=secret&x=1", "Team", "job:j");
    expect(hash).not.toContain("secret");
    expect(hash).not.toContain("token");
    expect(hash).toContain("x=1");
    expect(formatMissionHash("#token=secret", null, null)).toBe("");
    expect(formatMissionHash("#token=secret", "Now", null)).toBe("#m=Now");
  });

  it("pushes, pops and closes the back stack", () => {
    let stack = drawerReducer([], { type: "open", key: "a" });
    stack = drawerReducer(stack, { type: "push", key: "b" });
    stack = drawerReducer(stack, { type: "push", key: "b" });
    expect(stack).toEqual(["a", "b"]);
    expect(drawerReducer(stack, { type: "back" })).toEqual(["a"]);
    expect(drawerReducer(stack, { type: "open", key: "c" })).toEqual(["c"]);
    expect(drawerReducer(stack, { type: "close" })).toEqual([]);
    expect(drawerReducer([], { type: "back" })).toEqual([]);
  });
});

describe("mission map layout", () => {
  const nodes = [
    { id: "job:j1", type: "job" as const },
    { id: "job:j2", type: "job" as const },
    { id: "story:s1", type: "story" as const },
    { id: "story:s2", type: "story" as const },
    { id: "item:i1", type: "item" as const },
    { id: "item:i2", type: "item" as const },
    { id: "milestone:m", type: "milestone" as const },
    { id: "release:r", type: "release" as const },
  ];
  const edges = [
    { from: "job:j1", to: "story:s2", live: true },
    { from: "job:j2", to: "story:s1", live: false },
    { from: "story:s1", to: "item:i2", live: false },
    { from: "story:s2", to: "item:i1", live: false },
    { from: "item:i1", to: "milestone:m", live: false },
    { from: "item:i2", to: "milestone:m", live: false },
    { from: "milestone:m", to: "release:r", live: false },
  ];

  it("puts each type in its own column, left to right", () => {
    const { nodes: placed } = layoutMap(nodes, edges);
    const x = (id: string) => placed.find((p) => p.node.id === id)!.x;
    expect(x("job:j1")).toBeLessThan(x("story:s1"));
    expect(x("story:s1")).toBeLessThan(x("item:i1"));
    expect(x("item:i1")).toBeLessThan(x("milestone:m"));
    expect(x("milestone:m")).toBeLessThan(x("release:r"));
    expect(x("job:j1")).toBe(x("job:j2"));
  });

  it("orders a column by the mean position of its neighbours", () => {
    const { nodes: placed } = layoutMap(nodes, edges);
    const y = (id: string) => placed.find((p) => p.node.id === id)!.y;
    expect(y("story:s2")).toBeLessThan(y("story:s1"));
    expect(y("job:j1")).toBeLessThan(y("job:j2"));
  });

  it("never overlaps two nodes and is deterministic", () => {
    const first = layoutMap(nodes, edges);
    expect(layoutMap(nodes, edges)).toEqual(first);
    const many = Array.from({ length: 150 }, (_, i) => ({
      id: `story:bulk${i}`,
      type: "story" as const,
    }));
    const big = layoutMap([...nodes, ...many], edges);
    const boxes = big.nodes;
    for (let a = 0; a < boxes.length; a++)
      for (let b = a + 1; b < boxes.length; b++) {
        const p = boxes[a]!;
        const q = boxes[b]!;
        const apart =
          p.x + p.w <= q.x ||
          q.x + q.w <= p.x ||
          p.y + p.h <= q.y ||
          q.y + q.h <= p.y;
        expect(apart).toBe(true);
      }
    expect(big.height).toBeGreaterThan(150 * MAP_NODE.h);
    expect(first.edges).toHaveLength(7);
    expect(first.edges[0]!.path).toMatch(/^M[\d.]+ [\d.]+C/);
    expect(first.edges[0]!.live).toBe(true);
  });

  it("drops edges to missing nodes and closes empty columns", () => {
    const layout = layoutMap(
      nodes.filter((n) => n.type !== "job"),
      edges,
    );
    expect(layout.edges.map((e) => e.from)).not.toContain("job:j1");
    expect(Math.min(...layout.nodes.map((p) => p.x))).toBe(MAP_NODE.pad);
  });

  it("finds the whole chain of a node, up and down", () => {
    expect([...chainOf("item:i1", edges)].sort()).toEqual(
      ["item:i1", "job:j1", "story:s2", "milestone:m", "release:r"].sort(),
    );
    expect([...chainOf("job:j2", edges)]).toContain("release:r");
    expect(chainOf("lonely", edges)).toEqual(new Set(["lonely"]));
  });

  it("clips an arrow to the edge of a box", () => {
    const rect = { x: 0, y: 0, w: 100, h: 40 };
    expect(rectEdgePoint(rect, { x: 300, y: 20 })).toEqual({ x: 100, y: 20 });
    expect(rectEdgePoint(rect, { x: 50, y: 200 })).toEqual({ x: 50, y: 40 });
    expect(rectEdgePoint(rect, { x: 50, y: 20 })).toEqual({ x: 50, y: 20 });
  });

  it("reports the oldest data source and the ones not reading", () => {
    const now = Date.parse("2026-12-03T18:00:00-06:00");
    expect(
      dataAge(
        [
          { id: "git", observedAt: "2026-12-03T17:50:00-06:00", ok: true },
          { id: "gh", observedAt: "2026-12-03T16:00:00-06:00", ok: false },
        ],
        now,
      ),
    ).toEqual({ oldest: "2 h ago", failing: ["gh"] });
    expect(dataAge([], now)).toEqual({ oldest: null, failing: [] });
  });
});

describe("map fit", () => {
  it("fits to the viewport width but never below a readable label size", () => {
    const wide = mapFit({ w: 2000, h: 700 }, { width: 1000, height: 300 });
    expect(wide.k).toBe(1.2);
    expect(wide.y).toBeGreaterThan(0);
    const narrow = mapFit({ w: 600, h: 700 }, { width: 1400, height: 2000 });
    expect(narrow.k).toBe(MAP_MIN_SCALE);
    expect(13 * narrow.k).toBeGreaterThanOrEqual(12);
    expect(narrow.x).toBe(0);
    expect(narrow.y).toBe(0);
    expect(
      mapFit({ w: 900, h: 500 }, { width: 900, height: 400 }).k,
    ).toBeCloseTo(1);
  });
});

describe("architecture arrows", () => {
  const rect = (x: number, y: number, w = 200, h = 70) => ({ x, y, w, h });
  const bands = [
    rect(0, 0, 900, 120),
    rect(0, 160, 900, 120),
    rect(0, 320, 900, 120),
  ];
  const boxes = new Map([
    ["a", { rect: rect(20, 30), band: 0 }],
    ["b", { rect: rect(300, 30), band: 0 }],
    ["c", { rect: rect(100, 190), band: 1 }],
    ["d", { rect: rect(500, 190), band: 1 }],
    ["e", { rect: rect(300, 350), band: 2 }],
  ]);

  it("goes down from the source, across the gap, down into the target", () => {
    const [route] = routeArrows(boxes, bands, [{ from: "a", to: "c" }]);
    const p = route!.points;
    expect(p[0]).toEqual({ x: 120, y: 100 });
    expect(p[p.length - 1]).toEqual({ x: 200, y: 190 });
    expect(p[1]!.y).toBeGreaterThan(120);
    expect(p[1]!.y).toBeLessThan(160);
    expect(p[1]!.y).toBe(p[2]!.y);
  });

  it("goes up from a lower source into a higher target's bottom edge", () => {
    const [route] = routeArrows(boxes, bands, [{ from: "e", to: "c" }]);
    const p = route!.points;
    expect(p[0]).toEqual({ x: 400, y: 350 });
    expect(p[p.length - 1]).toEqual({ x: 200, y: 260 });
    expect(p[1]!.y).toBeGreaterThan(280);
    expect(p[1]!.y).toBeLessThan(320);
  });

  it("runs arrows inside one band from box side to box side", () => {
    const [route] = routeArrows(boxes, bands, [{ from: "a", to: "b" }]);
    expect(route!.points).toEqual([
      { x: 220, y: 65 },
      { x: 300, y: 65 },
    ]);
    const [back] = routeArrows(boxes, bands, [{ from: "d", to: "c" }]);
    expect(back!.points[0]).toEqual({ x: 500, y: 225 });
    expect(back!.points.at(-1)).toEqual({ x: 300, y: 225 });
  });

  it("takes a labelled arrow between close neighbours over the top of the band", () => {
    const close = new Map([
      ["p", { rect: rect(20, 40), band: 0 }],
      ["q", { rect: rect(240, 40), band: 0 }],
    ]);
    const [route] = routeArrows(close, bands, [
      { from: "p", to: "q", label: "a long label here" },
    ]);
    const pts = route!.points;
    expect(pts[0]).toEqual({ x: 120, y: 40 });
    expect(pts.at(-1)).toEqual({ x: 340, y: 40 });
    expect(pts[1]!.y).toBeLessThan(40);
    expect(route!.pill!.y + route!.pill!.h).toBeLessThanOrEqual(40);
  });

  it("puts labels in pills that do not overlap, and spreads shared gaps", () => {
    const routes = routeArrows(boxes, bands, [
      { from: "a", to: "c", label: "reads the thing" },
      { from: "b", to: "c", label: "writes the other" },
      { from: "a", to: "d", label: "notifies" },
    ]);
    const pills = routes.map((r) => r.pill!);
    for (let i = 0; i < pills.length; i++)
      for (let j = i + 1; j < pills.length; j++) {
        const a = pills[i]!;
        const b = pills[j]!;
        const apart =
          a.x + a.w <= b.x ||
          b.x + b.w <= a.x ||
          a.y + a.h <= b.y ||
          b.y + b.h <= a.y;
        expect(apart).toBe(true);
      }
    const gapYs = routes.map((r) => r.points[1]!.y);
    expect(new Set(gapYs).size).toBe(3);
  });

  it("skips arrows to a box that is missing", () => {
    expect(routeArrows(boxes, bands, [{ from: "a", to: "zz" }])).toEqual([]);
  });
});
