import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { GraphEdge, GraphNode, MissionBoard } from "../types";
import {
  LAUNCH_NODE_ID,
  chainOf,
  formatPercent,
  layoutMap,
  mapColumnOf,
  mapFit,
  missionMatches,
} from "../view-model";
import { STAGE_TITLES, parseKey } from "./entities";
import { emptyText } from "./empty";
import { inScope, type Scope } from "./scope";
import {
  headingX,
  panByKey,
  revealNode,
  topologyKey,
  type MapView as View,
} from "./viewport";
import { Empty, Legend, NoData, useOpen, type ViewProps } from "./parts";

const COLUMN_TITLES: Record<string, string> = {
  job: "Jobs",
  story: "Stories",
  item: "Roadmap items",
  milestone: "Milestones",
  tag: "Releases",
  launch: "Launch",
};
const MIN_ZOOM = 0.15;
const MAX_ZOOM = 3;

/** Cuts a label to what fits a node of the given width. */
const clip = (text: string, width: number, glyph = 7.4) => {
  const chars = Math.max(4, Math.floor((width - 24) / glyph));
  return text.length > chars ? `${text.slice(0, chars - 1)}…` : text;
};

/** The nodes and edges the map shows after the milestone, search and toggles. */
export function mapGraph(
  board: MissionBoard,
  scope: Scope,
  query: string,
  options: { hideFinished: boolean; hideJobs: boolean },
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
    return `${formatPercent(node.progress ?? 0)} proven`;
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

export function MapView({ board, scope, query }: ViewProps) {
  const open = useOpen();
  const [hideFinished, setHideFinished] = useState(false);
  const [hideJobs, setHideJobs] = useState(false);
  const [focus, setFocus] = useState<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const group = useRef<SVGGElement>(null);
  const heads = useRef<HTMLDivElement>(null);
  const view = useRef<View>({ x: 0, y: 0, k: 1 });
  const fitted = useRef<string | null>(null);
  const dragged = useRef(false);
  const graph = useMemo(
    () => mapGraph(board, scope, query, { hideFinished, hideJobs }),
    [board, scope, query, hideFinished, hideJobs],
  );
  const tagsAreWaypoints = (board.graph?.nodes ?? []).some(
    (node) => node.id === LAUNCH_NODE_ID,
  );
  const layout = useMemo(
    () => layoutMap(graph.nodes, graph.edges, { tagsAreWaypoints }),
    [graph, tagsAreWaypoints],
  );
  const topology = useMemo(
    () =>
      topologyKey(
        graph.nodes.map((node) => node.id),
        { hideFinished, hideJobs, milestone: scope.milestone?.id ?? null },
      ),
    [graph, hideFinished, hideJobs, scope.milestone],
  );
  const chain = useMemo(
    () => (focus ? chainOf(focus, layout.edges) : null),
    [focus, layout],
  );

  const apply = useCallback(() => {
    const { x, y, k } = view.current;
    group.current?.setAttribute(
      "transform",
      `translate(${x} ${y}) scale(${k})`,
    );
    // The headings move with the columns on the DOM, like the group does.
    for (const head of heads.current?.children ?? []) {
      const span = head as HTMLElement;
      span.style.transform = `translateX(${headingX(view.current, Number(span.dataset.x))}px)`;
    }
  }, []);
  const zoomAt = useCallback(
    (factor: number, px: number, py: number) => {
      const v = view.current;
      const k = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, v.k * factor));
      v.x = px - ((px - v.x) * k) / v.k;
      v.y = py - ((py - v.y) * k) / v.k;
      v.k = k;
      apply();
    },
    [apply],
  );
  const fit = useCallback(() => {
    const box = wrap.current;
    view.current = mapFit(
      { w: box?.clientWidth || 900, h: box?.clientHeight || 520 },
      layout,
    );
    apply();
  }, [layout, apply]);
  // Fit on first display and when the drawn nodes or filters change; a data
  // refresh that draws the same nodes keeps the viewer's pan and zoom.
  useLayoutEffect(() => {
    if (fitted.current !== topology) {
      fitted.current = topology;
      fit();
    } else apply();
  });

  useEffect(() => {
    const box = wrap.current;
    if (!box) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = box.getBoundingClientRect();
      if (event.ctrlKey || event.metaKey)
        zoomAt(
          Math.exp(-event.deltaY * 0.01),
          event.clientX - rect.left,
          event.clientY - rect.top,
        );
      else {
        view.current.x -= event.deltaX;
        view.current.y -= event.deltaY;
        apply();
      }
    };
    box.addEventListener("wheel", onWheel, { passive: false });
    return () => box.removeEventListener("wheel", onWheel);
  }, [zoomAt, apply, graph.nodes.length]);

  const viewportSize = () => ({
    w: wrap.current?.clientWidth || 900,
    h: wrap.current?.clientHeight || 520,
  });
  const reveal = (rect: { x: number; y: number; w: number; h: number }) => {
    const next = revealNode(view.current, viewportSize(), rect);
    if (next === view.current) return;
    view.current = next;
    apply();
  };
  const onCanvasKey = (event: React.KeyboardEvent) => {
    if (event.target !== event.currentTarget) return;
    const next = panByKey(view.current, event.key);
    if (next !== view.current) {
      event.preventDefault();
      view.current = next;
      apply();
    } else if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      zoomAt(1.25, viewportSize().w / 2, viewportSize().h / 2);
    } else if (event.key === "-") {
      event.preventDefault();
      zoomAt(0.8, viewportSize().w / 2, viewportSize().h / 2);
    }
  };

  const startDrag = (event: React.PointerEvent) => {
    if (event.button !== 0) return;
    const origin = {
      mx: event.clientX,
      my: event.clientY,
      vx: view.current.x,
      vy: view.current.y,
    };
    dragged.current = false;
    const move = (e: PointerEvent) => {
      const dx = e.clientX - origin.mx;
      const dy = e.clientY - origin.my;
      if (Math.abs(dx) + Math.abs(dy) > 4) dragged.current = true;
      if (dragged.current) {
        view.current.x = origin.vx + dx;
        view.current.y = origin.vy + dy;
        apply();
      }
    };
    const up = () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      setTimeout(() => (dragged.current = false), 0);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  if (!board.graph) return <NoData what="map" />;
  const columns = layout.columns.map((slot) => ({
    type: slot.column,
    x: slot.x,
  }));
  const columnOf = (node: GraphNode) => mapColumnOf(node, tagsAreWaypoints);
  return (
    <div className="mission-stack">
      <div className="mission-map-tools">
        <span className="mission-chip-stat">
          <b>
            {(board.stories ?? []).filter((s) => s.current === "build").length}
          </b>{" "}
          stories in build
        </span>
        <span className="mission-chip-stat">
          <b>
            {(board.stories ?? []).filter((s) => s.current === "review").length}
          </b>{" "}
          in review
        </span>
        <label>
          <input
            type="checkbox"
            checked={hideFinished}
            onChange={(e) => setHideFinished(e.target.checked)}
          />{" "}
          Hide finished stories
        </label>
        <label>
          <input
            type="checkbox"
            checked={hideJobs}
            onChange={(e) => setHideJobs(e.target.checked)}
          />{" "}
          Hide jobs
        </label>
        <span className="mission-map-zoom" role="group" aria-label="Zoom">
          <button
            type="button"
            aria-label="Zoom out"
            onClick={() =>
              zoomAt(
                0.8,
                (wrap.current?.clientWidth ?? 0) / 2,
                (wrap.current?.clientHeight ?? 0) / 2,
              )
            }
          >
            −
          </button>
          <button
            type="button"
            aria-label="Zoom in"
            onClick={() =>
              zoomAt(
                1.25,
                (wrap.current?.clientWidth ?? 0) / 2,
                (wrap.current?.clientHeight ?? 0) / 2,
              )
            }
          >
            +
          </button>
          <button type="button" onClick={fit}>
            Fit
          </button>
        </span>
      </div>
      <Legend />
      <p className="mission-note">
        Drag or scroll to pan. Hold Ctrl or Cmd and scroll, or use the buttons,
        to zoom. With the map focused, arrow keys pan and + and − zoom. A dashed
        moving line is a live job.
      </p>
      {layout.nodes.length === 0 ? (
        <Empty>
          {emptyText({
            base: "The board has nothing to draw yet.",
            noun: "node",
            unfiltered: board.graph.nodes.length,
            filters: {
              query,
              milestone: scope.milestone !== null,
              toggles: hideFinished || hideJobs,
            },
          })}
        </Empty>
      ) : (
        <div className="mission-map-frame">
          <div className="mission-map-heads" ref={heads} aria-hidden="true">
            {columns.map((column) => (
              <span key={column.type} data-x={column.x}>
                {COLUMN_TITLES[column.type]}
              </span>
            ))}
          </div>
          <div
            className="mission-map"
            ref={wrap}
            tabIndex={0}
            role="group"
            aria-label="Map canvas. Arrow keys pan, plus and minus zoom."
            onKeyDown={onCanvasKey}
          >
            <svg
              role="group"
              aria-label="Flow of jobs, stories, roadmap items, milestones, releases and launch"
              className={chain ? "has-focus" : undefined}
              onPointerDown={startDrag}
            >
              <g ref={group} transform="translate(0 0) scale(1)">
                {layout.edges.map((edge) => (
                  <path
                    key={`${edge.from}>${edge.to}`}
                    d={edge.path}
                    className={`map-edge${edge.live ? " live" : ""}${
                      chain && !(chain.has(edge.from) && chain.has(edge.to))
                        ? " dim"
                        : ""
                    }`}
                  />
                ))}
                {layout.nodes.map(({ node, x, y, w, h }) => {
                  const sub = nodeFact(board, node);
                  const destination = node.id === LAUNCH_NODE_ID;
                  const conditions = destination
                    ? launchConditions(board)
                    : null;
                  return (
                    <g
                      key={node.id}
                      role="button"
                      tabIndex={0}
                      aria-label={`${node.label}, ${node.type}, ${node.status}`}
                      className={`map-node st-${node.status}${
                        destination ? " destination" : ""
                      }${chain ? (chain.has(node.id) ? " lit" : " dim") : ""}`}
                      transform={`translate(${x} ${y})`}
                      onMouseEnter={() => setFocus(node.id)}
                      onMouseLeave={() => setFocus(null)}
                      onFocus={() => {
                        setFocus(node.id);
                        reveal({ x, y, w, h });
                      }}
                      onBlur={() => setFocus(null)}
                      onClick={(event) => {
                        if (!dragged.current)
                          open(
                            node.id,
                            event.currentTarget as unknown as HTMLElement,
                          );
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          open(
                            node.id,
                            event.currentTarget as unknown as HTMLElement,
                          );
                        }
                      }}
                    >
                      <title>
                        {node.detail
                          ? `${node.label}: ${node.detail}`
                          : node.label}
                      </title>
                      <rect width={w} height={h} rx={8} />
                      <text
                        x={12}
                        y={destination ? 22 : 19}
                        className="map-label"
                      >
                        {clip(node.label, w)}
                      </text>
                      <text
                        x={12}
                        y={destination ? 40 : 35}
                        className="map-sub"
                      >
                        {clip(sub, w, 5.8)}
                      </text>
                      {conditions && (
                        <text x={12} y={56} className="map-sub">
                          {clip(conditions, w, 5.8)}
                        </text>
                      )}
                    </g>
                  );
                })}
              </g>
            </svg>
          </div>
          <details className="mission-map-list">
            <summary>List of map nodes</summary>
            {columns.map((column) => (
              <section key={column.type}>
                <h4>{COLUMN_TITLES[column.type]}</h4>
                <ul>
                  {layout.nodes
                    .filter((placed) => columnOf(placed.node) === column.type)
                    .map(({ node }) => (
                      <li key={node.id}>
                        <button
                          type="button"
                          onClick={(event) =>
                            open(node.id, event.currentTarget)
                          }
                        >
                          {node.label}
                          <small>
                            {" "}
                            · {node.status} · {nodeFact(board, node)}
                          </small>
                        </button>
                      </li>
                    ))}
                </ul>
              </section>
            ))}
          </details>
        </div>
      )}
    </div>
  );
}
