import type {
  ProjectConfig,
  ProviderConfig,
  Usage,
} from "@agile-graph/contracts";

export interface AccountingGroup {
  totals: Usage;
  callCount: number;
  settledCallCount: number;
  unresolvedCallCount: number;
  unknownCostCallCount: number;
  estimatedCallCount: number;
  knownCostUsd: number;
  unresolvedReservedCostUsd: number;
}

export interface AccountingSummary extends AccountingGroup {
  source: "inference-call-ledger";
  untrackedRunCount: number;
  planningOnly: AccountingGroup & {
    savedPlanCallCount: number;
    unsavedPlanCallCount: number;
  };
}

export interface ProjectResponse {
  config: ProjectConfig;
  root: string;
  capabilities: {
    docker: boolean | { available: boolean; reason?: string };
    providers: ProviderConfig[];
    installedWorkers?: InstalledWorkerCapability[];
  };
}

export const dockerAvailable = (project: ProjectResponse) =>
  typeof project.capabilities.docker === "boolean"
    ? project.capabilities.docker
    : project.capabilities.docker.available;

export interface InstalledWorkerCapability {
  kind: "codex" | "claude" | "cursor";
  executable: string;
  installed: boolean;
  version: string | null;
  available: boolean;
  authentication: "api-key" | "native-login" | "unavailable";
  supportsSubscription: boolean;
  mode: "proposal-only" | "restricted-read" | "unavailable";
  reason: string | null;
  limits: string[];
}

export type OverviewColumn = "needs-you" | "in-progress" | "done";
export interface OverviewCard {
  runId: string;
  objective: string;
  status: string;
  column: OverviewColumn;
  phase: string;
  steps:
    | {
        id: string;
        state: "waiting" | "working" | "done" | "failed" | "skipped";
      }[]
    | null;
  gates: {
    checks: "passed" | "failed" | "pending" | "not-run";
    review:
      | "approved"
      | "approved-by-person"
      | "changes-requested"
      | "not-configured"
      | "pending"
      | "stopped"
      | "not-run";
    security: "passed" | "failed" | "not-run" | "pending";
    acceptance: "pending" | "accepted" | "rejected" | null;
  };
  next: string;
  commands: string[];
  error: string | null;
  costUsd: number | null;
  updatedAt: string;
}
export interface OverviewResponse {
  counts: Record<OverviewColumn, number>;
  cards: OverviewCard[];
  project: {
    name: string;
    reviewer: string | null;
    workingSet: string[] | null;
    maxWorkers: number;
    decisionMode: string;
  };
}

export interface OutcomeTally {
  runs: number;
  succeeded: number;
  failed: number;
  accepted: number;
  rejected: number;
}
export interface OutcomeSummary {
  runs: number;
  byStatus: Record<string, number>;
  acceptance: { pending: number; accepted: number; rejected: number };
  gates: {
    checks: { passed: number; failed: number; notRun: number };
    review: {
      approved: number;
      approvedByPerson?: number;
      changesRequested: number;
      notRun: number;
    };
    security: { passed: number; failed: number; notRun: number };
  };
  cost: { knownUsd: number; runsWithUnknownCost: number };
  decisions: {
    category: string;
    option: string;
    mode: string;
    tally: OutcomeTally;
  }[];
  memories: { memoryId: string; tally: OutcomeTally }[];
  note: string;
}

/** The mission board, as `GET /api/mission` returns it. */
/** What the main branch's own content says about a derived evidence reference. */
export interface DerivedFact {
  kind: "specs" | "spec" | "tag";
  met: number;
  total: number;
  reasons: string[];
}
export interface MissionItem {
  id: string;
  name: string;
  weight: number;
  progress: number;
  evidence?: string;
  note?: string;
  countedProgress: number;
  flags: string[];
  resolved: boolean;
  /** Set for `specs:`, `spec:` and `tag:` evidence; older engines omit it. */
  derived?: DerivedFact;
  observedAt: string;
}
export interface MissionMilestone {
  id: string;
  name: string;
  target: string;
  items: MissionItem[];
  score: number;
  observedAt: string;
}
export interface MissionJob {
  id: string;
  label: string;
  engine: string;
  provider: string;
  model: string;
  state: "starting" | "running" | "auditing" | "done" | "killed" | "failed";
  verdict?: "CLEAN" | "REVIEW" | "REJECT";
  started: string;
  roadmap_item?: string;
  /** The story this job builds; an older engine does not send it. */
  story?: string;
  effort?: string;
  exit?: number;
  elapsed_s?: number;
  idle_s?: number;
  /** Set by the board, for example "names no known story". */
  boardFlags?: string[];
  commits?: string[];
  flags?: { level: string; code: string; detail: string }[];
}
export interface MissionCheck {
  id: string;
  title: string;
  why: string;
  status: "green" | "red" | "accepted";
  detail: string;
  observedAt: string;
  failingSince?: string;
  lessonOwed?: boolean;
}

export type StageId =
  "spec" | "build" | "review" | "checks" | "merge" | "release";
export type StageState = "done" | "active" | "blocked" | "waiting" | "todo";
export interface StoryStage {
  stage: StageId;
  state: StageState;
  detail: string;
  evidence?: string;
  at?: string;
}
export interface StoryReview {
  verdict: "approve" | "request-changes";
  by: string;
  basis: string;
  at: string;
}
export interface EvaluatedStory {
  id: string;
  title: string;
  item: string;
  kind?: string;
  why?: string;
  spec?: string;
  /** Why no spec is needed; the spec stage is then done. */
  noSpec?: string;
  pr?: number;
  stages: StoryStage[];
  current: StageId | "released";
  jobs: string[];
  flags: string[];
  /** Every review round in order; older engines do not send it. */
  reviews?: StoryReview[];
  observedAt: string;
}
export interface LifecycleStage {
  id: StageId;
  title: string;
  owner: string;
  gate: string;
}
export interface Lifecycle {
  stages: LifecycleStage[];
  funnel: {
    stage: StageId;
    done: number;
    active: number;
    blocked: number;
  }[];
}
export type GraphNodeType = "job" | "story" | "item" | "milestone" | "release";
export interface GraphNode {
  id: string;
  type: GraphNodeType;
  label: string;
  status: StageState;
  progress?: number;
  detail?: string;
}
export interface GraphEdge {
  from: string;
  to: string;
  live: boolean;
}
export interface ArchitectureBox {
  id: string;
  title: string;
  subtitle?: string;
  band: string;
  items: string[];
  progress: number | null;
  status: "done" | "active" | "todo" | "flagged";
  flags: string[];
}
export interface Architecture {
  bands: string[];
  boxes: ArchitectureBox[];
  arrows: { from: string; to: string; label?: string }[];
}
export interface MissionSource {
  id: string;
  observedAt: string;
  ok: boolean;
  detail?: string;
}
export interface BoardAnomaly {
  id: string;
  class?: "orchestrator" | "needs-owner";
  what: string;
  next: string;
  at: string;
  answered: boolean;
  answer?: string;
}
export interface LaunchLine {
  id: string;
  text: string;
  met: boolean;
  detail: string;
  items: {
    id: string;
    name: string | null;
    countedProgress: number;
    met: boolean;
  }[];
  checks: {
    id: string;
    status: MissionCheck["status"] | "unknown";
    met: boolean;
  }[];
}
/** The final release the roadmap leads to, and what must hold for it. */
export interface BoardLaunch {
  name: string;
  target: string;
  provenShare: number;
  definition: LaunchLine[];
}
export interface MissionBoard {
  observedAt: string;
  headline: {
    provenShare: number;
    liveJobs: number;
    nextMilestone: { name: string; target: string } | null;
    launch?: { name: string; target: string } | null;
    observedAt: string;
  };
  milestones: MissionMilestone[];
  lessons: {
    n: number;
    mistake: string;
    rule: string;
    at: string;
    check?: string;
  }[];
  jobs: MissionJob[];
  checks: MissionCheck[];
  timeline: { kind: string; at: string; detail: string; observedAt: string }[];
  next: {
    kind: string;
    action: string;
    why: string;
    evidence: string;
    observedAt: string;
  }[];
  owed: {
    id: string;
    class?: "orchestrator" | "needs-owner";
    what: string;
    next: string;
    at: string;
  }[];
  pipeline: {
    commits: { sha: string; subject: string; observedAt: string }[] | undefined;
    unaccounted: string[];
    observedAt: string;
  };
  prs: {
    number: number;
    title?: string;
    requiredChecks: { state: string; completedAt: string }[];
    observedAt?: string;
  }[];
  errors: string[];
  /** The fields below come from newer engines; read each as possibly missing. */
  stories?: EvaluatedStory[];
  lifecycle?: Lifecycle;
  graph?: { nodes: GraphNode[]; edges: GraphEdge[] };
  architecture?: Architecture | null;
  sources?: MissionSource[];
  /** Absent from older engines; null when the roadmap names no launch. */
  launch?: BoardLaunch | null;
  /** Every anomaly with whether it has an answer; older engines omit it. */
  anomalies?: BoardAnomaly[];
}
