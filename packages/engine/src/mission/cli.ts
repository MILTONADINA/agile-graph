import { loadBoard } from "./board.js";
import { constants } from "node:fs";
import { runGit } from "./git.js";
import { lstat, mkdir, open, realpath, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Option, type Command } from "commander";
import { redact } from "../policy.js";
import { append, knownIds, logPath, text } from "./store.js";
import { authorModels, latestBuildOf } from "./lifecycle.js";
import { beatJob, finishJob, readJobs, startJob } from "./job.js";
import {
  defaultCollectors,
  localTimestamp,
  parseStories,
  safeRead,
  streamLines,
} from "./collectors.js";
import { MAX_ANOMALY_LOG_BYTES, isAnomalyId } from "./anomaly-log.js";
import { ITEM_ID } from "./roadmap.js";
import { loadConfig } from "./config.js";
import { acceptCheck } from "./accept.js";
import { hookStop, readHarnessInput } from "./hook.js";
import {
  addAnomaly,
  defaultJudgementRunner,
  recordAnomalies,
} from "./judgement.js";
import { JUDGEMENT_PROMPT } from "./judgement-prompt.js";
import { CHECK_IDS, type Collectors, type MissionBoard } from "./types.js";
import {
  DEFAULT_INTERVAL_SECONDS,
  FENCE_EXIT,
  MAX_INTERVAL_SECONDS,
  MIN_INTERVAL_SECONDS,
  runWatch,
  type WatchDeps,
} from "./watch.js";

type Checkout =
  | { kind: "repository"; dir: string; common: string }
  | { kind: "none" }
  | { kind: "unverified" };

/** Whether a `.git` entry exists in the directory or any ancestor of it. */
async function hasGitEntry(directory: string): Promise<boolean> {
  let current = path.resolve(directory);
  for (;;) {
    try {
      await lstat(path.join(current, ".git"));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/**
 * The checkout a directory physically belongs to, discovered with a clean
 * environment. A directory with no `.git` entry on its way to the filesystem
 * root is no repository; one where discovery fails despite an entry is
 * unverified, and the guard fails closed on it.
 */
async function checkoutOf(directory: string): Promise<Checkout> {
  try {
    const { code, stdout } = await runGit([
      "-C",
      directory,
      "rev-parse",
      "--path-format=absolute",
      "--git-dir",
      "--git-common-dir",
    ]);
    if (code !== 0) throw new Error("git could not read the directory");
    const [dir, common] = stdout.split("\n");
    if (!dir || !common) return { kind: "unverified" };
    return {
      kind: "repository",
      dir: await realpath(dir),
      common: await realpath(common),
    };
  } catch {
    return (await hasGitEntry(directory))
      ? { kind: "unverified" }
      : { kind: "none" };
  }
}

/**
 * Whether the directory lies in a linked git worktree: its own checkout is
 * one, or a directory on its way to the filesystem root holds a `.git` entry
 * of a linked worktree, or of a checkout whose `.git` file borrows another
 * checkout's git directory. A repository nested inside a linked worktree is
 * still inside it.
 */
async function placeOf(
  directory: string,
): Promise<"linked" | "unverified" | "ok"> {
  const own = await checkoutOf(directory);
  if (own.kind === "unverified") return "unverified";
  if (own.kind === "repository" && own.dir !== own.common) return "linked";
  let current = await realpath(directory).catch(() => path.resolve(directory));
  for (;;) {
    const entry = path.join(current, ".git");
    if (await lstat(entry).catch(() => null)) {
      const checkout = await checkoutOf(current);
      if (checkout.kind !== "repository") return "unverified";
      if (checkout.dir !== checkout.common) return "linked";
      if (
        path.basename(checkout.dir) === ".git" &&
        checkout.dir !== (await realpath(entry).catch(() => entry))
      )
        return "linked";
    }
    const parent = path.dirname(current);
    if (parent === current) return "ok";
    current = parent;
  }
}

/** Refuses a write from, or aimed at, a linked git worktree. */
export type WriteGuard = (root: string) => Promise<void>;

/**
 * The write-context guard. Evidence is written only by the orchestrator's own
 * checkout: a linked worktree (where a worker runs) is refused, whether it is
 * the invocation's working directory or the target root. The engine marks every
 * worker process it spawns with `GRAPH_ENGINE_WORKER`, and a process carrying
 * that marker is refused wherever it runs.
 */
export function writeContextGuard(
  options: { cwd?: () => string; env?: NodeJS.ProcessEnv } = {},
): WriteGuard {
  return async (root) => {
    const marker = (options.env ?? process.env).GRAPH_ENGINE_WORKER;
    if (marker !== undefined && marker !== "")
      throw new Error(
        "Refused: this process is a managed worker (GRAPH_ENGINE_WORKER is set); mission evidence is written only by the orchestrator",
      );
    const places = [
      ["working directory", (options.cwd ?? process.cwd)()],
      ["target root", root],
    ] as const;
    for (const [label, directory] of places) {
      const place = await placeOf(directory);
      if (place === "unverified")
        throw new Error(
          `Refused: could not verify the checkout of the ${label}; mission evidence is written only from the primary checkout`,
        );
      if (place === "linked")
        throw new Error(
          `Refused: the ${label} is a linked git worktree; mission evidence is written only from the primary checkout`,
        );
    }
  };
}

function nextLesson(prior: string): number {
  let maximum = 0;
  for (const line of prior.split("\n")) {
    if (!line.trim()) continue;
    const entry: unknown = JSON.parse(line);
    const n = (entry as { n?: unknown } | null)?.n;
    if (!Number.isSafeInteger(n) || (n as number) < 1)
      throw new Error("Invalid lesson number in mission log");
    maximum = Math.max(maximum, n as number);
  }
  if (!Number.isSafeInteger(maximum + 1))
    throw new Error("Lesson number exhausted");
  return maximum + 1;
}

/** Whether the whole anomalies log holds a valid entry with this id. */
async function anomalyRecorded(
  root: string,
  config: { dir: string; anomalies: string },
  id: string,
): Promise<boolean> {
  const lines = await streamLines(
    root,
    `${config.dir}/${config.anomalies}`,
    MAX_ANOMALY_LOG_BYTES,
  );
  if (!lines) return false;
  for await (const line of lines)
    try {
      if ((JSON.parse(line) as { id?: unknown } | null)?.id === id) return true;
    } catch {
      /* a malformed line names nothing */
    }
  return false;
}

const print = (value: string) => process.stdout.write(`${redact(value)}\n`);
const json = (value: unknown) => print(JSON.stringify(value, null, 2));
const bar = (score: number) => {
  const share = Math.max(0, Math.min(100, score));
  const filled = Math.round(share / 5);
  return `[${"#".repeat(filled)}${"-".repeat(20 - filled)}] ${share.toFixed(1)}%`;
};

/** Register without collecting anything; tests can inject entirely local probes. */
export function registerMissionCommands(
  program: Command,
  injected?: Collectors,
  guard: WriteGuard = writeContextGuard(),
  watching: Partial<
    Pick<WatchDeps, "sleep" | "runJudgement" | "endpoint">
  > = {},
): Command {
  const mission = program
    .command("mission")
    .description("Evidence-backed mission board");
  const command = (name: string) =>
    mission
      .command(name)
      .option("--root <path>", "Project root", process.cwd())
      .configureOutput({
        outputError: (message, write) => write(redact(message)),
      });
  const run = (action: () => Promise<void>) => async () => {
    process.exitCode = 0;
    try {
      await action();
    } catch (error) {
      process.stderr.write(
        `${redact(error instanceof Error ? error.message : String(error))}\n`,
      );
      process.exitCode = 2;
    }
  };
  const board = (root: string): Promise<MissionBoard> =>
    loadBoard(root, injected ?? defaultCollectors(root));
  const status = command("status").description(
    "Print the checks that are not green; exits 1 when one is red, 0 otherwise, 2 on an error",
  );
  status.action(
    run(async () => {
      const result = await board(path.resolve(status.opts().root));
      for (const check of result.checks) {
        if (check.status !== "green")
          print(
            `${check.id}  ${redact(check.detail)
              .replace(/[\r\n]/g, " ")
              .slice(0, 160)}`,
          );
      }
      process.exitCode = result.checks.some((check) => check.status === "red")
        ? 1
        : 0;
    }),
  );
  const owed = command("owed")
    .description(
      "List the unanswered items owed to the owner; with --ack, record that the owner has seen one",
    )
    .option(
      "--ack <id>",
      "Record that the owner has seen this note; it stays open",
    )
    .option("--note <text>", "With --ack: what the owner said or will do");
  owed.action(
    run(async () => {
      const result = await board(path.resolve(owed.opts().root));
      if (owed.opts().ack !== undefined) {
        const id = text(owed.opts().ack, "Item");
        const note = text(owed.opts().note, "Note");
        const root = path.resolve(owed.opts().root);
        await guard(root);
        const config = await loadConfig(root);
        if (!result.owed.some((item) => item.kind === "note" && item.id === id))
          throw new Error(
            "Unknown item: it is not an open note owed to the owner",
          );
        await append(root, `${config.dir}/${config.answers}`, () => ({
          anomaly: id,
          note,
          at: localTimestamp((injected ?? defaultCollectors(root)).now()),
          ack: true,
        }));
        print(`acknowledged ${id}`);
        return;
      }
      for (const item of result.owed)
        print(
          redact(`${item.id}  ${item.what}  Next: ${item.next}`).replace(
            /[\r\n]+/g,
            " ",
          ),
        );
      process.exitCode = 0;
    }),
  );
  const bars = command("bars").description(
    "Print the progress bars for the whole mission; exits 0, or 2 on an error",
  );
  bars.action(
    run(async () => {
      const result = await board(path.resolve(bars.opts().root));
      const launch = result.headline.launch;
      if (launch)
        print(
          `To launch: ${launch.name.replace(/[\r\n]/g, " ")} by ${launch.target}`,
        );
      print(`Overall  ${bar(result.headline.provenShare)}`);
      for (const milestone of result.milestones)
        print(
          `${milestone.name.replace(/[\r\n]/g, " ")} ${milestone.target}  ${bar(milestone.score)}`,
        );
    }),
  );
  const launchCommand = command("launch").description(
    "Print the launch definition and which lines are met; exits 1 when no launch is set or a line is open, 0 otherwise, 2 on an error",
  );
  launchCommand.action(
    run(async () => {
      const result = await board(path.resolve(launchCommand.opts().root));
      if (!result.launch) {
        print("No launch is set in the roadmap");
        process.exitCode = 1;
        return;
      }
      if (result.launch.definition.length === 0) {
        print("The launch has no definition lines");
        process.exitCode = 1;
        return;
      }
      for (const line of result.launch.definition)
        print(
          `[${line.met ? "met" : "open"}] ${line.text.replace(/[\r\n]/g, " ")}  ${line.detail.replace(/[\r\n]/g, " ")}`,
        );
      process.exitCode = result.launch.definition.some((line) => !line.met)
        ? 1
        : 0;
    }),
  );
  const roadmap = command("roadmap-check").description(
    "Check the roadmap against its evidence; exits 1 when a problem is found, 0 otherwise, 2 on an error",
  );
  roadmap.action(
    run(async () => {
      const result = await board(path.resolve(roadmap.opts().root));
      let failed = false;
      const uses = new Map<string, number>();
      for (const milestone of result.milestones)
        for (const item of milestone.items)
          uses.set(item.id, (uses.get(item.id) ?? 0) + 1);
      for (const milestone of result.milestones) {
        for (const item of milestone.items) {
          // Only a claim above the counted progress, or an invalid item,
          // fails: an item at progress 0 with no evidence claims nothing.
          const over =
            Number.isFinite(item.progress) &&
            item.progress > item.countedProgress;
          const invalid =
            typeof item.id !== "string" ||
            !ITEM_ID.test(item.id) ||
            (uses.get(item.id) ?? 0) > 1 ||
            item.flags.includes("invalid weight or progress");
          if (!over && !invalid) continue;
          failed = true;
          print(
            `${milestone.name} / ${item.name}  ${item.flags.join("; ") || "Evidence does not resolve"}`,
          );
        }
      }
      if (!result.milestones.length) {
        failed = true;
        print("roadmap  No roadmap milestones available");
      }
      process.exitCode = failed ? 1 : 0;
    }),
  );
  const storyList = command("stories").description(
    "List the stories and how far each has got; exits 0, or 2 on an error",
  );
  storyList.action(
    run(async () => {
      const result = await board(path.resolve(storyList.opts().root));
      for (const entry of result.stories) {
        const stage = entry.stages.find((s) => s.stage === entry.current);
        print(
          `${entry.id}  ${entry.current}  ${stage ? stage.state : "done"}`.replace(
            /[\r\n]/g,
            " ",
          ),
        );
      }
    }),
  );
  const full = command("board")
    .description("Print the whole board as JSON; exits 0, or 2 on an error")
    .option("--json", "Print the full board as JSON");
  full.action(
    run(async () => {
      json(await board(path.resolve(full.opts().root)));
    }),
  );

  const disposition = command("disposition [job-id] [kind]")
    .description(
      "Record what was done with a finished job: ACCEPT, FIX, REDO or NO-WORK; exits 2 on invalid input",
    )
    .option("--evidence <text>", "Evidence for the disposition")
    .option(
      "--break <text>",
      "ACCEPT only: the deliberate break that was tried and that the tests caught",
    )
    .addOption(
      Object.assign(
        new Option(
          "--no-break <reason>",
          "ACCEPT only: why a deliberate break is not meaningful here (documents, a lockfile-only update)",
        ),
        { negate: false },
      ),
    );
  disposition.action(async (id: string | undefined, kind: string | undefined) =>
    run(async () => {
      text(id, "Job ID");
      if (!["ACCEPT", "FIX", "REDO", "NO-WORK"].includes(kind ?? ""))
        throw new Error("Disposition must be ACCEPT, FIX, REDO, or NO-WORK");
      const evidence = text(disposition.opts().evidence, "Evidence");
      const broke: string | undefined = disposition.opts().break;
      const noBreak: string | undefined = disposition.opts().noBreak;
      if (broke !== undefined && noBreak !== undefined)
        throw new Error("Give --break or --no-break, not both");
      if (kind !== "ACCEPT" && (broke !== undefined || noBreak !== undefined))
        throw new Error("--break and --no-break are for ACCEPT only");
      const breakText =
        broke === undefined ? undefined : text(broke, "Break").trim();
      const noBreakText =
        noBreak === undefined ? undefined : text(noBreak, "Reason").trim();
      const root = path.resolve(disposition.opts().root);
      await guard(root);
      const config = await loadConfig(root);
      const at = localTimestamp((injected ?? defaultCollectors(root)).now());
      if (
        !(await knownIds(root, `${config.dir}/${config.jobs}`, "id")).has(id!)
      )
        throw new Error("Unknown job id: it is not in the jobs log");
      await append(root, `${config.dir}/${config.dispositions}`, () => ({
        id,
        disposition: kind,
        evidence,
        ...(breakText ? { break: breakText } : {}),
        ...(noBreakText ? { noBreak: noBreakText } : {}),
        at,
      }));
    })(),
  );
  const hold = command("hold <pr-number>")
    .description(
      "Stack a pull request under another so its checks are not counted while the upper one is open, or release it; exits 2 on invalid input",
    )
    .option(
      "--under <pr-number>",
      "The pull request whose checks cover this one",
    )
    .option("--reason <text>", "Why the pull request is stacked")
    .option("--release", "End the stacking hold on this pull request");
  hold.action(async (pr: string) =>
    run(async () => {
      const number = Number(pr);
      if (!Number.isInteger(number) || number < 1)
        throw new Error("The pull request number must be a positive integer");
      const o = hold.opts();
      const root = path.resolve(o.root);
      let under: number | undefined;
      let reason: string | undefined;
      if (o.release === true) {
        if (o.under !== undefined || o.reason !== undefined)
          throw new Error("--release takes neither --under nor --reason");
      } else {
        under = Number(o.under);
        if (!Number.isInteger(under) || under < 1)
          throw new Error("--under must be a pull request number");
        if (under === number)
          throw new Error("A pull request cannot be held under itself");
        reason = text(o.reason, "Reason");
      }
      await guard(root);
      const config = await loadConfig(root);
      const now = (injected ?? defaultCollectors(root)).now();
      const at = localTimestamp(now);
      const by = config.orchestrator?.model ?? "orchestrator";
      await append(root, `${config.dir}/${config.decisions}`, () => ({
        at,
        id: `hold-${number}-${now.getTime().toString(36)}`,
        kind: under === undefined ? "hold-release" : "hold",
        holdsPr: number,
        ...(under === undefined ? {} : { under, reason }),
        decision: under === undefined ? "release hold" : "hold",
        basis:
          under === undefined
            ? "stacking hold released"
            : `stacked under #${under}: ${reason}`,
        by,
      }));
    })(),
  );
  const lesson = command("lesson")
    .description("Record a lesson learned; exits 2 on invalid input")
    .option("--mistake <text>", "Mistake observed")
    .option("--rule <text>", "Rule learned")
    .option("--check <id>", "The self-check this lesson answers");
  lesson.action(
    run(async () => {
      const mistake = text(lesson.opts().mistake, "Mistake");
      const rule = text(lesson.opts().rule, "Rule");
      const checkId: string | undefined = lesson.opts().check;
      if (
        checkId !== undefined &&
        !(CHECK_IDS as readonly string[]).includes(checkId)
      )
        throw new Error(`--check must be one of ${CHECK_IDS.join(", ")}`);
      const root = path.resolve(lesson.opts().root);
      await guard(root);
      const config = await loadConfig(root);
      const at = localTimestamp((injected ?? defaultCollectors(root)).now());
      await append(root, `${config.dir}/${config.lessons}`, (prior) => ({
        n: nextLesson(prior),
        mistake,
        rule,
        at,
        ...(checkId ? { check: checkId } : {}),
      }));
    }),
  );
  const answer = command("answer [anomaly-id]")
    .description(
      "Close an anomaly of either class with a note; exits 2 on an unknown id or invalid input",
    )
    .option("--note <text>", "Answer note");
  answer.action(async (anomaly: string | undefined) =>
    run(async () => {
      text(anomaly, "Anomaly ID");
      if (!isAnomalyId(anomaly))
        throw new Error(
          "Anomaly id is not valid: use a-<time>-<8 hex digits> or a<number>",
        );
      const note = text(answer.opts().note, "Note");
      const root = path.resolve(answer.opts().root);
      await guard(root);
      const config = await loadConfig(root);
      const at = localTimestamp((injected ?? defaultCollectors(root)).now());
      if (!(await anomalyRecorded(root, config, anomaly)))
        throw new Error("Unknown anomaly id: it is not in the anomalies log");
      await append(root, `${config.dir}/${config.answers}`, () => ({
        anomaly,
        note,
        at,
      }));
    })(),
  );
  const review = command("review [story-id] [verdict]")
    .description(
      "Record a review verdict, approve or request-changes, for a story; exits 2 on invalid input",
    )
    .option("--by <who>", "Who reviewed: a model or a person")
    .option("--basis <text>", "What the verdict rests on")
    .option(
      "--job <id>",
      "The review job that gave the verdict; its model becomes the reviewer",
    );
  review.action(async (id: string | undefined, verdict: string | undefined) =>
    run(async () => {
      text(id, "Story ID");
      if (!["approve", "request-changes"].includes(verdict ?? ""))
        throw new Error("Verdict must be approve or request-changes");
      const basis = text(review.opts().basis, "Basis");
      const root = path.resolve(review.opts().root);
      await guard(root);
      const config = await loadConfig(root);
      const jobId: string | undefined = review.opts().job;
      let by: string;
      let reviewed: string | undefined;
      if (jobId !== undefined) {
        // The job must be a finished review of THIS story by a model that did
        // not build it; nothing is written for any other job.
        const jobs = await readJobs(root, config);
        const reviewJob = jobs.find((entry) => entry.id === jobId);
        if (!reviewJob)
          throw new Error("Unknown job id: it is not in the jobs log");
        if (reviewJob.state !== "done")
          throw new Error(
            `The review job has not finished (it is ${reviewJob.state}); only a finished job can give a verdict`,
          );
        if (reviewJob.role !== "reviewer" && reviewJob.role !== "verifier")
          throw new Error("The job is not a reviewer or verifier job");
        const target = jobs.find((entry) => entry.id === reviewJob.reviews);
        if (reviewJob.story !== id && target?.story !== id)
          throw new Error("The job does not review this story");
        const latestBuild = latestBuildOf(jobs, id!);
        if (latestBuild && reviewJob.reviews !== latestBuild.id)
          throw new Error(
            `The job reviewed ${reviewJob.reviews ?? "no build"}, not the latest build (${latestBuild.id}): review the latest build, then record the verdict`,
          );
        reviewed = latestBuild?.id;
        by = reviewJob.model;
        if (authorModels(jobs, id!).includes(by))
          throw new Error(
            "The reviewer model is the author model: a different model must review",
          );
        if (review.opts().by !== undefined && review.opts().by !== by)
          throw new Error("--by must match the model of --job, or be left out");
      } else by = text(review.opts().by, "By");
      const at = localTimestamp((injected ?? defaultCollectors(root)).now());
      if (!ITEM_ID.test(id!)) throw new Error("Story ID is not a valid id");
      // The same bounded parser the board uses: a file it refuses is refused here.
      let known: string[];
      try {
        const raw = await safeRead(root, `${config.dir}/${config.stories}`);
        if (raw === null) throw new Error("missing");
        known = parseStories(raw).map((entry) => entry.id);
      } catch {
        throw new Error(
          "The stories file is missing, unreadable or invalid; fix it before recording a review",
        );
      }
      if (!known.includes(id!))
        throw new Error("Unknown story id: it is not in the stories file");
      await append(root, `${config.dir}/${config.decisions}`, () => ({
        at,
        id,
        kind: "review",
        story: id,
        verdict,
        decision: verdict,
        basis,
        by,
        ...(jobId ? { job: jobId } : {}),
        ...(reviewed ? { reviewed } : {}),
      }));
    })(),
  );
  const reviewLog = command("review-log")
    .description(
      "Record the orchestrator's periodic review: findings and, with --score, the current proven share; exits 2 on invalid input",
    )
    .option(
      "--finding <text>",
      'One finding as "<severity>|<finding>|<action>"; repeat for more',
      (value: string, prior: string[] = []) => [...prior, value],
    )
    .option(
      "--score",
      "Record the proven share the board computes now (it cannot be typed)",
    );
  reviewLog.action(
    run(async () => {
      const root = path.resolve(reviewLog.opts().root);
      await guard(root);
      const config = await loadConfig(root);
      const findings = (
        (reviewLog.opts().finding as string[] | undefined) ?? []
      ).map((entry) => {
        const parts = entry.split("|");
        if (parts.length !== 3)
          throw new Error('A finding is "<severity>|<finding>|<action>"');
        return {
          severity: text(parts[0]!.trim(), "Severity"),
          finding: text(parts[1]!.trim(), "Finding"),
          action: text(parts[2]!.trim(), "Action"),
        };
      });
      if (findings.length > 200) throw new Error("At most 200 findings");
      const share =
        reviewLog.opts().score === true
          ? Math.round((await board(root)).headline.provenShare * 10) / 10
          : undefined;
      const at = localTimestamp((injected ?? defaultCollectors(root)).now());
      await append(root, `${config.dir}/${config.reviews}`, () => ({
        at,
        ...(share !== undefined ? { score: share } : {}),
        findings,
        lessons: [],
      }));
      print(`recorded a review with ${findings.length} findings`);
    }),
  );
  const jobCommand = mission
    .command("job")
    .description("Run work through the board: start, beat and finish a job");
  const jobSub = (name: string) =>
    jobCommand
      .command(name)
      .option("--root <path>", "Project root", process.cwd())
      .configureOutput({
        outputError: (message, write) => write(redact(message)),
      });
  const jobStart = jobSub("start").description(
    "Register a job and print its id; the clock stamps it. Exits 2 on invalid input",
  );
  jobStart
    .option(
      "--role <role>",
      "The role: engineer, analyst, reviewer, verifier, release or orchestrator",
    )
    .option("--story <id>", "The story the job works on")
    .addOption(
      Object.assign(
        new Option("--no-story <reason>", "Why the job belongs to no story"),
        { negate: false },
      ),
    )
    .option("--summary <text>", "What the job does, in plain words")
    .option("--engine <name>", "The engine that runs the job")
    .option("--provider <name>", "The provider behind the engine")
    .option("--model <name>", "The model that does the work")
    .option("--effort <level>", "low, medium, high, xhigh or max")
    .option(
      "--cwd <dir>",
      "The job's own checkout or linked worktree of this project, audited at finish (this or --no-cwd is required)",
    )
    .addOption(
      Object.assign(
        new Option(
          "--no-cwd <reason>",
          "Why the job has no worktree of its own; its audit can then never be clean",
        ),
        { negate: false },
      ),
    )
    .option("--pid <n>", "The process id of the job's engine, when known")
    .option("--limit-minutes <n>", "How long the job may run")
    .option("--reviews <job-id>", "The build job this job reviews");
  jobStart.action(
    run(async () => {
      const o = jobStart.opts();
      const root = path.resolve(o.root);
      await guard(root);
      const config = await loadConfig(root);
      const id = await startJob(
        root,
        config,
        (injected ?? defaultCollectors(root)).now(),
        {
          role: o.role,
          story: o.story,
          noStory: o.noStory,
          summary: o.summary,
          engine: o.engine,
          provider: o.provider,
          model: o.model,
          effort: o.effort,
          cwd: o.cwd === undefined ? undefined : path.resolve(o.cwd),
          noCwd: o.noCwd,
          pid: o.pid,
          limitMinutes: o.limitMinutes,
          reviews: o.reviews,
        },
      );
      print(id);
    }),
  );
  const jobBeat = jobSub("beat <job-id>")
    .description(
      "Record a heartbeat for a running job; exits 2 on an unknown or finished job",
    )
    .option("--note <text>", "What the job is doing now");
  jobBeat.action(async (id: string) =>
    run(async () => {
      const root = path.resolve(jobBeat.opts().root);
      await guard(root);
      const config = await loadConfig(root);
      await beatJob(
        root,
        config,
        (injected ?? defaultCollectors(root)).now(),
        id,
        jobBeat.opts().note,
      );
    })(),
  );
  const jobFinish = jobSub("finish <job-id>")
    .description(
      "Finish a job: the engine audits it and computes its verdict and flags; exits 2 on invalid input",
    )
    .option("--exit <code>", "The exit code of the job's engine")
    .option("--summary <text>", "What the job did, in plain words")
    .option("--killed", "The job was killed rather than ended")
    .option(
      "--commit <sha>",
      "A commit of a job that is not an engineer and has no worktree; repeat for more",
      (value: string, prior: string[] = []) => [...prior, value],
    );
  jobFinish.action(async (id: string) =>
    run(async () => {
      const o = jobFinish.opts();
      const root = path.resolve(o.root);
      await guard(root);
      const config = await loadConfig(root);
      const result = await finishJob(
        root,
        config,
        (injected ?? defaultCollectors(root)).now(),
        id,
        {
          exit: o.exit,
          summary: o.summary,
          killed: o.killed === true,
          commits: o.commit,
        },
      );
      print(
        `${result.verdict}${result.flags.length ? `  ${result.flags.map((f) => f.code).join(" ")}` : ""}`,
      );
    })(),
  );
  const watch = command("watch")
    .description(
      "Poll the board and exit with the reasons to wake: 10 with reasons, 0 for --once with nothing to report or after a stop signal, 3 when a watcher already runs, 4 when the project's port is in use by something else or may not be bound, 5 when the watcher stopped itself, 6 when the configured watch port changed, 2 on an error",
    )
    .option(
      "--interval <seconds>",
      `Seconds between polls (${MIN_INTERVAL_SECONDS} to ${MAX_INTERVAL_SECONDS})`,
      String(DEFAULT_INTERVAL_SECONDS),
    )
    .option("--once", "Poll once and exit");
  watch.action(
    run(async () => {
      const root = path.resolve(watch.opts().root);
      await guard(root);
      const interval = Number(watch.opts().interval);
      if (
        !Number.isInteger(interval) ||
        interval < MIN_INTERVAL_SECONDS ||
        interval > MAX_INTERVAL_SECONDS
      )
        throw new Error(
          `--interval must be a whole number of seconds from ${MIN_INTERVAL_SECONDS} to ${MAX_INTERVAL_SECONDS}`,
        );
      const stop = new AbortController();
      const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
      const onSignal = () => stop.abort();
      for (const name of signals) process.once(name, onSignal);
      try {
        process.exitCode = await runWatch(
          {
            root,
            intervalSeconds: interval,
            once: watch.opts().once === true,
          },
          {
            collectors: injected ?? defaultCollectors(root),
            sleep:
              watching.sleep ??
              ((ms, signal) => sleep(ms, undefined, { signal })),
            runJudgement: watching.runJudgement ?? defaultJudgementRunner,
            ...(watching.endpoint ? { endpoint: watching.endpoint } : {}),
            write: print,
            error: (message) => process.stderr.write(`${redact(message)}\n`),
            signal: stop.signal,
          },
        );
      } finally {
        for (const name of signals) process.removeListener(name, onSignal);
      }
      // A fenced poll may still hold handles open: leave now, the port is free.
      if (process.exitCode === FENCE_EXIT) process.exit(FENCE_EXIT);
    }),
  );
  const hook = command("hook-stop").description(
    "Stop hook: block the end of a turn while no watcher is running",
  );
  hook.action(async () => {
    const root = path.resolve(hook.opts().root);
    const input = process.stdin.isTTY
      ? undefined
      : await readHarnessInput(process.stdin);
    const line = await hookStop(
      root,
      injected ?? defaultCollectors(root),
      input,
    );
    if (line) print(line);
    process.exitCode = 0;
  });
  const accept = command("accept <check-id>")
    .description(
      "Accept a red check for a bounded time, with a reason; exits 2 when it may not be accepted",
    )
    .option("--reason <text>", "Why the red check is accepted")
    .option("--until <date>", "Last day of the acceptance, YYYY-MM-DD");
  accept.action(async (check: string) =>
    run(async () => {
      const root = path.resolve(accept.opts().root);
      await guard(root);
      const config = await loadConfig(root);
      await acceptCheck(
        root,
        config,
        (injected ?? defaultCollectors(root)).now(),
        { check, reason: accept.opts().reason, until: accept.opts().until },
      );
    })(),
  );
  command("judgement-prompt")
    .description("Print the prompt for the judgement command; exits 0")
    .action(() => {
      print(JUDGEMENT_PROMPT);
      process.exitCode = 0;
    });
  const anomaly = command("anomaly")
    .description(
      "Record one anomaly with what is wrong, the next action and its class; exits 2 on invalid input",
    )
    .option("--what <text>", "What does not add up")
    .option("--next <text>", "The action that would settle it")
    .option("--class <class>", "orchestrator or needs-owner");
  anomaly.action(
    run(async () => {
      const root = path.resolve(anomaly.opts().root);
      await guard(root);
      const config = await loadConfig(root);
      const stored = await addAnomaly(
        root,
        config,
        (injected ?? defaultCollectors(root)).now(),
        {
          what: anomaly.opts().what,
          next: anomaly.opts().next,
          class: anomaly.opts().class,
        },
      );
      print(`recorded ${stored.id}`);
    }),
  );
  const record = command("judgement-record").description(
    "Record ANOMALY lines read from standard input",
  );
  record.action(
    run(async () => {
      const root = path.resolve(record.opts().root);
      await guard(root);
      const config = await loadConfig(root);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const piece of process.stdin as AsyncIterable<
        Buffer | string
      >) {
        const chunk = Buffer.from(piece);
        size += chunk.length;
        if (size > 1024 * 1024) throw new Error("Input is larger than 1 MiB");
        chunks.push(chunk);
      }
      const result = await recordAnomalies(
        root,
        config,
        (injected ?? defaultCollectors(root)).now(),
        Buffer.concat(chunks).toString("utf8"),
      );
      print(
        `recorded ${result.stored.length}; ${result.unparsed} lines did not parse; ${result.duplicates} repeats skipped`,
      );
    }),
  );
  const init = command("init").description(
    "Create the mission directory and its empty logs; exits 0, or 2 on an error",
  );
  init.action(
    run(async () => {
      const root = path.resolve(init.opts().root);
      await guard(root);
      const config = await loadConfig(root);
      const names = [
        config.jobs,
        config.dispositions,
        config.decisions,
        config.reviews,
        config.lessons,
        config.anomalies,
        config.answers,
        config.checkLog,
      ];
      // Check every configured path, and how they relate, before creating anything.
      const targets = [];
      for (const name of names)
        targets.push(await logPath(root, `${config.dir}/${name}`));
      for (const [i, one] of targets.entries())
        for (const [j, two] of targets.entries())
          if (
            i < j &&
            (one.parts.length <= two.parts.length ? one : two).parts.every(
              (part, k) =>
                part ===
                (one.parts.length <= two.parts.length ? two : one).parts[k],
            )
          )
            throw new Error(
              "Mission log paths must be distinct files, none inside another",
            );
      // Create what is needed (private directories, private files); on a
      // failure, remove what this run created so no partial state is left.
      const madeDirectories: string[] = [];
      const madeFiles: string[] = [];
      try {
        for (const target of targets) {
          let directory = target.base;
          for (const part of target.parts.slice(0, -1)) {
            directory = path.join(directory, part);
            try {
              await mkdir(directory, { mode: 0o700 });
              madeDirectories.push(directory);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "EEXIST")
                throw error;
            }
            const stat = await lstat(directory);
            if (stat.isSymbolicLink() || !stat.isDirectory())
              throw new Error("Mission directory must be a real directory");
          }
        }
        const created: string[] = [];
        for (const [index, target] of targets.entries()) {
          try {
            const handle = await open(
              target.file,
              constants.O_WRONLY |
                constants.O_CREAT |
                constants.O_EXCL |
                constants.O_NOFOLLOW,
              0o600,
            );
            madeFiles.push(target.file);
            await handle.close();
            created.push(names[index]!);
          } catch (error) {
            // Never overwrite: a log that is already there stays as it is.
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
            const existing = await lstat(target.file);
            if (!existing.isFile() || existing.isSymbolicLink())
              throw new Error(
                `Mission log ${names[index]!} exists and is not a regular file`,
                { cause: error },
              );
          }
        }
        for (const name of created) print(`created ${name}`);
      } catch (error) {
        for (const file of madeFiles.reverse())
          await unlink(file).catch(() => {});
        for (const directory of madeDirectories.reverse())
          await rmdir(directory).catch(() => {});
        throw error;
      }
    }),
  );
  return mission;
}
