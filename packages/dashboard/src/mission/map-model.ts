import type { GraphEdge, GraphNode, MissionBoard } from "../types";
import {
  LAUNCH_NODE_ID,
  chainOf,
  formatPercent,
  missionMatches,
} from "../view-model";
import { STAGE_TITLES, parseKey } from "./entities";
import { inScope, type Scope } from "./scope";

/**
 * Splits a label into at most two lines at word boundaries. A word is never
 * cut: when the text does not fit, the second line ends with an ellipsis after
 * a whole word.
 */
export function wrapLabel(text: string, width: number, glyph = 7): string[] {
  const max = Math.max(8, Math.floor((width - 24) / glyph));
  const words = text.split(/(?<=[-_/])|\s+/).filter(Boolean);
  const lines: string[] = [];
  let line = "";
  const join = (a: string, b: string) =>
    !a ? b : /[-_/]$/.test(a) ? a + b : `${a} ${b}`;
  for (const word of words) {
    const next = join(line, word);
    if (next.length <= max || !line) line = next;
    else {
      lines.push(line);
      line = word;
    }
  }
  if (line) lines.push(line);
  if (lines.length <= 2) return lines;
  const rest = lines.slice(1).join(" ");
  const cut = rest.slice(0, max - 1);
  const edge = cut.lastIndexOf(" ");
  return [lines[0]!, `${(edge > 0 ? cut.slice(0, edge) : cut).trimEnd()}…`];
}

/** The job count shown on a story node, and how many of those are running. */
export interface JobBadge {
  jobs: number;
  live: number;
}

/**
 * One small badge per story instead of a Jobs column: how many jobs name the
 * story and how many are running now. Counted from the whole graph, so the
 * badge is right whether or not the Jobs column is shown.
 */
export function jobBadges(
  board: MissionBoard,
  scope?: Scope,
): Map<string, JobBadge> {
  const graph = board.graph;
  const badges = new Map<string, JobBadge>();
  if (!graph) return badges;
  const jobs = new Map(
    graph.nodes.filter((node) => node.type === "job").map((n) => [n.id, n]),
  );
  for (const edge of graph.edges) {
    const job = jobs.get(edge.from);
    if (!job || !edge.to.startsWith("story:")) continue;
    if (scope && !inScope(scope.jobs, parseKey(job.id)?.id ?? "")) continue;
    const badge = badges.get(edge.to) ?? { jobs: 0, live: 0 };
    badge.jobs += 1;
    if (job.status === "active") badge.live += 1;
    badges.set(edge.to, badge);
  }
  return badges;
}

export const badgeText = (badge: JobBadge): string =>
  `${badge.jobs} ${badge.jobs === 1 ? "job" : "jobs"}`;

/** Roadmap items at 100% that no story builds: proven, but without a story. */
export function noStoryIds(board: MissionBoard): Set<string> {
  const graph = board.graph;
  const ids = new Set<string>();
  if (!graph) return ids;
  const built = new Set(
    graph.edges
      .filter((edge) => edge.from.startsWith("story:"))
      .map((edge) => edge.to),
  );
  for (const node of graph.nodes)
    if (
      node.type === "item" &&
      !node.unplanned &&
      (node.detail === "proven, no story" ||
        ((node.progress ?? 0) >= 100 && !built.has(node.id)))
    )
      ids.add(node.id);
  return ids;
}

/** The title of a node: a job is named by what it did, not by its id. */
export function nodeLabel(board: MissionBoard, node: GraphNode): string {
  if (node.type !== "job") return node.label;
  const id = parseKey(node.id)?.id ?? "";
  const summary = board.jobs.find((job) => job.id === id)?.summary?.trim();
  return summary || node.label;
}

/** The drawer key a node opens. */
export const nodeEntity = (node: GraphNode): string => node.id;

/** How many drawn nodes are roadmap items with no story. */
export const unplannedCount = (nodes: GraphNode[]): number =>
  nodes.filter((node) => node.unplanned).length;

/** The nodes and edges the map shows after the milestone, search and toggles. */
export function mapGraph(
  board: MissionBoard,
  scope: Scope,
  query: string,
  options: {
    hideFinished: boolean;
    hideJobs: boolean;
  },
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const graph = board.graph;
  if (!graph) return { nodes: [], edges: [] };
  const keep = (node: GraphNode): boolean => {
    const id = parseKey(node.id)?.id ?? "";
    if (node.type === "job")
      return !options.hideJobs && inScope(scope.jobs, id);
    if (node.type === "story")
      return (
        inScope(scope.stories, id) &&
        !(options.hideFinished && node.status === "done")
      );
    if (node.type === "item") return inScope(scope.items, id);
    if (node.type === "milestone")
      return !scope.milestone || scope.milestone.id === id;
    return true;
  };
  let nodes = graph.nodes.filter(keep);
  let ids = new Set(nodes.map((node) => node.id));
  let edges = graph.edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  if (options.hideFinished) {
    const linked = new Set(edges.flatMap((e) => [e.from, e.to]));
    const hadEdges = new Set(graph.edges.flatMap((e) => [e.from, e.to]));
    nodes = nodes.filter(
      (node) =>
        node.type !== "job" || linked.has(node.id) || !hadEdges.has(node.id),
    );
    ids = new Set(nodes.map((node) => node.id));
  }
  if (query.trim()) {
    const hits = nodes.filter((node) =>
      missionMatches(query, [node.label, node.detail, node.id]),
    );
    const shown = new Set(hits.flatMap((node) => [...chainOf(node.id, edges)]));
    nodes = nodes.filter((node) => shown.has(node.id));
    ids = new Set(nodes.map((node) => node.id));
  }
  edges = edges.filter((e) => ids.has(e.from) && ids.has(e.to));
  return { nodes, edges };
}

/** The second line of a node: the one fact that matters for its type. */
export function nodeFact(board: MissionBoard, node: GraphNode): string {
  const id = parseKey(node.id)?.id ?? "";
  if (node.type === "job") {
    const job = board.jobs.find((entry) => entry.id === id);
    return job
      ? [job.model, job.effort].filter(Boolean).join(" · ")
      : (node.detail ?? "job");
  }
  if (node.type === "story") {
    const story = board.stories?.find((entry) => entry.id === id);
    return story
      ? story.current === "released"
        ? "released"
        : `${STAGE_TITLES[story.current]?.toLowerCase()} · ${node.status}`
      : node.status;
  }
  if (node.type === "item")
    return node.unplanned
      ? "not planned yet"
      : noStoryIds(board).has(node.id)
        ? `${formatPercent(node.progress ?? 100)} proven · no story`
        : `${formatPercent(node.progress ?? 0)} proven`;
  if (node.type === "milestone") {
    const milestone = board.milestones.find((entry) => entry.id === id);
    return `${formatPercent(node.progress ?? 0)}${milestone ? ` · ${milestone.target}` : ""}`;
  }
  if (node.id === LAUNCH_NODE_ID)
    return `${formatPercent(node.progress ?? board.launch?.provenShare ?? 0)} proven`;
  if (node.type === "release")
    return node.status === "done" ? "released" : node.status;
  return node.status;
}

/** The launch node's third line, or null when the roadmap has no launch. */
export function launchConditions(board: MissionBoard): string | null {
  const launch = board.launch;
  if (!launch || launch.definition.length === 0) return null;
  const met = launch.definition.filter((line) => line.met).length;
  return `${met} of ${launch.definition.length} conditions met`;
}
