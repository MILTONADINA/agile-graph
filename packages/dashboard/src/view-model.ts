import type { AccountingSummary } from "./types";

export const number = (value: number) =>
  new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value);
export const shortId = (value?: string | null) =>
  value ? value.slice(0, 8) : "Uncommitted";
export const readable = (value: string) => value.replace(/[_-]/g, " ");
export function date(value?: string, timeZone?: string) {
  if (!value) return "Not yet";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? value
    : parsed.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
        ...(timeZone ? { timeZone } : {}),
      });
}

export function accountingCost(summary: AccountingSummary | null | undefined) {
  if (!summary)
    return {
      label: "Ledger cost",
      value: "—",
      detail: "Awaiting call accounting",
    };
  if (!summary.callCount && !summary.untrackedRunCount)
    return {
      label: "Ledger cost",
      value: "—",
      detail: "No inference calls recorded",
    };
  if (summary.totals.costUsd === null)
    return {
      label: "Total cost unknown",
      value: "Unknown",
      detail: `Known subtotal $${summary.knownCostUsd.toFixed(4)}; some usage is unreported`,
    };
  return {
    label: summary.totals.estimated
      ? "Estimated total + reserves"
      : "Reported total cost",
    value: `$${summary.totals.costUsd.toFixed(4)}`,
    detail: `${number(summary.callCount)} ledger calls, counted once`,
  };
}

export function getError(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Something went wrong. Please try again.";
}

export const activeRun = (status: string) =>
  status === "running" || status === "verifying";

/**
 * A share as shown to people: one decimal, none for a whole number. A share
 * below 100 never rounds up to 100, so unfinished work is not shown as done.
 */
export function formatPercent(share: number): string {
  const value = Number.isFinite(share) ? Math.max(0, Math.min(100, share)) : 0;
  let rounded = Math.round(value * 10) / 10;
  if (value < 100 && rounded >= 100) rounded = 99.9;
  return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}%`;
}

export interface MissionHeadline {
  percent: number;
  tone: "good" | "warn" | "bad";
  working: string;
  /** What is red, in words: the names of the red checks, or that none is. */
  red: string;
  next: string | null;
  /** Set when the roadmap names a launch: the sentence then leads with it. */
  launch: {
    name: string;
    target: string;
    met: number;
    total: number;
  } | null;
}

const RED_NAMES = 3;

/** The board's opening sentence, from proven work only. */
export function missionHeadline(board: {
  headline: {
    provenShare: number;
    liveJobs: number;
    redChecks?: number;
    nextMilestone: { name: string; target: string } | null;
    launch?: { name: string; target: string } | null;
  };
  checks: { status: string; title?: string; id?: string }[];
  launch?: {
    name: string;
    target: string;
    definition: { met: boolean }[];
  } | null;
}): MissionHeadline {
  // Not rounded here: formatPercent never lets unfinished work read as 100%.
  const percent = board.headline.provenShare;
  const reds = board.checks.filter((check) => check.status === "red");
  const red = board.headline.redChecks ?? reds.length;
  const jobs = board.headline.liveJobs;
  const next = board.headline.nextMilestone;
  const named = board.launch ?? board.headline.launch ?? null;
  const definition = board.launch?.definition ?? [];
  const names = reds
    .slice(0, RED_NAMES)
    .map((check) => check.title ?? check.id ?? "a check");
  const more = reds.length - names.length;
  return {
    percent,
    tone: red > 0 ? (percent >= 100 ? "warn" : "bad") : "good",
    working: `${jobs} ${jobs === 1 ? "job is" : "jobs are"} working now.`,
    red:
      red === 0
        ? "No self-check is red."
        : `${red} red self-${red === 1 ? "check" : "checks"}${
            names.length > 0
              ? `: ${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}`
              : ""
          }.`,
    next: next ? `Next milestone: ${next.name}, target ${next.target}.` : null,
    launch: named
      ? {
          name: named.name,
          target: named.target,
          met: definition.filter((line) => line.met).length,
          total: definition.length,
        }
      : null,
  };
}

export interface LaunchMarker {
  id: string;
  name: string;
  target: string;
  score: number;
  /** Where the milestone ends on the line, 0 to 100 by cumulative weight. */
  left: number;
}
export interface LaunchTick {
  id: string;
  label: string;
  milestone: string | null;
  left: number;
}
export interface LaunchLinePlan {
  markers: LaunchMarker[];
  /** Where the proven share ends, clamped to the line. */
  here: number;
  /** Which way the "You are here" label hangs so it stays on the page. */
  align: "start" | "middle" | "end";
  ticks: LaunchTick[];
}

/**
 * Where everything sits on the line from Start to Launch. A milestone ends at
 * its cumulative share of all weight; with no weight at all the milestones
 * share the line equally. A release tag sits at the end of the milestone that
 * links to it, or at the Launch end when none does.
 */
export function launchLinePlan(
  milestones: {
    id: string;
    name: string;
    target: string;
    score: number;
    items: { weight: number }[];
  }[],
  provenShare: number,
  tags: { id: string; label: string; milestones: string[] }[] = [],
): LaunchLinePlan {
  const weights = milestones.map((milestone) =>
    milestone.items.reduce((sum, item) => sum + Math.max(0, item.weight), 0),
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let run = 0;
  const markers = milestones.map((milestone, index): LaunchMarker => {
    run += total > 0 ? weights[index]! : 1;
    const span = total > 0 ? total : milestones.length;
    return {
      id: milestone.id,
      name: milestone.name,
      target: milestone.target,
      score: milestone.score,
      left: Math.max(0, Math.min(100, (run / span) * 100)),
    };
  });
  const here = Math.max(
    0,
    Math.min(100, Number.isFinite(provenShare) ? provenShare : 0),
  );
  const ticks = tags.map((tag): LaunchTick => {
    const owner = markers.find((marker) => tag.milestones.includes(marker.id));
    return {
      id: tag.id,
      label: tag.label,
      milestone: owner?.id ?? null,
      left: owner?.left ?? 100,
    };
  });
  return {
    markers,
    here,
    align: here < 12 ? "start" : here > 88 ? "end" : "middle",
    ticks,
  };
}

export interface LabelSlot {
  /** Row 0, 1 or 2 under the line; -1 when the label cannot fit anywhere. */
  row: number;
  /** False when only the short form, without the percent, fits. */
  showPercent: boolean;
}

/**
 * Gives each milestone label a row so no two labels in a row overlap. Labels
 * are placed in order (left to right). Each tries the full form in rows 0 to
 * `rows - 1`, then the short form without the percent; one that fits nowhere
 * gets row -1 and is left off (its tick stays on the line).
 */
export function assignLabelRows(
  labels: { left: number; full: number; short: number }[],
  track: number,
  rows = 3,
  gap = 6,
): LabelSlot[] {
  const edge: number[] = Array.from({ length: rows }, () => -Infinity);
  const span = (left: number, width: number): [number, number] => {
    const centre = (Math.max(0, Math.min(100, left)) / 100) * track;
    // A label near an end hangs inward so it stays inside the line.
    if (centre + width / 2 > track) return [track - width, track];
    if (centre - width / 2 < 0) return [0, width];
    return [centre - width / 2, centre + width / 2];
  };
  return labels.map((label) => {
    for (const showPercent of [true, false]) {
      const [from, to] = span(
        label.left,
        showPercent ? label.full : label.short,
      );
      for (let row = 0; row < rows; row++)
        if (from >= edge[row]! + gap) {
          edge[row] = to;
          return { row, showPercent };
        }
    }
    return { row: -1, showPercent: false };
  });
}

/** Case-insensitive match of a filter against any of an entry's fields. */
export function missionMatches(
  query: string,
  parts: (string | undefined)[],
): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || parts.some((part) => part?.toLowerCase().includes(needle));
}

/** An observation time in the reader's own time zone, with its zone name. */
export function missionTime(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  return at.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

/** How long ago something happened, in the largest unit that reads naturally. */
export function missionAgo(iso: string, now: number): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return iso;
  const minutes = Math.round((now - then) / 60_000);
  if (minutes < 0) return "in the future";
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48)
    return minutes % 60 && hours < 6
      ? `${hours} h ${minutes % 60} min ago`
      : `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** Where each milestone ends on the overall bar, as a share of all weight. */
export function missionTicks(
  milestones: { items: { weight: number }[] }[],
): number[] {
  const weights = milestones.map((milestone) =>
    milestone.items.reduce((sum, item) => sum + item.weight, 0),
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (total <= 0) return [];
  let run = 0;
  return weights.slice(0, -1).map((weight) => ((run += weight) / total) * 100);
}

/** The tabs of the mission board, in display order. */
export const MISSION_TABS = [
  "Launch",
  "Now",
  "Architecture",
  "Map",
  "Lifecycle",
  "Team",
  "Stories",
  "Roadmap",
  "Activity",
  "PRs",
  "Self-check",
] as const;
export type MissionTab = (typeof MISSION_TABS)[number];

/** Tab names an older link may carry. */
const LEGACY_TABS = new Map<string, MissionTab>([
  ["How it works", "Architecture"],
  ["Pull requests", "PRs"],
]);

/** The tab to open when the address names none: Launch when there is one. */
export const defaultTab = (board: { launch?: unknown }): MissionTab =>
  board.launch ? "Launch" : "Now";

/** The tab and open entity kept in the address bar as `#m=<tab>&e=<key>`. */
export function parseMissionHash(hash: string): {
  tab: MissionTab | null;
  entity: string | null;
} {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const tab = params.get("m");
  const entity = params.get("e");
  return {
    tab:
      MISSION_TABS.find((name) => name === tab) ??
      (tab ? (LEGACY_TABS.get(tab) ?? null) : null),
    entity: entity?.trim() || null,
  };
}

/**
 * The hash for a chosen tab (null when none was chosen) and entity. Other
 * parameters are kept; the access token
 * is never written back, even if one is still in the hash.
 */
export function formatMissionHash(
  current: string,
  tab: MissionTab | null,
  entity: string | null,
): string {
  const params = new URLSearchParams(current.replace(/^#/, ""));
  params.delete("token");
  params.delete("m");
  params.delete("e");
  // A chosen tab is always kept, so a reload reopens it whatever the default.
  if (tab) params.set("m", tab);
  if (entity) params.set("e", entity);
  const text = params.toString();
  return text ? `#${text}` : "";
}

export type DrawerAction =
  | { type: "open"; key: string }
  | { type: "push"; key: string }
  | { type: "back" }
  | { type: "close" };

/** The drawer's back stack: the last key is the one on show. */
export function drawerReducer(stack: string[], action: DrawerAction): string[] {
  switch (action.type) {
    case "open":
      return [action.key];
    case "push":
      return stack[stack.length - 1] === action.key
        ? stack
        : [...stack, action.key];
    case "back":
      return stack.slice(0, -1);
    case "close":
      return [];
  }
}

/** A short stable digest, for keys of entries that have no id of their own. */
export function shortHash(text: string): string {
  let hash = 5381;
  for (let i = 0; i < text.length; i++)
    hash = ((hash << 5) + hash + text.charCodeAt(i)) >>> 0;
  return hash.toString(36);
}

export const MAP_COLUMNS = [
  "job",
  "story",
  "item",
  "milestone",
  "tag",
  "launch",
] as const;
export type MapColumn = (typeof MAP_COLUMNS)[number];
export const MAP_NODE = { w: 160, h: 58, gapX: 30, gapY: 14, pad: 20 };
/** Tag labels are short, so their column is narrow. */
export const MAP_TAG_W = 104;
/** The launch node is the destination: larger than the rest, at the top of its column so the default fit shows it. */
export const MAP_LAUNCH = { w: 216, h: 64 };
/** Node labels are 13 px at scale 1; they never render below 12 px. */
export const MAP_MIN_SCALE = 12 / 13;

export const LAUNCH_NODE_ID = "release:launch";

/**
 * The column a node sits in. With a `release:launch` node present, the other
 * release nodes are tags and wait in their own column before it; an engine
 * that sends only one release node shows it as the last column.
 */
export function mapColumnOf(
  node: { id: string; type: string },
  tagsAreWaypoints: boolean,
): MapColumn {
  if (node.type !== "release") return node.type as MapColumn;
  return node.id === LAUNCH_NODE_ID || !tagsAreWaypoints ? "launch" : "tag";
}

/**
 * Where the map starts. Every column is visible whenever that is possible at
 * a readable scale; only when even the minimum scale cannot fit the width does
 * the view start at the left edge and need a horizontal pan.
 */
export function mapFit(
  viewport: { w: number; h: number },
  layout: { width: number; height: number },
): { k: number; x: number; y: number } {
  const k = Math.max(
    MAP_MIN_SCALE,
    Math.min(1.2, viewport.w / Math.max(1, layout.width)),
  );
  const width = layout.width * k;
  const height = layout.height * k;
  return {
    k,
    x: width <= viewport.w ? (viewport.w - width) / 2 : 0,
    y: height <= viewport.h ? (viewport.h - height) / 2 : 0,
  };
}

interface MapNodeIn {
  id: string;
  type: string;
}
export interface PlacedNode<N extends MapNodeIn> {
  node: N;
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface PlacedEdge {
  from: string;
  to: string;
  live: boolean;
  path: string;
}

/**
 * A left-to-right layout by hand: one column per node type that is present,
 * the items column first in its given order, the others ordered by the mean
 * position of their neighbours. Every node has the same fixed size.
 */
export function layoutMap<N extends MapNodeIn>(
  nodes: N[],
  edges: { from: string; to: string; live: boolean }[],
  options: { tagsAreWaypoints?: boolean } = {},
): {
  nodes: PlacedNode<N>[];
  columns: { column: MapColumn; x: number; w: number }[];
  edges: PlacedEdge[];
  width: number;
  height: number;
} {
  const { w, h, gapX, gapY, pad } = MAP_NODE;
  const tagsAreWaypoints =
    options.tagsAreWaypoints ??
    nodes.some((node) => node.id === LAUNCH_NODE_ID);
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const kept = edges.filter((edge) => byId.has(edge.from) && byId.has(edge.to));
  const kinds = MAP_COLUMNS.filter((kind) =>
    nodes.some((node) => mapColumnOf(node, tagsAreWaypoints) === kind),
  );
  const columns = kinds.map((kind) =>
    nodes.filter((node) => mapColumnOf(node, tagsAreWaypoints) === kind),
  );
  const y = new Map<string, number>();
  const neighbours = (id: string) =>
    kept.flatMap((edge) =>
      edge.from === id ? [edge.to] : edge.to === id ? [edge.from] : [],
    );
  const place = (column: N[]) =>
    column.forEach((node, index) => y.set(node.id, index));
  const anchor = columns.findIndex((column) => column[0]?.type === "item");
  const start = anchor >= 0 ? anchor : 0;
  if (columns[start]) place(columns[start]);
  const order = (index: number) => {
    const column = columns[index]!;
    const keyed = column.map((node, original) => {
      const known = neighbours(node.id)
        .map((id) => y.get(id))
        .filter((value): value is number => value !== undefined);
      const bary = known.length
        ? known.reduce((sum, value) => sum + value, 0) / known.length
        : Number.POSITIVE_INFINITY;
      return { node, original, bary };
    });
    keyed.sort((a, b) =>
      a.bary === b.bary ? a.original - b.original : a.bary - b.bary,
    );
    columns[index] = keyed.map((entry) => entry.node);
    place(columns[index]);
  };
  for (let i = start + 1; i < columns.length; i++) order(i);
  for (let i = start - 1; i >= 0; i--) order(i);
  const longest = Math.max(0, ...columns.map((column) => column.length));
  const inner = Math.max(
    h,
    longest * h + Math.max(0, longest - 1) * gapY,
    ...kinds.map((kind) => (kind === "launch" ? MAP_LAUNCH.h : 0)),
  );
  const slots: { column: MapColumn; x: number; w: number }[] = [];
  let cursor = pad;
  for (const kind of kinds) {
    const width =
      kind === "launch" ? MAP_LAUNCH.w : kind === "tag" ? MAP_TAG_W : w;
    slots.push({ column: kind, x: cursor, w: width });
    cursor += width + gapX;
  }
  const placed = new Map<string, PlacedNode<N>>();
  columns.forEach((column, col) =>
    column.forEach((node, row) => {
      const slot = slots[col]!;
      const big = slot.column === "launch";
      const height = big ? MAP_LAUNCH.h : h;
      placed.set(node.id, {
        node,
        x: slot.x,
        y: pad + row * (h + gapY),
        w: slot.w,
        h: height,
      });
    }),
  );
  const paths = kept.map((edge) => {
    let a = placed.get(edge.from)!;
    let b = placed.get(edge.to)!;
    if (a.x > b.x) [a, b] = [b, a];
    const x1 = a.x + a.w;
    const y1 = a.y + a.h / 2;
    const x2 = b.x;
    const y2 = b.y + b.h / 2;
    const dx = Math.max(24, (x2 - x1) / 2);
    return {
      from: edge.from,
      to: edge.to,
      live: edge.live,
      path: `M${x1} ${y1}C${x1 + dx} ${y1} ${x2 - dx} ${y2} ${x2} ${y2}`,
    };
  });
  const last = slots[slots.length - 1];
  return {
    nodes: columns.flatMap((column) => column.map((n) => placed.get(n.id)!)),
    edges: paths,
    columns: slots,
    width: last ? last.x + last.w + pad : pad * 2,
    height: pad * 2 + inner,
  };
}

/** Every ancestor and descendant of a node, with the node itself. */
export function chainOf(
  id: string,
  edges: { from: string; to: string }[],
): Set<string> {
  const seen = new Set([id]);
  for (const direction of ["down", "up"] as const) {
    const queue = [id];
    while (queue.length) {
      const here = queue.pop()!;
      for (const edge of edges) {
        const next =
          direction === "down"
            ? edge.from === here
              ? edge.to
              : null
            : edge.to === here
              ? edge.from
              : null;
        if (next && !seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
  }
  return seen;
}

/** Where the line from a box's centre toward a point leaves the box. */
export function rectEdgePoint(
  rect: { x: number; y: number; w: number; h: number },
  toward: { x: number; y: number },
): { x: number; y: number } {
  const cx = rect.x + rect.w / 2;
  const cy = rect.y + rect.h / 2;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const scale = Math.min(
    dx === 0 ? Infinity : rect.w / 2 / Math.abs(dx),
    dy === 0 ? Infinity : rect.h / 2 / Math.abs(dy),
  );
  return { x: cx + dx * scale, y: cy + dy * scale };
}

/** The age of the oldest data source, and the sources that did not read. */
export function dataAge(
  sources: { id: string; observedAt: string; ok: boolean }[],
  now: number,
): { oldest: string | null; failing: string[] } {
  const times = sources
    .map((source) => ({ id: source.id, at: Date.parse(source.observedAt) }))
    .filter((entry) => Number.isFinite(entry.at));
  const oldest = times.reduce<(typeof times)[number] | null>(
    (best, entry) => (!best || entry.at < best.at ? entry : best),
    null,
  );
  return {
    oldest: oldest ? missionAgo(new Date(oldest.at).toISOString(), now) : null,
    failing: sources.filter((source) => !source.ok).map((s) => s.id),
  };
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface RoutedArrow {
  key: string;
  points: { x: number; y: number }[];
  label?: string;
  pill?: Rect;
}

const PILL_H = 18;
const pillWidth = (label: string) => label.length * 6.4 + 14;
const overlaps = (a: Rect, b: Rect) =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

/**
 * Elbow connectors for the architecture map. Arrows between bands leave the
 * source's bottom (or top) edge, run across the gap between the bands and
 * enter the target's top (or bottom) edge; arrows inside one band run side to
 * side. Labels sit in a pill on the longest horizontal run, moved along it
 * when they would cover another label.
 */
export function routeArrows(
  boxes: Map<string, { rect: Rect; band: number }>,
  bands: Rect[],
  arrows: { from: string; to: string; label?: string }[],
): RoutedArrow[] {
  const cx = (r: Rect) => r.x + r.w / 2;
  const cy = (r: Rect) => r.y + r.h / 2;
  const usable = arrows.flatMap((arrow) => {
    const a = boxes.get(arrow.from);
    const b = boxes.get(arrow.to);
    return a && b && arrow.from !== arrow.to ? [{ arrow, a, b }] : [];
  });
  const lanes = new Map<string, number>();
  const laneKey = ({ a, b }: (typeof usable)[number]) =>
    a.band === b.band
      ? ""
      : a.band < b.band
        ? `down:${a.band}`
        : `up:${a.band}`;
  for (const entry of usable) {
    const key = laneKey(entry);
    if (key) lanes.set(key, (lanes.get(key) ?? 0) + 1);
  }
  const used = new Map<string, number>();
  const placed: Rect[] = [];
  return usable.map((entry) => {
    const { arrow, a, b } = entry;
    const ra = a.rect;
    const rb = b.rect;
    let points: { x: number; y: number }[];
    const key = laneKey(entry);
    if (!key) {
      const stacked = ra.x < rb.x + rb.w && rb.x < ra.x + ra.w;
      if (stacked) {
        const upper = ra.y <= rb.y ? ra : rb;
        const lower = upper === ra ? rb : ra;
        const flip = upper !== ra;
        const y = (upper.y + upper.h + lower.y) / 2;
        const sx = cx(ra);
        const tx = cx(rb);
        points = [
          { x: sx, y: flip ? ra.y : ra.y + ra.h },
          { x: sx, y },
          { x: tx, y },
          { x: tx, y: flip ? rb.y + rb.h : rb.y },
        ];
      } else {
        const right = cx(ra) < cx(rb);
        const x1 = right ? ra.x + ra.w : ra.x;
        const x2 = right ? rb.x : rb.x + rb.w;
        const mid = (x1 + x2) / 2;
        const band = bands[a.band];
        const narrow =
          arrow.label !== undefined &&
          Math.abs(x2 - x1) < pillWidth(arrow.label) + 16;
        if (narrow && band) {
          const k = used.get(`top:${a.band}`) ?? 0;
          used.set(`top:${a.band}`, k + 1);
          const topY = band.y + 20 + k * 6;
          points = [
            { x: cx(ra), y: ra.y },
            { x: cx(ra), y: topY },
            { x: cx(rb), y: topY },
            { x: cx(rb), y: rb.y },
          ];
        } else
          points =
            Math.abs(cy(ra) - cy(rb)) < 1
              ? [
                  { x: x1, y: cy(ra) },
                  { x: x2, y: cy(rb) },
                ]
              : [
                  { x: x1, y: cy(ra) },
                  { x: mid, y: cy(ra) },
                  { x: mid, y: cy(rb) },
                  { x: x2, y: cy(rb) },
                ];
      }
    } else {
      const down = a.band < b.band;
      const own = bands[a.band];
      const next = bands[down ? a.band + 1 : a.band - 1];
      const edgeA = down
        ? own
          ? own.y + own.h
          : ra.y + ra.h
        : own
          ? own.y
          : ra.y;
      const edgeB = next ? (down ? next.y : next.y + next.h) : edgeA;
      const k = used.get(key) ?? 0;
      used.set(key, k + 1);
      const n = lanes.get(key) ?? 1;
      const gapY = (edgeA + edgeB) / 2 + (k - (n - 1) / 2) * 7;
      const sx = cx(ra);
      const tx = cx(rb);
      const start = { x: sx, y: down ? ra.y + ra.h : ra.y };
      const end = { x: tx, y: down ? rb.y : rb.y + rb.h };
      points =
        Math.abs(sx - tx) < 1
          ? [start, end]
          : [start, { x: sx, y: gapY }, { x: tx, y: gapY }, end];
    }
    let pill: Rect | undefined;
    if (arrow.label) {
      let best = { len: -1, i: 0 };
      for (let i = 0; i < points.length - 1; i++) {
        const p = points[i]!;
        const q = points[i + 1]!;
        const horizontal = Math.abs(p.y - q.y) < 1;
        const len = Math.hypot(q.x - p.x, q.y - p.y) + (horizontal ? 1000 : 0);
        if (len > best.len) best = { len, i };
      }
      const p = points[best.i]!;
      const q = points[best.i + 1]!;
      const w = pillWidth(arrow.label);
      const at = (t: number): Rect => ({
        x: p.x + (q.x - p.x) * t - w / 2,
        y: p.y + (q.y - p.y) * t - PILL_H / 2,
        w,
        h: PILL_H,
      });
      pill =
        [0.5, 0.25, 0.75, 0.12, 0.88]
          .map(at)
          .find((candidate) => !placed.some((o) => overlaps(candidate, o))) ??
        at(0.5);
      placed.push(pill);
    }
    return {
      key: `${arrow.from}>${arrow.to}`,
      points,
      ...(arrow.label ? { label: arrow.label, pill } : {}),
    };
  });
}
