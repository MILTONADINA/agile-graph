import { command } from "../util.js";
import { COMMIT } from "./gate.js";
import type { BlobRead, GitReader } from "./ratchet.js";

/**
 * No inherited `GIT_*` variable reaches git: they can point it at other
 * repository state (`GIT_DIR`, `GIT_GRAFT_FILE`, `GIT_SHALLOW_FILE`), inject
 * configuration (`GIT_CONFIG_PARAMETERS`, `GIT_CONFIG_COUNT`) or other
 * programs (`GIT_EXEC_PATH`). System and global configuration are not read.
 */
function gitEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env))
    if (!name.toUpperCase().startsWith("GIT_")) env[name] = value;
  return {
    ...env,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
  };
}
const NAMESPACE = /^refs\/(?:heads|remotes|tags)\/[^\n]+$/;
const PINNED = new Set(["refs/remotes/origin/main", "refs/heads/main"]);
const git = async (
  root: string,
  args: string[],
  maxBytes: number,
  allowedCodes = [0],
) => {
  const result = await command("git", ["-C", root, ...args], {
    env: gitEnvironment(),
    timeoutMs: 15_000,
    maxBytes,
  });
  if (!allowedCodes.includes(result.code))
    throw new Error("Git command failed");
  return result;
};

/** Reads the local repository only: no fetch, no remote, nothing written. */
export const nodeGit: GitReader = {
  async mergeBase(root, refs) {
    const commitOf = async (name: string) => {
      const r = await git(
        root,
        [
          "rev-parse",
          "--verify",
          "--quiet",
          "--end-of-options",
          `${name}^{commit}`,
        ],
        1024,
        [0, 1],
      );
      const sha = r.stdout.trim();
      return r.code === 0 && COMMIT.test(sha) ? sha : undefined;
    };
    const head = await commitOf("HEAD");
    if (!head) return undefined;
    const branch = await git(
      root,
      ["symbolic-ref", "-q", "HEAD"],
      1024,
      [0, 1],
    );
    const current = branch?.code === 0 ? branch.stdout.trim() : "";
    for (const ref of refs) {
      const full = await git(
        root,
        [
          "rev-parse",
          "--symbolic-full-name",
          "--verify",
          "--quiet",
          "--end-of-options",
          ref,
        ],
        1024,
        [0, 1],
      );
      // Only an unambiguous branch, remote branch or tag: never a pseudo-ref or a raw hash.
      const name = full.stdout.trim();
      const pinned = PINNED.has(name);
      if (
        full.code !== 0 ||
        !NAMESPACE.test(name) ||
        (!pinned && name === current)
      )
        continue;
      // A ref that holds HEAD would compare HEAD with itself and hide the change;
      // only the main branch may, when the run is on main or nothing is committed yet.
      const tip = await commitOf(name);
      if (!tip || (!pinned && tip === head)) continue;
      const result = await git(root, ["merge-base", "HEAD", tip], 1024, [0, 1]);
      const sha = result.stdout.trim();
      if (result.code === 0 && COMMIT.test(sha) && (pinned || sha !== head))
        return sha;
    }
    return undefined;
  },
  async show(root, commit, file, maxBytes): Promise<BlobRead> {
    const tree = await git(root, ["ls-tree", commit, "--", file], 4096);
    if (tree.code !== 0) return { kind: "invalid" };
    const line = tree.stdout.trim();
    if (line === "") return { kind: "absent" };
    const match = /^(\d{6}) blob ([0-9a-f]{40})\t/.exec(line);
    if (!match || (match[1] !== "100644" && match[1] !== "100755"))
      return { kind: "special" };
    const size = Number(
      (await git(root, ["cat-file", "-s", match[2]], 64)).stdout,
    );
    if (!Number.isFinite(size) || size > maxBytes) return { kind: "too-large" };
    const blob = await git(
      root,
      ["cat-file", "blob", match[2]],
      maxBytes + 1024,
    );
    if (blob.code !== 0) return { kind: "invalid" };
    // A byte-order mark or a replacement character means the bytes were not plain UTF-8.
    if (blob.stdout.startsWith("﻿") || blob.stdout.includes("�"))
      return { kind: "invalid" };
    return { kind: "text", text: blob.stdout };
  },
};
