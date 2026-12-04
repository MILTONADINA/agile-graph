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

export interface MissionHeadline {
  percent: number;
  tone: "good" | "warn" | "bad";
  working: string;
  next: string | null;
}

/** The board's opening sentence, from proven work only. */
export function missionHeadline(board: {
  headline: {
    provenShare: number;
    liveJobs: number;
    nextMilestone: { name: string; target: string } | null;
  };
  checks: { status: string }[];
}): MissionHeadline {
  const percent = Math.round(board.headline.provenShare * 10) / 10;
  const red = board.checks.filter((check) => check.status === "red").length;
  const jobs = board.headline.liveJobs;
  const next = board.headline.nextMilestone;
  return {
    percent,
    tone: red > 0 ? (percent >= 100 ? "warn" : "bad") : "good",
    working: `${jobs} ${jobs === 1 ? "job is" : "jobs are"} working now; ${red} self-evaluation ${red === 1 ? "check is" : "checks are"} red.`,
    next: next ? `Next milestone: ${next.name}, target ${next.target}.` : null,
  };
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
  "Now",
  "How it works",
  "Map",
  "Lifecycle",
  "Team",
  "Stories",
  "Roadmap",
  "Activity",
  "Pull requests",
  "Self-check",
] as const;
export type MissionTab = (typeof MISSION_TABS)[number];

/** The tab and open entity kept in the address bar as `#m=<tab>&e=<key>`. */
export function parseMissionHash(hash: string): {
  tab: MissionTab | null;
  entity: string | null;
} {
  const params = new URLSearchParams(hash.replace(/^#/, ""));
  const tab = params.get("m");
  const entity = params.get("e");
  return {
    tab: MISSION_TABS.find((name) => name === tab) ?? null,
    entity: entity?.trim() || null,
  };
}

/**
 * The hash for a tab and entity. Other parameters are kept; the access token
 * is never written back, even if one is still in the hash.
 */
export function formatMissionHash(
  current: string,
  tab: MissionTab,
  entity: string | null,
): string {
  const params = new URLSearchParams(current.replace(/^#/, ""));
  params.delete("token");
  params.delete("m");
  params.delete("e");
  if (tab !== "Now" || entity) params.set("m", tab);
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
  "release",
] as const;
export const MAP_NODE = { w: 190, h: 46, gapX: 90, gapY: 14, pad: 24 };

interface MapNodeIn {
  id: string;
  type: (typeof MAP_COLUMNS)[number];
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
): {
  nodes: PlacedNode<N>[];
  edges: PlacedEdge[];
  width: number;
  height: number;
} {
  const { w, h, gapX, gapY, pad } = MAP_NODE;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const kept = edges.filter((edge) => byId.has(edge.from) && byId.has(edge.to));
  const columns = MAP_COLUMNS.map((type) =>
    nodes.filter((node) => node.type === type),
  ).filter((column) => column.length > 0);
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
  const placed = new Map<string, PlacedNode<N>>();
  columns.forEach((column, col) =>
    column.forEach((node, row) =>
      placed.set(node.id, {
        node,
        x: pad + col * (w + gapX),
        y: pad + row * (h + gapY),
        w,
        h,
      }),
    ),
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
  const longest = Math.max(0, ...columns.map((column) => column.length));
  return {
    nodes: columns.flatMap((column) => column.map((n) => placed.get(n.id)!)),
    edges: paths,
    width:
      pad * 2 + columns.length * w + Math.max(0, columns.length - 1) * gapX,
    height: pad * 2 + longest * h + Math.max(0, longest - 1) * gapY,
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
