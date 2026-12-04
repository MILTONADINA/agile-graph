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

function evidenceFailure(item: RoadmapItem, snapshot: MissionSnapshot): string {
  const ref = parseEvidence(item.evidence);
  if (!item.evidence) return "missing evidence reference";
  if (!ref) return "invalid evidence reference";
  if (ref.kind !== "receipt") return "evidence commit is not on mainBranch";
  const receipt = Object.hasOwn(snapshot.receipts, ref.ref)
    ? snapshot.receipts[ref.ref]
    : undefined;
  if (!receipt) return "receipt missing or invalid";
  if (receipt.exit !== 0) return "receipt command failed";
  if (
    !receipt.command?.trim() ||
    !receipt.resultLine?.trim() ||
    !Number.isFinite(Date.parse(receipt.at))
  )
    return "invalid receipt fields";
  return "receipt commit is not on mainBranch";
}
function resolves(item: RoadmapItem, snapshot: MissionSnapshot): boolean {
  const evidence = parseEvidence(item.evidence);
  if (!evidence) return false;
  if (evidence.kind === "commit")
    return snapshot.ancestors[evidence.ref] === true;
  if (evidence.kind === "pr")
    return snapshot.ancestors[evidence.ref.split("@")[1]!] === true;
  const receipt = Object.hasOwn(snapshot.receipts, evidence.ref)
    ? snapshot.receipts[evidence.ref]
    : undefined;
  return (
    !!receipt &&
    /^[a-fA-F0-9]{7,40}$/.test(receipt.commit) &&
    receipt.commit.trim() === receipt.commit &&
    receipt.exit === 0 &&
    !!receipt.command.trim() &&
    !!receipt.resultLine.trim() &&
    Number.isFinite(Date.parse(receipt.at)) &&
    snapshot.ancestors[receipt.commit] === true
  );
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
  return (snapshot.roadmap?.milestones ?? []).map((milestone) => {
    const items = milestone.items.map((item) => {
      const valid =
        Number.isFinite(item.progress) &&
        item.progress >= 0 &&
        item.progress <= 100 &&
        Number.isFinite(item.weight) &&
        item.weight > 0;
      const resolved = valid && resolves(item, snapshot);
      return {
        ...item,
        weight:
          Number.isFinite(item.weight) && item.weight >= 0 ? item.weight : 0,
        countedProgress: resolved ? item.progress : 0,
        resolved,
        flags: [
          ...(!valid ? ["invalid weight or progress"] : []),
          ...(!resolved ? [evidenceFailure(item, snapshot)] : []),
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
