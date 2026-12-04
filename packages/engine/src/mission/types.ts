export const CHECK_IDS = [
  "merge-gap",
  "score-24h",
  "undispositioned",
  "jobs-waiting",
  "pipeline",
  "green-unmerged",
  "orphans",
  "roadmap-freshness",
  "fix-ratio",
  "review-age",
  "disk",
  "cpu-idle",
  "quiet-job",
  "watchdog",
  "unanswered-anomalies",
  "malformed-log",
] as const;
export const SOURCE_IDS = [
  "jobs",
  "dispositions",
  "lessons",
  "answers",
  "anomalies",
  "reviews",
  "decisions",
  "roadmap",
  "git",
  "processes",
  "disk",
  "cpu",
  "github",
] as const;
export type SourceId = (typeof SOURCE_IDS)[number];
export type CheckId = (typeof CHECK_IDS)[number];
export interface RoadmapItem {
  /** A slug, unique in the roadmap; evidence must name it. */
  id: string;
  name: string;
  weight: number;
  progress: number;
  evidence?: string;
  note?: string;
  observedAt?: string;
}
export interface Milestone {
  id: string;
  name: string;
  target: string;
  items: RoadmapItem[];
  observedAt?: string;
}
export interface Roadmap {
  updated: string;
  milestones: Milestone[];
  observedAt?: string;
}
export interface Job {
  id: string;
  label: string;
  engine: string;
  provider: string;
  model: string;
  state: "starting" | "running" | "auditing" | "done" | "killed" | "failed";
  verdict?: "CLEAN" | "REVIEW" | "REJECT";
  exit?: number;
  started: string;
  elapsed_s?: number;
  idle_s?: number;
  cwd?: string;
  roadmap_item?: string;
  flags?: { level: string; code: string; detail: string }[];
  commits?: string[];
  timeLimited?: boolean;
  observedAt?: string;
}
export interface Disposition {
  id: string;
  disposition: "ACCEPT" | "FIX" | "REDO" | "NO-WORK";
  evidence: string;
  at: string;
  observedAt?: string;
}
export interface Lesson {
  n: number;
  mistake: string;
  rule: string;
  at: string;
  observedAt?: string;
}
export interface Answer {
  anomaly: string;
  note: string;
  at: string;
  observedAt?: string;
}
export interface Anomaly {
  id: string;
  class: "orchestrator" | "needs-owner";
  what: string;
  next: string;
  at: string;
  observedAt?: string;
}
export interface Review {
  at: string;
  score?: number;
  findings: unknown[];
  lessons: unknown[];
  observedAt?: string;
}
export interface Decision {
  at: string;
  id: string;
  decision: string;
  basis: string;
  by: string;
  holdsPr?: number;
  observedAt?: string;
}
export interface Receipt {
  commit: string;
  /** The roadmap item this receipt proves. */
  item?: string;
  command: string;
  exit: number;
  resultLine: string;
  at: string;
  observedAt?: string;
}
export interface ProcessInfo {
  pid: number;
  cpuPercent: number;
  cwd?: string;
  command: string;
  /** The full argument vector, as `ps` shows it. */
  argv?: string[];
  observedAt?: string;
}
export interface PullRequest {
  number: number;
  title?: string;
  requiredChecks: { state: string; completedAt: string }[];
  observedAt?: string;
}
export interface TimelineEntry {
  kind: string;
  at: string;
  detail: string;
  observedAt: string;
}
export interface MissionSnapshot {
  observedAt: string;
  roadmap: Roadmap | null;
  jobs: Job[];
  dispositions: Disposition[];
  lessons: Lesson[];
  answers: Answer[];
  anomalies: Anomaly[];
  reviews: Review[];
  decisions: Decision[];
  receipts: Record<string, Receipt>;
  ancestors: Record<string, boolean>;
  /** Roadmap item ids named by `Roadmap:` trailers, per commit that is on main. */
  trailers: Record<string, string[]>;
  /** The real project root, so the evaluator can tell a job's own directory. */
  projectRoot: string;
  /** Evidence sources that could not be read (not merely absent). */
  failedSources: SourceId[];
  lastCommitAt: string | null;
  merges: TimelineEntry[];
  batchCommits: { sha: string; subject: string; observedAt: string }[];
  prs: PullRequest[];
  githubError?: string;
  processes: ProcessInfo[];
  disk: { freeBytes: number; totalBytes: number };
  cpuIdlePercent: number;
  malformedLines: number;
  errors: string[];
}
export interface MissionConfig {
  dir: string;
  roadmap: string;
  decisions: string;
  reviews: string;
  lessons: string;
  dispositions: string;
  anomalies: string;
  answers: string;
  jobs: string;
  receipts: string;
  mainBranch: string;
  batchBranch?: string;
  github: boolean;
  maxLiveJobs: number;
  undispositionedAllowance: number;
  checks: {
    "merge-gap": { maxHours: number };
    "score-24h": { minGain: number };
    "jobs-waiting": { maxMinutes: number };
    pipeline: { maxCommits: number };
    "green-unmerged": { maxHours: number };
    "fix-ratio": { maxShare: number };
    "review-age": { maxHours: number };
    disk: { minFreeShare: number };
    "cpu-idle": { minIdlePercent: number };
    "quiet-job": { quietMinutes: number };
  };
  accepted: { check: CheckId; reason: string; until: string }[];
}
export interface MissionCheck {
  id: CheckId;
  /** The check in plain words, and why it matters. */
  title: string;
  why: string;
  status: "green" | "red" | "accepted";
  detail: string;
  observedAt: string;
}
export interface EvaluatedItem extends RoadmapItem {
  countedProgress: number;
  flags: string[];
  resolved: boolean;
  observedAt: string;
}
export interface EvaluatedMilestone extends Omit<Milestone, "items"> {
  items: EvaluatedItem[];
  score: number;
  observedAt: string;
}
export interface NextAction {
  kind: string;
  action: string;
  why: string;
  evidence: string;
  observedAt: string;
}
export interface MissionBoard {
  observedAt: string;
  lessons: Lesson[];
  headline: {
    provenShare: number;
    liveJobs: number;
    nextMilestone: { name: string; target: string } | null;
    observedAt: string;
  };
  milestones: EvaluatedMilestone[];
  jobs: Job[];
  checks: MissionCheck[];
  timeline: TimelineEntry[];
  next: NextAction[];
  owed: Anomaly[];
  pipeline: {
    commits: MissionSnapshot["batchCommits"];
    unaccounted: string[];
    observedAt: string;
  };
  prs: PullRequest[];
  errors: string[];
}
export interface Collectors {
  now(): Date;
  git(args: string[]): Promise<{ code: number; stdout: string }>;
  gh(args: string[]): Promise<{ code: number; stdout: string }>;
  processes(): Promise<ProcessInfo[]>;
  disk(path: string): Promise<{ freeBytes: number; totalBytes: number }>;
  cpuIdlePercent(): Promise<number>;
}
