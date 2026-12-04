import type {
  DerivedFact,
  EvaluatedMilestone,
  MissionSnapshot,
  RoadmapItem,
} from "./types.js";

export type EvidenceRef = {
  kind: "commit" | "pr" | "receipt" | "specs" | "spec" | "tag";
  ref: string;
};
/** Kinds proven by the main branch's own content, with no trailer. */
export const DERIVED_KINDS = ["specs", "spec", "tag"] as const;
export const isDerivedKind = (
  kind: EvidenceRef["kind"],
): kind is (typeof DERIVED_KINDS)[number] =>
  (DERIVED_KINDS as readonly string[]).includes(kind);
const AREA = /^[a-z0-9][a-z0-9-]{0,40}$/;
const TAG = /^[A-Za-z0-9._-]{1,64}$/;
/** A repository path of plain characters under `dir`, ending in .md. */
function specPathOk(ref: string, dir: string): boolean {
  return (
    ref.length <= 300 &&
    /^[A-Za-z0-9_./-]+$/.test(ref) &&
    ref.startsWith(`${dir}/`) &&
    ref.endsWith(".md") &&
    ref.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  );
}

/** Evidence is a single reference, never a path, shell argument or fuzzy match. */
export function parseEvidence(
  evidence: string | undefined,
  specsDir = "specs",
): EvidenceRef | null {
  if (!evidence) return null;
  const match = /^(commit|pr|receipt|specs|spec|tag):([^\s]+)$/.exec(evidence);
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
  if (kind === "specs" && !AREA.test(ref)) return null;
  if (kind === "spec" && !specPathOk(ref, specsDir)) return null;
  if (
    kind === "tag" &&
    (!TAG.test(ref) ||
      ref.includes("..") ||
      ref.startsWith("-") ||
      ref.startsWith(".") ||
      ref.endsWith(".") ||
      ref.endsWith(".lock"))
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
function derivedOf(
  snapshot: MissionSnapshot,
  evidence: string | undefined,
): DerivedFact | undefined {
  return evidence &&
    snapshot.derived &&
    Object.hasOwn(snapshot.derived, evidence)
    ? snapshot.derived[evidence]
    : undefined;
}
/** Derived progress: the share of what main shows as met, 0 to 100. */
const derivedProgress = (fact: DerivedFact): number =>
  fact.total > 0 ? (100 * fact.met) / fact.total : 0;
function derivedClaimFlag(item: RoadmapItem, fact: DerivedFact): string {
  const area = item.evidence?.split(":")[1] ?? "";
  if (fact.kind === "specs")
    return fact.total === 0
      ? `no specs found in ${area} on main`
      : `${fact.met} of ${fact.total} specs in ${area} are implemented`;
  return fact.reasons[0] ?? "main does not show this evidence";
}
const named = (snapshot: MissionSnapshot, sha: string, id: string): boolean =>
  Object.hasOwn(snapshot.trailers, sha) && snapshot.trailers[sha]!.includes(id);

/** Null when the evidence proves the item; otherwise one short plain sentence. */
function evidenceFailure(
  item: RoadmapItem,
  snapshot: MissionSnapshot,
  specsDir: string,
): string | null {
  if (!item.evidence) return "no evidence yet";
  const ref = parseEvidence(item.evidence, specsDir);
  if (!ref) return "evidence is not a valid reference";
  if (isDerivedKind(ref.kind))
    return derivedOf(snapshot, item.evidence)
      ? null
      : "derived evidence was not read from main";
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

/** One decimal at most, for numbers people read. */
export const round1 = (value: number): number =>
  Number.isFinite(value) ? Math.round(value * 10) / 10 : value;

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
  specsDir = "specs",
): EvaluatedMilestone[] {
  const duplicates = duplicateIds(snapshot);
  const totalWeight = (snapshot.roadmap?.milestones ?? [])
    .flatMap((milestone) => milestone.items)
    .reduce(
      (sum, item) =>
        sum +
        (Number.isFinite(item.weight) && item.weight > 0 ? item.weight : 0),
      0,
    );
  return (snapshot.roadmap?.milestones ?? []).map((milestone) => {
    const items = milestone.items.map((item) => {
      const valid =
        Number.isFinite(item.progress) &&
        item.progress >= 0 &&
        item.progress <= 100 &&
        Number.isFinite(item.weight) &&
        item.weight > 0;
      const idProblem = idFailure(item, duplicates);
      const evidenceProblem = evidenceFailure(item, snapshot, specsDir);
      const fact = evidenceProblem
        ? undefined
        : derivedOf(snapshot, item.evidence);
      // A derived item counts the lower of the claim and what main shows.
      const ceiling = fact ? derivedProgress(fact) : 100;
      const overClaim = fact !== undefined && valid && item.progress > ceiling;
      const resolved = valid && !idProblem && !evidenceProblem && !overClaim;
      const { after, ...plain } = item;
      return {
        ...plain,
        ...(after && after.length ? { needs: [...after] } : {}),
        points:
          totalWeight > 0 && Number.isFinite(item.weight) && item.weight > 0
            ? round1((item.weight / totalWeight) * 100)
            : 0,
        weight:
          Number.isFinite(item.weight) && item.weight >= 0 ? item.weight : 0,
        countedProgress:
          valid && !idProblem && !evidenceProblem
            ? Math.min(item.progress, ceiling)
            : 0,
        resolved,
        ...(fact ? { derived: { ...fact, reasons: [...fact.reasons] } } : {}),
        flags: [
          ...(!valid ? ["invalid weight or progress"] : []),
          ...(idProblem ? [idProblem] : []),
          ...(!idProblem && evidenceProblem ? [evidenceProblem] : []),
          ...(!idProblem && overClaim && fact
            ? [derivedClaimFlag(item, fact)]
            : []),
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
