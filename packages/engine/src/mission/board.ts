import { collect, defaultCollectors } from "./collectors.js";
import { loadConfig } from "./config.js";
import { evaluate } from "./evaluate.js";
import type { Collectors, MissionBoard } from "./types.js";

/** The one path from evidence to board: the CLI and the dashboard both use it. */
export async function loadBoard(
  root: string,
  collectors: Collectors = defaultCollectors(root),
): Promise<MissionBoard> {
  const config = await loadConfig(root);
  return evaluate(
    await collect(root, config, collectors),
    config,
    collectors.now(),
  );
}

/**
 * The dashboard polls every few seconds, and a board read runs git, the
 * process list and, when configured, `gh`. One read is shared for a short
 * time; every value still carries the time it was observed.
 */
export function cachedBoard(
  root: string,
  ttlMs = 10_000,
  load: (root: string) => Promise<MissionBoard> = loadBoard,
  clock: () => number = Date.now,
): () => Promise<MissionBoard> {
  let at = -Infinity;
  let pending: Promise<MissionBoard> | undefined;
  return () => {
    if (!pending || clock() - at >= ttlMs) {
      at = clock();
      const read = load(root);
      pending = read;
      // A failed read is not kept: the next request tries again.
      read.catch(() => {
        if (pending === read) pending = undefined;
      });
    }
    return pending;
  };
}
