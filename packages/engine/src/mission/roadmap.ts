import type {
  EvaluatedMilestone,
  MissionSnapshot,
  RoadmapItem,
} from "./types.js";

export type EvidenceRef = { kind: "commit" | "pr" | "receipt"; ref: string };

/** Evidence is a single reference, never a path, shell argument or fuzzy match. */
export function parseEvidence(
  evidence: string | undefined,
): EvidenceRef | null {
  if (!evidence) return null;
  const match = /^(commit|pr|receipt):([^\s]+)$/.exec(evidence);
  if (!match || match[0] !== evidence) return null;
  const kind = match[1] as EvidenceRef["kind"];
  const ref = match[2]!;
  if (kind === "commit" && !/^[a-fA-F0-9]{7,40}$/.test(ref)) return null;
  if (kind === "pr" && !/^#[1-9][0-9]*@[a-fA-F0-9]{7,40}$/.test(ref))
    return null;
  if (
    kind === "receipt" &&
    (!/^[A-Za-z0-9_.-]+$/.test(ref) || ref.includes("..") || ref === ".")
  )
    return null;
  return { kind, ref };
}

export const ITEM_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SHA = /^[a-fA-F0-9]{7,40}$/;

/** Why an item id cannot prove anything, or null when it is usable. */
function idFailure(item: RoadmapItem, duplicates: Set<string>): string | null {
  if (typeof item.id !== "string" || item.id === "") return "item has no id";
  if (!ITEM_ID.test(item.id)) return `item id ${item.id} is not a valid slug`;
  if (duplicates.has(item.id))
    return `item id ${item.id} is used more than once`;
  return null;
}
function duplicateIds(snapshot: MissionSnapshot): Set<string> {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const milestone of snapshot.roadmap?.milestones ?? [])
    for (const item of milestone.items) {
      if (seen.has(item.id)) duplicates.add(item.id);
      seen.add(item.id);
    }
  return duplicates;
}
const named = (snapshot: MissionSnapshot, sha: string, id: string): boolean =>
  Object.hasOwn(snapshot.trailers, sha) && snapshot.trailers[sha]!.includes(id);

/** Null when the evidence proves the item; otherwise one short plain sentence. */
function evidenceFailure(
  item: RoadmapItem,
  snapshot: MissionSnapshot,
): string | null {
  if (!item.evidence) return "no evidence yet";
  const ref = parseEvidence(item.evidence);
  if (!ref) return "evidence is not a valid reference";
  const onMain = (sha: string): string | null => {
    if (snapshot.unknownCommits.includes(sha))
      return `commit ${sha} is unknown or ambiguous`;
    if (snapshot.ancestors[sha] !== true) return `commit ${sha} is not on main`;
    if (!named(snapshot, sha, item.id))
      return `commit ${sha} has no \`Roadmap: ${item.id}\` trailer`;
    return null;
  };
  if (ref.kind === "commit") return onMain(ref.ref);
  if (ref.kind === "pr") return onMain(ref.ref.split("@")[1]!);
  const receipt = Object.hasOwn(snapshot.receipts, ref.ref)
    ? snapshot.receipts[ref.ref]
    : undefined;
  if (!receipt) return `receipt ${ref.ref} is missing or invalid`;
  if (receipt.item !== item.id)
    return `receipt ${ref.ref} is not for item ${item.id}`;
  if (receipt.exit !== 0) return `receipt ${ref.ref} records a failed command`;
  if (
    !SHA.test(receipt.commit) ||
    !receipt.command?.trim() ||
    !receipt.resultLine?.trim() ||
    !Number.isFinite(Date.parse(receipt.at))
  )
    return `receipt ${ref.ref} has invalid fields`;
  // A receipt is not a way around the trailer rule: its commit must be on
  // main and name this item.
  return onMain(receipt.commit);
}

export function weightedScore(
  items: { weight: number; countedProgress: number }[],
): number {
  const weight = items.reduce((sum, item) => sum + item.weight, 0);
  return weight > 0
    ? items.reduce((sum, item) => sum + item.weight * item.countedProgress, 0) /
        weight
    : 0;
}

export function evaluateRoadmap(
  snapshot: MissionSnapshot,
): EvaluatedMilestone[] {
  const duplicates = duplicateIds(snapshot);
  return (snapshot.roadmap?.milestones ?? []).map((milestone) => {
    const items = milestone.items.map((item) => {
      const valid =
        Number.isFinite(item.progress) &&
        item.progress >= 0 &&
        item.progress <= 100 &&
        Number.isFinite(item.weight) &&
        item.weight > 0;
      const idProblem = idFailure(item, duplicates);
      const evidenceProblem = evidenceFailure(item, snapshot);
      const resolved = valid && !idProblem && !evidenceProblem;
      return {
        ...item,
        weight:
          Number.isFinite(item.weight) && item.weight >= 0 ? item.weight : 0,
        countedProgress: resolved ? item.progress : 0,
        resolved,
        flags: [
          ...(!valid ? ["invalid weight or progress"] : []),
          ...(idProblem ? [idProblem] : []),
          ...(!idProblem && evidenceProblem ? [evidenceProblem] : []),
        ],
        observedAt:
          item.observedAt ??
          milestone.observedAt ??
          snapshot.roadmap?.observedAt ??
          snapshot.observedAt,
      };
    });
    return {
      ...milestone,
      items,
      score: weightedScore(items),
      observedAt: milestone.observedAt ?? snapshot.observedAt,
    };
  });
}
