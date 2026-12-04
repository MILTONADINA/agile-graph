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
  /** Share of the whole score this item is worth, in percentage points. */
  points?: number;
  /** Items that must be done first (newer engines only). */
  needs?: string[];
  /** True when only the owner can take the next step. */
  owner?: boolean;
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
  /** Newer engines: "failed" when the job's own result could not be read. */
  observation?: "failed" | string;
  /** The commit the job started from (newer engines). */
  startHead?: string;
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
  /** Newer engines: the role that ran the job and what it was for. */
  role?: RoleId | string;
  summary?: string;
  resultSummary?: string;
  /** The build job this job reviews. */
  reviews?: string;
  limitSeconds?: number;
  lastEventAt?: string;
  lastNote?: string;
  base?: string;
  finishedAt?: string;
}
export interface MissionCheck {
  id: string;
  title: string;
  why: string;
  status: "green" | "red" | "accepted" | "not-set-up";
  detail: string;
  /** Newer engines: the plain cause of a red check. */
  cause?: string;
  observedAt: string;
  failingSince?: string;
  lessonOwed?: boolean;
}

export type StageId =
  "spec" | "build" | "review" | "verify" | "checks" | "merge" | "release";
export type StageState = "done" | "active" | "blocked" | "waiting" | "todo";
export interface StoryStage {
  stage: StageId;
  state: StageState;
  detail: string;
  evidence?: string;
  at?: string;
  /** When this stage last changed state. */
  since?: string;
  /** For a blocked or waiting stage: what happens next, and who does it. */
  nextAction?: string;
  who?: "agent" | "owner";
  /** Older engines, on the review stage: the lead's own check of the work. */
  verification?: string;
  /** On the verify stage (newer engines): who verified and what they saw. */
  verifiedBy?: string;
  rerun?: string;
  breakCaught?: string;
  breakNotApplicable?: string;
}
export interface StoryReview {
  verdict: "approve" | "request-changes";
  by: string;
  basis: string;
  at: string;
  job?: string;
}
export interface StoryIndependence {
  authors: string[];
  reviewers: string[];
  independent: boolean;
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
  independence?: StoryIndependence;
  /** Points of the story's roadmap item. */
  points?: number;
  liveJob?: { id: string; summary?: string; model?: string; effort?: string };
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
  /** A roadmap item with no story: work that is not planned yet. */
  unplanned?: boolean;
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
  kind?: "people" | "system";
  role?: RoleId;
  owes?: { count: number; label: string; unknown?: boolean | string[] };
  itemNames?: string[];
  live?: { check: string };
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
export type RoleId =
  | "owner"
  | "orchestrator"
  | "engineer"
  | "analyst"
  | "reviewer"
  | "verifier"
  | "release"
  | "watch";
export type RoleKind = "person" | "session" | "jobs" | "service";
export interface RoleCard {
  id: RoleId;
  title: string;
  does: string;
  /** Newer engines: how the card is worded; older ones are guessed from id. */
  kind?: RoleKind;
  filledBy: { engine: string; model: string; effort?: string; jobs: number }[];
  /** `unknown` is true, or the sources that could not be read. */
  owes: { count: number; label: string; unknown?: boolean | string[] };
  /** True, or the sources that could not be read: the card is partial. */
  incomplete?: boolean | string[];
  live: number;
  today: { jobs: number; seconds: number };
  /** Newer engines: the whole sentence, for example "50 decisions today". */
  todayLabel?: string;
  items: { key: string; text: string; state?: string }[];
}
export type FlowKey =
  "mergedToday" | "openPrs" | "inProgress" | "rejectedToday" | "fixRoundsToday";
export type BoardFlow = Record<FlowKey, { count: number; keys: string[] }>;
export interface LeadDecision {
  at: string;
  action: string;
  target: string;
  key: string;
  evidence: string;
  by: string;
}
export interface BoardLead {
  review: {
    at: string;
    ageSeconds: number;
    overdue: boolean;
    findings: string[];
    lessonsOwed: number;
  } | null;
  decisions: LeadDecision[];
}
/** One entry of the Next list: the older shape or the newer ranked one. */
export interface MissionNext {
  kind: string;
  why?: string;
  observedAt?: string;
  /** Older engines: "Advance <item>" and the evidence reference. */
  action?: string;
  evidence?: string;
  /** Newer engines. */
  rank?: number;
  key?: string;
  title?: string;
  who?: "agent" | "owner";
  missing?: string[];
  points?: number;
  blockedBy?: { key: string; title: string }[];
}
export interface BoardPr {
  number: number;
  title?: string;
  requiredChecks: { state: string; completedAt: string }[];
  observedAt?: string;
  createdAt?: string;
  story?: string;
  item?: string;
  failing?: string[];
  /** Newer engines: every required check by name, with its state. */
  checks?: { name: string; state: string }[];
  pending?: number;
  passing?: number;
  behind?: number;
  findingsOpen?: number;
  actor?: { kind: "job" | "owner" | "orchestrator"; text: string };
  why?: string;
}
export interface TimelineEntry {
  kind: string;
  at: string;
  detail: string;
  observedAt: string;
  key?: string;
  subject?: string;
  sha?: string;
  durationSeconds?: number;
  state?: string;
}
export interface MissionBoard {
  observedAt: string;
  headline: {
    provenShare: number;
    liveJobs: number;
    redChecks?: number;
    /** Null when the engine could not count it; see `ownerOwedUnknown`. */
    ownerOwed?: number | null;
    ownerOwedUnknown?: boolean | string[];
    /** Newer engines: the check tally the headline was drawn from. */
    checkCounts?: {
      pass?: number;
      red?: number;
      accepted?: number;
      notSetUp?: number;
      total?: number;
    };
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
  timeline: TimelineEntry[];
  next: MissionNext[];
  owed: {
    id: string;
    class?: "orchestrator" | "needs-owner";
    what: string;
    next: string;
    at: string;
    kind?: "note" | "act";
    key?: string;
  }[];
  pipeline: {
    commits: { sha: string; subject: string; observedAt: string }[] | undefined;
    unaccounted: string[];
    observedAt: string;
  };
  prs: BoardPr[];
  errors: string[];
  /** The fields below come from newer engines; read each as possibly missing. */
  stories?: EvaluatedStory[];
  lifecycle?: Lifecycle;
  graph?: {
    nodes: GraphNode[];
    edges: GraphEdge[];
    summary?: {
      jobs: number;
      stories: number;
      items: number;
      unplannedItems: number;
    };
  };
  architecture?: Architecture | null;
  sources?: MissionSource[];
  /** Absent from older engines; null when the roadmap names no launch. */
  launch?: BoardLaunch | null;
  /** Every anomaly with whether it has an answer; older engines omit it. */
  anomalies?: BoardAnomaly[];
  /** Newer engines: roles, flow, lead and score history. */
  roles?: RoleCard[];
  flow?: BoardFlow;
  lead?: BoardLead;
  scoreHistory?: { at: string; share: number }[];
}
