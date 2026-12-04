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
  flags?: { level: string; code: string; detail: string }[];
}
export interface MissionCheck {
  id: string;
  title: string;
  why: string;
  status: "green" | "red" | "accepted";
  detail: string;
  observedAt: string;
}
export interface MissionBoard {
  observedAt: string;
  headline: {
    provenShare: number;
    liveJobs: number;
    nextMilestone: { name: string; target: string } | null;
    observedAt: string;
  };
  milestones: MissionMilestone[];
  lessons: { n: number; mistake: string; rule: string; at: string }[];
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
  owed: { id: string; what: string; next: string; at: string }[];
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
}
