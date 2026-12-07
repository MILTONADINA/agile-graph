import { z } from "zod";
import { CHECK_IDS, type MissionConfig } from "./types.js";
import { safeRead } from "./collectors.js";
import { validBranchSetting } from "./git.js";

export const DEFAULT_PROTECTED_PATHS = [
  ".graph/project.json",
  ".github/workflows/**",
  "**/*baseline*.json",
];
export const DEFAULT_BASELINE_PATHS = [
  "**/baselines/**",
  "**/__snapshots__/**",
  "**/*.snap",
];
const nonnegative = z.number().finite().nonnegative();
const file = z
  .string()
  .min(1)
  .refine(
    (v) =>
      !/[\\\0:]/.test(v) &&
      !v.startsWith("/") &&
      v.split("/").every((p) => p !== ".." && p !== "." && p !== ""),
    "Expected a relative path without traversal",
  );
const branch = z
  .string()
  .refine(
    validBranchSetting,
    "Invalid git branch: use a branch name, or a refs/heads/ or refs/remotes/ ref",
  );
const threshold = <K extends string>(key: K, value: number, max = Infinity) =>
  z
    .object({ [key]: nonnegative.max(max).default(value) })
    .strict()
    .prefault({});
export const missionConfigSchema = z
  .object({
    dir: file.default(".graph/mission"),
    roadmap: file.default("roadmap.json"),
    decisions: file.default("decisions.jsonl"),
    reviews: file.default("reviews.jsonl"),
    lessons: file.default("lessons.jsonl"),
    dispositions: file.default("dispositions.jsonl"),
    anomalies: file.default("anomalies.jsonl"),
    answers: file.default("answers.jsonl"),
    jobs: file.default("jobs.jsonl"),
    checkLog: file.default("check-log.jsonl"),
    stories: file.default("stories.json"),
    architecture: file.default("architecture.json"),
    receipts: file.default("receipts"),
    specsDir: file.default("specs"),
    /** A commit that touches one of these globs sends a job to REJECT. */
    protectedPaths: z
      .array(z.string().min(1).max(200))
      .max(100)
      .default(DEFAULT_PROTECTED_PATHS),
    /** A commit that touches one of these globs sends a job to REVIEW. */
    baselinePaths: z
      .array(z.string().min(1).max(200))
      .max(100)
      .default(DEFAULT_BASELINE_PATHS),
    mainBranch: branch.default("main"),
    batchBranch: branch.optional(),
    github: z.boolean().default(false),
    /** The orchestrating session; named on the lead's card, never a credential. */
    orchestrator: z
      .object({
        engine: z.string().min(1).max(100),
        model: z.string().min(1).max(100),
        effort: z.string().min(1).max(32).optional(),
      })
      .strict()
      .optional(),
    maxLiveJobs: nonnegative.int().default(8),
    undispositionedAllowance: nonnegative.int().default(0),
    checks: z
      .object({
        "merge-gap": threshold("maxHours", 24),
        "score-24h": threshold("minGain", 0.5),
        "jobs-waiting": threshold("maxMinutes", 90),
        pipeline: z
          .object({ maxCommits: nonnegative.int().default(12) })
          .strict()
          .prefault({}),
        "green-unmerged": threshold("maxHours", 4),
        "fix-ratio": threshold("maxShare", 0.5, 1),
        "review-age": threshold("maxHours", 2),
        disk: threshold("minFreeShare", 0.1, 1),
        "cpu-idle": threshold("minIdlePercent", 10, 100),
        "quiet-job": threshold("quietMinutes", 15),
        "owner-items-aging": threshold("maxDays", 7),
      })
      .strict()
      .prefault({}),
    accepted: z
      .array(
        z
          .object({
            check: z.enum(CHECK_IDS),
            // Checked where acceptances are read (see `acceptanceReport`), so
            // one bad entry is ignored and reported, never a broken config.
            reason: z.string(),
            until: z.string(),
            at: z.string().optional(),
          })
          .strict(),
      )
      .max(1000)
      .default([]),
    /** The loopback port the watcher holds; by default derived from the project root. */
    watchPort: z.number().int().min(1024).max(65535).optional(),
    judgement: z
      .object({
        command: z.array(z.string().min(1).max(1000)).min(1).max(32),
        intervalMinutes: z.number().finite().positive().max(1440),
      })
      .strict()
      .optional(),
  })
  .strict();
export function parseConfig(
  value: unknown,
  platform: NodeJS.Platform = process.platform,
): MissionConfig {
  const config = missionConfigSchema.parse(value) as MissionConfig;
  // The command runs in its own process group so its tree can be killed;
  // there is no equivalent here yet, so it is refused rather than half-kept.
  if (config.judgement && platform === "win32")
    throw new Error("the judgement command is not supported on Windows yet");
  return config;
}
export function defaultConfig(): MissionConfig {
  return parseConfig({});
}
export const DEFAULT_CONFIG = defaultConfig();
export async function loadConfig(
  root: string,
  platform: NodeJS.Platform = process.platform,
): Promise<MissionConfig> {
  const raw = await safeRead(root, ".graph/mission.json");
  try {
    return raw === null
      ? defaultConfig()
      : parseConfig(JSON.parse(raw), platform);
  } catch (error) {
    throw new Error(
      `Invalid .graph/mission.json: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}
