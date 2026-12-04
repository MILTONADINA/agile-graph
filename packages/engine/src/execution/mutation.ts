import { readFile } from "node:fs/promises";
import type { ProjectConfig, ProjectPolicy } from "@agile-graph/contracts";
import { safePath } from "../policy.js";
import { CommandTerminatedError } from "../util.js";
import type { AddedFile, verifyInContainer } from "./docker.js";
import { generateMutants, type Mutant } from "./mutants.js";

/** At most this many mutants are run per analysis, across all files. */
export const MUTANTS_LIMIT = 12;
/** At most this many surviving mutants go back to the tester. */
export const SURVIVORS_FED_BACK = 10;

export type MutationOutcome =
  | {
      status: "baseline-failed" | "no-mutants";
      mutants: number;
      killed: number;
      survivors: Omit<Mutant, "content">[];
      score: null;
    }
  | {
      /**
       * time-budget: the deadline passed before every mutant ran, or before
       * the baseline gave a verdict.
       */
      status: "analyzed" | "time-budget";
      mutants: number;
      killed: number;
      /** Mutants with no verdict (not run, or no failing result): unscored. */
      inconclusive: number;
      survivors: Omit<Mutant, "content">[];
      /** killed / (killed + survivors), or null when nothing was scored. */
      score: number | null;
    };

/**
 * Runs a tester's proposed tests against mutants of the files the plan
 * names, each in the offline sandbox on a temporary view of the workspace
 * (the workspace is never written). Only checks that pass on the unmutated
 * code with the tests count: a mutant is killed when one of them fails on
 * it. When none pass, as before an implementation exists, nothing can be
 * measured and the analysis is skipped.
 */
export async function analyzeMutants(options: {
  workspace: string;
  /** The tester's proposal, staged: path to whole new content. */
  tests: ReadonlyMap<string, string>;
  /** Source files the plan names; test files are left out. */
  targets: readonly string[];
  checks: ProjectConfig["verification"];
  policy: ProjectPolicy;
  snapshotHash: string;
  verify: typeof verifyInContainer;
  signal?: AbortSignal;
  /** Milliseconds clock; tests inject one. */
  now?: () => number;
}): Promise<MutationOutcome> {
  const now = options.now ?? (() => performance.now());
  // The whole analysis (baseline and mutants) shares one check timeout:
  // once it has passed, no further mutant starts.
  const timeoutSeconds =
    options.policy.verificationTimeoutSeconds === null
      ? null
      : (options.policy.verificationTimeoutSeconds ??
        options.policy.timeoutSeconds);
  const deadline =
    timeoutSeconds === null ? Infinity : now() + timeoutSeconds * 1000;
  const added: AddedFile[] = [],
    replaced: AddedFile[] = [];
  for (const [file, content] of options.tests) {
    let exists = true;
    try {
      await readFile(await safePath(options.workspace, file, options.policy));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      exists = false;
    }
    (exists ? replaced : added).push({ path: file, content });
  }
  const run = (
    checks: ProjectConfig["verification"],
    mutated: AddedFile[] = [],
    policy: typeof options.policy = options.policy,
  ) =>
    options.verify(
      options.workspace,
      checks,
      policy,
      options.snapshotHash,
      options.signal,
      { added, replaced: [...replaced, ...mutated] },
    );
  // Every check, baseline or mutant, may use only the time left before the
  // shared deadline, never a fresh full timeout.
  const remaining = (): ProjectPolicy =>
    deadline === Infinity
      ? options.policy
      : {
          ...options.policy,
          verificationTimeoutSeconds: Math.max(
            1,
            Math.ceil((deadline - now()) / 1000),
          ),
        };
  // The sandbox stops at a check's first failure, so each runs on its own.
  const passing: ProjectConfig["verification"] = [];
  // A baseline check that ran and failed is a real baseline failure. A
  // deadline that cut the baseline short is not: it gives no verdict.
  let failed = false,
    timedOut = false;
  for (const check of options.checks) {
    if (now() >= deadline) {
      timedOut = true;
      break;
    }
    const [result] = await run([check], [], remaining());
    if (result?.code === 0) passing.push(check);
    else if (result) failed = true;
  }
  const mutants: Mutant[] = [];
  for (const file of [...options.targets].sort()) {
    if (options.tests.has(file) || mutants.length >= MUTANTS_LIMIT) continue;
    let content: string;
    try {
      content = await readFile(
        await safePath(options.workspace, file, options.policy),
        "utf8",
      );
    } catch {
      continue;
    }
    mutants.push(
      ...generateMutants(file, content, MUTANTS_LIMIT - mutants.length),
    );
  }
  const strip = ({ path, line, description }: Mutant) => ({
    path,
    line,
    description,
  });
  if (!passing.length && timedOut && !failed)
    return {
      status: "time-budget",
      mutants: mutants.length,
      killed: 0,
      inconclusive: mutants.length,
      survivors: [],
      score: null,
    };
  if (!passing.length)
    return {
      status: "baseline-failed",
      mutants: mutants.length,
      killed: 0,
      survivors: [],
      score: null,
    };
  if (!mutants.length)
    return {
      status: "no-mutants",
      mutants: 0,
      killed: 0,
      survivors: [],
      score: null,
    };
  const survivors: Mutant[] = [];
  let killed = 0,
    ran = 0;
  for (const mutant of mutants) {
    if (options.signal?.aborted) throw new Error("Run cancelled");
    if (now() >= deadline) break;
    ran++;
    let results: Awaited<ReturnType<typeof run>>;
    try {
      results = await run(
        passing,
        [{ path: mutant.path, content: mutant.content }],
        remaining(),
      );
    } catch (error) {
      // A mutant that hangs (an endless loop) is stopped at the shared
      // deadline: that is a detected mutant, not a reason to lose the
      // results gathered so far. Cancellation and other errors still throw,
      // including a ContainerRemovalError that wraps the termination.
      if (
        options.signal?.aborted ||
        now() < deadline ||
        !(error instanceof CommandTerminatedError)
      )
        throw error;
      killed++;
      break;
    }
    // Killed only by a check's own failing result; a run that returned
    // fewer results with none failing has no verdict and is not scored.
    if (results.some((result) => result.code !== 0)) killed++;
    else if (results.length === passing.length) survivors.push(mutant);
  }
  const scored = killed + survivors.length;
  return {
    status: ran < mutants.length ? "time-budget" : "analyzed",
    mutants: mutants.length,
    killed,
    inconclusive: mutants.length - scored,
    survivors: survivors.map(strip),
    score: scored ? killed / scored : null,
  };
}

/** What the tester is told about surviving mutants: locations and operators only. */
export function mutationFeedback(
  survivors: readonly Omit<Mutant, "content">[],
): string {
  return [
    "Your tests are not applied yet. They were run against small changes (mutants) of the code the plan names, and these changes went unnoticed by every check that passes on the current code:",
    ...survivors
      .slice(0, SURVIVORS_FED_BACK)
      .map(
        ({ path, line, description }) => `- ${path}:${line}: ${description}`,
      ),
    ...(survivors.length > SURVIVORS_FED_BACK
      ? [`- and ${survivors.length - SURVIVORS_FED_BACK} more`]
      : []),
    "Propose your complete set of new tests again, adding assertions that would fail under these changes. If a change cannot alter observable behaviour, or cannot be observed before the change is implemented, propose the same tests unchanged.",
  ].join("\n");
}
