import type { BoardAnomaly, MissionBoard } from "../types";

/**
 * The anomalies the agent itself must answer. An item that waits on the owner
 * appears once, under "Owed to the owner", so it is not listed here: not by
 * its class, and not by its id when the owed list already holds it.
 */
export function unansweredForAgent(
  anomalies: BoardAnomaly[],
  owed: MissionBoard["owed"],
): BoardAnomaly[] {
  const owedIds = new Set(owed.map((entry) => entry.id));
  return anomalies.filter(
    (entry) =>
      !entry.answered &&
      entry.class !== "needs-owner" &&
      !owedIds.has(entry.id),
  );
}

export interface OwedRow {
  id: string;
  what: string;
  next: string;
  /** The drawer this row opens. */
  entity: string;
}

/**
 * Everything the owner owes, once: the owed list, plus any unanswered
 * needs-owner anomaly the owed list does not already hold.
 */
export function ownerRows(
  anomalies: BoardAnomaly[],
  owed: MissionBoard["owed"],
  entityOf: (kind: "owed" | "anomaly", id: string) => string,
): OwedRow[] {
  const held = new Set(owed.map((entry) => entry.id));
  return [
    ...owed.map((entry) => ({
      id: entry.id,
      what: entry.what,
      next: entry.next,
      entity: entityOf("owed", entry.id),
    })),
    ...anomalies
      .filter(
        (entry) =>
          !entry.answered &&
          entry.class === "needs-owner" &&
          !held.has(entry.id),
      )
      .map((entry) => ({
        id: entry.id,
        what: entry.what,
        next: entry.next,
        entity: entityOf("anomaly", entry.id),
      })),
  ];
}
