import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import { redact } from "../policy.js";
import {
  localTimestamp,
  parseStories,
  replacesJobLine,
  safeRead,
  streamLines,
} from "./collectors.js";
import { AnomalyBoundError } from "./anomaly-log.js";
import { DEFAULT_BASELINE_PATHS, DEFAULT_PROTECTED_PATHS } from "./config.js";
import { runGit } from "./git.js";
import { append, text } from "./store.js";
import { EFFORTS, JOB_ROLES, type Job, type MissionConfig } from "./types.js";

/** The largest diff the audit reads; a bigger one is not audited. */
export const MAX_AUDIT_DIFF_BYTES = 5 * 1024 * 1024;
/** The audit reads at most this many commits and paths; past them it is incomplete. */
export const MAX_AUDIT_COMMITS = 500;
export const MAX_AUDIT_PATHS = 20_000;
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

/** A path as git prints it: C-style quoted when it holds odd bytes. */
export function unquotePath(raw: string): string {
  if (!(raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')))
    return raw;
  const bytes: number[] = [];
  const escapes: Record<string, number> = {
    a: 7,
    b: 8,
    f: 12,
    n: 10,
    r: 13,
    t: 9,
    v: 11,
    '"': 34,
    "\\": 92,
  };
  const inner = raw.slice(1, -1);
  for (let i = 0; i < inner.length; i++) {
    const c = inner[i]!;
    if (c !== "\\") {
      bytes.push(...Buffer.from(c, "utf8"));
      continue;
    }
    const octal = /^[0-7]{3}/.exec(inner.slice(i + 1));
    if (octal) {
      bytes.push(parseInt(octal[0], 8));
      i += 3;
    } else if (inner[i + 1] !== undefined && inner[i + 1]! in escapes) {
      bytes.push(escapes[inner[i + 1]!]!);
      i += 1;
    } else bytes.push(92);
  }
  return Buffer.from(bytes).toString("utf8");
}

/** The path a `---` or `+++` header names, or null for /dev/null. */
function headerPath(rest: string): string | null {
  const quoted = /^("(?:[^"\\]|\\.)*")/.exec(rest);
  const name = quoted ? quoted[1]! : rest.replace(/\t.*$/, "");
  if (name === "/dev/null") return null;
  return unquotePath(name).replace(/^[ab]\//, "");
}

/** The two paths a `diff --git` line names, when they can be told apart. */
function gitHeaderPaths(rest: string): [string | null, string | null] {
  const quoted = /^("(?:[^"\\]|\\.)*")\s+(.*)$/.exec(rest);
  if (quoted)
    return [
      unquotePath(quoted[1]!).replace(/^a\//, ""),
      unquotePath(quoted[2]!).replace(/^b\//, ""),
    ];
  const quotedSecond = /^(\S+)\s+("(?:[^"\\]|\\.)*")$/.exec(rest);
  if (quotedSecond && rest.startsWith("a/"))
    return [
      quotedSecond[1]!.replace(/^a\//, ""),
      unquotePath(quotedSecond[2]!).replace(/^b\//, ""),
    ];
  const x = (rest.length - 5) / 2;
  if (Number.isInteger(x) && x > 0) {
    const a = rest.slice(0, x + 2);
    const b = rest.slice(x + 3);
    if (a.startsWith("a/") && b.startsWith("b/") && a.slice(2) === b.slice(2))
      return [a.slice(2), b.slice(2)];
  }
  const split = rest.indexOf(" b/");
  return split > 0
    ? [rest.slice(0, split).replace(/^a\//, ""), rest.slice(split + 3)]
    : [null, null];
}

/**
 * What the audit found in a diff: removed and added assertions, added
 * suppressions and deleted test files. Removed lines belong to the old file
 * name and added lines to the new one, so a deleted or renamed test file is
 * seen. Header lines count only before a hunk starts: a content line that
 * begins with `--` or `++` is content.
 */
export function readDiff(diff: string): {
  removedAssertions: number;
  addedAssertions: number;
  suppressions: string[];
  deletedTests: string[];
} {
  let oldFile: string | null = null;
  let newFile: string | null = null;
  let header = false;
  let removed = 0;
  let added = 0;
  const suppressions = new Set<string>();
  const deleted = new Set<string>();
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      header = true;
      [oldFile, newFile] = gitHeaderPaths(line.slice(11));
      continue;
    }
    if (header) {
      if (line.startsWith("@@")) header = false;
      else if (line.startsWith("--- ")) oldFile = headerPath(line.slice(4));
      else if (line.startsWith("+++ ")) {
        newFile = headerPath(line.slice(4));
        if (newFile === null && oldFile && TEST_FILE.test(oldFile))
          deleted.add(oldFile);
      } else if (line.startsWith("deleted file mode")) {
        if (oldFile && TEST_FILE.test(oldFile)) deleted.add(oldFile);
      }
      continue;
    }
    if (line.startsWith("-")) {
      if (oldFile && TEST_FILE.test(oldFile) && ASSERTION.test(line)) removed++;
    } else if (line.startsWith("+")) {
      if (newFile && TEST_FILE.test(newFile) && ASSERTION.test(line)) added++;
      const hit = SUPPRESSION.exec(line);
      if (hit) suppressions.add(hit[0]);
    }
  }
  return {
    removedAssertions: removed,
    addedAssertions: added,
    suppressions: [...suppressions],
    deletedTests: [...deleted],
  };
}

export interface AuditFacts {
  role?: string;
  exit: number;
  summary?: string;
  /** Commits the job added since its starting head; empty when none were read. */
  commits: string[];
  dirty: boolean;
  /** Every path any commit of the job touched, renames off. */
  changed: string[];
  diff: {
    removedAssertions: number;
    addedAssertions: number;
    suppressions: string[];
    deletedTests?: string[];
  } | null;
  incomplete: boolean;
  /** Why the audit could not read what it needed, when it could not. */
  unreadable?: string;
  /** Why no worktree was audited at all (`--no-cwd`, or an older job line). */
  noWorktree?: string;
  /** The starting head is no longer an ancestor of HEAD. */
  rewritten?: string;
  /** The worktree or its branch is not the one the job started in. */
  moved?: string;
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
  if (facts.rewritten) add("review", "HISTORY_REWRITTEN", facts.rewritten);
  if (facts.moved) add("review", "WORKTREE_CHANGED", facts.moved);
  if (
    facts.role === "engineer" &&
    facts.commits.length === 0 &&
    !facts.rewritten &&
    !facts.moved
  )
    add(
      "review",
      "NO_COMMITS",
      "an engineer job finished with no commit of its own",
    );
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
  if (facts.diff?.deletedTests?.length)
    add(
      "review",
      "TEST_DELETED",
      `deletes test files: ${facts.diff.deletedTests.slice(0, 5).join(", ")}`,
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
  // A fact the audit could not gather is never a clean default.
  if (facts.noWorktree)
    add(
      "review",
      "AUDIT_INCOMPLETE",
      `no worktree was audited: ${facts.noWorktree}`,
    );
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
  const result = await runGit(["-C", cwd, ...args], { maxBuffer });
  return {
    code: result.code === 127 || result.code === 124 ? 128 : result.code,
    stdout: result.stdout,
    overflow: result.overflow,
  };
}

/** The canonical path of a directory's git common directory, or null. */
async function commonDirOf(dir: string): Promise<string | null> {
  const result = await git(dir, [
    "rev-parse",
    "--path-format=absolute",
    "--git-common-dir",
  ]);
  const value = result.stdout.trim();
  if (result.code !== 0 || !value) return null;
  try {
    return await realpath(value);
  } catch {
    return null;
  }
}

/** Where a job started: the identity the audit compares at finish. */
export interface JobStart {
  head: string;
  /** Absent for a line written before the start was recorded. */
  branch?: string;
  worktree?: string;
}

/** What git holds about a finished job's worktree, measured from where it started. */
export async function gatherFacts(
  cwd: string,
  start: JobStart | undefined,
): Promise<
  Pick<
    AuditFacts,
    | "dirty"
    | "changed"
    | "diff"
    | "incomplete"
    | "unreadable"
    | "rewritten"
    | "moved"
  > & { commits: string[] | null }
> {
  const empty = {
    commits: null,
    dirty: false,
    changed: [] as string[],
    diff: null,
    incomplete: false,
  };
  if (!start || !/^[0-9a-f]{7,64}$/i.test(start.head))
    return { ...empty, unreadable: "no starting commit was recorded" };
  const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
  if (top.code !== 0)
    return {
      ...empty,
      unreadable: "the directory is not a readable repository",
    };
  if (start.worktree) {
    const now = await realpath(top.stdout.trim()).catch(() => null);
    if (now === null)
      return { ...empty, unreadable: "the worktree path cannot be resolved" };
    if (now !== start.worktree)
      return {
        ...empty,
        moved: "the job's worktree is not the one it started in",
      };
  }
  if (start.branch !== undefined) {
    const named = await git(cwd, ["symbolic-ref", "-q", "--short", "HEAD"]);
    const branch = named.code === 0 ? named.stdout.trim() : "(detached)";
    if (branch !== start.branch)
      return {
        ...empty,
        moved: `the branch changed from ${start.branch} to ${branch} during the job`,
      };
  }
  const ancestor = await git(cwd, [
    "merge-base",
    "--is-ancestor",
    start.head,
    "HEAD",
  ]);
  if (ancestor.code === 1)
    return {
      ...empty,
      rewritten: "the commit the job started from is no longer in its history",
    };
  if (ancestor.code !== 0)
    return { ...empty, unreadable: "a git command failed" };
  const range = `${start.head}..HEAD`;
  const log = await git(
    cwd,
    [
      "-c",
      "core.quotepath=off",
      "log",
      "--name-only",
      "--no-renames",
      "--format=@@@%H",
      "-n",
      String(MAX_AUDIT_COMMITS + 1),
      "--end-of-options",
      range,
      "--",
    ],
    32 * 1024 * 1024,
  );
  if (log.overflow)
    return {
      ...empty,
      unreadable: `the commits touch more than ${MAX_AUDIT_PATHS} paths`,
    };
  const commits: string[] = [];
  const paths = new Set<string>();
  for (const row of log.stdout.split("\n")) {
    if (row.startsWith("@@@")) commits.push(row.slice(3));
    else if (row.trim() !== "") paths.add(unquotePath(row));
  }
  const status = await git(cwd, [
    "status",
    "--porcelain",
    "--untracked-files=no",
  ]);
  const names = await git(
    cwd,
    ["diff", "--name-only", "--no-renames", "-z", start.head, "HEAD", "--"],
    32 * 1024 * 1024,
  );
  const patch = await git(
    cwd,
    [
      "diff",
      "--unified=0",
      "--no-color",
      "--no-ext-diff",
      "--no-renames",
      start.head,
      "HEAD",
      "--",
    ],
    MAX_AUDIT_DIFF_BYTES,
  );
  const failed =
    [log, status, names].some((r) => r.code !== 0) ||
    (patch.code !== 0 && !patch.overflow);
  for (const name of names.stdout.split("\0")) if (name) paths.add(name);
  let unreadable: string | undefined = failed
    ? "a git command failed"
    : undefined;
  if (commits.length > MAX_AUDIT_COMMITS)
    unreadable = `the job made more than ${MAX_AUDIT_COMMITS} commits`;
  else if (paths.size > MAX_AUDIT_PATHS)
    unreadable = `the job touched more than ${MAX_AUDIT_PATHS} paths`;
  return {
    ...(unreadable ? { unreadable } : {}),
    commits: commits.slice(0, MAX_AUDIT_COMMITS).filter((v) => SHA.test(v)),
    dirty: status.stdout.trim() !== "",
    changed: [...paths].slice(0, MAX_AUDIT_PATHS),
    diff: patch.overflow || patch.code !== 0 ? null : readDiff(patch.stdout),
    incomplete: patch.overflow === true,
  };
}

const jobsFile = (config: MissionConfig) => `${config.dir}/${config.jobs}`;

/** The largest jobs log searched in full for a job its tail does not hold. */
export const MAX_JOBS_LOG_BYTES = 256 * 1024 * 1024;

/**
 * The newest line the jobs log holds for a job id; a finished line is final.
 * The tail is read first; a job whose lines are all older than it is found by
 * streaming the whole log, so a long-running job never becomes unknown.
 */
export async function latestJobLine(
  root: string,
  config: MissionConfig,
  id: string,
): Promise<Job | undefined> {
  const recent = (await readJobs(root, config)).find(
    (entry) => entry.id === id,
  );
  if (recent) return recent;
  let found: Job | undefined;
  try {
    const lines = await streamLines(root, jobsFile(config), MAX_JOBS_LOG_BYTES);
    if (!lines) return undefined;
    for await (const line of lines)
      try {
        const entry = JSON.parse(line) as Job | null;
        if (entry && entry.id === id && replacesJobLine(found)) found = entry;
      } catch {
        /* a malformed line names nothing */
      }
  } catch (error) {
    if (error instanceof AnomalyBoundError)
      throw new Error(
        `The jobs log is larger than ${MAX_JOBS_LOG_BYTES / 1024 / 1024} MiB; the job could not be looked up`,
        { cause: error },
      );
    throw error;
  }
  return found;
}

/** The newest line of every job in the jobs log, in first-seen order; a finished line is final. */
export async function readJobs(
  root: string,
  config: MissionConfig,
): Promise<Job[]> {
  const raw = (await safeRead(root, jobsFile(config), { tail: true })) ?? "";
  const latest = new Map<string, Job>();
  for (const row of raw.split("\n"))
    try {
      const entry = JSON.parse(row) as Job | null;
      if (
        entry &&
        typeof entry.id === "string" &&
        replacesJobLine(latest.get(entry.id))
      )
        latest.set(entry.id, entry);
    } catch {
      /* a malformed line names nothing */
    }
  return [...latest.values()];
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
  /** Why the job has no worktree of its own; the audit then cannot be clean. */
  noCwd?: string;
  pid?: string;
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
  if (input.cwd !== undefined && input.noCwd !== undefined)
    throw new Error("--cwd and --no-cwd cannot both be given");
  if (input.cwd === undefined && input.noCwd === undefined)
    throw new Error(
      "A job needs --cwd <dir> (its worktree) or --no-cwd <reason>",
    );
  const noCwd =
    input.noCwd === undefined ? undefined : text(input.noCwd, "Reason");
  let pid: number | undefined;
  if (input.pid !== undefined) {
    pid = Number(input.pid);
    if (!Number.isInteger(pid) || pid < 1 || pid > 4_194_304)
      throw new Error("--pid must be a process id");
  }
  let start:
    { head: string; branch: string; worktree: string; cwd: string } | undefined;
  if (input.cwd !== undefined) {
    // The folder must be a checkout or linked worktree of THIS project: its
    // common git directory is the project's. Anything else is refused.
    const cwd = await realpath(input.cwd).catch(() => null);
    if (cwd === null) throw new Error("--cwd is not a readable folder");
    const own = await commonDirOf(root);
    const theirs = await commonDirOf(cwd);
    if (own === null || theirs === null || own !== theirs)
      throw new Error(
        "--cwd must be a checkout or linked worktree of this project",
      );
    const head = await git(cwd, ["rev-parse", "HEAD"]);
    const top = await git(cwd, ["rev-parse", "--show-toplevel"]);
    const worktree = await realpath(top.stdout.trim()).catch(() => null);
    if (
      head.code !== 0 ||
      !/^[0-9a-f]{7,64}$/i.test(head.stdout.trim()) ||
      worktree === null
    )
      throw new Error("--cwd has no readable starting commit");
    const named = await git(cwd, ["symbolic-ref", "-q", "--short", "HEAD"]);
    start = {
      head: head.stdout.trim(),
      branch: named.code === 0 ? named.stdout.trim() : "(detached)",
      worktree,
      cwd: input.cwd,
    };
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
    ...(start
      ? {
          cwd: start.cwd,
          startHead: start.head,
          startBranch: start.branch,
          worktree: start.worktree,
        }
      : {}),
    ...(noCwd ? { noCwd } : {}),
    ...(pid ? { pid } : {}),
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
  if (prior.role === "engineer" && given.length > 0)
    throw new Error(
      "--commit is not accepted for an engineer job: its commits are read from its worktree",
    );
  const summary =
    input.summary === undefined ? undefined : text(input.summary, "Summary");
  const start: JobStart | undefined = prior.startHead
    ? {
        head: prior.startHead,
        ...(prior.startBranch !== undefined
          ? { branch: prior.startBranch }
          : {}),
        ...(prior.worktree ? { worktree: prior.worktree } : {}),
      }
    : prior.base
      ? { head: prior.base }
      : undefined;
  const gathered = prior.cwd ? await gatherFacts(prior.cwd, start) : undefined;
  const commits = gathered?.commits ?? given;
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
      ...(gathered?.unreadable
        ? { unreadable: gathered.unreadable }
        : prior.cwd && !prior.startHead
          ? {
              unreadable:
                "the job line was written before its start was recorded",
            }
          : {}),
      ...(prior.cwd
        ? {}
        : { noWorktree: prior.noCwd ?? "the job recorded no worktree" }),
      ...(gathered?.rewritten ? { rewritten: gathered.rewritten } : {}),
      ...(gathered?.moved ? { moved: gathered.moved } : {}),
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
