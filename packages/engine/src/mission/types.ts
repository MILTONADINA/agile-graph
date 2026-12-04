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
  "judgement",
  "unanswered-anomalies",
  "malformed-log",
  "owner-owed",
] as const;
export const SOURCE_IDS = [
  "roadmap",
  "stories",
  "jobs",
  "dispositions",
  "decisions",
  "reviews",
  "lessons",
  "anomalies",
  "answers",
  "check-log",
  "architecture",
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
export interface LaunchLineDef {
  id: string;
  text: string;
  items?: string[];
  checks?: string[];
}
/** The final release the roadmap leads to, and what must hold for it. */
export interface LaunchDef {
  name: string;
  target: string;
  definition: LaunchLineDef[];
}
export interface Roadmap {
  updated: string;
  milestones: Milestone[];
  launch?: LaunchDef;
  observedAt?: string;
}
/** What the main branch's own content says about a derived evidence reference. */
export interface DerivedFact {
  kind: "specs" | "spec" | "tag";
  /** Specs (or the one spec, or the one tag) that meet the bar. */
  met: number;
  total: number;
  /** Plain reasons something does not meet it, at most 20. */
  reasons: string[];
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
  /** The story this job builds. */
  story?: string;
  effort?: string;
  /** Set by the board, for example "names no known story". */
  boardFlags?: string[];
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
  /** The check this lesson answers, when it came from a red check. */
  check?: string;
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
/**
 * What a watcher says about itself when probed at its endpoint, and what it
 * writes to the human-readable `watch.lock` status file. Only the reply from
 * the endpoint is evidence; the file is never trusted.
 */
export interface WatcherReply {
  pid: number;
  /** When the watcher started, as a local timestamp (status file only; not on the wire). */
  startedAt?: string;
  root: string;
  intervalSeconds: number;
  /** When the last poll completed (the start time before the first one). */
  lastPollAt: string;
  /** Whether the watcher runs a judgement command (its liveness window is longer). */
  judgement?: boolean;
}
export interface AcceptedEntry {
  check: CheckId;
  reason: string;
  until: string;
  /** Missing in a hand-written entry; such an entry is refused where it is read. */
  at?: string;
  observedAt?: string;
}
export interface JudgementLogEntry {
  at: string;
  ok: boolean;
  anomalies: number;
  error?: string;
  unparsed?: number;
  observedAt?: string;
}
/** An anomaly with whether an answer is recorded for it. */
export interface BoardAnomaly extends Anomaly {
  answered: boolean;
  answer?: string;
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
  /** "review" marks a review record. */
  kind?: string;
  story?: string;
  pr?: number;
  verdict?: "approve" | "request-changes";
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
export type StageId =
  "spec" | "build" | "review" | "checks" | "merge" | "release";
export type StageState = "done" | "active" | "blocked" | "waiting" | "todo";
export interface Story {
  id: string;
  title: string;
  item: string;
  kind?: string;
  why?: string;
  spec?: string;
  /** Why no spec is needed; the spec stage is then done. */
  noSpec?: string;
  pr?: number;
}
export interface StoryStage {
  stage: StageId;
  state: StageState;
  detail: string;
  evidence?: string;
  at?: string;
}
export interface EvaluatedStory extends Story {
  stages: StoryStage[];
  current: StageId | "released";
  jobs: string[];
  /** Review rounds in append order, at most the last 20. */
  reviews: {
    verdict: "approve" | "request-changes";
    by: string;
    basis: string;
    at: string;
  }[];
  flags: string[];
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
  status: "done" | "active" | "blocked" | "waiting" | "todo";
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
/** The authored layout, before progress and status are computed. */
export interface ArchitectureFile {
  bands: string[];
  boxes: {
    id: string;
    title: string;
    subtitle?: string;
    band: string;
    items: string[];
  }[];
  arrows: { from: string; to: string; label?: string }[];
}
export interface CheckLogEntry {
  check: string;
  status: string;
  at: string;
}
export interface TrailerEntry {
  sha: string;
  at: string;
  roadmap: string[];
  stories: string[];
}
export interface SourceStatus {
  id: SourceId;
  observedAt: string;
  ok: boolean;
  detail?: string;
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
  stories: Story[];
  checkLog: CheckLogEntry[];
  /** The watcher's answer at its endpoint, or null when nothing valid answered. */
  watcher: { reply: WatcherReply | null };
  /** Acceptances recorded in `accepted.jsonl`, in addition to the config. */
  acceptedLog: AcceptedEntry[];
  judgementLog: JudgementLogEntry[];
  architecture: ArchitectureFile | null;
  /** Whether each story's spec path is a regular file inside the project. */
  specs: Record<string, boolean>;
  /** Commits on main, newest first, with the trailers in their final block. */
  trailerIndex: TrailerEntry[];
  /** Tags that contain a merged story's commit, per commit. */
  tagsByCommit: Record<string, string[]>;
  /** Derived evidence (`specs:`, `spec:`, `tag:`) read from the main branch, by evidence string. */
  derived?: Record<string, DerivedFact>;
  /** Evidence commits git could not resolve to one commit. */
  unknownCommits: string[];
  /** Required logs that do not exist, as opposed to failed reads. */
  missingSources: SourceId[];
  /** A short reason per failed or missing source. */
  failureDetail: Partial<Record<SourceId, string>>;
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
  checkLog: string;
  stories: string;
  architecture: string;
  receipts: string;
  /** Where feature specs live in the repository. */
  specsDir: string;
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
  accepted: { check: CheckId; reason: string; until: string; at?: string }[];
  /** The watcher's loopback port; by default derived from the project root. */
  watchPort?: number;
  /** An optional judgement command the watcher runs on an interval. */
  judgement?: { command: string[]; intervalMinutes: number };
}
export interface MissionCheck {
  id: CheckId;
  /** The check in plain words, and why it matters. */
  title: string;
  why: string;
  status: "green" | "red" | "accepted";
  detail: string;
  observedAt: string;
  failingSince?: string;
  lessonOwed?: boolean;
}
export interface EvaluatedItem extends RoadmapItem {
  countedProgress: number;
  flags: string[];
  resolved: boolean;
  /** Set for `specs:`, `spec:` and `tag:` evidence: what the main branch shows. */
  derived?: DerivedFact;
  observedAt: string;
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
export interface BoardLaunch {
  name: string;
  target: string;
  /** The overall weighted score. */
  provenShare: number;
  definition: LaunchLine[];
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
  stories: EvaluatedStory[];
  lifecycle: Lifecycle;
  graph: { nodes: GraphNode[]; edges: GraphEdge[] };
  architecture: Architecture | null;
  sources: SourceStatus[];
  lessons: Lesson[];
  headline: {
    provenShare: number;
    liveJobs: number;
    nextMilestone: { name: string; target: string } | null;
    launch: { name: string; target: string } | null;
    observedAt: string;
  };
  milestones: EvaluatedMilestone[];
  launch: BoardLaunch | null;
  jobs: Job[];
  checks: MissionCheck[];
  timeline: TimelineEntry[];
  next: NextAction[];
  owed: Anomaly[];
  /** Every anomaly with whether it has an answer. */
  anomalies?: BoardAnomaly[];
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
  /** Probe the watcher endpoint of a project (by real path): its handshake reply, or null. */
  probeWatcher(root: string, port?: number): Promise<WatcherReply | null>;
}
