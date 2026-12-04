import type { DefenseFs } from "./check-target.js";
import { parseStrictJson } from "./json-strict.js";
import { isInside, normalizeReal, pathFor, samePath } from "./paths.js";
import type { Platform } from "./paths.js";

/** Codes every file gate shares. The set is stable: scripts may match on it. */
export type CommonCode =
  | "internal-error"
  | "project-config-unreadable"
  | "file-path-invalid"
  | "file-missing"
  | "file-symlink"
  | "file-not-regular"
  | "file-outside-project"
  | "file-too-large"
  | "file-unreadable"
  | "file-bom"
  | "file-changed"
  | "file-not-json"
  | "file-duplicate-key"
  | "shape-invalid"
  | "unknown-field"
  | "version-unsupported"
  | "non-ascii-value"
  | "too-many-entries"
  | "date-invalid"
  | "date-in-future";

export interface GateReason<C extends string = string> {
  code: C;
  /** Where in the file, such as `rows[2].evidence[0].ref`. */
  field: string;
  message: string;
}

export interface GateResult<C extends string = string> {
  schemaVersion: 1;
  command: string;
  file: string;
  decision: "accepted" | "refused";
  accepted: boolean;
  /** What a pass does not establish. Always present. */
  notice: string;
  reasons: GateReason<C>[];
  /** True when more than the listed reasons were found. */
  truncated: boolean;
  /** Counts a caller may show; never the file's own text. */
  summary: Record<string, number | string>;
  checkedAt: string;
}

export const MAX_GATE_REASONS = 50;
export const MAX_GATE_FILE_BYTES = 262_144;
export const MAX_GATE_TEXT = 512;
export const MAX_GATE_LONG_TEXT = 1024;
export const MAX_GATE_OUTPUT = 4096;

export class Collector<C extends string> {
  readonly reasons: GateReason<C>[] = [];
  truncated = false;
  readonly add = (code: C, field: string, message: string): void => {
    if (this.reasons.length >= MAX_GATE_REASONS) this.truncated = true;
    else this.reasons.push({ code, field, message });
  };
}

export type Obj = Record<string, unknown>;
export const isObject = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A value as a short, safe quotation for a message. */
export function quote(value: unknown): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return JSON.stringify((text ?? "").slice(0, 60));
}

const ASCII = /^[\x20-\x7e]*$/;

/** Shape helpers that add a reason instead of throwing. */
export class Shape<C extends string> {
  constructor(readonly c: Collector<C | CommonCode>) {}

  fail(code: C | CommonCode, field: string, message: string): void {
    this.c.add(code, field, message);
  }

  obj(value: unknown, field: string): Obj | undefined {
    if (isObject(value)) return value;
    this.fail(
      "shape-invalid",
      field,
      `${field || "the file"} must be an object`,
    );
    return undefined;
  }

  known(obj: Obj, keys: readonly string[], field: string): void {
    // An unknown key is untrusted text: name it by position, never by value.
    let index = 0;
    for (const key of Object.keys(obj)) {
      index++;
      if (!keys.includes(key))
        this.fail(
          "unknown-field",
          field ? `${field}.?${index}` : `?${index}`,
          `unknown field at position ${index}; its name is not shown`,
        );
    }
  }

  str(
    obj: Obj,
    key: string,
    field: string,
    options: {
      max?: number;
      empty?: boolean;
      code?: C | CommonCode;
    } = {},
  ): string | undefined {
    const where = field ? `${field}.${key}` : key;
    const max = options.max ?? MAX_GATE_TEXT;
    const item = obj[key];
    if (
      typeof item !== "string" ||
      (item.trim() === "" && !options.empty) ||
      item.length > max
    ) {
      this.fail(
        options.code ?? "shape-invalid",
        where,
        `${where} must be ${options.empty ? "a" : "a non-empty"} string of at most ${max} characters`,
      );
      return undefined;
    }
    if (!ASCII.test(item)) {
      this.fail("non-ascii-value", where, `${where} must be printable ASCII`);
      return undefined;
    }
    return item;
  }

  pattern(
    obj: Obj,
    key: string,
    field: string,
    re: RegExp,
    what: string,
    code?: C | CommonCode,
  ): string | undefined {
    const where = field ? `${field}.${key}` : key;
    const item = obj[key];
    if (typeof item !== "string" || !re.test(item)) {
      this.fail(code ?? "shape-invalid", where, `${where} must be ${what}`);
      return undefined;
    }
    return item;
  }

  oneOf<T extends string>(
    obj: Obj,
    key: string,
    field: string,
    values: readonly T[],
    code?: C | CommonCode,
  ): T | undefined {
    const where = field ? `${field}.${key}` : key;
    const item = obj[key];
    if (
      typeof item !== "string" ||
      !(values as readonly string[]).includes(item)
    ) {
      this.fail(
        code ?? "shape-invalid",
        where,
        `${where} must be one of ${values.join(", ")}`,
      );
      return undefined;
    }
    return item as T;
  }

  int(
    obj: Obj,
    key: string,
    field: string,
    min: number,
    max: number,
  ): number | undefined {
    const where = field ? `${field}.${key}` : key;
    const item = obj[key];
    if (
      !Number.isInteger(item) ||
      (item as number) < min ||
      (item as number) > max
    ) {
      this.fail(
        "shape-invalid",
        where,
        `${where} must be an integer from ${min} to ${max}`,
      );
      return undefined;
    }
    return item as number;
  }

  bool(obj: Obj, key: string, field: string): boolean | undefined {
    const where = field ? `${field}.${key}` : key;
    if (typeof obj[key] !== "boolean") {
      this.fail("shape-invalid", where, `${where} must be true or false`);
      return undefined;
    }
    return obj[key] as boolean;
  }

  /** A real calendar day, not after `today`. */
  day(
    obj: Obj,
    key: string,
    field: string,
    today: string,
    code?: C | CommonCode,
  ): string | undefined {
    const where = field ? `${field}.${key}` : key;
    const item = obj[key];
    if (typeof item !== "string" || !isDay(item)) {
      this.fail(
        code ?? "date-invalid",
        where,
        `${where} must be a real YYYY-MM-DD date`,
      );
      return undefined;
    }
    if (item > today) {
      this.fail("date-in-future", where, `${where} is after today`);
      return undefined;
    }
    return item;
  }

  /** An array of at most `max` entries; each entry is handed to `each`. */
  list(
    obj: Obj,
    key: string,
    field: string,
    max: number,
    each: (entry: unknown, where: string, index: number) => void,
    options: { code?: C | CommonCode } = {},
  ): unknown[] | undefined {
    const where = field ? `${field}.${key}` : key;
    const item = obj[key];
    if (!Array.isArray(item)) {
      this.fail(
        options.code ?? "shape-invalid",
        where,
        `${where} must be a list`,
      );
      return undefined;
    }
    if (item.length > max) {
      this.fail(
        "too-many-entries",
        where,
        `${where} has more than ${max} entries`,
      );
      return undefined;
    }
    item.forEach((entry, index) => each(entry, `${where}[${index}]`, index));
    return item;
  }

  strings(
    obj: Obj,
    key: string,
    field: string,
    max: number,
    options: { min?: number; code?: C | CommonCode; length?: number } = {},
  ): string[] | undefined {
    const out: string[] = [];
    const where = field ? `${field}.${key}` : key;
    const items = this.list(
      obj,
      key,
      field,
      max,
      (entry, at) => {
        if (
          typeof entry !== "string" ||
          entry.trim() === "" ||
          entry.length > (options.length ?? 256)
        )
          this.fail(
            "shape-invalid",
            at,
            `${at} must be a short non-empty string`,
          );
        else if (!ASCII.test(entry))
          this.fail("non-ascii-value", at, `${at} must be printable ASCII`);
        else out.push(entry);
      },
      options,
    );
    if (items && items.length < (options.min ?? 0)) {
      this.fail(
        options.code ?? "shape-invalid",
        where,
        `${where} needs at least ${options.min} entr${options.min === 1 ? "y" : "ies"}`,
      );
      return undefined;
    }
    return items ? out : undefined;
  }
}

export function isDay(text: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!match) return false;
  const [y, m, d] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const back = new Date(Date.UTC(y, m - 1, d));
  return (
    back.getUTCFullYear() === y &&
    back.getUTCMonth() === m - 1 &&
    back.getUTCDate() === d
  );
}

export const todayOf = (now: Date): string => now.toISOString().slice(0, 10);

export const SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
export const SHA256 = /^[0-9a-f]{64}$/;
export const COMMIT = /^[0-9a-f]{40}$/;
/** An engine receipt ID. The engine records receipts (a later step); here it is a shape. */
export const RECEIPT = /^rcpt_[0-9a-f]{64}$/;

/** A project-relative path of plain characters, `/` only, no `.` or `..`. */
export function relativePathProblem(file: string): string | undefined {
  if (file.length === 0 || file.length > 200)
    return "must be 1 to 200 characters";
  if (!/^[A-Za-z0-9._/-]+$/.test(file))
    return "may hold only letters, digits and . _ - /";
  if (file.startsWith("/")) return "must be relative to the project";
  if (
    file.split("/").some((part) => part === "" || part === "." || part === "..")
  )
    return "may not hold empty, . or .. parts";
  return undefined;
}

export interface FileDeps {
  platform: Platform;
  now(): Date;
  fs: DefenseFs;
}

/**
 * Reads one project file as strict JSON: a regular file inside the project,
 * no link on its path, bounded, no byte-order mark, no duplicate key.
 * Returns undefined after adding the reason.
 */
export async function readJsonFile(
  root: string,
  rootReal: string,
  file: string,
  deps: FileDeps,
  add: (code: CommonCode, field: string, message: string) => void,
  maxBytes = MAX_GATE_FILE_BYTES,
): Promise<unknown | undefined> {
  const bad = relativePathProblem(file);
  if (bad) {
    add("file-path-invalid", "file", `the file path ${bad}`);
    return undefined;
  }
  const p = pathFor(deps.platform);
  const full = p.join(root, ...file.split("/"));
  const info = await deps.fs.lstat(full);
  if (!info) {
    add("file-missing", "file", `no file at ${file}`);
    return undefined;
  }
  if (info.kind === "symlink") {
    add("file-symlink", "file", "the file is a symbolic link or junction");
    return undefined;
  }
  if (info.kind !== "file") {
    add("file-not-regular", "file", "the path is not a regular file");
    return undefined;
  }
  if (info.size > maxBytes) {
    add("file-too-large", "file", `the file is larger than ${maxBytes} bytes`);
    return undefined;
  }
  const real = normalizeReal(await deps.fs.realpath(full), deps.platform);
  if (!real || !isInside(rootReal, real, deps.platform)) {
    add(
      "file-outside-project",
      "file",
      "the file resolves outside the project",
    );
    return undefined;
  }
  if (!samePath(real, p.join(rootReal, ...file.split("/")), deps.platform)) {
    add("file-symlink", "file", "a directory on the file's path is a link");
    return undefined;
  }
  let text: string;
  try {
    text = await deps.fs.readText(full, maxBytes, real);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "TOO_LARGE")
      add(
        "file-too-large",
        "file",
        `the file is larger than ${maxBytes} bytes`,
      );
    else if (code === "BOM")
      add("file-bom", "file", "the file starts with a UTF-8 byte-order mark");
    else if (code === "CHANGED")
      add(
        "file-changed",
        "file",
        "the opened file is not the one that was checked",
      );
    else if (code === "ELOOP")
      add("file-symlink", "file", "the file is a symbolic link");
    else
      add("file-unreadable", "file", "the file cannot be read as UTF-8 text");
    return undefined;
  }
  const after = normalizeReal(await deps.fs.realpath(full), deps.platform);
  if (!after || !samePath(after, real, deps.platform)) {
    add(
      "file-changed",
      "file",
      "the file's real path changed while it was read",
    );
    return undefined;
  }
  return parseText(text, add);
}

/** Strict-parses text already in hand (a file or a Git blob). */
export function parseText(
  text: string,
  add: (code: CommonCode, field: string, message: string) => void,
): unknown | undefined {
  const parsed = parseStrictJson(text);
  if (!parsed.ok) {
    if (parsed.code === "duplicate-key")
      add(
        "file-duplicate-key",
        "",
        "a key appears twice in one object; its name is not shown",
      );
    else add("file-not-json", "", "the file is not valid JSON");
    return undefined;
  }
  return parsed.value ?? null;
}

export function gateResult<C extends string>(
  command: string,
  file: string,
  collector: Collector<C>,
  notice: { accepted: string; refused: string },
  summary: Record<string, number | string>,
  now: Date,
): GateResult<C> {
  const accepted = collector.reasons.length === 0;
  return {
    schemaVersion: 1,
    command,
    file: file.slice(0, 200),
    decision: accepted ? "accepted" : "refused",
    accepted,
    notice: accepted ? notice.accepted : notice.refused,
    reasons: collector.reasons,
    truncated: collector.truncated,
    summary,
    checkedAt: now.toISOString(),
  };
}
