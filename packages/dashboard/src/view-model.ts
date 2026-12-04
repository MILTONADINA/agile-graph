import type { AccountingSummary } from "./types";

export const number = (value: number) =>
  new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 }).format(value);
export const shortId = (value?: string | null) =>
  value ? value.slice(0, 8) : "Uncommitted";
export const readable = (value: string) => value.replace(/[_-]/g, " ");
export function date(value?: string, timeZone?: string) {
  if (!value) return "Not yet";
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime())
    ? value
    : parsed.toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        timeZoneName: "short",
        ...(timeZone ? { timeZone } : {}),
      });
}

export function accountingCost(summary: AccountingSummary | null | undefined) {
  if (!summary)
    return {
      label: "Ledger cost",
      value: "—",
      detail: "Awaiting call accounting",
    };
  if (!summary.callCount && !summary.untrackedRunCount)
    return {
      label: "Ledger cost",
      value: "—",
      detail: "No inference calls recorded",
    };
  if (summary.totals.costUsd === null)
    return {
      label: "Total cost unknown",
      value: "Unknown",
      detail: `Known subtotal $${summary.knownCostUsd.toFixed(4)}; some usage is unreported`,
    };
  return {
    label: summary.totals.estimated
      ? "Estimated total + reserves"
      : "Reported total cost",
    value: `$${summary.totals.costUsd.toFixed(4)}`,
    detail: `${number(summary.callCount)} ledger calls, counted once`,
  };
}

export function getError(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Something went wrong. Please try again.";
}

export const activeRun = (status: string) =>
  status === "running" || status === "verifying";

export interface MissionHeadline {
  percent: number;
  tone: "good" | "warn" | "bad";
  working: string;
  next: string | null;
}

/** The board's opening sentence, from proven work only. */
export function missionHeadline(board: {
  headline: {
    provenShare: number;
    liveJobs: number;
    nextMilestone: { name: string; target: string } | null;
  };
  checks: { status: string }[];
}): MissionHeadline {
  const percent = Math.round(board.headline.provenShare * 10) / 10;
  const red = board.checks.filter((check) => check.status === "red").length;
  const jobs = board.headline.liveJobs;
  const next = board.headline.nextMilestone;
  return {
    percent,
    tone: red > 0 ? (percent >= 100 ? "warn" : "bad") : "good",
    working: `${jobs} ${jobs === 1 ? "job is" : "jobs are"} working now; ${red} self-evaluation ${red === 1 ? "check is" : "checks are"} red.`,
    next: next ? `Next milestone: ${next.name}, target ${next.target}.` : null,
  };
}

/** Case-insensitive match of a filter against any of an entry's fields. */
export function missionMatches(
  query: string,
  parts: (string | undefined)[],
): boolean {
  const needle = query.trim().toLowerCase();
  return !needle || parts.some((part) => part?.toLowerCase().includes(needle));
}

/** An observation time in the reader's own time zone, with its zone name. */
export function missionTime(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return iso;
  return at.toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZoneName: "short",
  });
}

/** How long ago something happened, in the largest unit that reads naturally. */
export function missionAgo(iso: string, now: number): string {
  const then = Date.parse(iso);
  if (!Number.isFinite(then)) return iso;
  const minutes = Math.round((now - then) / 60_000);
  if (minutes < 0) return "in the future";
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48)
    return minutes % 60 && hours < 6
      ? `${hours} h ${minutes % 60} min ago`
      : `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** Where each milestone ends on the overall bar, as a share of all weight. */
export function missionTicks(
  milestones: { items: { weight: number }[] }[],
): number[] {
  const weights = milestones.map((milestone) =>
    milestone.items.reduce((sum, item) => sum + item.weight, 0),
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  if (total <= 0) return [];
  let run = 0;
  return weights.slice(0, -1).map((weight) => ((run += weight) / total) * 100);
}
