import type { GraphEdge, GraphNode, MissionBoard } from "../types";
import {
  LAUNCH_NODE_ID,
  chainOf,
  formatPercent,
  missionMatches,
} from "../view-model";
import { STAGE_TITLES, parseKey } from "./entities";
import { inScope, type Scope } from "./scope";

/** Prefix of the node that stands for all the jobs of one story. */
export const JOBS_PREFIX = "jobs:";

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

/** One "n jobs" node per story instead of every job, with one edge each. */
function collapseJobs(
  board: MissionBoard,
  nodes: GraphNode[],
  edges: GraphEdge[],
): { nodes: GraphNode[]; edges: GraphEdge[] } {
  const jobIds = new Set(
    nodes.filter((node) => node.type === "job").map((node) => node.id),
  );
  const byStory = new Map<string, GraphNode[]>();
  const edgeOf = new Map<string, GraphEdge>();
  for (const edge of edges) {
    if (!jobIds.has(edge.from) || !edge.to.startsWith("story:")) continue;
    const node = nodes.find((entry) => entry.id === edge.from)!;
    byStory.set(edge.to, [...(byStory.get(edge.to) ?? []), node]);
    edgeOf.set(edge.from, edge);
  }
  const folded = new Set([...byStory.values()].flat().map((n) => n.id));
  const made: GraphNode[] = [];
  const kept: GraphEdge[] = edges.filter((edge) => !folded.has(edge.from));
  for (const [storyId, jobs] of byStory) {
    const live = jobs.filter((job) => job.status === "active").length;
    made.push({
      id: `${JOBS_PREFIX}${storyId.slice("story:".length)}`,
      type: "job",
      label: `${jobs.length} ${jobs.length === 1 ? "job" : "jobs"}`,
      status:
        live > 0
          ? "active"
          : jobs.some((j) => j.status === "blocked")
            ? "blocked"
            : "waiting",
      detail: live > 0 ? `${live} running` : "finished",
    });
    kept.push({
      from: `${JOBS_PREFIX}${storyId.slice("story:".length)}`,
      to: storyId,
      live: jobs.some((job) => edgeOf.get(job.id)?.live),
    });
  }
  void board;
  return {
    nodes: [...nodes.filter((n) => !folded.has(n.id)), ...made],
    edges: kept,
  };
}

/** The drawer key a node opens; a collapsed jobs node opens its story. */
export const nodeEntity = (node: GraphNode): string =>
  node.id.startsWith(JOBS_PREFIX)
    ? `story:${node.id.slice(JOBS_PREFIX.length)}`
    : node.id;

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
    collapseJobs?: boolean;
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
  return options.collapseJobs && !options.hideJobs
    ? collapseJobs(board, nodes, edges)
    : { nodes, edges };
}

/** The second line of a node: the one fact that matters for its type. */
export function nodeFact(board: MissionBoard, node: GraphNode): string {
  const id = parseKey(node.id)?.id ?? "";
  if (node.id.startsWith(JOBS_PREFIX)) return node.detail ?? "jobs";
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
