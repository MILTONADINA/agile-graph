import { round1 } from "./roadmap.js";
import type {
  Architecture,
  ArchitectureFile,
  EvaluatedItem,
  MissionCheck,
  RoleCard,
} from "./types.js";

/** Layout is authored; every progress and status here is computed. */
export function evaluateArchitecture(
  file: ArchitectureFile | null,
  items: EvaluatedItem[],
  checks: MissionCheck[] = [],
  roles: RoleCard[] = [],
): { architecture: Architecture | null; problems: string[] } {
  if (!file) return { architecture: null, problems: [] };
  const byId = new Map<string, EvaluatedItem>();
  for (const item of items) if (item.id) byId.set(item.id, item);
  const problems: string[] = [];
  const boxes = file.boxes.map((box) => {
    const flags: string[] = [];
    const people = box.kind === "people";
    if (box.items.length === 0 && !people && !box.live)
      flags.push("lists no roadmap item");
    for (const id of box.items)
      if (!byId.has(id)) flags.push(`lists unknown item ${id}`);
    if (!file.bands.includes(box.band))
      flags.push(`names unknown band ${box.band}`);
    if (people && !box.role) flags.push("a people box names no role");
    return { ...box, flags, items: [...box.items] };
  });
  const arrows: Architecture["arrows"] = [];
  for (const arrow of file.arrows) {
    const from = boxes.find((box) => box.id === arrow.from);
    const to = boxes.find((box) => box.id === arrow.to);
    if (from && to) {
      arrows.push({ ...arrow });
      continue;
    }
    problems.push(
      `architecture: arrow ${arrow.from} to ${arrow.to} names an unknown box`,
    );
    from?.flags.push(`arrow to unknown box ${arrow.to}`);
    to?.flags.push(`arrow from unknown box ${arrow.from}`);
  }
  return {
    architecture: {
      bands: [...file.bands],
      arrows,
      boxes: boxes.map((box) => {
        const kind = box.kind ?? "system";
        // Weighted mean of what counts, by item weight. An unknown item
        // counts as no progress: missing evidence is never done.
        const known = box.items.flatMap((id) => {
          const weight = byId.get(id)?.weight;
          return weight === undefined ? [] : [weight];
        });
        // An unknown item weighs as much as the average known one.
        const unknownWeight = known.length
          ? known.reduce((sum, weight) => sum + weight, 0) / known.length
          : 1;
        const weights = box.items.map(
          (id) => byId.get(id)?.weight ?? unknownWeight,
        );
        const total = weights.reduce((sum, weight) => sum + weight, 0);
        const weighted = box.items.length
          ? total > 0
            ? box.items.reduce(
                (sum, id, index) =>
                  sum + weights[index]! * (byId.get(id)?.countedProgress ?? 0),
                0,
              ) / total
            : 0
          : null;
        const progress =
          kind === "people" || weighted === null ? null : round1(weighted);
        const card = box.role
          ? roles.find((role) => role.id === box.role)
          : undefined;
        const live = box.live
          ? checks.find((check) => check.id === box.live!.check)
          : undefined;
        const computed: Architecture["boxes"][number]["status"] =
          box.flags.length > 0
            ? "flagged"
            : progress === 100
              ? "done"
              : progress !== null && progress > 0
                ? "active"
                : "todo";
        // A box bound to a self-check shows that check's state right now.
        const status: Architecture["boxes"][number]["status"] =
          box.flags.length > 0
            ? "flagged"
            : live
              ? live.status === "red"
                ? "flagged"
                : live.status === "green"
                  ? "done"
                  : live.status === "accepted"
                    ? "active"
                    : "todo"
              : computed;
        return {
          ...box,
          kind,
          progress,
          status,
          itemNames: box.items.map((id) => byId.get(id)?.name ?? id),
          ...(card ? { owes: { ...card.owes } } : {}),
        };
      }),
    },
    problems,
  };
}
