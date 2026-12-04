import { useLayoutEffect, useRef, useState } from "react";
import type { MissionBoard } from "../types";
import {
  LAUNCH_NODE_ID,
  assignLabelRows,
  formatPercent,
  launchLinePlan,
  type LaunchLinePlan,
} from "../view-model";
import { entityKey } from "./entities";
import { Bar, Hit } from "./parts";

/** Release tags that exist on the board, with the milestones that link to them. */
export function releasedTags(
  board: MissionBoard,
): { id: string; label: string; milestones: string[] }[] {
  const graph = board.graph;
  if (!graph) return [];
  return graph.nodes
    .filter(
      (node) =>
        node.type === "release" &&
        node.id !== LAUNCH_NODE_ID &&
        node.status === "done",
    )
    .map((node) => ({
      id: node.id,
      label: node.label,
      milestones: graph.edges
        .filter(
          (edge) => edge.to === node.id && edge.from.startsWith("milestone:"),
        )
        .map((edge) => edge.from.slice("milestone:".length)),
    }));
}

/** The plan for the board's launch line, or null when there is no launch. */
export function boardLinePlan(board: MissionBoard): LaunchLinePlan | null {
  if (!board.launch) return null;
  return launchLinePlan(
    board.milestones,
    board.launch.provenShare,
    releasedTags(board),
  );
}

const GLYPH = 6.6;
/** Width a label takes, estimated from its text. */
export const labelWidth = (text: string): number =>
  Math.ceil(text.length * GLYPH) + 12;

/** One continuous line from Start to the launch, with where the work stands. */
export function LaunchLine({ board }: { board: MissionBoard }) {
  const stage = useRef<HTMLDivElement>(null);
  const [track, setTrack] = useState(700);
  useLayoutEffect(() => {
    const node = stage.current;
    if (!node) return;
    const measure = () => setTrack(node.clientWidth || 700);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(measure);
    watch.observe(node);
    return () => watch.disconnect();
  }, []);
  const launch = board.launch;
  const plan = boardLinePlan(board);
  if (!launch || !plan) return null;
  const percent = formatPercent(launch.provenShare);
  const marked = plan.markers.slice(0, -1);
  const slots = assignLabelRows(
    marked.map((marker, index) => ({
      left: marker.left,
      full: labelWidth(`M${index + 1} ${formatPercent(marker.score)}`),
      short: labelWidth(`M${index + 1}`),
    })),
    track,
  );
  const rows = Math.max(0, ...slots.map((slot) => slot.row + 1));
  return (
    <section className="launch-line" aria-label="Path to launch">
      <strong className="ll-proven">{percent} proven done</strong>
      <div className="ll-stage" ref={stage}>
        <span
          className={`ll-here ll-${plan.align}`}
          style={{ left: `${plan.here}%` }}
        >
          You are here: {percent}
        </span>
        <div className="ll-track">
          <Bar share={plan.here} label="Path to launch" />
          {marked.map((marker) => (
            <i
              key={marker.id}
              className="ll-tick"
              style={{ left: `${marker.left}%` }}
              aria-hidden="true"
            />
          ))}
          <i
            className="ll-pin"
            style={{ left: `${plan.here}%` }}
            aria-hidden="true"
          />
          {plan.ticks.map((tick, index) => (
            <Hit
              key={tick.id}
              entity={tick.id}
              className="ll-rel"
              label={`Released: ${tick.label}`}
            >
              <span
                className="ll-rel-dot"
                style={{ left: `calc(${tick.left}% - ${index * 8}px)` }}
                title={`Released: ${tick.label}`}
              />
            </Hit>
          ))}
        </div>
        <div className="ll-marks" style={{ height: `${rows * 14}px` }}>
          {marked.map((marker, index) => {
            const slot = slots[index]!;
            if (slot.row < 0) return null;
            const width = labelWidth(
              slot.showPercent
                ? `M${index + 1} ${formatPercent(marker.score)}`
                : `M${index + 1}`,
            );
            const centre = (marker.left / 100) * track;
            const shift =
              centre + width / 2 > track
                ? track - width
                : centre - width / 2 < 0
                  ? 0
                  : centre - width / 2;
            return (
              <span
                key={marker.id}
                className="ll-mark"
                style={{
                  left: `${shift}px`,
                  top: `${slot.row * 14}px`,
                  width: `${width}px`,
                }}
              >
                <Hit
                  entity={entityKey("milestone", marker.id)}
                  label={`${marker.name}, ${formatPercent(marker.score)}, by ${marker.target}`}
                >
                  <b>M{index + 1}</b>
                  {slot.showPercent && <> {formatPercent(marker.score)}</>}
                </Hit>
              </span>
            );
          })}
        </div>
      </div>
      <Hit
        entity={entityKey("launch", "launch")}
        className="ll-flag"
        label={`Launch: ${launch.name}, target ${launch.target}`}
      >
        <span aria-hidden="true">⚑</span> {launch.name}
        <small> · {launch.target}</small>
      </Hit>
    </section>
  );
}
