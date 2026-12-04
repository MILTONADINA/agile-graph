import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { GraphEdge, GraphNode, MissionBoard } from "../types";
import { MAP_COLUMNS, chainOf, layoutMap, missionMatches } from "../view-model";
import { allItems, parseKey } from "./entities";
import { inScope, type Scope } from "./scope";
import { Empty, Legend, NoData, useOpen, type ViewProps } from "./parts";

const COLUMN_TITLES: Record<string, string> = {
  job: "Jobs",
  story: "Stories",
  item: "Roadmap items",
  milestone: "Milestones",
  release: "Release",
};
const LABEL_CHARS = 24;
const MIN_ZOOM = 0.15;
const MAX_ZOOM = 3;

const clip = (text: string) =>
  text.length > LABEL_CHARS ? `${text.slice(0, LABEL_CHARS - 1)}…` : text;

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

export function MapStats({ board }: { board: MissionBoard }) {
  const stories = board.stories ?? [];
  const items = allItems(board);
  const tiles: [number | string, string][] = [
    [board.headline.liveJobs, "jobs working"],
    [stories.filter((s) => s.current === "build").length, "stories in build"],
    [stories.filter((s) => s.current === "review").length, "in review"],
    [
      `${items.filter((e) => e.item.countedProgress >= 100).length}/${items.length}`,
      "items proven",
    ],
  ];
  return (
    <dl className="mission-stats">
      {tiles.map(([value, label]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export function MapView({ board, scope, query }: ViewProps) {
  const open = useOpen();
  const [hideFinished, setHideFinished] = useState(false);
  const [hideJobs, setHideJobs] = useState(false);
  const [focus, setFocus] = useState<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const group = useRef<SVGGElement>(null);
  const view = useRef({ x: 0, y: 0, k: 1 });
  const dragged = useRef(false);
  const graph = useMemo(
    () => mapGraph(board, scope, query, { hideFinished, hideJobs }),
    [board, scope, query, hideFinished, hideJobs],
  );
  const layout = useMemo(() => layoutMap(graph.nodes, graph.edges), [graph]);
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
    const width = box?.clientWidth || 900;
    const height = box?.clientHeight || 520;
    const k = Math.max(
      MIN_ZOOM,
      Math.min(
        1.2,
        width / Math.max(1, layout.width),
        height / Math.max(1, layout.height),
      ),
    );
    view.current = {
      k,
      x: (width - layout.width * k) / 2,
      y: Math.max(0, (height - layout.height * k) / 2),
    };
    apply();
  }, [layout, apply]);
  useLayoutEffect(fit, [fit]);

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
  const columns = MAP_COLUMNS.flatMap((type) => {
    const first = layout.nodes.find((placed) => placed.node.type === type);
    return first ? [{ type, x: first.x }] : [];
  });
  return (
    <div className="mission-stack">
      <MapStats board={board} />
      <div className="mission-map-tools">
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
        to zoom. A dashed moving line is a live job.
      </p>
      {layout.nodes.length === 0 ? (
        <Empty>Nothing to draw with these filters.</Empty>
      ) : (
        <div className="mission-map" ref={wrap}>
          <svg
            role="group"
            aria-label="Flow of jobs, stories, roadmap items, milestones and release"
            className={chain ? "has-focus" : undefined}
            onPointerDown={startDrag}
          >
            <g ref={group} transform="translate(0 0) scale(1)">
              {columns.map((column) => (
                <text
                  key={column.type}
                  className="map-head"
                  x={column.x}
                  y={16}
                >
                  {COLUMN_TITLES[column.type]}
                </text>
              ))}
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
                const sub = `${node.type}${
                  node.progress === undefined
                    ? ""
                    : ` · ${Math.round(node.progress)}%`
                }`;
                return (
                  <g
                    key={node.id}
                    role="button"
                    tabIndex={0}
                    aria-label={`${node.label}, ${node.type}, ${node.status}`}
                    className={`map-node st-${node.status}${
                      chain ? (chain.has(node.id) ? " lit" : " dim") : ""
                    }`}
                    transform={`translate(${x} ${y})`}
                    onMouseEnter={() => setFocus(node.id)}
                    onMouseLeave={() => setFocus(null)}
                    onFocus={() => setFocus(node.id)}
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
                    <text x={12} y={19} className="map-label">
                      {clip(node.label)}
                    </text>
                    <text x={12} y={35} className="map-sub">
                      {sub}
                    </text>
                  </g>
                );
              })}
            </g>
          </svg>
        </div>
      )}
    </div>
  );
}
