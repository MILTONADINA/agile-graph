/**
 * The one place mission code decides how git is run: with a clean environment
 * that cannot choose the repository, its config or its object store, and with
 * branches named by their full ref so a tag can never stand in for one.
 */

import { execFile } from "node:child_process";
import { devNull } from "node:os";
import { promisify } from "node:util";

const REPOSITORY_SELECTION =
  /^GIT_(?:DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|CEILING_DIRECTORIES|PREFIX|CONFIG(?:_.*)?)$/;

/** The environment for every git call: no repository or config selection. */
export function gitEnvironment(
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(base))
    if (!REPOSITORY_SELECTION.test(key)) env[key] = value;
  env.GIT_OPTIONAL_LOCKS = "0";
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
  return [
    "core.fsmonitor=false",
    `core.hooksPath=${devNull}`,
    "core.pager=cat",
    "diff.external=",
    "core.sshCommand=false",
    "credential.helper=",
    "protocol.ext.allow=never",
    "core.ignoreStat=false",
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

const filterCache = new Map<string, { at: number; args: string[] }>();
const FILTER_TTL_MS = 5_000;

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

/** `-c filter.<name>.clean=` (and the others) for every filter the repository configures. */
async function filterOverrides(
  args: string[],
  options: GitOptions,
): Promise<string[]> {
  const at = args.indexOf("-C");
  const directory = at >= 0 ? args[at + 1] : options.cwd;
  if (!directory) return [];
  const cached = filterCache.get(directory);
  if (cached && Date.now() - cached.at < FILTER_TTL_MS) return cached.args;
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
  // Exit 1 is "no such key"; anything else means the config could not be
  // inspected, so the call goes ahead only with every filter named blank.
  const keys = listed.stdout.split("\0").filter(Boolean);
  const overrides = keys.flatMap((key) => [
    "-c",
    `${key}=${key.endsWith(".required") ? "false" : ""}`,
  ]);
  filterCache.set(directory, { at: Date.now(), args: overrides });
  return overrides;
}

/** Run git with the repository's own config neutralised. Never throws: failure is a nonzero code. */
export async function runGit(
  args: string[],
  options: GitOptions = {},
): Promise<GitResult> {
  return run(
    hardenedGitArgs(args, await filterOverrides(args, options)),
    options,
  );
}
