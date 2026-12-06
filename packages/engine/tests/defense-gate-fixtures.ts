import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MINIMUM_ROWS, REQUIRED_SIGNALS } from "../src/defense/matrix.js";
import { nodeFs } from "../src/defense/node-deps.js";
import type { FileDeps } from "../src/defense/gate.js";

/** Synthetic toy data only. */
export const NOW = new Date("2026-12-04T12:00:00Z");
export const deps = (): FileDeps => ({
  platform: "posix",
  now: () => NOW,
  fs: nodeFs,
});
export const rcpt = (n: number) => `rcpt_${n.toString(16).padStart(64, "0")}`;
export const sha = (n: number) => n.toString(16).padStart(64, "0");
export const COMMIT_A = "a".repeat(40);
export const COMMIT_B = "b".repeat(40);

export type Json = Record<string, any>;
export const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export function validMatrix(): Json {
  return {
    schemaVersion: 1,
    rows: MINIMUM_ROWS.map((id, i) => ({
      id,
      surface: `Toy surface ${id}`,
      threats: ["toy threat"],
      control: "toy control",
      evidence: [
        i % 2 === 0
          ? { kind: "prove-receipt", ref: rcpt(i), rows: [id], result: "pass" }
          : {
              kind: "test-run",
              ref: `run-${i}`,
              rows: [id],
              result: "pass",
              test: "toy suite",
              exitCode: 0,
            },
      ],
      missing: "",
      stage: "now",
      status: "covered",
      lastTested: "2026-12-01",
    })),
    threatModel: [
      { surface: "public-site", stride: ["S", "T"], analysis: "toy analysis" },
    ],
    tripwires: [
      ...REQUIRED_SIGNALS.map((signal) => ({
        id: `wire-${signal}`,
        signal,
        kind: "signal",
        threshold: "10 per minute",
        alertDestination: "owner-pager",
        rehearsal: {
          trigger: "synthetic burst",
          alert: "alert raised",
          rehearsedOn: "2026-12-02",
        },
      })),
      {
        id: "decoy-key",
        signal: "decoy-touch",
        kind: "decoy",
        authority: "none",
        hostileOnTouch: true,
        threshold: "any touch",
        alertDestination: "owner-pager",
        rehearsal: {
          trigger: "synthetic touch",
          alert: "alert raised",
          rehearsedOn: "2026-12-02",
        },
      },
    ],
    advisory: [
      {
        point: "toy point one",
        mapping: "control-today",
        ref: "rows.public-site",
      },
      { point: "toy point two", mapping: "open-item", ref: "rows.money-flows" },
    ],
    incidentRehearsal: {
      trigger: "synthetic incident",
      outcome: "contained",
      rehearsedOn: "2026-12-02",
    },
  };
}

export function validFinding(id = "toy-idor", commit = COMMIT_A): Json {
  return {
    id,
    title: "Toy IDOR on the order route",
    severity: "high",
    status: "closed",
    commit,
    requirement: "TOY-REQ-1",
    sweep: {
      note: "searched every route that reads an order",
      places: ["routes/orders", "routes/invoices"],
    },
    author: { agent: "red-operator", run: "run-author-1" },
    verifier: {
      agent: "verifier",
      run: "run-verifier-1",
      approval: { probeSha256: sha(1), testSha256: sha(2) },
    },
    proof: {
      receipt: rcpt(100),
      commit,
      target: "toy-shop",
      probeSha256: sha(1),
      testSha256: sha(2),
      testBeforeFix: "fail",
      testReverted: "fail",
      testRestored: "pass",
      probeBefore: "VULNERABLE",
      probeAfter: "NOT-VULNERABLE",
    },
  };
}

export function validReport(): Json {
  return {
    schemaVersion: 1,
    commit: COMMIT_A,
    cleanRoundsRequired: 2,
    rounds: [
      {
        id: "round-1",
        commit: COMMIT_A,
        status: "vulnerable",
        complete: true,
        receipt: rcpt(1),
        verdicts: [{ id: "probe-a", verdict: "VULNERABLE" }],
      },
      {
        id: "round-2",
        commit: COMMIT_A,
        status: "clean",
        complete: true,
        receipt: rcpt(2),
        verdicts: [{ id: "probe-a", verdict: "NOT-VULNERABLE" }],
      },
      {
        id: "round-3",
        commit: COMMIT_A,
        status: "clean",
        complete: true,
        receipt: rcpt(3),
        verdicts: [{ id: "probe-a", verdict: "NOT-VULNERABLE" }],
      },
    ],
    findings: [validFinding()],
    claims: [
      { text: "the toy probe no longer succeeds", command: "cmd-probe" },
    ],
    final: {
      target: { id: "toy-shop", commit: COMMIT_A },
      tools: [{ name: "toy-scanner", version: "1.0.0" }],
      commands: [
        {
          id: "cmd-probe",
          command: "node probe.mjs",
          exitCode: 0,
          resultLine: "PROBE toy-idor NOT-VULNERABLE",
        },
        {
          id: "cmd-scan",
          command: "gitleaks detect --redact",
          exitCode: 0,
          resultLine: "no leaks found",
        },
      ],
      timestamps: {
        startedAt: "2026-12-03T10:00:00Z",
        endedAt: "2026-12-03T11:00:00Z",
      },
      outputs: [
        { command: "cmd-probe", text: "PROBE toy-idor NOT-VULNERABLE" },
      ],
      cleanup: "namespace removed",
      limits: "toy target only",
    },
  };
}

const directories: string[] = [];
/** Explicit synthetic recorded state, separate from the document under test. */
export function receiptFiles(
  value: Json,
  dir = ".graph/defense/receipts",
): Record<string, Json> {
  const files: Record<string, Json> = {};
  const add = (id: string, row: string, binding: Json = {}) => {
    if (!/^rcpt_[0-9a-f]{64}$/.test(id)) return;
    files[`${dir}/${id}.json`] = {
      id,
      row,
      command: ["node", "toy-probe.mjs"],
      exitCode: 0,
      at: "2026-12-03T11:00:00Z",
      resultLine: "toy command succeeded",
      ...binding,
    };
  };
  for (const row of value.rows ?? [])
    for (const e of row.evidence ?? [])
      if (e.kind === "prove-receipt" || e.kind === "round-receipt")
        add(e.ref, row.id);
  for (const r of value.rounds ?? [])
    add(r.receipt, r.id, { commit: r.commit });
  for (const f of value.findings ?? []) {
    if (f.proof) {
      const { commit, target, probeSha256, testSha256 } = f.proof;
      add(f.proof.receipt, f.id, { commit, target, probeSha256, testSha256 });
    }
    if (f.severityEvidence) add(f.severityEvidence.receipt, f.id);
  }
  return files;
}

export async function cleanup(): Promise<void> {
  for (const d of directories.splice(0))
    await rm(d, { recursive: true, force: true });
}
export async function toyRoot(
  files: Record<string, unknown | string> = {},
): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), "graph-defense-gate-"));
  directories.push(root);
  await writeFiles(root, files);
  return root;
}
export async function writeFiles(
  root: string,
  files: Record<string, unknown | string>,
): Promise<void> {
  for (const [rel, content] of Object.entries(files)) {
    if (content === undefined) continue;
    const file = path.join(root, rel);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(
      file,
      typeof content === "string" ? content : JSON.stringify(content, null, 2),
    );
  }
}
