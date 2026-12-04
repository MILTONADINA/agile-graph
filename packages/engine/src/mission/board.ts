import { collect, defaultCollectors } from "./collectors.js";
import { loadConfig } from "./config.js";
import { evaluate } from "./evaluate.js";
import type { Collectors, MissionBoard, MissionConfig } from "./types.js";

/** The one path from evidence to board: the CLI and the dashboard both use it. */
export async function loadBoard(
  root: string,
  collectors: Collectors = defaultCollectors(root),
  /** A configuration already loaded; the watcher passes one snapshot per poll. */
  config?: MissionConfig,
): Promise<MissionBoard> {
  config ??= await loadConfig(root);
  return evaluate(
    await collect(root, config, collectors),
    config,
    collectors.now(),
  );
}

/**
 * The dashboard polls every few seconds, and a board read runs git, the
 * process list and, when configured, `gh`. One read runs at a time and every
 * caller during it shares that read. A finished read is reused until the
 * interval has passed, counted from when the read settled, so a slow read
 * never causes another to start behind it. Every value still carries the
 * time it was observed.
 */
export function cachedBoard(
  root: string,
  ttlMs = 10_000,
  load: (root: string) => Promise<MissionBoard> = loadBoard,
  clock: () => number = Date.now,
): () => Promise<MissionBoard> {
  let settledAt = -Infinity;
  let board: MissionBoard | undefined;
  let inflight: Promise<MissionBoard> | undefined;
  return () => {
    if (inflight) return inflight;
    if (board && clock() - settledAt < ttlMs) return Promise.resolve(board);
    const read = load(root);
    inflight = read;
    read.then(
      (value) => {
        board = value;
        settledAt = clock();
        inflight = undefined;
      },
      () => {
        // A failed read is not kept: the next request tries again.
        board = undefined;
        inflight = undefined;
      },
    );
    return read;
  };
}
