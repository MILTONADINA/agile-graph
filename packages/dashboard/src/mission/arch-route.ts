/**
 * Orthogonal arrow routing for the architecture map.
 *
 * Every arrow is a polyline of horizontal and vertical segments that runs
 * through the gaps between boxes and never through a box other than the two
 * it joins. The route is searched on a grid whose lines are the corridors
 * around the boxes (one just outside each edge, one midway across each gap),
 * with a small cost for each bend and for sharing a line with an earlier
 * arrow. A label sits in a pill centred on a horizontal segment, clear of
 * every box and of every other pill.
 */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface Point {
  x: number;
  y: number;
}
export interface RoutedArrow {
  key: string;
  points: Point[];
  label?: string;
  pill?: Rect;
}

/** Length of the stub between a box edge and the first corridor line. */
export const STUB = 10;
export const PILL_H = 18;
export const pillWidth = (label: string): number => label.length * 6.4 + 14;

const EPS = 0.01;
const BEND = 18;
const FRACTIONS = [0.5, 0.25, 0.75];
const DIRS: Point[] = [
  { x: 1, y: 0 },
  { x: -1, y: 0 },
  { x: 0, y: 1 },
  { x: 0, y: -1 },
];
const opposite = (dir: number) => dir ^ 1;

interface Candidate {
  box: string;
  side: number;
  fraction: number;
  attach: Point;
  node: Point;
  /** Direction pointing away from the box. */
  out: number;
}

const candidatesOf = (id: string, r: Rect): Candidate[] =>
  FRACTIONS.flatMap((f) => [
    {
      box: id,
      side: 0,
      fraction: f,
      attach: { x: r.x + r.w, y: r.y + r.h * f },
      node: { x: r.x + r.w + STUB, y: r.y + r.h * f },
      out: 0,
    },
    {
      box: id,
      side: 1,
      fraction: f,
      attach: { x: r.x, y: r.y + r.h * f },
      node: { x: r.x - STUB, y: r.y + r.h * f },
      out: 1,
    },
    {
      box: id,
      side: 2,
      fraction: f,
      attach: { x: r.x + r.w * f, y: r.y + r.h },
      node: { x: r.x + r.w * f, y: r.y + r.h + STUB },
      out: 2,
    },
    {
      box: id,
      side: 3,
      fraction: f,
      attach: { x: r.x + r.w * f, y: r.y },
      node: { x: r.x + r.w * f, y: r.y - STUB },
      out: 3,
    },
  ]);

const round = (value: number) => Math.round(value * 100) / 100;

/** The lines of the grid: just outside each box edge, at each attach point, and midway across each gap. */
function corridors(
  edges: number[][],
  extra: number[],
  limit: number | undefined,
): number[] {
  const set = new Set<number>(extra.map(round));
  const sorted = [...new Set(edges.flat().map(round))].sort((a, b) => a - b);
  for (let i = 0; i + 1 < sorted.length; i++)
    if (sorted[i + 1]! - sorted[i]! > 2 * STUB + 2)
      set.add(round((sorted[i]! + sorted[i + 1]!) / 2));
  return [...set]
    .filter((v) => limit === undefined || (v >= 1 && v <= limit - 1))
    .sort((a, b) => a - b);
}

class Heap {
  private cost: number[] = [];
  private item: number[] = [];
  get size() {
    return this.cost.length;
  }
  push(cost: number, item: number) {
    let i = this.cost.length;
    this.cost.push(cost);
    this.item.push(item);
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.cost[parent]! <= this.cost[i]!) break;
      this.swap(i, parent);
      i = parent;
    }
  }
  pop(): { cost: number; item: number } {
    const top = { cost: this.cost[0]!, item: this.item[0]! };
    const lastCost = this.cost.pop()!;
    const lastItem = this.item.pop()!;
    if (this.cost.length > 0) {
      this.cost[0] = lastCost;
      this.item[0] = lastItem;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < this.cost.length && this.cost[l]! < this.cost[m]!) m = l;
        if (r < this.cost.length && this.cost[r]! < this.cost[m]!) m = r;
        if (m === i) break;
        this.swap(i, m);
        i = m;
      }
    }
    return top;
  }
  private swap(a: number, b: number) {
    [this.cost[a], this.cost[b]] = [this.cost[b]!, this.cost[a]!];
    [this.item[a], this.item[b]] = [this.item[b]!, this.item[a]!];
  }
}

const inside = (r: Rect, x: number, y: number) =>
  x > r.x + EPS && x < r.x + r.w - EPS && y > r.y + EPS && y < r.y + r.h - EPS;

/** True when the rectangles share area (touching edges do not count). */
export const overlaps = (a: Rect, b: Rect): boolean =>
  a.x < b.x + b.w - EPS &&
  b.x < a.x + a.w - EPS &&
  a.y < b.y + b.h - EPS &&
  b.y < a.y + a.h - EPS;

/** True when an axis-aligned segment passes through the inside of a rectangle. */
export function segmentCrosses(a: Point, b: Point, r: Rect): boolean {
  const x0 = Math.min(a.x, b.x);
  const x1 = Math.max(a.x, b.x);
  const y0 = Math.min(a.y, b.y);
  const y1 = Math.max(a.y, b.y);
  return (
    x0 < r.x + r.w - EPS &&
    x1 > r.x + EPS &&
    y0 < r.y + r.h - EPS &&
    y1 > r.y + EPS
  );
}

/** Drops repeated points and the middle point of a straight run. */
function simplify(points: Point[]): Point[] {
  const out: Point[] = [];
  for (const p of points) {
    const last = out[out.length - 1];
    if (last && Math.abs(last.x - p.x) < EPS && Math.abs(last.y - p.y) < EPS)
      continue;
    out.push(p);
    while (out.length >= 3) {
      const [a, b, c] = out.slice(-3) as [Point, Point, Point];
      const straight =
        (Math.abs(a.x - b.x) < EPS && Math.abs(b.x - c.x) < EPS) ||
        (Math.abs(a.y - b.y) < EPS && Math.abs(b.y - c.y) < EPS);
      if (!straight) break;
      out.splice(out.length - 2, 1);
    }
  }
  return out;
}

/** Where the label's pill goes on a route, or null when nowhere is clear. */
export function placePill(
  points: Point[],
  label: string,
  obstacles: Rect[],
  placed: Rect[],
): Rect | null {
  const w = pillWidth(label);
  const clear = (pill: Rect) =>
    !obstacles.some((box) => overlaps(pill, box)) &&
    !placed.some((other) => overlaps(pill, other));
  const segments = points
    .slice(0, -1)
    .map((p, i) => ({ p, q: points[i + 1]! }))
    .filter(({ p, q }) => Math.abs(p.y - q.y) < EPS);
  segments.sort((a, b) => Math.abs(b.q.x - b.p.x) - Math.abs(a.q.x - a.p.x));
  // First choice: inside a segment long enough for the pill, nearest its
  // middle. Second: centred on a shorter segment, still clear of every box.
  for (const roomy of [true, false])
    for (const { p, q } of segments) {
      const lo = Math.min(p.x, q.x);
      const hi = Math.max(p.x, q.x);
      const room = hi - lo - w;
      if (roomy && room < 0) continue;
      const mid = (lo + hi) / 2;
      const offsets = [0];
      if (roomy) for (let d = 6; d <= room / 2; d += 6) offsets.push(d, -d);
      for (const d of offsets) {
        const pill = { x: mid + d - w / 2, y: p.y - PILL_H / 2, w, h: PILL_H };
        if (clear(pill)) return pill;
      }
    }
  return null;
}

/**
 * Routes every arrow. `boxes` are the rectangles of the boxes (in the
 * arrows' own coordinate space); `bounds` keeps the corridors inside the
 * drawing.
 */
export function routeArrows(
  boxes: Map<string, Rect>,
  arrows: { from: string; to: string; label?: string }[],
  bounds?: { w: number; h: number },
): RoutedArrow[] {
  const entries = [...boxes.entries()];
  const rects = entries.map(([, r]) => r);
  const all = entries.flatMap(([id, r]) => candidatesOf(id, r));
  const X = corridors(
    rects.map((r) => [r.x, r.x + r.w]),
    all.map((c) => c.node.x),
    bounds?.w,
  );
  const Y = corridors(
    rects.map((r) => [r.y, r.y + r.h]),
    all.map((c) => c.node.y),
    bounds?.h,
  );
  const nx = X.length;
  const ny = Y.length;
  const xi = new Map(X.map((v, i) => [v, i]));
  const yi = new Map(Y.map((v, i) => [v, i]));
  const at = (i: number, j: number) => j * nx + i;
  const blocked = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++)
    for (let i = 0; i < nx; i++)
      if (rects.some((r) => inside(r, X[i]!, Y[j]!))) blocked[at(i, j)] = 1;
  const free = new Map<number, boolean>();
  const edgeFree = (i: number, j: number, k: number, l: number): boolean => {
    if (k < 0 || l < 0 || k >= nx || l >= ny) return false;
    const key = at(i, j) * nx * ny + at(k, l);
    const known = free.get(key);
    if (known !== undefined) return known;
    const ok =
      !blocked[at(k, l)] &&
      !blocked[at(i, j)] &&
      !rects.some((r) =>
        segmentCrosses({ x: X[i]!, y: Y[j]! }, { x: X[k]!, y: Y[l]! }, r),
      );
    free.set(key, ok);
    return ok;
  };
  const used = new Map<string, number>();
  const attachUsed = new Map<string, number>();
  const lineKey = (a: number, b: number) => (a < b ? `${a}:${b}` : `${b}:${a}`);
  const attachKey = (c: Candidate) => `${c.box}:${c.side}:${c.fraction}`;
  const attachCost = (c: Candidate) => 30 * (attachUsed.get(attachKey(c)) ?? 0);
  const stateOf = (n: number, dir: number) => n * 4 + dir;
  const gridNode = (c: Candidate) =>
    xi.has(round(c.node.x)) && yi.has(round(c.node.y))
      ? at(xi.get(round(c.node.x))!, yi.get(round(c.node.y))!)
      : -1;
  const stepCost = (n: number, k: number, nd: number, dir: number) => {
    const i = n % nx;
    const j = (n - i) / nx;
    const length =
      Math.abs(X[k % nx]! - X[i]!) + Math.abs(Y[(k - (k % nx)) / nx]! - Y[j]!);
    return (
      length * (1 + 2 * (used.get(lineKey(n, k)) ?? 0)) +
      (nd === dir ? 0 : BEND)
    );
  };
  const neighbour = (n: number, nd: number): number => {
    const i = n % nx;
    const j = (n - i) / nx;
    const k = i + DIRS[nd]!.x;
    const l = j + DIRS[nd]!.y;
    return edgeFree(i, j, k, l) ? at(k, l) : -1;
  };
  const usable = arrows.filter(
    (arrow) =>
      arrow.from !== arrow.to && boxes.has(arrow.from) && boxes.has(arrow.to),
  );
  const pills: Rect[] = [];

  return usable.map((arrow) => {
    const key = `${arrow.from}>${arrow.to}`;
    const size = nx * ny * 4;
    const starts = all.filter(
      (c) => c.box === arrow.from && gridNode(c) >= 0 && !blocked[gridNode(c)]!,
    );
    const ends = all.filter(
      (c) => c.box === arrow.to && gridNode(c) >= 0 && !blocked[gridNode(c)]!,
    );
    // Forward search: the cheapest way to arrive at each (node, direction).
    const dist = new Float64Array(size).fill(Infinity);
    const prev = new Int32Array(size).fill(-1);
    const startOf = new Map<number, Candidate>();
    const forward = new Heap();
    for (const c of starts) {
      const s = stateOf(gridNode(c), c.out);
      const cost = STUB + attachCost(c);
      if (cost < dist[s]!) {
        dist[s] = cost;
        startOf.set(s, c);
        forward.push(cost, s);
      }
    }
    while (forward.size > 0) {
      const { cost, item: state } = forward.pop();
      if (cost > dist[state]! + EPS) continue;
      const dir = state & 3;
      const n = state >> 2;
      for (let nd = 0; nd < 4; nd++) {
        if (nd === opposite(dir)) continue;
        const k = neighbour(n, nd);
        if (k < 0) continue;
        const next = stateOf(k, nd);
        const total = cost + stepCost(n, k, nd, dir);
        if (total < dist[next]!) {
          dist[next] = total;
          prev[next] = state;
          forward.push(total, next);
        }
      }
    }
    // Backward search: the cheapest way to finish from each (node, direction).
    const togo = new Float64Array(size).fill(Infinity);
    const onward = new Int32Array(size).fill(-1);
    const endOf = new Map<number, Candidate>();
    const backward = new Heap();
    for (const c of ends)
      for (let dir = 0; dir < 4; dir++) {
        if (dir === c.out) continue;
        const s = stateOf(gridNode(c), dir);
        const cost =
          STUB + attachCost(c) + (dir === opposite(c.out) ? 0 : BEND);
        if (cost < togo[s]!) {
          togo[s] = cost;
          endOf.set(s, c);
          backward.push(cost, s);
        }
      }
    while (backward.size > 0) {
      const { cost, item: state } = backward.pop();
      if (cost > togo[state]! + EPS) continue;
      const nd = state & 3;
      const k = state >> 2;
      const from = neighbour(k, opposite(nd));
      if (from < 0) continue;
      for (let dir = 0; dir < 4; dir++) {
        if (nd === opposite(dir)) continue;
        const before = stateOf(from, dir);
        const total = cost + stepCost(from, k, nd, dir);
        if (total < togo[before]!) {
          togo[before] = total;
          onward[before] = state;
          backward.push(total, before);
        }
      }
    }
    let meet = -1;
    let meetCost = Infinity;
    for (let s = 0; s < size; s++)
      if (dist[s]! + togo[s]! < meetCost) {
        meetCost = dist[s]! + togo[s]!;
        meet = s;
      }
    if (meet < 0)
      return {
        key,
        points: [],
        ...(arrow.label ? { label: arrow.label } : {}),
      };

    const fromPrefix = (s: number): number[] => {
      const chain: number[] = [];
      for (let t = s; t !== -1; t = prev[t]!) chain.push(t);
      return chain.reverse();
    };
    const fromSuffix = (s: number): number[] => {
      const chain: number[] = [];
      for (let t = s; t !== -1; t = onward[t]!) chain.push(t);
      return chain;
    };
    const build = (states: number[]) => {
      const start = startOf.get(states[0]!)!;
      const end = endOf.get(states[states.length - 1]!)!;
      const grid = states.map((s) => {
        const n = s >> 2;
        const i = n % nx;
        return { x: X[i]!, y: Y[(n - i) / nx]!, n };
      });
      return { start, end, grid };
    };
    const polyline = (chain: number[]): Point[] => {
      const { start, end, grid } = build(chain);
      return simplify([
        start.attach,
        ...grid.map(({ x, y }) => ({ x, y })),
        end.attach,
      ]);
    };
    const commit = (chain: number[]) => {
      const { start, end, grid } = build(chain);
      for (const c of [start, end])
        attachUsed.set(attachKey(c), (attachUsed.get(attachKey(c)) ?? 0) + 1);
      for (let t = 0; t + 1 < grid.length; t++) {
        const id = lineKey(grid[t]!.n, grid[t + 1]!.n);
        used.set(id, (used.get(id) ?? 0) + 1);
      }
    };

    let states = [...fromPrefix(meet), ...fromSuffix(meet).slice(1)];
    let points = polyline(states);
    let pill: Rect | undefined;
    if (arrow.label) {
      const w = pillWidth(arrow.label);
      pill = placePill(points, arrow.label, rects, pills) ?? undefined;
      if (!pill) {
        // No clear spot on the cheapest route: look for the cheapest route
        // that runs along a stretch of corridor with room for the pill.
        type Option = {
          total: number;
          u: number;
          v: number;
          d1: number;
          h: number;
        };
        const options: Option[] = [];
        for (let j = 0; j < ny; j++)
          for (let i = 0; i < nx; i++)
            for (const h of [0, 1]) {
              const u = at(i, j);
              if (blocked[u]) continue;
              let v = u;
              let run = 0;
              let k = i;
              for (;;) {
                const next = neighbour(v, h);
                if (next < 0) break;
                run += stepCost(v, next, h, h);
                v = next;
                k += DIRS[h]!.x;
                if (Math.abs(X[k]! - X[i]!) >= w) break;
              }
              if (Math.abs(X[k]! - X[i]!) < w) continue;
              const after = togo[stateOf(v, h)]!;
              if (!Number.isFinite(after)) continue;
              for (let d1 = 0; d1 < 4; d1++) {
                if (d1 === opposite(h)) continue;
                const before = dist[stateOf(u, d1)]!;
                if (!Number.isFinite(before)) continue;
                options.push({
                  total: before + (d1 === h ? 0 : BEND) + run + after,
                  u,
                  v,
                  d1,
                  h,
                });
              }
            }
        options.sort((a, b) => a.total - b.total);
        for (const option of options) {
          const prefix = fromPrefix(stateOf(option.u, option.d1));
          const run: number[] = [];
          for (let n = option.u; n !== option.v;) {
            n = neighbour(n, option.h);
            run.push(stateOf(n, option.h));
          }
          const candidate = [
            ...prefix,
            ...run,
            ...fromSuffix(stateOf(option.v, option.h)).slice(1),
          ];
          const trial = polyline(candidate);
          const spot = placePill(trial, arrow.label, rects, pills);
          if (spot) {
            states = candidate;
            points = trial;
            pill = spot;
            break;
          }
        }
      }
    }
    commit(states);
    if (arrow.label) {
      if (!pill) {
        const w = pillWidth(arrow.label);
        const p = points[0]!;
        const q = points[Math.min(1, points.length - 1)]!;
        pill = {
          x: (p.x + q.x) / 2 - w / 2,
          y: (p.y + q.y) / 2 - PILL_H / 2,
          w,
          h: PILL_H,
        };
      }
      pills.push(pill);
    }
    return {
      key,
      points,
      ...(arrow.label ? { label: arrow.label, pill } : {}),
    };
  });
}
