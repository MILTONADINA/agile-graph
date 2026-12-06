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
import type { GateResult } from "./gate.js";
import { checkMatrix } from "./matrix.js";
import { nodeDeps, nodeGateDeps } from "./node-deps.js";
import { checkRatchet, type RatchetDeps } from "./ratchet.js";
import { checkReport } from "./report.js";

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
            `  ${reason.code}${reason.field ? ` (${printable(reason.field)})` : ""}: ${printable(reason.message)}`,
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

/** Exit codes shared by the file gates: 0 accepted, 1 refused, 2 internal error. */
export const GATE_EXIT = { accepted: 0, refused: 1, error: 2 } as const;

export function formatGate(result: GateResult): string {
  const lines = result.accepted
    ? [`accepted: ${result.command}`, `  ${result.notice}`]
    : [
        `refused: ${result.command}`,
        ...result.reasons.map(
          (reason) =>
            `  ${reason.code}${reason.field ? ` (${printable(reason.field)})` : ""}: ${printable(reason.message)}`,
        ),
      ];
  if (result.truncated)
    lines.push("  more reasons were found and are not listed");
  return `${lines.join("\n")}\n`;
}

function gateFailure(command: string, file: string): GateResult {
  return {
    schemaVersion: 1,
    command: `defense ${command}`,
    file: file.slice(0, 200),
    decision: "refused",
    accepted: false,
    notice: "the check could not complete; nothing was accepted",
    reasons: [
      {
        code: "internal-error",
        field: "",
        message: "the check could not complete; nothing was accepted",
      },
    ],
    truncated: false,
    summary: {},
    checkedAt: new Date().toISOString(),
  };
}

function finishGate(result: GateResult, options: { json?: boolean }): void {
  process.stdout.write(
    options.json ? `${JSON.stringify(result, null, 2)}\n` : formatGate(result),
  );
  process.exitCode = result.accepted
    ? GATE_EXIT.accepted
    : result.reasons.some((reason) => reason.code === "internal-error")
      ? GATE_EXIT.error
      : GATE_EXIT.refused;
}

const GATES = ["check-matrix", "check-report", "check-ratchet"] as const;

/**
 * The documented refusal for a failure outside the command's own action,
 * such as a pre-action hook. Reads only argv; sends nothing anywhere.
 */
export function reportDefenseFailure(argv: readonly string[]): void {
  const gate = GATES.find((name) => argv.includes(name));
  if (gate) {
    finishGate(gateFailure(gate, ""), { json: argv.includes("--json") });
    return;
  }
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
  gateDeps: () => RatchetDeps = nodeGateDeps,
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
  const gate = (
    name: "check-matrix" | "check-report",
    check: typeof checkMatrix | typeof checkReport,
    description: string,
  ) =>
    defense
      .command(name)
      .description(description)
      .option(
        "--file <path>",
        "Project-relative file to check (default .graph/defense/...)",
      )
      .option("--json", "Print the result as JSON (schemaVersion 1)")
      .option(
        "--receipts <dir>",
        "Trusted receipts directory, absolute or project-relative (default .graph/defense/receipts)",
      )
      .action(
        async (options: {
          file?: string;
          json?: boolean;
          receipts?: string;
        }) => {
          try {
            finishGate(
              await check(
                {
                  root: root(),
                  file: options.file,
                  receipts: options.receipts,
                },
                gateDeps(),
              ),
              options,
            );
          } catch {
            finishGate(gateFailure(name, options.file ?? ""), options);
          }
        },
      );
  gate(
    "check-matrix",
    checkMatrix,
    "Check the attack-surface matrix file (.graph/defense/matrix.json): minimum rows, controls or open items, recorded row-specific receipts, last-test dates, threat-model surfaces, tripwire rehearsals and advisory mapping. Exits 0 accepted, 1 refused, 2 on an internal error",
  );
  gate(
    "check-report",
    checkReport,
    "Check the round and finding report (.graph/defense/report.json): recorded row-specific receipts, closed-finding proof fields, verifier separation, claims, secret-shaped strings, final-report fields, scanner flags and consecutive clean rounds. Exits 0 accepted, 1 refused, 2 on an internal error",
  );
  defense
    .command("check-ratchet")
    .description(
      "Compare the working tree with its merge base on the main branch and refuse any regression: a reopened or removed finding, fewer clean rounds, a removed tripwire or row, a lowered severity without a receipt, and any protected baseline that gains an entry, a lowered number, a raised ceiling or a new allow-list entry. The protected list is read from the merge base. No approval lets a regression pass. Exits 0 accepted, 1 refused, 2 on an internal error",
    )
    .option(
      "--base <ref>",
      "Branch or tag to take the merge base with (default main, then origin/main)",
    )
    .option("--json", "Print the result as JSON (schemaVersion 1)")
    .action(async (options: { base?: string; json?: boolean }) => {
      try {
        finishGate(
          await checkRatchet({ root: root(), base: options.base }, gateDeps()),
          options,
        );
      } catch {
        finishGate(gateFailure("check-ratchet", ""), options);
      }
    });
}

/** Control and non-ASCII characters never reach a terminal. */
function printable(text: string): string {
  return text.replace(/[^\x20-\x7e]/g, "?");
}
