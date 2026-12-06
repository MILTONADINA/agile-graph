import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  cleanup,
  clone,
  rcpt,
  receiptFiles,
  toyRoot,
  validMatrix,
  validReport,
  writeFiles,
} from "./defense-gate-fixtures.js";

afterEach(cleanup);
const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const cwd = fileURLToPath(new URL("../", import.meta.url));
const MATRIX = ".graph/defense/matrix.json";
const REPORT = ".graph/defense/report.json";
const RATCHET = ".graph/defense/ratchet.json";

const run = (root: string, ...args: string[]) =>
  new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
    execFile(
      process.execPath,
      ["--import", "tsx", CLI, "-C", root, ...args],
      {
        cwd,
        env: {
          ...process.env,
          GRAPH_ENGINE_DATA_DIR: `${root}/.data`,
          CI: "",
          GRAPH_ENGINE_NO_FEEDBACK: "",
        },
        timeout: 60_000,
      },
      (error, stdout, stderr) =>
        resolve({
          code: error ? Number((error as { code?: number }).code ?? 1) : 0,
          stdout,
          stderr,
        }),
    ),
  );
const git = (root: string, ...args: string[]) =>
  execFileSync(
    "git",
    [
      "-C",
      root,
      "-c",
      "user.email=t@example.test",
      "-c",
      "user.name=Toy",
      ...args,
    ],
    { stdio: "pipe" },
  );

describe("graph-engine defense check-matrix, check-report and check-ratchet", () => {
  it("check-ratchet: exit 2 when Git cannot start", async () => {
    const root = await toyRoot();
    vi.stubEnv("PATH", `${root}/no-such-git`);
    try {
      const result = await run(root, "defense", "check-ratchet", "--json");
      expect(result.code).toBe(2);
      expect(JSON.parse(result.stdout).reasons).toEqual([
        expect.objectContaining({ code: "internal-error" }),
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  }, 120_000);

  it("check-matrix: exit 0 and JSON when accepted, exit 1 and a named code when refused", async () => {
    const bad = validMatrix();
    bad.rows.pop();
    const root = await toyRoot({
      ...receiptFiles(validMatrix()),
      [MATRIX]: validMatrix(),
      "other.json": bad,
    });
    const ok = await run(root, "defense", "check-matrix", "--json");
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({
      schemaVersion: 1,
      command: "defense check-matrix",
      decision: "accepted",
      reasons: [],
      evidence: "unverified",
    });
    expect((await run(root, "defense", "check-matrix")).stdout).toContain(
      "accepted: defense check-matrix",
    );
    const refused = await run(
      root,
      "defense",
      "check-matrix",
      "--file",
      "other.json",
      "--json",
    );
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout).reasons[0]).toMatchObject({
      code: "row-missing",
      field: "rows",
    });
    const text = await run(
      root,
      "defense",
      "check-matrix",
      "--file",
      "other.json",
    );
    expect(text.code).toBe(1);
    expect(text.stdout).toContain("row-missing (rows)");
  }, 120_000);

  it("check-matrix: a missing file is a refusal, a path outside the project too", async () => {
    const root = await toyRoot();
    expect(
      JSON.parse((await run(root, "defense", "check-matrix", "--json")).stdout)
        .reasons[0].code,
    ).toBe("file-missing");
    const outside = await run(
      root,
      "defense",
      "check-matrix",
      "--file",
      "../x.json",
      "--json",
    );
    expect(outside.code).toBe(1);
    expect(JSON.parse(outside.stdout).reasons[0].code).toBe(
      "file-path-invalid",
    );
  }, 120_000);

  it("check-report: exit 0, then exit 1 for a hand-written receipt", async () => {
    const forged = validReport();
    forged.findings[0].proof.receipt = rcpt(999);
    const root = await toyRoot({
      ...receiptFiles(validReport(), "trusted-receipts"),
      [REPORT]: validReport(),
      "forged.json": forged,
    });
    const ok = await run(
      root,
      "defense",
      "check-report",
      "--receipts",
      "trusted-receipts",
      "--json",
    );
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({
      command: "defense check-report",
      accepted: true,
      receipts: "verified",
    });
    const refused = await run(
      root,
      "defense",
      "check-report",
      "--file",
      "forged.json",
      "--receipts",
      "trusted-receipts",
      "--json",
    );
    expect(refused.code).toBe(1);
    expect(JSON.parse(refused.stdout).reasons[0]).toMatchObject({
      code: "receipt-missing",
    });
  }, 120_000);

  it("check-ratchet: exit 0 on an unchanged tree, exit 1 when a closed finding is reopened", async () => {
    const root = await toyRoot({
      [MATRIX]: validMatrix(),
      [REPORT]: validReport(),
      [RATCHET]: { schemaVersion: 1, protected: [] },
    });
    git(root, "init", "-q", "-b", "main");
    git(root, "add", "-A");
    git(root, "commit", "-q", "-m", "base");
    git(root, "checkout", "-q", "-b", "work");
    const ok = await run(root, "defense", "check-ratchet", "--json");
    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout)).toMatchObject({
      command: "defense check-ratchet",
      accepted: true,
    });
    const worse = clone(validReport());
    worse.findings[0].status = "open";
    await writeFiles(root, { [REPORT]: worse });
    const refused = await run(root, "defense", "check-ratchet", "--json");
    expect(refused.code).toBe(1);
    expect(
      JSON.parse(refused.stdout).reasons.map((r: { code: string }) => r.code),
    ).toContain("finding-reopened");
    expect(
      (await run(root, "defense", "check-ratchet", "--base", "nope", "--json"))
        .code,
    ).toBe(1);
    expect(
      JSON.parse(
        (await run(root, "defense", "check-ratchet", "--base", "-x", "--json"))
          .stdout,
      ).reasons[0].code,
    ).toBe("base-ref-invalid");
  }, 120_000);
});
