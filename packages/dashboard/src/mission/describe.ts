import type { MissionBoard } from "../types";
import {
  describeDecision,
  describeFlow,
  describeRole,
  extraJobSections,
  extraPrSections,
  hasJobExtras,
  hasPrExtras,
} from "./entities-board";
import { describeCore, parseKey, type DrawerModel } from "./entities";

/** The drawer content for a key, or null when it is no longer on the board. */
export function describeEntity(
  board: MissionBoard,
  key: string,
): DrawerModel | null {
  const parsed = parseKey(key);
  if (!parsed) return null;
  if (parsed.kind === "role") return describeRole(board, parsed.id);
  if (parsed.kind === "flow") return describeFlow(board, parsed.id);
  if (parsed.kind === "decision") return describeDecision(board, parsed.id);
  const base = describeCore(board, key);
  if (!base) return null;
  if (parsed.kind === "job") {
    const job = board.jobs.find((entry) => entry.id === parsed.id);
    if (job && hasJobExtras(job))
      return {
        ...base,
        title: job.summary ?? base.title,
        sections: [...extraJobSections(board, job), ...base.sections],
      };
  }
  if (parsed.kind === "pr") {
    const pr = board.prs.find((entry) => String(entry.number) === parsed.id);
    if (pr && hasPrExtras(pr))
      return {
        ...base,
        sections: [...extraPrSections(board, pr), ...base.sections],
      };
  }
  return base;
}
