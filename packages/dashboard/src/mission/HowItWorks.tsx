import { useEffect, useMemo, useRef, useState } from "react";
import type { Architecture, ArchitectureBox, MissionBoard } from "../types";
import {
  missionMatches,
  routeArrows,
  type Rect,
  type RoutedArrow,
} from "../view-model";
import { allItems, boxStatus, entityKey } from "./entities";
import { Bar } from "./parts";
import { inScope } from "./scope";
import { Empty, Hit, NoData, type ViewProps } from "./parts";

const EXAMPLE = `{
  "bands": ["Interface", "Core"],
  "boxes": [
    { "id": "page", "title": "Board page", "band": "Interface",
      "items": ["board-page"] },
    { "id": "reader", "title": "Reader", "band": "Core",
      "items": ["reader"] }
  ],
  "arrows": [{ "from": "page", "to": "reader", "label": "reads" }]
}`;

/** How many of a box's roadmap items are proven done. */
export function proven(board: MissionBoard, box: ArchitectureBox): number {
  const items = allItems(board);
  return box.items.filter((id) =>
    items.some((e) => e.item.id === id && e.item.countedProgress >= 100),
  ).length;
}

export function boxMatches(box: ArchitectureBox, query: string): boolean {
  return missionMatches(query, [
    box.title,
    box.subtitle,
    box.id,
    box.band,
    ...box.items,
  ]);
}

function Arrows({
  arrows,
  bands,
  boxBand,
  grid,
  data,
  filterKey,
}: {
  arrows: Architecture["arrows"];
  bands: string[];
  boxBand: Map<string, string>;
  grid: React.RefObject<HTMLDivElement | null>;
  data: unknown;
  filterKey: string;
}) {
  const [routes, setRoutes] = useState<RoutedArrow[]>([]);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const root = grid.current;
    if (!root) return;
    const measure = () => {
      const base = root.getBoundingClientRect();
      const rel = (el: Element): Rect => {
        const r = el.getBoundingClientRect();
        return {
          x: r.left - base.left,
          y: r.top - base.top,
          w: r.width,
          h: r.height,
        };
      };
      const bandRects = bands.map((name) => {
        const el = [...root.querySelectorAll("[data-band]")].find(
          (node) => (node as HTMLElement).dataset.band === name,
        );
        return el ? rel(el) : { x: 0, y: 0, w: 0, h: 0 };
      });
      const boxes = new Map<string, { rect: Rect; band: number }>();
      root.querySelectorAll<HTMLElement>("[data-box]").forEach((el) => {
        const id = el.dataset.box ?? "";
        boxes.set(id, {
          rect: rel(el),
          band: Math.max(0, bands.indexOf(boxBand.get(id) ?? "")),
        });
      });
      setRoutes(routeArrows(boxes, bandRects, arrows));
      setSize({ w: base.width, h: base.height });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [arrows, bands, boxBand, grid, data, filterKey]);
  return (
    <svg
      className="mission-arch-arrows"
      width={size.w}
      height={size.h}
      aria-hidden="true"
    >
      <defs>
        <marker
          id="arch-arrow"
          viewBox="0 0 10 10"
          refX="9"
          refY="5"
          markerWidth="7"
          markerHeight="7"
          orient="auto"
        >
          <path d="M0 0L10 5L0 10z" className="arch-head" />
        </marker>
      </defs>
      {routes.map((route) => (
        <g key={route.key}>
          <path
            d={`M${route.points.map((p) => `${p.x} ${p.y}`).join("L")}`}
            markerEnd="url(#arch-arrow)"
            className="arch-line"
          />
          {route.label && route.pill && (
            <g className="arch-pill">
              <rect
                x={route.pill.x}
                y={route.pill.y}
                width={route.pill.w}
                height={route.pill.h}
                rx={9}
              />
              <text
                x={route.pill.x + route.pill.w / 2}
                y={route.pill.y + route.pill.h / 2 + 4}
                className="arch-label"
                textAnchor="middle"
              >
                {route.label}
              </text>
            </g>
          )}
        </g>
      ))}
    </svg>
  );
}

export function HowItWorksView({ board, scope, query }: ViewProps) {
  const grid = useRef<HTMLDivElement>(null);
  const { architecture } = board;
  const bandList = useMemo(
    () =>
      !architecture
        ? []
        : architecture.bands.length
          ? architecture.bands
          : [...new Set(architecture.boxes.map((box) => box.band))],
    [architecture],
  );
  const boxBand = useMemo(
    () => new Map((architecture?.boxes ?? []).map((box) => [box.id, box.band])),
    [architecture],
  );
  if (architecture === undefined) return <NoData what="architecture" />;
  if (architecture === null)
    return (
      <div className="mission-empty-block">
        <Empty>
          No architecture map is set up. Add an <code>architecture.json</code>{" "}
          file to the mission folder; only the layout is written by hand, and
          each box&apos;s status is worked out from its roadmap items.
        </Empty>
        <pre className="mission-example">{EXAMPLE}</pre>
      </div>
    );
  const visible = (box: ArchitectureBox) =>
    boxMatches(box, query) &&
    (!scope.items || box.items.some((id) => inScope(scope.items, id)));
  const bands = bandList;
  return (
    <div className="mission-stack">
      <ul className="mission-legend" aria-label="Legend">
        {(["done", "active", "todo", "flagged"] as const).map((status) => (
          <li key={status}>
            <span
              className={`mission-state st-${boxStatus({ status }).state}`}
              aria-hidden="true"
            />{" "}
            {status}
          </li>
        ))}
      </ul>
      <div className="mission-arch" ref={grid}>
        {bands.map((band) => {
          const boxes = architecture.boxes.filter(
            (box) => box.band === band && visible(box),
          );
          return (
            <section
              key={band}
              data-band={band}
              className="mission-band"
              aria-label={band}
            >
              <h3 className="mission-band-title">{band}</h3>
              <div className="mission-band-boxes">
                {boxes.length === 0 && (
                  <span className="mission-evidence">No box here.</span>
                )}
                {boxes.map((box) => (
                  <div
                    key={box.id}
                    data-box={box.id}
                    className={`mission-box st-${boxStatus(box).state}`}
                  >
                    <Hit entity={entityKey("box", box.id)}>
                      <span className="mission-item-head">
                        <span>{box.title}</span>
                        <b>
                          {box.progress === null
                            ? "no item"
                            : `${Math.round(box.progress)}%`}
                        </b>
                      </span>
                      {box.subtitle && (
                        <span className="mission-evidence">{box.subtitle}</span>
                      )}
                      <span className="mission-evidence">
                        {box.status}
                        {box.items.length > 0
                          ? ` · ${box.items.join(", ")}`
                          : ""}
                      </span>
                      {box.items.length > 0 && (
                        <>
                          <Bar
                            share={box.progress ?? 0}
                            label={`${box.title} progress`}
                            decorative
                          />
                          <span className="mission-evidence">
                            {proven(board, box)} of {box.items.length} items
                            proven
                          </span>
                        </>
                      )}
                      {box.flags.length > 0 && (
                        <span className="mission-flag">
                          {box.flags.join("; ")}
                        </span>
                      )}
                    </Hit>
                  </div>
                ))}
              </div>
            </section>
          );
        })}
        <Arrows
          arrows={architecture.arrows}
          bands={bandList}
          boxBand={boxBand}
          grid={grid}
          data={architecture.boxes}
          filterKey={`${query}|${scope.milestone?.id ?? ""}`}
        />
      </div>
    </div>
  );
}
