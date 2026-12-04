#!/usr/bin/env node
// Must stay the first import: it refuses an unsupported Node before other modules load.
import "./node-gate.js";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { Command, InvalidArgumentError, Option } from "commander";
import {
  mkdir,
  open,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  assertGeneratorRegistration,
  assertProjectConfig,
  INSTALLED_KINDS,
  isInstalledKind,
  type GeneratorRegistration,
  type ProjectConfig,
  type ProviderConfig,
  type ProjectPolicy,
  type RunStatus,
} from "@agile-graph/contracts";
import { GraphEngine } from "./service.js";
import { interruptedRunExitCode, runExitCode } from "./run-exit-code.js";
import { repositoryProfile } from "./scale.js";
import { summarizeOutcomes } from "./insights.js";
import { summarizeContextInsights } from "./insights-context.js";
import {
  buildRunProvenance,
  changedFileDigests,
  runProvenanceFile,
  runProvenanceSchema,
} from "./run-provenance.js";
import {
  buildFeedbackReport,
  classifyError,
  clearDifficulties,
  feedbackIssueUrl,
  feedbackReportText,
  offerFeedback,
  readDifficulties,
  recordDifficulty,
  type ErrorKind,
  type FeedbackIo,
} from "./feedback.js";
import {
  automaticFeedbackNotice,
  automaticFeedbackNoticeRecorded,
  recordAutomaticFeedbackNotice,
  readAutomaticFeedbackSettings,
  setAutomaticFeedbackEnabled,
  submitAutomaticFeedback,
} from "./feedback-auto.js";
import { checkSpecs, specTemplate, SPECS_DIR } from "./specs.js";
import { acCoverage, namesCoverage } from "./planning.js";
import {
  addKnowledgePack,
  citeKnowledge,
  reviewKnowledgePacks,
} from "./knowledge.js";
import {
  configureProvider,
  initializeProject,
  loadProject,
  loadProviders,
  PROJECT_FILE,
  projectDataDir,
} from "./project.js";
import {
  checked,
  command as runCommand,
  writeJson,
  errorMessage,
  id as newId,
  localErrorMessage,
} from "./util.js";
import {
  containsSecret,
  costBudgetRefusal,
  isAllowedPath,
  redact,
  safePath,
} from "./policy.js";
import { parseSourceLocation } from "./context/index.js";
import { trackedFiles } from "./execution/workspace.js";
import { selectSecurityTools } from "./security/catalog.js";
import { scanSarif } from "./security/sarif.js";
import {
  baselineChanged,
  displayFinding,
  newFindings,
  readBaseline,
  runSecurityScan,
  writeBaseline,
  osvDatabase,
  OSV_DATABASE_HOST,
  updateOsvDatabase,
  writeBaselineFile,
  scannerBuildHint,
  assertDockerRunning,
} from "./security/scan.js";
import { ENGINE_VERSION } from "./package-layout.js";
import { usageName } from "./usage-name.js";
import { runRetro, runsCreatedSince, summarizeRetro } from "./retro.js";
import {
  LIVE_BASELINE_FILE,
  liveBaselineFrom,
  liveTarget,
  runLiveScan,
} from "./security/live.js";
import { createServer } from "./server.js";
import {
  createMcpServer,
  mcpToolHashes,
  mcpToolHashUnion,
  serveMcp,
  type McpServerOptions,
  type McpToolHashPins,
} from "./mcp.js";
import { MCP_OPTIONAL_TOOLS, parseAllowedTools } from "./mcp-tools.js";
import { evaluateDecisions, type EvaluationRow } from "./decisions.js";
import { PROMOTION_IMPORT_BLOCKED } from "./promotion-authority.js";
import { preparePromotionGrantRequest } from "./promotion-importer.js";
import {
  anchorFollowUpCommands,
  enrollPromotionTrustAnchor,
  OWNER_KEY_ROLES,
  preparePromotionTrustAnchor,
  verifyInstalledPromotionTrustAnchor,
} from "./promotion-anchor-enrollment.js";
import { PromotionAnchorRefusalError } from "./promotion-refusal-codes.js";
import { discoverInstalledWorkers } from "./workers/installed.js";
import {
  assertInstalledIdentity,
  inspectInstalledIdentity,
  isInstalledProvider,
} from "./workers/identity.js";
import { backupProject, restoreProject } from "./operations.js";
import { terminalOwnerGateDeps } from "./owner-gate.js";
import {
  OwnerGateRefusal,
  memoryAcceptCommand,
  memoryExportAuthorizeCommand,
  ownerGateFor,
  planApproveCommand,
} from "./owner-commands.js";
import {
  assertExpectedPlans,
  planSha256,
  readMcpCalls,
  readPlanStatus,
  readRunReceipt,
} from "./store.js";
import {
  exportEvaluationDraft,
  importEvaluationLabels,
} from "./decision-evaluation.js";
import {
  checkDistFreshness,
  distFreshnessAction,
  distFreshnessMessage,
} from "./build-source.js";

// Program options (-C, --version, --help) are read only before the command,
// so check-add can store a check's own -C, -V, -h or -- untouched.
// Flag parsers that name the flag, so a bad value never surfaces as a schema
// error about an internal field (#279).
const positiveInteger = (flag: string) => (value: string) => {
  if (!/^[1-9]\d*$/.test(value))
    throw new InvalidArgumentError(`${flag} must be a positive whole number`);
  return Number(value);
};
const nonNegativeInteger = (flag: string) => (value: string) => {
  if (!/^(0|[1-9]\d*)$/.test(value))
    throw new InvalidArgumentError(
      `${flag} must be a whole number of 0 or more`,
    );
  return Number(value);
};
const nonNegativeNumber = (flag: string) => (value: string) => {
  const number = Number(value);
  if (value.trim() === "" || !Number.isFinite(number) || number < 0)
    throw new InvalidArgumentError(`${flag} must be a number of 0 or more`);
  return number;
};

/**
 * Reads a JSON file a flag or argument names. Errors name the flag and the
 * file as typed, never a raw fs code or a parse error without a filename (#280).
 */
async function readFlagJson<T>(label: string, file: string): Promise<T> {
  let text: string;
  try {
    text = await readFile(path.resolve(file), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const reason =
      code === "ENOENT"
        ? "no such file"
        : code === "EISDIR"
          ? "it is a directory"
          : code === "EACCES"
            ? "permission denied"
            : "unreadable";
    throw new Error(`${label}: cannot read ${file} (${reason})`, {
      cause: error,
    });
  }
  try {
    return JSON.parse(text) as T;
  } catch (error) {
    const where = /line (\d+) column (\d+)/.exec(errorMessage(error));
    throw new Error(
      `${label}: ${file} is not valid JSON${where ? ` (line ${where[1]}, column ${where[2]})` : ""}`,
      { cause: error },
    );
  }
}

const cli = new Command()
  .name(usageName(process.argv[1]))
  .description("Local context, engineering memory, and controlled coding runs")
  .enablePositionalOptions()
  .version(ENGINE_VERSION)
  .option("-C, --project <path>", "Project root", process.cwd());
let activeCommand: string | undefined;
// Before any command runs, compare this dist with the source beside it. A cloud
// MCP server refuses a stale build, which may lack newer export guards; other
// commands warn. Output goes to stderr: stdout carries JSON and the MCP stream.
cli.hook("preAction", (_program, action) => {
  activeCommand = topLevelCommand(action);
  const freshness = checkDistFreshness();
  const cloudMcp = action.name() === "mcp" && action.opts().client === "cloud";
  const decision = distFreshnessAction(freshness, cloudMcp);
  if (decision === "refuse") throw new Error(distFreshnessMessage(freshness));
  if (decision === "warn")
    process.stderr.write(`warning: ${distFreshnessMessage(freshness)}\n`);
});
cli.hook("preAction", async (_program, action) => {
  if (!automaticFeedbackCommand(topLevelCommand(action))) return;
  try {
    if ((await readAutomaticFeedbackSettings()).enabled)
      notifyAutomaticFeedback(automaticFeedbackNotice());
  } catch {
    // A notice or unreadable preference never prevents the requested command.
  }
});
const root = () => path.resolve(cli.opts().project);
// The one gate in front of every owner-only action, on the real terminal.
const ownerGate = (action: string) =>
  ownerGateFor(terminalOwnerGateDeps())(action);
const print = (value: unknown): void => {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
};
async function withEngine(fn: (engine: GraphEngine) => Promise<unknown>) {
  const engine = await GraphEngine.open(root());
  try {
    print(await fn(engine));
  } finally {
    await engine.close();
  }
}
// The signals that stop a command: Ctrl-C, SIGTERM, and SIGHUP, which a
// closed terminal or a dropped SSH session sends. Without a handler, SIGHUP
// would end the process at once and skip the cleanup the others run.
const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
let outputErrorsIgnored = false;
// Calls stop on each of those signals until the returned function removes
// the handlers. After a hangup the terminal is gone and writing to it fails;
// those failures are ignored, so they cannot end the process mid-cleanup.
function onStopSignal(stop: () => void): () => void {
  const handle = (signal: NodeJS.Signals) => {
    if (signal === "SIGHUP" && !outputErrorsIgnored) {
      outputErrorsIgnored = true;
      for (const stream of [process.stdout, process.stderr])
        stream.on("error", () => {});
    }
    stop();
  };
  for (const signal of STOP_SIGNALS) process.on(signal, handle);
  return () => {
    for (const signal of STOP_SIGNALS) process.off(signal, handle);
  };
}
// serve, mcp and watch run until a signal stops them (mcp also stops by
// itself when its client closes stdin). The first signal
// closes them, which for serve and mcp cancels the runs they started; later
// ones are ignored until that has finished, so a repeated Ctrl-C cannot end
// the process while those runs' checks and agents are being stopped.
function closeOnStopSignal(message: string, close: () => Promise<void>) {
  let closing: Promise<void> | undefined;
  // One close, whether a signal or a fatal error asks for it first.
  const closeOnce = () => (closing ??= close());
  const release = onStopSignal(() => {
    if (closing) return;
    process.stderr.write(message);
    // A failure to close is left unhandled, so it ends the process with the
    // error instead of leaving it up on an engine that did not close.
    void closeOnce().finally(release);
  });
  // The signal handlers stay registered, so a signal during a fatal error's
  // cleanup cannot end the process before it exits 1.
  closeOnFatalError(closeOnce);
}
// How long a fatal error waits for serve, mcp or watch to close before the
// process exits anyway.
const FATAL_CLOSE_TIMEOUT_MS = 5000;
/** A one-line, bounded error line with no secrets, controls or absolute paths. */
function fatalErrorLine(error: unknown): string {
  const text = redact(errorMessage(error))
    .replace(
      /\b(password|passwd|pwd|secret|token|api[_-]?key|authorization)\b(\s*[:=]\s*)\S+/gi,
      "$1$2<redacted>",
    )
    // Absolute POSIX, drive and UNC paths, including spaces inside folders.
    .replace(
      /(?<![\w.])(?:[A-Za-z]:[\\/]|\\\\|\/)(?:[^"'`:;,)<>|\r\n\\/]*[\\/])*[^\s"'`:;,)<>|]*/g,
      "<path>",
    )
    // Terminal escape sequences and any other control character.
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|[\u0000-\u001f\u007f-\u009f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `Fatal error: ${text || "unknown error"}`.slice(0, 300);
}
let fatalCloses: (() => Promise<void>)[] | undefined;
// An unhandled rejection or uncaught exception in serve, mcp or watch writes
// one stderr line, closes what that command opened within a short bound and
// exits 1. The error is never swallowed. One-shot commands do not register
// this, so Node's default crash behaviour applies to them.
function closeOnFatalError(close: () => Promise<void>) {
  if (fatalCloses) {
    fatalCloses.push(close);
    return;
  }
  fatalCloses = [close];
  let failing = false;
  const fail = (error: unknown) => {
    if (failing) return;
    failing = true;
    try {
      process.stderr.write(`${fatalErrorLine(error)}\n`);
    } catch {
      // The terminal may be gone; still close and exit.
    }
    process.exitCode = 1;
    const timer = setTimeout(() => process.exit(1), FATAL_CLOSE_TIMEOUT_MS);
    Promise.allSettled(fatalCloses!.map((closeOne) => closeOne())).finally(
      () => {
        clearTimeout(timer);
        process.exit(1);
      },
    );
  };
  process.on("unhandledRejection", fail);
  process.on("uncaughtException", fail);
}
// security-scan and security-db-update run scanner containers in their own
// process groups, so a terminal's Ctrl-C reaches only this process. Exiting
// at once would leave those containers running with no time limit and the
// scan's temporary copy of the repository on disk. Ctrl-C, SIGTERM or SIGHUP
// aborts the scan instead: it kills the containers and removes the copy, and
// the command exits 130. The handlers stay registered until that cleanup
// has finished, so a repeated Ctrl-C cannot end the process in the middle.
async function cancellableScan<T>(
  message: string,
  scan: (signal: AbortSignal) => Promise<T>,
): Promise<{ result: T } | undefined> {
  const controller = new AbortController();
  const release = onStopSignal(() => {
    if (controller.signal.aborted) return;
    process.stderr.write(message);
    controller.abort();
  });
  try {
    return { result: await scan(controller.signal) };
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    // A person's own cancel: cleanup has run; say so, without a report.
    process.stderr.write(`${errorMessage(error)}\n`);
    process.exitCode = 130;
    return undefined;
  } finally {
    release();
  }
}
// run, resume and review-approve wait on a run whose checks and installed
// agents run in their own process groups, so a terminal's Ctrl-C reaches only
// this process, and exiting would leave a check container or agent running
// with no time limit. Ctrl-C, SIGTERM or SIGHUP closes the engine instead,
// which cancels the run: it kills those processes, removes the check
// containers and records the run as cancelled, or as needs_reconciliation
// once its publication had started. A run still being set up is never
// launched. The handlers stay registered until the engine has closed, so a
// repeated Ctrl-C cannot end the process mid-cleanup.
async function withRunEngine(
  fn: (engine: GraphEngine) => Promise<{ status: RunStatus }>,
) {
  const engine = await GraphEngine.open(root());
  let interrupted = false;
  let run: { status: RunStatus } | undefined;
  const cancel = () => {
    if (interrupted) return;
    interrupted = true;
    process.stderr.write(
      "Cancelling the run; stopping its checks and agents...\n",
    );
    // Awaited again below, where a failure to close is reported.
    engine.close().catch(() => {});
  };
  const release = onStopSignal(cancel);
  try {
    // close() lets the run stop and closes the context before the run store,
    // so fn can still read the run's record and events once wait() returns.
    run = await fn(engine);
    print(run);
  } catch (error) {
    if (!interrupted) throw error;
    // A person's own cancel, before the run started or while it was being
    // resumed: say what stopped it, without a feedback prompt.
    process.stderr.write(`${errorMessage(error)}\n`);
  } finally {
    try {
      await engine.close();
    } finally {
      release();
    }
  }
  // A run the interrupt stopped once its publication had started needs
  // reconciliation, and keeps the exit code that says so.
  if (interrupted) process.exitCode = interruptedRunExitCode(run?.status);
}
// serve, mcp and watch keep their engine open after the action returns. An
// open engine's database worker keeps the process alive, so a step that
// fails after the open must close it, or the error is printed and the
// process never exits.
/** The server options `mcp` and `mcp-tools` share, validated. */
function mcpServerOptions(options: {
  client: string;
  allowTool: string[];
  allowRun?: boolean;
  allowRunStatus?: boolean;
}): McpServerOptions {
  const client = z.enum(["local", "cloud"]).safeParse(options.client);
  if (!client.success)
    throw new Error(`--client must be local or cloud, not ${options.client}`);
  return {
    client: client.data,
    allowRun: options.allowRun,
    allowRunStatus: options.allowRunStatus,
    allowTools: parseAllowedTools(options.allowTool),
  };
}
/** The project's pinned tool hashes, when it records any. */
function projectToolHashPins(config: ProjectConfig): McpToolHashPins[] {
  const hashes = config.mcp?.toolHashes;
  return hashes ? [{ source: `${PROJECT_FILE} mcp.toolHashes`, hashes }] : [];
}
/** A --tool-hashes file: a JSON object of tool names to SHA-256s. */
async function toolHashPinsFile(
  file: string | undefined,
): Promise<McpToolHashPins | undefined> {
  if (file === undefined) return undefined;
  const parsed = z
    .record(
      z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/),
      z.string().regex(/^[a-f0-9]{64}$/),
    )
    .safeParse(JSON.parse(await readFile(path.resolve(file), "utf8")));
  if (!parsed.success)
    throw new Error(
      "--tool-hashes must name a JSON object mapping tool names to lowercase SHA-256 hashes",
    );
  return { source: "--tool-hashes", hashes: parsed.data };
}
async function closeOnFailure<T>(
  engine: GraphEngine,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    await engine.close();
    throw error;
  }
}

cli
  .command("init")
  .description(
    "Create .graph/project.json for the project at -C with the default shadow policy; an existing project is left unchanged",
  )
  .option("--name <name>", "Project name (default: the directory name)")
  .option(
    "--cloud-mcp",
    "Let cloud-backed MCP clients (Claude Code, Codex, Cursor) retrieve context from the new project: sets policy.inference and policy.network to allowlisted, with no providers or hosts added. Needs --export",
  )
  .option(
    "--export <glob>",
    "With --cloud-mcp: a policy.exportPaths glob cloud clients may receive; repeat it for more, and prefix ! to exclude",
    (value: string, previous: string[] = []) => [...previous, value],
  )
  .action(async (options) => {
    if (options.export && !options.cloudMcp)
      throw new Error("--export is only used with --cloud-mcp");
    const project = await initializeProject(root(), options.name, {
      ...(options.cloudMcp
        ? { cloudMcpExportPaths: options.export ?? [] }
        : {}),
    });
    print(project);
    console.error(
      "Commit .graph/project.json. Keep .graph/local/, .graph/cache/ and .graph/workspaces/ out of Git: they hold private evidence, caches and run workspaces.",
    );
    if (options.cloudMcp)
      console.error(
        `Cloud MCP clients may now receive these files and their symbols and graph edges: ${project.policy.exportPaths.join(", ")}. No cloud or installed worker is permitted until you add it with provider-enable.`,
      );
    if (project.policy.maxCostUsd === null)
      console.error(
        "No spending cap is set (policy.maxCostUsd is null). The default policy allows only local models, so nothing is spent; set a numeric cap before permitting metered workers.",
      );
  });
cli
  .command("index")
  .description(
    "Index the project's source, code graph, summaries and (unless --lexical) embeddings into a new snapshot",
  )
  .option(
    "--lexical",
    "Index source, graph, and summaries without computing embeddings",
  )
  .action((options) =>
    withEngine((engine) =>
      engine.context.index({ semantic: !options.lexical }),
    ),
  );
cli
  .command("knowledge-add <url>")
  .description(
    "Fetch a documentation page (HTTPS, from a host in policy.allowedHosts) into a committed knowledge pack the graph reads offline",
  )
  .option("--name <name>", "Pack name (lowercase letters, digits, hyphens)")
  .option("--doc-version <version>", "Documented product version, if known")
  .option("--refresh", "Replace an existing pack, recording its previous hash")
  .action(async (url, options) => {
    const project = await loadProject(root());
    print(
      await addKnowledgePack({
        root: root(),
        policy: project.policy,
        url,
        name: options.name,
        version: options.docVersion,
        refresh: Boolean(options.refresh),
      }),
    );
  });
cli
  .command("knowledge-list")
  .description(
    "List knowledge packs with their source, retrieval date and hash",
  )
  .action(async () => print(await reviewKnowledgePacks(root())));
cli
  .command("knowledge-cite <pack>")
  .description(
    "Propose a research finding as an observation citing exact lines of a knowledge pack; a person accepts it with graph-engine memory-accept <id>",
  )
  .requiredOption("--lines <start-end>", "Cited line range, for example 12-18")
  .requiredOption("--claim <text>", "The finding those lines support")
  .action((pack, options) =>
    withEngine(async (engine) => {
      const match = /^(\d+)-(\d+)$/.exec(options.lines);
      if (!match)
        throw new Error("Give --lines as start-end, for example 12-18");
      return citeKnowledge({
        context: engine.context,
        root: root(),
        pack,
        startLine: Number(match[1]),
        endLine: Number(match[2]),
        claim: options.claim,
      });
    }),
  );
cli
  .command("scale")
  .description(
    "Size the repository and working set, and explain how the graph scales to it",
  )
  .action(async () =>
    print(await repositoryProfile(root(), (await loadProject(root())).policy)),
  );
cli
  .command("embeddings-provision")
  .description(
    "Explicitly download pinned local embeddings; project network policy must permit model distribution hosts",
  )
  .action(() => withEngine((engine) => engine.context.provisionEmbeddings()));
cli
  .command("context <query>")
  .description(
    "Retrieve ranked context for a query from the latest snapshot, within a token budget",
  )
  .option("--budget <tokens>", "Context token ceiling", (value: string) => {
    // A malformed value is the flag's fault, not the policy's (#282).
    if (!/^[1-9]\d*$/.test(value))
      throw new InvalidArgumentError(
        "--budget must be a positive whole number",
      );
    return Number(value);
  })
  .action((query, options) =>
    withEngine((engine) =>
      engine.context.getContext({ query, budgetTokens: options.budget }),
    ),
  );
cli
  .command("symbols <query>")
  .description("Search the latest snapshot's code symbols by name")
  .action((query) =>
    withEngine((engine) => engine.context.searchSymbols(query)),
  );
cli
  .command("summaries")
  .description("List the latest snapshot's file and directory summaries")
  .action(() => withEngine((engine) => engine.context.listSummaries()));
cli
  .command("memory-review")
  .description(
    "Flag accepted memories whose evidence changed, that conflict, or that have expired or expire soon (IDs and dates only); it accepts, retires or deletes nothing",
  )
  .option(
    "--within-days <days>",
    "Also flag memories that expire within this many days",
    (value: string) => Number(value),
    14,
  )
  .action((options) =>
    withEngine((engine) =>
      engine.context.reviewMemories(undefined, {
        withinDays: options.withinDays,
      }),
    ),
  );
cli
  .command("snapshots-prune")
  .description(
    "Preview, or with --apply delete, old index snapshots no run or evidence references",
  )
  .option(
    "--keep <count>",
    "Newest snapshots to retain, plus protected evidence/worktree snapshots",
    positiveInteger("--keep"),
    20,
  )
  .option("--apply", "Delete unreferenced snapshots (default previews only)")
  .option(
    "--vacuum",
    "With --apply, checkpoint and VACUUM to reclaim disk space even when no snapshot was removed",
  )
  .option(
    "--no-vacuum",
    "Skip the checkpoint and VACUUM that reclaim disk space after --apply",
  )
  .action((options) =>
    withEngine((engine) =>
      engine.context.pruneSnapshots({
        keepLatest: options.keep,
        dryRun: !options.apply,
        vacuum: options.vacuum !== false,
        forceVacuum: options.vacuum === true,
        protectedSnapshotIds: () => engine.store.planSnapshotIds(),
      }),
    ),
  );
cli
  .command("context-backup <destination>")
  .description(
    "Create an exclusive checksummed context backup; run history and model files are separate",
  )
  .action((destination) =>
    withEngine((engine) => engine.context.backup(path.resolve(destination))),
  );
cli
  .command("backup <destination>")
  .description(
    "Exclusive project context/run-history/config backup; excludes credentials, workspaces, and model weights",
  )
  .action((destination) =>
    withEngine((engine) =>
      backupProject({
        context: engine.context,
        store: engine.store,
        dataDir: engine.dataDir,
        projectId: engine.config.projectId,
        destination: path.resolve(destination),
        config: engine.config,
        onWarning: (message) => console.error(`warning: ${message}`),
      }),
    ),
  );
cli
  .command("restore <backup> <destination>")
  .description(
    "Restore into a NEW private data directory only; never overwrite current data",
  )
  .action(async (backup, destination) => {
    const project = await loadProject(root());
    print(
      await restoreProject({
        backupDirectory: path.resolve(backup),
        dataDir: path.resolve(destination),
        projectId: project.projectId,
        onWarning: (message) => console.error(`warning: ${message}`),
      }),
    );
  });
cli
  .command("watch")
  .description(
    "Re-index the project whenever its files change, printing each new snapshot",
  )
  .option(
    "--interval <ms>",
    "Backpressured reconciliation interval",
    Number,
    2000,
  )
  .option(
    "--keep-snapshots <count>",
    "Newest snapshots to keep after each new one, plus protected evidence/worktree snapshots (0 disables)",
    nonNegativeInteger("--keep-snapshots"),
    20,
  )
  .option(
    "--keep-snapshots-grace-minutes <minutes>",
    "Never remove a snapshot younger than this many minutes (0 to 10080)",
    nonNegativeInteger("--keep-snapshots-grace-minutes"),
    60,
  )
  .action(async (options) => {
    const interval: number = options.interval;
    if (!Number.isFinite(interval) || interval < 1000 || interval > 3_600_000)
      throw new Error("Watch interval must be between 1000 and 3600000 ms");
    const engine = await GraphEngine.open(root());
    const watcher = await closeOnFailure(engine, async () =>
      engine.context.watch({
        intervalMs: interval,
        keepSnapshots: options.keepSnapshots,
        keepSnapshotsGraceMinutes: options.keepSnapshotsGraceMinutes,
        protectedSnapshotIds: () => engine.store.planSnapshotIds(),
        onIndex: (snapshot) => {
          print(snapshot);
        },
        onError: (error) => {
          process.stderr.write(`${errorMessage(error)}\n`);
        },
      }),
    );
    closeOnStopSignal("Stopping the watch...\n", async () => {
      try {
        await watcher.close();
      } finally {
        await engine.close();
      }
    });
  });
cli
  .command("policy")
  .description(
    "Print the project policy, or replace it from a reviewed JSON file with --file",
  )
  .option("--file <json>", "Replace project policy from a reviewed JSON file")
  .action(async (options) => {
    const project = await loadProject(root());
    if (options.file) {
      const required = project.policy.requirePlanApproval === true;
      project.policy = await readFlagJson<ProjectPolicy>(
        "--file",
        options.file,
      );
      assertProjectConfig(project);
      await writeJson(path.join(root(), PROJECT_FILE), project);
      // Not refused, since the owner may mean it, but said plainly.
      if (required && project.policy.requirePlanApproval !== true)
        console.error(
          "warning: the new policy no longer sets requirePlanApproval to true, so plan approval will no longer be enforced: graph-engine run counts as a person's approval again, and a connected AI client or the dashboard can start a plan that does not publish without any approval. Plans made before this change can no longer run, since the policy changed.",
        );
    }
    print(project.policy);
  });
cli
  .command("check-add <image> <argv...>")
  .description(
    "Register a verification command, run with network disabled in a provisioned image",
  )
  .option(
    "--id <id>",
    "Stable check catalogue ID; put before the image (a command that takes --id itself goes after --)",
  )
  .option(
    "--optional",
    "Allow explicit plans to omit this named check; put before the image",
  )
  // Everything after the image is the check's command, stored as typed.
  .passThroughOptions()
  .allowUnknownOption()
  .action(async (image, argv: string[], options) => {
    const project = await loadProject(root());
    // A leading -- only separates the command from check-add's own options.
    if (argv[0] === "--") argv = argv.slice(1);
    // Without that separator, check-add's own flags after the image are a
    // mistake: they would be stored as part of the command, unvalidated. Tokens
    // after the command's own -- belong to the tool and are left alone.
    else {
      const own = argv.slice(
        0,
        argv.includes("--") ? argv.indexOf("--") : undefined,
      );
      const misplaced = own.find((arg) =>
        /^--(?:id|optional)(?:=|$)/.test(arg),
      );
      if (misplaced !== undefined) {
        const flag = misplaced.split("=")[0];
        throw new Error(
          `${flag} after the image would be stored as part of the check's command; put ${flag} before the image, or start the command with -- if the command itself takes ${flag}`,
        );
      }
    }
    project.verification.push({
      image,
      argv,
      ...(options.id !== undefined ? { id: options.id } : {}),
      ...(options.optional ? { optional: true } : {}),
    });
    assertProjectConfig(project);
    await writeJson(path.join(root(), PROJECT_FILE), project);
    print(project.verification);
  });
const appendGeneratorOption = (
  value: string,
  previous: string[] | undefined,
) => [...(previous ?? []), value];
cli
  .command("generator-add <generatorId> <image> [argv...]")
  .description(
    "Register or replace an offline generator; each add gets a fresh revision and revokes old plans for that ID",
  )
  .option(
    "--output <path>",
    "Exact relative output root; repeat for more roots",
    appendGeneratorOption,
  )
  .option(
    "--read <glob>",
    "Source allowlist glob; repeat for more patterns",
    appendGeneratorOption,
  )
  .option("--timeout-seconds <seconds>", "Narrow the policy timeout", Number)
  .option("--max-files <count>", "Narrow the 50-file output cap", Number)
  .option("--max-file-bytes <bytes>", "Narrow the 1 MiB file cap", Number)
  .option("--max-total-bytes <bytes>", "Narrow the 8 MiB total cap", Number)
  .action(
    async (
      generatorId: string,
      image: string,
      argv: string[],
      options: {
        output?: string[];
        read?: string[];
        timeoutSeconds?: number;
        maxFiles?: number;
        maxFileBytes?: number;
        maxTotalBytes?: number;
      },
    ) => {
      const separator = process.argv.indexOf("--");
      if (separator < 0)
        throw new Error(
          "Separate generator-add options from the exact container command with --",
        );
      const commandArgv = process.argv.slice(separator + 1);
      if (JSON.stringify(argv) !== JSON.stringify(commandArgv))
        throw new Error(
          "Put the complete generator command after --, without positional arguments before it",
        );
      const project = await loadProject(root());
      const limits = {
        ...(options.timeoutSeconds !== undefined
          ? { timeoutSeconds: options.timeoutSeconds }
          : {}),
        ...(options.maxFiles !== undefined
          ? { maxFiles: options.maxFiles }
          : {}),
        ...(options.maxFileBytes !== undefined
          ? { maxFileBytes: options.maxFileBytes }
          : {}),
        ...(options.maxTotalBytes !== undefined
          ? { maxTotalBytes: options.maxTotalBytes }
          : {}),
      };
      const registration: GeneratorRegistration = {
        id: generatorId,
        revision: newId(),
        image,
        argv: commandArgv,
        outputs: options.output ?? [],
        ...(options.read ? { reads: options.read } : {}),
        ...(Object.keys(limits).length ? { limits } : {}),
      };
      assertGeneratorRegistration(registration);
      for (const output of registration.outputs) {
        if (!isAllowedPath(output, project.policy))
          throw new Error(
            `Generator output is outside allowed project scope: ${output}`,
          );
        await safePath(root(), output, project.policy);
        const ignored = await runCommand(
          "git",
          ["check-ignore", "-q", "--", output],
          { cwd: root(), timeoutMs: 10_000 },
        );
        if (ignored.code === 0)
          throw new Error(`Generator output root is Git-ignored: ${output}`);
        if (ignored.code !== 1)
          throw new Error(
            "Could not check whether generator output is Git-ignored",
          );
      }
      project.generators = [
        ...(project.generators ?? []).filter((item) => item.id !== generatorId),
        registration,
      ];
      assertProjectConfig(project);
      await writeJson(path.join(root(), PROJECT_FILE), project);
      print(registration);
    },
  );
cli
  .command("generator-remove <generatorId>")
  .description("Revoke a generator registration and pending uses of old plans")
  .action(async (generatorId: string) => {
    const project = await loadProject(root());
    const existing = project.generators?.find(
      (item) => item.id === generatorId,
    );
    if (!existing)
      throw new Error(`Generator ${generatorId} is not registered`);
    project.generators = project.generators!.filter(
      (item) => item.id !== generatorId,
    );
    assertProjectConfig(project);
    await writeJson(path.join(root(), PROJECT_FILE), project);
    print({ removed: generatorId });
  });
cli
  .command("generators")
  .description("List locally registered generators")
  .action(async () => print((await loadProject(root())).generators ?? []));
// The standalone scan and --update-baseline cover committed (tracked) files,
// so a local scratch file never enters a reviewed baseline. The run gate scans
// worker-written files separately.
const securityDataDir = async () =>
  projectDataDir((await loadProject(root())).projectId);
const securityProfile = async () => ({
  files: await trackedFiles(root()),
  // Targets the owner authorized in writing. This only explains the plan:
  // security-scan never runs a live-target tool, and only security-live-scan
  // scans one.
  authorizedTargets: (
    (await loadProject(root())).security?.liveTargets ?? []
  ).map((target) => target.id),
  configuredTools: [],
  databases: (await osvDatabase(await securityDataDir()))
    ? ["osv-scanner"]
    : [],
});
cli
  .command("security-plan")
  .description(
    "Choose security tools for this repository and explain each choice, including what skipped and database or live-target tools still need",
  )
  .action(async () => {
    const plan = selectSecurityTools(await securityProfile());
    print({
      selected: plan.selected.map(({ tool, reason, runnable }) => ({
        id: tool.id,
        name: tool.name,
        category: tool.category,
        mode: tool.mode,
        license: tool.license,
        reason,
        runnable,
        ...(tool.needs ? { needs: tool.needs } : {}),
        ...(tool.runWith ? { runWith: tool.runWith } : {}),
      })),
      skipped: plan.skipped.map(({ tool, reason }) => ({
        id: tool.id,
        name: tool.name,
        reason,
      })),
    });
  });
cli
  .command("security-scan")
  .description(
    "Run the selected offline security scanners and report findings not in the reviewed baseline (.graph/security-baseline.json); exits non-zero on new findings or an incomplete scan",
  )
  .option(
    "--image <name>",
    "Scanner image; if it is missing, the error prints how to build it",
    "graph-security:local",
  )
  .option(
    "--update-baseline",
    "Accept every current finding into the baseline after review",
  )
  .option(
    "--sarif <file>",
    "Also write every finding, redacted and marked new or unchanged against the baseline, as SARIF 2.1.0; an incomplete scan is marked unsuccessful",
  )
  .action(async (options) => {
    await assertDockerRunning();
    try {
      await checked("docker", ["image", "inspect", options.image]);
    } catch {
      throw new Error(
        `Scanner image ${options.image} is not built; ${scannerBuildHint(options.image)}`,
      );
    }
    const database = await osvDatabase(await securityDataDir());
    const profile = await securityProfile();
    const scanned = await cancellableScan(
      "Cancelling the security scan; stopping its scanners...\n",
      (signal) =>
        runSecurityScan({
          root: root(),
          image: options.image,
          profile,
          signal,
          ...(database ? { osvDatabase: database.path } : {}),
        }),
    );
    if (!scanned) return;
    const scan = scanned.result;
    if (options.updateBaseline) {
      if (scan.errors.length)
        throw new Error(
          `Scan incomplete, baseline not updated: ${redact(scan.errors.join("; "))}`,
        );
      await writeBaseline(root(), scan);
    }
    const fresh = newFindings(scan, await readBaseline(root()));
    if (options.sarif)
      await writeFile(
        path.resolve(options.sarif),
        `${JSON.stringify(scanSarif(scan, fresh, ENGINE_VERSION), null, 2)}\n`,
      );
    print({
      tools: scan.tools,
      findings: scan.findings.length,
      baselined: scan.findings.length - fresh.length,
      // An uncommitted baseline change accepts risk without review.
      baselineChanged: await baselineChanged(root()),
      unscanned: scan.unscanned,
      new: fresh.slice(0, 200).map(displayFinding),
      ...(fresh.length > 200 ? { omitted: fresh.length - 200 } : {}),
      errors: scan.errors.map(redact),
      osvDatabase: database
        ? {
            updatedAt: database.updatedAt,
            // Vulnerability data ages; refresh it regularly.
            stale: Date.now() - Date.parse(database.updatedAt) > 7 * 86_400_000,
          }
        : "not downloaded; run graph-engine security-db-update to scan dependencies",
    });
    if (fresh.length || scan.errors.length) process.exitCode = 1;
  });
cli
  .command("security-live-scan <targetId>")
  .description(
    `Scan a live target authorized in security.liveTargets with the ZAP baseline scan, in containers the scan starts in a loopback-only network namespace and removes, and report findings not in the reviewed live baseline (${LIVE_BASELINE_FILE}). Advisory: managed runs never run or read it; exits non-zero on new findings`,
  )
  .option("--minutes <n>", "Minutes ZAP spiders the target (1-10)", "1")
  .option(
    "--update-baseline",
    "Accept this target's current findings into the live baseline after review",
  )
  .action(async (targetId: string, options) => {
    // Refused before Docker is touched: only an authorized target is scanned.
    const target = liveTarget(await loadProject(root()), targetId);
    const minutes = Number(options.minutes);
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10)
      throw new Error("Live scan refused: --minutes must be 1 to 10");
    const controller = new AbortController();
    // Stays registered until cleanup has finished, so a repeated Ctrl-C
    // cannot end the process while containers are still being removed.
    const cancel = () => {
      if (!controller.signal.aborted) {
        process.stderr.write(
          "Cancelling the live scan; removing its containers...\n",
        );
        controller.abort();
      }
    };
    const release = onStopSignal(cancel);
    let scan: Awaited<ReturnType<typeof runLiveScan>>;
    try {
      scan = await runLiveScan({
        target,
        minutes,
        signal: controller.signal,
      });
    } catch (error) {
      if (!controller.signal.aborted) throw error;
      // A person's own cancel: cleanup has run; say so, without a report.
      process.stderr.write(`${errorMessage(error)}\n`);
      process.exitCode = 130;
      return;
    } finally {
      release();
    }
    if (options.updateBaseline)
      await writeBaselineFile(
        root(),
        liveBaselineFrom(scan, await readBaseline(root(), LIVE_BASELINE_FILE)),
        LIVE_BASELINE_FILE,
      );
    const fresh = newFindings(
      scan,
      await readBaseline(root(), LIVE_BASELINE_FILE),
    );
    const risks = ["high", "medium", "low", "informational"] as const;
    print({
      target: scan.target,
      tools: scan.tools,
      findings: scan.findings.length,
      byRisk: Object.fromEntries(
        risks.map((risk) => [
          risk,
          scan.findings.filter((finding) => finding.risk === risk).length,
        ]),
      ),
      baselined: scan.findings.length - fresh.length,
      baselineChanged: await baselineChanged(root(), LIVE_BASELINE_FILE),
      new: fresh.slice(0, 200).map(displayFinding),
      ...(fresh.length > 200 ? { omitted: fresh.length - 200 } : {}),
      ...(scan.cleanup.length ? { cleanupFailed: scan.cleanup } : {}),
    });
    if (fresh.length || scan.cleanup.length) process.exitCode = 1;
  });
cli
  .command("security-db-update")
  .description(
    `Download the OSV vulnerability database for this repository's lockfiles (needs ${OSV_DATABASE_HOST} in policy.allowedHosts); later scans use it offline`,
  )
  .option(
    "--image <name>",
    "Scanner image; if it is missing, the error prints how to build it",
    "graph-security:local",
  )
  .action(async (options) => {
    const project = await loadProject(root());
    const files = await trackedFiles(root());
    const updated = await cancellableScan(
      "Cancelling the database download; stopping its container...\n",
      (signal) =>
        updateOsvDatabase({
          root: root(),
          dataDir: projectDataDir(project.projectId),
          image: options.image,
          files,
          policy: project.policy,
          signal,
        }),
    );
    if (updated) print(updated.result);
  });
// Setting a role to a worker plans cannot use would otherwise only fail
// later, at planning time, or for a reviewer only when a run starts.
async function warnIfUnusable(
  project: Awaited<ReturnType<typeof loadProject>>,
  providerId: string,
  role?: "reviewer" | "auditor",
): Promise<void> {
  const provider = (
    await loadProviders(projectDataDir(project.projectId))
  ).find((configured) => configured.id === providerId);
  if (!provider)
    console.error(
      `${providerId} is not a configured worker yet; add it with graph-engine provider-add.`,
    );
  else if (role === "reviewer" && isInstalledKind(provider.kind))
    console.error(
      `Runs cannot use ${providerId} as their reviewer: it is an installed ${provider.kind} agent, and installed agents cannot review yet. Set an openai, anthropic, chat or local provider with graph-engine reviewer <providerId>.`,
    );
  else if (role === "auditor" && isInstalledKind(provider.kind))
    console.error(
      `Security audits cannot use ${providerId}: it is an installed ${provider.kind} agent, and installed agents cannot audit. Set an openai, anthropic, chat or local provider with graph-engine auditor <providerId>.`,
    );
  else if (!project.policy.providers.includes(providerId))
    console.error(
      `${providerId} is not permitted by the project policy; add it to policy.providers with graph-engine provider-enable ${providerId} before planning.`,
    );
  else warnIfUnpriced(provider, project.policy);
}
// Under a numeric cost cap, planning refuses a worker without recorded
// prices; say so when it is set up, not only when a plan fails.
function warnIfUnpriced(provider: ProviderConfig, policy: ProjectPolicy): void {
  const refusal =
    policy.maxCostUsd === null ? undefined : costBudgetRefusal(provider);
  if (refusal)
    console.error(
      `Plans cannot use ${provider.id} under the project's cost cap (policy.maxCostUsd is ${policy.maxCostUsd}). ${refusal}.`,
    );
}
cli
  .command("reviewer [providerId]")
  .description(
    "Set the API or local provider that must approve each managed run before it completes, or show the current reviewer",
  )
  .option("--clear", "Stop requiring a reviewer's approval")
  .action(async (providerId, options) => {
    const project = await loadProject(root());
    if (options.clear) delete project.review;
    else if (providerId) project.review = { providerId };
    if (options.clear || providerId) {
      assertProjectConfig(project);
      await writeJson(path.join(root(), PROJECT_FILE), project);
    }
    if (providerId) await warnIfUnusable(project, providerId, "reviewer");
    print({ review: project.review ?? null });
  });
cli
  .command("auditor [providerId]")
  .description(
    "Set the API or local provider graph-engine security-audit uses, without turning on the review gate, or show the audit settings; without an auditor, audits use the reviewer",
  )
  .option(
    "--threat-model <path>",
    "Repository-relative path of the project's threat model, which guides the audit's severity and scope; without it, the first of threat_model.md, .oss-scanner/threat_model.md and docs/threat-model.md that exists",
  )
  .option(
    "--clear",
    "Remove the audit settings; audits use the reviewer and the default threat model locations",
  )
  .action(async (providerId, options) => {
    const project = await loadProject(root());
    const threatModel = options.threatModel as string | undefined;
    if (options.clear) delete project.audit;
    else if (providerId || threatModel)
      project.audit = {
        ...project.audit,
        ...(providerId ? { providerId } : {}),
        ...(threatModel ? { threatModel } : {}),
      };
    if (options.clear || providerId || threatModel) {
      assertProjectConfig(project);
      await writeJson(path.join(root(), PROJECT_FILE), project);
    }
    if (providerId) await warnIfUnusable(project, providerId, "auditor");
    print({ audit: project.audit ?? null });
  });
cli
  .command("tester [providerId]")
  .description(
    "Set the worker provider that writes tests for each acceptance criterion before implementation (new test files only, which implementers may not change), or show the current tester",
  )
  .option(
    "--writes <glob...>",
    "Test-file globs the tester may write; without a provider ID, narrows the current tester's",
  )
  .option("--clear", "Stop adding a tester step to plans")
  .action(async (providerId, options) => {
    const project = await loadProject(root());
    // --writes alone narrows the current tester; it is never ignored.
    const narrow = !options.clear && !providerId && !!options.writes?.length;
    // The variadic --writes takes a provider ID written after it as a glob.
    if (narrow) {
      const providers = new Set(
        (await loadProviders(projectDataDir(project.projectId))).map(
          (provider) => provider.id,
        ),
      );
      const swallowed = (options.writes as string[]).find((glob) =>
        providers.has(glob),
      );
      if (swallowed)
        throw new Error(
          `--writes took the provider ID ${swallowed} as a test-file glob; put the provider ID before --writes: graph-engine tester ${swallowed} --writes <glob...>`,
        );
    }
    if (narrow && !project.tester)
      throw new Error(
        "No tester is set; give its provider ID: graph-engine tester <providerId> --writes <glob...>",
      );
    if (options.clear) delete project.tester;
    else if (providerId)
      project.tester = {
        providerId,
        ...(options.writes?.length ? { writes: options.writes } : {}),
      };
    else if (narrow && project.tester)
      project.tester = { ...project.tester, writes: options.writes };
    if (options.clear || providerId || narrow) {
      assertProjectConfig(project);
      await writeJson(path.join(root(), PROJECT_FILE), project);
    }
    if (providerId) await warnIfUnusable(project, providerId);
    print({ tester: project.tester ?? null });
  });
cli
  .command("provider-add <id> <kind> <model>")
  .description(
    "Configure a worker provider, replacing any with the same ID; a cloud or installed worker also needs --enable",
  )
  .option("--endpoint <url>", "API base URL; required for a local worker")
  .option("--key-env <name>", "Environment variable holding the API key")
  .option("--api-key-env <name>", "Same as --key-env")
  .option(
    "--efforts <list>",
    "Comma-separated reasoning efforts the model supports",
  )
  .option("--default-effort <effort>", "Effort used when a plan names none")
  .option(
    "--input-cost <usdPerMillion>",
    "Reviewed input-token price",
    nonNegativeNumber("--input-cost"),
  )
  .option(
    "--output-cost <usdPerMillion>",
    "Reviewed output-token price",
    nonNegativeNumber("--output-cost"),
  )
  .option(
    "--max-context <tokens>",
    "Worker input ceiling",
    positiveInteger("--max-context"),
  )
  .addOption(
    new Option("--local-thinking <mode>", "Local-server thinking").choices([
      "on",
      "off",
    ]),
  )
  .option(
    "--local-thinking-budget <tokens>",
    "Local-server reasoning ceiling",
    nonNegativeInteger("--local-thinking-budget"),
  )
  .option(
    "--enable",
    "Allow this provider in project policy; cloud access still requires explicit policy configuration",
  )
  .action(async (id, kind, model, options) => {
    if (
      options.keyEnv !== undefined &&
      options.apiKeyEnv !== undefined &&
      options.keyEnv !== options.apiKeyEnv
    )
      throw new Error("--key-env and --api-key-env name different variables");
    const project = await loadProject(root());
    const provider: ProviderConfig = {
      id,
      kind,
      model,
      endpoint: options.endpoint,
      apiKeyEnv: options.keyEnv ?? options.apiKeyEnv,
      efforts: options.efforts?.split(","),
      defaultEffort: options.defaultEffort,
      inputCostPerMillion: options.inputCost,
      outputCostPerMillion: options.outputCost,
      maxContextTokens: options.maxContext,
      ...(options.localThinking !== undefined ||
      options.localThinkingBudget !== undefined
        ? {
            localOptions: {
              ...(options.localThinking !== undefined
                ? {
                    enableThinking:
                      z.enum(["on", "off"]).parse(options.localThinking) ===
                      "on",
                  }
                : {}),
              ...(options.localThinkingBudget !== undefined
                ? { thinkingBudget: options.localThinkingBudget }
                : {}),
            },
          }
        : {}),
    };
    await configureProvider(projectDataDir(project.projectId), provider);
    // A local worker runs on this machine at no cost, so adding one permits
    // it; a cloud or installed worker is permitted only with --enable.
    if (options.enable || kind === "local") {
      project.policy.providers = [
        ...new Set([...project.policy.providers, id]),
      ];
      assertProjectConfig(project);
      await writeJson(path.join(root(), PROJECT_FILE), project);
    }
    if (!project.policy.providers.includes(id))
      console.error(
        `${id} is configured but not permitted by the project policy; run graph-engine provider-enable ${id} to let plans use it.`,
      );
    if (kind !== "local" && project.policy.maxCostUsd === null)
      console.error(
        "This project has no spending cap (policy.maxCostUsd is null). Set a numeric cap before running metered workers.",
      );
    warnIfUnpriced(provider, project.policy);
    print(provider);
  });
// Permitting a configured worker must not touch its stored configuration:
// running provider-add again would replace every option not repeated.
cli
  .command("provider-enable <id>")
  .description(
    "Permit a configured worker in the project policy, leaving its configuration unchanged",
  )
  .action(async (id) => {
    const project = await loadProject(root());
    const provider = (
      await loadProviders(projectDataDir(project.projectId))
    ).find((configured) => configured.id === id);
    if (!provider)
      throw new Error(
        `${id} is not a configured provider; add it with graph-engine provider-add`,
      );
    project.policy.providers = [...new Set([...project.policy.providers, id])];
    assertProjectConfig(project);
    await writeJson(path.join(root(), PROJECT_FILE), project);
    if (provider.kind !== "local" && project.policy.maxCostUsd === null)
      console.error(
        "This project has no spending cap (policy.maxCostUsd is null). Set a numeric cap before running metered workers.",
      );
    warnIfUnpriced(provider, project.policy);
    print(project.policy.providers);
  });
cli
  .command("providers")
  .description("List configured worker providers")
  .action(async () => {
    const project = await loadProject(root());
    print(await loadProviders(projectDataDir(project.projectId)));
  });
cli
  .command("executable-identity <kind>")
  .description(
    "Inspect the installed native executable's canonical path and SHA-256 without executing it, configuring a provider, or approving a plan",
  )
  .action(async (kind) => {
    print(await inspectInstalledIdentity(z.enum(INSTALLED_KINDS).parse(kind)));
  });
cli
  .command("provider-identity <id>")
  .description(
    "Store an operator-reviewed native executable identity after read-only validation; changed pins require a fresh plan and any required approval",
  )
  .option("--executable <path>", "Reviewed absolute canonical executable path")
  .option(
    "--sha256 <digest>",
    "Reviewed lowercase SHA-256 of the native executable",
  )
  .option(
    "--clear",
    "Remove this provider's pin; never refreshes or approves existing plans",
  )
  .action(async (id, options) => {
    if (
      options.clear &&
      (options.executable !== undefined || options.sha256 !== undefined)
    )
      throw new Error(
        "--clear cannot be combined with --executable or --sha256",
      );
    if (!options.clear && (!options.executable || !options.sha256))
      throw new Error(
        "Give both --executable and --sha256, or explicitly use --clear",
      );
    const project = await loadProject(root());
    const dataDir = projectDataDir(project.projectId);
    const provider = (await loadProviders(dataDir)).find(
      (entry) => entry.id === id,
    );
    if (!provider) throw new Error(`${id} is not a configured provider`);
    if (!isInstalledProvider(provider))
      throw new Error("Installed identities apply only to installed providers");
    const updated = { ...provider };
    if (options.clear) delete updated.installedIdentity;
    else {
      updated.installedIdentity = {
        realpath: options.executable,
        sha256: options.sha256,
      };
      await assertInstalledIdentity(updated, true);
    }
    await configureProvider(dataDir, updated);
    print(updated);
  });
cli
  .command("capabilities [providerId]")
  .description(
    "Probe installed coding clients without inference; configured pins and required identity are validated before any client probe",
  )
  .action(async (providerId?: string) => {
    let project;
    try {
      project = await loadProject(root());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || providerId)
        throw error;
    }
    if (project) {
      const providers = await loadProviders(projectDataDir(project.projectId));
      if (providerId) {
        const provider = providers.find((entry) => entry.id === providerId);
        if (!provider)
          throw new Error(`${providerId} is not a configured provider`);
        if (!isInstalledProvider(provider))
          throw new Error(`${providerId} is not an installed provider`);
        print(await discoverInstalledWorkers([provider], project.policy));
        return;
      }
      if (
        project.policy.requireInstalledWorkerIdentity ||
        providers.some((entry) => entry.installedIdentity)
      ) {
        print(
          await discoverInstalledWorkers(
            providers.filter(isInstalledProvider),
            project.policy,
          ),
        );
        return;
      }
    }
    print(await discoverInstalledWorkers());
  });
cli
  .command("plan [objective]")
  .description(
    "Plan a change from an objective and acceptance criteria, or from a feature spec with --spec",
  )
  .option("--accept <criterion...>", "Acceptance criteria")
  .option(
    "--spec <path>",
    "Plan from a ready or implemented spec under specs/ (objective and criteria come from it)",
  )
  .option("--provider <id>", "Worker provider for every step")
  .option("--effort <effort>", "Reasoning effort for every step")
  .option(
    "--check <id>",
    "Select a registered check ID (repeatable); include every mandatory ID; omitted means all checks",
    (value: string, previous: string[] | undefined) => [
      ...(previous ?? []),
      value,
    ],
  )
  .option(
    "--steps <json>",
    "Reviewed dependency DAG steps with workers or registered generators",
  )
  .action(async (objective, options) =>
    withEngine(async (engine) => {
      const steps = options.steps
        ? await readFlagJson<import("@agile-graph/contracts").ExecutionStep[]>(
            "--steps",
            options.steps,
          )
        : undefined;
      const common = {
        providerId: options.provider,
        effort: options.effort,
        ...(options.check !== undefined
          ? { checkIds: options.check as string[] }
          : {}),
        ...(steps ? { steps } : {}),
      };
      if (options.spec) {
        if (objective || options.accept)
          throw new Error(
            "With --spec, the objective and acceptance criteria come from the spec",
          );
        return warnAboutPlan(
          engine,
          await engine.createPlanFromSpec(
            path.relative(root(), path.resolve(root(), options.spec)),
            common,
          ),
        );
      }
      if (!objective || !options.accept?.length)
        throw new Error(
          "Give an objective and --accept criteria, or plan from a spec with --spec",
        );
      return warnAboutPlan(
        engine,
        await engine.createPlan({
          ...common,
          objective,
          acceptance: options.accept,
        }),
      );
    }),
  );
cli
  .command("converge <runId>")
  .description(
    "Plan a follow-up of a finished run: a new plan holding only the acceptance criteria its latest AI review did not find met. The run and its plan are left unchanged; with every criterion met, nothing is created",
  )
  .option("--provider <id>", "Worker provider for every step")
  .option("--effort <effort>", "Reasoning effort for every step")
  .option(
    "--check <id>",
    "Select a registered check ID (repeatable); include every mandatory ID; omitted means all checks",
    (value: string, previous: string[] | undefined) => [
      ...(previous ?? []),
      value,
    ],
  )
  .action(async (runId, options) =>
    withEngine(async (engine) => {
      const converged = await engine.convergeRun(runId, {
        providerId: options.provider,
        effort: options.effort,
        ...(options.check !== undefined
          ? { checkIds: options.check as string[] }
          : {}),
      });
      if (!converged.plan)
        return {
          runId,
          unmet: [],
          message: `Run ${runId}'s latest AI review found every acceptance criterion met; no follow-up plan was created`,
        };
      return warnAboutPlan(engine, converged.plan);
    }),
  );
// Say before the run, not when it refuses or stops half way, that a plan
// has no verification commands or needs more model calls than its roles'
// shared run-wide budget allows.
function warnAboutPlan(
  engine: GraphEngine,
  plan: import("@agile-graph/contracts").ExecutionPlan,
) {
  for (const warning of engine.planWarnings(plan)) console.error(warning);
  return plan;
}
// The approval binds the whole stored plan, so everything that shapes what a
// run does is shown: a generator's frozen registration determines what it
// generates, as an objective does for a worker step. A projection of the
// plan alone, with the content hash an approval binds; plan-status reports
// the stored approval.
function shownPlan(plan: import("@agile-graph/contracts").ExecutionPlan) {
  return {
    planId: plan.id,
    planSha256: planSha256(plan),
    objective: plan.objective,
    acceptance: plan.acceptance,
    steps: plan.steps.map((step) => ({
      id: step.id,
      kind: step.kind,
      objective: step.objective,
      dependsOn: step.dependsOn,
      providerId: step.providerId ?? null,
      effort: step.effort ?? null,
      generatorId: step.generatorId ?? null,
      writes: step.writes ?? null,
      covers: step.covers ?? null,
    })),
    // Advisory, beside the steps that claim it: which criteria no step
    // names, and which names match no criterion.
    ...(namesCoverage(plan.steps)
      ? { coverage: acCoverage(plan.acceptance, plan.steps) }
      : {}),
    verification: plan.verification,
    ...(plan.verificationSelection
      ? { verificationSelection: plan.verificationSelection }
      : {}),
    generators: plan.generators ?? [],
    installedWorkers: plan.installedWorkers ?? [],
    publication: plan.publication,
    routing: plan.routing ?? null,
    ...(plan.exportSide ? { exportSide: plan.exportSide } : {}),
    spec: plan.spec ?? null,
  };
}
// Each --expect entry is one plan's planSha256, in the order the plans are
// named; the option may list them comma-separated or be repeated.
const expectedHashes = (value: string, previous: string[] | undefined) => [
  ...(previous ?? []),
  ...value.split(",").map((entry) => entry.trim()),
];
cli
  .command("plan-approve <planIds...>")
  .description(
    "Show plans in full; with --yes, approve them as they stand (each bound to its content, its planSha256), so a connected AI client or the dashboard may start one that publishes, and anyone may start any plan when the project requires plan approval. One plan prints an object, several an array. Approving several at once needs --expect with each plan's current planSha256",
  )
  .option("--yes", "Approve the plans shown")
  .option(
    "--expect <planSha256s>",
    "Each plan's planSha256 as shown, comma-separated in the order the plans are named; nothing is approved, or shown, unless every one matches. Required with --yes for several plans",
    expectedHashes,
  )
  .action((planIds: string[], options) =>
    withEngine(async (engine) => {
      if (new Set(planIds).size !== planIds.length)
        throw new Error("Name each plan once");
      const expected = options.expect as string[] | undefined;
      const shown = planIds.map((planId) =>
        shownPlan(engine.store.plan(planId)),
      );
      const current = shown.map((plan) => plan.planSha256);
      if (options.yes && planIds.length > 1 && !expected)
        throw new Error(
          `Approving several plans at once needs --expect with each plan's current planSha256, in the order the plans are named, so the approval covers exactly the plans a person reviewed; nothing was approved. Review them with graph-engine plan-approve ${planIds.join(" ")}. Their current planSha256, in the order named: ${current.join(",")}`,
        );
      const one = planIds.length === 1;
      if (!options.yes) {
        // Without --yes nothing is approved, but a given --expect still has
        // to match, so plans that changed are never shown as approvable.
        if (expected) assertExpectedPlans(planIds, current, expected);
        // The plan alone, and the command that approves exactly the content
        // shown; the stored approval is plan-status's to report.
        const ids = planIds.join(" ");
        const next = `Review the ${one ? "plan" : "plans"} above, then approve exactly this content with graph-engine plan-approve ${ids} --yes --expect ${current.join(",")}; graph-engine plan-status ${ids} shows whether ${one ? "it is" : "they are"} approved`;
        const listed = shown.map((plan) => ({ ...plan, next }));
        return one ? listed[0] : listed;
      }
      // Bound to the content printed here: without --expect (one plan), a
      // plan that changed since it was read for display is not approved.
      // Only a person at a terminal approves; the gate's verdict is the
      // channel the approval records.
      const approvals = await planApproveCommand(
        engine,
        planIds,
        current,
        expected,
        ownerGate,
      );
      const approved = shown.map((plan, index) => ({
        ...plan,
        approved: true,
        ...approvals[index],
      }));
      return one ? approved[0] : approved;
    }),
  );
cli
  .command("plan-status <planIds...>")
  .description(
    "Show each plan's planSha256, whether it is approved in exactly its stored form, and its stored approval (when, the planSha256 it binds, and approvedVia: owner-gate when the owner gate verified a person at a terminal; terminal, non-interactive or null were stored by an older version and no longer authorize a run, so approve the plan again with plan-approve --yes at a terminal). Reads without opening the engine and never approves: it changes no run data, though SQLite may create the run database's empty companion files. One plan prints an object, several an array",
  )
  .action(async (planIds: string[]) => {
    const project = await loadProject(root());
    const statuses = readPlanStatus(
      projectDataDir(project.projectId),
      project.projectId,
      planIds,
    );
    print(planIds.length === 1 ? statuses[0] : statuses);
  });
cli
  .command("spec-new <area> <id>")
  .description(
    "Write a draft feature spec at specs/<area>/<id>.md to fill in: problem, acceptance criteria, security considerations, non-goals",
  )
  .requiredOption("--title <title>", "One-line feature title")
  .option("--epic <name>", "Epic this feature belongs to")
  .action(async (area, id, options) => {
    const file = path.join(root(), SPECS_DIR, area, `${id}.md`);
    const text = specTemplate({
      id,
      area,
      title: options.title,
      epic: options.epic,
    });
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text, { flag: "wx" });
    print({ path: path.relative(root(), file), status: "draft" });
  });
cli
  .command("spec-check")
  .description(
    "Check every spec under specs/: required sections, unique IDs, and that each criterion of an implemented spec links an existing test",
  )
  .action(async () => {
    const report = await checkSpecs(root(), (await loadProject(root())).policy);
    print(report);
    if (report.errors.length) process.exitCode = 1;
  });
// A steps file left in the project is untracked source: a plan made while
// it is there binds it in its snapshot, so moving it changes the source
// before the run, and a run that publishes refuses the unclean checkout.
// Warn before the planner call so a person can stop without spending it,
// and say whether it warned, so the next step does not name the file as is.
// Never throws, so the claimed file is still removed if the call fails.
async function warnIfBoundAsSource(
  out: string,
  shown: string,
): Promise<boolean> {
  try {
    // Both sides through symlinks: a project reached through a link, or an
    // --out through one, is still the same checkout (so is macOS /var and
    // /private/var). The file exists: decompose has just created it.
    const [base, target] = await Promise.all([realpath(root()), realpath(out)]);
    const relative = path.relative(base, target);
    if (
      !relative ||
      relative === ".." ||
      relative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(relative)
    )
      return false;
    const ignored = await runCommand(
      "git",
      [
        "-c",
        "core.fsmonitor=false",
        "-C",
        base,
        "check-ignore",
        "-q",
        "--",
        relative,
      ],
      { timeoutMs: 10_000 },
    );
    // 0 is ignored, 1 is not; anything else (not a Git checkout) says nothing.
    if (ignored.code !== 1) return false;
    process.stderr.write(
      `warning: ${shown} is inside the project and not ignored by Git. A plan made while it is there binds it as source, so it must stay unchanged until the run starts, and a run that publishes refuses the unclean checkout. Before plan --steps, move it outside the project or to a Git-ignored path.\n`,
    );
    return true;
  } catch {
    // The warning is advice; failing to check changes nothing.
    return false;
  }
}
cli
  .command("decompose <objective>")
  .description(
    "Ask a planner to propose dependency-ordered steps; review or edit the steps file, then create the plan with plan --steps",
  )
  .requiredOption("--accept <criterion...>", "Acceptance criteria")
  .requiredOption("--planner <id>", "API or local provider that proposes steps")
  .requiredOption("--out <file>", "New file to write the proposed steps to")
  .option("--provider <id>", "Worker provider for every step")
  .option("--effort <effort>", "Reasoning effort for every step")
  .action(async (objective, options) =>
    withEngine(async (engine) => {
      // Never overwrite: the file is what a person reviews and approves.
      // Claim it before the planner call, so a path that exists or cannot
      // be created costs no call, and remove it if no proposal reaches it.
      const out = path.resolve(options.out);
      const file = await open(out, "wx", 0o600);
      // Ctrl-C, SIGTERM or SIGHUP during the call (a local planner can take
      // minutes) aborts it, so the claimed file is removed below instead of
      // being left empty to refuse the next attempt.
      const controller = new AbortController();
      const cancel = () => {
        if (controller.signal.aborted) return;
        process.stderr.write(
          `Cancelling the decomposition; removing ${options.out}...\n`,
        );
        controller.abort();
      };
      const release = onStopSignal(cancel);
      let proposal: Awaited<ReturnType<GraphEngine["proposeSteps"]>>;
      let bound: boolean;
      try {
        // Inside the cancellable span, so Ctrl-C here still removes the file.
        bound = await warnIfBoundAsSource(out, options.out);
        proposal = await engine.proposeSteps({
          objective,
          acceptance: options.accept,
          plannerId: options.planner,
          providerId: options.provider,
          effort: options.effort,
          signal: controller.signal,
        });
        await file.writeFile(`${JSON.stringify(proposal.steps, null, 2)}\n`);
      } catch (error) {
        await file.close();
        await rm(out, { force: true });
        if (!controller.signal.aborted) throw error;
        // A person's own cancel: nothing was proposed and nothing is left.
        process.exitCode = 130;
        return { cancelled: true };
      } finally {
        release();
      }
      await file.close();
      const plan = `graph-engine plan ${JSON.stringify(objective)} --accept ...`;
      return {
        ...proposal,
        ...(namesCoverage(proposal.steps)
          ? { coverage: acCoverage(options.accept, proposal.steps) }
          : {}),
        // A file bound as source is moved before planning, so the next
        // step cannot name where it is now.
        next: bound
          ? `Review ${options.out}, move it outside the project or to a Git-ignored path, then: ${plan} --steps <its new path>`
          : `Review ${options.out}, then: ${plan} --steps ${options.out}`,
      };
    }),
  );
cli
  .command("accept <runId>")
  .description(
    "Record that you accept a succeeded run's verified result (a person's decision; never offered over MCP)",
  )
  .option("--note <text>", "Why, for the record")
  .action((runId, options) =>
    withEngine((engine) =>
      engine.recordAcceptance(runId, { accepted: true, note: options.note }),
    ),
  );
cli
  .command("reject <runId>")
  .description(
    "Record that you reject a succeeded run's verified result; the note becomes a proposed project memory",
  )
  .requiredOption("--note <text>", "What is wrong with the result")
  .action((runId, options) =>
    withEngine((engine) =>
      engine.recordAcceptance(runId, { accepted: false, note: options.note }),
    ),
  );
cli
  .command("outcomes [runId]")
  .description(
    "Recorded run outcomes, oldest first, linked to the decisions and memories that shaped them (local analysis only; never promotion evidence)",
  )
  .option("--decision <id>", "Only outcomes of runs that used this decision")
  .option(
    "--memory <id>",
    "Only outcomes of runs whose context held this memory",
  )
  .option(
    "--summary",
    "Count how runs ended: statuses, gates, acceptance, cost, and per decision option and memory",
  )
  .action((runId, options) =>
    withEngine(async (engine) => {
      // A mistyped run ID is an error, not an empty result (#275).
      if (runId !== undefined)
        try {
          engine.store.run(runId);
        } catch {
          throw new Error(`No run named ${runId}`);
        }
      const outcomes = engine.store
        .outcomes(runId)
        .filter(
          (outcome) =>
            (!options.decision ||
              outcome.decisionIds.includes(options.decision)) &&
            (!options.memory || outcome.memoryIds.includes(options.memory)),
        );
      return options.summary
        ? summarizeOutcomes(outcomes, engine.store.decisions())
        : outcomes;
    }),
  );
cli
  .command("retro")
  .description(
    "Look back at delivery: per run and in total, minutes in worker, verification, review and security phases, time stopped and waiting, retries that repeated the previous attempt's failure or left the snapshot unchanged, the first-pass verification rate, stop reasons as kinds, stops and waits handed to the person by reason (approval, credential, spending, decision) against those the graph schedules itself, and re-check cycles (a gate repeated on the same step) with their minutes. Read-only local analysis: counts, minutes, kinds and run IDs only; no MCP tool returns it",
  )
  .option("--since <date>", "Only runs created on or after this ISO 8601 date")
  .action((options) =>
    withEngine(async (engine) => {
      const followUps = new Set(engine.store.followUpSourceRunIds());
      return summarizeRetro(
        runsCreatedSince(engine.store.runs(), options.since).map((run) =>
          runRetro(run, engine.store.events(run.id), { followUps }),
        ),
      );
    }),
  );
cli
  .command("insights-context")
  .description(
    "Context savings (tokens in worker context packets against the whole files their excerpts came from, per run and in total) and decision quality (per provider and category: answered and abstained with reasons, agreement between providers, latency and spend). Read-only local analysis of recorded data: counts only, no file contents or paths; no MCP tool returns it",
  )
  .action(() =>
    withEngine(async (engine) =>
      summarizeContextInsights(
        engine.store.runs().map((run) => ({
          runId: run.id,
          events: engine.store.events(run.id),
        })),
        engine.store.decisions(),
      ),
    ),
  );
cli
  .command("run <planId>")
  .description(
    "Start a run of a plan; a plan that publishes (or any plan, when the project requires plan approval) needs a stored approval from plan-approve --yes first",
  )
  .action((planId) =>
    withRunEngine(async (engine) => {
      const run = await engine.start(planId);
      process.stderr.write(`Run ${run.id}\n`);
      for (const event of engine.store.events(run.id))
        if (event.type === "security.database_missing")
          process.stderr.write(`warning: ${String(event.data.message)}\n`);
      return noteFailedRun(await engine.wait(run.id));
    }),
  );
cli
  .command("runs")
  .description("List runs")
  .action(() => withEngine(async (engine) => engine.store.runs()));
cli
  .command("inspect <runId>")
  .description("Print a run and its events")
  .action((runId) =>
    withEngine(async (engine) => ({
      run: engine.store.run(runId),
      events: engine.store.events(runId),
    })),
  );
cli
  .command("mcp-log")
  .description(
    "Show the MCP call log, newest first: each call's time, tool, client kind (local or cloud), the SHA-256 of its canonical JSON arguments (the arguments themselves are never stored), its outcome (ok, refused, error, or null while in progress or when its server stopped first) and the plan or run it concerned. Reads without opening the engine; no MCP tool can read it",
  )
  .option("--limit <n>", "Entries to show, from 1 to 10000", "50")
  .option("--tool <name>", "Show only calls of this tool")
  .action(async (options: { limit: string; tool?: string }) => {
    const limit = z.coerce
      .number()
      .int()
      .min(1)
      .max(10000)
      .safeParse(options.limit);
    if (!limit.success)
      throw new Error(
        `--limit must be a whole number from 1 to 10000, not ${options.limit}`,
      );
    const project = await loadProject(root());
    print(
      readMcpCalls(projectDataDir(project.projectId), project.projectId, {
        limit: limit.data,
        ...(options.tool === undefined ? {} : { tool: options.tool }),
      }),
    );
  });
cli
  .command("run-receipt <runId>")
  .description("Read a retained run and its events without triggering recovery")
  .action(async (runId) => {
    const project = await loadProject(root());
    print(
      readRunReceipt(
        projectDataDir(project.projectId),
        project.projectId,
        runId,
      ),
    );
  });
cli
  .command("run-provenance <runId>")
  .description(
    "The unsigned in-toto Statement v1 written when a person accepted the run (rebuilt from the run record only when none was written): its result commit and changed-file sha256 digests, plan and policy hashes, the approval used, workers, gates passed and timestamps. No prompts, file contents, secrets or user identity. Read-only; never signed",
  )
  .option("--out <file>", "Write the statement to this file instead")
  .action(async (runId: string, options: { out?: string }) => {
    const project = await loadProject(root());
    const dataDir = projectDataDir(project.projectId);
    const { run, events } = readRunReceipt(dataDir, project.projectId, runId);
    // The statement written at acceptance is the run's provenance; rebuild
    // from the run's events and the current policy only when none was written.
    const storedFile = runProvenanceFile(dataDir, run.id);
    const stored = existsSync(storedFile)
      ? runProvenanceSchema.parse(JSON.parse(readFileSync(storedFile, "utf8")))
      : null;
    if (stored && stored.predicate.runId !== run.id)
      throw new Error("The stored provenance statement names another run");
    const statement =
      stored ??
      buildRunProvenance({
        run,
        events,
        changed:
          run.commit &&
          run.status === "succeeded" &&
          run.completion?.humanAcceptance === "accepted"
            ? await changedFileDigests(root(), run.baseCommit, run.commit)
            : { files: [], removed: [] },
        policy: project.policy,
      });
    if (!options.out) return print(statement);
    await writeFile(options.out, `${JSON.stringify(statement, null, 2)}\n`, {
      mode: 0o600,
    });
    print({ written: options.out });
  });
cli
  .command("cancel <runId>")
  .description("Cancel a run")
  .action((runId) => withEngine(async (engine) => engine.cancel(runId)));
cli
  .command("review-approve <runId>")
  .description(
    "Approve a run's change yourself, in place of the AI reviewer, when it stopped at code review after its checks passed; the run resumes and its review is recorded as approved by a person",
  )
  .requiredOption("--note <text>", "What you reviewed, for the record")
  .action((runId, options) =>
    withRunEngine(async (engine) => {
      await engine.approveReview(runId, options.note);
      await engine.resume(runId, true);
      const run = noteFailedRun(await engine.wait(runId));
      const events = engine.store.events(runId);
      const approved = events.findLastIndex(
        (event) => event.type === "review.person_approved",
      );
      if (
        !events
          .slice(approved + 1)
          .some(
            (event) =>
              event.type === "review.completed" && event.data.by === "person",
          )
      )
        console.error(
          "Your approval was not used: the resumed run did not reach the approved snapshot's review. Inspect the run's events.",
        );
      return run;
    }),
  );
cli
  .command("security-audit <runId>")
  .description(
    "Advisory AI security audit of a stopped run's change on Cloudflare's security-audit method: the configured auditor (graph-engine auditor), or else the reviewer, hunts for candidate vulnerabilities in the run's diff, then a separate verifier call per candidate (at most 10, reserved first) rejects it or reports it as needing validation; a finding is confirmed only when the verifier's reproducer test fails as expected in the offline verification sandbox (no network, a registered image, a temporary copy of the run's snapshot). Findings follow Cloudflare's report schema; the audit never gates, completes or fails a run",
  )
  .action(async (runId) => {
    const engine = await GraphEngine.open(root());
    try {
      // Ctrl-C, SIGTERM or SIGHUP cancels the audit's model calls.
      const audited = await cancellableScan(
        "Cancelling the security audit...\n",
        (signal) => engine.securityAudit(runId, { signal }),
      );
      if (audited) print(audited.result);
    } finally {
      await engine.close();
    }
  });
cli
  .command("resume <runId>")
  .description("Resume a stopped or interrupted run")
  .option(
    "--reconciled",
    "Acknowledge review of the retained workspace and external effects",
  )
  .action((runId, options) =>
    withRunEngine(async (engine) => {
      await engine.resume(runId, Boolean(options.reconciled));
      return noteFailedRun(await engine.wait(runId));
    }),
  );
cli
  .command("memory-add <text>")
  .description(
    "Propose a private project memory; a person accepts it with memory-accept. An accepted requirement or constraint reaches a cloud client or worker only when it cites source evidence inside exportPaths (--source) and is shared and authorized for export (memory-share, memory-export-authorize)",
  )
  .addOption(
    new Option("--kind <kind>", "Memory category")
      .choices([
        "observation",
        "decision",
        "requirement",
        "constraint",
        "solution",
      ])
      .default("observation"),
  )
  .option(
    "--source <path#Lstart-Lend>",
    "Cite lines of a repository file as evidence, for example src/api.ts#L10-L24; resolved against the current index snapshot. Repeat for more sources",
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .option(
    "--supersedes <id>",
    "The accepted memory this proposal replaces; accepting the proposal retires it",
  )
  .option(
    "--valid-until <iso>",
    "When the memory stops applying, as an ISO 8601 date-time with a time zone (for example 2026-12-31T23:59:59Z); once it passes, context leaves the memory out",
  )
  .option(
    "--valid-from <iso>",
    "When the memory starts to apply, as an ISO 8601 date-time with a time zone; before it, context leaves the memory out. A successor cannot start before the memory it replaces",
  )
  .action((text, options) =>
    withEngine(async (engine) => {
      const kind = z
        .enum([
          "observation",
          "decision",
          "requirement",
          "constraint",
          "solution",
        ])
        .parse(options.kind);
      const sources = (options.source as string[]).map(parseSourceLocation);
      const memory = await engine.context.proposeMemory({
        text,
        kind,
        sources,
        ...(options.supersedes !== undefined
          ? { supersedes: options.supersedes as string }
          : {}),
        ...(options.validUntil !== undefined
          ? { validUntil: options.validUntil as string }
          : {}),
        ...(options.validFrom !== undefined
          ? { validFrom: options.validFrom as string }
          : {}),
      });
      // Mandatory memory blocks cloud consumers until it can be exported.
      const policy = engine.config.policy;
      if (
        (kind === "constraint" || kind === "requirement") &&
        policy.inference !== "local" &&
        policy.network !== "deny"
      ) {
        const outside = memory.sources
          .map((source) => source.path)
          .filter(
            (file) =>
              !isAllowedPath(file, policy, true) || containsSecret(file),
          );
        if (!memory.sources.length)
          console.error(
            `warning: this ${kind} cites no --source, so once accepted it cannot be authorized for cloud export, and cloud clients and workers are refused until it is superseded by a sourced memory`,
          );
        else if (outside.length)
          console.error(
            `warning: ${outside.filter((file) => !containsSecret(file)).join(", ") || "a source"} is outside exportPaths, so once accepted this ${kind} cannot be authorized for cloud export, and cloud clients and workers are refused; local workers still receive it`,
          );
      }
      return memory;
    }),
  );
cli
  .command("memories")
  .description("List memories and memory proposals")
  .action(() => withEngine((engine) => engine.context.listMemories()));
cli
  .command("memory-accept <id>")
  .description("Accept a proposed memory so context can include it")
  .option(
    "--valid-until <iso>",
    "Set or replace the proposal's expiry, as an ISO 8601 date-time with a time zone; once it passes, context leaves the memory out",
  )
  .option(
    "--valid-from <iso>",
    "Set or replace the proposal's start, as an ISO 8601 date-time with a time zone; before it, context leaves the memory out",
  )
  .action((id, options) =>
    withEngine((engine) =>
      memoryAcceptCommand(
        engine,
        id,
        {
          ...(options.validUntil !== undefined
            ? { validUntil: options.validUntil as string }
            : {}),
          ...(options.validFrom !== undefined
            ? { validFrom: options.validFrom as string }
            : {}),
        },
        ownerGate,
      ),
    ),
  );
cli
  .command("memory-reject <id>")
  .description(
    "Decline a proposed memory with a reason; it stays on record but is never accepted or retrieved",
  )
  .requiredOption("--reason <text>", "Why the proposal is rejected")
  .action((id, options) =>
    withEngine((engine) => engine.context.rejectMemory(id, options.reason)),
  );
cli
  .command("memory-assertions <id> <json>")
  .description(
    "Attach explicitly reviewed structured assertions to a proposed memory; does not accept it",
  )
  .action((id, file) =>
    withEngine(async (engine) =>
      engine.context.setMemoryAssertions(
        id,
        await readFlagJson("<file>", file),
      ),
    ),
  );
cli
  .command("memory-share <id>")
  .description(
    "Write an accepted memory to .graph/knowledge/<id>.json for review and commit; sharing does not authorize cloud export",
  )
  .action((id) => withEngine((engine) => engine.context.promoteMemory(id)));
cli
  .command("memory-export-authorize <id>")
  .description(
    "Authorize cloud export of one accepted, shared memory's exact text; without --sha256, print the text and its SHA-256 for review. The memory must cite source evidence inside exportPaths; replace one that does not with memory-add --source <path#Lstart-Lend> --supersedes <id>",
  )
  .option(
    "--sha256 <hex>",
    "SHA-256 of the exact memory text, echoed back after review",
  )
  .action((id, options) =>
    withEngine((engine) =>
      options.sha256
        ? memoryExportAuthorizeCommand(engine, id, options.sha256, ownerGate)
        : engine.context.memoryExportReview(id),
    ),
  );
cli
  .command("memory-export-revoke <id>")
  .description(
    "Withdraw every recorded cloud-export authorization for one memory",
  )
  .action((id) =>
    withEngine((engine) => engine.context.revokeMemoryExport(id)),
  );
cli
  .command("memory-import")
  .description("Import shared memories committed under .graph/knowledge/")
  .action(() => withEngine((engine) => engine.context.importSharedMemories()));
cli
  .command("decisions")
  .description("List recorded decisions")
  .action(() => withEngine(async (engine) => engine.store.decisions()));
cli
  .command("evaluation-export <mapping> <output>")
  .requiredOption(
    "--dataset <id>",
    "Evaluation dataset ID to record in the export",
  )
  .description(
    "Export observed decisions with explicit decision-ID/task-ID mappings; does not invent expected labels",
  )
  .action((mapping, output, options) =>
    withEngine(async (engine) => {
      const taskIds = await readFlagJson<Record<string, string>>(
        "<mapping>",
        mapping,
      );
      const records = engine.store
        .decisions()
        .filter((record) => Object.hasOwn(taskIds, record.id));
      const draft = exportEvaluationDraft(records, {
        datasetId: options.dataset,
        taskIds,
      });
      const { open } = await import("node:fs/promises");
      const file = await open(path.resolve(output), "wx", 0o600);
      try {
        await file.writeFile(JSON.stringify(draft, null, 2));
      } finally {
        await file.close();
      }
      return {
        output: path.resolve(output),
        observations: draft.observations.length,
      };
    }),
  );
cli
  .command("evaluation-labels <input> <output>")
  .description(
    "Join {draft,provenance,labels} for analysis only; unsigned labels confer no promotion authority",
  )
  .action(async (input, output) => {
    const dataset = importEvaluationLabels(
      await readFlagJson("<input>", input),
    );
    const { open } = await import("node:fs/promises");
    const file = await open(path.resolve(output), "wx", 0o600);
    try {
      await file.writeFile(JSON.stringify(dataset, null, 2));
    } finally {
      await file.close();
    }
    print({
      output: path.resolve(output),
      rows: dataset.rows.length,
      promotionEligible: false,
    });
  });
cli
  .command("evaluate <json>")
  .description(
    "Evaluate labeled calibration/held-out outcomes; does not fabricate benchmark results",
  )
  .option(
    "--promote",
    "Rejected until a signed promotion-bound importer and sealed held-out workflow exist",
  )
  .action(async (file, options) => {
    if (options.promote) throw new Error(PROMOTION_IMPORT_BLOCKED);
    const rows = await readFlagJson<EvaluationRow[]>("<file>", file);
    const report = evaluateDecisions(rows);
    print({
      ...report,
      promotionEligible: false,
      authorityStatus: "unverified",
    });
  });
const promotion = cli
  .command("promotion")
  .description(
    "Verify-only promotion tooling; never signs, writes grants or confers authority",
  );
promotion
  .command("prepare-grant <bundle>")
  .description(
    "Verify a promotion bundle in order and emit unsigned grant requests; stops at the first refusal",
  )
  .action(async (bundle) => {
    const result = await preparePromotionGrantRequest(root(), bundle);
    if (result.outcome === "refused") {
      // A refusal is an outcome, not a failure to report as a difficulty.
      process.stderr.write(`${JSON.stringify(result, null, 2)}\n`);
      process.exitCode = 1;
      return;
    }
    print(result);
  });
const anchorRefused = (refusal: string, detail: string) => {
  // A refusal is an outcome, not a failure to report as a difficulty.
  process.stderr.write(`${refusal}\n${detail}\n`);
  process.exitCode = 1;
};
promotion
  .command("anchor-prepare")
  .description(
    "Write a trust anchor from the owner's public keys to a new file and print the sudo commands that install it; never runs them",
  )
  .option("--key-dir <dir>", "Directory holding <role>.pub.pem")
  .option("--out <file>", "New file to write (default: the user data dir)")
  .action(async (options) => {
    const keyDir = options.keyDir ? path.resolve(options.keyDir) : undefined;
    let prepared;
    try {
      prepared = await preparePromotionTrustAnchor({
        projectRoot: root(),
        keyDir,
        out: options.out ? path.resolve(options.out) : undefined,
      });
    } catch (error) {
      if (error instanceof PromotionAnchorRefusalError)
        return anchorRefused(error.code, error.message);
      throw error;
    }
    const followUp = anchorFollowUpCommands(keyDir);
    const lines = [
      `Wrote ${prepared.file}`,
      `Anchor SHA-256: ${prepared.anchorSha256}`,
      ...OWNER_KEY_ROLES.map(
        (role) =>
          `${role} key SHA-256: ${prepared.anchor[`${role}Keys`][0]!.publicKeySha256}`,
      ),
      `Rekor log ID: ${prepared.anchor.rekor.logId}`,
      "",
      "Check the fingerprints above against your keys, then install it yourself:",
      "",
      ...prepared.installCommands.map((command) => `  ${command}`),
      "",
      `The last command must print ${prepared.anchorSha256}.`,
      `Then check it: ${followUp.verify}`,
      `and enroll it: ${followUp.enroll}`,
    ];
    process.stdout.write(`${lines.join("\n")}\n`);
  });
promotion
  .command("anchor-verify")
  .description(
    "Check the installed trust anchor read-only: owner, mode, canonical form and key fingerprints",
  )
  .option("--key-dir <dir>", "Directory holding <role>.pub.pem")
  .action(async (options) => {
    const result = await verifyInstalledPromotionTrustAnchor({
      keyDir: options.keyDir ? path.resolve(options.keyDir) : undefined,
    });
    if (result.outcome === "refused")
      return anchorRefused(result.refusal, result.detail);
    process.stdout.write(`OK ${result.path} ${result.anchorSha256}\n`);
  });
promotion
  .command("enroll")
  .description(
    "Record the verified anchor's witness and signer fingerprints locally and initialise the Rekor high-water mark (one read-only request to the anchor's Rekor host)",
  )
  .option("--key-dir <dir>", "Directory holding <role>.pub.pem")
  .action(async (options) => {
    const result = await enrollPromotionTrustAnchor({
      keyDir: options.keyDir ? path.resolve(options.keyDir) : undefined,
    });
    if (result.outcome === "refused")
      return anchorRefused(result.refusal, result.detail);
    print(result);
  });
cli
  .command("serve")
  .description("Serve the local dashboard on a loopback port")
  .option("--port <number>", "Loopback port", "4317")
  .option("--log-requests", "Write one JSON line per request to stderr")
  .action(async (options) => {
    const port = z.coerce
      .number()
      .int()
      .min(0)
      .max(65535)
      .safeParse(options.port);
    if (!port.success)
      throw new Error(
        `--port must be a whole number from 0 to 65535, not ${options.port}`,
      );
    const engine = await GraphEngine.open(root());
    const { app, token, address } = await closeOnFailure(engine, async () => {
      const server = createServer(engine, undefined, {
        logRequests: options.logRequests === true,
      });
      try {
        return {
          ...server,
          address: await server.app.listen({
            host: "127.0.0.1",
            port: port.data,
          }),
        };
      } catch (error) {
        await server.app.close();
        throw error;
      }
    });
    process.stdout.write(`${address}/#token=${token}\n`);
    closeOnStopSignal(
      "Stopping the dashboard; cancelling the runs it started...\n",
      async () => {
        try {
          await app.close();
        } finally {
          await engine.close();
        }
      },
    );
  });
cli
  .command("mcp")
  .description("Serve this project's tools to an MCP client over stdio")
  .option(
    "--client <kind>",
    "Declare whether the consuming model is local or cloud-backed",
    "cloud",
  )
  .option(
    "--allow-tool <name>",
    `Expose one optional tool; repeat for more (${MCP_OPTIONAL_TOOLS.join(", ")})`,
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .option(
    "--allow-run",
    "Alias for --allow-tool run_start, run_cancel, plan_create and plan_decompose",
  )
  .option(
    "--allow-run-status",
    "Alias for --allow-tool run_status, run_list and run_events (run status, usage, commit and PR metadata); a local client has them by default",
  )
  .option(
    "--tool-hashes <file>",
    "A JSON file mapping tool names to definition SHA-256s (as mcp-tools --hashes prints them); refuse to start when an exposed tool is unpinned or differs. Checked in addition to the project's mcp.toolHashes",
  )
  .action(async (options) => {
    const serverOptions = mcpServerOptions(options);
    const pins = await toolHashPinsFile(options.toolHashes);
    const engine = await GraphEngine.open(root());
    const server = await closeOnFailure(engine, () =>
      serveMcp(engine, {
        ...serverOptions,
        toolHashPins: [
          ...projectToolHashPins(engine.config),
          ...(pins ? [pins] : []),
        ],
      }),
    );
    // Output goes to stderr: stdout carries the MCP stream.
    closeOnStopSignal(
      "Stopping the MCP server; cancelling the runs it started...\n",
      async () => {
        try {
          await server.close();
        } finally {
          await engine.close();
        }
      },
    );
  });
cli
  .command("mcp-tools")
  .description(
    "List the tools an MCP server started with these options would expose, and with --hashes each one's definition SHA-256 (name, description and input schema), so an operator can pin them in the project's mcp.toolHashes or a --tool-hashes file",
  )
  .option("--client <kind>", "local or cloud", "cloud")
  .option(
    "--allow-tool <name>",
    "Count one optional tool as enabled; repeat for more",
    (value: string, previous: string[]) => [...previous, value],
    [] as string[],
  )
  .option("--allow-run", "As for mcp")
  .option("--allow-run-status", "As for mcp")
  .option("--hashes", "Include each tool's definition SHA-256")
  .option(
    "--all-configurations",
    "With --hashes, list every tool a local or cloud server could expose with any optional tool enabled: the set the project's mcp.toolHashes needs to pin when more than one configuration will be started",
  )
  .action(async (options) => {
    const serverOptions = mcpServerOptions(options);
    if (options.allConfigurations && !options.hashes)
      throw new Error("--all-configurations needs --hashes");
    await withEngine(async (engine) => {
      if (options.allConfigurations) return mcpToolHashUnion(engine);
      const hashes = mcpToolHashes(createMcpServer(engine, serverOptions));
      return options.hashes ? hashes : Object.keys(hashes);
    });
  });
cli
  .command("feedback [note...]")
  .description(
    "Show a report for the maintainers (version, command, difficulty kinds, platform, your note) and, if you agree, open it as a public GitHub issue under your account",
  )
  .option("--log", "Include the difficulty kinds recorded on this machine")
  .action(async (note: string[], options) => {
    const log = options.log ? await readDifficulties() : undefined;
    const report = buildFeedbackReport({
      engineVersion: ENGINE_VERSION,
      command: "feedback",
      commands: commandNames(),
      kinds: log
        ? Object.entries(log.kinds).map(([kind, entry]) => ({
            kind: kind as ErrorKind,
            count: entry.count,
          }))
        : [],
      note: note.join(" "),
    });
    const io = terminalIo();
    if (!io.interactive) {
      print({
        report: feedbackReportText(report),
        issue: feedbackIssueUrl(report),
      });
      return;
    }
    await offerFeedback(report, io);
  });
cli
  .command("feedback-config [setting]")
  .description(
    "Show automatic feedback settings, or persist on/off locally; GRAPH_ENGINE_NO_FEEDBACK=1 always disables it",
  )
  .action(async (setting: string | undefined) => {
    if (setting !== undefined) {
      if (setting !== "on" && setting !== "off")
        throw new Error("feedback-config setting must be on or off");
      await setAutomaticFeedbackEnabled(setting === "on");
    }
    print(await readAutomaticFeedbackSettings());
  });
cli
  .command("feedback-log")
  .description(
    "Show the difficulty kinds recorded on this machine (kinds, counts and times only)",
  )
  .option("--clear", "Delete the local log")
  .action(async (options) => {
    if (options.clear) await clearDifficulties();
    print(await readDifficulties());
  });

// Feedback: a run that failed, or an ordinary command that errored, is recorded
// as a difficulty kind locally when enabled. Automatic submission also requires
// current project network policy and the transport's independent safety gates.
// A command that waited for a run also exits with that run's code
// (runExitCode): 0 only when it succeeded.
let failedRunError: string | undefined;
function noteFailedRun<T extends { status: RunStatus; error?: string | null }>(
  run: T,
): T {
  if (run.status === "failed" && run.error) failedRunError = run.error;
  process.exitCode = runExitCode(run.status);
  return run;
}
function commandNames(): string[] {
  return cli.commands.map((command) => command.name());
}
function topLevelCommand(action: Command): string {
  let command = action;
  while (command.parent && command.parent !== cli) command = command.parent;
  return command.name();
}
function currentCommand(): string | undefined {
  if (activeCommand) return activeCommand;
  const names = new Set(commandNames());
  return process.argv.slice(2).find((arg) => names.has(arg));
}
function automaticFeedbackCommand(command: string | undefined): boolean {
  return ![
    "feedback",
    "feedback-config",
    "feedback-log",
    "mcp",
    "serve",
    "watch",
    // Promotion refusals have an exact machine-readable stderr protocol.
    // Exclude the namespace, including future nested actions, before any notice.
    "promotion",
  ].includes(command ?? "");
}
let automaticFeedbackNoticeShown = false;
function notifyAutomaticFeedback(message: string): void {
  if (message === automaticFeedbackNotice()) {
    if (automaticFeedbackNoticeShown) return;
    // Once per user data directory: a marker records the first print.
    if (automaticFeedbackNoticeRecorded()) return;
    automaticFeedbackNoticeShown = true;
    recordAutomaticFeedbackNotice();
  }
  process.stderr.write(message.endsWith("\n") ? message : `${message}\n`);
}
function terminalIo(): FeedbackIo {
  return {
    // A person at a terminal, not a CI job or an agent's pseudo-terminal.
    interactive: Boolean(
      process.stdin.isTTY && process.stderr.isTTY && !process.env.CI,
    ),
    ask: async (question) => {
      const prompt = createInterface({
        input: process.stdin,
        output: process.stderr,
      });
      try {
        // No answer within two minutes is a no.
        return await prompt.question(question, {
          signal: AbortSignal.timeout(120_000),
        });
      } catch {
        return "";
      } finally {
        prompt.close();
      }
    },
    write: (text) => process.stderr.write(text),
    open: async (url) => {
      const [command, args] =
        process.platform === "darwin"
          ? ["open", [url]]
          : process.platform === "win32"
            ? // Not through cmd, which would split the URL at each "&".
              ["rundll32", ["url.dll,FileProtocolHandler", url]]
            : ["xdg-open", [url]];
      const child = spawn(command, args, { detached: true, stdio: "ignore" });
      child.on("error", () => undefined);
      child.unref();
    },
  };
}
async function handleDifficulty(message: string): Promise<void> {
  const kind = classifyError(message);
  const command = currentCommand();
  if (!automaticFeedbackCommand(command)) return;
  try {
    if (!(await readAutomaticFeedbackSettings()).enabled) return;
    await recordDifficulty(kind);
    const controller = new AbortController();
    const release = onStopSignal(() => controller.abort());
    try {
      const feedback = await submitAutomaticFeedback({
        engineVersion: ENGINE_VERSION,
        command,
        kind,
        readPolicy: async () => (await loadProject(root())).policy,
        notify: notifyAutomaticFeedback,
        signal: controller.signal,
      });
      if (feedback.status === "submitted")
        process.stderr.write(
          `Automatic feedback submitted: ${feedback.issueUrl}\n`,
        );
    } finally {
      release();
    }
  } catch {
    // Feedback never changes a command's outcome.
  }
}

cli
  .parseAsync()
  .then(async () => {
    if (failedRunError) await handleDifficulty(failedRunError);
  })
  .catch(async (error) => {
    // A person at this machine also sees detail kept from cloud clients,
    // such as the names of files Git skips checking.
    process.stderr.write(`${localErrorMessage(error)}\n`);
    process.exitCode = 1;
    // Declining to act without the owner is no failure to report.
    if (error instanceof OwnerGateRefusal) return;
    await handleDifficulty(errorMessage(error));
  });
