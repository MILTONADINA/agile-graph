import { describe, expect, it } from "vitest";
import {
  overlaps,
  pillWidth,
  routeArrows,
  segmentCrosses,
  type Rect,
} from "./arch-route";

const box = (col: number, band: number): Rect => ({
  x: 20 + col * 220,
  y: band * 150 + 10,
  w: 160,
  h: 70,
});
// Twelve boxes in five bands; columns line up, so a straight vertical arrow
// from one band to a later one would run through the boxes between them.
const layout = new Map<string, Rect>([
  ["a", box(0, 0)],
  ["b", box(2, 0)],
  ["c", box(0, 1)],
  ["d", box(1, 1)],
  ["e", box(3, 1)],
  ["f", box(0, 2)],
  ["g", box(1, 2)],
  ["h", box(3, 2)],
  ["i", box(1, 3)],
  ["j", box(2, 3)],
  ["k", box(0, 4)],
  ["l", box(3, 4)],
]);
const arrows = [
  { from: "a", to: "f", label: "reads" },
  { from: "a", to: "k", label: "long way down" },
  { from: "b", to: "j" },
  { from: "b", to: "l", label: "ships" },
  { from: "c", to: "d", label: "feeds" },
  { from: "e", to: "h" },
  { from: "d", to: "i", label: "asks" },
  { from: "g", to: "j", label: "writes" },
  { from: "h", to: "k", label: "reports" },
  { from: "l", to: "a", label: "back to the top" },
  { from: "f", to: "g" },
  { from: "i", to: "c", label: "up" },
  { from: "k", to: "e", label: "audit" },
];
const bounds = { w: 900, h: 780 };

const straightCrosses = (from: Rect, to: Rect, skip: Rect[]) => {
  const a = { x: from.x + from.w / 2, y: from.y + from.h / 2 };
  const b = { x: to.x + to.w / 2, y: to.y + to.h / 2 };
  return [...layout.values()].some(
    (other) => !skip.includes(other) && segmentCrosses(a, b, other),
  );
};

describe("architecture arrow routing", () => {
  const routes = routeArrows(layout, arrows, bounds);

  it("uses a layout where straight arrows would cross boxes", () => {
    expect(layout.size).toBeGreaterThanOrEqual(12);
    expect(arrows.length).toBe(13);
    const crossing = arrows.filter((arrow) => {
      const from = layout.get(arrow.from)!;
      const to = layout.get(arrow.to)!;
      return straightCrosses(from, to, [from, to]);
    });
    expect(crossing.length).toBeGreaterThanOrEqual(3);
  });

  it("routes every arrow from its source box to its target box", () => {
    expect(routes).toHaveLength(13);
    for (const [index, route] of routes.entries()) {
      const arrow = arrows[index]!;
      expect(route.key).toBe(`${arrow.from}>${arrow.to}`);
      expect(route.points.length).toBeGreaterThanOrEqual(2);
      const touches = (p: { x: number; y: number }, r: Rect) =>
        p.x >= r.x - 0.01 &&
        p.x <= r.x + r.w + 0.01 &&
        p.y >= r.y - 0.01 &&
        p.y <= r.y + r.h + 0.01;
      expect(touches(route.points[0]!, layout.get(arrow.from)!)).toBe(true);
      expect(touches(route.points.at(-1)!, layout.get(arrow.to)!)).toBe(true);
    }
  });

  it("is made only of horizontal and vertical segments", () => {
    for (const route of routes)
      for (let i = 0; i + 1 < route.points.length; i++) {
        const p = route.points[i]!;
        const q = route.points[i + 1]!;
        expect(Math.abs(p.x - q.x) < 0.01 || Math.abs(p.y - q.y) < 0.01).toBe(
          true,
        );
      }
  });

  it("never crosses a box other than the two it joins", () => {
    for (const [index, route] of routes.entries()) {
      const arrow = arrows[index]!;
      const ends = [layout.get(arrow.from)!, layout.get(arrow.to)!];
      for (let i = 0; i + 1 < route.points.length; i++)
        for (const other of layout.values())
          if (!ends.includes(other))
            expect(
              segmentCrosses(route.points[i]!, route.points[i + 1]!, other),
              `${route.key} segment ${i} crosses a box`,
            ).toBe(false);
    }
  });

  it("does not run along the inside of its own two boxes either", () => {
    for (const [index, route] of routes.entries()) {
      const arrow = arrows[index]!;
      const ends = [layout.get(arrow.from)!, layout.get(arrow.to)!];
      // Only the first and the last segment may touch an end box, at its edge.
      for (let i = 1; i + 2 < route.points.length; i++)
        for (const end of ends)
          expect(
            segmentCrosses(route.points[i]!, route.points[i + 1]!, end),
          ).toBe(false);
    }
  });

  it("keeps every route inside the drawing", () => {
    for (const route of routes)
      for (const p of route.points) {
        expect(p.x).toBeGreaterThanOrEqual(0);
        expect(p.y).toBeGreaterThanOrEqual(0);
        expect(p.x).toBeLessThanOrEqual(bounds.w);
        expect(p.y).toBeLessThanOrEqual(bounds.h);
      }
  });

  it("puts each label in a pill on a horizontal segment, clear of boxes and of each other", () => {
    const labelled = routes.filter((route) => route.label);
    expect(labelled).toHaveLength(arrows.filter((a) => a.label).length);
    for (const route of labelled) {
      const pill = route.pill!;
      expect(pill.w).toBeCloseTo(pillWidth(route.label!));
      const midY = pill.y + pill.h / 2;
      const midX = pill.x + pill.w / 2;
      const onSegment = route.points.slice(0, -1).some((p, i) => {
        const q = route.points[i + 1]!;
        return (
          Math.abs(p.y - q.y) < 0.01 &&
          Math.abs(p.y - midY) < 0.01 &&
          midX >= Math.min(p.x, q.x) - 0.01 &&
          midX <= Math.max(p.x, q.x) + 0.01
        );
      });
      expect(
        onSegment,
        `${route.key} label is not on a horizontal segment`,
      ).toBe(true);
      for (const other of layout.values())
        expect(overlaps(pill, other), `${route.key} label covers a box`).toBe(
          false,
        );
    }
    for (let i = 0; i < labelled.length; i++)
      for (let j = i + 1; j < labelled.length; j++)
        expect(overlaps(labelled[i]!.pill!, labelled[j]!.pill!)).toBe(false);
  });

  it("does not stack two arrows on the same line when another way exists", () => {
    const twin = routeArrows(
      new Map([
        ["p", { x: 20, y: 10, w: 160, h: 70 }],
        ["q", { x: 20, y: 300, w: 160, h: 70 }],
      ]),
      [
        { from: "p", to: "q" },
        { from: "p", to: "q" },
      ],
      { w: 400, h: 400 },
    );
    expect(twin[0]!.points).not.toEqual(twin[1]!.points);
  });

  it("skips an arrow to itself or to a box that is missing, and copes with none", () => {
    expect(
      routeArrows(
        layout,
        [
          { from: "a", to: "a" },
          { from: "a", to: "zz" },
        ],
        bounds,
      ),
    ).toEqual([]);
    expect(routeArrows(new Map(), [])).toEqual([]);
  });

  it("is the same every time it is asked", () => {
    expect(routeArrows(layout, arrows, bounds)).toEqual(routes);
  });
});
