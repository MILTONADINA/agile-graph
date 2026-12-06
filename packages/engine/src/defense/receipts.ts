import {
  COMMIT,
  RECEIPT,
  SHA256,
  SLUG,
  isDay,
  isObject,
  readJsonFile,
  type FileDeps,
} from "./gate.js";
import { normalizeReal, pathFor, samePath } from "./paths.js";
import { redactSecretText } from "./redaction.js";

export const RECEIPTS_DIR = ".graph/defense/receipts";
export const MAX_RECEIPT_BYTES = 65_536;
export type ReceiptCode =
  | "receipt-missing"
  | "receipt-invalid"
  | "receipt-wrong-row"
  | "receipt-command-failed"
  | "receipt-reused";

export interface ReceiptReference {
  id: string;
  row: string;
  field: string;
  /** Distinguishes report rounds and findings even when their IDs coincide. */
  owner?: string;
  binding?: Record<string, string>;
}

const FIELDS = new Set([
  "id",
  "row",
  "command",
  "exitCode",
  "at",
  "resultLine",
  "commit",
  "target",
  "probeSha256",
  "testSha256",
]);
const text = (v: unknown, max: number): v is string =>
  typeof v === "string" &&
  v.trim() !== "" &&
  v.length <= max &&
  /^[\x20-\x7e]+$/.test(v);

function validTime(value: unknown, now: Date): boolean {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)
  )
    return false;
  if (!isDay(value.slice(0, 10))) return false;
  const [h, m, s] = value.slice(11, 19).split(":").map(Number);
  const time = Date.parse(value);
  return (
    h < 24 && m < 60 && s < 60 && Number.isFinite(time) && time <= now.getTime()
  );
}

/** Read-only resolution against the operator-selected trusted receipt store. */
export async function checkReceipts(
  rootReal: string,
  directory: string | undefined,
  refs: ReceiptReference[],
  deps: FileDeps,
  now: Date,
  add: (code: ReceiptCode, field: string, message: string) => void,
): Promise<void> {
  const p = pathFor(deps.platform);
  const dir = p.resolve(rootReal, directory ?? RECEIPTS_DIR);
  const fail = (code: ReceiptCode, ref: ReceiptReference, message: string) =>
    add(code, ref.field, redactSecretText(message));
  let store: "ready" | "missing" | "invalid" = "invalid";
  let real: string | undefined;
  try {
    const info = await deps.fs.lstat(dir);
    if (!info) store = "missing";
    else if (info.kind === "directory") {
      real = normalizeReal(await deps.fs.realpath(dir), deps.platform);
      if (real && samePath(real, dir, deps.platform)) store = "ready";
    }
  } catch {
    // Filesystem errors are refusals, never evidence of success.
  }
  const cited = new Map<string, string>();
  for (const ref of refs) {
    if (!RECEIPT.test(ref.id)) continue; // The document schema reports malformed IDs.
    const owner = ref.owner ?? ref.row;
    const previous = cited.get(ref.id);
    if (previous !== undefined && previous !== owner) {
      fail(
        "receipt-reused",
        ref,
        "the receipt is cited by two rows; recorded evidence proves only its own row",
      );
      continue;
    }
    cited.set(ref.id, owner);
    if (store !== "ready" || !real) {
      fail(
        store === "missing" ? "receipt-missing" : "receipt-invalid",
        ref,
        store === "missing"
          ? "the recorded receipt is missing"
          : "the receipts directory is unreadable, linked or invalid",
      );
      continue;
    }
    let value: unknown;
    let fileProblem = false;
    try {
      value = await readJsonFile(
        dir,
        real,
        `${ref.id}.json`,
        deps,
        (code) => {
          fileProblem = true;
          fail(
            code === "file-missing" ? "receipt-missing" : "receipt-invalid",
            ref,
            code === "file-missing"
              ? "the recorded receipt is missing"
              : "the recorded receipt is unreadable or invalid",
          );
        },
        MAX_RECEIPT_BYTES,
      );
    } catch {
      fileProblem = true;
      fail(
        "receipt-invalid",
        ref,
        "the recorded receipt is unreadable or invalid",
      );
    }
    if (fileProblem) continue;
    const r = value;
    const valid =
      isObject(r) &&
      Object.keys(r).every((key) => FIELDS.has(key)) &&
      r.id === ref.id &&
      typeof r.row === "string" &&
      SLUG.test(r.row) &&
      (text(r.command, 4096) ||
        (Array.isArray(r.command) &&
          r.command.length > 0 &&
          r.command.length <= 100 &&
          r.command.every((arg) => text(arg, 4096)))) &&
      typeof r.exitCode === "number" &&
      Number.isFinite(r.exitCode) &&
      validTime(r.at, now) &&
      text(r.resultLine, 4096) &&
      (r.commit === undefined ||
        (typeof r.commit === "string" && COMMIT.test(r.commit))) &&
      (r.target === undefined ||
        (typeof r.target === "string" && SLUG.test(r.target))) &&
      ["probeSha256", "testSha256"].every(
        (key) =>
          r[key] === undefined ||
          (typeof r[key] === "string" && SHA256.test(r[key])),
      ) &&
      Object.entries(ref.binding ?? {}).every(
        ([key, expected]) => r[key] === expected,
      );
    if (!valid) {
      fail(
        "receipt-invalid",
        ref,
        "the recorded receipt is invalid or its evidence binding does not match",
      );
      continue;
    }
    if (r.row !== ref.row)
      fail(
        "receipt-wrong-row",
        ref,
        "the recorded receipt proves a different row",
      );
    if (r.exitCode !== 0)
      fail(
        "receipt-command-failed",
        ref,
        "the recorded receipt's command did not exit 0",
      );
  }
}
