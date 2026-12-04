/**
 * The one place mission code decides how git is run: with a clean environment
 * that cannot choose the repository, its config or its object store, and with
 * branches named by their full ref so a tag can never stand in for one.
 */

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
