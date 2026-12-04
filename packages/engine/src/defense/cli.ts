import type { Command } from "commander";
import { loadProject } from "../project.js";
import {
  ACCEPTED_NOTICE,
  REFUSED_NOTICE,
  checkTarget,
  type CheckTargetResult,
  type DefenseDeps,
} from "./check-target.js";
import type { RefusalCode } from "./definition.js";
import { nodeDeps } from "./node-deps.js";

/**
 * Exit codes of `defense check-target`, stable and documented in
 * docs/self-attack-defense.md. 0 means the definition is acceptable, which is
 * not permission to run anything. Commander's own usage errors (a missing
 * argument) exit 1 before this code runs and print no result.
 */
export const CHECK_TARGET_EXIT = {
  definitionAcceptable: 0,
  refused: 1,
  error: 2,
} as const;

export function formatResult(result: CheckTargetResult): string {
  const lines = result.definitionAccepted
    ? [
        `definition acceptable: ${result.targetId}`,
        "  runtime: unverified",
        `  ${result.notice}`,
      ]
    : [
        `refused: ${result.targetId}`,
        ...result.reasons.map(
          (reason) =>
            `  ${reason.code}${reason.field ? ` (${reason.field})` : ""}: ${reason.message}`,
        ),
      ];
  if (result.truncated)
    lines.push("  more reasons were found and are not listed");
  return `${lines.join("\n")}\n`;
}

function refusal(
  targetId: string,
  code: Extract<RefusalCode, "project-config-unreadable" | "internal-error">,
  message: string,
): CheckTargetResult {
  return {
    schemaVersion: 1,
    command: "defense check-target",
    targetId: targetId.slice(0, 80),
    decision: "refused",
    definitionAccepted: false,
    runtime: "unverified",
    notice: REFUSED_NOTICE,
    reasons: [{ code, field: "", message }],
    truncated: false,
    checkedAt: new Date().toISOString(),
  };
}

function finish(
  result: CheckTargetResult,
  options: { json?: boolean },
  code: number,
): void {
  process.stdout.write(
    options.json
      ? `${JSON.stringify(result, null, 2)}\n`
      : formatResult(result),
  );
  process.exitCode = code;
}

/**
 * The documented refusal for a failure outside the command's own action,
 * such as a pre-action hook. Reads only argv; sends nothing anywhere.
 */
export function reportDefenseFailure(argv: readonly string[]): void {
  const at = argv.indexOf("check-target");
  finish(
    refusal(
      at >= 0
        ? (argv.slice(at + 1).find((arg) => !arg.startsWith("-")) ?? "")
        : "",
      "internal-error",
      "the check could not complete; nothing was accepted",
    ),
    { json: argv.includes("--json") },
    CHECK_TARGET_EXIT.error,
  );
}

/** Registers `defense` and its subcommands on the program. */
export function registerDefenseCommands(
  program: Command,
  root: () => string,
  deps: (options: { resolve: boolean }) => DefenseDeps = nodeDeps,
): void {
  const defense = program
    .command("defense")
    .description(
      "Self-attack defense gates: validators that exit non-zero, so a project can register them as checks",
    );
  defense
    .command("check-target <target-id>")
    .description(
      `Check a defense target's definition: a declared, authorized live target whose record names synthetic data, fixture-only mounts and loopback-only endpoints on declared ports. It checks a file and never connects to or runs the target; ${ACCEPTED_NOTICE}. Exits 0 definition acceptable, 1 refused, 2 on an internal error`,
    )
    .option("--json", "Print the result as JSON (schemaVersion 1)")
    .option(
      "--no-resolve",
      "Never resolve a name: a host name is refused, only loopback address literals pass, and the command sends nothing at all",
    )
    .action(
      async (
        targetId: string,
        options: { json?: boolean; resolve: boolean },
      ) => {
        const projectRoot = root();
        let result: CheckTargetResult;
        try {
          let liveTargets;
          try {
            liveTargets =
              (await loadProject(projectRoot)).security?.liveTargets ?? [];
          } catch {
            return finish(
              refusal(
                targetId,
                "project-config-unreadable",
                "the project configuration cannot be read",
              ),
              options,
              CHECK_TARGET_EXIT.refused,
            );
          }
          result = await checkTarget(
            { root: projectRoot, targetId, liveTargets },
            deps({ resolve: options.resolve }),
          );
        } catch {
          return finish(
            refusal(
              targetId,
              "internal-error",
              "the check could not complete; nothing was accepted",
            ),
            options,
            CHECK_TARGET_EXIT.error,
          );
        }
        const internal = result.reasons.some(
          (reason) => reason.code === "internal-error",
        );
        finish(
          result,
          options,
          result.definitionAccepted
            ? CHECK_TARGET_EXIT.definitionAcceptable
            : internal
              ? CHECK_TARGET_EXIT.error
              : CHECK_TARGET_EXIT.refused,
        );
      },
    );
}
