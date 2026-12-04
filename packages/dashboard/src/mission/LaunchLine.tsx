import type { MissionBoard } from "../types";
import {
  LAUNCH_NODE_ID,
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

/** One continuous line from Start to the launch, with where the work stands. */
export function LaunchLine({
  board,
  compact = false,
}: {
  board: MissionBoard;
  compact?: boolean;
}) {
  const launch = board.launch;
  const plan = boardLinePlan(board);
  if (!launch || !plan) return null;
  const tags = releasedTags(board);
  const percent = formatPercent(launch.provenShare);
  return (
    <section
      className={`launch-line${compact ? " compact" : ""}`}
      aria-label="Path to launch"
    >
      {!compact && (
        <p className="ll-proven">
          <strong>{percent} proven done</strong>
        </p>
      )}
      <div className="ll-stage">
        <span
          className={`ll-here ll-${plan.align}`}
          style={{ left: `${plan.here}%` }}
        >
          You are here: {percent}
        </span>
        <div className="ll-track">
          <Bar share={plan.here} label="Path to launch" />
          {plan.markers.slice(0, -1).map((marker) => (
            <i
              key={marker.id}
              className="ll-tick"
              style={{ left: `${marker.left}%` }}
              aria-hidden="true"
            />
          ))}
          {plan.ticks.map((tick, index) => (
            <i
              key={tick.id}
              className="ll-rel"
              style={{ left: `calc(${tick.left}% - ${index * 3}px)` }}
              title={`Released: ${tick.label}`}
              aria-hidden="true"
            />
          ))}
          <i
            className="ll-pin"
            style={{ left: `${plan.here}%` }}
            aria-hidden="true"
          />
        </div>
        <div className="ll-marks">
          {plan.markers.slice(0, -1).map((marker, index) => (
            <span
              key={marker.id}
              className={`ll-mark${index % 2 === 1 ? " low" : ""}${
                marker.left > 85 ? " ll-end" : ""
              }`}
              style={{ left: `${marker.left}%` }}
            >
              <Hit
                entity={entityKey("milestone", marker.id)}
                label={`${marker.name}, ${formatPercent(marker.score)}, by ${marker.target}`}
              >
                <b>M{index + 1}</b> {formatPercent(marker.score)}
                <span className="ll-name">
                  {" "}
                  {marker.name} · by {marker.target}
                </span>
              </Hit>
            </span>
          ))}
        </div>
      </div>
      <div className="ll-ends">
        <span className="ll-start">Start</span>
        <Hit
          entity={entityKey("launch", "launch")}
          className="ll-flag"
          label={`Launch: ${launch.name}, target ${launch.target}`}
        >
          <span aria-hidden="true">⚑</span> {launch.name}
          <small> · target {launch.target}</small>
        </Hit>
      </div>
      {tags.length > 0 && (
        <p className="ll-released">
          Released:{" "}
          {tags.map((tag) => (
            <Hit key={tag.id} entity={tag.id} className="ll-chip">
              {tag.label}
            </Hit>
          ))}
        </p>
      )}
    </section>
  );
}
