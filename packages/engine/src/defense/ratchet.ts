import {
  COMMIT,
  Collector,
  RECEIPT,
  Shape,
  gateResult,
  isObject,
  parseText,
  readJsonFile,
  relativePathProblem,
  todayOf,
  type CommonCode,
  type FileDeps,
  type GateReason,
  type GateResult,
} from "./gate.js";
import {
  MATRIX_FILE,
  readMatrix,
  type Matrix,
  type MatrixCode,
} from "./matrix.js";
import { normalizeReal } from "./paths.js";
import {
  REPORT_FILE,
  SEVERITIES,
  readReport,
  type Report,
  type ReportCode,
} from "./report.js";

export const RATCHET_FILE = ".graph/defense/ratchet.json";
export const MAX_BASELINE_BYTES = 1_048_576;
const MAX_PROTECTED = 200;
const KINDS = ["entries", "allow-list", "number", "ceiling"] as const;
type Kind = (typeof KINDS)[number];

export type RatchetCode =
  | CommonCode
  | "base-ref-invalid"
  | "base-unavailable"
  | "base-file-invalid"
  | "head-file-invalid"
  | "head-file-missing"
  | "ratchet-config-invalid"
  | "ratchet-config-weakened"
  | "finding-removed"
  | "finding-reopened"
  | "severity-lowered"
  | "proof-removed"
  | "clean-rounds-fewer"
  | "clean-rounds-required-lowered"
  | "round-history-rewritten"
  | "row-removed"
  | "row-uncovered"
  | "last-test-regressed"
  | "tripwire-removed"
  | "rehearsal-removed"
  | "advisory-point-removed"
  | "baseline-entry-added"
  | "allow-list-entry-added"
  | "baseline-lowered"
  | "ceiling-raised"
  | "baseline-removed"
  | "baseline-invalid";

/** What Git may be asked. The check never changes the repository and never touches a remote. */
export type BlobRead =
  | { kind: "absent" }
  | { kind: "special" }
  | { kind: "too-large" }
  | { kind: "text"; text: string }
  | { kind: "invalid" };
export interface GitReader {
  /** The merge base of HEAD and the first of `refs` that exists, as a 40-character hash. */
  mergeBase(root: string, refs: readonly string[]): Promise<string | undefined>;
  show(
    root: string,
    commit: string,
    file: string,
    maxBytes: number,
  ): Promise<BlobRead>;
}
export interface RatchetDeps extends FileDeps {
  git: GitReader;
}

export const DEFAULT_BASE_REFS = ["origin/main", "main"] as const;
export const BASE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;

interface Protected {
  file: string;
  kind: Kind;
  path: string[];
}
const keyOf = (p: Protected) =>
  `${p.file}\u0000${p.kind}\u0000${p.path.join(".")}`;

function readConfig(value: unknown, c: Collector<RatchetCode>): Protected[] {
  const s = new Shape<RatchetCode>(c);
  const top = s.obj(value, "");
  if (!top) return [];
  s.known(top, ["schemaVersion", "protected"], "");
  if (top.schemaVersion !== 1)
    s.fail("version-unsupported", "schemaVersion", "schemaVersion must be 1");
  const out: Protected[] = [];
  s.list(top, "protected", "", MAX_PROTECTED, (entry, at) => {
    const e = s.obj(entry, at);
    if (!e) return;
    s.known(e, ["file", "kind", "path"], at);
    const file = s.str(e, "file", at, { max: 200 });
    const kind = s.oneOf(e, "kind", at, KINDS);
    let path: string[] = [];
    if (e.path !== undefined) {
      if (typeof e.path !== "string" || e.path === "")
        s.fail(
          "shape-invalid",
          `${at}.path`,
          "path is a dotted name such as limits.coverage",
        );
      else {
        path = e.path.split(".");
        if (
          path.length > 8 ||
          path.some(
            (p) => !/^[A-Za-z0-9_-]{1,64}$/.test(p) || p.startsWith("__"),
          )
        )
          s.fail(
            "shape-invalid",
            `${at}.path`,
            "path has at most 8 plain names",
          );
      }
    }
    if (file) {
      const bad = relativePathProblem(file);
      if (bad)
        s.fail("file-path-invalid", `${at}.file`, `the file path ${bad}`);
      else if (kind) out.push({ file, kind, path });
    }
  });
  return out;
}

/** Canonical text of a JSON value: keys sorted, so equal values compare equal. */
function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (isObject(value))
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canon(value[k])}`)
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

function at(value: unknown, path: string[]): unknown {
  let cur = value;
  for (const part of path) {
    if (!isObject(cur) || !Object.hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function entriesOf(value: unknown): Set<string> | undefined {
  if (Array.isArray(value)) return new Set(value.map(canon));
  if (isObject(value))
    return new Set(
      Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}:${canon(v)}`),
    );
  return undefined;
}

const COVER_RANK = { open: 0, partial: 1, covered: 2 } as const;

export const RATCHET_NOTICE = {
  accepted:
    "no protected value regressed against the merge base; this is not proof that the project is secure",
  refused:
    "the working tree weakens a protected value; no approval lets that pass",
};

export async function checkRatchet(
  input: { root: string; base?: string },
  deps: RatchetDeps,
): Promise<GateResult<RatchetCode> & { base: string }> {
  const c = new Collector<RatchetCode>();
  const now = deps.now();
  let base = "";
  let protectedCount = 0;
  try {
    const refs = input.base ? [input.base] : DEFAULT_BASE_REFS;
    if (
      refs.some(
        (ref) =>
          !BASE_REF.test(ref) ||
          ref.includes("..") ||
          ref.endsWith(".lock") ||
          ref.toUpperCase() === "HEAD",
      )
    )
      c.add(
        "base-ref-invalid",
        "base",
        "the base is a plain branch or tag name",
      );
    else {
      const rootReal = normalizeReal(
        await deps.fs.realpath(input.root),
        deps.platform,
      );
      const sha = await deps.git.mergeBase(input.root, refs);
      if (!rootReal)
        c.add(
          "file-outside-project",
          "",
          "the project root has no usable real path",
        );
      else if (!sha || !COMMIT.test(sha))
        c.add(
          "base-unavailable",
          "base",
          `no merge base with ${refs.join(" or ")}; nothing was accepted`,
        );
      else {
        base = sha;
        protectedCount = await compare(
          input.root,
          rootReal,
          sha,
          deps,
          c,
          todayOf(now),
        );
      }
    }
  } catch {
    c.add(
      "internal-error",
      "",
      "the check could not complete; nothing was accepted",
    );
  }
  const result = gateResult(
    "defense check-ratchet",
    ".",
    c,
    RATCHET_NOTICE,
    {
      base: base.slice(0, 12),
      protected: protectedCount,
    },
    now,
  );
  return { ...result, base };
}

type Loaded =
  { state: "absent" } | { state: "ok"; value: unknown } | { state: "bad" };

async function compare(
  root: string,
  rootReal: string,
  sha: string,
  deps: RatchetDeps,
  c: Collector<RatchetCode>,
  today: string,
): Promise<number> {
  const add = c.add;
  const loadBase = async (file: string): Promise<Loaded> => {
    const blob = await deps.git.show(root, sha, file, MAX_BASELINE_BYTES);
    if (blob.kind === "absent") return { state: "absent" };
    if (blob.kind !== "text") {
      add(
        "base-file-invalid",
        file,
        `the merge-base copy is ${blob.kind === "too-large" ? "too large" : "not a plain text file"}`,
      );
      return { state: "bad" };
    }
    const sub: GateReason[] = [];
    const value = parseText(blob.text, (code, field, message) =>
      sub.push({ code, field, message }),
    );
    if (value === undefined) {
      add(
        "base-file-invalid",
        file,
        `the merge-base copy is not strict JSON (${sub[0]?.code ?? "unknown"})`,
      );
      return { state: "bad" };
    }
    return { state: "ok", value };
  };
  const loadHead = async (file: string): Promise<Loaded> => {
    const sub: GateReason[] = [];
    const value = await readJsonFile(
      root,
      rootReal,
      file,
      deps,
      (code, field, message) => sub.push({ code, field, message }),
      MAX_BASELINE_BYTES,
    );
    if (value !== undefined) return { state: "ok", value };
    if (sub.some((r) => r.code === "file-missing")) return { state: "absent" };
    add(
      "head-file-invalid",
      file,
      `the working-tree copy cannot be used (${sub[0]?.code ?? "unknown"})`,
    );
    return { state: "bad" };
  };

  // The protected list comes from the merge base, so a change cannot remove its own protection.
  let list: Protected[] = [];
  const baseConfig = await loadBase(RATCHET_FILE);
  if (baseConfig.state === "ok") {
    const sub = new Collector<RatchetCode>();
    list = readConfig(baseConfig.value, sub);
    if (sub.reasons.length > 0) {
      add(
        "ratchet-config-invalid",
        RATCHET_FILE,
        `the merge-base ratchet list is invalid (${sub.reasons[0].code})`,
      );
      list = [];
    }
    const head = await loadHead(RATCHET_FILE);
    if (head.state === "absent")
      add(
        "ratchet-config-weakened",
        RATCHET_FILE,
        "the ratchet list was deleted; the merge-base list still applies",
      );
    else if (head.state === "ok") {
      const hsub = new Collector<RatchetCode>();
      const kept = new Set(readConfig(head.value, hsub).map(keyOf));
      if (hsub.reasons.length > 0)
        add(
          "ratchet-config-invalid",
          RATCHET_FILE,
          `the working-tree ratchet list is invalid (${hsub.reasons[0].code})`,
        );
      else if (list.some((p) => !kept.has(keyOf(p))))
        add(
          "ratchet-config-weakened",
          RATCHET_FILE,
          "the working-tree ratchet list drops a protected entry; the merge-base list still applies",
        );
    }
  }

  await compareReport(loadBase, loadHead, c, today);
  await compareMatrix(loadBase, loadHead, c, today);

  for (const p of list) {
    const where = `${p.file}${p.path.length ? `:${p.path.join(".")}` : ""}`;
    const b = await loadBase(p.file);
    if (b.state === "bad") continue;
    const h = await loadHead(p.file);
    if (h.state === "bad") continue;
    const baseValue = b.state === "ok" ? at(b.value, p.path) : undefined;
    if (h.state === "absent" || at(h.value, p.path) === undefined) {
      if (baseValue !== undefined)
        add(
          "baseline-removed",
          where,
          "a protected baseline file or value was removed",
        );
      continue;
    }
    const headValue = at((h as { value: unknown }).value, p.path);
    if (p.kind === "entries" || p.kind === "allow-list") {
      const now = entriesOf(headValue);
      if (!now) {
        add(
          "baseline-invalid",
          where,
          "a protected list is neither a list nor an object",
        );
        continue;
      }
      const before =
        baseValue === undefined ? new Set<string>() : entriesOf(baseValue);
      if (!before) {
        add(
          "base-file-invalid",
          where,
          "the merge-base value is neither a list nor an object",
        );
        continue;
      }
      const added = [...now].filter((e) => !before.has(e)).length;
      if (added > 0)
        add(
          p.kind === "entries"
            ? "baseline-entry-added"
            : "allow-list-entry-added",
          where,
          `${added} entr${added === 1 ? "y was" : "ies were"} added; a baseline changes only through its own owner-gated review`,
        );
    } else {
      if (typeof headValue !== "number" || !Number.isFinite(headValue)) {
        add(
          "baseline-invalid",
          where,
          "a protected number is not a finite number",
        );
        continue;
      }
      if (baseValue === undefined) continue;
      if (typeof baseValue !== "number" || !Number.isFinite(baseValue)) {
        add(
          "base-file-invalid",
          where,
          "the merge-base value is not a finite number",
        );
        continue;
      }
      if (p.kind === "number" && headValue < baseValue)
        add("baseline-lowered", where, "a numeric baseline was lowered");
      if (p.kind === "ceiling" && headValue > baseValue)
        add("ceiling-raised", where, "a ceiling was raised");
    }
  }
  return list.length;
}

type Load = (file: string) => Promise<Loaded>;

async function pair<T>(
  file: string,
  loadBase: Load,
  loadHead: Load,
  c: Collector<RatchetCode>,
  read: (value: unknown) => T | undefined,
): Promise<[T, T] | undefined> {
  const b = await loadBase(file);
  if (b.state !== "ok") return undefined;
  const h = await loadHead(file);
  if (h.state === "absent") {
    c.add(
      "head-file-missing",
      file,
      "the file exists at the merge base and is gone from the working tree",
    );
    return undefined;
  }
  if (h.state !== "ok") return undefined;
  const bv = read(b.value);
  if (bv === undefined) {
    c.add("base-file-invalid", file, "the merge-base copy has the wrong shape");
    return undefined;
  }
  const hv = read(h.value);
  if (hv === undefined) {
    c.add(
      "head-file-invalid",
      file,
      "the working-tree copy has the wrong shape",
    );
    return undefined;
  }
  return [bv, hv];
}

async function compareReport(
  loadBase: Load,
  loadHead: Load,
  c: Collector<RatchetCode>,
  today: string,
): Promise<void> {
  const got = await pair<Report>(REPORT_FILE, loadBase, loadHead, c, (v) =>
    // Rules are check-report's job; the ratchet needs only what parsed.
    readReport(v, today, new Collector<ReportCode>()),
  );
  if (!got) return;
  const [base, head] = got;
  const add = c.add;
  if (head.cleanRoundsRequired < base.cleanRoundsRequired)
    add(
      "clean-rounds-required-lowered",
      "cleanRoundsRequired",
      "the required number of clean rounds was lowered",
    );
  // Every recorded round must stay an unchanged prefix: receipt, verdicts and all.
  const history = base.rounds.every(
    (r, i) =>
      head.rounds[i] !== undefined &&
      JSON.stringify(head.rounds[i]) === JSON.stringify(r),
  );
  if (!history)
    add(
      "round-history-rewritten",
      "rounds",
      "a recorded round was removed, reordered or changed",
    );
  const clean = (r: Report) =>
    r.rounds.filter((x) => x.status === "clean").length;
  if (clean(head) < clean(base))
    add(
      "clean-rounds-fewer",
      "rounds",
      `${clean(head)} clean rounds recorded; the merge base has ${clean(base)}`,
    );
  const heads = new Map(head.findings.map((f) => [f.id, f]));
  for (const f of base.findings) {
    const now = heads.get(f.id);
    const field = `findings.${f.id}`;
    if (!now) {
      add("finding-removed", field, "a recorded finding was removed");
      continue;
    }
    if (f.status === "closed" && now.status === "open")
      add(
        "finding-reopened",
        `${field}.status`,
        "a closed finding was reopened",
      );
    if (SEVERITIES.indexOf(now.severity) < SEVERITIES.indexOf(f.severity)) {
      const e = now.severityEvidence;
      if (!e || e.from !== f.severity || !RECEIPT.test(e.receipt))
        add(
          "severity-lowered",
          `${field}.severity`,
          "a severity was lowered without an engine receipt naming the earlier severity",
        );
    }
    if (
      f.status === "closed" &&
      now.status === "closed" &&
      f.proof &&
      !now.proof
    )
      add("proof-removed", `${field}.proof`, "a closed finding lost its proof");
  }
}

async function compareMatrix(
  loadBase: Load,
  loadHead: Load,
  c: Collector<RatchetCode>,
  today: string,
): Promise<void> {
  const got = await pair<Matrix>(MATRIX_FILE, loadBase, loadHead, c, (v) =>
    readMatrix(v, today, new Collector<MatrixCode>()),
  );
  if (!got) return;
  const [base, head] = got;
  const add = c.add;
  const rows = new Map(head.rows.map((r) => [r.id, r]));
  for (const r of base.rows) {
    const now = rows.get(r.id);
    const field = `rows.${r.id}`;
    if (!now) {
      add("row-removed", field, "a matrix row was removed");
      continue;
    }
    if (COVER_RANK[now.status] < COVER_RANK[r.status])
      add("row-uncovered", `${field}.status`, "a row's coverage went down");
    if (r.lastTested && (!now.lastTested || now.lastTested < r.lastTested))
      add(
        "last-test-regressed",
        `${field}.lastTested`,
        "a row's last-test date went back or was removed",
      );
  }
  const tripwires = new Map(head.tripwires.map((t) => [t.id, t]));
  for (const t of base.tripwires) {
    const now = tripwires.get(t.id);
    if (!now)
      add("tripwire-removed", `tripwires.${t.id}`, "a tripwire was removed");
    else if (t.rehearsed && !now.rehearsed)
      add(
        "rehearsal-removed",
        `tripwires.${t.id}.rehearsal`,
        "a tripwire lost its rehearsal record",
      );
  }
  const points = new Set(head.advisory.map((a) => a.point));
  for (const a of base.advisory)
    if (!points.has(a.point))
      add(
        "advisory-point-removed",
        "advisory",
        "an advisory point was removed",
      );
}
