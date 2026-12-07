/**
 * The one place mission code decides how git is run: with a clean environment
 * that cannot choose the repository, its config or its object store, and with
 * branches named by their full ref so a tag can never stand in for one.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const REPOSITORY_SELECTION =
  /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CEILING_DIRECTORIES|PREFIX|CONFIG(?:_.*)?)$/i;

/** The id of the empty tree, which git knows without storing it. */
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

/** The environment for every git call: no repository or config selection. */
export function gitEnvironment(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base))
    if (!REPOSITORY_SELECTION.test(key)) env[key] = value;
  env.GIT_OPTIONAL_LOCKS = "0";
  // Read gitattributes from the empty tree (git 2.40+; older git ignores it),
  // so a worktree's .gitattributes can never name a filter for a mission call.
  env.GIT_ATTR_SOURCE = EMPTY_TREE;
  env.GIT_TERMINAL_PROMPT = "0";
  return env;
}

/** The full ref of a configured branch: `refs/heads/<name>` unless given as a ref. */
export function branchRef(branch: string): string {
  return branch.startsWith("refs/") ? branch : `refs/heads/${branch}`;
}

/**
 * The commit a configured branch names, by exact ref lookup: `show-ref
 * --verify` has no fallback, so a tag spelled like a branch never answers for
 * it. Null when the ref does not exist or is not a commit.
 */
export async function resolveBranchCommit(
  git: (args: string[]) => Promise<{ code: number; stdout: string }>,
  branch: string,
): Promise<string | null> {
  const ref = branchRef(branch);
  const shown = await git(["show-ref", "--verify", "--hash", "--", ref]);
  const id = shown.stdout.trim();
  if (shown.code !== 0 || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id))
    return null;
  const type = await git(["cat-file", "-t", id]);
  return type.code === 0 && type.stdout.trim() === "commit" ? id : null;
}

/** A branch name, or a full `refs/heads/...` or `refs/remotes/...` ref. */
export function validBranchSetting(value: string): boolean {
  if (!/^[A-Za-z0-9._/-]{1,100}$/.test(value)) return false;
  if (value.startsWith("-") || value.includes("..") || value.includes("//"))
    return false;
  if (value.endsWith("/") || value.endsWith(".lock") || value.endsWith("."))
    return false;
  if (value.startsWith("refs/"))
    return /^refs\/(?:heads|remotes)\/[^/]/.test(value);
  return true;
}

/**
 * The ONE place in the mission module that starts git. A repository a worker
 * controls can name programs in its own config (`core.fsmonitor`, hooks, a
 * pager, `diff.external`, textconv, filters, a credential helper, an ssh
 * command), so every call neutralises them. This matches `managedGit` in
 * `execution/git.ts` (hooks path to the null device, `core.fsmonitor=false`,
 * `core.ignoreStat=false`, `submodule.recurse=false`, repository-selection
 * variables stripped, filter commands blanked) and adds the pager, external
 * diff, ssh, credential and `ext::` transport settings. Like `managedGit` it
 * does not set `GIT_CONFIG_NOSYSTEM` or `GIT_CONFIG_GLOBAL`: the settings
 * below are passed on the command line, which outranks every config file.
 */

/** The program name; only this file starts it. */
export const GIT_PROGRAM = "git";
const execute = promisify(execFile);

/** The config every mission git call carries on its command line. */
export function neutralisedConfig(): string[] {
  // Git for Windows maps /dev/null itself; Node's \\.\nul is not a valid
  // Git config path. Keep the same spelling on every platform.
  return [
    "core.fsmonitor=false",
    "core.hooksPath=/dev/null",
    "core.pager=cat",
    "diff.external=",
    "log.showSignature=false",
    "gpg.program=",
    "gpg.ssh.program=",
    "gpg.x509.program=",
    "core.sshCommand=false",
    "credential.helper=",
    "protocol.ext.allow=never",
    "core.ignoreStat=false",
    "core.attributesFile=/dev/null",
    "core.excludesFile=/dev/null",
    "submodule.recurse=false",
  ].flatMap((setting) => ["-c", setting]);
}

const DIFFING = new Set(["diff", "log", "show"]);
/** The leading options (`-C dir`, `-c k=v`, `--flag`) and the subcommand of an argument list. */
function subcommandAt(args: string[]): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "-C" || a === "-c") i++;
    else if (!a.startsWith("-")) return i;
  }
  return -1;
}

/** The arguments git is started with: neutralised config, no pager, no external diff or textconv. */
export function hardenedGitArgs(
  args: string[],
  filters: string[] = [],
): string[] {
  const at = subcommandAt(args);
  const body = [...args];
  if (at >= 0 && DIFFING.has(body[at]!))
    body.splice(at + 1, 0, "--no-ext-diff", "--no-textconv");
  if (at >= 0 && (body[at] === "log" || body[at] === "show"))
    body.splice(at + 1, 0, "--no-show-signature");
  return ["--no-pager", ...neutralisedConfig(), ...filters, ...body];
}

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  /** The output was larger than `maxBuffer`. */
  overflow?: boolean;
}
export interface GitOptions {
  /** The directory git is started in; `-C <dir>` in the arguments may name another. */
  cwd?: string;
  timeoutMs?: number;
  maxBuffer?: number;
}

async function run(args: string[], options: GitOptions): Promise<GitResult> {
  try {
    const result = await execute(GIT_PROGRAM, args, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      encoding: "utf8",
      timeout: options.timeoutMs ?? 30_000,
      maxBuffer: options.maxBuffer ?? 1024 * 1024,
      env: gitEnvironment(),
    });
    return { code: 0, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    const e = error as {
      code?: unknown;
      stdout?: string;
      stderr?: string;
      killed?: boolean;
    };
    return {
      code: e.killed ? 124 : typeof e.code === "number" ? e.code : 127,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      overflow: e.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
    };
  }
}

/**
 * `-c filter.<name>.clean=` (and the others) for every filter the repository
 * configures, found afresh for every call so a filter added after an earlier
 * call is blanked too. Null when the config could not be listed in full.
 */
async function filterOverrides(
  args: string[],
  options: GitOptions,
): Promise<string[] | null> {
  const at = args.indexOf("-C");
  const directory = at >= 0 ? args[at + 1] : options.cwd;
  if (!directory) return [];
  const listed = await run(
    hardenedGitArgs([
      "-C",
      directory,
      "config",
      "--null",
      "--name-only",
      "--get-regexp",
      "^filter\\..*\\.(clean|smudge|process|required)$",
    ]),
    { ...options, cwd: undefined, timeoutMs: 10_000 },
  );
  // Exit 1 is "no such key"; any other failure, or a listing cut short, means
  // some filter may be unnamed, so the call is refused.
  if (listed.overflow || (listed.code !== 0 && listed.code !== 1)) return null;
  const keys = listed.stdout.split("\0").filter(Boolean);
  const overrides = keys.flatMap((key) => [
    "-c",
    `${key}=${key.endsWith(".required") ? "false" : ""}`,
  ]);
  return overrides;
}

/** Run git with the repository's own config neutralised. Never throws: failure is a nonzero code. */
export async function runGit(
  args: string[],
  options: GitOptions = {},
): Promise<GitResult> {
  const overrides = await filterOverrides(args, options);
  if (!overrides)
    return {
      code: 126,
      stdout: "",
      stderr: "refused: filter discovery failed or was cut short",
    };
  return run(hardenedGitArgs(args, overrides), options);
}
