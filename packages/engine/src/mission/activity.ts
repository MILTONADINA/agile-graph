import { lstat } from "node:fs/promises";
import path from "node:path";
import type { Collectors, Job, MissionSnapshot } from "./types.js";

/** At most this many changed paths are looked at per job. */
export const MAX_ACTIVITY_PATHS = 200;
const LIVE = ["starting", "running", "auditing"];

/** The paths a `git status --porcelain=v1 -z` listing names, renames included. */
export function porcelainPaths(output: string): string[] {
  const fields = output.split("\0");
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i]!;
    if (entry.length < 4) continue;
    paths.push(entry.slice(3));
    // A rename or copy is followed by the old name, which is not a file now.
    if (/[RC]/.test(entry.slice(0, 2))) i++;
  }
  return paths;
}

/**
 * What can be seen of live jobs from outside: for each live job with a
 * working directory, the newest modification time among its tracked and
 * untracked changed files that is later than the job's start. Bounded: one
 * status listing and at most 200 stat calls per job.
 */
export async function observeJobs(
  jobs: Job[],
  git: Collectors["git"],
  format: (date: Date) => string,
): Promise<NonNullable<MissionSnapshot["jobActivity"]>> {
  const result: NonNullable<MissionSnapshot["jobActivity"]> = {};
  const failed = (id: string, why: string) => {
    result[id] = { changedAt: null, paths: 0, failed: why };
  };
  for (const job of jobs.filter((entry) => LIVE.includes(entry.state))) {
    if (!job.cwd) continue;
    if (!path.isAbsolute(job.cwd)) {
      failed(job.id, "the job's folder is not an absolute path");
      continue;
    }
    try {
      try {
        await lstat(job.cwd);
      } catch {
        failed(job.id, "the job's folder is gone");
        continue;
      }
      const top = await git(["-C", job.cwd, "rev-parse", "--show-toplevel"]);
      const toplevel = top.stdout.trim();
      if (top.code !== 0 || !toplevel) {
        failed(job.id, "git cannot read the job's folder");
        continue;
      }
      const status = await git([
        "-C",
        job.cwd,
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
      ]);
      if (status.overflow) {
        failed(job.id, "the job's folder lists too many changed files to read");
        continue;
      }
      if (status.code !== 0) {
        failed(job.id, "git status failed in the job's folder");
        continue;
      }
      const listed = porcelainPaths(status.stdout);
      const started = Date.parse(job.started);
      let newest = -Infinity;
      for (const file of listed.slice(0, MAX_ACTIVITY_PATHS)) {
        try {
          const mtime = (await lstat(path.join(toplevel, file))).mtimeMs;
          if (mtime > newest && (!Number.isFinite(started) || mtime > started))
            newest = mtime;
        } catch {
          /* a deleted file has no time */
        }
      }
      const head = await git([
        "-C",
        job.cwd,
        "log",
        "-1",
        "--format=%cI",
        "HEAD",
      ]);
      const committed = Date.parse(head.stdout.trim());
      // A job's folder always has a commit (it is a worktree of one), so a
      // failed or unreadable answer is an observation failure, not "no commit".
      if (head.code !== 0 || !Number.isFinite(committed)) {
        failed(job.id, "the job's latest commit could not be read");
        continue;
      }
      result[job.id] = {
        changedAt: Number.isFinite(newest) ? format(new Date(newest)) : null,
        committedAt: format(new Date(committed)),
        paths: Math.min(listed.length, MAX_ACTIVITY_PATHS),
      };
    } catch {
      failed(job.id, "the job's folder could not be observed");
    }
  }
  return result;
}
