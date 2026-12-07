import { lstat } from "node:fs/promises";
import path from "node:path";
import { listWorktreeFiles } from "./worktree.js";
import type { Collectors, Job, MissionSnapshot } from "./types.js";

/** At most this many changed paths are counted per job. */
export const MAX_ACTIVITY_PATHS = 200;
/** At most this many files are stat-ed per job and tick. */
export const MAX_ACTIVITY_STATS = 20_000;
const LIVE = ["starting", "running", "auditing"];

/**
 * What can be seen of live jobs from outside: for each live job with a
 * working directory, the newest tracked-file modification time later than the
 * job's start. Untracked files are deliberately not observed: classifying them
 * would read worker-selected ignore files. Bounded by MAX_ACTIVITY_STATS.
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
      // Names only: git never reads or hashes file content here, so no
      // filter the worker configures can run (see worktree.ts).
      const files = await listWorktreeFiles(git, toplevel);
      if (files === null) {
        failed(job.id, "git could not list the job's folder");
        continue;
      }
      const started = Date.parse(job.started);
      let newest = -Infinity;
      let changed = 0;
      for (const file of files.slice(0, MAX_ACTIVITY_STATS)) {
        try {
          const mtime = (await lstat(path.join(toplevel, file))).mtimeMs;
          if (!Number.isFinite(started) || mtime > started) {
            changed++;
            if (mtime > newest) newest = mtime;
          }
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
        paths: Math.min(changed, MAX_ACTIVITY_PATHS),
      };
    } catch {
      failed(job.id, "the job's folder could not be observed");
    }
  }
  return result;
}
