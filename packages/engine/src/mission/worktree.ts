/**
 * What mission code may learn about a worktree without running a filter: git
 * is asked for names and the index's recorded stat data only, never to read or
 * hash file content (`status`, `diff` against the worktree, `add` and
 * `ls-files --modified` all can, and a worker controls the filter config).
 */

import { lstat } from "node:fs/promises";
import path from "node:path";

export interface GitCall {
  (
    args: string[],
  ): Promise<{ code: number; stdout: string; overflow?: boolean }>;
}

/** Tracked and untracked (not ignored) paths; null when git could not list them. */
export async function listWorktreeFiles(
  git: GitCall,
  cwd: string,
): Promise<string[] | null> {
  const listed = await git([
    "-C",
    cwd,
    "ls-files",
    "-z",
    "--cached",
    "--others",
    "--exclude-standard",
  ]);
  if (listed.code !== 0 || listed.overflow) return null;
  return [...new Set(listed.stdout.split("\0").filter(Boolean))];
}

const DEBUG_ENTRY =
  /^[\s\S]*?mtime: (\d+):(\d+)\n[\s\S]*?size: (\d+)\tflags: \d+\n/;

/**
 * Whether any tracked file no longer matches the stat data the index recorded
 * (missing, other size or other modification time). Conservative: a file that
 * was touched without changing counts as changed. Null when git could not list.
 */
export async function trackedFilesChanged(
  git: GitCall,
  cwd: string,
  top: string,
): Promise<boolean | null> {
  const listed = await git([
    "-C",
    cwd,
    "ls-files",
    "-z",
    "--cached",
    "--debug",
  ]);
  if (listed.code !== 0 || listed.overflow) return null;
  const pieces = listed.stdout.split("\0");
  let name = pieces.shift() ?? "";
  for (const piece of pieces) {
    const match = DEBUG_ENTRY.exec(piece);
    if (!match) return true;
    try {
      const seen = await lstat(path.join(top, name), { bigint: true });
      const nanos = seen.mtimeNs;
      if (
        nanos / 1_000_000_000n !== BigInt(match[1]!) ||
        nanos % 1_000_000_000n !== BigInt(match[2]!) ||
        seen.size !== BigInt(match[3]!)
      )
        return true;
    } catch {
      return true;
    }
    name = piece.slice(match[0].length);
  }
  return false;
}
