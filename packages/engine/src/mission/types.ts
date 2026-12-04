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
  "owner-items-aging",
  "pr-checks-failing",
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
/** The people and machines that do work, in the order the board lists them. */
export const ROLE_IDS = [
  "owner",
  "orchestrator",
  "engineer",
  "analyst",
  "reviewer",
  "verifier",
  "release",
  "watch",
] as const;
export type RoleId = (typeof ROLE_IDS)[number];
/** The roles a job can be run as. */
export const JOB_ROLES = [
  "engineer",
  "analyst",
  "reviewer",
  "verifier",
  "release",
  "orchestrator",
] as const;
export type JobRole = (typeof JOB_ROLES)[number];
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type CheckId = (typeof CHECK_IDS)[number];
export interface RoadmapItem {
  /** A slug, unique in the roadmap; evidence must name it. */
  id: string;
  name: string;
  weight: number;
  progress: number;
  evidence?: string;
  note?: string;
  /** Ids of roadmap items that must be proven first. */
  after?: string[];
  /** True when only the owner can take the next step. */
  owner?: boolean;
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
  /** What this job is for: its role. Older lines have none. */
  role?: string;
  /** Plain words: what the job does. */
  summary?: string;
  /** Plain words: what it did, given at finish. */
  resultSummary?: string;
  /** The build job a review job reviews. */
  reviews?: string;
  limitSeconds?: number;
  /** The newest sign of life: a heartbeat, or a file changed in its worktree. */
  lastEventAt?: string;
  lastNote?: string;
  /** Older lines only: the merge base with the main branch at start. */
  base?: string;
  /** The commit HEAD was at when the job started; the audit measures from it. */
  startHead?: string;
  /** The branch checked out at start, or "(detached)". */
  startBranch?: string;
  /** The canonical path of the worktree at start. */
  worktree?: string;
  /** Why the job has no worktree of its own (`--no-cwd`). */
  noCwd?: string;
  /** A process id the job recorded at start. */
  pid?: number;
  /** Set by the board: the job's folder could not be observed from outside. */
  observation?: string;
  observationReason?: string;
  /** Set by the board on a finished job that has no audit verdict: it ended before the audit existed. */
  preAudit?: true;
  finishedAt?: string;
  /** CPU of the processes working in its directory, set by the board. */
  cpuPercent?: number;
  observedAt?: string;
}
export interface Disposition {
  id: string;
  disposition: "ACCEPT" | "FIX" | "REDO" | "NO-WORK";
  evidence: string;
  /** ACCEPT only: the deliberate break that was tried and that the tests caught. */
  break?: string;
  /** ACCEPT only: why a deliberate break is not meaningful here. */
  noBreak?: string;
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
  /** An acknowledgement: the owner has seen the item. It does not close it. */
  ack?: boolean;
  observedAt?: string;
}
export interface Anomaly {
  id: string;
  class: "orchestrator" | "needs-owner";
  what: string;
  next: string;
  at: string;
  /** The earlier anomaly this one replaces: the same problem, now classed orchestrator. */
  escalates?: string;
  /** Set when a later anomaly escalates this one: it is closed, not owed. */
  supersededBy?: string;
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
  /** For a stacking hold: the pull request it is held under. */
  under?: number;
  /** For a stacking hold: why. */
  reason?: string;
  /** "review" marks a review record; "hold" and "hold-release" stack pull requests. */
  kind?: string;
  story?: string;
  pr?: number;
  verdict?: "approve" | "request-changes";
  /** The review job that gave this verdict. */
  job?: string;
  /** The build job this verdict reviewed: the story's latest build when it was recorded. */
  reviewed?: string;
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
  /** The parent process id, when the process list gives it. */
  ppid?: number;
  /** How long the process has run, in seconds. */
  ageSeconds?: number;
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
  requiredChecks: { name?: string; state: string; completedAt: string }[];
  createdAt?: string;
  /** The branch the pull request comes from. */
  headRef?: string;
  /** Commits the branch is behind the main branch. */
  behind?: number;
  observedAt?: string;
}
export interface TimelineEntry {
  kind: string;
  at: string;
  detail: string;
  observedAt: string;
  /** The drawer key of what this entry is about. */
  key?: string;
  subject?: string;
  sha?: string;
  durationSeconds?: number;
  state?: string;
}
export type StageId =
  "spec" | "build" | "review" | "verify" | "checks" | "merge" | "release";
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
  /** True when the story needs research before it can be built. */
  research?: boolean;
}
export interface StoryStage {
  stage: StageId;
  state: StageState;
  detail: string;
  evidence?: string;
  at?: string;
  /** When this stage last changed state, from evidence times. */
  since?: string;
  /** For a blocked or waiting stage: what happens next, and who does it. */
  nextAction?: string;
  who?: "agent" | "owner";
  /** On the verify stage: who re-ran the tests (the configured lead). */
  verifiedBy?: string;
  /** On the verify stage: the lead re-ran the tests and accepted. */
  /** What was re-run and its result, in one sentence. */
  rerun?: string;
  /** On the verify stage: the deliberate break that the tests caught. */
  breakCaught?: string;
  /** On the verify stage: why a deliberate break is not meaningful. */
  breakNotApplicable?: string;
}
export interface StoryReviewRecord {
  by: string;
  /** The reviewer job's model, or `by` for a person. */
  model: string;
  at: string;
  verdict: "approve" | "request-changes";
  job?: string;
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
    job?: string;
  }[];
  independence: {
    /** Models that built the story. */
    authors: string[];
    /** Every model that reviewed it, for display; never satisfies the gate. */
    reviewers: string[];
    /** True only when the effective review's model did not build the story. */
    independent: boolean;
    /** The review of the CURRENT build revision, when there is one. */
    effective?: StoryReviewRecord;
    /** Older review records, newest first, at most 20. */
    history: StoryReviewRecord[];
  };
  /** Points of the story's roadmap item. */
  points: number;
  liveJob?: { id: string; summary?: string; model?: string; effort?: string };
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
  kind: "people" | "system";
  role?: RoleId;
  owes?: { count: number; label: string };
  itemNames: string[];
  live?: { check: CheckId };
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
    kind?: "people" | "system";
    role?: RoleId;
    live?: { check: CheckId };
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
  /** Acknowledgements of still-open anomalies; they never close one. */
  acks?: Answer[];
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
  /** Story pull requests GitHub reports merged whose merge commit git confirms is on main. */
  mergedPrs?: { number: number; sha: string; at: string }[];
  /** Tags that contain a merged story's commit, per commit. */
  tagsByCommit: Record<string, string[]>;
  /** Files changed in each live job's worktree since it started. */
  jobActivity?: Record<
    string,
    {
      changedAt: string | null;
      /** When the newest commit on the job's HEAD was made. */
      committedAt?: string | null;
      paths: number;
      /** Why the job's folder could not be observed from outside. */
      failed?: string;
    }
  >;
  /** The share of the whole score over time, from the watcher's log. */
  scoreHistory?: { at: string; share: number }[];
  /** Derived evidence (`specs:`, `spec:`, `tag:`) read from the main branch, by evidence string. */
  derived?: Record<string, DerivedFact>;
  /** Evidence commits git could not resolve to one commit. */
  unknownCommits: string[];
  /** Required logs that do not exist, as opposed to failed reads. */
  missingSources: SourceId[];
  /** A short reason per failed or missing source. */
  failureDetail: Partial<Record<SourceId, string>>;
  /** The platform the evidence was read on; path comparisons follow it. */
  platform?: NodeJS.Platform;
  /** Set when processes cannot be listed here (Windows): the checks that need them are not set up. */
  processesUnavailable?: string;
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
  /** Paths (globs) a job may never change: a commit touching one is rejected. */
  protectedPaths?: string[];
  /** Paths (globs) of recorded baselines: changing one sends a job to review. */
  baselinePaths?: string[];
  /** Where feature specs live in the repository. */
  specsDir: string;
  mainBranch: string;
  batchBranch?: string;
  github: boolean;
  /** The orchestrating session, named on the lead's card and on the verify stage. */
  orchestrator?: { engine: string; model: string; effort?: string };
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
    "owner-items-aging": { maxDays: number };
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
  status: "green" | "red" | "accepted" | "not-set-up";
  detail: string;
  observedAt: string;
  failingSince?: string;
  lessonOwed?: boolean;
  /** For a red check: what is wrong, in a few plain words (at most 80 characters). */
  cause?: string;
  /** For a red check: the evidence is wrong, or only an outside source failed. */
  causeKind?: "evidence" | "external";
}
export interface EvaluatedItem extends RoadmapItem {
  /** Share of the whole score this item is worth, in percentage points. */
  points: number;
  needs?: string[];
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
  rank: number;
  /** The drawer key of what to do. */
  key: string;
  title: string;
  who: "agent" | "owner";
  missing: (
    | "spec"
    | "build"
    | "review"
    | "verify"
    | "checks"
    | "merge"
    | "release"
    | "evidence"
  )[];
  /** Share of the whole score this would add, in percentage points. */
  points: number;
  blockedBy: { key: string; title: string }[];
}
export interface RoleCard {
  id: RoleId;
  title: string;
  does: string;
  /** Who this role is: a person, a session, jobs run by engines, or a service. */
  kind?: "person" | "session" | "jobs" | "service";
  filledBy: { engine: string; model: string; effort?: string; jobs: number }[];
  /**
   * What the role owes. When a source it depends on could not be read, the
   * count is only what could be established and `unknown` is true.
   */
  owes: { count: number; label: string; unknown?: string[] };
  /** The sources the debt depends on that failed or are missing. */
  incomplete?: string[];
  live: number;
  today: { jobs: number; seconds: number };
  /** The words for `today` when it is not jobs, for example "50 decisions today". */
  todayLabel?: string;
  items: { key: string; text: string; state?: string }[];
}
export type FlowKey =
  "mergedToday" | "openPrs" | "inProgress" | "rejectedToday" | "fixRoundsToday";
export type BoardFlow = Record<FlowKey, { count: number; keys: string[] }>;
export interface LeadDecision {
  at: string;
  action:
    | "accept"
    | "fix"
    | "redo"
    | "no-work"
    | "approve"
    | "request-changes"
    | "merge"
    | "decision"
    | "lesson";
  target: string;
  key: string;
  evidence: string;
  by: string;
  /** On an ACCEPT: the deliberate break the tests caught. */
  break?: string;
  /** On an ACCEPT: why no break was meaningful. */
  noBreak?: string;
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
export interface BoardPr extends PullRequest {
  story?: string;
  item?: string;
  /** Names of the failing required checks. */
  failing: string[];
  pending: number;
  passing: number;
  findingsOpen: number;
  actor?: {
    kind: "job" | "owner" | "orchestrator" | "pr";
    text: string;
    /** For a stacked pull request: the pull request that carries its checks. */
    pr?: number;
  };
  /** Set while the pull request is stacked under another that is still open. */
  held?: { under: number; reason: string };
  /** Every required check by name, so the page can list the running and failing ones. */
  checks: { name: string; state: "pass" | "fail" | "pending" }[];
  /** One sentence: why it is not merged. */
  why: string;
}
export interface BoardOwed extends Anomaly {
  kind: "note" | "act";
  key: string;
  /** For a note: whole days since it was raised. */
  ageDays?: number;
  /** True for a note older than the aging limit with no acknowledgement. */
  aging?: boolean;
  /** Set when the owner has recorded that the item was seen. */
  acknowledged?: { at: string; note: string };
}
export interface MissionBoard {
  observedAt: string;
  stories: EvaluatedStory[];
  lifecycle: Lifecycle;
  graph: {
    nodes: GraphNode[];
    edges: GraphEdge[];
    summary: {
      jobs: number;
      stories: number;
      items: number;
      unplannedItems: number;
    };
  };
  architecture: Architecture | null;
  sources: SourceStatus[];
  lessons: Lesson[];
  headline: {
    provenShare: number;
    liveJobs: number;
    /** Red self-checks, including a failing pull request check. */
    redChecks: number;
    /** Items owed to the owner; null when a source it depends on could not be read. */
    ownerOwed: number | null;
    /** The sources that could not be read, when `ownerOwed` is null. */
    ownerOwedUnknown?: string[];
    /** Plain words for the line: never "nothing is owed" unless every source was read. */
    ownerOwedText?: string;
    /** Self-checks by state; a check that is not set up is not counted as passing. */
    checkCounts: {
      pass: number;
      red: number;
      accepted: number;
      notSetUp: number;
      total: number;
    };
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
  owed: BoardOwed[];
  roles: RoleCard[];
  flow: BoardFlow;
  lead: BoardLead;
  scoreHistory: { at: string; share: number }[];
  /** Every anomaly with whether it has an answer. */
  anomalies?: BoardAnomaly[];
  pipeline: {
    commits: MissionSnapshot["batchCommits"];
    unaccounted: string[];
    observedAt: string;
  };
  prs: BoardPr[];
  errors: string[];
}
export interface Collectors {
  now(): Date;
  /** `overflow` is set when the output was larger than the read bound. */
  git(
    args: string[],
  ): Promise<{ code: number; stdout: string; overflow?: boolean }>;
  gh(
    args: string[],
  ): Promise<{ code: number; stdout: string; stderr?: string }>;
  processes(): Promise<ProcessInfo[]>;
  disk(path: string): Promise<{ freeBytes: number; totalBytes: number }>;
  cpuIdlePercent(): Promise<number>;
  /** Probe the watcher endpoint of a project (by real path): its handshake reply, or null. */
  probeWatcher(root: string, port?: number): Promise<WatcherReply | null>;
  /** The platform to read evidence for; the running one by default. */
  platform?: NodeJS.Platform;
}
