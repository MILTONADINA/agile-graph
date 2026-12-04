/** Which filters were on when a list came out empty. */
export interface ActiveFilters {
  query: string;
  milestone: boolean;
  /** Hide toggles, such as the map's. */
  toggles?: boolean;
}

/**
 * The text for an empty list. When the unfiltered list has entries the filter
 * hid them, and the text says so instead of claiming nothing exists.
 */
export function emptyText(opts: {
  /** What to say when there is nothing at all. */
  base: string;
  /** Singular noun, such as "red check". */
  noun: string;
  /** How many entries the list has with no filter on. */
  unfiltered: number;
  filters: ActiveFilters;
}): string {
  const { filters } = opts;
  const parts = [
    ...(filters.query.trim() ? ["this search"] : []),
    ...(filters.milestone ? ["the selected milestone"] : []),
    ...(filters.toggles ? ["the hide settings"] : []),
  ];
  if (opts.unfiltered === 0 || parts.length === 0) return opts.base;
  return `No ${opts.noun} matches ${parts.join(" and ")}.`;
}
