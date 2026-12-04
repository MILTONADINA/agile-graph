import { randomInt } from "node:crypto";
import { createInterface } from "node:readline";

/**
 * The one gate in front of every action only the project's owner may take:
 * authorizing stored memory text for a cloud client, accepting a proposed
 * memory as a binding requirement, and approving a plan.
 *
 * It asks for a person at a terminal. It is deliberate friction for an
 * automated process that has shell access, and it is not a security
 * boundary: a process can allocate a pseudo-terminal and read the code from
 * it. A factor only the owner holds is separate, later work.
 */
export type OwnerGateReason =
  "worker" | "ci" | "no-terminal" | "challenge-failed" | "challenge-timeout";

export type OwnerGateResult =
  { ok: true; channel: "owner-gate" } | { ok: false; reason: OwnerGateReason };

export interface OwnerGateDeps {
  /** Whether standard input is a terminal. */
  stdinIsTerminal: boolean;
  /** Whether standard error, where the challenge is printed, is a terminal. */
  stderrIsTerminal: boolean;
  env: Readonly<Record<string, string | undefined>>;
  writeStderr(text: string): void;
  /**
   * Reads one line typed at the terminal. Resolves null when the time runs
   * out or the input ends before a line arrives.
   */
  readLine(timeoutMs: number): Promise<string | null>;
  /** A uniformly random integer in [0, maxExclusive), from a cryptographic source. */
  randomInt(maxExclusive: number): number;
  /** Milliseconds, from any fixed origin. */
  now(): number;
}

/** No 0, O, 1, I or L: every character reads the same in any typeface. */
export const OWNER_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const OWNER_CODE_LENGTH = 6;
export const OWNER_CODE_TIMEOUT_MS = 60_000;

/** CI is set and not one of the usual spellings of "off". */
function ciIsSet(value: string | undefined): boolean {
  if (value === undefined) return false;
  return !["", "0", "false"].includes(value.trim().toLowerCase());
}

/**
 * Decides whether a person at a terminal consents to `action`, one plain
 * sentence naming what will be allowed and the exact item. The code is
 * generated here for this call alone, printed once to the terminal, and
 * never logged, stored or taken from an argument or the environment.
 */
export async function ownerPresence(
  action: string,
  deps: OwnerGateDeps,
): Promise<OwnerGateResult> {
  if ((deps.env.GRAPH_ENGINE_WORKER ?? "") !== "")
    return { ok: false, reason: "worker" };
  if (ciIsSet(deps.env.CI)) return { ok: false, reason: "ci" };
  if (!deps.stdinIsTerminal || !deps.stderrIsTerminal)
    return { ok: false, reason: "no-terminal" };
  let code = "";
  for (let index = 0; index < OWNER_CODE_LENGTH; index++)
    code += OWNER_CODE_ALPHABET[deps.randomInt(OWNER_CODE_ALPHABET.length)];
  deps.writeStderr(
    `\n${action}\nTo confirm, type this code within ${OWNER_CODE_TIMEOUT_MS / 1000} seconds, exactly as shown (one attempt): ${code}\nCode: `,
  );
  const started = deps.now();
  const typed = await deps.readLine(OWNER_CODE_TIMEOUT_MS);
  deps.writeStderr("\n");
  if (typed === null || deps.now() - started > OWNER_CODE_TIMEOUT_MS)
    return { ok: false, reason: "challenge-timeout" };
  // A Windows console ends the line with a carriage return as well.
  const answer = typed.replace(/[\r\n]+$/, "");
  return answer === code
    ? { ok: true, channel: "owner-gate" }
    : { ok: false, reason: "challenge-failed" };
}

/** The real terminal, for the command line; a test passes its own streams. */
export function terminalOwnerGateDeps(
  streams: {
    input: NodeJS.ReadableStream;
    output: NodeJS.WritableStream;
  } = { input: process.stdin, output: process.stderr },
): OwnerGateDeps {
  return {
    stdinIsTerminal: Boolean(process.stdin.isTTY),
    stderrIsTerminal: Boolean(process.stderr.isTTY),
    env: process.env,
    writeStderr: (text) => {
      process.stderr.write(text);
    },
    readLine: (timeoutMs) =>
      new Promise<string | null>((resolve) => {
        const prompt = createInterface({
          input: streams.input,
          output: streams.output,
        });
        let done = false;
        const finish = (line: string | null) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          prompt.close();
          resolve(line);
        };
        const timer = setTimeout(() => finish(null), timeoutMs);
        // The first line is the one attempt; end of input before one is none.
        prompt.once("line", (line) => finish(line));
        prompt.once("close", () => finish(null));
      }),
    randomInt: (maxExclusive) => randomInt(maxExclusive),
    now: () => Date.now(),
  };
}
