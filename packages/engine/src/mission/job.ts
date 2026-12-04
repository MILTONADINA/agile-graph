import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { redact } from "../policy.js";
import { localTimestamp, parseStories, safeRead } from "./collectors.js";
import { DEFAULT_BASELINE_PATHS, DEFAULT_PROTECTED_PATHS } from "./config.js";
import { branchRef, gitEnvironment } from "./git.js";
import { append, text } from "./store.js";
import { EFFORTS, JOB_ROLES, type Job, type MissionConfig } from "./types.js";

const exec = promisify(execFile);
/** The largest diff the audit reads; a bigger one is not audited. */
export const MAX_AUDIT_DIFF_BYTES = 5 * 1024 * 1024;
const MAX_COMMITS = 200;
const SHA = /^[a-fA-F0-9]{7,40}$/;
const JOB_ID = /^j-[a-z0-9]{6,12}-[a-f0-9]{8}$/;

export type AuditFlag = {
  level: "reject" | "review";
  code: string;
  detail: string;
};

/** A glob over repository paths: `*` stays in a directory, `**` crosses them. */
export function globToRegExp(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      if (glob[i + 2] === "/") {
        out += "(?:.*/)?";
        i += 2;
      } else {
        out += ".*";
        i += 1;
      }
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += c.replace(/[\\^$.|+()[\]{}]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}
const matches = (globs: string[], file: string): boolean =>
  globs.some((glob) => globToRegExp(glob).test(file));
const TEST_FILE =
  /(?:^|\/)(?:tests?|__tests__|spec)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]*\.py$|_test\.(?:go|py|dart)$/;
const ASSERTION = /\b(?:expect\s*\(|assert)/;
const SUPPRESSION =
  /eslint-disable|@ts-ignore|@ts-expect-error|\bas any\b|\.(?:skip|only)\s*\(/;

/** What the audit found in a diff: removed and added assertions, added suppressions. */
export function readDiff(diff: string): {
  removedAssertions: number;
  addedAssertions: number;
  suppressions: string[];
} {
  let file = "";
  let removed = 0;
  let added = 0;
  const suppressions = new Set<string>();
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      file = line.slice(4).replace(/^b\//, "");
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("diff ")) continue;
    const isTest = TEST_FILE.test(file);
    if (line.startsWith("-") && isTest && ASSERTION.test(line)) removed++;
    if (line.startsWith("+")) {
      if (isTest && ASSERTION.test(line)) added++;
      const hit = SUPPRESSION.exec(line);
      if (hit) suppressions.add(hit[0]);
    }
  }
  return {
    removedAssertions: removed,
    addedAssertions: added,
    suppressions: [...suppressions],
  };
}

export interface AuditFacts {
  role?: string;
  exit: number;
  summary?: string;
  /** Null when the commits could not be read from git. */
  commits: string[];
  dirty: boolean;
  changed: string[];
  diff: {
    removedAssertions: number;
    addedAssertions: number;
    suppressions: string[];
  } | null;
  incomplete: boolean;
  /** Why the audit could not read what it needed, when it could not. */
  unreadable?: string;
}

/** The verdict and flags: computed from facts, never supplied by a caller. */
export function audit(
  facts: AuditFacts,
  config: Pick<MissionConfig, "protectedPaths" | "baselinePaths">,
): { verdict: "CLEAN" | "REVIEW" | "REJECT"; flags: AuditFlag[] } {
  const protectedPaths = config.protectedPaths ?? DEFAULT_PROTECTED_PATHS;
  const baselinePaths = config.baselinePaths ?? DEFAULT_BASELINE_PATHS;
  const flags: AuditFlag[] = [];
  const add = (level: AuditFlag["level"], code: string, detail: string) =>
    flags.push({ level, code, detail });
  if (facts.exit !== 0)
    add("reject", "ENGINE_EXIT", `the engine exited with code ${facts.exit}`);
  if (facts.role === "engineer" && facts.commits.length === 0)
    add("review", "NO_COMMITS", "an engineer job finished with no commit");
  if (facts.dirty)
    add("review", "DIRTY_WORKTREE", "uncommitted tracked changes were left");
  const touched = facts.changed.filter((file) => matches(protectedPaths, file));
  if (touched.length)
    add(
      "reject",
      "PROTECTED_PATH",
      `changes a protected path: ${touched.slice(0, 5).join(", ")}`,
    );
  const baselines = facts.changed.filter((file) =>
    matches(baselinePaths, file),
  );
  if (baselines.length)
    add(
      "review",
      "BASELINE_CHANGED",
      `changes a baseline: ${baselines.slice(0, 5).join(", ")}`,
    );
  if (facts.diff && facts.diff.removedAssertions > facts.diff.addedAssertions)
    add(
      "review",
      "ASSERTIONS_REMOVED",
      `removes ${facts.diff.removedAssertions} assertion lines from tests and adds ${facts.diff.addedAssertions}`,
    );
  if (facts.diff?.suppressions.length)
    add(
      "review",
      "SUPPRESSION_ADDED",
      `adds ${facts.diff.suppressions.join(", ")}`,
    );
  if (!facts.summary?.trim())
    add("review", "NO_SUMMARY", "no result summary was given");
  if (facts.unreadable)
    add(
      "review",
      "AUDIT_INCOMPLETE",
      `the audit could not read the worktree: ${facts.unreadable}`,
    );
  if (facts.incomplete)
    add(
      "review",
      "AUDIT_INCOMPLETE",
      `the diff is larger than ${MAX_AUDIT_DIFF_BYTES / 1024 / 1024} MiB and was not read`,
    );
  return {
    verdict: flags.some((flag) => flag.level === "reject")
      ? "REJECT"
      : flags.length
        ? "REVIEW"
        : "CLEAN",
    flags,
  };
}

async function git(
  cwd: string,
  args: string[],
  maxBuffer = 1024 * 1024,
): Promise<{ code: number; stdout: string; overflow?: boolean }> {
  try {
    const result = await exec("git", ["-C", cwd, ...args], {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer,
      env: gitEnvironment(),
    });
    return { code: 0, stdout: result.stdout };
  } catch (error) {
    const e = error as { code?: unknown; stdout?: string };
    return {
      code: typeof e.code === "number" ? e.code : 128,
      stdout: e.stdout ?? "",
      overflow: e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    };
  }
}

/** The facts git holds about a finished job's worktree. */
export async function gatherFacts(
  cwd: string,
  base: string | undefined,
): Promise<
  Pick<AuditFacts, "commits" | "dirty" | "changed" | "diff" | "incomplete"> & {
    repository: boolean;
    unreadable?: string;
  }
> {
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0 || !base || !/^[0-9a-f]{7,64}$/i.test(base))
    return {
      unreadable:
        top.code !== 0
          ? "the directory is not a readable repository"
          : "no base commit was recorded at start",
      repository: top.code === 0,
      commits: [],
      dirty: false,
      changed: [],
      diff: null,
      incomplete: false,
    };
  const range = `${base}..HEAD`;
  const list = await git(cwd, ["rev-list", "--end-of-options", range]);
  const commits = list.stdout
    .split("\n")
    .filter((v) => SHA.test(v))
    .slice(0, MAX_COMMITS);
  const status = await git(cwd, [
    "status",
    "--porcelain",
    "--untracked-files=no",
  ]);
  const names = await git(cwd, [
    "diff",
    "--name-only",
    "-z",
    base,
    "HEAD",
    "--",
  ]);
  const patch = await git(
    cwd,
    ["diff", "--unified=0", "--no-color", "--no-ext-diff", base, "HEAD", "--"],
    MAX_AUDIT_DIFF_BYTES,
  );
  const failed =
    [list, status, names].some((r) => r.code !== 0) ||
    (patch.code !== 0 && !patch.overflow);
  return {
    ...(failed ? { unreadable: "a git command failed" } : {}),
    repository: true,
    commits,
    dirty: status.stdout.trim() !== "",
    changed: names.stdout.split("\0").filter(Boolean),
    diff: patch.overflow || patch.code !== 0 ? null : readDiff(patch.stdout),
    incomplete: patch.overflow === true,
  };
}

const jobsFile = (config: MissionConfig) => `${config.dir}/${config.jobs}`;

/** The newest line the jobs log holds for a job id. */
export async function latestJobLine(
  root: string,
  config: MissionConfig,
  id: string,
): Promise<Job | undefined> {
  const raw = (await safeRead(root, jobsFile(config), { tail: true })) ?? "";
  const lines = raw.split("\n");
  for (let i = lines.length - 1; i >= 0; i--)
    try {
      const entry = JSON.parse(lines[i]!) as Job | null;
      if (entry && entry.id === id) return entry;
    } catch {
      /* a malformed line names nothing */
    }
  return undefined;
}

const FINISHED = ["done", "failed", "killed"];

export interface StartInput {
  role?: string;
  story?: string;
  noStory?: string;
  summary?: string;
  engine?: string;
  provider?: string;
  model?: string;
  effort?: string;
  cwd?: string;
  limitMinutes?: string;
  reviews?: string;
}

/** Appends the `starting` line; the clock stamps it. Prints nothing, returns the id. */
export async function startJob(
  root: string,
  config: MissionConfig,
  now: Date,
  input: StartInput,
): Promise<string> {
  if (!(JOB_ROLES as readonly string[]).includes(input.role ?? ""))
    throw new Error(`--role must be one of ${JOB_ROLES.join(", ")}`);
  const role = input.role!;
  const summary = text(input.summary, "Summary");
  const engine = text(input.engine, "Engine");
  const provider = text(input.provider, "Provider");
  const model = text(input.model, "Model");
  if (!(EFFORTS as readonly string[]).includes(input.effort ?? ""))
    throw new Error(`--effort must be one of ${EFFORTS.join(", ")}`);
  let story = input.story;
  let reviewed: Job | undefined;
  if (input.reviews !== undefined) {
    reviewed = await latestJobLine(root, config, input.reviews);
    if (!reviewed) throw new Error("Unknown job id in --reviews");
    story ??= reviewed.story;
  }
  if ((role === "reviewer" || role === "verifier") && !story && !input.reviews)
    throw new Error("A reviewer or verifier job needs --reviews or --story");
  if (story === undefined && input.noStory === undefined)
    throw new Error("A job needs --story <id> or --no-story <reason>");
  let item: string | undefined;
  if (story !== undefined) {
    let known: { id: string; item: string }[];
    try {
      const raw = await safeRead(root, `${config.dir}/${config.stories}`);
      if (raw === null) throw new Error("missing");
      known = parseStories(raw);
    } catch {
      throw new Error(
        "The stories file is missing, unreadable or invalid; fix it before starting a job",
      );
    }
    const found = known.find((entry) => entry.id === story);
    if (!found)
      throw new Error("Unknown story id: it is not in the stories file");
    item = found.item;
  }
  const noStory =
    input.noStory === undefined ? undefined : text(input.noStory, "Reason");
  let limitSeconds: number | undefined;
  if (input.limitMinutes !== undefined) {
    const minutes = Number(input.limitMinutes);
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > 100_000)
      throw new Error("--limit-minutes must be a positive number");
    limitSeconds = Math.round(minutes * 60);
  }
  let base: string | undefined;
  if (input.cwd !== undefined) {
    const main = await git(input.cwd, [
      "merge-base",
      branchRef(config.mainBranch),
      "HEAD",
    ]);
    const head =
      main.code === 0 ? main : await git(input.cwd, ["rev-parse", "HEAD"]);
    if (head.code === 0 && /^[0-9a-f]{7,64}$/i.test(head.stdout.trim()))
      base = head.stdout.trim();
  }
  const id = `j-${now.getTime().toString(36)}-${randomBytes(4).toString("hex")}`;
  const at = localTimestamp(now);
  await append(root, jobsFile(config), () => ({
    id,
    label: redact(summary).slice(0, 80),
    engine,
    provider,
    model,
    state: "starting",
    started: at,
    role,
    summary,
    effort: input.effort,
    lastEventAt: at,
    ...(story ? { story } : {}),
    ...(item ? { roadmap_item: item } : {}),
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(base ? { base } : {}),
    ...(input.reviews ? { reviews: input.reviews } : {}),
    ...(limitSeconds ? { limitSeconds } : {}),
    ...(noStory
      ? { flags: [{ level: "note", code: "NO_STORY", detail: noStory }] }
      : {}),
  }));
  return id;
}

async function openJob(
  root: string,
  config: MissionConfig,
  id: string,
): Promise<Job> {
  if (!JOB_ID.test(id))
    throw new Error("Job id is not valid: use j-<time>-<8 hex digits>");
  const prior = await latestJobLine(root, config, id);
  if (!prior) throw new Error("Unknown job id: it is not in the jobs log");
  if (FINISHED.includes(prior.state))
    throw new Error("The job has already finished");
  return prior;
}

export async function beatJob(
  root: string,
  config: MissionConfig,
  now: Date,
  id: string,
  note?: string,
): Promise<void> {
  const prior = await openJob(root, config, id);
  const lastNote =
    note === undefined ? undefined : text(note, "Note").slice(0, 300);
  await append(root, jobsFile(config), () => ({
    ...prior,
    state: "running",
    lastEventAt: localTimestamp(now),
    ...(lastNote ? { lastNote } : {}),
  }));
}

export interface FinishInput {
  exit?: string;
  summary?: string;
  killed?: boolean;
  commits?: string[];
}

export async function finishJob(
  root: string,
  config: MissionConfig,
  now: Date,
  id: string,
  input: FinishInput,
): Promise<{ verdict: string; flags: AuditFlag[] }> {
  const prior = await openJob(root, config, id);
  const code = Number(input.exit);
  if (
    input.exit === undefined ||
    !Number.isInteger(code) ||
    code < 0 ||
    code > 255
  )
    throw new Error("--exit must be a whole exit code from 0 to 255");
  const given = (input.commits ?? []).map((sha) => {
    if (!SHA.test(sha)) throw new Error("--commit must be a commit id");
    return sha;
  });
  const summary =
    input.summary === undefined ? undefined : text(input.summary, "Summary");
  const gathered = prior.cwd
    ? await gatherFacts(prior.cwd, prior.base)
    : undefined;
  const commits = gathered?.repository && prior.base ? gathered.commits : given;
  const result = audit(
    {
      ...(prior.role ? { role: prior.role } : {}),
      exit: code,
      ...(summary ? { summary } : {}),
      commits,
      dirty: gathered?.dirty ?? false,
      changed: gathered?.changed ?? [],
      diff: gathered?.diff ?? null,
      incomplete: gathered?.incomplete ?? false,
      ...(gathered?.unreadable ? { unreadable: gathered.unreadable } : {}),
    },
    config,
  );
  const ended = localTimestamp(now);
  const started = Date.parse(prior.started);
  const { idle_s: _idle, ...rest } = prior;
  void _idle;
  await append(root, jobsFile(config), () => ({
    ...rest,
    state: input.killed ? "killed" : code === 0 ? "done" : "failed",
    exit: code,
    verdict: result.verdict,
    flags: [...(prior.flags ?? []), ...result.flags],
    commits,
    elapsed_s: Number.isFinite(started)
      ? Math.max(0, Math.round((now.getTime() - started) / 1000))
      : 0,
    finishedAt: ended,
    lastEventAt: ended,
    ...(summary ? { resultSummary: summary } : {}),
  }));
  return result;
}
