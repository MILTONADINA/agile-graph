/** The map transform: a screen point is `x + layoutX * k`. */
export interface MapView {
  x: number;
  y: number;
  k: number;
}
export interface Size {
  w: number;
  h: number;
}
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Identifies the set of drawn nodes and the filters that chose them. An
 * automatic fit runs only when this changes, so a data refresh that draws the
 * same nodes keeps the viewer's pan and zoom.
 */
export function topologyKey(
  ids: readonly string[],
  options: {
    hideFinished: boolean;
    hideJobs: boolean;
    milestone: string | null;
  },
): string {
  const sorted = [...ids].sort();
  return [
    options.milestone ?? "",
    options.hideFinished ? "1" : "0",
    options.hideJobs ? "1" : "0",
    sorted.join("\u0000"),
  ].join("\u0001");
}

/**
 * The transform that shows a node. A node that is fully inside the viewport
 * (with a margin) leaves the view untouched, the same object back; otherwise
 * the view moves the least it needs to, aligning the near edge when the node
 * is larger than the viewport.
 */
export function revealNode(
  view: MapView,
  viewport: Size,
  node: Rect,
  margin = 16,
): MapView {
  const axis = (offset: number, start: number, size: number, room: number) => {
    const from = offset + start * view.k;
    const to = from + size * view.k;
    if (to - from + 2 * margin > room) return offset + (margin - from);
    if (from < margin) return offset + (margin - from);
    if (to > room - margin) return offset + (room - margin - to);
    return offset;
  };
  const x = axis(view.x, node.x, node.w, viewport.w);
  const y = axis(view.y, node.y, node.h, viewport.h);
  return x === view.x && y === view.y ? view : { ...view, x, y };
}

const ARROWS: Record<string, [number, number]> = {
  ArrowLeft: [1, 0],
  ArrowRight: [-1, 0],
  ArrowUp: [0, 1],
  ArrowDown: [0, -1],
};

/** Arrow keys move the content like a scroll: Down shows what is below. */
export function panByKey(view: MapView, key: string, step = 60): MapView {
  const move = ARROWS[key];
  return move
    ? { ...view, x: view.x + move[0] * step, y: view.y + move[1] * step }
    : view;
}

/** Where a column heading sits: it follows its column through every transform. */
export const headingX = (view: MapView, columnX: number): number =>
  view.x + columnX * view.k;
