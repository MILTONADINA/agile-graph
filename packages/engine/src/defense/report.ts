import {
  COMMIT,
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
  type Obj,
  MAX_GATE_LONG_TEXT,
  MAX_GATE_OUTPUT,
} from "./gate.js";
import { normalizeReal } from "./paths.js";
import {
  checkReceipts,
  type ReceiptCode,
  type ReceiptReference,
} from "./receipts.js";
import { redactSecretText } from "./redaction.js";

export type ReportCode =
  | CommonCode
  | ReceiptCode
  | "finding-open"
  | "finding-duplicate"
  | "requirement-missing"
  | "sweep-missing"
  | "proof-missing"
  | "proof-receipt-invalid"
  | "proof-result-wrong"
  | "indeterminate-counted"
  | "commit-mismatch"
  | "claim-no-result-line"
  | "claim-command-failed"
  | "claim-command-unknown"
  | "verifier-missing"
  | "verifier-same-as-author"
  | "verifier-approval-stale"
  | "secret-shaped-string"
  | "final-field-missing"
  | "scanner-verification-on"
  | "scanner-redaction-off"
  | "scanner-command-unsupported"
  | "output-command-unknown"
  | "output-duplicate"
  | "output-contradicts-result"
  | "command-duplicate"
  | "receipt-duplicate"
  | "verdict-duplicate"
  | "target-mismatch"
  | "clean-rounds-short"
  | "round-incomplete-clean"
  | "round-duplicate";

export const REPORT_FILE = ".graph/defense/report.json";
export const SEVERITIES = [
  "info",
  "low",
  "medium",
  "high",
  "critical",
] as const;
export type Severity = (typeof SEVERITIES)[number];

const ROUND_STATUSES = ["clean", "vulnerable", "incomplete"] as const;
const VERDICTS = [
  "VULNERABLE",
  "NOT-VULNERABLE",
  "not-tested",
  "indeterminate",
] as const;
const FINAL_FIELDS = [
  "target",
  "tools",
  "commands",
  "timestamps",
  "outputs",
  "cleanup",
  "limits",
] as const;
export const MAX_FINDINGS = 500;
const MAX_ROUNDS = 1000;
const MAX_COMMANDS = 500;
const MAX_CLAIMS = 500;
const MAX_VERDICTS = 200;
const MAX_REQUIRED_ROUNDS = 100;

export interface ProofShape {
  receipt: string;
  target: string;
  commit: string;
  probeSha256: string;
  testSha256: string;
}
export interface Finding {
  id: string;
  severity: Severity;
  status: "open" | "closed";
  commit: string;
  proof?: ProofShape;
  severityEvidence?: { receipt: string; from: string };
}
export interface Round {
  id: string;
  commit: string;
  status: (typeof ROUND_STATUSES)[number];
  complete: boolean;
  receipt: string;
  verdicts: { id: string; verdict: string }[];
}
export interface Report {
  commit: string;
  cleanRoundsRequired: number;
  rounds: Round[];
  findings: Finding[];
}

/** Rounds that count toward the target: the trailing run of clean rounds on the report's commit. */
export function cleanStreak(report: Report): number {
  let count = 0;
  for (let i = report.rounds.length - 1; i >= 0; i--) {
    const round = report.rounds[i];
    if (round.status !== "clean" || round.commit !== report.commit) break;
    // A counted round runs every tool and probe an earlier round on this commit recorded.
    const here = new Set(round.verdicts.map((v) => v.id));
    const covers = report.rounds
      .slice(0, i)
      .filter((r) => r.commit === report.commit)
      .every((r) => r.verdicts.every((v) => here.has(v.id)));
    if (!covers) break;
    count++;
  }
  return count;
}

/** Only the schema's own field names may appear in a path; any other key is named by position. */
const KNOWN_KEYS: ReadonlySet<string> = new Set([
  "agent",
  "approval",
  "author",
  "claims",
  "cleanRoundsRequired",
  "cleanup",
  "closed",
  "command",
  "commit",
  "complete",
  "endedAt",
  "exitCode",
  "final",
  "findings",
  "from",
  "id",
  "limits",
  "name",
  "note",
  "places",
  "probeAfter",
  "probeBefore",
  "probeSha256",
  "proof",
  "reason",
  "receipt",
  "requirement",
  "resultLine",
  "rounds",
  "run",
  "scanner",
  "schemaVersion",
  "severity",
  "severityEvidence",
  "startedAt",
  "status",
  "sweep",
  "target",
  "testBeforeFix",
  "testRestored",
  "testReverted",
  "testSha256",
  "text",
  "title",
  "verdict",
  "verdicts",
  "verifier",
  "version",
  "tools",
  "commands",
  "timestamps",
  "outputs",
]);

const SECRET_SHAPES: [string, RegExp][] = [
  ["private key block", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  [
    "GitHub token",
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/,
  ],
  ["Slack token", /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ["API key", /\b(?:sk|pk|rk)[-_](?:live|test|proj|ant)?[-_]?[A-Za-z0-9]{20,}/],
  [
    "JSON web token",
    /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/,
  ],
  ["bearer credential", /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i],
  [
    "credential assignment",
    /\b(?:password|passwd|secret|api[_-]?key|token)\b["']?\s*[:=]\s*["']?[^\s"',;]{8,}/i,
  ],
  ["URL credential", /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:[^\s/@]{3,}@/i],
];

function secretScan(
  value: unknown,
  field: string,
  add: (field: string, what: string) => void,
  depth = 0,
): void {
  if (depth > 12) return;
  if (typeof value === "string") {
    for (const [what, re] of SECRET_SHAPES)
      if (re.test(value)) {
        add(field, what);
        return;
      }
  } else if (Array.isArray(value))
    value.forEach((v, i) => secretScan(v, `${field}[${i}]`, add, depth + 1));
  else if (value !== null && typeof value === "object")
    for (const [i, [k, v]] of Object.entries(value).entries()) {
      // A key is untrusted text: name it by position, never by its content.
      const name = KNOWN_KEYS.has(k) ? k : `?${i}`;
      secretScan(k, `${field}.?key${i}`, add, depth + 1);
      secretScan(v, field ? `${field}.${name}` : name, add, depth + 1);
    }
}

type Sh = Shape<ReportCode>;

export function readReport(
  value: unknown,
  today: string,
  c: Collector<ReportCode>,
): Report | undefined {
  const s: Sh = new Shape<ReportCode>(c);
  const top = s.obj(value, "");
  if (!top) return undefined;
  s.known(
    top,
    [
      "schemaVersion",
      "commit",
      "cleanRoundsRequired",
      "rounds",
      "findings",
      "claims",
      "final",
    ],
    "",
  );
  if (top.schemaVersion !== 1)
    s.fail("version-unsupported", "schemaVersion", "schemaVersion must be 1");
  secretScan(top, "", (field, what) =>
    s.fail(
      "secret-shaped-string",
      field,
      `the report contains a secret-shaped string (${what}); the value is not shown`,
    ),
  );
  const commit = s.pattern(
    top,
    "commit",
    "",
    COMMIT,
    "a 40-character commit hash",
  );
  const required = s.int(
    top,
    "cleanRoundsRequired",
    "",
    1,
    MAX_REQUIRED_ROUNDS,
  );

  const rounds: Round[] = [];
  const roundIds = new Set<string>();
  const receiptIds = new Set<string>();
  s.list(top, "rounds", "", MAX_ROUNDS, (entry, at) => {
    const r = s.obj(entry, at);
    if (!r) return;
    s.known(
      r,
      ["id", "commit", "status", "complete", "receipt", "verdicts"],
      at,
    );
    const id = s.pattern(r, "id", at, SLUG, "a lowercase slug");
    const rc = s.pattern(r, "commit", at, COMMIT, "a 40-character commit hash");
    const status = s.oneOf(r, "status", at, ROUND_STATUSES);
    const complete = s.bool(r, "complete", at);
    const receipt = s.pattern(
      r,
      "receipt",
      at,
      RECEIPT,
      "an engine receipt ID (rcpt_ and 64 hex digits)",
      "proof-receipt-invalid",
    );
    if (receipt !== undefined) {
      if (receiptIds.has(receipt))
        s.fail(
          "receipt-duplicate",
          `${at}.receipt`,
          "two rounds share one receipt; one recorded round counts once",
        );
      receiptIds.add(receipt);
    }
    const verdicts: string[] = [];
    const entries: { id: string; verdict: string }[] = [];
    const verdictIds = new Set<string>();
    s.list(r, "verdicts", at, MAX_VERDICTS, (v, where) => {
      const o = s.obj(v, where);
      if (!o) return;
      s.known(o, ["id", "verdict"], where);
      const vid = s.str(o, "id", where, { max: 64 });
      const verdict = s.oneOf(o, "verdict", where, VERDICTS);
      if (verdict) verdicts.push(verdict);
      if (vid !== undefined) {
        if (verdictIds.has(vid))
          s.fail(
            "verdict-duplicate",
            `${where}.id`,
            "a tool or probe has more than one verdict in a round",
          );
        verdictIds.add(vid);
        if (verdict) entries.push({ id: vid, verdict });
      }
    });
    if (status === "clean") {
      if (complete !== true)
        s.fail(
          "round-incomplete-clean",
          `${at}.status`,
          "an incomplete round is never clean",
        );
      if (verdicts.length === 0 || verdicts.some((v) => v !== "NOT-VULNERABLE"))
        s.fail(
          verdicts.some((v) => v === "not-tested" || v === "indeterminate")
            ? "indeterminate-counted"
            : "round-incomplete-clean",
          `${at}.verdicts`,
          "a clean round has a NOT-VULNERABLE verdict from every tool and probe, and nothing else",
        );
    }
    if (id === undefined || rc === undefined || status === undefined) return;
    if (roundIds.has(id))
      s.fail("round-duplicate", `${at}.id`, "two rounds share one ID");
    roundIds.add(id);
    rounds.push({
      id,
      commit: rc,
      status,
      complete: complete === true,
      receipt: receipt ?? "",
      verdicts: entries,
    });
  });

  const findings: Finding[] = [];
  const findingIds = new Set<string>();
  s.list(top, "findings", "", MAX_FINDINGS, (entry, at) => {
    const f = readFinding(s, entry, at, commit);
    if (!f) return;
    if (findingIds.has(f.id))
      s.fail("finding-duplicate", `${at}.id`, "two findings share one ID");
    findingIds.add(f.id);
    findings.push(f);
  });

  // Commands and claims.
  const commandResults = new Map<string, { exit: number; line: boolean }>();
  const final = readFinal(s, top.final, today, commandResults);
  if (final && isObj(final.target) && commit !== undefined) {
    if (
      typeof final.target.commit === "string" &&
      COMMIT.test(final.target.commit) &&
      final.target.commit !== commit
    )
      s.fail(
        "commit-mismatch",
        "final.target.commit",
        "the final report's target commit is not the report's commit",
      );
    if (typeof final.target.id === "string")
      for (const [i, f] of findings.entries())
        if (f.proof && f.proof.target !== final.target.id)
          s.fail(
            "target-mismatch",
            `findings[${i}].proof.target`,
            "the proof is for another target than the final report's",
          );
  }
  s.list(top, "claims", "", MAX_CLAIMS, (entry, at) => {
    const cl = s.obj(entry, at);
    if (!cl) return;
    s.known(cl, ["text", "command"], at);
    s.str(cl, "text", at, { max: MAX_GATE_LONG_TEXT });
    const command = s.str(cl, "command", at, {
      max: 64,
      code: "claim-no-result-line",
    });
    if (command === undefined) return;
    const run = commandResults.get(command);
    if (!run)
      s.fail(
        "claim-command-unknown",
        `${at}.command`,
        "the claim names a command that is not recorded",
      );
    else if (run.exit !== 0)
      s.fail(
        "claim-command-failed",
        `${at}.command`,
        "the claim's command did not exit 0",
      );
    else if (!run.line)
      s.fail(
        "claim-no-result-line",
        `${at}.command`,
        "the claim's command has no result line",
      );
  });

  const report =
    commit !== undefined && required !== undefined
      ? { commit, cleanRoundsRequired: required, rounds, findings }
      : undefined;
  for (const [i, finding] of findings.entries())
    if (finding.status === "open")
      s.fail(
        "finding-open",
        `findings[${i}].status`,
        "an open finding fails the report",
      );
  if (report && cleanStreak(report) < report.cleanRoundsRequired)
    s.fail(
      "clean-rounds-short",
      "rounds",
      `${cleanStreak(report)} consecutive clean rounds on this commit; ${report.cleanRoundsRequired} are required`,
    );
  return report;
}

const OUTCOME_OF: Record<string, string> = {
  testBeforeFix: "fail",
  testReverted: "fail",
  testRestored: "pass",
  probeBefore: "VULNERABLE",
  probeAfter: "NOT-VULNERABLE",
};

function readFinding(
  s: Sh,
  entry: unknown,
  at: string,
  reportCommit: string | undefined,
): Finding | undefined {
  const f = s.obj(entry, at);
  if (!f) return undefined;
  s.known(
    f,
    [
      "id",
      "title",
      "severity",
      "status",
      "commit",
      "requirement",
      "sweep",
      "author",
      "verifier",
      "proof",
      "severityEvidence",
    ],
    at,
  );
  const id = s.pattern(f, "id", at, SLUG, "a lowercase slug");
  s.str(f, "title", at, { max: 160 });
  const severity = s.oneOf(f, "severity", at, SEVERITIES);
  const status = s.oneOf(f, "status", at, ["open", "closed"] as const);
  const commit = s.pattern(
    f,
    "commit",
    at,
    COMMIT,
    "a 40-character commit hash",
  );
  let severityEvidence: Finding["severityEvidence"];
  if (f.severityEvidence !== undefined) {
    const e = s.obj(f.severityEvidence, `${at}.severityEvidence`);
    if (e) {
      s.known(e, ["receipt", "from", "reason"], `${at}.severityEvidence`);
      const receipt = s.pattern(
        e,
        "receipt",
        `${at}.severityEvidence`,
        RECEIPT,
        "an engine receipt ID",
        "proof-receipt-invalid",
      );
      const from = s.oneOf(e, "from", `${at}.severityEvidence`, SEVERITIES);
      s.str(e, "reason", `${at}.severityEvidence`);
      if (receipt && from) severityEvidence = { receipt, from };
    }
  }
  let proof: ProofShape | undefined;
  if (status === "closed") {
    if (
      typeof f.requirement !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(f.requirement)
    )
      s.fail(
        "requirement-missing",
        `${at}.requirement`,
        "a closed finding names the requirement it protects",
      );
    const sweep = f.sweep;
    if (
      !isObj(sweep) ||
      typeof sweep.note !== "string" ||
      sweep.note.trim().length < 10 ||
      !Array.isArray(sweep.places) ||
      sweep.places.length === 0 ||
      sweep.places.some((p) => typeof p !== "string" || p.trim() === "")
    )
      s.fail(
        "sweep-missing",
        `${at}.sweep`,
        "a closed finding has a sweep note and the other places of the same class that were searched",
      );
    else s.known(sweep, ["note", "places"], `${at}.sweep`);
    proof = readProof(s, f.proof, `${at}.proof`, commit, reportCommit);
    readVerifier(s, f, at, proof);
  } else if (f.proof !== undefined)
    proof = readProof(s, f.proof, `${at}.proof`, commit, reportCommit);
  if (status === "closed" && commit && reportCommit && commit !== reportCommit)
    s.fail(
      "commit-mismatch",
      `${at}.commit`,
      "a closed finding is proven on the report's commit",
    );
  if (
    id === undefined ||
    severity === undefined ||
    status === undefined ||
    commit === undefined
  )
    return undefined;
  return {
    id,
    severity,
    status,
    commit,
    ...(proof ? { proof } : {}),
    ...(severityEvidence ? { severityEvidence } : {}),
  };
}

const isObj = (v: unknown): v is Obj =>
  typeof v === "object" && v !== null && !Array.isArray(v);

function readProof(
  s: Sh,
  value: unknown,
  at: string,
  commit: string | undefined,
  reportCommit: string | undefined,
): ProofShape | undefined {
  if (value === undefined) {
    s.fail("proof-missing", at, "a closed finding needs a prove receipt");
    return undefined;
  }
  const p = s.obj(value, at);
  if (!p) return undefined;
  s.known(
    p,
    [
      "receipt",
      "commit",
      "target",
      "probeSha256",
      "testSha256",
      "testBeforeFix",
      "testReverted",
      "testRestored",
      "probeBefore",
      "probeAfter",
    ],
    at,
  );
  const receipt = s.pattern(
    p,
    "receipt",
    at,
    RECEIPT,
    "an engine receipt ID (rcpt_ and 64 hex digits)",
    "proof-receipt-invalid",
  );
  const pc = s.pattern(p, "commit", at, COMMIT, "a 40-character commit hash");
  const target = s.pattern(p, "target", at, SLUG, "a target slug");
  const probe = s.pattern(p, "probeSha256", at, SHA256, "a SHA-256 hash");
  const test = s.pattern(p, "testSha256", at, SHA256, "a SHA-256 hash");
  for (const [key, want] of Object.entries(OUTCOME_OF)) {
    const got = p[key];
    if (got === want) continue;
    if (got === "not-tested" || got === "indeterminate")
      s.fail(
        "indeterminate-counted",
        `${at}.${key}`,
        `"${got}" is not a pass; ${key} must be ${want}`,
      );
    else
      s.fail(
        "proof-result-wrong",
        `${at}.${key}`,
        `${key} must be ${want} (the revert fails, the restore passes)`,
      );
  }
  if (
    pc &&
    ((commit && pc !== commit) || (reportCommit && pc !== reportCommit))
  )
    s.fail(
      "commit-mismatch",
      `${at}.commit`,
      "the proof is for another commit than the finding and the report",
    );
  return receipt && pc && target && probe && test
    ? { receipt, commit: pc, target, probeSha256: probe, testSha256: test }
    : undefined;
}

function readVerifier(
  s: Sh,
  f: Obj,
  at: string,
  proof: ProofShape | undefined,
): void {
  const person = (key: string, withApproval: boolean) => {
    const where = `${at}.${key}`;
    const o = s.obj(f[key], where);
    if (!o) return undefined;
    s.known(
      o,
      withApproval ? ["agent", "run", "approval"] : ["agent", "run"],
      where,
    );
    const agent = s.str(o, "agent", where, {
      max: 64,
      code: "verifier-missing",
    });
    const run = s.str(o, "run", where, { max: 64, code: "verifier-missing" });
    let approval: Obj | undefined;
    if (withApproval) {
      approval = s.obj(o.approval, `${where}.approval`);
      if (approval) {
        s.known(approval, ["probeSha256", "testSha256"], `${where}.approval`);
        s.pattern(
          approval,
          "probeSha256",
          `${where}.approval`,
          SHA256,
          "a SHA-256 hash",
          "verifier-approval-stale",
        );
        s.pattern(
          approval,
          "testSha256",
          `${where}.approval`,
          SHA256,
          "a SHA-256 hash",
          "verifier-approval-stale",
        );
      }
    }
    return { agent, run, approval };
  };
  if (f.author === undefined || f.verifier === undefined) {
    s.fail(
      "verifier-missing",
      at,
      "a closed finding names its author and its verifier",
    );
    return;
  }
  const author = person("author", false);
  const verifier = person("verifier", true);
  if (!author?.agent || !verifier?.agent) return;
  const same = (a: string | undefined, b: string | undefined) =>
    a !== undefined &&
    b !== undefined &&
    a.trim().toLowerCase() === b.trim().toLowerCase();
  if (same(author.agent, verifier.agent) || same(author.run, verifier.run))
    s.fail(
      "verifier-same-as-author",
      `${at}.verifier`,
      "the verifier is a separate reviewer run, never the author's agent or run",
    );
  if (proof && verifier.approval) {
    if (
      verifier.approval.probeSha256 !== proof.probeSha256 ||
      verifier.approval.testSha256 !== proof.testSha256
    )
      s.fail(
        "verifier-approval-stale",
        `${at}.verifier.approval`,
        "the approval names other probe or test hashes than the proof; a changed file voids it",
      );
  }
}

function readFinal(
  s: Sh,
  value: unknown,
  today: string,
  commands: Map<string, { exit: number; line: boolean; verdict?: string }>,
): Obj | undefined {
  if (value === undefined) {
    s.fail(
      "final-field-missing",
      "final",
      "the final-report section is missing",
    );
    return undefined;
  }
  const final = s.obj(value, "final");
  if (!final) return undefined;
  s.known(final, [...FINAL_FIELDS], "final");
  for (const field of FINAL_FIELDS)
    if (final[field] === undefined)
      s.fail(
        "final-field-missing",
        `final.${field}`,
        `the final report lacks ${field}`,
      );
  if (final.target !== undefined) {
    const t = s.obj(final.target, "final.target");
    if (t) {
      s.known(t, ["id", "commit"], "final.target");
      s.pattern(
        t,
        "id",
        "final.target",
        SLUG,
        "a target slug",
        "final-field-missing",
      );
      s.pattern(
        t,
        "commit",
        "final.target",
        COMMIT,
        "a 40-character commit hash",
        "final-field-missing",
      );
    }
  }
  if (final.tools !== undefined)
    s.list(final, "tools", "final", 100, (e, at) => {
      const t = s.obj(e, at);
      if (!t) return;
      s.known(t, ["name", "version"], at);
      s.str(t, "name", at, { max: 64, code: "final-field-missing" });
      s.str(t, "version", at, { max: 64, code: "final-field-missing" });
    });
  if (final.timestamps !== undefined) {
    const t = s.obj(final.timestamps, "final.timestamps");
    if (t) {
      s.known(t, ["startedAt", "endedAt"], "final.timestamps");
      const a = stamp(s, t, "startedAt", "final.timestamps");
      const b = stamp(s, t, "endedAt", "final.timestamps");
      if (a !== undefined && b !== undefined && b < a)
        s.fail(
          "shape-invalid",
          "final.timestamps.endedAt",
          "the run ends before it starts",
        );
      if (b !== undefined && b > Date.parse(`${today}T23:59:59.999Z`))
        s.fail(
          "date-in-future",
          "final.timestamps.endedAt",
          "the run ends in the future",
        );
    }
  }
  const commandIds = new Set<string>();
  if (final.commands !== undefined)
    s.list(final, "commands", "final", MAX_COMMANDS, (e, at) => {
      const k = s.obj(e, at);
      if (!k) return;
      s.known(k, ["id", "command", "exitCode", "resultLine", "scanner"], at);
      const id = s.str(k, "id", at, { max: 64 });
      const command = s.str(k, "command", at, { max: 512 });
      const exit = s.int(k, "exitCode", at, -255, 255);
      const line =
        typeof k.resultLine === "string" && k.resultLine.trim() !== "";
      const verdict =
        typeof k.resultLine === "string"
          ? probeVerdict(k.resultLine)
          : undefined;
      if (k.resultLine !== undefined) s.str(k, "resultLine", at, { max: 512 });
      if (id !== undefined) {
        if (commandIds.has(id))
          s.fail(
            "command-duplicate",
            `${at}.id`,
            "two commands share one ID; a later one cannot replace an earlier result",
          );
        commandIds.add(id);
        if (exit !== undefined && !commands.has(id))
          commands.set(id, { exit, line, verdict });
      }
      const flagged =
        k.scanner === undefined ? false : s.bool(k, "scanner", at);
      if (command !== undefined) checkScanner(s, command, flagged === true, at);
    });
  const outputIds = new Set<string>();
  if (final.outputs !== undefined)
    s.list(final, "outputs", "final", MAX_COMMANDS, (e, at) => {
      const o = s.obj(e, at);
      if (!o) return;
      s.known(o, ["command", "text"], at);
      const cmd = s.str(o, "command", at, { max: 64 });
      const text = s.str(o, "text", at, { max: MAX_GATE_OUTPUT, empty: true });
      if (cmd === undefined) return;
      const run = commands.get(cmd);
      if (!commandIds.has(cmd))
        s.fail(
          "output-command-unknown",
          `${at}.command`,
          "the output names a command that is not recorded",
        );
      else if (outputIds.has(cmd))
        s.fail("output-duplicate", `${at}.command`, "a command has one output");
      else if (text !== undefined && run?.verdict !== undefined) {
        const shown = probeVerdict(text);
        if (shown !== undefined && shown !== run.verdict)
          s.fail(
            "output-contradicts-result",
            `${at}.text`,
            "the output's PROBE line differs from the command's result line",
          );
      }
      outputIds.add(cmd);
    });
  for (const key of ["cleanup", "limits"] as const)
    if (final[key] !== undefined)
      s.str(final, key, "final", {
        max: MAX_GATE_LONG_TEXT,
        code: "final-field-missing",
      });
  return final;
}

function stamp(
  s: Sh,
  obj: Obj,
  key: string,
  field: string,
): number | undefined {
  const v = obj[key];
  const m =
    typeof v === "string"
      ? /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/.exec(
          v,
        )
      : null;
  if (m) {
    const [y, mo, d, h, mi, se] = m.slice(1, 7).map(Number);
    const back = new Date(Date.UTC(y, mo - 1, d, h, mi, se));
    if (
      back.getUTCFullYear() === y &&
      back.getUTCMonth() === mo - 1 &&
      back.getUTCDate() === d &&
      h < 24 &&
      mi < 60 &&
      se < 60
    )
      return Date.parse(v as string);
  }
  s.fail(
    "date-invalid",
    `${field}.${key}`,
    `${field}.${key} must be a real ISO UTC time`,
  );
  return undefined;
}

const SCANNER_WORD =
  /(?:^|[^A-Za-z0-9_-])(?:trufflehog|gitleaks|detect[-_]secrets|ggshield|secretlint)(?![A-Za-z0-9_-])/i;
const PLAIN_COMMAND = /^[A-Za-z0-9_@%+=:,./ \t-]+$/;

/**
 * What each scanner needs to run with provider verification off and secret
 * values redacted, from each tool's own CLI. `verify` lists the flags that turn
 * verification off (one is required); `null` means the scanner has no such
 * behaviour (gitleaks, ggshield and secretlint never verify; trufflehog has no
 * redaction flag). `redact` is gitleaks's `--redact`, which must mean 100%.
 * `verifyOn` flags turn verification back on; `showing` matches a flag that
 * shows secret values, compared lower-case with `-` and `_` removed.
 */
const SCANNER_FLAGS: Record<
  string,
  {
    verify: string[] | null;
    verifyOn?: string[];
    redact: string | null;
    showing?: RegExp;
  }
> = {
  trufflehog: {
    verify: ["--no-verification"],
    verifyOn: ["--verification"],
    redact: null,
  },
  gitleaks: { verify: null, redact: "--redact" },
  "detect-secrets": {
    verify: ["--no-verify", "-n"],
    verifyOn: ["--only-verified"],
    redact: null,
  },
  ggshield: { verify: null, redact: null, showing: /^showsecrets(?:=|$)/ },
  // secretlint masks by default; `--no-maskSecrets` or `--maskSecrets=false` unmasks.
  secretlint: {
    verify: null,
    redact: null,
    showing: /^(?:nomasksecrets(?:=|$)|masksecrets=(?!true$))/,
  },
};

/** `--No-Mask_Secrets=False` as `nomasksecrets=false`, so spellings compare equal. */
function flagKey(arg: string): string {
  const [name, ...value] = arg.slice(2).split("=");
  const key = name.toLowerCase().replace(/[-_]/g, "");
  return value.length ? `${key}=${value.join("=").toLowerCase()}` : key;
}

/** The verdict of the last `PROBE <id> <verdict>` line in a text, if any. */
function probeVerdict(text: string): string | undefined {
  let found: string | undefined;
  for (const line of text.split("\n")) {
    const m = /^\s*PROBE\s+\S+\s+(\S+)\s*$/.exec(line);
    if (m) found = m[1];
  }
  return found;
}

/**
 * A secret scanner runs with verification off and redaction on. The command is
 * split into plain tokens (no quoting, operators or substitution), the
 * executable must be the scanner itself (no wrapper), and each flag its table
 * entry requires must be a real option: tokens after a bare `--` are paths.
 */
function checkScanner(
  s: Sh,
  command: string,
  flagged: boolean,
  at: string,
): void {
  const named = SCANNER_WORD.test(command);
  if (!flagged && !named) return;
  const where = `${at}.command`;
  if (!PLAIN_COMMAND.test(command)) {
    s.fail(
      "scanner-command-unsupported",
      where,
      "a scanner command is plain words: no operators, quotes, substitution or redirection",
    );
    return;
  }
  const tokens = command.trim().split(/\s+/);
  const exe = ((tokens[0] ?? "").split("/").pop() ?? "")
    .toLowerCase()
    .replace(/_/g, "-");
  const table = Object.hasOwn(SCANNER_FLAGS, exe)
    ? SCANNER_FLAGS[exe]
    : undefined;
  if ((named || flagged) && !table) {
    s.fail(
      "scanner-command-unsupported",
      where,
      named
        ? "a scanner runs directly, not behind a wrapper or another command"
        : "a command marked as a scanner must run a known scanner directly",
    );
    return;
  }
  if (!table) return;
  const rest = tokens.slice(1);
  const end = rest.indexOf("--");
  const args = end === -1 ? rest : rest.slice(0, end);
  const verify = table.verify;
  if (
    verify !== null &&
    (!args.some((a) => verify.includes(a)) ||
      args.some(
        (a) =>
          verify.some((v) => a.startsWith(`${v}=`)) ||
          (table.verifyOn ?? []).some((v) => a === v || a.startsWith(`${v}=`)),
      ))
  )
    s.fail(
      "scanner-verification-on",
      where,
      `a secret scanner runs with provider verification off (${verify.join(" or ")})`,
    );
  const redactions = args.filter((a) => /^--(?:no-)?redact(?:=|$)/.test(a));
  const showing =
    table.showing !== undefined &&
    args.some(
      (a) => a.startsWith("--") && (table.showing as RegExp).test(flagKey(a)),
    );
  if (
    showing ||
    (table.redact !== null &&
      (redactions.length === 0 ||
        redactions.some((a) => a !== table.redact && a !== "--redact=100")))
  )
    s.fail(
      "scanner-redaction-off",
      where,
      "a secret scanner runs with redaction on and secrets not shown",
    );
}

export const REPORT_NOTICE = {
  accepted:
    "the report's rules hold and every cited receipt resolves to successful row-specific recorded evidence in the trusted store",
  refused: "the report is refused",
};

export async function checkReport(
  input: { root: string; file?: string; receipts?: string },
  deps: FileDeps,
): Promise<GateResult<ReportCode> & { receipts: "verified" | "unverified" }> {
  const c = new Collector<ReportCode>();
  const file = input.file ?? REPORT_FILE;
  const now = deps.now();
  let report: Report | undefined;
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
        report = readReport(value, todayOf(now), c);
        if (report) {
          const refs: ReceiptReference[] = report.rounds.map((round, i) => ({
            id: round.receipt,
            row: round.id,
            field: `rounds[${i}].receipt`,
            owner: `round:${round.id}`,
            binding: { commit: round.commit },
          }));
          for (const [i, f] of report.findings.entries()) {
            if (f.proof) {
              const { receipt, ...binding } = f.proof;
              refs.push({
                id: receipt,
                row: f.id,
                owner: `finding:${f.id}`,
                field: `findings[${i}].proof.receipt`,
                binding,
              });
            }
            if (f.severityEvidence)
              refs.push({
                id: f.severityEvidence.receipt,
                row: f.id,
                owner: `finding:${f.id}`,
                field: `findings[${i}].severityEvidence.receipt`,
              });
          }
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
    "defense check-report",
    file,
    c,
    REPORT_NOTICE,
    {
      findings: report?.findings.length ?? 0,
      closed: report?.findings.filter((f) => f.status === "closed").length ?? 0,
      rounds: report?.rounds.length ?? 0,
      cleanStreak: report ? cleanStreak(report) : 0,
      cleanRoundsRequired: report?.cleanRoundsRequired ?? 0,
    },
    now,
  );
  return {
    ...result,
    file: redactSecretText(file).slice(0, 200),
    receipts: result.accepted ? "verified" : "unverified",
  };
}
