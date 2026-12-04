import { useEffect, useRef, useState } from "react";
import type { Architecture, ArchitectureBox } from "../types";
import { missionMatches, rectEdgePoint } from "../view-model";
import { boxStatus, entityKey } from "./entities";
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

interface Line {
  key: string;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  label?: string;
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
  grid,
  data,
  filterKey,
}: {
  arrows: Architecture["arrows"];
  grid: React.RefObject<HTMLDivElement | null>;
  data: unknown;
  filterKey: string;
}) {
  const [lines, setLines] = useState<Line[]>([]);
  const [size, setSize] = useState({ w: 0, h: 0 });
  useEffect(() => {
    const root = grid.current;
    if (!root) return;
    const measure = () => {
      const base = root.getBoundingClientRect();
      const rects = new Map<
        string,
        { x: number; y: number; w: number; h: number }
      >();
      root.querySelectorAll<HTMLElement>("[data-box]").forEach((el) => {
        const r = el.getBoundingClientRect();
        rects.set(el.dataset.box ?? "", {
          x: r.left - base.left,
          y: r.top - base.top,
          w: r.width,
          h: r.height,
        });
      });
      const next: Line[] = [];
      for (const arrow of arrows) {
        const a = rects.get(arrow.from);
        const b = rects.get(arrow.to);
        if (!a || !b) continue;
        const start = rectEdgePoint(a, { x: b.x + b.w / 2, y: b.y + b.h / 2 });
        const end = rectEdgePoint(b, { x: a.x + a.w / 2, y: a.y + a.h / 2 });
        next.push({
          key: `${arrow.from}>${arrow.to}`,
          x1: start.x,
          y1: start.y,
          x2: end.x,
          y2: end.y,
          label: arrow.label,
        });
      }
      setLines(next);
      setSize({ w: base.width, h: base.height });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(root);
    return () => observer.disconnect();
  }, [arrows, grid, data, filterKey]);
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
      {lines.map((line) => (
        <g key={line.key}>
          <line
            x1={line.x1}
            y1={line.y1}
            x2={line.x2}
            y2={line.y2}
            markerEnd="url(#arch-arrow)"
            className="arch-line"
          />
          {line.label && (
            <text
              x={(line.x1 + line.x2) / 2}
              y={(line.y1 + line.y2) / 2 - 4}
              className="arch-label"
              textAnchor="middle"
            >
              {line.label}
            </text>
          )}
        </g>
      ))}
    </svg>
  );
}

export function HowItWorksView({ board, scope, query }: ViewProps) {
  const grid = useRef<HTMLDivElement>(null);
  const { architecture } = board;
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
  const bands = architecture.bands.length
    ? architecture.bands
    : [...new Set(architecture.boxes.map((box) => box.band))];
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
            <section key={band} className="mission-band" aria-label={band}>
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
          grid={grid}
          data={architecture.boxes}
          filterKey={`${query}|${scope.milestone?.id ?? ""}`}
        />
      </div>
    </div>
  );
}
