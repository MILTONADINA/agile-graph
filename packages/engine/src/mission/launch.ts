import type {
  BoardLaunch,
  EvaluatedItem,
  LaunchLine,
  MissionCheck,
  MissionSnapshot,
} from "./types.js";

/**
 * The launch definition, judged line by line. A line is met only when every
 * listed item is fully proven and every listed check is green; a line that
 * lists neither is never met, and an unknown id keeps its line open.
 */
export function evaluateLaunch(
  snapshot: MissionSnapshot,
  items: EvaluatedItem[],
  checks: MissionCheck[],
  provenShare: number,
): BoardLaunch | null {
  const launch = snapshot.roadmap?.launch;
  if (!launch) return null;
  const definition: LaunchLine[] = launch.definition.map((line) => {
    const listedItems = line.items ?? [];
    const listedChecks = line.checks ?? [];
    const itemRows = listedItems.map((id) => {
      const found = items.find((entry) => entry.id === id);
      return {
        id,
        name: found?.name ?? null,
        countedProgress: found?.countedProgress ?? 0,
        met: found !== undefined && found.countedProgress === 100,
      };
    });
    const checkRows = listedChecks.map((id) => {
      const found = checks.find((entry) => entry.id === id);
      return {
        id,
        status: found?.status ?? ("unknown" as const),
        met: found?.status === "green",
      };
    });
    const open = [
      ...itemRows
        .filter((row) => !row.met)
        .map((row) =>
          row.name === null
            ? `item ${row.id} is unknown`
            : `item ${row.id} is at ${Math.round(row.countedProgress)}%`,
        ),
      ...checkRows
        .filter((row) => !row.met)
        .map((row) =>
          row.status === "unknown"
            ? `check ${row.id} is unknown`
            : `check ${row.id} is ${row.status}`,
        ),
    ];
    const linked = itemRows.length + checkRows.length;
    const met = linked > 0 && open.length === 0;
    return {
      id: line.id,
      text: line.text,
      met,
      detail:
        linked === 0
          ? "no evidence is linked to this line"
          : met
            ? `${itemRows.length} items proven, ${checkRows.length} checks green`
            : open.join("; "),
      items: itemRows,
      checks: checkRows,
    };
  });
  return {
    name: launch.name,
    target: launch.target,
    provenShare,
    definition,
  };
}
