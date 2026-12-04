import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { GraphNode } from "../types";
import {
  LAUNCH_NODE_ID,
  chainOf,
  layoutMap,
  mapColumnOf,
  mapFit,
} from "../view-model";
import { emptyText } from "./empty";
import {
  badgeText,
  jobBadges,
  launchConditions,
  mapGraph,
  nodeEntity,
  nodeFact,
  nodeLabel,
  noStoryIds,
  unplannedCount,
  wrapLabel,
} from "./map-model";
import {
  headingX,
  panByKey,
  revealNode,
  topologyKey,
  type MapView as View,
} from "./viewport";
import { Empty, Legend, NoData, useOpen, type ViewProps } from "./parts";

export { launchConditions, mapGraph, nodeFact };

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

export function MapView({ board, scope, query }: ViewProps) {
  const open = useOpen();
  const [hideFinished, setHideFinished] = useState(true);
  const [showJobs, setShowJobs] = useState(false);
  const hideJobs = !showJobs;
  const [focus, setFocus] = useState<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const group = useRef<SVGGElement>(null);
  const heads = useRef<HTMLDivElement>(null);
  const view = useRef<View>({ x: 0, y: 0, k: 1 });
  const fitted = useRef<string | null>(null);
  const dragged = useRef(false);
  const graph = useMemo(
    () =>
      mapGraph(board, scope, query, {
        hideFinished,
        hideJobs,
      }),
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
        {
          hideFinished,
          hideJobs,
          milestone: scope.milestone?.id ?? null,
        },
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
  const badges = jobBadges(board, scope);
  const noStory = noStoryIds(board);
  const shownNodes = layout.nodes.map((placed) => placed.node);
  const noStoryShown = shownNodes.some((node) => noStory.has(node.id));
  const badgesShown = shownNodes.some((node) => badges.has(node.id));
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
            checked={showJobs}
            onChange={(e) => setShowJobs(e.target.checked)}
          />{" "}
          Show the Jobs column (job names)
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
      {(unplannedCount(shownNodes) > 0 || noStoryShown || badgesShown) && (
        <ul className="mission-legend" aria-label="Legend: map nodes">
          {unplannedCount(shownNodes) > 0 && (
            <li>
              <span className="bd-unplanned-key" aria-hidden="true" /> dashed:
              not planned yet (no story, not finished)
            </li>
          )}
          {noStoryShown && (
            <li>
              <span className="bd-nostory-key" aria-hidden="true" /> solid, no
              story: proven without a story
            </li>
          )}
          {badgesShown && (
            <li>
              <span className="bd-badge-key" aria-hidden="true" /> n jobs on a
              story; highlighted when one is running
            </li>
          )}
        </ul>
      )}
      <p className="bd-map-count">
        Showing {layout.nodes.length} of {board.graph.nodes.length} nodes
        {hideFinished || hideJobs
          ? " (finished stories and the Jobs column are folded away; use the boxes above to change that)"
          : ""}
        .
      </p>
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
              toggles: hideFinished,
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
            style={{ height: `min(${Math.ceil(layout.height) + 24}px, 70vh)` }}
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
                  const badge = badges.get(node.id);
                  const title = nodeLabel(board, node);
                  const destination = node.id === LAUNCH_NODE_ID;
                  const conditions = destination
                    ? launchConditions(board)
                    : null;
                  return (
                    <g
                      key={node.id}
                      role="button"
                      tabIndex={0}
                      aria-label={`${title}, ${node.type}, ${node.status}${
                        badge ? `, ${badgeText(badge)}` : ""
                      }${noStory.has(node.id) ? ", no story" : ""}`}
                      className={`map-node st-${node.status}${
                        destination ? " destination" : ""
                      }${node.unplanned ? " unplanned" : ""}${
                        noStory.has(node.id) ? " nostory" : ""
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
                            nodeEntity(node),
                            event.currentTarget as unknown as HTMLElement,
                          );
                      }}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" || event.key === " ") {
                          event.preventDefault();
                          open(
                            nodeEntity(node),
                            event.currentTarget as unknown as HTMLElement,
                          );
                        }
                      }}
                    >
                      <title>
                        {node.detail ? `${title}: ${node.detail}` : title}
                      </title>
                      <rect width={w} height={h} rx={8} />
                      {wrapLabel(title, w).map((line, row) => (
                        <text
                          key={row}
                          x={12}
                          y={destination ? 22 : 18 + row * 14}
                          className="map-label"
                        >
                          {line}
                        </text>
                      ))}
                      <text
                        x={12}
                        y={destination ? 40 : 50}
                        className="map-sub"
                      >
                        {wrapLabel(sub, w, 5.8)[0]}
                      </text>
                      {badge && (
                        <g
                          className={`map-badge${badge.live > 0 ? " live" : ""}`}
                          transform={`translate(${w - 58} -17)`}
                        >
                          <rect width={52} height={16} rx={8} />
                          <text x={26} y={11.5} textAnchor="middle">
                            {badgeText(badge)}
                          </text>
                        </g>
                      )}
                      {conditions && (
                        <text x={12} y={56} className="map-sub">
                          {wrapLabel(conditions, w, 5.8)[0]}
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
                            open(nodeEntity(node), event.currentTarget)
                          }
                        >
                          {nodeLabel(board, node)}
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
