import type { MissionBoard, MissionJob, RoleCard, RoleKind } from "../types";
import { missionAgo } from "../view-model";
import { duration, effortLabel } from "./board-model";
import { LIVE } from "./entities";
import { plainWatchState } from "./plain-time";

/** Roles that always stay full size, even when nothing is owed or live. */
export const ALWAYS_FULL: ReadonlySet<string> = new Set([
  "orchestrator",
  "verifier",
  "release",
]);

/** How a card is worded: the engine says, an older engine is guessed. */
export function roleKind(role: RoleCard): RoleKind {
  if (role.kind) return role.kind;
  return role.id === "owner"
    ? "person"
    : role.id === "orchestrator"
      ? "session"
      : role.id === "watch"
        ? "service"
        : "jobs";
}

/** The sources a card could not read, or null when nothing is unknown. */
export function unknownSources(role: RoleCard): string | null {
  const flags = [role.owes.unknown, role.incomplete];
  if (!flags.some((flag) => flag === true || Array.isArray(flag))) return null;
  const names = flags.flatMap((flag) => (Array.isArray(flag) ? flag : []));
  const unique = [...new Set(names)];
  return unique.length > 0 ? unique.join(", ") : "its sources";
}

const entryText = (entry: RoleCard["filledBy"][number]): string => {
  const effort = effortLabel(entry.effort);
  return `${entry.engine} · ${entry.model}${effort ? ` · ${effort}` : ""}${
    entry.jobs > 1 ? ` (${entry.jobs} jobs)` : ""
  }`;
};

/** When the role last finished a job, in plain words, or null. */
export function lastJobText(
  board: MissionBoard,
  role: RoleCard,
): string | null {
  const now = Date.parse(board.observedAt);
  const stamps = board.jobs
    .filter((job: MissionJob) => job.role === role.id && !LIVE.has(job.state))
    .map((job) => job.finishedAt ?? job.started)
    .filter((iso) => Number.isFinite(Date.parse(iso)))
    .sort((a, b) => Date.parse(b) - Date.parse(a));
  return stamps[0] ? missionAgo(stamps[0], now) : null;
}

export interface RoleView {
  kind: RoleKind;
  /** One short line, the evidence for idle; null for a full card. */
  dimmed: string | null;
  /** Who fills it: the top two, and the rest behind a disclosure. */
  filled: { top: string[]; more: string[] };
  /** The big number, or "?" when the debt is unknown. */
  count: string;
  unknown: string | null;
  /** "working now" / "decisions today": absent for a person or a service. */
  today: string | null;
}

export function roleView(board: MissionBoard, role: RoleCard): RoleView {
  const kind = roleKind(role);
  const now = Date.parse(board.observedAt);
  const sources = unknownSources(role);
  const lines =
    kind === "person"
      ? role.filledBy.map((entry) => entry.model).filter(Boolean)
      : kind === "service"
        ? [
            plainWatchState(
              role.filledBy.map((entry) => entry.model).join("; ") ||
                "not running",
              now,
            ),
          ]
        : kind === "session"
          ? role.filledBy.length > 0
            ? role.filledBy.map(entryText)
            : ["the orchestrating session"]
          : role.filledBy.length > 0
            ? role.filledBy.map(entryText)
            : ["Nobody has run a job for it today"];
  const today =
    kind === "person" || kind === "service"
      ? null
      : kind === "session"
        ? (role.todayLabel ?? `${role.today.jobs} decisions today`)
        : `${role.live} working now · ${role.today.jobs} finished today${
            role.today.seconds > 0 ? ` (${duration(role.today.seconds)})` : ""
          }`;
  const idle =
    !ALWAYS_FULL.has(role.id) &&
    sources === null &&
    role.owes.count === 0 &&
    role.live === 0;
  const last = lastJobText(board, role);
  const dimmed = !idle
    ? null
    : kind === "person"
      ? "nothing is owed to the owner"
      : kind === "service"
        ? lines[0]!
        : role.today.jobs > 0
          ? `${role.today.jobs} finished today, nothing owed`
          : last
            ? `no job today; last one ${last}`
            : "no job recorded yet";
  return {
    kind,
    dimmed,
    filled: { top: lines.slice(0, 2), more: lines.slice(2) },
    count:
      sources !== null && role.owes.count === 0 ? "?" : String(role.owes.count),
    unknown: sources === null ? null : `unknown: could not read ${sources}`,
    today,
  };
}
