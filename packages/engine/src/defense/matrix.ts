import {
  Collector,
  RECEIPT,
  SHA256,
  SLUG,
  Shape,
  gateResult,
  readJsonFile,
  todayOf,
  type CommonCode,
  type FileDeps,
  type GateResult,
  MAX_GATE_LONG_TEXT,
} from "./gate.js";
import { normalizeReal } from "./paths.js";
import { redactSecretText } from "./redaction.js";
import {
  checkReceipts,
  type ReceiptCode,
  type ReceiptReference,
} from "./receipts.js";

export type MatrixCode =
  | CommonCode
  | ReceiptCode
  | "row-missing"
  | "row-duplicate"
  | "row-no-control-or-open-item"
  | "covered-with-open-item"
  | "evidence-missing"
  | "evidence-unrelated"
  | "evidence-not-successful"
  | "evidence-hash-missing"
  | "evidence-test-missing"
  | "evidence-receipt-invalid"
  | "evidence-rehearsal-unknown"
  | "last-test-missing"
  | "threat-surface-unknown"
  | "advisory-missing"
  | "advisory-unmapped"
  | "tripwire-duplicate"
  | "tripwire-signal-missing"
  | "tripwire-incomplete"
  | "decoy-has-authority"
  | "rehearsal-missing"
  | "incident-rehearsal-missing";

export const MATRIX_FILE = ".graph/defense/matrix.json";

/** The minimum rows of the attack-surface matrix (spec AC1), as stable IDs. */
export const MINIMUM_ROWS = [
  "public-site",
  "browser-app",
  "web-session",
  "signed-in-api",
  "public-and-pre-sign-in-routes",
  "machine-callbacks-and-webhooks",
  "database-and-platform-services",
  "native-apps",
  "offline-data-on-devices",
  "file-upload-download-export-import",
  "outbound-email-and-messages",
  "identity-lifecycle",
  "authorization-and-privileged-roles",
  "money-flows",
  "background-jobs",
  "third-party-code-and-services",
  "domains-dns-tls-and-cdn",
  "cloud-and-app-store-accounts",
  "build-and-release-chain",
  "development-machine-and-ai-agents",
  "secrets-and-signing-keys",
  "logs-monitoring-and-backups",
  "self-hosted-deployment",
  "people",
  "privacy-requests",
  "availability-and-cost",
  "errors-search-and-audit-endpoints",
] as const;

/** The detection signals a tripwire catalogue must cover at least (spec AC1). */
export const REQUIRED_SIGNALS = [
  "request-burst",
  "cloud-activity",
  "credential-change",
  "large-transfer",
] as const;

const SIGNALS = [...REQUIRED_SIGNALS, "decoy-touch", "other"] as const;
const STAGES = ["now", "at-hosting", "at-launch"] as const;
const STATUSES = ["covered", "partial", "open"] as const;
const KINDS = [
  "prove-receipt",
  "round-receipt",
  "test-run",
  "config-export",
  "rehearsal",
] as const;
const STRIDE = ["S", "T", "R", "I", "D", "E"] as const;
const MAPPINGS = ["control-today", "gap", "open-item"] as const;

export const MAX_ROWS = 100;
const MAX_EVIDENCE = 20;
const MAX_THREATS = 50;
const MAX_THREAT_MODEL = 200;
const MAX_TRIPWIRES = 100;
const MAX_ADVISORY = 200;

export interface Evidence {
  kind: (typeof KINDS)[number];
  ref: string;
  rows: string[];
  result: string;
}
export interface Row {
  id: string;
  status: (typeof STATUSES)[number];
  control: string;
  missing: string;
  lastTested?: string;
  evidence: Evidence[];
  stage: string;
}
export interface Tripwire {
  id: string;
  signal: string;
  rehearsed: boolean;
  alertDestination: string;
}
export interface Matrix {
  rows: Row[];
  surfaces: string[];
  tripwires: Tripwire[];
  advisory: { point: string; mapping: string }[];
}

type Add = Shape<MatrixCode>;

/** Validates the matrix's shape and rules. Returns it when it parsed far enough to compare. */
export function readMatrix(
  value: unknown,
  today: string,
  c: Collector<MatrixCode>,
): Matrix | undefined {
  const s: Add = new Shape<MatrixCode>(c);
  const top = s.obj(value, "");
  if (!top) return undefined;
  s.known(
    top,
    [
      "schemaVersion",
      "rows",
      "threatModel",
      "tripwires",
      "advisory",
      "incidentRehearsal",
    ],
    "",
  );
  if (top.schemaVersion !== 1)
    s.fail("version-unsupported", "schemaVersion", "schemaVersion must be 1");

  // Tripwires first: a row's rehearsal evidence points at one.
  const tripwires: Tripwire[] = [];
  const tripIds = new Set<string>();
  const rehearsedIds = new Set<string>();
  s.list(top, "tripwires", "", MAX_TRIPWIRES, (entry, at) => {
    const t = s.obj(entry, at);
    if (!t) return;
    s.known(
      t,
      [
        "id",
        "signal",
        "kind",
        "authority",
        "hostileOnTouch",
        "threshold",
        "alertDestination",
        "rehearsal",
      ],
      at,
    );
    const id = s.pattern(t, "id", at, SLUG, "a lowercase slug");
    const signal = s.oneOf(t, "signal", at, SIGNALS);
    const kind = s.oneOf(t, "kind", at, ["signal", "decoy"] as const);
    const threshold = s.str(t, "threshold", at, {
      code: "tripwire-incomplete",
    });
    const alertDestination = s.str(t, "alertDestination", at, {
      code: "tripwire-incomplete",
    });
    if (kind === "decoy") {
      if (t.authority !== "none" || t.hostileOnTouch !== true)
        s.fail(
          "decoy-has-authority",
          `${at}.authority`,
          'a decoy needs authority "none" and hostileOnTouch true',
        );
    } else if (t.authority !== undefined || t.hostileOnTouch !== undefined)
      s.fail(
        "shape-invalid",
        `${at}.authority`,
        "authority and hostileOnTouch belong to a decoy",
      );
    let rehearsed = false;
    if (t.rehearsal === undefined)
      s.fail(
        "rehearsal-missing",
        `${at}.rehearsal`,
        "each signal needs a rehearsal record: a synthetic trigger and the alert it raised",
      );
    else {
      const r = s.obj(t.rehearsal, `${at}.rehearsal`);
      if (r) {
        s.known(r, ["trigger", "alert", "rehearsedOn"], `${at}.rehearsal`);
        const a = s.str(r, "trigger", `${at}.rehearsal`, {
          code: "rehearsal-missing",
        });
        const b = s.str(r, "alert", `${at}.rehearsal`, {
          code: "rehearsal-missing",
        });
        const d = s.day(r, "rehearsedOn", `${at}.rehearsal`, today);
        rehearsed = a !== undefined && b !== undefined && d !== undefined;
      }
    }
    if (id === undefined) return;
    if (tripIds.has(id))
      s.fail("tripwire-duplicate", `${at}.id`, "two tripwires share one ID");
    tripIds.add(id);
    if (rehearsed) rehearsedIds.add(id);
    if (signal && threshold && alertDestination)
      tripwires.push({ id, signal, rehearsed, alertDestination });
  });
  for (const signal of REQUIRED_SIGNALS)
    if (!tripwires.some((t) => t.signal === signal))
      s.fail(
        "tripwire-signal-missing",
        "tripwires",
        `no tripwire covers the signal ${signal}`,
      );

  const incident = top.incidentRehearsal;
  if (incident === undefined)
    s.fail(
      "incident-rehearsal-missing",
      "incidentRehearsal",
      "the incident response needs a rehearsal record",
    );
  else {
    const r = s.obj(incident, "incidentRehearsal");
    if (r) {
      s.known(r, ["trigger", "outcome", "rehearsedOn"], "incidentRehearsal");
      s.str(r, "trigger", "incidentRehearsal", {
        code: "incident-rehearsal-missing",
      });
      s.str(r, "outcome", "incidentRehearsal", {
        code: "incident-rehearsal-missing",
      });
      s.day(r, "rehearsedOn", "incidentRehearsal", today);
    }
  }

  const rows: Row[] = [];
  const rowIds = new Set<string>();
  s.list(top, "rows", "", MAX_ROWS, (entry, at) => {
    const row = readRow(s, entry, at, today, rehearsedIds, tripIds);
    if (!row) return;
    if (rowIds.has(row.id))
      s.fail("row-duplicate", `${at}.id`, "two rows share one ID");
    rowIds.add(row.id);
    rows.push(row);
  });
  for (const id of MINIMUM_ROWS)
    if (!rowIds.has(id))
      s.fail("row-missing", "rows", `the minimum row ${id} is missing`);
  // A row's evidence names rows: each must exist.
  for (const row of rows)
    row.evidence.forEach((evidence, i) =>
      evidence.rows.forEach((name) => {
        if (!rowIds.has(name))
          s.fail(
            "evidence-unrelated",
            `rows[${rows.indexOf(row)}].evidence[${i}].rows`,
            `the evidence names a row that does not exist: ${redactSecretText(name).slice(0, 40)}`,
          );
      }),
    );

  const surfaces: string[] = [];
  s.list(top, "threatModel", "", MAX_THREAT_MODEL, (entry, at) => {
    const t = s.obj(entry, at);
    if (!t) return;
    s.known(t, ["surface", "stride", "analysis"], at);
    const surface = s.str(t, "surface", at, { max: 64 });
    const stride = s.strings(t, "stride", at, 6, { min: 1, length: 1 });
    if (stride) {
      if (
        stride.some((l) => !(STRIDE as readonly string[]).includes(l)) ||
        new Set(stride).size !== stride.length
      )
        s.fail(
          "shape-invalid",
          `${at}.stride`,
          "stride lists each of S T R I D E at most once",
        );
    }
    s.str(t, "analysis", at, { max: MAX_GATE_LONG_TEXT });
    if (surface !== undefined) {
      surfaces.push(surface);
      if (!rowIds.has(surface))
        s.fail(
          "threat-surface-unknown",
          `${at}.surface`,
          `the threat model names a surface with no matrix row: ${redactSecretText(surface).slice(0, 40)}`,
        );
    }
  });

  const advisory: Matrix["advisory"] = [];
  const items = s.list(top, "advisory", "", MAX_ADVISORY, (entry, at) => {
    const a = s.obj(entry, at);
    if (!a) return;
    s.known(a, ["point", "mapping", "ref"], at);
    const point = s.str(a, "point", at);
    const mapping = a.mapping;
    if (
      typeof mapping !== "string" ||
      !(MAPPINGS as readonly string[]).includes(mapping)
    )
      s.fail(
        "advisory-unmapped",
        `${at}.mapping`,
        "an advisory point maps to control-today, gap or open-item",
      );
    s.str(a, "ref", at, { code: "advisory-unmapped" });
    if (point !== undefined && typeof mapping === "string")
      advisory.push({ point, mapping });
  });
  if (items && items.length === 0)
    s.fail("advisory-missing", "advisory", "the advisory intake maps no point");

  return { rows, surfaces, tripwires, advisory };
}

function readRow(
  s: Add,
  entry: unknown,
  at: string,
  today: string,
  rehearsedIds: Set<string>,
  tripIds: Set<string>,
): Row | undefined {
  const r = s.obj(entry, at);
  if (!r) return undefined;
  s.known(
    r,
    [
      "id",
      "surface",
      "threats",
      "control",
      "evidence",
      "missing",
      "stage",
      "status",
      "lastTested",
    ],
    at,
  );
  const id = s.pattern(r, "id", at, SLUG, "a lowercase slug");
  s.str(r, "surface", at, { max: 128 });
  s.strings(r, "threats", at, MAX_THREATS, { length: 256 });
  const control = s.str(r, "control", at, {
    empty: true,
    max: MAX_GATE_LONG_TEXT,
  });
  const missing = s.str(r, "missing", at, {
    empty: true,
    max: MAX_GATE_LONG_TEXT,
  });
  const stage = s.oneOf(r, "stage", at, STAGES);
  const status = s.oneOf(r, "status", at, STATUSES);
  let lastTested: string | undefined;
  if (r.lastTested !== undefined)
    lastTested = s.day(r, "lastTested", at, today);
  const evidence: Evidence[] = [];
  s.list(r, "evidence", at, MAX_EVIDENCE, (item, where) => {
    const e = s.obj(item, where);
    if (!e) return;
    s.known(
      e,
      ["kind", "ref", "rows", "result", "test", "exitCode", "sha256"],
      where,
    );
    const kind = s.oneOf(e, "kind", where, KINDS, "evidence-unrelated");
    const ref = s.str(e, "ref", where, {
      max: 128,
      code: "evidence-unrelated",
    });
    if (
      ref !== undefined &&
      (kind === "prove-receipt" || kind === "round-receipt") &&
      !RECEIPT.test(ref)
    )
      s.fail(
        "evidence-receipt-invalid",
        `${where}.ref`,
        "a receipt reference is rcpt_ and 64 hex digits",
      );
    const rowsNamed = s.strings(e, "rows", where, 10, {
      min: 1,
      length: 64,
      code: "evidence-unrelated",
    });
    if (e.result !== "pass")
      s.fail(
        "evidence-not-successful",
        `${where}.result`,
        'only a result of "pass" counts: a failed or unexecuted reference fails',
      );
    if (kind === "test-run") {
      s.str(e, "test", where, { max: 256, code: "evidence-test-missing" });
      if (e.exitCode !== 0)
        s.fail(
          "evidence-not-successful",
          `${where}.exitCode`,
          "a test run exited 0",
        );
    } else if (e.test !== undefined || e.exitCode !== undefined)
      s.fail(
        "shape-invalid",
        `${where}.test`,
        "test and exitCode belong to a test-run",
      );
    if (kind === "config-export") {
      if (typeof e.sha256 !== "string" || !SHA256.test(e.sha256))
        s.fail(
          "evidence-hash-missing",
          `${where}.sha256`,
          "a configuration export carries its SHA-256",
        );
    } else if (e.sha256 !== undefined)
      s.fail(
        "shape-invalid",
        `${where}.sha256`,
        "sha256 belongs to a configuration export",
      );
    if (rowsNamed && id !== undefined && !rowsNamed.includes(id))
      s.fail(
        "evidence-unrelated",
        `${where}.rows`,
        "the evidence does not name this row",
      );
    if (kind === "rehearsal" && ref !== undefined) {
      if (!tripIds.has(ref) || !rehearsedIds.has(ref))
        s.fail(
          "evidence-rehearsal-unknown",
          `${where}.ref`,
          "a rehearsal reference names a tripwire that has a rehearsal record",
        );
    }
    if (kind && ref && rowsNamed)
      evidence.push({ kind, ref, rows: rowsNamed, result: String(e.result) });
  });

  if (id === undefined || status === undefined) return undefined;
  if ((control ?? "").trim() === "" && (missing ?? "").trim() === "")
    s.fail(
      "row-no-control-or-open-item",
      at,
      "a row needs a control, or an open item naming what is missing",
    );
  if (status === "covered") {
    if (evidence.length === 0)
      s.fail(
        "evidence-missing",
        `${at}.evidence`,
        "a covered row needs evidence",
      );
    if (r.lastTested === undefined)
      s.fail(
        "last-test-missing",
        `${at}.lastTested`,
        "a covered row needs a last-test date",
      );
    if ((missing ?? "").trim() !== "")
      s.fail(
        "covered-with-open-item",
        `${at}.missing`,
        "a covered row has no open item; mark it partial",
      );
  }
  return {
    id,
    status,
    control: control ?? "",
    missing: missing ?? "",
    ...(lastTested ? { lastTested } : {}),
    evidence,
    stage: stage ?? "now",
  };
}

export const MATRIX_NOTICE = {
  accepted:
    "the matrix's rules hold and cited receipts resolve to successful row-specific recorded evidence; non-receipt evidence is unverified",
  refused: "the matrix is refused",
};

export async function checkMatrix(
  input: { root: string; file?: string; receipts?: string },
  deps: FileDeps,
): Promise<GateResult<MatrixCode> & { evidence: "unverified" }> {
  const c = new Collector<MatrixCode>();
  const file = input.file ?? MATRIX_FILE;
  const now = deps.now();
  let matrix: Matrix | undefined;
  try {
    const rootReal = normalizeReal(
      await deps.fs.realpath(input.root),
      deps.platform,
    );
    if (!rootReal)
      c.add(
        "file-outside-project",
        "",
        "the project root has no usable real path",
      );
    else {
      const value = await readJsonFile(
        input.root,
        rootReal,
        file,
        deps,
        (code, field, message) => c.add(code, field, redactSecretText(message)),
      );
      if (value !== undefined) {
        matrix = readMatrix(value, todayOf(now), c);
        if (matrix) {
          const refs: ReceiptReference[] = [];
          for (const [i, row] of matrix.rows.entries())
            for (const [j, e] of row.evidence.entries())
              if (
                e.kind === "prove-receipt" ||
                e.kind === "round-receipt" ||
                RECEIPT.test(e.ref)
              )
                refs.push({
                  id: e.ref,
                  row: row.id,
                  field: `rows[${i}].evidence[${j}].ref`,
                });
          await checkReceipts(rootReal, input.receipts, refs, deps, now, c.add);
        }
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
    "defense check-matrix",
    file,
    c,
    MATRIX_NOTICE,
    {
      rows: matrix?.rows.length ?? 0,
      covered: matrix?.rows.filter((r) => r.status === "covered").length ?? 0,
      tripwires: matrix?.tripwires.length ?? 0,
    },
    now,
  );
  return {
    ...result,
    file: redactSecretText(file).slice(0, 200),
    evidence: "unverified",
  };
}
