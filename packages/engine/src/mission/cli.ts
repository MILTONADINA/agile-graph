import { loadBoard } from "./board.js";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import { containsSecret, redact } from "../policy.js";
import { defaultCollectors, localTimestamp, safeRead } from "./collectors.js";
import { ITEM_ID } from "./roadmap.js";
import { loadConfig } from "./config.js";
import type { Collectors, MissionBoard } from "./types.js";

function text(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 16_384 ||
    value.includes("\0")
  )
    throw new Error(
      `${label} must be nonempty text (at most 16384 characters)`,
    );
  if (containsSecret(value))
    throw new Error(`${label} must not contain a secret`);
  return value;
}

function validatePath(relative: string): string[] {
  if (
    !relative ||
    path.isAbsolute(relative) ||
    /[\\\0:]/.test(relative) ||
    containsSecret(relative) ||
    /(^|\/)\.env|secret|credential|\.pem$|\.key$/i.test(relative)
  )
    throw new Error("Unsafe mission log path");
  const parts = relative.split("/");
  if (
    parts.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        /[. ]$/.test(part) ||
        /^(?:\.env.*|\.git|\.config|\.ssh|\.aws|\.gnupg|\.azure|\.kube|(?:secrets?|credentials?|tokens?|api[-_]?keys?|private[-_]?keys?)(?:[._-].*)?|providers\.json|project\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|\.npmrc|\.netrc|\.git-credentials)$/i.test(
          part,
        ) ||
        /\.(?:pem|key|p12|pfx|keystore)$/i.test(part),
    )
  )
    throw new Error("Unsafe or secret mission log path");
  return parts;
}

async function existing(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

/** Validate every existing component before creating any directory. */
async function logPath(root: string, relative: string) {
  const parts = validatePath(relative);
  const rootStat = await lstat(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory())
    throw new Error("Mission root must be a real directory");
  const base = await realpath(root);
  let current = base;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = await existing(current);
    if (
      stat &&
      (stat.isSymbolicLink() ||
        (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()))
    )
      throw new Error(
        "Mission log paths must not contain symlinks or special files",
      );
  }
  return { base, parts, file: current };
}

const TAIL_BYTES = 1024 * 1024;

/** Ids already recorded in a log, read from its tail; a missing log has none. */
async function knownIds(
  root: string,
  relative: string,
  key: string,
): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const line of (
    (await safeRead(root, relative, { tail: true })) ?? ""
  ).split("\n")) {
    try {
      const value = (JSON.parse(line) as Record<string, unknown> | null)?.[key];
      if (typeof value === "string") ids.add(value);
    } catch {
      /* a malformed line names nothing */
    }
  }
  return ids;
}

/** One append write, no following a final symlink, private new directories. */
async function append(
  root: string,
  relative: string,
  record: (prior: string) => unknown,
): Promise<void> {
  const target = await logPath(root, relative);
  let prior = "";
  const stat = await existing(target.file);
  if (stat) {
    const reader = await open(
      target.file,
      constants.O_RDONLY | constants.O_NOFOLLOW,
    );
    try {
      const opened = await reader.stat();
      if (!opened.isFile())
        throw new Error("Mission log is not a regular file");
      // Only the end of the log matters: it must end in a newline, and
      // lesson numbers grow, so a large log never blocks an append.
      const start = Math.max(0, opened.size - TAIL_BYTES);
      const buffer = Buffer.alloc(opened.size - start);
      const { bytesRead } = await reader.read(buffer, 0, buffer.length, start);
      if (bytesRead > 0 && buffer[bytesRead - 1] !== 0x0a)
        throw new Error("Mission log must end with a newline before appending");
      prior = buffer.subarray(0, bytesRead).toString("utf8");
      if (start > 0) {
        const newline = prior.indexOf("\n");
        prior = newline < 0 ? "" : prior.slice(newline + 1);
      }
    } finally {
      await reader.close();
    }
  }
  // Validate the complete record, including lesson numbering, before mkdir.
  const line = Buffer.from(`${JSON.stringify(record(prior))}\n`, "utf8");
  let directory = target.base;
  for (const part of target.parts.slice(0, -1)) {
    directory = path.join(directory, part);
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const stat = await lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new Error("Mission log parent must be a real directory");
  }
  await logPath(root, relative);
  const handle = await open(
    target.file,
    constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    if (!(await handle.stat()).isFile())
      throw new Error("Mission log must be a regular file");
    const { bytesWritten } = await handle.write(line);
    if (bytesWritten !== line.length)
      throw new Error("Incomplete mission log append");
  } finally {
    await handle.close();
  }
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
  const status = command("status");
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
  const bars = command("bars");
  bars.action(
    run(async () => {
      const result = await board(path.resolve(bars.opts().root));
      print(`Overall  ${bar(result.headline.provenShare)}`);
      for (const milestone of result.milestones)
        print(
          `${milestone.name.replace(/[\r\n]/g, " ")} ${milestone.target}  ${bar(milestone.score)}`,
        );
    }),
  );
  const roadmap = command("roadmap-check");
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
  const storyList = command("stories");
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
  const full = command("board").option(
    "--json",
    "Print the full board as JSON",
  );
  full.action(
    run(async () => {
      json(await board(path.resolve(full.opts().root)));
    }),
  );

  const disposition = command("disposition [job-id] [kind]").option(
    "--evidence <text>",
    "Evidence for the disposition",
  );
  disposition.action(async (id: string | undefined, kind: string | undefined) =>
    run(async () => {
      text(id, "Job ID");
      if (!["ACCEPT", "FIX", "REDO", "NO-WORK"].includes(kind ?? ""))
        throw new Error("Disposition must be ACCEPT, FIX, REDO, or NO-WORK");
      const evidence = text(disposition.opts().evidence, "Evidence");
      const root = path.resolve(disposition.opts().root);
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
        at,
      }));
    })(),
  );
  const lesson = command("lesson")
    .option("--mistake <text>", "Mistake observed")
    .option("--rule <text>", "Rule learned");
  lesson.action(
    run(async () => {
      const mistake = text(lesson.opts().mistake, "Mistake");
      const rule = text(lesson.opts().rule, "Rule");
      const root = path.resolve(lesson.opts().root);
      const config = await loadConfig(root);
      const at = localTimestamp((injected ?? defaultCollectors(root)).now());
      await append(root, `${config.dir}/${config.lessons}`, (prior) => ({
        n: nextLesson(prior),
        mistake,
        rule,
        at,
      }));
    }),
  );
  const answer = command("answer [anomaly-id]").option(
    "--note <text>",
    "Answer note",
  );
  answer.action(async (anomaly: string | undefined) =>
    run(async () => {
      text(anomaly, "Anomaly ID");
      const note = text(answer.opts().note, "Note");
      const root = path.resolve(answer.opts().root);
      const config = await loadConfig(root);
      const at = localTimestamp((injected ?? defaultCollectors(root)).now());
      if (
        !(await knownIds(root, `${config.dir}/${config.anomalies}`, "id")).has(
          anomaly!,
        )
      )
        throw new Error("Unknown anomaly id: it is not in the anomalies log");
      await append(root, `${config.dir}/${config.answers}`, () => ({
        anomaly,
        note,
        at,
      }));
    })(),
  );
  const review = command("review [story-id] [verdict]")
    .option("--by <who>", "Who reviewed: a model or a person")
    .option("--basis <text>", "What the verdict rests on");
  review.action(async (id: string | undefined, verdict: string | undefined) =>
    run(async () => {
      text(id, "Story ID");
      if (!["approve", "request-changes"].includes(verdict ?? ""))
        throw new Error("Verdict must be approve or request-changes");
      const by = text(review.opts().by, "By");
      const basis = text(review.opts().basis, "Basis");
      const root = path.resolve(review.opts().root);
      const config = await loadConfig(root);
      const at = localTimestamp((injected ?? defaultCollectors(root)).now());
      let known: string[] = [];
      try {
        const raw = await safeRead(root, `${config.dir}/${config.stories}`);
        const parsed = JSON.parse(raw ?? "{}") as { stories?: unknown };
        known = Array.isArray(parsed.stories)
          ? parsed.stories.flatMap((entry: unknown) => {
              const value = (entry as { id?: unknown } | null)?.id;
              return typeof value === "string" ? [value] : [];
            })
          : [];
      } catch {
        /* an unreadable stories file names no story */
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
      }));
    })(),
  );
  const init = command("init");
  init.action(
    run(async () => {
      const root = path.resolve(init.opts().root);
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
      // Check every path before creating anything.
      const targets = [];
      for (const name of names)
        targets.push(await logPath(root, `${config.dir}/${name}`));
      let directory = targets[0]!.base;
      for (const part of config.dir.split("/")) {
        directory = path.join(directory, part);
        try {
          await mkdir(directory, { mode: 0o700 });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
        const stat = await lstat(directory);
        if (stat.isSymbolicLink() || !stat.isDirectory())
          throw new Error("Mission directory must be a real directory");
      }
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
          await handle.close();
          print(`created ${names[index]}`);
        } catch (error) {
          // Never overwrite: a log that is already there stays as it is.
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
    }),
  );
  return mission;
}
