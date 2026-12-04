import type { ArchitectureBox, MissionBoard } from "../types";
import { formatPercent } from "../view-model";
import { allItems } from "./entities";

export interface BoxText {
  /** Up to two item names, then "+n more". */
  names: string;
  /** The weighted percent of the box's items, or null (a people box). */
  percent: number | null;
  proven: string;
  /** What a people box owes, in words. */
  owes: string | null;
  /** The state of a live check this box is bound to. */
  live: { title: string; status: string; red: boolean } | null;
}

/** The weighted share of the box's items that is proven. */
export function boxPercent(
  board: MissionBoard,
  box: ArchitectureBox,
): number | null {
  const items = allItems(board);
  const found = box.items.flatMap((id) => {
    const hit = items.find((entry) => entry.item.id === id)?.item;
    return hit ? [hit] : [];
  });
  const weight = found.reduce((sum, item) => sum + item.weight, 0);
  if (found.length === 0) return box.progress;
  if (weight <= 0)
    return found.reduce((sum, i) => sum + i.countedProgress, 0) / found.length;
  return (
    found.reduce((sum, item) => sum + item.weight * item.countedProgress, 0) /
    weight
  );
}

/** A people box stands for a role: it shows what is owed, not progress. */
export const isPeople = (box: ArchitectureBox): boolean =>
  box.kind === "people" || (box.kind === undefined && box.role !== undefined);

export function boxText(board: MissionBoard, box: ArchitectureBox): BoxText {
  const items = allItems(board);
  const names =
    box.itemNames && box.itemNames.length > 0
      ? box.itemNames
      : box.items.map(
          (id) => items.find((entry) => entry.item.id === id)?.item.name ?? id,
        );
  const shown = names.slice(0, 2).join(", ");
  const more = names.length - 2;
  const done = box.items.filter((id) =>
    items.some((e) => e.item.id === id && e.item.countedProgress >= 100),
  ).length;
  const people = isPeople(box);
  const check = box.live
    ? board.checks.find((entry) => entry.id === box.live!.check)
    : undefined;
  return {
    names: more > 0 ? `${shown} +${more} more` : shown,
    percent: people ? null : boxPercent(board, box),
    proven: `${done} of ${box.items.length} items proven`,
    owes:
      people && box.owes
        ? box.owes.unknown
          ? `unknown: could not read ${
              Array.isArray(box.owes.unknown)
                ? box.owes.unknown.join(", ")
                : "its sources"
            }`
          : `${box.owes.count} ${box.owes.label}`
        : null,
    live: check
      ? {
          title: check.title,
          status:
            check.status === "green"
              ? "passing"
              : check.status === "not-set-up"
                ? "not set up"
                : check.status,
          red: check.status === "red",
        }
      : null,
  };
}

/** Statuses used by the boxes shown, in legend order. */
export function statusesInUse(
  boxes: ArchitectureBox[],
  board: MissionBoard,
): ("done" | "active" | "todo" | "flagged")[] {
  const used = new Set(
    boxes.map((box) =>
      boxText(board, box).live?.red ? "flagged" : box.status,
    ),
  );
  return (["done", "active", "todo", "flagged"] as const).filter((status) =>
    used.has(status),
  );
}

export const percentText = (value: number | null): string =>
  value === null ? "" : formatPercent(value);
