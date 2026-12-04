import type { Architecture, ArchitectureFile, EvaluatedItem } from "./types.js";

/** Layout is authored; every progress and status here is computed. */
export function evaluateArchitecture(
  file: ArchitectureFile | null,
  items: EvaluatedItem[],
): { architecture: Architecture | null; problems: string[] } {
  if (!file) return { architecture: null, problems: [] };
  const progress = new Map<string, number>();
  for (const item of items)
    if (item.id) progress.set(item.id, item.countedProgress);
  const problems: string[] = [];
  const boxes = file.boxes.map((box) => {
    const flags: string[] = [];
    if (box.items.length === 0) flags.push("lists no roadmap item");
    for (const id of box.items)
      if (!progress.has(id)) flags.push(`lists unknown item ${id}`);
    if (!file.bands.includes(box.band))
      flags.push(`names unknown band ${box.band}`);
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
        // An unknown item counts as no progress: missing evidence is never done.
        const lowest = box.items.length
          ? Math.min(...box.items.map((id) => progress.get(id) ?? 0))
          : null;
        return {
          ...box,
          progress: lowest,
          status:
            box.flags.length > 0
              ? ("flagged" as const)
              : lowest === 100
                ? ("done" as const)
                : lowest !== null && lowest > 0
                  ? ("active" as const)
                  : ("todo" as const),
        };
      }),
    },
    problems,
  };
}
