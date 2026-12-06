import { afterEach, describe, expect, it } from "vitest";
import { formatGate } from "../src/defense/cli.js";
import { checkReport } from "../src/defense/report.js";
import {
  COMMIT_A,
  COMMIT_B,
  cleanup,
  clone,
  deps,
  rcpt,
  sha,
  toyRoot,
  validFinding,
  validReport,
  type Json,
} from "./defense-gate-fixtures.js";

afterEach(cleanup);
const FILE = ".graph/defense/report.json";
const run = async (r: unknown) =>
  checkReport({ root: await toyRoot({ [FILE]: r }) }, deps());
const codes = (r: { reasons: { code: string }[] }) =>
  r.reasons.map((x) => x.code);
const finding = (r: Json): Json => r.findings[0];
const command = (r: Json, id: string): Json =>
  r.final.commands.find((c: Json) => c.id === id);

type Case = [string, (r: Json) => void, string?];
const CASES: Case[] = [
  // Closed finding.
  [
    "requirement-missing",
    (r) => {
      delete finding(r).requirement;
    },
    "findings[0].requirement",
  ],
  [
    "requirement-missing",
    (r) => {
      finding(r).requirement = "has space";
    },
  ],
  [
    "sweep-missing",
    (r) => {
      delete finding(r).sweep;
    },
    "findings[0].sweep",
  ],
  [
    "sweep-missing",
    (r) => {
      finding(r).sweep.places = [];
    },
  ],
  [
    "sweep-missing",
    (r) => {
      finding(r).sweep.note = "x";
    },
  ],
  [
    "proof-missing",
    (r) => {
      delete finding(r).proof;
    },
    "findings[0].proof",
  ],
  [
    "proof-receipt-invalid",
    (r) => {
      finding(r).proof.receipt = "handwritten-receipt-1";
    },
    "findings[0].proof.receipt",
  ],
  [
    "proof-receipt-invalid",
    (r) => {
      r.rounds[0].receipt = "made-up";
    },
  ],
  [
    "commit-mismatch",
    (r) => {
      finding(r).proof.commit = COMMIT_B;
    },
    "findings[0].proof.commit",
  ],
  [
    "commit-mismatch",
    (r) => {
      finding(r).commit = COMMIT_B;
      finding(r).proof.commit = COMMIT_B;
    },
  ],
  // Revert-fail / restore-pass proof fields.
  [
    "proof-result-wrong",
    (r) => {
      finding(r).proof.testReverted = "pass";
    },
    "findings[0].proof.testReverted",
  ],
  [
    "proof-result-wrong",
    (r) => {
      finding(r).proof.testBeforeFix = "pass";
    },
  ],
  [
    "proof-result-wrong",
    (r) => {
      finding(r).proof.testRestored = "fail";
    },
  ],
  [
    "proof-result-wrong",
    (r) => {
      finding(r).proof.probeBefore = "NOT-VULNERABLE";
    },
  ],
  [
    "proof-result-wrong",
    (r) => {
      finding(r).proof.probeAfter = "VULNERABLE";
    },
  ],
  [
    "proof-result-wrong",
    (r) => {
      delete finding(r).proof.testRestored;
    },
  ],
  [
    "indeterminate-counted",
    (r) => {
      finding(r).proof.testRestored = "not-tested";
    },
    "findings[0].proof.testRestored",
  ],
  [
    "indeterminate-counted",
    (r) => {
      finding(r).proof.probeAfter = "indeterminate";
    },
  ],
  [
    "indeterminate-counted",
    (r) => {
      r.rounds[2].verdicts[0].verdict = "not-tested";
    },
  ],
  // Verifier separation and staleness.
  [
    "verifier-missing",
    (r) => {
      delete finding(r).verifier;
    },
  ],
  [
    "verifier-same-as-author",
    (r) => {
      finding(r).verifier.agent = "Red-Operator ";
    },
    "findings[0].verifier",
  ],
  [
    "verifier-same-as-author",
    (r) => {
      finding(r).verifier.run = "run-author-1";
    },
  ],
  [
    "verifier-approval-stale",
    (r) => {
      finding(r).verifier.approval.probeSha256 = sha(9);
    },
    "findings[0].verifier.approval",
  ],
  [
    "verifier-approval-stale",
    (r) => {
      finding(r).verifier.approval.testSha256 = sha(9);
    },
  ],
  // Open finding.
  [
    "finding-open",
    (r) => {
      finding(r).status = "open";
    },
    "findings[0].status",
  ],
  [
    "finding-duplicate",
    (r) => {
      r.findings.push(clone(finding(r)));
    },
  ],
  // Claims.
  [
    "claim-no-result-line",
    (r) => {
      delete command(r, "cmd-probe").resultLine;
    },
  ],
  [
    "claim-no-result-line",
    (r) => {
      command(r, "cmd-probe").resultLine = "  ";
    },
  ],
  [
    "claim-command-failed",
    (r) => {
      command(r, "cmd-probe").exitCode = 1;
    },
    "claims[0].command",
  ],
  [
    "claim-command-unknown",
    (r) => {
      r.claims[0].command = "cmd-nothing";
    },
  ],
  // Secrets.
  [
    "secret-shaped-string",
    (r) => {
      r.final.limits = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    },
    "final.limits",
  ],
  [
    "secret-shaped-string",
    (r) => {
      r.final.outputs[0].text = `${"tok" + "en"}=${"abcd1234" + "efgh5678"}`;
    },
  ],
  [
    "secret-shaped-string",
    (r) => {
      // Built at run time so history scanners do not flag the fixture.
      r.final.cleanup = ["-----BEGIN", "PRIVATE KEY-----"].join(" ");
    },
  ],
  [
    "secret-shaped-string",
    (r) => {
      r.final.limits = `ghp_${"a".repeat(30)}`;
    },
  ],
  [
    "secret-shaped-string",
    (r) => {
      r.final.limits = "Authorization: Bearer abcdefghijklmnopqrstuvwxyz";
    },
  ],
  [
    "secret-shaped-string",
    (r) => {
      r.final.limits = "postgres://user:hunter22@localhost/db";
    },
  ],
  [
    "secret-shaped-string",
    (r) => {
      r.final.limits = "eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.abcdef-ghij";
    },
  ],
  // Final-report fields.
  [
    "final-field-missing",
    (r) => {
      delete r.final;
    },
    "final",
  ],
  ...[
    "target",
    "tools",
    "commands",
    "timestamps",
    "outputs",
    "cleanup",
    "limits",
  ].map((f): Case => [
    "final-field-missing",
    (r) => {
      delete r.final[f];
    },
    `final.${f}`,
  ]),
  // Scanner flags.
  [
    "scanner-verification-on",
    (r) => {
      command(r, "cmd-scan").command = "trufflehog git file://. --redact";
    },
    "final.commands[1].command",
  ],
  [
    "scanner-redaction-off",
    (r) => {
      command(r, "cmd-scan").command = "gitleaks detect --no-verification";
    },
    "final.commands[1].command",
  ],
  [
    "scanner-redaction-off",
    (r) => {
      command(r, "cmd-scan").command = "/usr/bin/gitleaks detect --redact=50";
    },
  ],
  [
    "scanner-command-unsupported",
    (r) => {
      command(r, "cmd-probe").scanner = true;
    },
  ],
  // Scanner command parsing.
  ...[
    "env trufflehog git file://. --no-verification --redact",
    "trufflehog git file://. ; echo --no-verification --redact",
    "trufflehog git file://. --no-verification --redact && true",
    "trufflehog git file://. --no-verification --redact | cat",
    "trufflehog git file://. --no-verification --redact > out.txt",
    "trufflehog git $(echo x) --no-verification --redact",
    "trufflehog git `x` --no-verification --redact",
    "sh -c 'trufflehog git file://. --no-verification --redact'",
    "echo --no-verification --redact; gitleaks detect",
  ].map((cmd): Case => [
    "scanner-command-unsupported",
    (r) => {
      command(r, "cmd-scan").command = cmd;
    },
  ]),
  ...[
    "gitleaks detect --redact=false",
    "gitleaks detect --redact --no-redact",
    "gitleaks detect --redact=0",
  ].map((cmd): Case => [
    "scanner-redaction-off",
    (r) => {
      command(r, "cmd-scan").command = cmd;
    },
  ]),
  [
    "scanner-verification-on",
    (r) => {
      command(r, "cmd-scan").command =
        "trufflehog git file://. --redact --no-verification=false";
    },
  ],
  [
    "scanner-redaction-off",
    (r) => {
      command(r, "cmd-scan").command =
        "gitleaks detect --no-verification --redact=false";
    },
  ],
  [
    "command-duplicate",
    (r) => {
      command(r, "cmd-probe").exitCode = 1;
      r.final.commands.push({
        id: "cmd-probe",
        command: "true",
        exitCode: 0,
        resultLine: "ok",
      });
    },
    "final.commands[2].id",
  ],
  [
    "receipt-duplicate",
    (r) => {
      r.rounds[2].receipt = r.rounds[1].receipt;
    },
    "rounds[2].receipt",
  ],
  [
    "verdict-duplicate",
    (r) => {
      r.rounds[2].verdicts.push({ ...r.rounds[2].verdicts[0] });
    },
    "rounds[2].verdicts[1].id",
  ],
  [
    "commit-mismatch",
    (r) => {
      r.final.target.commit = COMMIT_B;
    },
    "final.target.commit",
  ],
  [
    "target-mismatch",
    (r) => {
      finding(r).proof.target = "other-shop";
    },
    "findings[0].proof.target",
  ],
  [
    "date-invalid",
    (r) => {
      r.final.timestamps.startedAt = "2026-02-30T10:00:00Z";
      r.final.timestamps.endedAt = "2026-02-30T11:00:00Z";
    },
  ],
  [
    "date-invalid",
    (r) => {
      r.final.timestamps.endedAt = "2026-12-03T25:00:00Z";
    },
  ],
  // Clean rounds.
  [
    "clean-rounds-short",
    (r) => {
      r.cleanRoundsRequired = 3;
    },
    "rounds",
  ],
  [
    "clean-rounds-short",
    (r) => {
      r.rounds.push({
        id: "round-4",
        commit: COMMIT_A,
        status: "vulnerable",
        complete: true,
        receipt: rcpt(4),
        verdicts: [{ id: "p", verdict: "VULNERABLE" }],
      });
    },
  ],
  [
    "clean-rounds-short",
    (r) => {
      r.rounds[1].commit = COMMIT_B;
    },
  ],
  [
    "clean-rounds-short",
    (r) => {
      r.rounds[1].status = "incomplete";
      r.rounds[1].complete = false;
      r.rounds[1].verdicts = [];
    },
  ],
  [
    "round-incomplete-clean",
    (r) => {
      r.rounds[2].complete = false;
    },
    "rounds[2].status",
  ],
  [
    "round-incomplete-clean",
    (r) => {
      r.rounds[2].verdicts = [];
    },
  ],
  [
    "round-duplicate",
    (r) => {
      r.rounds[2].id = "round-2";
    },
  ],
  // Shape.
  [
    "unknown-field",
    (r) => {
      finding(r).extra = 1;
    },
    "findings[0].?11",
  ],
  [
    "version-unsupported",
    (r) => {
      r.schemaVersion = 3;
    },
  ],
  [
    "shape-invalid",
    (r) => {
      r.commit = "abc";
    },
  ],
  [
    "shape-invalid",
    (r) => {
      r.cleanRoundsRequired = 0;
    },
  ],
  [
    "shape-invalid",
    (r) => {
      r.final.timestamps.endedAt = "2026-12-03T09:00:00Z";
    },
  ],
  [
    "date-invalid",
    (r) => {
      r.final.timestamps.startedAt = "yesterday";
    },
  ],
  [
    "date-in-future",
    (r) => {
      r.final.timestamps.endedAt = "2027-01-01T00:00:00Z";
    },
  ],
  [
    "non-ascii-value",
    (r) => {
      finding(r).title = "tête";
    },
  ],
  [
    "too-many-entries",
    (r) => {
      r.claims = Array.from({ length: 501 }, () => clone(r.claims[0]));
    },
  ],
  [
    "shape-invalid",
    (r) => {
      r.final.outputs[0].text = "x".repeat(4097);
    },
  ],
];

describe("defense check-report", () => {
  it("accepts a complete synthetic report and says receipts are unverified", async () => {
    const result = await run(validReport());
    expect(result.reasons).toEqual([]);
    expect(result).toMatchObject({
      command: "defense check-report",
      accepted: true,
      receipts: "unverified",
    });
    expect(result.summary).toMatchObject({
      cleanStreak: 2,
      cleanRoundsRequired: 2,
      closed: 1,
    });
  });

  it.each(CASES)("refuses with %s", async (code, mutate, field) => {
    const report = validReport();
    mutate(report);
    const result = await run(report);
    expect(result.accepted).toBe(false);
    expect(codes(result)).toContain(code);
    if (field)
      expect(result.reasons.find((r) => r.code === code)?.field).toBe(field);
  });

  it("counts only the trailing clean rounds on the report's commit", async () => {
    const report = validReport();
    report.rounds.unshift({
      id: "round-0",
      commit: COMMIT_B,
      status: "clean",
      complete: true,
      receipt: rcpt(9),
      verdicts: [{ id: "p", verdict: "NOT-VULNERABLE" }],
    });
    expect((await run(report)).summary).toMatchObject({ cleanStreak: 2 });
    expect(codes(await run(report))).toEqual([]);
  });

  it("does not require a proof for an open finding to be shaped, but still refuses it", async () => {
    const report = validReport();
    Object.assign(finding(report), { status: "open" });
    delete finding(report).proof;
    delete finding(report).verifier;
    expect(codes(await run(report))).toEqual(["finding-open"]);
  });

  it("never echoes a secret-shaped value", async () => {
    const report = validReport();
    report.final.limits = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
    expect(JSON.stringify(await run(report))).not.toContain(
      ["AKIA", "ABCDEFGHIJKLMNOP"].join(""),
    );
  });

  it("never echoes an unknown key, in JSON or text", async () => {
    const report = validReport();
    // Built at run time so history scanners do not flag the fixture.
    const key = ["ghp", "abcdefghijklmnopqrstuvwxyz0123456789"].join("_");
    report[key] = 1;
    report.final["zzkey\u001b[31m\nzzend"] = 1;
    const result = await run(report);
    expect(codes(result)).toContain("unknown-field");
    const text = JSON.stringify(result);
    expect(text).not.toContain("ghp_");
    expect(text).not.toContain("zzkey");
  });

  it("accepts a clean hash, receipt and 64-hex strings without calling them secrets", async () => {
    const report = validReport();
    report.findings.push({
      ...validFinding("toy-second"),
      proof: { ...validFinding().proof, receipt: rcpt(77) },
    });
    expect(codes(await run(report))).toEqual([]);
  });

  it("refuses a non-object and file problems with their own codes", async () => {
    expect(codes(await run([]))).toContain("shape-invalid");
    const root = await toyRoot();
    expect(codes(await checkReport({ root }, deps()))).toEqual([
      "file-missing",
    ]);
    expect(
      codes(await checkReport({ root, file: "../r.json" }, deps())),
    ).toEqual(["file-path-invalid"]);
  });
});

describe("defense check-report, second review round", () => {
  const SECRET_KEY = `ghp_${"A".repeat(36)}\n\u001b[31m`;
  const SECRET_VALUE = "password=hunter2hunter2";
  const noEcho = (result: Parameters<typeof formatGate>[0]) => {
    for (const out of [JSON.stringify(result), formatGate(result)]) {
      expect(out).not.toContain("ghp_");
      expect(out).not.toContain("AAAA");
      expect(out).not.toContain("hunter2");
      expect(out).not.toContain("\u001b");
    }
  };

  it("names a secret-shaped key by position when its value is secret-shaped, at the top level", async () => {
    const report = validReport();
    report[SECRET_KEY] = SECRET_VALUE;
    const result = await run(report);
    expect(codes(result)).toContain("secret-shaped-string");
    noEcho(result);
  });

  it("names a secret-shaped key by position when its value is secret-shaped, nested", async () => {
    const report = validReport();
    report.final[SECRET_KEY] = SECRET_VALUE;
    report.findings[0].sweep[SECRET_KEY] = { inner: SECRET_VALUE };
    const result = await run(report);
    expect(codes(result)).toContain("secret-shaped-string");
    noEcho(result);
  });

  const scannerCase = (cmd: string, code: string | undefined) =>
    it(`${code ?? "accepts"}: ${cmd}`, async () => {
      const report = validReport();
      command(report, "cmd-scan").command = cmd;
      const got = codes(await run(report));
      if (code) expect(got).toContain(code);
      else expect(got).toEqual([]);
    });
  describe("a bare -- ends the options", () => {
    scannerCase("gitleaks detect -- --redact", "scanner-redaction-off");
    scannerCase(
      "trufflehog git file://. --redact -- --no-verification",
      "scanner-verification-on",
    );
    scannerCase(
      "trufflehog git file://. -- --no-verification --redact",
      "scanner-verification-on",
    );
  });
  describe("per-scanner required flags", () => {
    scannerCase("gitleaks detect --redact", undefined);
    scannerCase("gitleaks detect", "scanner-redaction-off");
    scannerCase(
      "trufflehog git file://. --no-verification --redact",
      undefined,
    );
    scannerCase("trufflehog git file://. --redact", "scanner-verification-on");
    scannerCase("detect-secrets scan --no-verify", undefined);
    scannerCase("detect-secrets scan", "scanner-verification-on");
    scannerCase("detect_secrets scan", "scanner-verification-on");
    scannerCase(
      "python3 -m detect_secrets scan --no-verify",
      "scanner-command-unsupported",
    );
    // trufflehog has no redaction flag, so none is required.
    scannerCase("trufflehog git file://. --no-verification", undefined);
    // gitleaks --redact means 100; a lower percentage shows part of the secret.
    scannerCase("gitleaks detect --redact=100", undefined);
    scannerCase("gitleaks detect --redact=20", "scanner-redaction-off");
    scannerCase("gitleaks detect --redact=99", "scanner-redaction-off");
    scannerCase("detect-secrets scan -n", undefined);
    scannerCase(
      "detect-secrets scan --no-verify --only-verified",
      "scanner-verification-on",
    );
    // secretlint masks by default; turning the mask off shows secrets.
    scannerCase("secretlint src/a.txt", undefined);
    scannerCase("secretlint --maskSecrets src/a.txt", undefined);
    scannerCase(
      "secretlint --no-maskSecrets src/a.txt",
      "scanner-redaction-off",
    );
    scannerCase(
      "secretlint --maskSecrets=false src/a.txt",
      "scanner-redaction-off",
    );
    scannerCase(
      "secretlint --no-mask-secrets src/a.txt",
      "scanner-redaction-off",
    );
    scannerCase("ggshield secret scan repo .", undefined);
    scannerCase(
      "ggshield secret scan repo . --show-secrets",
      "scanner-redaction-off",
    );
  });
  it("uses the real fixture command for gitleaks, which has no verification flag", () => {
    expect(command(validReport(), "cmd-scan").command).toBe(
      "gitleaks detect --redact",
    );
  });
  it.each(["true", 1, "yes", null])(
    "refuses a scanner field that is not a boolean: %j",
    async (value) => {
      const report = validReport();
      command(report, "cmd-probe").scanner = value;
      const result = await run(report);
      expect(codes(result)).toContain("shape-invalid");
      expect(result.reasons.map((r) => r.field)).toContain(
        "final.commands[0].scanner",
      );
    },
  );

  describe("counted clean rounds cover earlier verdict ids on the commit", () => {
    it("does not count clean rounds that drop a probe an earlier round reported", async () => {
      const report = validReport();
      for (const i of [1, 2])
        report.rounds[i].verdicts = [
          { id: "other", verdict: "NOT-VULNERABLE" },
        ];
      const result = await run(report);
      expect(codes(result)).toContain("clean-rounds-short");
      expect(result.summary).toMatchObject({ cleanStreak: 0 });
    });
    it("counts a clean round that covers everything seen before it", async () => {
      const report = validReport();
      report.rounds[2].verdicts.push({
        id: "extra",
        verdict: "NOT-VULNERABLE",
      });
      expect((await run(report)).summary).toMatchObject({ cleanStreak: 2 });
    });
    it("does not charge a round for ids from another commit", async () => {
      const report = validReport();
      report.rounds.unshift({
        id: "round-0",
        commit: COMMIT_B,
        status: "vulnerable",
        complete: true,
        receipt: rcpt(9),
        verdicts: [{ id: "old-probe", verdict: "VULNERABLE" }],
      });
      expect(codes(await run(report))).toEqual([]);
    });
  });

  describe("final.outputs", () => {
    const set = async (outputs: Json[]) => {
      const report = validReport();
      report.final.outputs = outputs;
      return codes(await run(report));
    };
    it("refuses an output for an unknown command", async () => {
      expect(await set([{ command: "nope", text: "x" }])).toContain(
        "output-command-unknown",
      );
    });
    it("refuses a second output for one command", async () => {
      const o = { command: "cmd-probe", text: "PROBE toy-idor NOT-VULNERABLE" };
      expect(await set([o, o])).toContain("output-duplicate");
    });
    it("refuses output text that contradicts the command's result line", async () => {
      expect(
        await set([
          { command: "cmd-probe", text: "PROBE toy-idor VULNERABLE" },
        ]),
      ).toContain("output-contradicts-result");
    });
    it("accepts output that agrees, and output with no PROBE line", async () => {
      expect(
        await set([
          { command: "cmd-probe", text: "PROBE toy-idor NOT-VULNERABLE" },
          { command: "cmd-scan", text: "no leaks" },
        ]),
      ).toEqual([]);
    });
  });
});
