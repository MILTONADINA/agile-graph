import { setTimeout as delay } from "node:timers/promises";
import { createHash } from "node:crypto";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import type {
  ContextPacket,
  ExecutionPlan,
  ExecutionStep,
  GeneratorRegistration,
  InstalledWorkerBinding,
  ProjectConfig,
  ProjectPolicy,
  ProviderConfig,
  RunEvent,
  RunOutcome,
  RunRecord,
  Usage,
} from "@agile-graph/contracts";
import {
  assertGeneratorRegistration,
  assertInstalledWorkerBinding,
  isApiKind,
  isInstalledKind,
  readTurnBudget,
  sameGeneratorRegistration,
} from "@agile-graph/contracts";
import { ContextEngine } from "./context/index.js";
import { inputTokenCeiling } from "./tokens.js";
import { packetSavings } from "./insights-context.js";
import { decisionLedgerBudget } from "./accounting.js";
import { loadProject, loadProviders, projectDataDir } from "./project.js";
import { planSha256, RunStore, type PlanApproval } from "./store.js";
import {
  assertMandatoryExport,
  assertProvider,
  containsSecret,
  isAllowedPath,
  redact,
  safePath,
  unexportableMandatoryMemory,
  wholeRepository,
} from "./policy.js";
import {
  command,
  errorMessage,
  hash,
  id,
  LocalDetailError,
  now,
  readJson,
  RefusalError,
  writeJson,
} from "./util.js";
import { decide, decisionProviders } from "./decisions.js";
import { reviewPrior } from "./review-prior.js";
import { loadPromotionAuthority } from "./promotion-authority.js";
import {
  invokeApiWorker,
  estimateRequestCost,
  fitWorkerContext,
  StructuredOutputError,
  structuredOutputRetryFeedback,
  type WorkerInput,
  type WorkerProposal,
  type WorkerResult,
  proposalSchema,
} from "./workers/api.js";
import {
  invokeInstalledWorker,
  discoverInstalledWorkers,
} from "./workers/installed.js";
import {
  assertInstalledIdentity,
  bindInstalledWorker,
  installedProviderProfileSha256,
  InstalledIdentityError,
  isInstalledProvider,
} from "./workers/identity.js";
import {
  applyProposal,
  assertVerificationPaths,
  captureOriginals,
  createWorkspace,
  recoverBaseCommit,
  removeWorkspace,
  prepareProposal,
  restoreOriginals,
  workspaceFingerprint,
  gitFiles,
  PATH_ALIAS_ERROR,
} from "./execution/workspace.js";
import { manifestExecutionChanged } from "./execution/manifest-execution.js";
import {
  dockerAvailable,
  verifyInContainer,
  type VerificationResult,
} from "./execution/docker.js";
import {
  generateInContainer,
  type GeneratorResult,
} from "./execution/generator.js";
import { publishRun } from "./execution/publish.js";
import {
  changeDiff,
  runWrittenPaths as writtenPaths,
} from "./execution/change-diff.js";
import {
  checkScanRulings,
  findingId,
  invokeReviewWorker,
  scanFindingId,
  type ReviewScanFinding,
  type ScanRuling,
  invokeRepeatDecision,
  invokeVerifyFix,
  priorBlockingFindings,
  reviewHistoryExportable,
  reviewRecordExportable,
  earlierFindingsNotice,
  findingSignature,
  rejectionHistory,
  type RejectedFinding,
  repeatAction,
  reusableFixVerdicts,
  reviewOutcome,
  structuralFixNotice,
  VERIFY_FIX_LIMIT,
  verifyFixFeedback,
  type PriorFinding,
  type RepeatDecision,
  type RepeatDecisionInput,
  type ReviewInput,
  type VerifyFixInput,
  type VerifyFixResult,
  type WorkerReview,
} from "./workers/review.js";
import {
  invokePlanWorker,
  type Decomposition,
  type PlanInput,
} from "./workers/plan.js";
import { isLockfile, type ProjectProfile } from "./security/catalog.js";
import {
  assertVendoredPins,
  auditRecord,
  AuditNotSentError,
  candidateFingerprint,
  invokeSecurityHunter,
  invokeSecurityVerifier,
  MAX_THREAT_MODEL_BYTES,
  MAX_VERIFIED_CANDIDATES,
  THREAT_MODEL_DEFAULT_PATHS,
  validateFindings,
  type AuditCallInput,
  type AuditCandidate,
  type AuditHunt,
  type AuditRecord,
  type AuditVerification,
  type VerifyCallInput,
} from "./security/audit.js";
import {
  judgeReproducer,
  reproducerError,
  validateReproducer,
  type AuditReproducer,
  type ReproducerRun,
} from "./security/reproducer.js";
import {
  BASELINE_FILE,
  newFindings,
  OSV_DATABASE_ADVICE,
  osvDatabase,
  readCommittedBaseline,
  runSecurityScan,
  scannerImageId,
  type SecurityScan,
} from "./security/scan.js";
import {
  patchFeedbackFor,
  recordShown,
  RepeatedRequestError,
  READ_BUDGET_NOTICE,
  READ_BUDGET_REFUSAL,
  READ_BUDGET_STOPPED,
  REPEATED_REQUEST_FEEDBACK,
  requestedSourcePacket,
  SuppliedLines,
  UnexportableRequestError,
  unexportableRequestFeedback,
  assertExportablePatch,
  UnexportablePatchError,
  unexportablePatchFeedback,
  unseenPatchLocation,
  similarFilesNote,
} from "./execution/requested-sources.js";
import {
  checkedGit,
  checkedGitRaw,
  describeHiddenEntries,
  hiddenIndexEntries,
} from "./execution/git.js";
import {
  followUpObjective,
  likelyWorkerTurns,
  requiresSecurityReview,
  routePlan,
  unmetCriteria,
  WORKFLOWS,
} from "./planning.js";
import { dagParallelism } from "./scale.js";
import { isRunWide, markRunWide } from "./execution/run-wide.js";
import { passedChecksSnapshot, stoppedAtReview } from "./overview.js";
import { writeRunProvenance } from "./run-provenance.js";
import { DEFAULT_TEST_FILES, TESTER_STEP_ID, testerStep } from "./tester.js";
import { testerFocus } from "./execution/tester-context.js";
import {
  analyzeMutants,
  mutationFeedback,
  SURVIVORS_FED_BACK,
} from "./execution/mutation.js";
import {
  assertPlanVerificationSelection,
  resolveVerificationSelection,
} from "./verification-selection.js";
import { classifyError } from "./feedback.js";
import {
  memoryExpired,
  memoryNotYetValid,
} from "./context/memory-assertions.js";
import { failureSignature } from "./retro.js";
import { parseSpec, planFromSpec, SPECS_DIR } from "./specs.js";
import {
  applyRepair,
  checkpointPaths,
  parseDagCheckpoint,
  runDag,
  validateDag,
  writeScope,
  DagReconciliationError,
  DagRunStop,
  DAG_REPAIR_STEP,
  type DagCheckpoint,
  type DagIncomplete,
  type DagEvent,
} from "./execution/dag.js";
import {
  decideBatch,
  type DecisionBatchOptions,
  type DecisionBudget,
  type DecisionBatchResult,
} from "./decision-batch.js";
import {
  routeRetrieval,
  selectContext,
  contextSelectionCandidates,
  routeScopes,
  controlRecovery,
  controlCompletion,
  controlMemoryWrite,
  type DecisionSession,
} from "./decision-controls.js";

export interface EngineDependencies {
  worker?: (input: WorkerInput, workspace: string) => Promise<WorkerResult>;
  generator?: typeof generateInContainer;
  verify?: typeof verifyInContainer;
  dockerAvailable?: typeof dockerAvailable;
  /** Reviews a verified change; defaults to the configured reviewer's API. */
  review?: (input: ReviewInput) => Promise<{
    review: WorkerReview;
    model: string;
    usage: Usage;
  }>;
  /**
   * Checks whether one earlier review finding is fixed; defaults to a fresh
   * call to the configured reviewer's API.
   */
  verifyFix?: (input: VerifyFixInput) => Promise<{
    result: VerifyFixResult;
    model: string;
    usage: Usage;
  }>;
  /**
   * Decides what follows a repeated check failure; defaults to a fresh call
   * to the configured reviewer's API.
   */
  repeatDecision?: (input: RepeatDecisionInput) => Promise<{
    result: RepeatDecision;
    model: string;
    usage: Usage;
  }>;
  /**
   * The decision client for the optional review-round priors
   * (`policy.reviewPrior`); defaults to the typed decision batch client.
   */
  reviewPriorDecide?: (
    options: DecisionBatchOptions,
  ) => Promise<DecisionBatchResult>;
  /** Proposes plan steps; defaults to the planner provider's API. */
  planner?: (input: PlanInput) => Promise<{
    decomposition: Decomposition;
    model: string;
    usage: Usage;
  }>;
  /** The advisory security audit's hunter; defaults to the auditor's API. */
  securityHunter?: (
    input: AuditCallInput,
  ) => Promise<{ hunt: AuditHunt; model: string; usage: Usage }>;
  /** One advisory audit verifier call; defaults to the auditor's API. */
  securityVerifier?: (input: VerifyCallInput) => Promise<{
    verification: AuditVerification;
    model: string;
    usage: Usage;
  }>;
  /** Scans a verified run result; defaults to the offline scanner image. */
  securityScan?: (options: {
    root: string;
    profile: ProjectProfile;
    signal?: AbortSignal;
  }) => Promise<SecurityScan>;
  /** Wall clock for memory expiry, in epoch milliseconds; tests inject one. */
  now?: () => number;
}
// Findings past the ones listed in full, counted by tool and rule, so the
// worker knows how much is left rather than seeing them silently dropped.
function securityOverflow(
  rest: readonly { tool: string; rule: string }[],
): string[] {
  if (!rest.length) return [];
  const counts = new Map<string, number>();
  for (const { tool, rule } of rest)
    counts.set(`${tool} ${rule}`, (counts.get(`${tool} ${rule}`) ?? 0) + 1);
  return [
    `- and ${rest.length} more: ${[...counts]
      .map(([key, count]) => `${key} (${count})`)
      .join(", ")}`,
  ];
}
// At most this many new-finding fingerprints are recorded per scan for the
// next scan to compare (about 650 KB of 64-character digests); a scan with
// more records fingerprintsTruncated, and the comparison says truncated.
export const SECURITY_FINGERPRINT_LIMIT = 10_000;
/** What graph-engine security-audit reports; advisory, never a gate. */
export interface SecurityAuditResult {
  runId: string;
  advisory: true;
  providerId: string;
  model: string;
  schema: string;
  /** Files of the run's change that were audited. */
  files: number;
  /** Distinct candidates the hunter proposed. */
  candidates: number;
  /** Candidates a verifier checked; at most MAX_VERIFIED_CANDIDATES. */
  verified: number;
  /** Candidates past the verification cap, never reported as findings. */
  unverified: number;
  /**
   * confirmed counts findings a reproducer demonstrated in the offline
   * sandbox; traced counts the needs_validation records the verifier traced
   * completely but nothing demonstrated. confirmed + traced is the number of
   * verifier-confirmed findings.
   */
  counts: {
    confirmed: number;
    needs_validation: number;
    traced: number;
    rejected: number;
    invalid: number;
  };
  /** Each proposed reproducer's outcome, by finding fingerprint; advisory. */
  reproducers: (ReproducerRun & { fingerprint: string })[];
  /** The threat model given to the hunter and verifiers, if one was found. */
  threatModel: { path: string; sha256: string } | null;
  /**
   * The run workspace's fingerprint when the audited diff was built. A
   * reproducer runs only on that snapshot, never on a workspace changed
   * after it.
   */
  snapshotHash: string;
  /** Records valid under Cloudflare's report schema, sorted by fingerprint. */
  findings: AuditRecord[];
  /** Verified candidates whose record failed the schema, and why. */
  invalid: { fingerprint: string; title: string; errors: string[] }[];
  usage: Usage;
  note: string;
}
// The scanner image graph-engine security-scan builds and uses by default.
export const SECURITY_SCAN_IMAGE = "graph-security:local";
// The worker step that repairs a multi-step plan whose combined checks failed.
export { DAG_REPAIR_STEP };
const cloudSignals = (state: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(state).filter(
      ([, value]) =>
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value)),
    ),
  );
export class GraphEngine {
  readonly context: ContextEngine;
  readonly store: RunStore;
  readonly dataDir: string;
  private active = new Map<
    string,
    { controller: AbortController; promise: Promise<void> }
  >();
  private closing?: Promise<void>;
  private constructor(
    readonly root: string,
    public config: ProjectConfig,
    private deps: EngineDependencies,
  ) {
    this.dataDir = projectDataDir(config.projectId);
    // The run store opens first because it can refuse to open (a database
    // left by a newer engine, or a file that is not a database). The context
    // engine starts a database worker that keeps the process alive until it
    // is closed, and a failed constructor leaves nothing to close it.
    this.store = new RunStore(this.dataDir, config.projectId);
    this.context = new ContextEngine({
      projectId: config.projectId,
      root,
      dataDir: this.dataDir,
      policy: config.policy,
      ...(deps.now ? { now: deps.now } : {}),
    });
  }
  static async open(
    root: string,
    deps: EngineDependencies = {},
  ): Promise<GraphEngine> {
    const absolute = path.resolve(root);
    const config = await loadProject(absolute);
    // Register configured decision keys before any project subprocess starts.
    await decisionProviders(projectDataDir(config.projectId));
    const engine = new GraphEngine(absolute, config, deps);
    try {
      await engine.store.recoverInterrupted();
      return engine;
    } catch (error) {
      await engine.close();
      throw error;
    }
  }
  async providers(): Promise<ProviderConfig[]> {
    return loadProviders(this.dataDir);
  }
  /** Local provider settings are not part of policyHash: freeze only installed
   * roles that opted into executable binding, and never silently rebind them. */
  private async frozenInstalledWorkers(
    steps: ExecutionStep[],
  ): Promise<InstalledWorkerBinding[] | undefined> {
    const providers = await this.providers();
    const bindings: InstalledWorkerBinding[] = [];
    for (const providerId of new Set(
      steps
        .filter((step) => step.kind === "worker")
        .map((step) => step.providerId),
    )) {
      const provider = providers.find((entry) => entry.id === providerId);
      if (!provider)
        throw new Error("A planned worker is no longer configured");
      const binding = await bindInstalledWorker(
        provider,
        this.config.policy.requireInstalledWorkerIdentity === true,
      );
      if (binding) bindings.push(binding);
    }
    return bindings.length || this.config.policy.requireInstalledWorkerIdentity
      ? bindings
      : undefined;
  }
  /** Validate using the retained plan, not a later stored plan with its ID.
   * A removed identity, or a provider redefined as an API, cannot drop a pin. */
  private plannedInstalledWorkers(
    plan: ExecutionPlan,
  ): InstalledWorkerBinding[] {
    const ids = new Set(
      plan.steps
        .filter((step) => step.kind === "worker")
        .map((step) => step.providerId),
    );
    const bindings =
      plan.installedWorkers === undefined ? [] : plan.installedWorkers;
    try {
      if (!Array.isArray(bindings)) throw new Error("Invalid binding list");
      bindings.forEach(assertInstalledWorkerBinding);
      if (
        new Set(bindings.map((entry) => entry.providerId)).size !==
          bindings.length ||
        bindings.some((entry) => !ids.has(entry.providerId))
      )
        throw new Error("Duplicate or unexpected binding");
    } catch {
      throw new InstalledIdentityError(
        "The plan's installed-worker identity bindings are invalid; create a fresh plan",
      );
    }
    return bindings;
  }
  private async assertPlanInstalledWorkers(plan: ExecutionPlan): Promise<void> {
    const bindings = this.plannedInstalledWorkers(plan);
    const providers = await this.providers();
    const ids = new Set(
      plan.steps
        .filter((step) => step.kind === "worker")
        .map((step) => step.providerId),
    );
    for (const providerId of ids) {
      const provider = providers.find((entry) => entry.id === providerId);
      const binding = bindings.find((entry) => entry.providerId === providerId);
      if (!provider) {
        if (binding || this.config.policy.requireInstalledWorkerIdentity)
          throw new InstalledIdentityError(
            "A reviewed installed-worker profile is no longer configured; create a fresh plan",
          );
        continue;
      }
      if (
        binding ||
        provider.installedIdentity ||
        (isInstalledProvider(provider) &&
          this.config.policy.requireInstalledWorkerIdentity)
      ) {
        if (!binding)
          throw new InstalledIdentityError(
            "The plan has no approved binding for an installed worker; create a fresh plan",
          );
        await assertInstalledIdentity(provider, true, binding);
      }
    }
  }
  /** Reload for every turn and every native subprocess, including discovery
   * probes. A captured WorkerInput must not outlive its reviewed profile. */
  private async assertDispatchIdentity(
    plan: ExecutionPlan,
    provider: ProviderConfig,
  ): Promise<InstalledWorkerBinding | undefined> {
    const binding = this.plannedInstalledWorkers(plan).find(
      (entry) => entry.providerId === provider.id,
    );
    const current = (await this.providers()).find(
      (entry) => entry.id === provider.id,
    );
    // A pin belongs to its provider, not every sibling in a mixed plan.
    // Explicitly unpinned steps remain legacy when policy permits them;
    // fallback selection separately excludes unreviewed installed additions.
    const required = this.config.policy.requireInstalledWorkerIdentity === true;
    if (
      !binding &&
      !provider.installedIdentity &&
      !current?.installedIdentity &&
      !(
        required &&
        (isInstalledProvider(provider) ||
          (current && isInstalledProvider(current)))
      )
    )
      return undefined;
    if (
      !binding ||
      !current ||
      installedProviderProfileSha256(provider) !==
        binding.providerProfileSha256 ||
      installedProviderProfileSha256(current) !== binding.providerProfileSha256
    )
      throw new InstalledIdentityError(
        "An installed-worker profile changed or has no plan binding; create a fresh plan",
      );
    await assertInstalledIdentity(current, true, binding);
    return binding;
  }
  private decisionBudget(ownerId: string): DecisionBudget {
    return decisionLedgerBudget({
      store: this.store,
      policy: () => this.config.policy,
      ownerId,
      nowMs: () => this.deps.now?.() ?? Date.now(),
    });
  }
  private async decisionSession(
    ownerId: string,
    state: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<DecisionSession> {
    const promotion = await loadPromotionAuthority(this.dataDir, {
      projectId: this.config.projectId,
      policyVersion: hash(this.config.policy),
    });
    return {
      projectId: this.config.projectId,
      state,
      // Only non-content operational counters/flags are eligible for hosted
      // routing by default. Source text, paths, objectives and memories stay out.
      cloudState: cloudSignals(state),
      policy: this.config.policy,
      providers: await decisionProviders(this.dataDir),
      evidence: promotion.evidence,
      promotionBinding: promotion.binding,
      signal,
      budget: this.decisionBudget(ownerId),
    };
  }
  /**
   * One round of mutation analysis on a tester's staged tests: records the
   * outcome as a `mutation.analyzed` event and returns the feedback for the
   * tester when mutants survive, or undefined. Surviving mutants are put to
   * the decision providers as `mutant_equivalence` questions; one is dropped
   * only when that category is promoted and the answer is `equivalent`, so
   * in shadow mode every survivor goes back and the answers are recorded.
   */
  private async mutationRound(input: {
    run: RunRecord;
    stepId: string;
    round: number;
    workspace: string;
    staged: Map<string, { absolute: string; content: string }>;
    targets: readonly string[];
    snapshotHash: string;
    signal?: AbortSignal;
    withState: (
      state: Record<string, unknown>,
    ) => Omit<DecisionBatchOptions, "questions">;
  }): Promise<string | undefined> {
    const outcome = await analyzeMutants({
      workspace: input.workspace,
      tests: new Map(
        [...input.staged].map(([file, { content }]) => [file, content]),
      ),
      targets: input.targets,
      checks: input.run.plan.verification,
      policy: this.config.policy,
      snapshotHash: input.snapshotHash,
      verify: this.deps.verify ?? verifyInContainer,
      ...(input.signal ? { signal: input.signal } : {}),
    });
    let survivors = outcome.survivors.slice(0, SURVIVORS_FED_BACK);
    let equivalent = 0;
    if (survivors.length) {
      // Local judgement only: the questions carry no source text and are
      // never exportable; the mutated lines stay in the local state.
      const lines = new Map<string, string[]>();
      const lineOf = async (file: string, line: number) => {
        if (!lines.has(file))
          lines.set(
            file,
            (
              input.staged.get(file)?.content ??
              (await readFile(
                await safePath(input.workspace, file, this.config.policy),
                "utf8",
              ))
            ).split("\n"),
          );
        return lines.get(file)![line - 1] ?? "";
      };
      const mutants = await Promise.all(
        survivors.map(async (mutant, index) => ({
          id: `m${index + 1}`,
          line: (await lineOf(mutant.path, mutant.line)).slice(0, 300),
          change: mutant.description,
        })),
      );
      const result = await decideBatch({
        ...input.withState({ mutants }),
        questions: mutants.map(({ id }) => ({
          id,
          category: "mutant_equivalence",
          candidates: {
            distinct: "The change can alter the program's observable behaviour",
            equivalent:
              "The change cannot alter the program's observable behaviour",
          },
          baseline: "distinct",
          exportable: false,
        })),
      });
      if (result.records.length)
        this.captureDecision(input.run, "mutant_equivalence", result);
      const kept = survivors.filter(
        (_, index) => result.selections[`m${index + 1}`] !== "equivalent",
      );
      equivalent = survivors.length - kept.length;
      survivors = kept;
    }
    this.store.event(
      input.run.id,
      "mutation.analyzed",
      {
        round: input.round,
        status: outcome.status,
        mutants: outcome.mutants,
        killed: outcome.killed,
        ...("inconclusive" in outcome
          ? { inconclusive: outcome.inconclusive }
          : {}),
        survived: outcome.survivors.length,
        equivalent,
        score: outcome.score,
        // Locations and operators only, never source text.
        survivors: survivors.map(
          ({ path, line, description }) => `${path}:${line}: ${description}`,
        ),
      },
      input.stepId,
    );
    return survivors.length ? mutationFeedback(survivors) : undefined;
  }
  /**
   * The optional prior after a rejected review round: scores recorded as
   * `review.prior` events, advisory only. It never changes a verdict, the
   * feedback or any check, and a failure is reported and otherwise ignored.
   */
  private async reviewPriorRound(input: {
    run: RunRecord;
    stepId: string;
    snapshotHash: string;
    exportable: boolean;
    withState: (
      state: Record<string, unknown>,
    ) => Omit<DecisionBatchOptions, "questions">;
    signal: AbortSignal;
  }): Promise<void> {
    if (this.config.policy.reviewPrior?.enabled !== true) return;
    const { run, stepId, snapshotHash } = input;
    const report = (type: string, data: Record<string, unknown>) =>
      this.store.event(
        run.id,
        type,
        { advisory: true, snapshotHash, ...data },
        stepId,
      );
    try {
      const rounds = this.store
        .events(run.id)
        .filter(
          (event) =>
            event.type === "review.completed" &&
            event.data.by !== "person" &&
            Array.isArray(event.data.findings),
        )
        .map((event) => ({
          summary: String(event.data.summary ?? ""),
          findings: (event.data.findings as Record<string, unknown>[])
            .filter((finding) => typeof finding?.message === "string")
            .map((finding) => ({
              severity:
                finding.severity === "blocking"
                  ? ("blocking" as const)
                  : ("advisory" as const),
              path: typeof finding.path === "string" ? finding.path : null,
              message: String(finding.message),
            })),
        }));
      const outcome = await reviewPrior({
        session: {
          ...input.withState({}),
          providers: await decisionProviders(this.dataDir),
          budget: this.decisionBudget(run.plan.id),
          signal: input.signal,
        },
        rounds,
        exportable: input.exportable,
        ...(this.deps.reviewPriorDecide
          ? { decide: this.deps.reviewPriorDecide }
          : {}),
      });
      if (outcome.status === "off") return;
      if (outcome.status === "skipped")
        return void report("review.prior_skipped", { reason: outcome.reason });
      if (outcome.result)
        this.captureDecision(run, "review_prior", outcome.result);
      if (outcome.status === "failed")
        return void report("review.prior_failed", { reason: outcome.reason });
      report("review.prior", {
        round: rounds.length,
        scores: outcome.scores,
        flagged: outcome.flagged,
        note: "Priors only: they never grant ACCEPT, change the verdict or satisfy a merge check.",
      });
    } catch (error) {
      if (input.signal.aborted) throw error;
      report("review.prior_failed", { reason: redact(errorMessage(error)) });
    }
  }
  private captureDecision(
    run: RunRecord,
    stage: string,
    result: DecisionBatchResult,
  ): void {
    for (const record of result.records) this.store.decision(record);
    run.usage = this.store.usage(run.plan.id);
    this.store.saveRun(run);
    this.store.event(run.id, `decision.${stage}`, {
      selections: result.selections,
      callUsage: result.usage,
      decisionIds: result.records.map((record) => record.id),
    });
  }
  // A configured tester's step comes first: it writes tests for the
  // acceptance criteria, limited to new test files, before the implementing
  // steps run; the combined result is verified, reviewed and scanned like
  // any multi-step plan.
  private async withTester(
    steps: ExecutionStep[],
    acceptance: string[],
    spec?: ExecutionPlan["spec"],
  ): Promise<ExecutionStep[]> {
    const tester = this.config.tester;
    if (!tester) return steps;
    if (steps.some((step) => step.id === TESTER_STEP_ID))
      throw new Error(
        `Step ID ${TESTER_STEP_ID} is reserved for the configured tester; rename that step`,
      );
    if (steps.length >= 100)
      throw new Error(
        "A plan with a tester may have at most 99 other steps; split the work",
      );
    const provider = (await this.availableWorkers()).find(
      (candidate) => candidate.id === tester.providerId,
    );
    if (!provider) {
      // A configured, permitted tester can still be unusable (the cost cap,
      // or an installed client that is missing): name the actual reason.
      const reason = (await this.workerReasons()).find(
        (entry) => entry.id === tester.providerId,
      )?.reason;
      throw new Error(
        reason
          ? `Tester ${tester.providerId} is unavailable: ${reason}`
          : `Tester ${tester.providerId} is not a configured provider the policy permits`,
      );
    }
    // Test first: the tester's step runs before every other step.
    return validateDag([
      testerStep({
        providerId: provider.id,
        acceptance,
        writes: tester.writes,
        spec,
      }),
      ...steps.map((step) =>
        step.dependsOn.length ? step : { ...step, dependsOn: [TESTER_STEP_ID] },
      ),
    ]).steps;
  }
  /**
   * A warning when a plan's roles are likely to need more model calls than
   * policy.maxTurns allows for the whole run, or undefined.
   */
  turnWarning(plan: Pick<ExecutionPlan, "steps">): string | undefined {
    const needed = likelyWorkerTurns(plan, {
      reviewer: Boolean(this.config.review),
      maxAttempts: this.config.policy.maxAttempts,
    });
    return needed > this.config.policy.maxTurns
      ? `This plan may need about ${needed} model calls (its steps, reviews, checks of earlier review findings and repair attempts), but policy.maxTurns allows ${this.config.policy.maxTurns} for the whole run. To allow more, raise policy.maxTurns and plan again before starting: a policy change refuses this plan, and once a run starts it voids resume and review-approve for that run.`
      : undefined;
  }
  /**
   * What to tell the person about a plan they just created, before a run
   * refuses it: a plan without verification commands can never run, and
   * one that needs more model calls than policy.maxTurns may stop half way.
   */
  planWarnings(plan: Pick<ExecutionPlan, "steps" | "verification">): string[] {
    const turns = this.turnWarning(plan);
    return [
      ...(plan.verification.length === 0
        ? [
            "This plan has no verification commands, so it cannot run: a plan keeps the commands configured when it was created. Add a check with graph-engine check-add <image> <command...>, then create a new plan.",
          ]
        : []),
      ...(turns ? [turns] : []),
    ];
  }
  // A plan keeps the verification configured when it was created, so adding
  // checks later never makes it runnable; say which of the two to do.
  private assertPlanVerification(
    plan: Pick<ExecutionPlan, "verification" | "verificationSelection">,
  ) {
    if (plan.verification.length === 0)
      throw new Error(
        this.config.verification.length > 0
          ? "This plan was created before any verification command was configured; create a new plan"
          : "Configure verification commands with graph-engine check-add, then create a new plan: a plan keeps the commands configured when it was created",
      );
    assertPlanVerificationSelection(plan, this.config.verification);
  }
  private async assertCurrentPlanVerification(
    plan: ExecutionPlan,
  ): Promise<void> {
    await this.refresh();
    if (hash(this.config.policy) !== plan.policyHash)
      throw new Error("Policy changed during execution; create a fresh plan");
    this.assertPlanVerification(plan);
  }
  // Configured workers the policy permits and, for installed agents, that
  // are installed.
  /**
   * Each configured worker and why it cannot be used, if it cannot, so an
   * error can say exactly what to change.
   */
  async workerReasons(): Promise<{ id: string; reason: string | null }[]> {
    const configured = await this.providers();
    const installed = configured.some((p) => isInstalledKind(p.kind))
      ? await discoverInstalledWorkers(configured, this.config.policy)
      : [];
    return configured.map((p) => {
      try {
        assertProvider(p, this.config.policy);
      } catch (error) {
        return {
          id: p.id,
          reason: `${(error as Error).message}${
            (error as Error).message.startsWith(
              "Project policy does not allow provider",
            )
              ? ` (add it to policy.providers with graph-engine provider-enable ${p.id})`
              : ""
          }`,
        };
      }
      if (
        isInstalledKind(p.kind) &&
        !installed.some(
          (c) =>
            (c.providerId ? c.providerId === p.id : c.kind === p.kind) &&
            c.available,
        )
      )
        return {
          id: p.id,
          reason: `the installed ${p.kind} client is not available (see graph-engine capabilities)`,
        };
      return { id: p.id, reason: null };
    });
  }
  private async unavailableWorkersMessage(prefix: string): Promise<string> {
    const reasons = (await this.workerReasons()).filter(
      (entry) => entry.reason,
    );
    return reasons.length
      ? `${prefix} Configured workers that cannot be used: ${reasons
          .map((entry) => `${entry.id}: ${entry.reason}`)
          .join("; ")}.`
      : `${prefix} No worker is configured; add one with graph-engine provider-add.`;
  }
  private async availableWorkers(): Promise<ProviderConfig[]> {
    const configured = await this.providers();
    const installed = configured.some((p) => isInstalledKind(p.kind))
      ? await discoverInstalledWorkers(configured, this.config.policy)
      : [];
    return configured.filter((p) => {
      try {
        assertProvider(p, this.config.policy);
        return (
          !isInstalledKind(p.kind) ||
          installed.some(
            (capability) =>
              (capability.providerId
                ? capability.providerId === p.id
                : capability.kind === p.kind) && capability.available,
          )
        );
      } catch {
        return false;
      }
    });
  }
  /**
   * Asks a planner to break an objective into dependency-ordered steps. The
   * result is only a proposal: nothing runs until a person creates a plan
   * from the steps (`graph-engine plan --steps`), which validates them again.
   */
  async proposeSteps(input: {
    objective: string;
    acceptance: string[];
    plannerId: string;
    providerId?: string;
    effort?: string;
    /** Use only exportable context and return only exportable text. */
    exportOnly?: boolean;
    signal?: AbortSignal;
  }): Promise<{
    steps: ExecutionStep[];
    rationale: string;
    planner: { id: string; model: string };
    usage: Usage;
    snapshotId: string;
  }> {
    await this.refresh();
    if (
      !input.objective.trim() ||
      input.acceptance.length === 0 ||
      input.acceptance.some((a) => !a.trim())
    )
      throw new Error(
        "An objective and explicit acceptance criteria are required",
      );
    const policy = this.config.policy;
    const planner = (await this.providers()).find(
      (provider) => provider.id === input.plannerId,
    );
    if (!planner)
      throw new Error(
        `Planner ${input.plannerId} is not a configured provider`,
      );
    if (!isApiKind(planner.kind) && planner.kind !== "local")
      throw new Error(
        `Planner ${planner.id} must be an API or local provider; installed agents cannot plan yet`,
      );
    assertProvider(planner, policy);
    const available = await this.availableWorkers();
    const implementer = input.providerId
      ? available.find((provider) => provider.id === input.providerId)
      : available[0];
    if (!implementer)
      throw new Error(
        input.providerId
          ? `Selected worker ${input.providerId} is unavailable under project policy: ${
              (await this.workerReasons()).find(
                (entry) => entry.id === input.providerId,
              )?.reason ??
              "it is not configured; add it with graph-engine provider-add"
            }`
          : await this.unavailableWorkersMessage(
              "No permitted worker is available to implement the steps.",
            ),
      );
    assertProvider(implementer, policy, input.effort);
    // The planner's step text becomes a cloud implementer's objective, so a
    // cloud implementer limits a local planner to exportable context too.
    const exportOnly =
      input.exportOnly === true ||
      planner.kind !== "local" ||
      implementer.kind !== "local";
    const snapshot = await this.context.index({ semantic: false });
    let context = await this.context.getContext({
      query: input.objective,
      snapshotId: snapshot.id,
      mandatory: input.acceptance,
      exportOnly,
      budgetTokens: inputTokenCeiling(policy, planner),
    });
    if (exportOnly) {
      // As for cloud context_get: only authorized memory and exportable,
      // secret-free excerpts, whichever planner reads them.
      assertMandatoryExport(context, policy, { attributedOnly: false });
      context.items = context.items.filter(
        (item) =>
          item.source &&
          isAllowedPath(item.source.path, policy, true) &&
          !containsSecret(item.text),
      );
    }
    // Decompositions share one cost owner per project and UTC day, so
    // maxCostUsd and maxTurns bound a day's planner calls, however many.
    const ownerId = `decompose-${now().slice(0, 10)}`;
    const callId = `worker-plan-${id()}`;
    const started = Date.now();
    while (!(await this.store.tryAcquireWorker(callId, policy.maxWorkers))) {
      if (Date.now() - started > policy.timeoutSeconds * 1000)
        throw new Error("Worker concurrency wait timed out");
      await delay(50, undefined, { signal: input.signal });
    }
    let result: Awaited<ReturnType<typeof invokePlanWorker>>;
    try {
      if (input.signal?.aborted) throw new Error("Decomposition cancelled");
      // The slot wait can outlast consent. Read the authorization again and
      // refuse before reserving, so a withdrawn export costs nothing.
      if (exportOnly) {
        context = await this.context.withCurrentExportAuthorization(context);
        assertMandatoryExport(context, policy, { attributedOnly: false });
      }
      try {
        this.store.reserveCall(
          ownerId,
          callId,
          planner.id,
          estimateRequestCost(
            planner,
            policy.maxContextTokens,
            policy.maxOutputTokens,
          ),
          policy.maxCostUsd,
          policy.maxTurns,
        );
      } catch (error) {
        throw new Error(
          `Today's decompositions have reached the project's limits (policy.maxTurns planner calls, policy.maxCostUsd estimated cost): ${errorMessage(error)}`,
          { cause: error },
        );
      }
      result = await (this.deps.planner ?? invokePlanWorker)({
        provider: planner,
        policy,
        objective: input.objective,
        acceptance: input.acceptance,
        context,
        signal: input.signal,
      });
      this.store.settleCall(ownerId, callId, planner.id, result.usage);
    } finally {
      this.store.releaseWorker(callId);
    }
    if (
      exportOnly &&
      [
        result.decomposition.rationale,
        ...result.decomposition.steps.flatMap((step) => [
          step.objective,
          ...(step.covers ?? []),
        ]),
      ].some(containsSecret)
    )
      throw new Error(
        "The proposed steps contain a potential secret and cannot be returned",
      );
    const steps = validateDag(
      result.decomposition.steps.map((step) => ({
        id: step.id,
        kind: "worker" as const,
        objective: step.objective,
        dependsOn: step.dependsOn,
        providerId: implementer.id,
        ...(input.effort ? { effort: input.effort } : {}),
        // Only when the planner named some, so a step without coverage has
        // no covers key and its plan hashes as before.
        ...(step.covers?.length ? { covers: step.covers } : {}),
      })),
    ).steps;
    return {
      steps,
      rationale: result.decomposition.rationale,
      planner: { id: planner.id, model: result.model },
      usage: result.usage,
      snapshotId: snapshot.id,
    };
  }
  // The project's configured reviewer, which must be an API or local worker.
  private async reviewer(
    providerId = this.config.review?.providerId,
    role: "reviewer" | "auditor" = "reviewer",
  ): Promise<ProviderConfig> {
    const reviewer = (await this.providers()).find(
      (provider) => provider.id === providerId,
    );
    if (!providerId || !reviewer)
      throw new Error(
        `Configured ${role === "reviewer" ? "reviewer" : "security auditor"} ${providerId} is not a configured provider`,
      );
    if (!isApiKind(reviewer.kind) && reviewer.kind !== "local")
      throw new Error(
        role === "reviewer"
          ? `Reviewer ${reviewer.id} must be an API or local provider; installed agents cannot review yet`
          : `Security auditor ${reviewer.id} must be an API or local provider; installed agents cannot audit`,
      );
    assertProvider(reviewer, this.config.policy);
    return reviewer;
  }
  // The reviewer a run was started with, or the configured one for a run
  // that has not recorded it yet.
  private runReviewerId(runId: string): string | undefined {
    const recorded = this.store
      .events(runId)
      .find((event) => event.type === "review.configured");
    if (!recorded) return this.config.review?.providerId;
    return typeof recorded.data.providerId === "string"
      ? recorded.data.providerId
      : undefined;
  }
  // Reviews, and checks of earlier findings, share the run's worker slots,
  // turn budget and cost reservations.
  private invokeReviewer(input: ReviewInput, plan: ExecutionPlan) {
    return this.reviewerCall(input, plan, () =>
      (this.deps.review ?? invokeReviewWorker)(input),
    );
  }
  private invokeFixCheck(input: VerifyFixInput, plan: ExecutionPlan) {
    return this.reviewerCall(input, plan, () =>
      (this.deps.verifyFix ?? invokeVerifyFix)(input),
    );
  }
  private invokeRepeatDecisionCall(
    input: RepeatDecisionInput,
    plan: ExecutionPlan,
  ) {
    return this.reviewerCall(input, plan, () =>
      (this.deps.repeatDecision ?? invokeRepeatDecision)(input),
    );
  }
  private async reviewerCall<T extends { usage: Usage }>(
    input: Pick<ReviewInput, "provider" | "policy" | "signal">,
    plan: ExecutionPlan,
    call: () => Promise<T>,
  ): Promise<T> {
    await this.assertCurrentPlanVerification(plan);
    const callId = `worker-review-${id()}`;
    const started = Date.now();
    while (
      !(await this.store.tryAcquireWorker(callId, input.policy.maxWorkers))
    ) {
      if (Date.now() - started > input.policy.timeoutSeconds * 1000)
        throw new Error("Worker concurrency wait timed out");
      await delay(50, undefined, { signal: input.signal });
    }
    try {
      if (input.signal?.aborted) throw new Error("Run cancelled");
      await this.assertCurrentPlanVerification(plan);
      this.store.reserveCall(
        plan.id,
        callId,
        input.provider.id,
        estimateRequestCost(
          input.provider,
          input.policy.maxContextTokens,
          input.policy.maxOutputTokens,
        ),
        input.policy.maxCostUsd,
        input.policy.maxTurns,
      );
      const result = await call();
      this.store.settleCall(plan.id, callId, input.provider.id, result.usage);
      return result;
    } finally {
      this.store.releaseWorker(callId);
    }
  }
  /**
   * `onReserved` runs once the call holds a slot and its reservation, just
   * before the request is sent: a dispatch recorded any earlier (a cancel or
   * timeout while waiting for a slot, or a refused reservation) would count
   * a worker turn the ledger never reserved, and resume would refuse it.
   */
  private async invokeWorker(
    input: WorkerInput,
    workspace: string,
    run: RunRecord,
    stepId: string,
    onReserved?: () => void,
  ): Promise<WorkerResult> {
    // These hold for the whole run: each error is tagged (the same object
    // is thrown) so a DAG's generate callback can stop all starts on it.
    const validateIdentity = async () => {
      await this.refresh();
      if (hash(this.config.policy) !== run.plan.policyHash)
        throw markRunWide(
          new Error("Policy changed during execution; dispatch stopped"),
        );
      try {
        this.assertPlanVerification(run.plan);
        return this.assertDispatchIdentity(run.plan, input.provider);
      } catch (error) {
        throw markRunWide(error);
      }
    };
    const installedBinding = await validateIdentity();
    const beforeInstalledCommand = async () => {
      await validateIdentity();
    };
    input = {
      ...input,
      ...(installedBinding ? { installedBinding } : {}),
      beforeInstalledCommand,
      onInstalledDispatch: (capability) => {
        if (!installedBinding) return;
        if (
          !capability.identity ||
          capability.identity.realpath !== installedBinding.identity.realpath ||
          capability.identity.sha256 !== installedBinding.identity.sha256
        )
          throw new InstalledIdentityError(
            "Installed-worker dispatch did not verify the plan's executable identity",
          );
        this.store.event(
          run.id,
          "worker.identity_used",
          {
            planSha256: planSha256(run.plan),
            providerId: input.provider.id,
            providerProfileSha256: installedBinding.providerProfileSha256,
            identity: capability.identity,
            version: capability.version,
          },
          stepId,
        );
      },
    };
    // A run's packet is built once; consent withdrawn since then must stop
    // the next cloud turn, so authorization is read again at each dispatch.
    if (input.provider.kind !== "local")
      input = {
        ...input,
        context: await this.context.withCurrentExportAuthorization(
          input.context,
        ),
      };
    input = fitWorkerContext(input);
    const callId = `worker-${id()}`;
    const started = Date.now();
    while (
      !(await this.store.tryAcquireWorker(callId, input.policy.maxWorkers))
    ) {
      if (Date.now() - started > input.policy.timeoutSeconds * 1000)
        throw new Error("Worker concurrency wait timed out");
      await delay(50, undefined, { signal: input.signal });
    }
    try {
      if (input.signal?.aborted) throw new Error("Run cancelled");
      // Slot acquisition can await another process. Refuse drift before the
      // reservation, and again in the adapter immediately before each probe.
      await beforeInstalledCommand();
      // The slot wait can outlast consent. Read the authorization again and
      // refuse before reserving, so a withdrawn export costs nothing.
      if (input.provider.kind !== "local") {
        input = {
          ...input,
          context: await this.context.withCurrentExportAuthorization(
            input.context,
          ),
        };
        assertMandatoryExport(input.context, input.policy, {
          attributedOnly: false,
        });
      }
      try {
        this.store.reserveCall(
          run.plan.id,
          callId,
          input.provider.id,
          estimateRequestCost(
            input.provider,
            input.policy.maxContextTokens,
            input.policy.maxOutputTokens,
          ),
          input.policy.maxCostUsd,
          input.policy.maxTurns,
        );
      } catch (error) {
        // The cost cap and the shared turn budget bound the whole run.
        throw markRunWide(error);
      }
      onReserved?.();
      let result: WorkerResult;
      try {
        result = this.deps.worker
          ? await this.deps.worker(input, workspace)
          : isInstalledKind(input.provider.kind)
            ? await invokeInstalledWorker(input, workspace)
            : await invokeApiWorker(input);
      } catch (error) {
        // The provider answered: record what it reported spending before
        // the turn loop returns the output to the worker.
        if (error instanceof StructuredOutputError)
          this.store.settleCall(
            run.plan.id,
            callId,
            input.provider.id,
            error.usage,
          );
        throw error;
      }
      this.store.settleCall(
        run.plan.id,
        callId,
        input.provider.id,
        result.usage,
      );
      return result;
    } finally {
      this.store.releaseWorker(callId);
    }
  }
  async refresh(): Promise<ProjectConfig> {
    const config = await loadProject(this.root);
    if (config.projectId !== this.config.projectId)
      throw markRunWide(
        new Error("Project identity changed; restart the engine"),
      );
    // A running DAG holds this object, so it keeps its identity, but its
    // contents become the file's exactly: a key removed from the file is
    // removed here, and keys keep the file's order, which the policy hash
    // depends on.
    const policy: Partial<ProjectPolicy> = this.config.policy;
    for (const key of Object.keys(policy) as (keyof ProjectPolicy)[])
      delete policy[key];
    Object.assign(this.config.policy, config.policy);
    this.config = { ...config, policy: this.config.policy };
    this.context.updatePolicy(config.policy);
    return this.config;
  }
  private frozenGenerators(steps: ExecutionStep[]): GeneratorRegistration[] {
    const ids = [
      ...new Set(
        steps
          .filter((step) => step.kind === "generator")
          .map((step) => step.generatorId!),
      ),
    ];
    return ids.map((generatorId) => {
      const matches = (this.config.generators ?? []).filter(
        (registration) => registration.id === generatorId,
      );
      if (matches.length !== 1)
        throw new Error(
          `Generator ${generatorId} is not registered exactly once; register it before planning`,
        );
      return structuredClone(matches[0]!);
    });
  }
  private plannedGenerators(plan: ExecutionPlan): GeneratorRegistration[] {
    const ids = new Set(
      plan.steps
        .filter((step) => step.kind === "generator")
        .map((step) => step.generatorId),
    );
    const frozen = plan.generators ?? [];
    if (
      ids.has(undefined) ||
      frozen.length !== ids.size ||
      new Set(frozen.map((registration) => registration.id)).size !==
        frozen.length
    )
      throw new Error("Plan has an incomplete generator registration binding");
    for (const registration of frozen) {
      assertGeneratorRegistration(registration);
      if (!ids.has(registration.id))
        throw new Error("Plan has an unexpected generator registration");
    }
    return frozen;
  }
  /** A frozen command never survives removal, replacement, or same-ID re-add. */
  private assertLiveGenerators(
    plan: ExecutionPlan,
    pendingStepIds?: ReadonlySet<string>,
  ): void {
    const frozen = this.plannedGenerators(plan);
    const live = this.config.generators ?? [];
    for (const step of plan.steps) {
      if (
        step.kind !== "generator" ||
        (pendingStepIds && !pendingStepIds.has(step.id))
      )
        continue;
      const expected = frozen.find(
        (registration) => registration.id === step.generatorId,
      )!;
      const matches = live.filter(
        (registration) => registration.id === step.generatorId,
      );
      if (
        matches.length !== 1 ||
        !sameGeneratorRegistration(expected, matches[0]!)
      )
        throw new Error(
          `Generator registration ${step.generatorId} changed or was removed; create a fresh plan`,
        );
    }
  }
  private pendingGeneratorSteps(
    plan: ExecutionPlan,
    checkpoint?: DagCheckpoint,
  ): Set<string> {
    const completed = new Set(checkpoint?.completed.map((item) => item.id));
    return new Set(
      plan.steps
        .filter((step) => step.kind === "generator" && !completed.has(step.id))
        .map((step) => step.id),
    );
  }
  private async pendingGeneratorStepsForResume(
    run: RunRecord,
  ): Promise<Set<string>> {
    const all = this.pendingGeneratorSteps(run.plan);
    if (!all.size || !run.workspace) return all;
    let checkpoint: DagCheckpoint;
    try {
      checkpoint = parseDagCheckpoint(
        await readJson(
          path.join(this.dataDir, "checkpoints", `${run.id}.json`),
        ),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return all;
      throw error;
    }
    // An unrecognized checkpoint cannot waive a live registration check.
    const dag = validateDag(run.plan.steps);
    const expectedPlanHash = hash({
      steps: dag.steps,
      policy: this.config.policy,
      writeScopes: {},
    });
    if (checkpoint.planHash !== expectedPlanHash) return all;
    const completed = new Set<string>();
    for (const item of checkpoint.completed) {
      if (
        completed.has(item.id) ||
        !dag.ancestors.has(item.id) ||
        [...dag.ancestors.get(item.id)!].some(
          (dependency) => !completed.has(dependency),
        ) ||
        item.paths.some((file) => !isAllowedPath(file, this.config.policy))
      )
        return all;
      completed.add(item.id);
    }
    if (
      checkpoint.repairPaths?.length &&
      (completed.size < dag.steps.length ||
        checkpoint.repairPaths.some(
          (file) => !isAllowedPath(file, this.config.policy),
        ))
    )
      return all;
    const pending = checkpoint.pending;
    if (
      pending &&
      (pending.beforeHash !== checkpoint.workspaceHash ||
        (pending.stepId === DAG_REPAIR_STEP
          ? completed.size !== dag.steps.length
          : !dag.ancestors.has(pending.stepId) ||
            completed.has(pending.stepId) ||
            [...dag.ancestors.get(pending.stepId)!].some(
              (dependency) => !completed.has(dependency),
            )) ||
        pending.paths.some((file) => !isAllowedPath(file, this.config.policy)))
    )
      return all;
    const actualHash = await workspaceFingerprint(
      run.workspace,
      this.config.policy,
    );
    if (
      actualHash !== checkpoint.workspaceHash &&
      actualHash !== pending?.afterHash
    )
      return all;
    const stillPending = this.pendingGeneratorSteps(run.plan, checkpoint);
    // runDag resolves a pending marker at its pre-patch hash as unapplied,
    // even when beforeHash and afterHash coincide. Only a distinct, verified
    // post-patch state can become a historical completion without dispatch.
    if (
      pending?.afterHash &&
      actualHash !== pending.beforeHash &&
      actualHash === pending.afterHash &&
      stillPending.has(pending.stepId)
    ) {
      try {
        await assertVerificationPaths(
          run.workspace,
          [...checkpointPaths(checkpoint), ...pending.paths],
          this.config.policy,
        );
      } catch {
        return all;
      }
      stillPending.delete(pending.stepId);
    }
    return stillPending;
  }
  /**
   * Plans a feature from its spec: the objective comes from the spec's title,
   * problem, security considerations and non-goals, and the acceptance
   * criteria are the spec's, in order.
   */
  async createPlanFromSpec(
    specPath: string,
    options: {
      providerId?: string;
      effort?: string;
      steps?: ExecutionStep[];
      checkIds?: string[];
    } = {},
  ): Promise<ExecutionPlan> {
    await this.refresh();
    const relative = specPath.split(path.sep).join("/");
    if (!relative.startsWith(`${SPECS_DIR}/`) || !relative.endsWith(".md"))
      throw new Error(`A spec is a Markdown file under ${SPECS_DIR}/`);
    const text = await readFile(
      await safePath(this.root, relative, wholeRepository(this.config.policy)),
      "utf8",
    );
    const spec = parseSpec(relative, text);
    const { objective, acceptance } = planFromSpec(spec);
    return this.createPlan({
      ...options,
      objective,
      acceptance,
      spec: { id: spec.id, path: relative, sha256: hash(text) },
    });
  }
  /**
   * Converges on what a finished run left undone: a new plan whose
   * acceptance criteria are only those the run's latest AI review did not
   * find met, with the run's objective under a single "Follow-up of run"
   * prefix that links back to it. Add-only: the run and its plan are never
   * changed, and the new plan goes through createPlan, so policy, approval
   * and hashing are the ordinary ones. With every criterion met it creates
   * nothing.
   */
  async convergeRun(
    runId: string,
    options: { providerId?: string; effort?: string; checkIds?: string[] } = {},
  ): Promise<{ runId: string; unmet: string[]; plan?: ExecutionPlan }> {
    await this.refresh();
    const run = this.store.run(runId);
    // A run still in progress may yet be reviewed again; one that needs
    // reconciliation has an unknown result.
    if (!["succeeded", "failed", "cancelled"].includes(run.status))
      throw new Error(
        `Run ${runId} is ${run.status}; converge only a run that has finished`,
      );
    const unmet = unmetCriteria(run.plan.acceptance, this.store.events(runId));
    if (!unmet)
      throw new Error(
        `Run ${runId} has no completed AI review, so nothing says which criteria are unmet`,
      );
    if (!unmet.length) return { runId, unmet };
    // The spec binding is not carried over: its hash stands for the spec's
    // whole set of criteria, and the follow-up holds only some of them.
    const plan = await this.createPlan({
      ...options,
      objective: followUpObjective(runId, run.plan.objective),
      acceptance: unmet,
    });
    return { runId, unmet, plan };
  }
  async createPlan(input: {
    objective: string;
    acceptance: string[];
    providerId?: string;
    effort?: string;
    steps?: ExecutionStep[];
    checkIds?: string[];
    spec?: ExecutionPlan["spec"];
    /**
     * Written by a cloud-backed MCP client: its workers, the tester and the
     * reviewer must then all run locally or all run elsewhere.
     */
    cloudAuthored?: boolean;
  }): Promise<ExecutionPlan> {
    await this.refresh();
    if (
      !input.objective.trim() ||
      input.acceptance.length === 0 ||
      input.acceptance.some((a) => !a.trim())
    )
      throw new Error(
        "An objective and explicit acceptance criteria are required",
      );
    const verification = resolveVerificationSelection(
      this.config.verification,
      input.checkIds,
    );
    const snapshot = await this.context.index({ semantic: false });
    const planId = id();
    if (input.steps) {
      const validated = validateDag(input.steps).steps;
      if (validated.every((step) => step.kind !== "worker")) {
        const generators = this.frozenGenerators(validated);
        const plan: ExecutionPlan = {
          version: "1.0.0",
          id: planId,
          projectId: this.config.projectId,
          snapshotId: snapshot.id,
          policyHash: hash(this.config.policy),
          createdAt: now(),
          objective: input.objective,
          acceptance: input.acceptance,
          steps: validated,
          ...(generators.length ? { generators } : {}),
          ...verification,
          publication: this.config.policy.publication,
          ...(input.spec ? { spec: input.spec } : {}),
          cloudAuthored: input.cloudAuthored === true,
        };
        // Generator steps run locally, so a cloud-backed client's plan of
        // generator steps alone keeps the reviewer local too.
        if (input.cloudAuthored) {
          const side = await this.assertOneSideOfExport(plan);
          if (side) plan.exportSide = side;
        }
        const installedWorkers = await this.frozenInstalledWorkers(plan.steps);
        if (installedWorkers) plan.installedWorkers = installedWorkers;
        this.store.savePlan(plan);
        return plan;
      }
    }
    const available = await this.availableWorkers();
    if (!available.length)
      throw new Error(
        await this.unavailableWorkersMessage(
          "No permitted worker is available.",
        ),
      );
    let provider = input.providerId
      ? available.find((p) => p.id === input.providerId)
      : available[0];
    if (!provider) {
      const reason = (await this.workerReasons()).find(
        (entry) => entry.id === input.providerId,
      )?.reason;
      throw new Error(
        `Selected worker ${input.providerId} is unavailable under project policy: ${reason ?? "it is not configured; add it with graph-engine provider-add"}`,
      );
    }
    const workerDecisionIds: string[] = [];
    if (!input.providerId) {
      const promotion = await loadPromotionAuthority(this.dataDir, {
        projectId: this.config.projectId,
        policyVersion: hash(this.config.policy),
      });
      const records = await decide({
        projectId: this.config.projectId,
        category: "worker",
        state: {
          objective: input.objective.slice(0, 800),
          languages: snapshot.languages,
          fileCount: snapshot.fileCount,
        },
        stateTruncated: input.objective.length > 800,
        candidates: Object.fromEntries(
          available.map((p) => [p.id, `${p.kind} ${p.model}`]),
        ),
        baseline: provider.id,
        policy: this.config.policy,
        providers: await decisionProviders(this.dataDir),
        evidence: promotion.evidence,
        promotionBinding: promotion.binding,
        budget: this.decisionBudget(planId),
        cloudState: {
          fileCount: snapshot.fileCount,
          workerCount: available.length,
        },
        exportable: true,
      });
      records.forEach((record) => this.store.decision(record));
      workerDecisionIds.push(...records.map((record) => record.id));
      const selected = records.find(
        (r) => r.mode === "promoted" && r.selected,
      )?.selected;
      if (selected) provider = available.find((p) => p.id === selected)!;
    }
    assertProvider(provider, this.config.policy, input.effort);
    const routingPromotion = await loadPromotionAuthority(this.dataDir, {
      projectId: this.config.projectId,
      policyVersion: hash(this.config.policy),
    });
    const routing = await routePlan({
      projectId: this.config.projectId,
      objective: input.objective,
      provider,
      explicitEffort: input.effort,
      policy: this.config.policy,
      providers: await decisionProviders(this.dataDir),
      evidence: routingPromotion.evidence,
      promotionBinding: routingPromotion.binding,
      budget: this.decisionBudget(planId),
      cloudState: {
        fileCount: snapshot.fileCount,
        maxContextTokens: this.config.policy.maxContextTokens,
      },
    });
    routing.records.forEach((record) => this.store.decision(record));
    assertProvider(provider, this.config.policy, routing.effort);
    const steps = await this.withTester(
      input.steps
        ? validateDag(input.steps).steps
        : [
            {
              id: "implement",
              kind: "worker",
              objective: `${input.objective}\n\nWorkflow: ${WORKFLOWS[routing.workflow]}`,
              dependsOn: [],
              providerId: provider.id,
              effort: routing.effort,
            },
          ],
      input.acceptance,
      input.spec,
    );
    const generators = this.frozenGenerators(steps);
    const plan: ExecutionPlan = {
      version: "1.0.0",
      id: planId,
      projectId: this.config.projectId,
      snapshotId: snapshot.id,
      policyHash: hash(this.config.policy),
      createdAt: now(),
      objective: input.objective,
      acceptance: input.acceptance,
      steps,
      ...(generators.length ? { generators } : {}),
      routing: {
        workflow: routing.workflow,
        contextBudgetTokens: routing.contextBudgetTokens,
        decisionIds: [
          ...workerDecisionIds,
          ...routing.records.map((record) => record.id),
        ],
      },
      ...verification,
      publication: this.config.policy.publication,
      ...(input.spec ? { spec: input.spec } : {}),
      cloudAuthored: input.cloudAuthored === true,
    };
    for (const step of plan.steps) {
      if (step.kind === "worker") {
        const worker = available.find(
          (candidate) => candidate.id === step.providerId,
        );
        if (!worker)
          throw new Error(`Step ${step.id} uses an unavailable worker`);
        assertProvider(worker, this.config.policy, step.effort);
      }
    }
    if (input.cloudAuthored) {
      // Stored with the plan, so recovery keeps an escalating step there,
      // and start and resume refuse a role that has since moved sides.
      const side = await this.assertOneSideOfExport(plan);
      if (side) plan.exportSide = side;
    }
    const installedWorkers = await this.frozenInstalledWorkers(plan.steps);
    if (installedWorkers) plan.installedWorkers = installedWorkers;
    this.store.savePlan(plan);
    return plan;
  }
  /**
   * Refuses a plan whose model roles straddle the export boundary. A local
   * worker, tester or generator step may read files the export policy keeps
   * from cloud models and write them under exported paths, where a later
   * cloud step or a cloud reviewer receives them. Path filters cannot tell
   * such a copy from the project's own source, so a plan a cloud-backed
   * client wrote keeps every role on one side; a person's own plan may mix
   * them. Returns that side, or nothing when the plan runs no model or
   * generator.
   */
  private async assertOneSideOfExport(
    plan: ExecutionPlan,
  ): Promise<ExecutionPlan["exportSide"]> {
    // start() refuses a reviewer that is not configured.
    const roles = modelRoles(
      plan,
      await this.providers(),
      this.config.review?.providerId,
    );
    const local = roles.filter((entry) => entry.local);
    const remote = roles.filter((entry) => !entry.local);
    if (local.length && remote.length)
      throw new Error(
        `A cloud-backed client can create a plan only when its worker steps, the configured tester and the configured reviewer all run locally or all run on non-local providers, and generator steps count as local: a local model or generator may read files the export policy keeps from cloud models and write them where a cloud model receives them. This plan runs ${local.map((entry) => entry.role).join(", ")} locally and ${remote.map((entry) => entry.role).join(", ")} on non-local providers. Choose providers on one side, or have a person create the plan with graph-engine plan.`,
      );
    return local.length ? "local" : remote.length ? "non-local" : undefined;
  }
  /**
   * Refuses to run a cloud-backed client's plan once a model role it would
   * run with is on the other side of the export boundary from the plan. The
   * reviewer is read from the project when a run first executes, and steps
   * find their providers by ID, so a reviewer configured after planning, or
   * a planned provider ID redefined as another kind, would otherwise
   * straddle the boundary the plan was checked against. `reviewerId` is the
   * reviewer the run will use: the configured one for a new run, the one a
   * resumed run recorded. This is the early refusal: a run also checks each
   * provider when it reaches it (see assertOnPlanSide), since either can
   * change while the run is in progress. A plan stored before plans
   * recorded their author is refused while its roles straddle the
   * boundary, whoever wrote it.
   */
  private async assertPlanSide(
    plan: ExecutionPlan,
    reviewerId: string | undefined,
  ): Promise<void> {
    if (!plan.exportSide) {
      if (plan.cloudAuthored !== undefined) return;
      // A plan stored before plans recorded who wrote them may be a
      // cloud-backed client's that the one-side check at planning let
      // through: one of non-worker steps alone got no side before such
      // steps counted as local. Its author cannot be told, so it runs
      // only while its roles are all on one side.
      const roles = modelRoles(plan, await this.providers(), reviewerId);
      const local = roles.filter((entry) => entry.local);
      const remote = roles.filter((entry) => !entry.local);
      if (local.length && remote.length)
        throw new Error(
          `This plan was stored before plans recorded whether a cloud-backed client wrote them, and it runs ${local.map((entry) => entry.role).join(", ")} locally and ${remote.map((entry) => entry.role).join(", ")} on non-local providers: a local model or generator may read files the export policy keeps from cloud models and write them where a cloud model receives them. Create a fresh plan, which records its author, or configure providers on one side.`,
        );
      return;
    }
    const local = plan.exportSide === "local";
    const moved = modelRoles(plan, await this.providers(), reviewerId).filter(
      (entry) => entry.local !== local,
    );
    if (moved.length)
      throw new Error(
        movedRolesMessage(
          local,
          moved.map((entry) => entry.role),
        ),
      );
  }
  /**
   * The stored approval of exactly this plan content: the plan a run will
   * start with, or the one a run holds when it resumes. Undefined when the
   * plan has no approval, or its approval was given for other content.
   */
  private approvalOf(plan: ExecutionPlan): PlanApproval | undefined {
    const { approval } = this.store.planApproval(plan.id);
    return approval?.planSha256 === planSha256(plan) &&
      !this.approvalExpired(approval)
      ? approval
      : undefined;
  }
  /**
   * Whether an approval is older than `policy.approvalTtlHours`. Without
   * that setting approvals do not expire; an unreadable time, or one more
   * than five minutes in the future (clock skew or an edited record), counts
   * as expired, so a damaged record never authorizes.
   */
  private approvalExpired(approval: PlanApproval): boolean {
    const ttl = this.config.policy.approvalTtlHours;
    if (ttl === undefined) return false;
    const given = Date.parse(approval.approvedAt);
    const age = Date.now() - given;
    return !Number.isFinite(given) || age < -300_000 || age > ttl * 3_600_000;
  }
  /**
   * Why a plan has no usable approval, phrased to follow "plan <id>": no
   * approval, one given for other content, or one past approvalTtlHours.
   * For a run's plan (`held`), other content is named as such rather than
   * as a change to the plan, since the run holds the plan it started with.
   */
  private unapproved(plan: ExecutionPlan, held = false): string {
    const { approval } = this.store.planApproval(plan.id);
    if (!approval) return "is not approved";
    if (approval.planSha256 !== planSha256(plan))
      return held
        ? "has an approval for other content than the plan this run holds"
        : "changed after it was approved";
    return `has an approval given at ${approval.approvedAt} that expired after policy.approvalTtlHours (${this.config.policy.approvalTtlHours} hours) and must be given again`;
  }
  /**
   * Starts a run. A plan that publishes (commit or draft PR) needs a person's
   * approval first; the CLI's `run` counts as that person's approval and
   * records it, while MCP and dashboard API callers need `plan-approve`.
   * Under `policy.requirePlanApproval` every plan needs a stored approval of
   * its exact content, whoever starts it, and `approvedByPerson` does not
   * count. With `requireStoredApproval` (MCP `run_start` passes it) every
   * plan needs that stored approval whatever the policy says. The approval a
   * run starts under is recorded as its `plan.approval_used` event.
   */
  async start(
    planId: string,
    options: {
      approvedByPerson?: boolean;
      requireStoredApproval?: boolean;
    } = {},
  ): Promise<RunRecord> {
    await this.refresh();
    const plan = this.store.plan(planId);
    const policyChanged = plan.policyHash !== hash(this.config.policy);
    let approval: PlanApproval | undefined;
    if (options.requireStoredApproval) {
      // A connected AI client never counts as a person: a run it starts
      // needs a stored approval of exactly this plan, whether or not the
      // plan publishes and whatever the project policy says. A plan made
      // under another policy is refused as changed below, as it is under
      // requirePlanApproval.
      if (!policyChanged) {
        approval = this.approvalOf(plan);
        if (!approval)
          throw new RefusalError(
            `A run started by a connected AI client (MCP run_start) needs a person's stored approval of the plan's exact content, and plan ${planId} ${this.unapproved(plan)}. A person reviews it with graph-engine plan-approve ${planId} and approves exactly this content with graph-engine plan-approve ${planId} --yes --expect ${planSha256(plan)}`,
          );
      }
    } else if (this.config.policy.requirePlanApproval) {
      // A plan made under another policy can never start, so it is refused
      // as changed below rather than sent to a person for approval.
      if (!policyChanged) {
        approval = this.approvalOf(plan);
        if (!approval)
          throw new RefusalError(
            `This project requires a person to approve every plan before a run of it starts (requirePlanApproval), and plan ${planId} ${this.unapproved(plan)}. A person reviews it with graph-engine plan-approve ${planId} and approves it with graph-engine plan-approve ${planId} --yes; graph-engine run does not count as approval here`,
          );
      }
    } else if (plan.publication !== "none") {
      // A stored approval of this exact plan is kept, so starting it from
      // the command line does not replace how a person approved it (in a
      // terminal, say) with how this command happened to run.
      if (options.approvedByPerson)
        approval = this.approvalOf(plan) ?? this.store.approvePlan(planId);
      else {
        approval = this.approvalOf(plan);
        if (!approval)
          throw new RefusalError(
            `This plan publishes (${plan.publication}); a person must approve it first with graph-engine plan-approve ${planId} --yes`,
          );
      }
    }
    if (policyChanged)
      throw new Error("Policy changed since planning; create a new plan");
    this.assertPlanVerification(plan);
    await this.assertPlanInstalledWorkers(plan);
    this.assertLiveGenerators(plan);
    if (this.active.size >= this.config.policy.maxWorkers)
      throw new Error("Project concurrency limit reached");
    if (!(await (this.deps.dockerAvailable ?? dockerAvailable)()))
      throw new Error("A running Docker-compatible engine is required");
    await this.assertSecurityScanner();
    const missingDatabase = await this.missingDependencyDatabase();
    if (this.config.review) await this.reviewer();
    // The run records the configured reviewer when it first executes.
    await this.assertPlanSide(plan, this.config.review?.providerId);
    const snapshot = await this.context.index({ semantic: false });
    if (snapshot.id !== plan.snapshotId)
      throw new Error("Source changed since planning; create a fresh plan");
    await this.assertCleanForPublication(plan.publication);
    await this.assertVerificationImages(plan, "start the run");
    await this.assertGeneratorImages(plan, "start the run");
    // A run whose process died stops counting against the concurrency limit.
    await this.store.recoverInterrupted();
    await this.refresh();
    if (plan.policyHash !== hash(this.config.policy))
      throw new Error("Policy changed since planning; create a new plan");
    await this.assertPlanInstalledWorkers(plan);
    this.assertLiveGenerators(plan);
    await this.assertCurrentPlanVerification(plan);
    this.assertOpen("started");
    const run: RunRecord = {
      id: id(),
      plan,
      status: "planned",
      createdAt: now(),
      updatedAt: now(),
      usage: this.store.usage(plan.id),
    };
    this.store.reserve(run, this.config.policy.maxWorkers);
    if (approval) this.recordApprovalUsed(run.id, approval);
    // Recorded before any worker is paid; `graph-engine run` prints it.
    if (missingDatabase)
      this.store.event(run.id, "security.database_missing", missingDatabase);
    this.launch(run);
    return this.store.run(run.id);
  }
  /**
   * Re-checks, immediately before the irreversible publication step (commit,
   * git push, pull request), what authorized the run: the policy must still
   * be the one the plan was made under, and a publishing plan's stored
   * approval must still be of exactly the plan this run holds and within
   * policy.approvalTtlHours. A refusal publishes nothing; a person approves
   * the plan again and resumes the run.
   */
  private async assertPublicationAuthorized(run: RunRecord): Promise<void> {
    await this.refresh();
    if (hash(this.config.policy) !== run.plan.policyHash)
      throw new RefusalError(
        "Policy changed before publication: the policy baseline no longer matches the hash the plan was made under, so nothing was published; create a fresh plan",
      );
    if (run.plan.publication === "none") return;
    const approval = this.approvalOf(run.plan);
    if (!approval)
      throw new RefusalError(
        `Publication needs a person's current approval of the plan this run holds, and plan ${run.plan.id} ${this.unapproved(run.plan, true)}, so nothing was published. A person reviews it with graph-engine plan-approve ${run.plan.id}, approves it with graph-engine plan-approve ${run.plan.id} --yes --expect ${planSha256(run.plan)} and resumes the run`,
      );
    // The approval in force at the irreversible step, which the receipt
    // shows for anything recorded from here on.
    this.recordApprovalUsed(run.id, approval);
  }
  // Which approval authorized this start or resume, so `inspect` and
  // `run-receipt` show it: the content hash it binds, when it was given, and
  // whether its command ran in an interactive terminal (null for an approval
  // stored before that was recorded).
  private recordApprovalUsed(runId: string, approval: PlanApproval): void {
    this.store.event(runId, "plan.approval_used", {
      planSha256: approval.planSha256,
      approvedAt: approval.approvedAt,
      approvedVia: approval.approvedVia,
    });
  }
  // A run that publishes copies the checkout into its workspace and commits
  // every change there, so the checkout must be clean when the workspace is
  // created. The source snapshot cannot stand in for this: it leaves out
  // binary, large and credential-like files. Untracked files count whatever
  // status.showUntrackedFiles says, since the workspace copies them;
  // `normal` answers that as well as `all` while listing an untracked
  // directory as one line. Files Git skips checking for changes are refused,
  // since status cannot vouch for them and the workspace copies them too.
  private async assertCleanForPublication(
    publication: RunRecord["plan"]["publication"],
  ): Promise<void> {
    if (publication === "none") return;
    if (
      await checkedGit(this.root, [
        "status",
        "--porcelain",
        "--untracked-files=normal",
      ])
    )
      throw new Error(
        "Commit your existing changes before a run that publishes; unrelated local work must not enter its commit",
      );
    const hidden = await hiddenIndexEntries(this.root);
    // The message gives only the count: a cloud-backed MCP client can start
    // a run, and these may be files the export policy keeps from it. The CLI
    // and a local client also get the names.
    if (hidden.length)
      throw new LocalDetailError(
        `Git skips checking ${hidden.length === 1 ? "1 file" : `${hidden.length} files`} in this checkout for changes (assume-unchanged or skip-worktree; git ls-files -v tags them with a lowercase letter or S). Clear the marks with git update-index --no-assume-unchanged or --no-skip-worktree (core.ignoreStat=true sets them on checkout) before a run that publishes, so unrelated local work cannot enter its commit`,
        `Files Git skips checking: ${describeHiddenEntries(hidden)}`,
      );
  }
  // start and resume check the checkout is clean, but the run creates its
  // workspace later, copying whatever the checkout holds then. Local work
  // saved, or a commit made, in between would enter a publishing run's
  // commit without review, so the new workspace must be the planned commit
  // and nothing else. Checked before any decision or worker call. The
  // message names no file: a cloud-backed client can start a run. A refused
  // workspace and its branch are removed (no worker ran there and nothing
  // was committed), so a reconciled resume creates a clean one from the
  // checkout instead of adopting the stale copy or its later base commit.
  private async assertWorkspaceMatchesPlan(
    plan: ExecutionPlan,
    created: { workspace: string; branch: string; baseCommit: string },
  ): Promise<void> {
    if (plan.publication === "none") return;
    const planned = (await this.context.snapshotById(plan.snapshotId)).revision;
    // Content, not `git status`: with core.autocrlf the new worktree checks
    // files out with CRLF, and the copied LF bytes then read as modified
    // though they normalize to the committed blob (seen on Windows runners).
    if (
      !(planned && planned !== created.baseCommit) &&
      !(await checkedGit(created.workspace, ["diff", "HEAD", "--name-only"])) &&
      !(await checkedGit(created.workspace, [
        "ls-files",
        "--others",
        "--exclude-standard",
      ]))
    )
      return;
    const removed = await removeWorkspace(this.root, created).then(
      () => true,
      () => false,
    );
    // A plan starts only one run, so the way back is a reconciled resume
    // of this run, or a fresh plan.
    throw new Error(
      `The checkout changed after the run checked it was clean (a commit, or local work saved while its workspace was created), so its commit could include unreviewed work. Nothing was sent to a model${
        removed
          ? ", and the run's workspace was removed"
          : // Names no local path: a cloud-backed client can read it.
            `, but the run's workspace could not be removed; remove the worktree git worktree list shows on branch ${created.branch} (git worktree remove --force) and the branch (git branch -D ${created.branch}) before resuming`
      }. Remove the changes and resume the run with reconciliation acknowledged (--reconciled), or commit them and create a fresh plan`,
    );
  }
  // A cloud worker's proposal that changes a path the project does not
  // export to it is refused before any file it names is read: feedback the
  // first time in a row (returned here), and an error that stops the step
  // the second. Undefined for a proposal that may be prepared.
  private async unexportablePatch(
    workspace: string,
    proposal: WorkerProposal,
    provider: WorkerInput["provider"],
    inARow: number,
  ): Promise<string | undefined> {
    try {
      await assertExportablePatch(
        workspace,
        proposal,
        provider,
        this.config.policy,
      );
      return undefined;
    } catch (error) {
      if (!(error instanceof UnexportablePatchError) || inARow > 1) throw error;
      return unexportablePatchFeedback(error.paths);
    }
  }
  // start and resume call this after their last await. A close() that began
  // during their checks (a person's Ctrl-C, say) found no run to abort, so a
  // run launched now would execute on an engine whose stores are closing,
  // and be left running. Nothing between this check and launch() awaits, so
  // a later close() finds the run and cancels it. launch() carries no check
  // of its own: the run is reserved by then, and refusing it there would
  // leave it planned with no owner.
  private assertOpen(action: "started" | "resumed"): void {
    if (this.closing)
      throw new Error(`The engine is closing, so the run was not ${action}`);
  }
  private launch(run: RunRecord, resuming = false): void {
    const controller = new AbortController();
    const initialEvents = this.store.events(run.id).length;
    this.store.claim(run.id);
    const timer = setInterval(() => {
      if (
        this.store
          .events(run.id)
          .slice(initialEvents)
          .some((e) => e.type === "cancel.requested")
      )
        controller.abort();
    }, 500);
    const promise = this.execute(run, controller.signal, resuming).finally(
      () => {
        clearInterval(timer);
        this.active.delete(run.id);
      },
    );
    this.active.set(run.id, { controller, promise });
  }
  async wait(runId: string): Promise<RunRecord> {
    await this.active.get(runId)?.promise;
    return this.store.run(runId);
  }
  /**
   * Requests that an unfinished run stop. A run executing in this process
   * is aborted at once; one another process is executing stops when that
   * process reads the request. A run whose process died is recorded as
   * needing reconciliation instead, since nothing would read the request.
   */
  async cancel(runId: string): Promise<RunRecord> {
    const run = await this.recoverDeadOwner(runId);
    if (!unfinished(run.status))
      throw new Error(
        run.status === "needs_reconciliation"
          ? "Run is not active: it needs reconciliation. Inspect its workspace and events, then resume it with explicit reconciliation acknowledgement"
          : "Run is not active",
      );
    this.active.get(runId)?.controller.abort();
    this.store.event(runId, "cancel.requested", {});
    return this.store.run(runId);
  }
  /**
   * An engine recovers dead-owner runs when it opens; a long-lived one (the
   * dashboard or MCP server) checks again before it acts on a run another
   * process left unfinished, with the same owner proof. A run executing in
   * this process, or whose owner is alive or cannot be checked, is returned
   * as stored. Nothing awaits for a run executing in this process, so a
   * cancel reaches it at once.
   */
  private async recoverDeadOwner(runId: string): Promise<RunRecord> {
    const run = this.store.run(runId);
    if (this.active.has(runId) || !unfinished(run.status)) return run;
    await this.store.recoverInterrupted(runId);
    return this.store.run(runId);
  }
  // Checks run only in images already on this machine (see
  // verifyInContainer), which first looks after the worker and tester have
  // been paid. start and resume find a missing image after their cheaper
  // checks and before the run launches instead. Injected verification runs
  // no image.
  private async assertVerificationImages(
    plan: ExecutionPlan,
    then: string,
  ): Promise<void> {
    if (this.deps.verify) return;
    for (const image of new Set(
      plan.verification.map((check) => check.image),
    )) {
      const result = await command(
        "docker",
        ["image", "inspect", "--format", "{{.Id}}", image],
        { timeoutMs: 10000 },
      );
      if (
        result.code !== 0 ||
        !/^sha256:[a-f0-9]{64}$/.test(result.stdout.trim())
      )
        // The image name comes from the operator's configuration (a
        // private registry path, say), which a cloud-backed client that
        // can start a run otherwise never sees, so only the CLI and a
        // local client get it.
        throw new LocalDetailError(
          `A verification image one of the plan's checks runs in is not on this machine, so no check could run. Pull it with docker pull, or build it with docker build -t, then ${then}; the plan is still valid`,
          `Verification image ${image} is not on this machine: docker pull ${image}, or docker build -t ${image} <directory>`,
        );
    }
  }
  private async assertGeneratorImages(
    plan: ExecutionPlan,
    then: string,
    pendingStepIds?: ReadonlySet<string>,
  ): Promise<void> {
    if (this.deps.generator) return;
    const pendingIds = new Set(
      plan.steps
        .filter(
          (step) =>
            step.kind === "generator" &&
            (!pendingStepIds || pendingStepIds.has(step.id)),
        )
        .map((step) => step.generatorId),
    );
    for (const image of new Set(
      this.plannedGenerators(plan)
        .filter((registration) => pendingIds.has(registration.id))
        .map((registration) => registration.image),
    )) {
      const result = await command(
        "docker",
        ["image", "inspect", "--format", "{{.Id}}", image],
        { timeoutMs: 10000 },
      );
      if (
        result.code !== 0 ||
        !/^sha256:[a-f0-9]{64}$/.test(result.stdout.trim())
      )
        throw new LocalDetailError(
          `A generator image is not on this machine, so no generator could run. Provision it locally, then ${then}; the plan is still valid`,
          `Generator image ${image} is not on this machine; provision it locally, then ${then}`,
        );
    }
  }
  // A project with a committed security baseline scans every run; check the
  // scanner before any worker spend rather than after verification.
  private async assertSecurityScanner(checkout = this.root, revision = "HEAD") {
    if (
      !this.deps.securityScan &&
      (await readCommittedBaseline(checkout, revision))
    )
      await scannerImageId(SECURITY_SCAN_IMAGE);
  }
  /**
   * A warning when a run may stop at the security gate for want of a
   * downloaded OSV database: the project commits a baseline, has lockfiles
   * and has no database, so a run that changes a lockfile fails
   * unscanned after its checks pass. Only a warning: a run that changes no
   * lockfile passes the gate without one. The gate itself reports any error
   * reading the baseline.
   */
  private async missingDependencyDatabase(): Promise<
    { tool: string; lockfiles: string[]; message: string } | undefined
  > {
    try {
      if (!(await readCommittedBaseline(this.root))) return undefined;
      const lockfiles = (await gitFiles(this.root)).filter(isLockfile);
      if (!lockfiles.length || (await osvDatabase(this.dataDir)))
        return undefined;
      return {
        tool: "osv-scanner",
        lockfiles: lockfiles.slice(0, 20),
        message: `This project gates runs on its committed security baseline, but no OSV vulnerability database has been downloaded for its lockfiles (${lockfiles.slice(0, 5).join(", ")}), so a run that changes one stops at the security gate after its checks pass. To scan them, ${OSV_DATABASE_ADVICE}. A run stopped there resumes with graph-engine resume <run-id> --reconciled once the database is downloaded.`,
      };
    } catch {
      return undefined;
    }
  }
  /** Whether a run is still executing in this process. */
  isActive(runId: string): boolean {
    return this.active.has(runId);
  }
  /**
   * Records a person's decision on a succeeded run's verified result. Only
   * a person may call this (the CLI or the local dashboard); it is never
   * offered to a connected AI client, which would be approving its own work.
   */
  async recordAcceptance(
    runId: string,
    decision: { accepted: boolean; note?: string },
  ): Promise<RunOutcome> {
    if (this.isActive(runId))
      throw new Error(
        "Only a succeeded run's result can be accepted or rejected",
      );
    const raw = decision.note?.trim();
    if (!decision.accepted && !raw)
      throw new Error("A rejection needs a note saying what is wrong");
    // Checked before anything is recorded, so a rejection is never stored
    // without the lesson it carries.
    if (raw && containsSecret(raw))
      throw new Error("The note contains a potential secret; rephrase it");
    const note = raw ? redact(raw) : undefined;
    const { run, outcome } = this.store.recordAcceptance(
      runId,
      decision.accepted ? "accepted" : "rejected",
      note,
    );
    // An accepted result gets its unsigned provenance statement. The
    // acceptance is already recorded, so a failure here is noted, not thrown.
    if (decision.accepted)
      try {
        await writeRunProvenance({
          root: this.root,
          dataDir: this.dataDir,
          run,
          events: this.store.events(runId),
          policy: this.config.policy,
        });
      } catch (error) {
        this.store.event(runId, "provenance.capture_failed", {
          error: errorMessage(error),
        });
      }
    // A rejection's reason may be a lesson for later work; it stays a
    // private proposal until a person accepts it as project memory.
    if (!decision.accepted && note)
      try {
        await this.context.createMemory({
          kind: "observation",
          text: `A person rejected the result of: ${run.plan.objective}. Run ${run.id}. Reason: ${note}`,
        });
      } catch (error) {
        this.store.event(runId, "memory.capture_failed", {
          error: errorMessage(error),
        });
      }
    return outcome;
  }
  /**
   * A person approves a run's change in place of the AI reviewer, as a
   * senior reviewer would. Only for a run that stopped at the review gate
   * after its required checks passed, and only for that exact snapshot: the
   * retained workspace must still match it. Resume the run to complete it;
   * its review is then recorded as approved by a person.
   */
  async approveReview(runId: string, note: string): Promise<void> {
    if (this.active.has(runId)) throw new Error("Run is active");
    const run = this.store.run(runId);
    const reason = note.trim();
    if (!reason) throw new Error("Say why you approve the change");
    if (containsSecret(reason))
      throw new Error("The note contains a potential secret; rephrase it");
    if (run.status !== "failed")
      throw new Error("Only a run that stopped at code review can be approved");
    await this.refresh();
    if (hash(this.config.policy) !== run.plan.policyHash)
      throw new Error(
        "Policy changed since this run was planned; a review approval could not be applied",
      );
    this.assertPlanVerification(run.plan);
    const events = this.store.events(runId);
    // The run's latest attempt must have stopped at review, on a snapshot
    // whose required checks passed; the project board offers this command
    // by the same test. An earlier attempt's review is not where a resume
    // that stopped before review again stopped.
    if (!this.runReviewerId(runId) || !stoppedAtReview(events))
      throw new Error("This run's latest attempt did not stop at code review");
    const snapshotHash = passedChecksSnapshot(events);
    if (snapshotHash === undefined)
      throw new Error(
        "The run's last required checks did not pass; a review cannot stand in for them",
      );
    if (
      !run.workspace ||
      (await workspaceFingerprint(run.workspace, this.config.policy)) !==
        snapshotHash
    )
      throw new Error(
        "The retained workspace no longer matches the snapshot whose checks passed",
      );
    await this.assertCurrentPlanVerification(run.plan);
    this.store.event(runId, "review.person_approved", {
      snapshotHash,
      note: redact(reason),
    });
  }
  /**
   * An advisory AI security audit of a stopped run's change, on Cloudflare's
   * security-audit method and report schema: the configured auditor (or,
   * without one, the reviewer) hunts for candidates in the run's diff, then a
   * separate verifier call per candidate (at most MAX_VERIFIED_CANDIDATES,
   * reserved before the hunt) tries to disprove it. A verifier that traces
   * a finding completely may propose a reproducer test, which runs only in
   * the offline verification sandbox on a temporary copy of the run's
   * snapshot; the finding is confirmed only when it is demonstrated there.
   * Running it costs no model call. Advisory only: it records
   * security.audit_completed and never changes the run's status, outcome,
   * gates or completion, whatever it confirms.
   */
  async securityAudit(
    runId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<SecurityAuditResult> {
    const { signal } = options;
    // Cloudflare's vendored files are checked before anything else, so a
    // tampered validator never lets an audit reach a paid call.
    assertVendoredPins();
    if (this.isActive(runId))
      throw new Error("The run is still executing; audit it once it stops");
    const run = this.store.run(runId);
    if (["planned", "running", "verifying"].includes(run.status))
      throw new Error(
        "The run has not stopped; audit it once it has succeeded, failed or been cancelled",
      );
    if (!run.workspace || !run.baseCommit)
      throw new Error("This run has no retained workspace to audit");
    await this.refresh();
    const policy = this.config.policy;
    // The audit's own provider, so that auditing never requires turning on
    // the review gate; the reviewer is the fallback.
    const auditorId =
      this.config.audit?.providerId ?? this.config.review?.providerId;
    if (!auditorId)
      throw new Error(
        "Configure a security auditor (graph-engine auditor <providerId>) or a reviewer to run a security audit",
      );
    const auditor = await this.reviewer(auditorId, "auditor");
    // As for the run's own reviewer: a cloud-backed client's plan never has
    // its change sent across the export boundary.
    assertOnPlanSide(run.plan, auditor, `the security auditor (${auditor.id})`);
    let checkpoint: DagCheckpoint | undefined;
    try {
      checkpoint = parseDagCheckpoint(
        await readJson(
          path.join(this.dataDir, "checkpoints", `${run.id}.json`),
        ),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const written = (
      await writtenPaths(this.store.events(run.id), run.workspace, checkpoint)
    ).sort();
    if (!written.length)
      throw new Error("This run changed no files; there is nothing to audit");
    if (
      auditor.kind !== "local" &&
      !written.every((file) => isAllowedPath(file, policy, true))
    ) {
      const reason = "the change touches paths a cloud auditor may not receive";
      this.store.event(run.id, "security.audit_refused", {
        providerId: auditor.id,
        reason,
        advisory: true,
      });
      throw new Error(`Security audit refused: ${reason}`);
    }
    const threatModel = await this.auditThreatModel(run.id, auditor);
    const diff = await changeDiff({
      workspace: run.workspace,
      baseCommit: run.baseCommit,
      files: written,
      policy,
      signal,
    });
    // The snapshot the diff was built from: every reproducer must run on
    // exactly this source, or it would test code the verifier never traced.
    const auditedSnapshot = await workspaceFingerprint(run.workspace, policy);
    // A day's audits share one cost owner, so policy.maxTurns and
    // policy.maxCostUsd bound them apart from any run's own budget.
    const ownerId = `security-audit-${now().slice(0, 10)}`;
    const slotId = `worker-audit-${id()}`;
    const started = Date.now();
    while (!(await this.store.tryAcquireWorker(slotId, policy.maxWorkers))) {
      if (Date.now() - started > policy.timeoutSeconds * 1000)
        throw new Error("Worker concurrency wait timed out");
      await delay(50, undefined, { signal });
    }
    const estimate = estimateRequestCost(
      auditor,
      policy.maxContextTokens,
      policy.maxOutputTokens,
    );
    const reserve = (callId: string) =>
      this.store.reserveCall(
        ownerId,
        callId,
        auditor.id,
        estimate,
        policy.maxCostUsd,
        policy.maxTurns,
      );
    // Reservations not yet settled; released if never sent.
    const pending = new Set<string>();
    // The call sent and not yet settled: its cost is unknown, so if it fails
    // it keeps its reservation, as a reviewer call does. A call the auditor
    // refused before sending (AuditNotSentError) gives its reservation back.
    let inFlight: string | undefined;
    const send = async <T>(callId: string, call: () => Promise<T>) => {
      inFlight = callId;
      try {
        return await call();
      } catch (error) {
        if (error instanceof AuditNotSentError) inFlight = undefined;
        throw error;
      }
    };
    const usage: Usage[] = [];
    try {
      if (signal?.aborted) throw new Error("Security audit cancelled");
      // Verification is reserved before the hunt, as in Cloudflare's
      // method, so a hunt never spends the budget its candidates need.
      const verifierCalls: string[] = [];
      let refusal: unknown;
      for (let index = 0; index < MAX_VERIFIED_CANDIDATES; index++) {
        const callId = `worker-audit-verify-${id()}`;
        try {
          reserve(callId);
        } catch (error) {
          refusal = error;
          break;
        }
        pending.add(callId);
        verifierCalls.push(callId);
      }
      const hunterCall = `worker-audit-hunt-${id()}`;
      for (;;) {
        try {
          reserve(hunterCall);
          pending.add(hunterCall);
          break;
        } catch (error) {
          refusal = error;
          const freed = verifierCalls.pop();
          if (!freed) break;
          this.store.releaseReservation(ownerId, freed);
          pending.delete(freed);
        }
      }
      if (!verifierCalls.length || !pending.has(hunterCall)) {
        const reason = errorMessage(refusal);
        const cause = reason.includes("worker-turn budget")
          ? `the turn limit, policy.maxTurns (${policy.maxTurns} model calls a day)`
          : reason.includes("estimated cost budget")
            ? `the cost cap, policy.maxCostUsd (${policy.maxCostUsd} USD a day of estimated cost, and an auditor without recorded prices has no estimate)`
            : `a reservation refusal (${reason})`;
        throw new Error(
          `Today's security audits have reached ${cause}, leaving no room for a hunt and one verification`,
          { cause: refusal },
        );
      }
      this.store.event(run.id, "security.audit_started", {
        providerId: auditor.id,
        files: written.length,
        verifierCallsReserved: verifierCalls.length,
        advisory: true,
      });
      const hunted = await send(hunterCall, () =>
        (this.deps.securityHunter ?? invokeSecurityHunter)({
          provider: auditor,
          policy,
          diff,
          threatModel: threatModel?.text,
          signal,
        }),
      );
      this.store.settleCall(ownerId, hunterCall, auditor.id, hunted.usage);
      pending.delete(hunterCall);
      inFlight = undefined;
      usage.push(hunted.usage);
      // One candidate per engine-made fingerprint, in the hunter's order.
      const unique = new Map<string, AuditCandidate>();
      for (const candidate of hunted.hunt.candidates)
        if (!unique.has(candidateFingerprint(candidate)))
          unique.set(candidateFingerprint(candidate), candidate);
      const candidates = [...unique.values()];
      const verified = candidates.slice(0, verifierCalls.length);
      const findings: AuditRecord[] = [];
      const invalid: {
        fingerprint: string;
        title: string;
        errors: string[];
      }[] = [];
      const changed = new Set(written);
      let traced = 0;
      const reproducers: (ReproducerRun & { fingerprint: string })[] = [];
      // Only a project with a registered verification image can run one.
      const sandbox = this.config.verification.length
        ? {
            images: [
              ...new Set(this.config.verification.map((check) => check.image)),
            ],
            testFiles: [
              ...(this.config.tester?.writes?.length
                ? this.config.tester.writes
                : DEFAULT_TEST_FILES),
            ],
          }
        : undefined;
      const reproduce = this.auditReproducer({
        workspace: run.workspace,
        written,
        auditor,
        snapshot: auditedSnapshot,
        testFiles: sandbox?.testFiles ?? [...DEFAULT_TEST_FILES],
        signal,
      });
      for (const [index, candidate] of verified.entries()) {
        if (signal?.aborted) throw new Error("Security audit cancelled");
        const callId = verifierCalls[index]!;
        const result = await send(callId, () =>
          (this.deps.securityVerifier ?? invokeSecurityVerifier)({
            provider: auditor,
            policy,
            diff,
            threatModel: threatModel?.text,
            candidate,
            ...(sandbox ? { sandbox } : {}),
            signal,
          }),
        );
        this.store.settleCall(ownerId, callId, auditor.id, result.usage);
        pending.delete(callId);
        inFlight = undefined;
        usage.push(result.usage);
        // A reproducer runs between model calls and costs none.
        const proposal = result.verification.reproducer ?? undefined;
        const reproduced = proposal
          ? result.verification.verdict === "confirmed"
            ? await reproduce(proposal)
            : {
                outcome: "skipped" as const,
                note: `Not run: only a verifier-confirmed trace is reproduced, and the verdict was ${result.verification.verdict}.`,
                path: redact(proposal.path).slice(0, 1000),
                argv: proposal.argv.slice(0, 32).map(redact),
                expected: redact(proposal.expected).slice(0, 500),
              }
          : undefined;
        const { record, errors } = auditRecord(
          candidate,
          result.verification,
          changed,
          reproduced,
        );
        if (reproduced)
          reproducers.push({
            fingerprint: record.fingerprint,
            ...reproduced,
          });
        if (errors.length)
          invalid.push({
            fingerprint: record.fingerprint,
            title: redact(candidate.title),
            errors: errors.slice(0, 10).map(redact),
          });
        else {
          findings.push(record);
          if (
            result.verification.verdict === "confirmed" &&
            record.verdict === "needs_validation"
          )
            traced++;
        }
      }
      findings.sort((left, right) =>
        left.fingerprint < right.fingerprint ? -1 : 1,
      );
      const documentErrors = validateFindings(findings);
      if (documentErrors.length)
        throw new Error(
          `The audit's findings do not satisfy Cloudflare's report schema: ${documentErrors.slice(0, 5).join("; ")}`,
        );
      const redacted = JSON.parse(
        JSON.stringify(findings, (_key, value: unknown) =>
          typeof value === "string" ? redact(value) : value,
        ),
      ) as AuditRecord[];
      const addKnown = (
        a: number | null | undefined,
        b: number | null | undefined,
      ) =>
        a === null || a === undefined || b === null || b === undefined
          ? null
          : a + b;
      const total = usage.reduce(
        (sum, item) => ({
          // An unknown count stays unknown rather than counting as zero.
          inputTokens: addKnown(sum.inputTokens, item.inputTokens),
          outputTokens: addKnown(sum.outputTokens, item.outputTokens),
          cachedTokens: addKnown(sum.cachedTokens, item.cachedTokens),
          costUsd:
            sum.costUsd === null || item.costUsd === null
              ? null
              : sum.costUsd + item.costUsd,
          estimated: sum.estimated || item.estimated,
        }),
        {
          inputTokens: 0,
          outputTokens: 0,
          cachedTokens: 0,
          costUsd: 0,
          estimated: false,
        } as Usage,
      );
      const result: SecurityAuditResult = {
        runId: run.id,
        advisory: true,
        providerId: auditor.id,
        model: hunted.model,
        schema: "cloudflare/security-audit-skill report-schema.json",
        files: written.length,
        candidates: candidates.length,
        verified: verified.length,
        unverified: candidates.length - verified.length,
        threatModel: threatModel
          ? { path: threatModel.path, sha256: threatModel.sha256 }
          : null,
        snapshotHash: auditedSnapshot,
        counts: {
          confirmed: findings.filter((item) => item.verdict === "confirmed")
            .length,
          needs_validation: findings.filter(
            (item) => item.verdict === "needs_validation",
          ).length,
          traced,
          rejected: findings.filter((item) => item.verdict === "rejected")
            .length,
          invalid: invalid.length,
        },
        findings: redacted,
        invalid,
        reproducers: reproducers.sort((left, right) =>
          left.fingerprint < right.fingerprint ? -1 : 1,
        ),
        usage: total,
        note: "Advisory: the audit never gates, completes or fails a run, even for a confirmed finding; only an owner can make it blocking.",
      };
      this.store.event(run.id, "security.audit_completed", {
        ...result,
      });
      return result;
    } finally {
      for (const callId of pending)
        if (callId !== inFlight) this.store.releaseReservation(ownerId, callId);
      this.store.releaseWorker(slotId);
    }
  }
  /**
   * Runs audit reproducers for one audit, one at a time. Each is validated
   * first, then run only through the offline verification sandbox
   * (verifyInContainer) with one check in a registered image, on a temporary
   * view of the run's workspace snapshot plus the one new file: never on the
   * run's workspace itself or the checkout. The time is bounded by the
   * policy's verification timeout, or policy.timeoutSeconds when that is
   * null. Docker is probed once, when the first reproducer needs it. Any
   * sandbox error is an outcome, not an audit failure, unless the audit was
   * cancelled.
   */
  private auditReproducer(input: {
    workspace: string;
    written: string[];
    auditor: ProviderConfig;
    /** The workspace fingerprint taken when the audited diff was built. */
    snapshot: string;
    testFiles: string[];
    signal?: AbortSignal;
  }): (proposal: AuditReproducer) => Promise<ReproducerRun> {
    const { workspace, written, auditor, snapshot, testFiles, signal } = input;
    let docker: Promise<boolean> | undefined;
    return async (proposal) => {
      const policy = this.config.policy;
      const shown = {
        path: redact(proposal.path).slice(0, 1000),
        argv: proposal.argv.slice(0, 32).map((item) => redact(item)),
        expected: redact(proposal.expected).slice(0, 500),
      };
      const done = (
        outcome: ReproducerRun["outcome"],
        note: string,
        extra: Partial<ReproducerRun> = {},
      ): ReproducerRun => ({ outcome, note: redact(note), ...shown, ...extra });
      if (path.resolve(workspace) === path.resolve(this.root))
        return done(
          "refused",
          "Not run: the run's workspace is the project checkout, and a reproducer never runs there.",
        );
      const existing = new Set(await gitFiles(workspace));
      const checked = validateReproducer(proposal, {
        policy,
        testFiles,
        changedFiles: written,
        existingFiles: existing,
        verification: this.config.verification,
        cloud: auditor.kind !== "local",
      });
      if (!checked.ok) return done("refused", `Not run: ${checked.reason}.`);
      try {
        // A file Git ignores is not listed, but it is still there.
        await lstat(path.join(workspace, proposal.path));
        return done(
          "refused",
          "Not run: its path already exists; a reproducer must be a new file.",
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          return done("refused", `Not run: ${errorMessage(error)}`);
      }
      docker ??= (this.deps.dockerAvailable ?? dockerAvailable)();
      if (!(await docker))
        return done(
          "unavailable",
          "Not run: Docker is not available, so the offline sandbox cannot run it.",
          { image: checked.image },
        );
      // Bound to the snapshot the audited diff was built from: a workspace
      // edited or resumed since then holds code the verifier never traced.
      if ((await workspaceFingerprint(workspace, policy)) !== snapshot)
        return done(
          "error",
          "Not run: the workspace changed since the audited diff was built, so the reproducer would not test the audited code.",
          { image: checked.image, snapshotHash: snapshot },
        );
      try {
        const results = await (this.deps.verify ?? verifyInContainer)(
          workspace,
          [{ image: checked.image, argv: proposal.argv }],
          {
            ...policy,
            verificationTimeoutSeconds:
              policy.verificationTimeoutSeconds ?? policy.timeoutSeconds,
          },
          snapshot,
          signal,
          { added: [{ path: proposal.path, content: proposal.content }] },
        );
        const judged = judgeReproducer(results, proposal.expected);
        return done(judged.outcome, judged.note, {
          image: checked.image,
          snapshotHash: snapshot,
          ...(judged.imageId === undefined ? {} : { imageId: judged.imageId }),
          ...(judged.exitCode === undefined
            ? {}
            : { exitCode: judged.exitCode }),
          ...(judged.excerpt === undefined ? {} : { excerpt: judged.excerpt }),
        });
      } catch (error) {
        if (signal?.aborted) throw error;
        return done("error", reproducerError(error), {
          image: checked.image,
          snapshotHash: snapshot,
        });
      }
    };
  }
  /**
   * The project's threat model for an audit: audit.threatModel, which must
   * exist, or else the first default location that exists; none is fine.
   * Read from the checkout through safePath, so no symlink or path outside
   * the project; a cloud auditor never receives one outside the export
   * paths. Its text also passes the auditor's secret screen and context
   * budget with the rest of each call's input.
   */
  private async auditThreatModel(
    runId: string,
    auditor: ProviderConfig,
  ): Promise<{ path: string; sha256: string; text: string } | undefined> {
    const policy = this.config.policy;
    const configured = this.config.audit?.threatModel;
    let file: string | undefined = configured;
    if (file === undefined)
      for (const candidate of THREAT_MODEL_DEFAULT_PATHS) {
        try {
          await lstat(path.join(this.root, candidate));
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code ?? "";
          if (["ENOENT", "ENOTDIR"].includes(code)) continue;
          throw error;
        }
        file = candidate;
        break;
      }
    if (file === undefined) return undefined;
    const cloud = auditor.kind !== "local";
    if (cloud && !isAllowedPath(file, policy, true)) {
      const reason = `the threat model ${file} is outside policy.exportPaths, so a cloud auditor may not receive it`;
      this.store.event(runId, "security.audit_refused", {
        providerId: auditor.id,
        reason,
        advisory: true,
      });
      throw new Error(`Security audit refused: ${reason}`);
    }
    let bytes: Buffer;
    try {
      const target = await safePath(this.root, file, policy, {
        forExport: cloud,
      });
      if ((await lstat(target)).size > MAX_THREAT_MODEL_BYTES)
        throw new Error(`it is larger than ${MAX_THREAT_MODEL_BYTES} bytes`);
      bytes = await readFile(target);
    } catch (error) {
      throw new Error(
        `The ${configured === undefined ? "" : "configured "}threat model ${file} cannot be read: ${errorMessage(error)}`,
        { cause: error },
      );
    }
    return {
      path: file,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      text: bytes.toString("utf8"),
    };
  }
  async resume(runId: string, reconciled = false): Promise<RunRecord> {
    if (this.active.has(runId)) throw new Error("Run is already active");
    const run = await this.recoverDeadOwner(runId);
    if (!["failed", "cancelled", "needs_reconciliation"].includes(run.status))
      throw new Error("Run does not need resumption");
    if (!reconciled)
      throw new Error(
        "Inspect the retained workspace and events, then resume with explicit reconciliation acknowledgement",
      );
    // Legacy aggregate usage is not a call ledger. Validate before any recovery
    // work can replace those counters or regain historical cost/turn headroom.
    this.store.assertResumeAccounting(runId);
    await this.refresh();
    if (hash(this.config.policy) !== run.plan.policyHash)
      throw new Error("Policy changed; create a fresh plan");
    this.assertPlanVerification(run.plan);
    await this.assertPlanInstalledWorkers(run.plan);
    const pendingGeneratorStepIds =
      await this.pendingGeneratorStepsForResume(run);
    this.assertLiveGenerators(run.plan, pendingGeneratorStepIds);
    // Under the policy, for a plan that publishes, and for a run that started
    // under a stored approval (as an MCP run_start does), the plan this run
    // holds must still be approved as it is: an approval removed, replaced
    // by one of other content or past approvalTtlHours since the run started
    // does not let it spend more worker budget.
    const needsApproval =
      this.config.policy.requirePlanApproval ||
      run.plan.publication !== "none" ||
      this.store
        .events(runId)
        .some((event) => event.type === "plan.approval_used");
    const approval = needsApproval ? this.approvalOf(run.plan) : undefined;
    if (needsApproval && !approval)
      throw new Error(
        `${this.config.policy.requirePlanApproval ? "This project requires a person to approve every plan before a run of it starts or resumes (requirePlanApproval)" : "A run that publishes or started under a stored approval needs that approval to still hold when it resumes"}, and plan ${run.plan.id} ${this.unapproved(run.plan, true)}. A person reviews it with graph-engine plan-approve ${run.plan.id} and approves it with graph-engine plan-approve ${run.plan.id} --yes; only an approval of the exact plan this run holds counts`,
      );
    if (this.active.size >= this.config.policy.maxWorkers)
      throw new Error("Project concurrency limit reached");
    this.assertPlanVerification(run.plan);
    if (!(await (this.deps.dockerAvailable ?? dockerAvailable)()))
      throw new Error("A running Docker-compatible engine is required");
    await this.assertSecurityScanner(
      run.workspace ?? this.root,
      (run.workspace && run.baseCommit) || "HEAD",
    );
    const pinnedReviewer = this.runReviewerId(runId);
    if (pinnedReviewer) await this.reviewer(pinnedReviewer);
    await this.assertPlanSide(run.plan, pinnedReviewer);
    if (
      !run.workspace &&
      (await this.context.index({ semantic: false })).id !== run.plan.snapshotId
    )
      throw new Error(
        "Source changed before workspace creation; create a fresh plan",
      );
    // The resumed run creates its workspace from the checkout, as start does.
    if (!run.workspace)
      await this.assertCleanForPublication(run.plan.publication);
    await this.assertVerificationImages(
      run.plan,
      `resume it with graph-engine resume ${runId} --reconciled`,
    );
    await this.assertGeneratorImages(
      run.plan,
      `resume it with graph-engine resume ${runId} --reconciled`,
      pendingGeneratorStepIds,
    );
    // As in start, a run whose process died stops counting against the
    // concurrency limit.
    await this.store.recoverInterrupted();
    await this.refresh();
    if (hash(this.config.policy) !== run.plan.policyHash)
      throw new Error("Policy changed; create a fresh plan");
    await this.assertPlanInstalledWorkers(run.plan);
    this.assertLiveGenerators(run.plan, pendingGeneratorStepIds);
    await this.assertCurrentPlanVerification(run.plan);
    this.assertOpen("resumed");
    const reserved = this.store.reserveResume(
      runId,
      this.config.policy.maxWorkers,
    );
    this.store.event(runId, "recovery.acknowledged", {});
    if (approval) this.recordApprovalUsed(runId, approval);
    this.launch(reserved, true);
    return this.store.run(runId);
  }
  private async execute(
    run: RunRecord,
    signal: AbortSignal,
    resuming = false,
  ): Promise<void> {
    const save = (status: RunRecord["status"]) => {
      run.status = status;
      run.updatedAt = now();
      this.store.saveRun(run);
    };
    // Whether this attempt has started publishing and not finished. An
    // earlier attempt's unfinished publication was acknowledged on resume.
    let publishing = false;
    // Set when a plan's generation failed and its other steps ran on (AC4c).
    let dagIncomplete: DagIncomplete | undefined;
    try {
      await this.assertCurrentPlanVerification(run.plan);
      const priorEvents = this.store.events(run.id);
      delete run.error;
      // Checks, review and acceptance describe one attempt's result.
      delete run.completion;
      save("running");
      this.store.event(run.id, "run.started", { resuming });
      if (!run.workspace) {
        const created = await createWorkspace(
          this.root,
          this.dataDir,
          run.id,
          this.config.policy,
        );
        // Checked before the run records the workspace, so a refused run
        // has none and a reconciled resume checks the checkout again.
        await this.assertWorkspaceMatchesPlan(run.plan, created);
        Object.assign(run, created);
        save("running");
      } else if (!run.baseCommit) {
        run.baseCommit = await recoverBaseCommit(run.workspace, run.id);
        save("running");
      }
      const workspace = run.workspace!;
      // Reviews and gates compare against the commit the run started from;
      // the workspace HEAD moves once publication commits.
      const baseCommit = run.baseCommit!;
      const budgetTokens =
        run.plan.routing?.contextBudgetTokens ??
        Math.floor(this.config.policy.maxContextTokens * 0.7);
      const session = {
        ...(await this.decisionSession(
          run.plan.id,
          {
            objective: run.plan.objective.slice(0, 700),
            stepCount: run.plan.steps.length,
          },
          signal,
        )),
        // A cut objective is incomplete context: never an `auto` label.
        stateTruncated: run.plan.objective.length > 700,
      };
      const withState = (state: Record<string, unknown>) => ({
        ...session,
        state,
        cloudState: cloudSignals(state),
        stateTruncated: false,
      });
      const retrieval = await routeRetrieval({
        ...session,
        graphAvailable: true,
        semanticAvailable: true,
      });
      this.captureDecision(run, "retrieval", retrieval);
      const scope = await routeScopes({
        ...session,
        allowedTools: ["context.get", "symbols.search", "graph.neighbors"],
        focusedTools: ["context.get"],
        requiredTools: ["context.get"],
        requiredChecks: run.plan.verification.map((_, i) => String(i)),
        focusedChecks: [],
        availableChecks: run.plan.verification.map((_, i) => String(i)),
        securityReviewRequired: requiresSecurityReview(run.plan.objective),
        architectureReviewRequired: /\b(architecture|migration|schema)\b/i.test(
          run.plan.objective,
        ),
      });
      this.captureDecision(run, "scopes", scope);
      const toolEvidence: { symbols: string[]; edges: string[] } = {
        symbols: [],
        edges: [],
      };
      if (scope.tools.includes("symbols.search")) {
        const terms = [
          ...new Set(
            run.plan.objective.match(/[A-Za-z_][A-Za-z_0-9]{3,}/g) ?? [],
          ),
        ].slice(0, 4);
        for (const term of terms) {
          const symbols = (
            await this.context.searchSymbols(term, run.plan.snapshotId)
          ).slice(0, 4);
          toolEvidence.symbols.push(...symbols.map((symbol) => symbol.id));
          if (scope.tools.includes("graph.neighbors"))
            for (const symbol of symbols.slice(0, 2))
              toolEvidence.edges.push(
                ...(
                  await this.context.neighbors(
                    symbol.id,
                    run.plan.snapshotId,
                    1,
                  )
                )
                  .slice(0, 10)
                  .map((edge) => edge.id),
              );
        }
      }
      this.store.event(run.id, "context.tools_completed", {
        tools: scope.tools,
        evidence: toolEvidence,
        reviewRequired: scope.review,
      });
      // The memories this run started with, recorded when it first executed.
      // A resumed run keeps the mandatory ones even after they expire; a
      // first execution has none recorded, so expiry applies as usual.
      const startedMemory = priorEvents.find(
        (event) => event.type === "context.memories",
      )?.data.memoryIds;
      const retainExpired = Array.isArray(startedMemory)
        ? startedMemory.filter((id): id is string => typeof id === "string")
        : [];
      const originalPacket = await this.context.getContext({
        query: run.plan.objective,
        snapshotId: run.plan.snapshotId,
        budgetTokens,
        mandatory: run.plan.acceptance,
        retrieval: retrieval.scope,
        retainExpired,
      });
      const selection = await selectContext({
        ...session,
        candidates: contextSelectionCandidates(
          originalPacket.items,
          this.config.policy,
        ),
      });
      this.captureDecision(run, "context_selection", selection);
      originalPacket.items = originalPacket.items.filter((item) =>
        selection.selectedIds.includes(item.id),
      );
      // A tester's first packet leads with the existing tests near the code
      // the plan names and the code they import (tester-read-budget spec).
      // Each packet built for workers is measured against sending the whole
      // files its excerpts came from (insights-context); counts only.
      const recordPacket = async (
        delivered: ContextPacket,
        root: string = workspace,
      ) => {
        try {
          this.store.event(run.id, "context.packet", {
            ...(await packetSavings(root, delivered)),
          });
        } catch {
          // A local measurement never stops a run.
        }
      };
      // The code files the tester's focus named, for mutation analysis.
      let testerTargets: string[] = [];
      const buildContext = async (
        tester?: {
          writes: readonly string[];
          exportOnly: boolean;
        },
        root: string = workspace,
      ) => {
        const latest = new ContextEngine({
          projectId: this.config.projectId,
          root,
          // Shared knowledge is not in a policy-filtered snapshot copy.
          knowledgeRoot: workspace,
          dataDir: path.join(this.dataDir, "run-context", run.id),
          policy: this.config.policy,
          ...(this.deps.now ? { now: this.deps.now } : {}),
        });
        try {
          const snapshot = await latest.index();
          const focus = tester
            ? await testerFocus({
                engine: latest,
                files: await gitFiles(root),
                testFiles: tester.writes.length
                  ? tester.writes
                  : DEFAULT_TEST_FILES,
                text: [run.plan.objective, ...run.plan.acceptance],
                snapshotId: snapshot.id,
                allowed: (file) =>
                  isAllowedPath(file, this.config.policy, tester.exportOnly),
              })
            : undefined;
          if (focus) testerTargets = focus.code;
          const focusPaths = focus?.paths ?? [];
          const current = await latest.getContext({
            query: run.plan.objective,
            budgetTokens,
            mandatory: originalPacket.mandatory,
            retrieval: retrieval.scope,
            retainExpired,
            ...(focusPaths.length ? { focusPaths } : {}),
          });
          // Provenance and export authorization come from the main context
          // database each time the run executes. Text that only the run
          // workspace's knowledge import adds (a stale or edited committed
          // file) stays mandatory for local workers but is recorded as
          // unreviewed, so cloud dispatch refuses the packet.
          const unreviewed = current.mandatory.filter(
            (text) => !originalPacket.mandatory.includes(text),
          );
          return {
            ...current,
            mandatorySources: [
              ...(originalPacket.mandatorySources ?? []),
              ...unreviewed.map((text) => ({
                text,
                visibility: "private" as const,
                sources: [],
                exportAuthorized: false,
              })),
            ],
          };
        } finally {
          await latest.close();
        }
      };
      const currentContext = async (
        tester?: {
          writes: readonly string[];
          exportOnly: boolean;
        },
        root: string = workspace,
      ) => {
        const built = await buildContext(tester, root);
        await recordPacket(built, root);
        return built;
      };
      const packet = resuming ? await currentContext() : originalPacket;
      if (!resuming) await recordPacket(packet);
      // Which memories shaped this run's work, for its recorded outcome.
      this.store.event(run.id, "context.memories", {
        memoryIds: [
          ...new Set(
            [
              ...packet.items.map((item) => item.memoryId),
              ...(packet.mandatorySources ?? []).map((source) =>
                "memoryId" in source ? source.memoryId : undefined,
              ),
            ].filter((memoryId): memoryId is string => Boolean(memoryId)),
          ),
        ],
      });
      let feedback = "";
      // The latest verification's failing checks and exit codes, hashed;
      // null when its checks passed.
      let checkFailure: string | null = null;
      // Which checks failed with which exit codes, for a repeat decision.
      let failedCheckLines: string[] = [];
      let verified = false;
      let verifiedHash: string | undefined;
      // The snapshot the last verification in this execution checked.
      let checkedHash: string | undefined;
      let reviewFeedback = "";
      let reviewFeedbackExportable = false;
      // New security findings in a verified result go back to the worker as
      // feedback within the attempt budget, like a review's requested changes.
      let securityFeedback = "";
      let securityFeedbackExportable = false;
      let securityFindings = 0;
      let securityPassedHash: string | undefined;
      // The baseline of the commit this run started from; changing the
      // project checkout later cannot turn the gate off for this run.
      const securityBaseline = await readCommittedBaseline(
        workspace,
        baseCommit,
      );
      // Recorded when the run first executes, so changing the configuration
      // cannot add or remove the review gate for a run in progress, even
      // across a resume.
      const reviewerId = this.runReviewerId(run.id);
      if (
        !this.store
          .events(run.id)
          .some((event) => event.type === "review.configured")
      ) {
        // The configuration may have changed since start() or resume()
        // checked it; a reviewer on the other side of a cloud-backed
        // client's plan is never recorded as the run's.
        const reviewer = (await this.providers()).find(
          (provider) => provider.id === reviewerId,
        );
        if (reviewer)
          assertOnPlanSide(run.plan, reviewer, reviewerRole(reviewer.id));
        this.store.event(run.id, "review.configured", {
          providerId: reviewerId ?? null,
        });
      }
      // The DAG checkpoint this run last saved, the record of the files its
      // steps and repairs wrote (see checkpointPaths).
      let dagCheckpointPath: string | undefined;
      let dagCheckpoint: DagCheckpoint | undefined;
      const saveDagCheckpoint = async (value: DagCheckpoint) => {
        await writeJson(dagCheckpointPath!, value);
        dagCheckpoint = value;
      };
      const recordDagEvent = (event: DagEvent) => {
        this.store.event(run.id, event.type, event.data, event.stepId);
      };
      // Every file this run's workers wrote (see runWrittenPaths).
      const runWrittenPaths = () =>
        writtenPaths(this.store.events(run.id), workspace, dagCheckpoint);
      const recordPatch = (stepId: string): PatchRecorder => ({
        applying: (paths) =>
          this.store.event(run.id, "patch.applying", { paths }, stepId),
        rolledBack: (applying, paths, error) => {
          this.store.event(
            run.id,
            "patch.rolled_back",
            { applying: applying.id, paths, error },
            stepId,
          );
        },
        writtenPaths: runWrittenPaths,
      });
      const reviewChange = async (
        stepId: string,
        checks: Awaited<ReturnType<typeof verifyInContainer>>,
        snapshotHash: string,
      ) => {
        // A person's approval of this exact verified snapshot stands in for
        // the AI reviewer, and is recorded as a person's, never as the AI's.
        const approval = this.store
          .events(run.id)
          .filter((event) => event.type === "review.person_approved")
          .at(-1);
        if (approval && approval.data.snapshotHash === snapshotHash) {
          this.store.event(
            run.id,
            "review.completed",
            {
              by: "person",
              passed: true,
              verdict: "approved-by-person",
              snapshotHash,
              summary: String(approval.data.note ?? ""),
              note: "A person approved this snapshot in place of the reviewer; human acceptance is recorded separately.",
            },
            stepId,
          );
          return { passed: true, feedback: "", exportable: true };
        }
        const policy = this.config.policy;
        let reviewer: ProviderConfig;
        let diff: string;
        let exportable: boolean;
        try {
          reviewer = await this.reviewer(reviewerId);
          // Before the diff is built: the reviewer is found by ID here.
          assertOnPlanSide(run.plan, reviewer, reviewerRole(reviewer.id));
          // Only files this run's workers wrote.
          const written = (await runWrittenPaths()).sort();
          exportable = written.every((file) =>
            isAllowedPath(file, policy, true),
          );
          if (reviewer.kind !== "local" && !exportable) {
            // Nothing is sent, so no review started; the run still stopped
            // at code review after its checks passed, where a person can
            // review this snapshot in the reviewer's place.
            const reason =
              "the change touches paths a cloud reviewer may not receive";
            this.store.event(
              run.id,
              "review.blocked",
              { providerId: reviewer.id, reason },
              stepId,
            );
            throw new Error(reason);
          }
          diff = await changeDiff({
            workspace,
            baseCommit,
            files: written,
            policy,
            signal,
          });
        } catch (error) {
          if (signal.aborted) throw error;
          throw new Error(
            `Code review did not complete: ${redact(errorMessage(error))}`,
            { cause: error },
          );
        }
        // Scanned before the review starts: a scan that stops the run (no
        // OSV database for a changed lockfile) is not the reviewer's stop, and
        // its time is not review time.
        const scan = securityBaseline
          ? await scanSnapshot(snapshotHash)
          : undefined;
        // A retry first checks the latest AI review's blocking findings, one
        // fresh call each, so the reviewer never confirms its own finding
        // inside a review looking for new ones. Any not shown fixed fails
        // the review without a full review; it runs once all are fixed.
        const reviewStarted = Date.now();
        const reviewMinutes = () =>
          Math.round(((Date.now() - reviewStarted) / 60_000) * 100) / 100;
        // Earlier rejections, for the next repair round's instructions and
        // for stopping when the same finding is raised twice in a row.
        const history = rejectionHistory(this.store.events(run.id));
        // The notice lists every finding raised so far, this round's too.
        const withEarlier = (
          feedback: string,
          current: RejectedFinding[],
          structural?: string,
        ) => {
          const notice = earlierFindingsNotice([...history, current]);
          return [feedback, notice, structural]
            .filter((part) => part)
            .join("\n\n");
        };
        // The same finding in two rejections in a row asks the next repair
        // for a structural fix; a third stops the run as blocked. Returns the
        // structural instruction for the next round, if one is due. The
        // review record for this round is already stored when this runs.
        const repeatFor = (
          current: readonly { signature: string }[],
          snapshot: string,
        ): string | undefined => {
          const repeat = repeatAction(history, current);
          if (!repeat) return undefined;
          // The cost of the repeat: minutes of every review round in this
          // run that raised one of the repeated signatures.
          const streakMinutes = this.store
            .events(run.id)
            .reduce((sum, event) => {
              const findings: unknown[] = Array.isArray(event.data.findings)
                ? event.data.findings
                : [];
              const raised =
                event.type === "review.completed" &&
                findings.some((finding) =>
                  repeat.signatures.includes(
                    (finding as { signature?: string } | null)?.signature ?? "",
                  ),
                );
              return raised && typeof event.data.minutes === "number"
                ? sum + event.data.minutes
                : sum;
            }, 0);
          const minutes = Math.round(streakMinutes * 100) / 100;
          this.store.event(
            run.id,
            "review.repeated_finding",
            {
              action: repeat.action,
              signatures: repeat.signatures,
              streak: repeat.streak,
              minutes,
              snapshotHash: snapshot,
            },
            stepId,
          );
          if (repeat.action === "blocked")
            throw new Error(
              `Code review raised the same finding on three rounds in a row (${repeat.signatures.join(", ")}) and a structural fix did not close it; the run is blocked. Narrow the scope or mark the run blocked; a person should decide how to proceed`,
            );
          return structuralFixNotice(repeat.signatures);
        };
        const latestReview = this.store
          .events(run.id)
          .filter((event) => event.type === "review.completed")
          .at(-1)?.data;
        const prior = priorBlockingFindings(latestReview);
        // Stored findings can quote scanner results a non-local reviewer or
        // worker may not receive, whatever provider raised them. A record
        // that ruled on scan results and lacks the flag counts as unsafe.
        const priorExportable = reviewRecordExportable(latestReview);
        const historyExportable = reviewHistoryExportable(
          this.store.events(run.id),
        );
        const priorSawScan =
          latestReview !== undefined &&
          (latestReview.scanExportable !== undefined ||
            (Array.isArray(latestReview.scanRulings) &&
              latestReview.scanRulings.length > 0));
        this.store.event(
          run.id,
          "review.started",
          {
            providerId: reviewer.id,
            snapshotHash,
            ...(prior.length ? { priorFindings: prior.length } : {}),
          },
          stepId,
        );
        if (prior.length) {
          const unfixed: { finding: PriorFinding; check: VerifyFixResult }[] =
            [];
          // A resume at the same snapshot (after a fix check or the review
          // failed to complete) keeps the findings already shown fixed there.
          const reusable = reusableFixVerdicts(
            this.store.events(run.id),
            snapshotHash,
          );
          try {
            for (const [index, finding] of prior.entries()) {
              const reused =
                index < VERIFY_FIX_LIMIT ? reusable.get(finding.id) : undefined;
              const check: VerifyFixResult =
                reused !== undefined
                  ? { verdict: "fixed", evidence: reused }
                  : reviewer.kind !== "local" && !historyExportable
                    ? {
                        verdict: "inconclusive",
                        evidence:
                          "Not checked: the finding may quote scanner results a non-local reviewer may not receive; a person or a local reviewer can check it",
                      }
                    : index < VERIFY_FIX_LIMIT
                      ? (
                          await this.invokeFixCheck(
                            {
                              provider: reviewer,
                              policy,
                              objective: run.plan.objective,
                              finding,
                              diff,
                              signal,
                            },
                            run.plan,
                          )
                        ).result
                      : {
                          verdict: "inconclusive",
                          evidence: `Not checked: a review checks at most ${VERIFY_FIX_LIMIT} earlier findings`,
                        };
              run.usage = this.store.usage(run.plan.id);
              const evidence = redact(check.evidence);
              this.store.event(
                run.id,
                "review.verify_fix",
                {
                  findingId: finding.id,
                  verdict: check.verdict,
                  evidence,
                  snapshotHash,
                  ...(reused !== undefined ? { reused: true } : {}),
                },
                stepId,
              );
              if (check.verdict !== "fixed")
                unfixed.push({ finding, check: { ...check, evidence } });
            }
          } catch (error) {
            if (signal.aborted) throw error;
            throw new Error(
              `Code review did not complete: ${redact(errorMessage(error))}`,
              { cause: error },
            );
          }
          if (unfixed.length) {
            const signed = unfixed.map(({ finding }) => ({
              finding,
              signature: finding.signature ?? findingSignature(finding),
            }));
            const raised = signed.map(({ finding, signature }) => ({
              signature,
              path: finding.path,
              text: finding.message,
            }));
            // Recorded as a failed review, so the board, a person's approval
            // and the next retry see where the run stopped; the next retry
            // checks only the findings still listed here.
            this.store.event(
              run.id,
              "review.completed",
              {
                providerId: reviewer.id,
                passed: false,
                verdict: "request-changes",
                stage: "verify-fix",
                snapshotHash,
                // The findings are the earlier review's, so its export
                // restriction stays with them.
                ...(priorSawScan ? { scanExportable: priorExportable } : {}),
                summary: `${unfixed.length} of ${prior.length} earlier blocking finding(s) are not shown to be fixed`,
                criteria: [],
                minutes: reviewMinutes(),
                findings: signed.map(({ finding, signature }) => ({
                  severity: "blocking",
                  path: finding.path,
                  line: finding.line,
                  message: redact(finding.message),
                  id: finding.id,
                  signature,
                })),
                note: "A reviewer can hold a change back but not accept it; human acceptance stays pending.",
              },
              stepId,
            );
            // A verify-fix rejection is a review round too: score it before
            // the repeat rule can stop the run. Advisory only.
            await this.reviewPriorRound({
              run,
              stepId,
              snapshotHash,
              exportable:
                exportable &&
                historyExportable &&
                (!priorSawScan || priorExportable),
              withState,
              signal,
            });
            const structural = repeatFor(signed, snapshotHash);
            const feedback = withEarlier(
              verifyFixFeedback(unfixed, prior.length),
              raised,
              structural,
            );
            return {
              passed: false,
              feedback,
              exportable:
                exportable && historyExportable && !containsSecret(feedback),
            };
          }
        }
        let result: Awaited<ReturnType<typeof invokeReviewWorker>>;
        const scanFindings: ReviewScanFinding[] = [];
        let scanRulings: ScanRuling[];
        // False when the reviewer saw a result in a path a cloud worker may
        // not receive, so feedback quoting it is never forwarded to one.
        let scanExportable = true;
        try {
          // The reviewer rules on every scanner result: new, baselined and
          // inline suppressions. Only text, no files, so what a cloud
          // reviewer may receive is screened as before.
          if (securityBaseline && scan) {
            const accepted = new Set(
              securityBaseline.findings.map((item) => item.fingerprint),
            );
            const seenIds = new Set<string>();
            for (const finding of scan.findings) {
              const id = scanFindingId(finding.fingerprint);
              if (seenIds.has(id)) continue;
              seenIds.add(id);
              const allowed = isAllowedPath(finding.path, policy, true);
              // Only a path the reviewer was shown can be quoted in feedback.
              const open = reviewer.kind === "local" || allowed;
              if (reviewer.kind === "local" && !allowed) scanExportable = false;
              const status =
                finding.tool === "suppression"
                  ? "suppression"
                  : accepted.has(finding.fingerprint)
                    ? "baselined"
                    : "new";
              scanFindings.push({
                id,
                tool: finding.tool,
                rule: finding.rule,
                path: open ? finding.path : "(withheld)",
                line: open ? finding.line : 0,
                // Baselined results and suppressions are judged by tool, rule
                // and place; only a new result's message is sent.
                ...(status === "new" && open
                  ? { message: redact(finding.message).slice(0, 300) }
                  : {}),
                status,
              });
            }
          }
          result = await this.invokeReviewer(
            {
              provider: reviewer,
              policy,
              objective: run.plan.objective,
              acceptance: run.plan.acceptance,
              diff,
              checks: checks
                .map((check) => `${check.argv.join(" ")}: exit ${check.code}`)
                .join("\n"),
              ...(scanFindings.length ? { scanFindings } : {}),
              signal,
            },
            run.plan,
          );
          scanRulings = checkScanRulings(
            scanFindings,
            result.review.scanRulings,
          );
        } catch (error) {
          if (signal.aborted) throw error;
          throw new Error(
            `Code review did not complete: ${redact(errorMessage(error))}`,
            { cause: error },
          );
        }
        run.usage = this.store.usage(run.plan.id);
        // The checks this review was given, recorded so an approval that
        // ran none is visible as hollow (see reviewOutcome).
        const outcome = reviewOutcome(
          result.review,
          run.plan.acceptance,
          checks.length,
        );
        this.store.event(
          run.id,
          "review.completed",
          {
            providerId: reviewer.id,
            kind: reviewer.kind,
            model: result.model,
            passed: outcome.passed,
            verdict: result.review.verdict,
            snapshotHash,
            checksRun: checks.length,
            // Whether these findings may go to a non-local reviewer or
            // worker later; a retry or resume reads it from here.
            ...(scanRulings.length ? { scanExportable } : {}),
            summary: redact(result.review.summary),
            criteria: result.review.criteria.map((criterion) => ({
              met: criterion.met,
              evidence: redact(criterion.evidence),
            })),
            minutes: reviewMinutes(),
            // A dropped ruling is recorded opinion; the security gate below
            // reads the scan alone.
            ...(scanRulings.length
              ? {
                  scanRulings: scanRulings.map((item) => ({
                    ...item,
                    reason: redact(item.reason),
                  })),
                }
              : {}),
            findings: result.review.findings.map((finding) => ({
              ...finding,
              message: redact(finding.message),
              id: findingId(finding),
              signature: findingSignature(finding),
            })),
            note: "A reviewer can hold a change back but not accept it; human acceptance stays pending.",
          },
          stepId,
        );
        const raised = result.review.findings
          .filter((finding) => finding.severity === "blocking")
          .map((finding) => ({
            signature: findingSignature(finding),
            path: finding.path,
            text: finding.message,
          }));
        // Advisory priors after a rejection, before the repeat rule can stop
        // the run; they never alter `outcome` or the feedback.
        if (!outcome.passed)
          await this.reviewPriorRound({
            run,
            stepId,
            snapshotHash,
            exportable: exportable && scanExportable && historyExportable,
            withState,
            signal,
          });
        const structural = outcome.passed
          ? undefined
          : repeatFor(raised, snapshotHash);
        const feedback = outcome.passed
          ? outcome.feedback
          : withEarlier(outcome.feedback, raised, structural);
        return {
          ...outcome,
          feedback,
          exportable:
            exportable &&
            scanExportable &&
            historyExportable &&
            !containsSecret(feedback),
        };
      };
      // One scan per verified snapshot, shared by the review (which rules on
      // its results) and the security gate (which alone decides on them).
      let scanned: { hash: string; scan: SecurityScan } | undefined;
      const scanSnapshot = async (hash: string): Promise<SecurityScan> => {
        if (scanned && scanned.hash === hash) return scanned.scan;
        const database = await osvDatabase(this.dataDir);
        const scan = await (
          this.deps.securityScan ??
          ((options) =>
            runSecurityScan({
              ...options,
              image: SECURITY_SCAN_IMAGE,
              timeoutMs: this.config.policy.timeoutSeconds * 1000,
              ...(database ? { osvDatabase: database.path } : {}),
            }))
        )({
          root: workspace,
          profile: {
            files: await gitFiles(workspace),
            // Named for the tool selection only: live-target tools are never
            // runnable here, so a managed run never scans a live target.
            authorizedTargets: (this.config.security?.liveTargets ?? []).map(
              (target) => target.id,
            ),
            configuredTools: [],
            databases: database ? ["osv-scanner"] : [],
          },
          signal,
        });
        // A file this run's workers wrote that no scanner could read (for
        // example one made "binary" by a NUL byte) is not accepted unseen.
        const workerPaths = new Set(await runWrittenPaths());
        // Dependency scanning reads a downloaded database. Without one, a
        // run that changed a lockfile is not passed unscanned, and a skipped
        // dependency scan is always recorded.
        // Case-insensitive on both sides: Cargo.lock, Gemfile.lock and
        // Pipfile.lock are capitalized on disk.
        const lockfiles = (await gitFiles(workspace)).filter(isLockfile);
        if (!database && lockfiles.length) {
          const changed = lockfiles.filter((file) => workerPaths.has(file));
          this.store.event(run.id, "security.tool_not_run", {
            tool: "osv-scanner",
            reason: `no downloaded OSV database; ${OSV_DATABASE_ADVICE}`,
            lockfiles: lockfiles.slice(0, 20),
          });
          // The download needs a policy change, and a changed policy voids
          // this run: say how to keep it rather than plan and pay again.
          if (changed.length)
            throw new Error(
              `This run changed ${changed.slice(0, 5).join(", ")}, but no OSV vulnerability database has been downloaded, so its dependencies were not scanned. To keep this run, ${OSV_DATABASE_ADVICE}. Then resume it with graph-engine resume ${run.id} --reconciled; planning it again would pay for its work again`,
            );
        }
        scanned = { hash, scan };
        return scan;
      };
      // Scans the verified workspace against the committed baseline. An
      // incomplete scan, or a worker-written file no scanner could read,
      // stops the run; new findings are returned for the next attempt.
      const securityGate = async (): Promise<{
        passed: boolean;
        count: number;
        feedback: string;
        exportable: boolean;
      }> => {
        // Recorded here, not when the review first scans, so the pair stays
        // adjacent and a review that stopped is still the last word.
        this.store.event(run.id, "security.scan_started", {
          snapshotHash: verifiedHash,
        });
        const scan = await scanSnapshot(verifiedHash!);
        const workerPaths = new Set(await runWrittenPaths());
        const unreviewed = newFindings(scan, securityBaseline!);
        // A newly published advisory about a dependency the run did not
        // touch is not this change's doing: it is recorded, not gated.
        const fresh = unreviewed.filter(
          (finding) =>
            finding.tool !== "osv-scanner" || workerPaths.has(finding.path),
        );
        const advisory = unreviewed.filter(
          (finding) => !fresh.includes(finding),
        );
        // The earlier scan in this run, read before this one is recorded.
        const previousScan = this.store
          .events(run.id)
          .filter((event) => event.type === "security.scan_completed")
          .at(-1);
        this.store.event(run.id, "security.scan_completed", {
          tools: scan.tools,
          findings: scan.findings.length,
          snapshotHash: verifiedHash,
          new: fresh
            .slice(0, 200)
            .map(({ tool, rule, path, line, message, fingerprint }) => ({
              tool,
              rule,
              path,
              line,
              message: redact(message),
              fingerprint,
            })),
          // Every new finding's fingerprint, past the 200 listed in full,
          // so the next scan can tell which were fixed. Fingerprints are
          // digests of a finding's tool, rule, path and line, never its text.
          newFingerprints: fresh
            .slice(0, SECURITY_FINGERPRINT_LIMIT)
            .map((finding) => finding.fingerprint),
          ...(fresh.length > SECURITY_FINGERPRINT_LIMIT
            ? { fingerprintsTruncated: true }
            : {}),
          errors: scan.errors.map(redact),
          unscanned: scan.unscanned,
          ...(advisory.length
            ? {
                advisory: advisory
                  .slice(0, 200)
                  .map(({ tool, rule, path, message }) => ({
                    tool,
                    rule,
                    path,
                    message: redact(message),
                  })),
              }
            : {}),
        });
        // Informational: whether the earlier scan's new findings are gone.
        // The gate itself blocks on whatever is still new, by fingerprint.
        if (previousScan) {
          // A scan recorded before newFingerprints existed has only the
          // fingerprints of the findings it listed.
          const before = (
            Array.isArray(previousScan.data.newFingerprints)
              ? previousScan.data.newFingerprints
              : (Array.isArray(previousScan.data.new)
                  ? previousScan.data.new
                  : []
                ).map(
                  (finding) =>
                    (finding as { fingerprint?: unknown }).fingerprint,
                )
          ).filter((value): value is string => typeof value === "string");
          const present = new Set(fresh.map((finding) => finding.fingerprint));
          this.store.event(run.id, "security.verify_fix", {
            fixed: before.filter((value) => !present.has(value)),
            stillPresent: before.filter((value) => present.has(value)),
            // The earlier scan kept only some fingerprints, so findings past
            // them are in neither list.
            ...(previousScan.data.fingerprintsTruncated === true ||
            (!Array.isArray(previousScan.data.newFingerprints) &&
              Array.isArray(previousScan.data.new) &&
              previousScan.data.new.length >= 200)
              ? { truncated: true }
              : {}),
          });
        }
        if (scan.errors.length)
          throw new Error(
            `Security scan was incomplete, so the result cannot be accepted: ${redact(scan.errors.join("; "))}`,
          );
        const unscannedChanges = scan.unscanned.filter(({ path }) =>
          workerPaths.has(path),
        );
        if (unscannedChanges.length)
          throw new Error(
            `Security scan could not read ${unscannedChanges.length} file(s) this run wrote (${unscannedChanges
              .slice(0, 5)
              .map(({ path, reason }) => `${path}: ${reason}`)
              .join("; ")}); a person must review them`,
          );
        if (!fresh.length) {
          securityPassedHash = verifiedHash;
          this.store.event(run.id, "security.gate_passed", {
            snapshotHash: verifiedHash,
          });
          return { passed: true, count: 0, feedback: "", exportable: true };
        }
        return {
          passed: false,
          count: fresh.length,
          feedback: [
            `The security scan found ${fresh.length} finding(s) that are not in the project's reviewed baseline. Fix each one without weakening checks or adding suppressions:`,
            ...fresh
              .slice(0, 20)
              .map(
                ({ tool, rule, path, line, message }) =>
                  `- ${path}${line ? `:${line}` : ""} [${tool} ${rule}] ${redact(message).slice(0, 300)}`,
              ),
            ...securityOverflow(fresh.slice(20)),
          ].join("\n"),
          exportable: fresh.every((finding) =>
            isAllowedPath(finding.path, this.config.policy, true),
          ),
        };
      };
      // Files the plan's tester step wrote in this run. Its checkpoint
      // completion counts even without an event, as for runWrittenPaths.
      const testerWrittenFiles = () => [
        ...new Set([
          ...this.store
            .events(run.id)
            .filter(
              (event) =>
                event.type === "dag.step.completed" &&
                event.stepId === TESTER_STEP_ID,
            )
            .flatMap((event) =>
              Array.isArray(event.data.paths)
                ? (event.data.paths as string[])
                : [],
            ),
          ...(dagCheckpoint?.completed.find(
            (item) => item.id === TESTER_STEP_ID,
          )?.paths ?? []),
        ]),
      ];
      // Why a worker's proposal went back to it, for people reading the
      // run's events: a reason code, never the proposal.
      const returned = (stepId: string, reason: string) =>
        this.store.event(run.id, "proposal.returned", { reason }, stepId);
      // The run's read budget: how many model calls may end request-only
      // (files requested, no change proposed). It is part of policy.maxTurns,
      // which still bounds every call; a resumed run keeps its count.
      const readBudget = readTurnBudget(this.config.policy);
      let readTurns = priorEvents.filter(
        (event) => event.type === "worker.read",
      ).length;
      // Tells a worker to stop requesting once the budget is spent, unless
      // the feedback already refuses its request for that reason.
      const readNotice = (feedback: string) =>
        readTurns >= readBudget && feedback !== READ_BUDGET_REFUSAL
          ? READ_BUDGET_NOTICE
          : "";
      // A request-only result after the budget is spent is refused with
      // feedback once; a second in a row stops the run. True when refused.
      const refuseRead = (
        stepId: string,
        proposal: WorkerResult["proposal"],
        repeated: number,
      ): boolean => {
        if (
          !proposal.requests.length ||
          proposal.changes.length ||
          readTurns < readBudget
        )
          return false;
        this.store.event(run.id, "worker.read", { refused: true }, stepId);
        if (repeated > 1) throw new Error(READ_BUDGET_STOPPED);
        returned(stepId, "read-budget");
        return true;
      };
      // Counts a request-only result that will be answered with sources.
      const countRead = (
        stepId: string,
        proposal: WorkerResult["proposal"],
      ) => {
        if (!proposal.changes.length) {
          readTurns++;
          this.store.event(run.id, "worker.read", {}, stepId);
        }
      };
      let repairedByTester = false;
      // The exact files a tester repair may change. Membership, never
      // globs: a path such as app/[id]/page.test.tsx is not a pattern.
      let testerRepairFiles: string[] | undefined;
      let implementerRepair: ExecutionStep | undefined;
      let testerRepairPlan: ExecutionStep | undefined;
      // Why the implementer believes a tester's test is wrong, when it
      // proposed no change; the tester answers it on the next attempt.
      let implementerDispute: string | undefined;
      let unresolvedDispute: string | undefined;
      // After a repeated check failure, the run's reviewer decides what the
      // next attempt does: change approach, narrow the scope, or blocked.
      // Undefined without a reviewer, or when the call could not be made,
      // so the retry falls back to the change-approach notice.
      const decideRepeat = async (
        stepId: string,
        objective: string,
        attempt: number,
      ): Promise<
        | {
            decision: RepeatDecision["decision"];
            guidance: string;
            exportable: boolean;
          }
        | undefined
      > => {
        if (!reviewerId) return undefined;
        // A reviewer that moved across the plan's export boundary stops the
        // run, as it does for the review itself, rather than being skipped.
        const reviewer = await this.reviewer(reviewerId);
        assertOnPlanSide(run.plan, reviewer, reviewerRole(reviewer.id));
        try {
          const written = (await runWrittenPaths()).sort();
          const exportable = written.every((file) =>
            isAllowedPath(file, this.config.policy, true),
          );
          if (reviewer.kind !== "local" && !exportable) {
            this.store.event(
              run.id,
              "attempt.repeat_decision",
              { attempt, providerId: reviewer.id, failed: "scope" },
              stepId,
            );
            return undefined;
          }
          const diff = await changeDiff({
            workspace,
            baseCommit,
            files: written,
            policy: this.config.policy,
            signal,
          });
          // Check output may quote private source: a local reviewer only.
          const failure = [
            `The same required checks failed with the same exit codes on attempts ${attempt - 1} and ${attempt}:`,
            ...failedCheckLines,
            ...(reviewer.kind === "local" && feedback
              ? ["", "Latest output:", feedback]
              : []),
          ].join("\n");
          // Paired with attempt.repeat_decision, so a retro counts the call
          // as review time.
          this.store.event(
            run.id,
            "attempt.repeat_decision_started",
            { attempt, providerId: reviewer.id },
            stepId,
          );
          const { result } = await this.invokeRepeatDecisionCall(
            {
              provider: reviewer,
              policy: this.config.policy,
              objective,
              acceptance: run.plan.acceptance,
              failure,
              diff,
              signal,
            },
            run.plan,
          );
          const guidance = redact(result.guidance).slice(0, 1500);
          this.store.event(
            run.id,
            "attempt.repeat_decision",
            {
              attempt,
              providerId: reviewer.id,
              decision: result.decision,
              guidance,
            },
            stepId,
          );
          return {
            decision: result.decision,
            guidance,
            // Guidance a local reviewer wrote may quote check output.
            exportable:
              exportable &&
              reviewer.kind !== "local" &&
              !containsSecret(guidance),
          };
        } catch (error) {
          if (signal.aborted) throw error;
          this.store.event(
            run.id,
            "attempt.repeat_decision",
            {
              attempt,
              providerId: reviewerId,
              failed: classifyError(errorMessage(error)),
            },
            stepId,
          );
          return undefined;
        }
      };
      // A run stopped by a repeated failure proposes a private lesson; a
      // person accepts it once the countermeasure is known. The signature
      // stays in the event, so later runs can find the lesson.
      const proposeLesson = async (
        stepId: string,
        objective: string,
        signature: string,
        cause: string,
        guidance?: string,
      ) => {
        try {
          const memory = await this.context.createMemory({
            kind: "observation",
            text: [
              `Lesson: the required checks failed the same way ${cause} in run ${run.id}, working on: ${objective}.`,
              `Failing checks: ${failedCheckLines.join("; ")}.`,
              guidance
                ? `The reviewer model's view (model output; check it before accepting): ${guidance}`
                : "",
              "Accept this lesson once the countermeasure is known; later runs that meet this failure are shown it.",
            ]
              .filter(Boolean)
              .join(" "),
          });
          this.store.event(
            run.id,
            "lesson.proposed",
            { memoryId: memory.id, signature },
            stepId,
          );
        } catch (error) {
          this.store.event(
            run.id,
            "lesson.capture_failed",
            { error: redact(errorMessage(error)) },
            stepId,
          );
        }
      };
      // Whether a lesson may reach a cloud worker now: as for mandatory
      // memory, consent alone is not enough; the text, its sources and its
      // sharing are checked against today's policy, at every use.
      const lessonExportable = async (memoryId: string) => {
        const review = await this.context.memoryExportReview(memoryId);
        return (
          review.status === "accepted" &&
          review.exportAuthorized &&
          unexportableMandatoryMemory(
            [
              {
                memoryId,
                kind: review.kind,
                text: review.text,
                visibility: review.visibility,
                sources: review.sources,
              },
            ],
            this.config.policy,
          ) === null
        );
      };
      // The accepted, unexpired lesson for a failure signature, following
      // supersessions to the memory now in force; newest lesson first.
      const lessonFor = async (signature: string) => {
        const proposed = this.store
          .eventsOfType("lesson.proposed")
          .filter((event) => event.data.signature === signature)
          .reverse();
        if (!proposed.length) return undefined;
        const memories = await this.context.listMemories();
        const now = Date.now();
        for (const event of proposed) {
          let memory = memories.find(
            (record) => record.id === event.data.memoryId,
          );
          for (
            let hops = 0;
            memory?.status === "superseded" && hops < 16;
            hops++
          ) {
            const previous = memory.id;
            memory = memories.find(
              (record) =>
                record.supersedes === previous &&
                (record.status === "accepted" ||
                  record.status === "superseded"),
            );
          }
          if (
            !memory ||
            memory.status !== "accepted" ||
            memoryExpired(memory, now) ||
            memoryNotYetValid(memory, now)
          )
            continue;
          const exportable = await lessonExportable(memory.id);
          return {
            memoryId: memory.id,
            text: memory.text,
            exportAuthorized: exportable,
          };
        }
        return undefined;
      };
      const verify = async (stepId: string) => {
        if (signal.aborted) throw new Error("Run cancelled");
        await this.assertCurrentPlanVerification(run.plan);
        save("verifying");
        const proposedPaths = await runWrittenPaths();
        await assertVerificationPaths(
          workspace,
          proposedPaths,
          this.config.policy,
        );
        const before = await workspaceFingerprint(
          workspace,
          this.config.policy,
        );
        await this.assertCurrentPlanVerification(run.plan);
        this.store.event(
          run.id,
          "verification.started",
          { snapshotHash: before },
          stepId,
        );
        const checks = await (this.deps.verify ?? verifyInContainer)(
          workspace,
          run.plan.verification,
          this.config.policy,
          before,
          signal,
        );
        await this.assertCurrentPlanVerification(run.plan);
        const after = await workspaceFingerprint(workspace, this.config.policy);
        // What the event keeps of each check, which the failure signature
        // also reads, so a run and a later retro compare the same output.
        const recorded = checks.map((c) => ({
          ...c,
          stdout: redact(c.stdout).slice(-16000),
          stderr: redact(c.stderr).slice(-16000),
        }));
        this.store.event(
          run.id,
          "verification.completed",
          { checks: recorded, snapshotHash: after },
          stepId,
        );
        if (before !== after)
          throw new Error(
            "Verification modified project source; review the retained workspace before retrying",
          );
        checkedHash = after;
        // No check ran, so nothing verified the change: a review must not
        // approve it (reviewOutcome refuses that as hollow) and a retry would
        // only repeat the empty verification. Stop here, as blocked.
        if (checks.length === 0)
          throw new Error(
            "Run blocked: no verification checks selected, so nothing verified this change. No review or retry was attempted; select at least one check and create a new plan",
          );
        const infrastructureFailure = checks.find(
          (check) =>
            check.code === 125 ||
            (check.code === 78 &&
              check.stderr.startsWith("[graph-verifier:setup-failed]")),
        );
        if (infrastructureFailure) {
          this.store.event(
            run.id,
            "verification.infrastructure_blocked",
            { code: infrastructureFailure.code, snapshotHash: after },
            stepId,
          );
          throw new Error(
            "Verification infrastructure failed. Inspect and repair the verifier, then explicitly reconcile and resume the retained patch. No model retry was attempted.",
          );
        }
        verified =
          checks.length === run.plan.verification.length &&
          checks.every((c) => c.code === 0);
        verifiedHash = verified ? after : undefined;
        feedback = compactFailures(checks);
        checkFailure = failureSignature(recorded);
        failedCheckLines = checks
          .filter((check) => check.code !== 0)
          .map((check) => `${check.argv.join(" ")} exited ${check.code}`);
        // Checks passing is not enough when the project has a reviewer: the
        // reviewer must approve, or its findings become the next attempt's
        // feedback. It can only hold a change back, never accept one.
        // Stale review feedback must not describe a later check failure.
        reviewFeedback = "";
        if (verified && reviewerId) {
          const outcome = await reviewChange(stepId, checks, after);
          reviewFeedback = outcome.passed ? "" : outcome.feedback;
          reviewFeedbackExportable = outcome.exportable;
          if (!outcome.passed) {
            verified = false;
            verifiedHash = undefined;
          }
        }
        securityFeedback = "";
        if (verified && securityBaseline) {
          const outcome = await securityGate();
          if (!outcome.passed) {
            securityFeedback = outcome.feedback;
            securityFeedbackExportable = outcome.exportable;
            securityFindings = outcome.count;
            verified = false;
            verifiedHash = undefined;
          }
        }
        return verified;
      };
      let singleSteps: ExecutionStep[] = run.plan.steps;
      let firstAttempt = 1;
      if (
        run.plan.steps.length > 1 ||
        run.plan.steps.some((step) => step.kind !== "worker")
      ) {
        const checkpointPath = path.join(
          this.dataDir,
          "checkpoints",
          `${run.id}.json`,
        );
        dagCheckpointPath = checkpointPath;
        let checkpoint: DagCheckpoint | undefined;
        if (resuming) {
          try {
            checkpoint = await readJson(checkpointPath);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
        dagCheckpoint = checkpoint;
        // Only the explicit installed-worker override needs this extra
        // binding. Keep default dispatch behavior unchanged. A provider kind
        // changed before generation may not reuse another kind's envelope.
        const workerKinds =
          this.config.policy.installedWorkerTimeoutSeconds === undefined
            ? undefined
            : new Map(
                (await this.providers()).map((provider) => [
                  provider.id,
                  provider.kind,
                ]),
              );
        await runDag({
          steps: run.plan.steps,
          workspace,
          policy: this.config.policy,
          signal,
          // Test-first (AC4a-4): withTester makes every step depend on the
          // tester, so a failing tester skips them all. testerWrittenFiles
          // below reads what it applied.
          setupStepIds: run.plan.steps.some((s) => s.id === TESTER_STEP_ID)
            ? [TESTER_STEP_ID]
            : undefined,
          onIncomplete: (summary) => {
            dagIncomplete = summary;
          },
          checkpoint,
          workerProviderKind: workerKinds
            ? (step) => workerKinds.get(step.providerId!)
            : undefined,
          // resume() refuses without the operator's reconciliation
          // acknowledgement, so a resumed run may resolve a pending patch.
          reconcilePending: resuming,
          // Strict paid reservations are cross-process; each DAG stays within
          // the configured bound, and small repositories use at most two.
          maxParallel: dagParallelism(
            (await this.context.snapshotById(run.plan.snapshotId)).fileCount,
            this.config.policy,
          ),
          saveCheckpoint: saveDagCheckpoint,
          beforeApply: async () => {
            await this.refresh();
            if (hash(this.config.policy) !== run.plan.policyHash)
              throw new Error("Policy changed before DAG patch application");
            this.assertPlanVerification(run.plan);
            // The wave-level call must include sibling generators: a revoked
            // sibling cannot let an earlier independent step apply first.
            this.assertLiveGenerators(
              run.plan,
              this.pendingGeneratorSteps(run.plan, dagCheckpoint),
            );
          },
          onEvent: recordDagEvent,
          // A run-wide error from anywhere in a generation (tagged where it
          // is thrown) stops every start; any other error is this step's.
          generate: (step, state) =>
            runWideAsStop(async () => {
              // Every read below uses this frozen copy at state.snapshotHash:
              // a sibling's patch may apply to the live workspace meanwhile.
              const frozen = state.workspace;
              await this.refresh();
              // A failed check below holds for the whole run: DagRunStop makes
              // the scheduler start no further step (AC4a-1).
              const runWide = <T>(check: () => T): T => {
                try {
                  return check();
                } catch (error) {
                  throw new DagRunStop(errorMessage(error), { cause: error });
                }
              };
              if (hash(this.config.policy) !== run.plan.policyHash)
                throw new DagRunStop("Policy changed during DAG execution");
              runWide(() => this.assertPlanVerification(run.plan));
              if (step.kind === "generator") {
                runWide(() =>
                  this.assertLiveGenerators(run.plan, new Set([step.id])),
                );
                const registration = this.plannedGenerators(run.plan).find(
                  (value) => value.id === step.generatorId,
                )!;
                const result: GeneratorResult = await (
                  this.deps.generator ?? generateInContainer
                )(
                  frozen,
                  registration,
                  this.config.policy,
                  state.snapshotHash,
                  state.signal,
                );
                const testerFeedback = testFirstFeedback(
                  step,
                  result.proposal,
                  testerWrittenFiles(),
                );
                if (testerFeedback)
                  throw new Error(
                    `Generator ${step.generatorId}: ${testerFeedback}`,
                  );
                this.store.event(
                  run.id,
                  "generator.generated",
                  { ...result.provenance },
                  step.id,
                );
                return result;
              }
              const provider = (await this.providers()).find(
                (provider) => provider.id === step.providerId,
              );
              if (!provider)
                throw new DagRunStop("DAG worker is no longer configured");
              if (workerKinds && provider.kind !== state.workerProviderKind)
                throw new DagRunStop(
                  "DAG worker kind changed after its deadline was selected; create a new plan",
                );
              runWide(() =>
                assertOnPlanSide(
                  run.plan,
                  provider,
                  stepRole(step.id, provider.id),
                ),
              );
              let stepPacket: ContextPacket = await currentContext(
                step.id === TESTER_STEP_ID
                  ? {
                      writes: step.writes ?? [],
                      exportOnly: provider.kind !== "local",
                    }
                  : undefined,
                frozen,
              );
              const supplied = new SuppliedLines();
              const shown = new SuppliedLines();
              let patchFeedback = "";
              let repeatedRequests = 0;
              let repeatedReads = 0;
              let unexportablePatches = 0;
              let unusableOutputs = 0;
              let mutationRoundsLeft =
                step.id === TESTER_STEP_ID
                  ? (this.config.policy.mutationRounds ?? 0)
                  : 0;
              // Tests the tester wrote earlier in this plan, which implementing
              // steps must make pass and may not change.
              const testsWritten =
                step.id === TESTER_STEP_ID ? [] : testerWrittenFiles();
              // A cloud worker is told only of the tests it may request: the
              // others' names were chosen by a tester that may have seen
              // private context, and requesting them is refused.
              const testsListed =
                provider.kind === "local"
                  ? testsWritten
                  : testsWritten.filter((file) =>
                      isAllowedPath(file, this.config.policy, true),
                    );
              for (let turn = 0; turn < this.config.policy.maxTurns; turn++) {
                await this.refresh();
                if (hash(this.config.policy) !== run.plan.policyHash)
                  throw new DagRunStop("Policy changed during DAG execution");
                const stepFeedback = [patchFeedback, readNotice(patchFeedback)]
                  .filter(Boolean)
                  .join("\n\n");
                const stepInput: WorkerInput = {
                  provider,
                  policy: this.config.policy,
                  context: stepPacket,
                  objective: testsListed.length
                    ? `${step.objective}\n\nThe tester has written tests for the acceptance criteria in ${testsListed.join(", ")}. Request them, and make them pass without changing them.`
                    : step.objective,
                  acceptance: run.plan.acceptance,
                  effort: step.effort,
                  ...(stepFeedback ? { feedback: stepFeedback } : {}),
                  signal: state.signal,
                };
                recordShown(shown, fitWorkerContext(stepInput).context);
                let result: WorkerResult;
                try {
                  result = await this.invokeWorker(
                    stepInput,
                    frozen,
                    run,
                    step.id,
                  );
                } catch (error) {
                  // Cut-off or malformed structured output goes back to the
                  // worker once in a row, within the turn budget.
                  if (
                    !(error instanceof StructuredOutputError) ||
                    ++unusableOutputs > 1
                  )
                    throw error;
                  run.usage = this.store.usage(run.plan.id);
                  save("running");
                  returned(step.id, error.reason);
                  patchFeedback = structuredOutputRetryFeedback(
                    error,
                    patchFeedback,
                  );
                  continue;
                }
                unusableOutputs = 0;
                run.usage = this.store.usage(run.plan.id);
                save("running");
                this.store.event(
                  run.id,
                  "worker.completed",
                  { model: result.model, usage: result.usage },
                  step.id,
                );
                await this.refresh();
                if (hash(this.config.policy) !== run.plan.policyHash)
                  throw new Error(
                    "Policy changed before DAG patch application",
                  );
                if (refuseRead(step.id, result.proposal, ++repeatedReads)) {
                  patchFeedback = READ_BUDGET_REFUSAL;
                  continue;
                }
                repeatedReads = 0;
                // Once the read budget is spent, a request with changes is a
                // proposal and its requests go unanswered.
                if (result.proposal.requests.length && readTurns < readBudget) {
                  countRead(step.id, result.proposal);
                  try {
                    stepPacket = await requestedSourcePacket({
                      workspace: frozen,
                      input: stepInput,
                      requests: result.proposal.requests,
                      snapshotId: stepPacket.snapshotId,
                      supplied,
                      worker: "DAG worker",
                      routedBudget: run.plan.routing?.contextBudgetTokens,
                    });
                    patchFeedback = "";
                    repeatedRequests = 0;
                    unexportablePatches = 0;
                    continue;
                  } catch (error) {
                    // A repeated or unexportable request with changes is a
                    // proposal; a bare one is told so once before it stops the
                    // step.
                    const refused = refusedRequest(error);
                    if (!refused) throw error;
                    if (!result.proposal.changes.length) {
                      if (++repeatedRequests > 1) throw error;
                      returned(step.id, refused.reason);
                      patchFeedback = refused.feedback;
                      continue;
                    }
                  }
                }
                {
                  // Before anything reads the files it names (below, or
                  // prepareProposal): see assertExportablePatch.
                  const unexportable = await this.unexportablePatch(
                    frozen,
                    result.proposal,
                    provider,
                    ++unexportablePatches,
                  );
                  if (unexportable) {
                    returned(step.id, "not-exportable");
                    patchFeedback = unexportable;
                    continue;
                  }
                  unexportablePatches = 0;
                  const unseen = await unseenPatchLocation(
                    frozen,
                    result.proposal,
                    shown,
                    this.config.policy,
                  );
                  // A step limited to some files (a tester writes only tests)
                  // gets its out-of-scope edits back as feedback.
                  const outside = outsideWriteScope(step, result.proposal);
                  if (outside.length) {
                    returned(step.id, "outside-write-scope");
                    patchFeedback = writeScopeFeedback(step, outside);
                    continue;
                  }
                  const testerFeedback = testFirstFeedback(
                    step,
                    result.proposal,
                    testsWritten,
                  );
                  if (testerFeedback) {
                    returned(step.id, "test-first");
                    patchFeedback = testerFeedback;
                    continue;
                  }
                  if (!unseen) {
                    // A patch that cannot apply goes back to the worker, as in
                    // single-step runs, instead of failing the whole plan.
                    let staged: Awaited<ReturnType<typeof prepareProposal>>;
                    try {
                      staged = await prepareProposal(
                        frozen,
                        result.proposal,
                        this.config.policy,
                      );
                    } catch (error) {
                      const returnedPatch = patchErrorFeedback(
                        errorMessage(error),
                        step.id,
                      );
                      if (!returnedPatch) throw error;
                      returned(step.id, returnedPatch.reason);
                      patchFeedback = patchFeedbackFor(
                        returnedPatch.feedback +
                          (returnedPatch.reason === "missing-file"
                            ? await similarFilesNote(
                                frozen,
                                errorMessage(error),
                                provider,
                                this.config.policy,
                              )
                            : ""),
                        result.proposal,
                        provider,
                        this.config.policy,
                      );
                      continue;
                    }
                    // Mutation analysis (policy.mutationRounds): surviving
                    // mutants send the tester's tests back for another round.
                    if (step.id === TESTER_STEP_ID && mutationRoundsLeft > 0) {
                      const round =
                        (this.config.policy.mutationRounds ?? 0) -
                        mutationRoundsLeft +
                        1;
                      // Another round needs a model call within maxTurns; a
                      // skipped round is not counted as used.
                      if (turn + 1 >= this.config.policy.maxTurns) {
                        this.store.event(
                          run.id,
                          "mutation.analyzed",
                          { round, status: "turn-budget" },
                          step.id,
                        );
                        return result;
                      }
                      mutationRoundsLeft--;
                      let feedback: string | undefined;
                      try {
                        feedback = await this.mutationRound({
                          run,
                          stepId: step.id,
                          round,
                          workspace: frozen,
                          staged,
                          targets: testerTargets,
                          snapshotHash: state.snapshotHash,
                          signal: state.signal,
                          withState,
                        });
                      } catch (error) {
                        if (state.signal?.aborted) throw error;
                        // Advisory: a failed analysis never fails the step.
                        // No error text, which could quote source.
                        this.store.event(
                          run.id,
                          "mutation.analyzed",
                          { round, status: "error" },
                          step.id,
                        );
                        return result;
                      }
                      if (feedback) {
                        returned(step.id, "mutation-survivors");
                        patchFeedback = feedback;
                        continue;
                      }
                    }
                    return result;
                  }
                  returned(step.id, "unseen-or-ambiguous-edit");
                  patchFeedback = patchFeedbackFor(
                    unseen,
                    result.proposal,
                    provider,
                    this.config.policy,
                  );
                  continue;
                }
              }
              throw new Error(
                "DAG worker exhausted its context-request turn budget",
              );
            }),
        });
        if (await verify("dag")) singleSteps = [];
        else {
          // Iterate like a single-step run: a repair worker gets the combined
          // result and the failure feedback, within the remaining attempts.
          const worker = run.plan.steps.find(
            (step) =>
              step.kind === "worker" &&
              step.providerId &&
              step.id !== TESTER_STEP_ID,
          );
          if (!worker || this.config.policy.maxAttempts < 2)
            throw new Error(
              securityFeedback
                ? `Security scan found ${securityFindings} finding(s) not in the reviewed baseline in the combined result; inspect them and create a repair plan`
                : reviewFeedback
                  ? "Code review requested changes on the combined result; inspect the review and create a repair plan"
                  : "DAG checks failed; inspect retained per-step evidence and create a repair plan",
            );
          // The implementer repairs first: the tester's tests are the
          // criteria. If it disputes one of those tests by proposing no
          // change, the next attempt goes to the tester (see below).
          testerRepairPlan = run.plan.steps.find(
            (step) => step.id === TESTER_STEP_ID,
          );
          repairedByTester = false;
          implementerRepair = {
            id: DAG_REPAIR_STEP,
            kind: "worker",
            objective: [
              "Repair the combined result of this plan so every required check passes, keeping the work its steps completed.",
              "First decide from the failure whether the code or a test is wrong: fix the code when it misses an acceptance criterion; fix a test's expectation only when the test is wrong and the tester did not write it.",
              ...(testerRepairPlan
                ? [
                    "If a test the tester wrote is itself wrong, propose no changes and explain exactly why in your summary; the tester will review it.",
                  ]
                : []),
              `The plan's objective: ${run.plan.objective}`,
            ].join(" "),
            dependsOn: [],
            providerId: worker.providerId,
            ...(worker.effort ? { effort: worker.effort } : {}),
            // Repair keeps the selected implementer's authority, including
            // exclusions; it does not inherit other steps' write scopes.
            ...(worker.writes ? { writes: [...worker.writes] } : {}),
          };
          singleSteps = [{ ...implementerRepair }];
          firstAttempt = 2;
          this.store.event(
            run.id,
            "dag.repair_started",
            { providerId: singleSteps[0]!.providerId },
            DAG_REPAIR_STEP,
          );
        }
      }
      for (const step of singleSteps) {
        verified = false;
        // A resumed step whose retained patch has failed its checks.
        let resumedFailure = false;
        // An acknowledged recovery checks the retained patch first. It never
        // reapplies the original exact-substring patch to an already edited file.
        if (
          resuming &&
          priorEvents.some(
            (event) =>
              event.type === "publication.started" ||
              ((event.type === "patch.applied" ||
                event.type === "solution.cache_hit") &&
                event.stepId === step.id),
          )
        ) {
          // A resumed plan reaches its repair only after verify("dag") found
          // the unchanged workspace wanting; checking the retained repair
          // again would repeat the checks and a paid review of that snapshot.
          const justChecked =
            step.id === DAG_REPAIR_STEP &&
            checkedHash !== undefined &&
            checkedHash ===
              (await workspaceFingerprint(workspace, this.config.policy));
          // Only the last verification event can supply a complete failure:
          // a later start without a completion must be checked again.
          const lastVerification = priorEvents.findLast(
            (event) =>
              event.stepId === step.id &&
              (event.type === "verification.started" ||
                event.type === "verification.completed"),
          );
          const checks = lastVerification?.data.checks as
            VerificationResult[] | undefined;
          const reuseFailure =
            !justChecked &&
            lastVerification?.type === "verification.completed" &&
            Array.isArray(checks) &&
            checks.length === run.plan.verification.length &&
            checks.every(
              (check, index) =>
                check &&
                typeof check.code === "number" &&
                typeof check.stdout === "string" &&
                typeof check.stderr === "string" &&
                Array.isArray(check.argv) &&
                check.argv.length ===
                  run.plan.verification[index]!.argv.length &&
                check.argv.every(
                  (arg, i) => arg === run.plan.verification[index]!.argv[i],
                ) &&
                check.code !== 125 &&
                !(
                  check.code === 78 &&
                  check.stderr.startsWith("[graph-verifier:setup-failed]")
                ),
            ) &&
            checks.some((check) => check.code !== 0) &&
            lastVerification.data.snapshotHash ===
              (await workspaceFingerprint(workspace, this.config.policy));
          if (reuseFailure && checks && lastVerification) {
            feedback = compactFailures(checks);
            checkFailure = failureSignature(checks);
            failedCheckLines = checks
              .filter((check) => check.code !== 0)
              .map((check) => `${check.argv.join(" ")} exited ${check.code}`);
            checkedHash = lastVerification.data.snapshotHash as string;
            verified = false;
            this.store.event(
              run.id,
              "verification.reused",
              { snapshotHash: checkedHash },
              step.id,
            );
          }
          if (!justChecked && !reuseFailure && (await verify(step.id))) {
            this.store.event(run.id, "step.reconciled", {}, step.id);
            continue;
          }
          resumedFailure = !justChecked;
        }
        let provider = (await this.providers()).find(
          (p) => p.id === step.providerId,
        );
        if (!provider)
          throw new Error("The planned provider is no longer configured");
        let stepPacket: ContextPacket =
          step.id === DAG_REPAIR_STEP ? await currentContext() : packet;
        // A repair starts from the combined result's failed verification,
        // and a reused solution's failed check counts as an attempt too: the
        // first retry is told so, and compares its failure with that one.
        let seeded = step.id === DAG_REPAIR_STEP || resumedFailure;
        const solutionInput = {
          key: `worker:${hash({ objective: step.objective, acceptance: run.plan.acceptance })}`,
          inputs: {
            provider: provider.id,
            model: provider.model,
            verification: run.plan.verification,
            ...(run.plan.verificationSelection
              ? { verificationSelection: run.plan.verificationSelection }
              : {}),
            policy: run.plan.policyHash,
            // A solution verified under a wider scope is not reused here.
            writes: step.writes ?? null,
          },
          snapshotId: run.plan.snapshotId,
        };
        const stored =
          resuming || step.id === DAG_REPAIR_STEP
            ? null
            : await this.context.getSolution(solutionInput);
        const storedProposal = stored
          ? proposalSchema.parse(JSON.parse(stored.value))
          : undefined;
        // The write scope applies to a cached proposal as to a worker's.
        const cached =
          storedProposal && !outsideWriteScope(step, storedProposal).length
            ? storedProposal
            : undefined;
        let reusableProposal: WorkerResult["proposal"] | undefined;
        if (cached) {
          await this.assertCurrentPlanVerification(run.plan);
          const proposal = cached;
          await applyWholePatch(
            workspace,
            proposal,
            this.config.policy,
            recordPatch(step.id),
          );
          this.store.event(
            run.id,
            "solution.cache_hit",
            {
              key: solutionInput.key,
              paths: proposal.changes.map((change) => change.path),
            },
            step.id,
          );
          if (await verify(step.id)) continue;
          seeded = true;
          stepPacket = await currentContext();
        }
        // The previous attempt's check failure and snapshot, so a retry
        // that repeats it is told so, and a third in a row stops the run.
        let previousFailure: string | null = seeded ? checkFailure : null;
        let previousCheckedHash = seeded ? checkedHash : undefined;
        let repeats = 0;
        let retryNotice =
          seeded && checkFailure
            ? retryNoticeFor({
                maxAttempts: this.config.policy.maxAttempts,
                repeated: false,
                unchanged: false,
              })
            : "";
        // The accepted lesson for the last failure, if the team has one;
        // a repair can meet a known failure before its first attempt.
        let lesson: Awaited<ReturnType<typeof lessonFor>> =
          seeded && checkFailure ? await lessonFor(checkFailure) : undefined;
        // The reviewer's decision on the last repeated failure, if any.
        let repeatGuidance:
          Awaited<ReturnType<typeof decideRepeat>> | undefined;
        for (
          let attempt = firstAttempt;
          attempt <= this.config.policy.maxAttempts;
          attempt++
        ) {
          if (signal.aborted) throw new Error("Run cancelled");
          await this.refresh();
          if (hash(this.config.policy) !== run.plan.policyHash)
            throw new Error(
              "Policy changed during execution; dispatch stopped",
            );
          // The tester gets one attempt at its own tests; if the checks
          // still fail, the implementer repairs the code.
          if (
            step.id === DAG_REPAIR_STEP &&
            repairedByTester &&
            attempt > firstAttempt &&
            implementerRepair
          ) {
            repairedByTester = false;
            testerRepairFiles = undefined;
            delete step.writes;
            Object.assign(step, implementerRepair);
            const implementer = (await this.providers()).find(
              (candidate) => candidate.id === step.providerId,
            );
            if (!implementer)
              throw new Error("The planned provider is no longer configured");
            provider = implementer;
            this.store.event(
              run.id,
              "dag.repair_handoff",
              { providerId: provider.id, role: "implementer" },
              step.id,
            );
          } else if (
            step.id === DAG_REPAIR_STEP &&
            !repairedByTester &&
            implementerDispute !== undefined &&
            testerRepairPlan &&
            attempt > firstAttempt
          ) {
            const own = testerWrittenFiles();
            const tester = (await this.providers()).find(
              (candidate) => candidate.id === testerRepairPlan!.providerId,
            );
            if (own.length && tester) {
              repairedByTester = true;
              // Only the files the tester wrote, never other tests.
              testerRepairFiles = own;
              delete step.writes;
              Object.assign(step, {
                providerId: tester.id,
                objective: [
                  `Act as the team's tester. The implementer believes a test you wrote (${own.join(", ")}) is wrong${
                    tester.kind === "local"
                      ? `: "${implementerDispute}"`
                      : "; recheck every expectation you wrote"
                  }.`,
                  "Check the expectations against the acceptance criteria and fix any that are wrong, keeping a test that proves every criterion. Change only those files; if your tests are right, propose no changes and explain why.",
                  `The plan's objective: ${run.plan.objective}`,
                ].join(" "),
              });
              delete step.effort;
              provider = tester;
              this.store.event(
                run.id,
                "dag.repair_handoff",
                { providerId: provider.id, role: "tester" },
                step.id,
              );
            }
            implementerDispute = undefined;
          }
          assertProvider(provider, this.config.policy, step.effort);
          // Before every attempt's dispatch, after the step's provider was
          // found by ID, a repair handed to the implementer or tester, or an
          // escalation: any of them may have been redefined since start().
          assertOnPlanSide(
            run.plan,
            provider,
            repairedByTester
              ? `the tester (${provider.id})`
              : stepRole(step.id, provider.id),
          );
          save("running");
          this.store.event(
            run.id,
            "attempt.started",
            { attempt, providerId: provider.id },
            step.id,
          );
          let proposalApplied = false;
          const supplied = new SuppliedLines();
          const shown = new SuppliedLines();
          let patchFeedback = "";
          let repeatedRequests = 0;
          let repeatedReads = 0;
          let unexportablePatches = 0;
          let unusableOutputs = 0;
          for (let turn = 0; turn < this.config.policy.maxTurns; turn++) {
            await this.refresh();
            if (hash(this.config.policy) !== run.plan.policyHash)
              throw new Error("Policy changed during execution");
            const estimate = estimateRequestCost(
              provider,
              this.config.policy.maxContextTokens,
              this.config.policy.maxOutputTokens,
            );
            if (
              this.config.policy.maxCostUsd !== null &&
              (estimate === null ||
                run.usage.costUsd === null ||
                run.usage.costUsd + estimate > this.config.policy.maxCostUsd)
            )
              throw new Error(
                "The next call exceeds the configured estimated cost budget",
              );
            const dispatched = {
              provider: provider.id,
              kind: provider.kind,
              model: provider.model,
              effort: step.effort ?? null,
              attempt,
              turn,
              contextItems: stepPacket.items.length,
            };
            // Test logs may quote private source even when they contain no key-like
            // strings. They stay local; remote workers get only a generic failure.
            // Re-checked every turn for a cloud worker, so a revoked
            // authorization or a narrowed policy takes effect at once.
            const lessonShown =
              lesson &&
              (provider.kind === "local" ||
                (await lessonExportable(lesson.memoryId)));
            // Recorded once per attempt, when the retry is about to receive
            // it, so a lesson found after the last attempt is not counted.
            if (lesson && lessonShown && turn === 0)
              this.store.event(
                run.id,
                "lesson.applied",
                { memoryId: lesson.memoryId, attempt },
                step.id,
              );
            const workerFeedback = [
              // Fixed sentences only, so every worker may receive it.
              retryNotice,
              // A lesson reaches a cloud worker only once its exact text is
              // authorized for export, like mandatory memory.
              lesson &&
                lessonShown &&
                `A lesson the team accepted for this failure: ${lesson.text}`,
              repeatGuidance &&
                `The reviewer's decision after the repeated failure: ${
                  repeatGuidance.decision === "narrow_scope"
                    ? "narrow the scope"
                    : "change approach"
                }. ${
                  provider.kind === "local" || repeatGuidance.exportable
                    ? repeatGuidance.guidance
                    : "Request the exportable source you need to act on it."
                }`,
              provider.kind === "local"
                ? feedback
                : feedback
                  ? "Required verification failed. Request explicitly exportable source to investigate."
                  : "",
              patchFeedback,
              readNotice(patchFeedback),
              reviewFeedback &&
                (provider.kind === "local" || reviewFeedbackExportable
                  ? reviewFeedback
                  : "Code review requested changes. Request the exportable source you need and address them."),
              securityFeedback &&
                (provider.kind === "local" || securityFeedbackExportable
                  ? securityFeedback
                  : "The security scan found new findings in files you may not receive. Request the exportable source you need and fix them."),
            ]
              .filter(Boolean)
              .join("\n\n");
            const input: WorkerInput = {
              provider,
              policy: this.config.policy,
              context: stepPacket,
              objective: step.objective,
              acceptance: run.plan.acceptance,
              effort: step.effort,
              feedback: workerFeedback,
              signal,
            };
            recordShown(shown, fitWorkerContext(input).context);
            let result: WorkerResult;
            try {
              result = await this.invokeWorker(
                input,
                workspace,
                run,
                step.id,
                () =>
                  this.store.event(
                    run.id,
                    "worker.dispatched",
                    dispatched,
                    step.id,
                  ),
              );
            } catch (error) {
              // Cut-off or malformed structured output goes back to the
              // worker once in a row, within the turn budget.
              if (
                !(error instanceof StructuredOutputError) ||
                ++unusableOutputs > 1
              )
                throw error;
              run.usage = this.store.usage(run.plan.id);
              save("running");
              returned(step.id, error.reason);
              patchFeedback = structuredOutputRetryFeedback(
                error,
                patchFeedback,
              );
              continue;
            }
            unusableOutputs = 0;
            run.usage = this.store.usage(run.plan.id);
            save("running");
            this.store.event(
              run.id,
              "worker.completed",
              {
                usage: result.usage,
                model: result.model,
                summary: result.proposal.summary,
              },
              step.id,
            );
            if (signal.aborted) throw new Error("Run cancelled");
            await this.refresh();
            if (hash(this.config.policy) !== run.plan.policyHash)
              throw new Error("Policy changed before patch application");
            if (refuseRead(step.id, result.proposal, ++repeatedReads)) {
              patchFeedback = READ_BUDGET_REFUSAL;
              continue;
            }
            repeatedReads = 0;
            // Once the read budget is spent, a request with changes is a
            // proposal and its requests go unanswered.
            if (result.proposal.requests.length && readTurns < readBudget) {
              countRead(step.id, result.proposal);
              try {
                stepPacket = await requestedSourcePacket({
                  workspace,
                  input,
                  requests: result.proposal.requests,
                  snapshotId: run.plan.snapshotId,
                  supplied,
                  worker: "Worker",
                  routedBudget: run.plan.routing?.contextBudgetTokens,
                });
                patchFeedback = "";
                repeatedRequests = 0;
                unexportablePatches = 0;
                continue;
              } catch (error) {
                const refused = refusedRequest(error);
                if (!refused) throw error;
                if (!result.proposal.changes.length) {
                  if (++repeatedRequests > 1) throw error;
                  returned(step.id, refused.reason);
                  patchFeedback = refused.feedback;
                  continue;
                }
              }
            }
            // Before anything reads the files it names (below, or when the
            // patch is prepared): see assertExportablePatch.
            const unexportable = await this.unexportablePatch(
              workspace,
              result.proposal,
              provider,
              ++unexportablePatches,
            );
            if (unexportable) {
              returned(step.id, "not-exportable");
              patchFeedback = unexportable;
              continue;
            }
            unexportablePatches = 0;
            const unseen = await unseenPatchLocation(
              workspace,
              result.proposal,
              shown,
              this.config.policy,
            );
            // A step limited to some files never applies an edit outside them.
            const exact =
              repairedByTester && testerRepairFiles
                ? { [step.id]: testerRepairFiles }
                : undefined;
            const outside = outsideWriteScope(step, result.proposal, exact);
            if (outside.length) {
              returned(step.id, "outside-write-scope");
              patchFeedback = writeScopeFeedback(step, outside, exact);
              continue;
            }
            // A repair must fix the implementation, never weaken the tests
            // the tester wrote for the acceptance criteria.
            if (step.id === DAG_REPAIR_STEP && !repairedByTester) {
              // Case-insensitive: macOS and Windows file systems treat
              // First.test.js and first.test.js as one file.
              const testerFiles = new Set(
                testerWrittenFiles().map((file) => file.toLowerCase()),
              );
              const touched = [
                ...new Set(
                  result.proposal.changes
                    .map((change) => change.path)
                    .filter((file) => testerFiles.has(file.toLowerCase())),
                ),
              ];
              if (touched.length) {
                returned(step.id, "tester-files");
                patchFeedback = `The tester wrote ${touched.join(", ")} to prove the acceptance criteria. Do not change those tests; fix the implementation so they pass.`;
                continue;
              }
            }
            if (unseen) {
              returned(step.id, "unseen-or-ambiguous-edit");
              patchFeedback = patchFeedbackFor(
                unseen,
                result.proposal,
                provider,
                this.config.policy,
              );
              continue;
            }
            let changed: string[];
            try {
              // A repair patch keeps a DAG step's crash discipline (a pending
              // marker, rollback on failure) and moves the checkpoint with
              // it, so a resume passes the checkpoint's workspace check.
              changed =
                step.id === DAG_REPAIR_STEP && dagCheckpoint
                  ? (
                      await applyRepair({
                        workspace,
                        policy: this.config.policy,
                        checkpoint: dagCheckpoint,
                        proposal: result.proposal,
                        saveCheckpoint: saveDagCheckpoint,
                        onEvent: recordDagEvent,
                      })
                    ).paths
                  : await applyWholePatch(
                      workspace,
                      result.proposal,
                      this.config.policy,
                      recordPatch(step.id),
                    );
            } catch (error) {
              // A patch that could not be rolled back needs reconciliation.
              if (error instanceof DagReconciliationError) throw error;
              const message = errorMessage(error);
              const returnedPatch = patchErrorFeedback(message, step.id);
              if (!returnedPatch) throw error;
              returned(step.id, returnedPatch.reason);
              patchFeedback = patchFeedbackFor(
                returnedPatch.feedback +
                  (returnedPatch.reason === "missing-file"
                    ? await similarFilesNote(
                        workspace,
                        message,
                        provider,
                        this.config.policy,
                      )
                    : ""),
                result.proposal,
                provider,
                this.config.policy,
              );
              continue;
            }
            reusableProposal =
              attempt === 1 && !cached && !resuming
                ? result.proposal
                : undefined;
            this.store.event(
              run.id,
              "patch.applied",
              { paths: changed },
              step.id,
            );
            // An implementer repair that changes nothing disputes the
            // tester's tests; the tester answers on the next attempt.
            if (
              step.id === DAG_REPAIR_STEP &&
              !repairedByTester &&
              testerRepairPlan &&
              !changed.length
            ) {
              implementerDispute = redact(result.proposal.summary).slice(
                0,
                1500,
              );
              unresolvedDispute = implementerDispute;
              this.store.event(
                run.id,
                "dag.repair_dispute",
                { summary: implementerDispute },
                step.id,
              );
            } else if (repairedByTester && changed.length)
              unresolvedDispute = undefined;
            proposalApplied = true;
            break;
          }
          if (!proposalApplied)
            throw new Error("Worker exhausted its turn budget without a patch");
          if (await verify(step.id)) {
            if (reusableProposal) {
              try {
                await this.context.putSolution({
                  ...solutionInput,
                  value: JSON.stringify(reusableProposal),
                  sources: originalPacket.items.flatMap((item) =>
                    item.source ? [item.source] : [],
                  ),
                });
              } catch (error) {
                this.store.event(run.id, "solution.capture_failed", {
                  error: errorMessage(error),
                });
              }
            }
            break;
          }
          // An implementer disputing the tester's test proposes no change on
          // purpose, and the tester then answers; their unchanged failures
          // are the dispute flow, settled by a person, never a repeat.
          const disputeFlow =
            step.id === DAG_REPAIR_STEP &&
            testerRepairPlan !== undefined &&
            (implementerDispute !== undefined || repairedByTester);
          if (checkFailure) {
            const repeated = !disputeFlow && checkFailure === previousFailure;
            const unchanged =
              !disputeFlow &&
              checkedHash !== undefined &&
              checkedHash === previousCheckedHash;
            repeats = repeated ? repeats + 1 : 0;
            if (repeated)
              this.store.event(
                run.id,
                "attempt.repeated_failure",
                { attempt, signature: checkFailure, repeats, unchanged },
                step.id,
              );
            if (repeats >= 2) {
              await proposeLesson(
                step.id,
                step.objective,
                checkFailure,
                "on three attempts in a row",
              );
              throw new Error(
                "Required checks failed the same way on three attempts in a row; the run stopped instead of retrying the same approach. Read the failure, then change the plan or the code before resuming",
              );
            }
            // A decision needs an attempt left to act on it.
            repeatGuidance =
              repeated &&
              repeats === 1 &&
              attempt < this.config.policy.maxAttempts
                ? await decideRepeat(step.id, step.objective, attempt)
                : undefined;
            if (repeatGuidance?.decision === "blocked") {
              await proposeLesson(
                step.id,
                step.objective,
                checkFailure,
                "on two attempts in a row and the reviewer judged the run blocked",
                repeatGuidance.guidance,
              );
              throw new Error(
                "Required checks failed the same way on two attempts in a row, and the reviewer judged the run blocked; a person should decide how to proceed",
              );
            }
            lesson = await lessonFor(checkFailure);
            retryNotice = retryNoticeFor({
              attempt,
              maxAttempts: this.config.policy.maxAttempts,
              repeated,
              unchanged,
            });
          } else {
            repeats = 0;
            retryNotice = "";
            repeatGuidance = undefined;
            lesson = undefined;
          }
          previousFailure = checkFailure;
          previousCheckedHash = checkedHash;
          save("running");
          const alternatives = (await this.providers()).filter((candidate) => {
            try {
              assertProvider(candidate, this.config.policy, step.effort);
              // A repair escalates only to providers the plan already uses,
              // and a cloud-backed client's plan only to its own side of the
              // export boundary: a local model could otherwise read private
              // files for a cloud plan, or a cloud model receive what a
              // local plan's step copied under an exported path.
              return (
                candidate.id !== provider!.id &&
                // An identity-reviewed plan never discovers a new installed
                // fallback after approval, even when its current file is pinned.
                (!(
                  this.config.policy.requireInstalledWorkerIdentity ||
                  run.plan.installedWorkers !== undefined ||
                  candidate.installedIdentity
                ) ||
                  !isInstalledProvider(candidate) ||
                  run.plan.installedWorkers?.some(
                    (binding) =>
                      binding.providerId === candidate.id &&
                      binding.providerProfileSha256 ===
                        installedProviderProfileSha256(candidate),
                  )) &&
                (step.id !== DAG_REPAIR_STEP ||
                  run.plan.steps.some(
                    (planned) => planned.providerId === candidate.id,
                  )) &&
                onPlanSide(run.plan, candidate)
              );
            } catch {
              return false;
            }
          });
          const recovery = await controlRecovery({
            ...withState({
              attempt,
              verificationPassed: false,
              repeatedFailure: attempt > firstAttempt,
            }),
            attempt,
            maxAttempts: this.config.policy.maxAttempts,
            needsMoreContext: false,
            alternativeProviderAvailable: alternatives.length > 0,
            securityConcern: false,
            repeatedFailure: attempt > firstAttempt,
          });
          this.captureDecision(run, "recovery", recovery);
          if (recovery.action === "human" || recovery.action === "stop")
            throw new Error(
              securityFeedback
                ? `Security scan found ${securityFindings} finding(s) not in the reviewed baseline; recovery controller stopped for review`
                : reviewFeedback
                  ? "Code review requested changes; recovery controller stopped for review"
                  : unresolvedDispute
                    ? `Required checks failed and the implementer disputes the tester's tests: ${unresolvedDispute}; a person should decide`
                    : "Required checks failed; recovery controller stopped for review",
            );
          if (recovery.action === "escalate") provider = alternatives[0]!;
          stepPacket = await currentContext();
        }
        if (!verified)
          throw new Error(
            securityFeedback
              ? `Security scan found ${securityFindings} finding(s) not in the reviewed baseline after the allowed attempts; fix them, or have a person review them and update ${BASELINE_FILE}`
              : reviewFeedback
                ? "Code review still requested changes after the allowed attempts"
                : "Required checks failed after the allowed attempts",
          );
      }
      if (signal.aborted) throw new Error("Run cancelled");
      await this.refresh();
      if (hash(this.config.policy) !== run.plan.policyHash)
        throw new Error("Policy changed before publication");
      this.assertPlanVerification(run.plan);
      if (!verifiedHash)
        throw new Error(
          "No verified source snapshot is available for publication",
        );
      // NUL-separated, so a name needing quotes or holding a newline is exact.
      const changedPaths = [
        ...(
          await checkedGitRaw(workspace, [
            "diff",
            "--name-only",
            "-z",
            "--no-renames",
            baseCommit,
          ])
        ).split("\0"),
        ...(
          await checkedGitRaw(workspace, [
            "ls-files",
            "--others",
            "--exclude-standard",
            "-z",
          ])
        ).split("\0"),
      ].filter(Boolean);
      const sensitivePaths = changedPaths.some((file) =>
        /(?:^|\/)(?:auth\w*|security\w*|crypt\w*|permissions?\w*|polic(?:y|ies)|secrets?\w*|credentials?\w*)(?:[./_-]|$)/i.test(
          file,
        ),
      );
      // package.json cannot be protected, so a change to what it runs on
      // install or publish (scripts, bin) is flagged for security review.
      let manifestExecution = false;
      for (const file of changedPaths) {
        if (path.posix.basename(file).toLowerCase() !== "package.json")
          continue;
        const baseText = await checkedGit(workspace, [
          "show",
          `${baseCommit}:${file}`,
        ]).catch(() => null);
        const nowText = await readFile(
          path.join(workspace, file),
          "utf8",
        ).catch(() => null);
        if (manifestExecutionChanged(baseText, nowText)) {
          manifestExecution = true;
          break;
        }
      }
      const architecturePaths = changedPaths.some((file) =>
        /(?:^|\/)(?:migrations?|schema|infrastructure|infra)(?:[./_-]|$)/i.test(
          file,
        ),
      );
      if (sensitivePaths || manifestExecution)
        scope.review = scope.review.includes("architecture")
          ? "security-and-architecture"
          : "security";
      if (architecturePaths)
        scope.review = scope.review.includes("security")
          ? "security-and-architecture"
          : "architecture";
      // Acceptance belongs to a succeeded run, so the record carries it only
      // once publication has succeeded.
      const acceptance: NonNullable<RunRecord["completion"]> = {
        automatedChecksPassed: verified,
        humanAcceptance: "pending",
        reviewScope: scope.review,
      };
      this.store.event(run.id, "acceptance.pending_review", {
        automatedChecksPassed: verified,
        reviewScope: scope.review,
        note: "Passing configured checks does not establish arbitrary prose acceptance criteria or authorize a merge.",
      });
      // A project that keeps a reviewed security baseline gates every run on
      // it: the verified result may not add findings the team has not seen.
      if (securityBaseline) {
        if (securityPassedHash !== verifiedHash) {
          const outcome = await securityGate();
          if (!outcome.passed)
            throw new Error(
              `Security scan found ${outcome.count} finding(s) not in the reviewed baseline; fix them, or have a person review them and update ${BASELINE_FILE}`,
            );
        }
      } else if (scope.review.includes("security"))
        this.store.event(run.id, "security.scan_recommended", {
          reason:
            "This change needs security review and the project keeps no reviewed security baseline; run graph-engine security-scan",
        });
      const completion = await controlCompletion({
        ...withState({
          verificationPassed: true,
          securityReview: scope.review.includes("security"),
          architectureReview: scope.review.includes("architecture"),
        }),
        acceptanceSatisfied: false,
        requiredTestsPassed: verified,
        requiredReviewsPassed: false,
        completionScope: "automated-run",
        policyValid: true,
      });
      this.captureDecision(run, "completion", completion);
      if (completion.action !== "complete")
        throw new Error(
          "Automated checks passed; additional review is required before completing this managed run",
        );
      await this.assertCurrentPlanVerification(run.plan);
      await this.assertPublicationAuthorized(run);
      this.store.event(run.id, "publication.started", {
        mode: run.plan.publication,
        snapshotHash: verifiedHash,
      });
      publishing = true;
      Object.assign(
        run,
        await publishRun(this.root, run, this.config, verifiedHash, signal),
      );
      this.store.event(run.id, "publication.completed", {
        commit: run.commit ?? null,
        pullRequest: run.pullRequest ?? null,
      });
      publishing = false;
      // Memory capture awaits a decision provider, so it finishes before the
      // run is saved as succeeded: a person's decision can be recorded only
      // on a succeeded run, and no later save of this record may revert it.
      // Capturing its decision saves the run, still verifying, so the
      // pending acceptance is set only with the succeeded status: a process
      // that dies here leaves a run that needs reconciliation and awaits no
      // acceptance.
      try {
        const memory = await controlMemoryWrite({
          ...withState({ completed: true, committed: Boolean(run.commit) }),
          durable: Boolean(run.commit),
          requiredAuditRecord: false,
        });
        this.captureDecision(run, "memory", memory);
        if (memory.action === "propose")
          await this.context.createMemory({
            kind: "observation",
            text: `Completed task: ${run.plan.objective}. Required automated checks passed. Run ${run.id}${run.commit ? `, commit ${run.commit}` : ""}. Acceptance still receives human PR review.`,
          });
      } catch (error) {
        this.store.event(run.id, "memory.capture_failed", {
          error: errorMessage(error),
        });
      }
      run.completion = acceptance;
      run.status = "succeeded";
      run.updatedAt = now();
      this.store.completeRun(run);
    } catch (error) {
      run.usage = this.store.usage(run.plan.id);
      run.error = redact(errorMessage(error));
      const stoppedBy = run.error;
      // Steps that did not depend on the failure were applied, but nothing was
      // verified: say so, and how a resume finishes the plan.
      if (dagIncomplete)
        run.error += ` ${dagIncomplete.applied} of ${dagIncomplete.total} steps applied, ${dagIncomplete.failed} failed and ${dagIncomplete.skipped} never started; the applied steps are not verified. Resuming with \`graph-engine resume RUN_ID --reconciled\` reruns the failed and skipped steps and then verifies the whole result.`;
      // Only a succeeded run awaits a person's acceptance.
      delete run.completion;
      // Publication may have committed, pushed or opened a PR before a
      // cancellation took effect, so that state outranks a plain cancel.
      run.status =
        publishing || error instanceof DagReconciliationError
          ? "needs_reconciliation"
          : signal.aborted
            ? "cancelled"
            : "failed";
      run.updatedAt = now();
      this.store.stopRun(run, stoppedBy);
    }
  }
  // The run store closes last: a command that Ctrl-C closes while it waits
  // on a run reads that run's record and events once the run has stopped.
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      for (const { controller } of this.active.values()) controller.abort();
      await Promise.allSettled([...this.active.values()].map((a) => a.promise));
      // Each handle is released even if an earlier one fails to close, so the
      // data folder can be moved or removed once close() settles.
      try {
        await this.context.close();
      } finally {
        this.store.close();
      }
    })());
  }
}
// Runs one DAG generation, turning an error tagged run-wide where it was
// thrown into a DagRunStop with the same message and the cause kept.
async function runWideAsStop<T>(generation: () => Promise<T>): Promise<T> {
  try {
    return await generation();
  } catch (error) {
    if (isRunWide(error) && !(error instanceof DagRunStop))
      throw new DagRunStop(errorMessage(error), { cause: error });
    throw error;
  }
}
const unfinished = (status: RunRecord["status"]) =>
  ["planned", "running", "verifying"].includes(status);
// The model roles a plan runs with, each marked by whether it runs locally:
// its worker steps, the tester's among them, with the providers their IDs
// name now, its non-worker steps, which always run locally, and the given
// reviewer. A provider no longer configured has no
// role here; a run refuses it when it reaches that step.
export function modelRoles(
  plan: ExecutionPlan,
  providers: ProviderConfig[],
  reviewerId: string | undefined,
): { role: string; local: boolean }[] {
  const roles: { role: string; local: boolean }[] = [];
  for (const step of plan.steps) {
    // Non-worker steps execute on this machine. In particular, a generator
    // may read files the export policy keeps from cloud models; treating an
    // unfamiliar non-worker kind as local fails closed.
    if (step.kind !== "worker") {
      roles.push({ role: `${step.kind} step ${step.id}`, local: true });
      continue;
    }
    const worker = providers.find(
      (candidate) => candidate.id === step.providerId,
    );
    if (worker)
      roles.push({
        role: stepRole(step.id, worker.id),
        local: worker.kind === "local",
      });
  }
  const reviewer = providers.find((provider) => provider.id === reviewerId);
  if (reviewer)
    roles.push({
      role: reviewerRole(reviewer.id),
      local: reviewer.kind === "local",
    });
  return roles;
}
// How a refusal names a model role and the provider it runs on.
function stepRole(stepId: string, providerId: string): string {
  return stepId === TESTER_STEP_ID
    ? `the tester (${providerId})`
    : `step ${stepId} (${providerId})`;
}
function reviewerRole(providerId: string): string {
  return `the reviewer (${providerId})`;
}
function movedRolesMessage(local: boolean, moved: string[]): string {
  return `A cloud-backed client created this plan with every model role ${local ? "running locally" : "on non-local providers"}, but ${moved.join(", ")} now ${moved.length === 1 ? "runs" : "run"} ${local ? "on a non-local provider" : "locally"}: a local model may read files the export policy keeps from cloud models and write them where a cloud model receives them. Configure the reviewer and providers the plan was created with again, or create a fresh plan.`;
}
// Whether a provider is on a cloud-backed client's plan's side of the
// export boundary; any provider is for a person's own plan.
function onPlanSide(plan: ExecutionPlan, provider: ProviderConfig): boolean {
  return (
    plan.exportSide === undefined ||
    (provider.kind === "local") === (plan.exportSide === "local")
  );
}
// Refuses a provider a run is about to send work to when it is on the other
// side of the export boundary from its cloud-backed client's plan. start()
// and resume() check every role first, but a run finds its reviewer and
// each step's provider by ID when it reaches them, so a reviewer changed
// or a provider ID redefined with provider-add while it runs would
// otherwise receive what its earlier steps wrote.
function assertOnPlanSide(
  plan: ExecutionPlan,
  provider: ProviderConfig,
  role: string,
): void {
  if (!onPlanSide(plan, provider))
    throw new Error(movedRolesMessage(plan.exportSide === "local", [role]));
}
// Files a proposal changes outside its step's declared write scope.
function outsideWriteScope(
  step: ExecutionStep,
  proposal: { changes: { path: string }[] },
  exact?: Record<string, string[]>,
): string[] {
  const scope = writeScope(step, exact);
  return scope
    ? [
        ...new Set(
          proposal.changes
            .map((change) => change.path)
            .filter((file) => !scope(file)),
        ),
      ]
    : [];
}
function writeScopeFeedback(
  step: ExecutionStep,
  outside: string[],
  exact?: Record<string, string[]>,
): string {
  const allowed = exact?.[step.id];
  return `This step may only write ${allowed ? `the files ${allowed.join(", ")}` : `files matching ${step.writes!.join(", ")}`}. Your proposal also changed ${outside.join(", ")}; propose only changes within that scope.`;
}
// Stack traces can fill the output; keep the first two frames of each so
// the error messages around them survive the size limit.
function collapseStackFrames(text: string): string {
  const frame = /^\s*(?:at |File "|\.\.\. \d+ more)/;
  const lines: string[] = [];
  let run = 0;
  for (const line of text.split("\n")) {
    if (frame.test(line)) {
      run++;
      if (run <= 2) lines.push(line);
      else if (run === 3) lines.push("    (more stack frames omitted)");
    } else {
      run = 0;
      lines.push(line);
    }
  }
  return lines.join("\n");
}

// Both streams: many build tools print errors on stdout and unrelated
// warnings on stderr, so either alone can hide the failure.
function compactFailures(checks: VerificationResult[]): string {
  return checks
    .filter((c) => c.code !== 0)
    .map((c) =>
      [
        `${c.argv.join(" ")} exited ${c.code}`,
        c.stdout.trim() &&
          `stdout:\n${redact(collapseStackFrames(c.stdout)).slice(-6000)}`,
        c.stderr.trim() &&
          `stderr:\n${redact(collapseStackFrames(c.stderr)).slice(-3000)}`,
      ]
        .filter(Boolean)
        .join("\n"),
    )
    .join("\n")
    .slice(-12000);
}

// A source request answered with feedback instead of evidence: one that
// added nothing new, or one naming paths this worker may not receive. Any
// other error is not the worker's to fix.
function refusedRequest(
  error: unknown,
): { reason: string; feedback: string } | undefined {
  if (error instanceof UnexportableRequestError)
    return {
      reason: "not-exportable",
      feedback: unexportableRequestFeedback(error.paths),
    };
  if (error instanceof RepeatedRequestError)
    return { reason: "no-new-evidence", feedback: REPEATED_REQUEST_FEEDBACK };
  return undefined;
}

// Test first: the tester only creates new test files, and writes at least
// one; implementing steps make those tests pass without changing them.
function testFirstFeedback(
  step: ExecutionStep,
  proposal: WorkerResult["proposal"],
  testsWritten: readonly string[],
): string | undefined {
  if (step.id === TESTER_STEP_ID) {
    if (!proposal.changes.length)
      return "Write at least one new test file that proves the acceptance criteria before anyone implements them.";
    // Editing a file this same proposal creates is still creating it.
    const created = new Set(
      proposal.changes
        .filter((change) => change.before === null)
        .map((change) => change.path.toLowerCase()),
    );
    const edits = proposal.changes
      .filter(
        (change) =>
          change.before !== null && !created.has(change.path.toLowerCase()),
      )
      .map((change) => change.path);
    return edits.length
      ? `As the tester, create new test files only; do not edit existing files (${[...new Set(edits)].join(", ")}). Put your tests in a new file.`
      : undefined;
  }
  const written = new Set(testsWritten.map((file) => file.toLowerCase()));
  const touched = [
    ...new Set(
      proposal.changes
        .map((change) => change.path)
        .filter((file) => written.has(file.toLowerCase())),
    ),
  ];
  return touched.length
    ? `The tester wrote ${touched.join(", ")} to prove the acceptance criteria. Do not change those tests; change the implementation so they pass.`
    : undefined;
}

// How applyWholePatch records a patch in the run's events.
interface PatchRecorder {
  // Before the first write: from here the patch's files count as the run's
  // (see runWrittenPaths), even if the process dies before it completes.
  applying(paths: string[]): RunEvent;
  // After a rollback that restored the pre-patch workspace.
  rolledBack(applying: RunEvent, paths: string[], error: string): void;
  // Every file the run has written so far, this patch's included once it
  // is recorded as applying.
  writtenPaths(): Promise<string[]>;
}

// Applies a single-step patch as a whole, as a DAG step's is: it is
// validated first, so a patch that cannot apply goes back to the worker with
// nothing written, and a write that fails partway (a full disk, say) is
// undone. A file left behind would be missing from the run's record, so
// review would skip it and publication would still commit it: the patch is
// recorded as applying before its first write, and only a rollback that
// brings the workspace back to its pre-patch fingerprint records it as
// rolled back. One that cannot needs reconciliation. As for a DAG step or a
// repair, a patch that leaves any file the run wrote outside the
// verification inventory (a new Git-ignored file, or a .gitignore that hides
// an earlier file) is rolled back too, so a resume regenerates it instead of
// failing on the same file again.
async function applyWholePatch(
  workspace: string,
  proposal: WorkerProposal,
  policy: ProjectPolicy,
  record: PatchRecorder,
): Promise<string[]> {
  await prepareProposal(workspace, proposal, policy);
  const paths = [...new Set(proposal.changes.map((change) => change.path))];
  if (!paths.length) return applyProposal(workspace, proposal, policy);
  const originals = await captureOriginals(workspace, paths, policy);
  const before = await workspaceFingerprint(workspace, policy);
  const applying = record.applying(paths);
  try {
    const changed = await applyProposal(workspace, proposal, policy);
    await assertVerificationPaths(
      workspace,
      [...(await record.writtenPaths()), ...paths],
      policy,
    );
    return changed;
  } catch (error) {
    try {
      await restoreOriginals(originals);
      if ((await workspaceFingerprint(workspace, policy)) !== before)
        throw new Error("the workspace does not match its pre-patch state", {
          cause: error,
        });
    } catch (restoreError) {
      throw new DagReconciliationError(
        `A patch failed while its files were written (${errorMessage(error)}) and could not be rolled back (${errorMessage(restoreError)}); inspect ${paths.join(", ")} in the retained workspace, then resume with reconciliation acknowledgement or create a new plan`,
        { cause: restoreError },
      );
    }
    record.rolledBack(applying, paths, errorMessage(error));
    throw new Error(
      `${errorMessage(error)} The patch was rolled back; the workspace is at its state before the patch.`,
      { cause: error },
    );
  }
}

// What a worker is told when its patch cannot apply, and the reason code
// recorded for it, or undefined for errors that are not the worker's to fix.
function patchErrorFeedback(
  message: string,
  stepId: string,
): { feedback: string; reason: string } | undefined {
  if (message.startsWith("Patch target does not exist"))
    return {
      feedback: `${message}. That file does not exist in the project. Create it (a change with before null) or fix the path.`,
      reason: "missing-file",
    };
  if (message.startsWith("Patch precondition failed"))
    return {
      feedback: `${message}. Include enough surrounding lines in before to match exactly once in the whole file.`,
      reason: "patch-did-not-match",
    };
  if (message.startsWith("Refusing to replace existing file"))
    return {
      // The tester may only create files, so it can only rename.
      feedback:
        stepId === TESTER_STEP_ID
          ? `${message}: that file already exists. Put your tests in a new file with a different name.`
          : `${message}: that file already exists. Request it first, then edit it with a before that matches its content, or create a file with a different name.`,
      reason: "file-exists",
    };
  if (message.startsWith("Verification configuration needs approval"))
    return {
      feedback:
        stepId === TESTER_STEP_ID
          ? `${message}. Test configuration and setup files are not yours to create; put your tests in new test files that run under the existing configuration.`
          : `${message}. Change the source under test instead, or ask for a person to approve the path.`,
      reason: "verification-config",
    };
  if (message.startsWith("Automation path needs approval"))
    return {
      feedback: `${message}. Do not create, change or delete hooks, CI workflows, agent instruction files or similar automation files; change the source under test instead.`,
      reason: "automation-path",
    };
  if (message.startsWith(PATH_ALIAS_ERROR))
    return {
      feedback: `${message}. Spell each file one way, and do not use one path as both a file and a directory in a patch.`,
      reason: "path-alias",
    };
  return undefined;
}
/**
 * What a retry after a check failure is told before the failure itself:
 * fixed sentences with no project data, so a cloud worker may receive them.
 */
function retryNoticeFor(input: {
  /** Absent for the verification a repair or reused solution starts from. */
  attempt?: number;
  maxAttempts: number;
  repeated: boolean;
  unchanged: boolean;
}): string {
  return [
    `${
      input.attempt === undefined
        ? "The previous attempt"
        : `Attempt ${input.attempt} of ${input.maxAttempts}`
    } failed its required checks. Do not resubmit the same change: find the cause in the failure and change your approach.`,
    input.repeated
      ? "The required checks failed exactly as they did on the previous attempt (the same checks failing the same way), so the last change did not reach the cause. Try a different approach instead of adjusting the same lines; if the cause lies outside the files you may change, say so in your summary."
      : "",
    input.unchanged
      ? "Your last change left the checked files exactly as before."
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}
