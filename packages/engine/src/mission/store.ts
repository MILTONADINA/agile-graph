import { constants } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { containsSecret } from "../policy.js";
import { safeRead } from "./collectors.js";

export function text(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    !value.trim() ||
    value.length > 16_384 ||
    value.includes("\0")
  )
    throw new Error(
      `${label} must be nonempty text (at most 16384 characters)`,
    );
  if (containsSecret(value))
    throw new Error(`${label} must not contain a secret`);
  return value;
}

function validatePath(relative: string): string[] {
  if (
    !relative ||
    path.isAbsolute(relative) ||
    /[\\\0:]/.test(relative) ||
    containsSecret(relative) ||
    /(^|\/)\.env|secret|credential|\.pem$|\.key$/i.test(relative)
  )
    throw new Error("Unsafe mission log path");
  const parts = relative.split("/");
  if (
    parts.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        /[. ]$/.test(part) ||
        /^(?:\.env.*|\.git|\.config|\.ssh|\.aws|\.gnupg|\.azure|\.kube|(?:secrets?|credentials?|tokens?|api[-_]?keys?|private[-_]?keys?)(?:[._-].*)?|providers\.json|project\.json|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|\.npmrc|\.netrc|\.git-credentials)$/i.test(
          part,
        ) ||
        /\.(?:pem|key|p12|pfx|keystore)$/i.test(part),
    )
  )
    throw new Error("Unsafe or secret mission log path");
  return parts;
}

export async function existing(file: string) {
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return undefined;
  }
}

/** Validate every existing component before creating any directory. */
export async function logPath(root: string, relative: string) {
  const parts = validatePath(relative);
  const rootStat = await lstat(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory())
    throw new Error("Mission root must be a real directory");
  const base = await realpath(root);
  let current = base;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    const stat = await existing(current);
    if (
      stat &&
      (stat.isSymbolicLink() ||
        (index === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()))
    )
      throw new Error(
        "Mission log paths must not contain symlinks or special files",
      );
  }
  return { base, parts, file: current };
}

const TAIL_BYTES = 1024 * 1024;

/** Ids already recorded in a log, read from its tail; a missing log has none. */
export async function knownIds(
  root: string,
  relative: string,
  key: string,
): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const line of (
    (await safeRead(root, relative, { tail: true })) ?? ""
  ).split("\n")) {
    try {
      const value = (JSON.parse(line) as Record<string, unknown> | null)?.[key];
      if (typeof value === "string") ids.add(value);
    } catch {
      /* a malformed line names nothing */
    }
  }
  return ids;
}

/** Re-reads of a log whose last line has not ended yet, and the wait between them. */
const UNFINISHED_LINE_RETRIES = 10;
const UNFINISHED_LINE_WAIT_MS = 25;

/**
 * The complete lines at the end of a log ("" when it is missing or empty), or
 * null when its last line has not ended in a newline.
 */
async function readTail(file: string): Promise<string | null> {
  if (!(await existing(file))) return "";
  const reader = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = await reader.stat();
    if (!opened.isFile()) throw new Error("Mission log is not a regular file");
    // Only the end of the log matters: it must end in a newline, and
    // lesson numbers grow, so a large log never blocks an append.
    const start = Math.max(0, opened.size - TAIL_BYTES);
    const buffer = Buffer.alloc(opened.size - start);
    const { bytesRead } = await reader.read(buffer, 0, buffer.length, start);
    if (bytesRead > 0 && buffer[bytesRead - 1] !== 0x0a) return null;
    let prior = buffer.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const newline = prior.indexOf("\n");
      prior = newline < 0 ? "" : prior.slice(newline + 1);
    }
    return prior;
  } finally {
    await reader.close();
  }
}

/** One append write, no following a final symlink, private new directories. */
export async function append(
  root: string,
  relative: string,
  record: (prior: string) => unknown,
): Promise<void> {
  const target = await logPath(root, relative);
  let prior: string;
  // Another writer's line can be seen before it is written in full, so a
  // log that does not end in a newline is read again for a short while
  // before the append is refused.
  for (let attempt = 0; ; attempt++) {
    const ended = await readTail(target.file);
    if (ended !== null) {
      prior = ended;
      break;
    }
    if (attempt >= UNFINISHED_LINE_RETRIES)
      throw new Error("Mission log must end with a newline before appending");
    await sleep(UNFINISHED_LINE_WAIT_MS);
  }
  // Validate the complete record, including lesson numbering, before mkdir.
  const line = Buffer.from(`${JSON.stringify(record(prior))}\n`, "utf8");
  let directory = target.base;
  for (const part of target.parts.slice(0, -1)) {
    directory = path.join(directory, part);
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const stat = await lstat(directory);
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw new Error("Mission log parent must be a real directory");
  }
  await logPath(root, relative);
  const handle = await open(
    target.file,
    constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    if (!(await handle.stat()).isFile())
      throw new Error("Mission log must be a regular file");
    const { bytesWritten } = await handle.write(line);
    if (bytesWritten !== line.length)
      throw new Error("Incomplete mission log append");
  } finally {
    await handle.close();
  }
}
