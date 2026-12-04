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
  return (
    !needle || parts.some((part) => part?.toLowerCase().includes(needle))
  );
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
