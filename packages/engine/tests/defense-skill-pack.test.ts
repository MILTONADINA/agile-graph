import { describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checked } from "../src/util.js";

const ENGINE = fileURLToPath(new URL("../", import.meta.url));
const PACK = path.join(ENGINE, "skills", "self-attack-defense");
const CLI = path.join(ENGINE, "src", "cli.ts");
const read = (...parts: string[]) =>
  readFile(path.join(PACK, ...parts), "utf8");
const json = async (...parts: string[]) => JSON.parse(await read(...parts));

const TEMPLATES = [
  "matrix",
  "threat-model",
  "target-definition.example",
  "finding",
  "round-report",
  "admission-record",
  "detection",
  "incident-response",
  "stage-hardening",
  "advisory-intake",
  "crypto-inventory",
  "final-report",
];
const MINIMUM_ROWS = [
  "public site",
  "browser app",
  "web session",
  "signed-in API",
  "public and pre-sign-in routes",
  "machine callbacks and webhooks",
  "database and platform services reachable around the backend",
  "native apps",
  "offline data on devices",
  "file upload, download, export and import",
  "outbound email and messages",
  "identity lifecycle",
  "authorization and privileged roles",
  "money flows",
  "background jobs",
  "third-party code and services",
  "domains, DNS, TLS and CDN",
  "cloud and app-store accounts",
  "build and release chain",
  "development machine and AI agents",
  "secrets and signing keys",
  "logs, monitoring and backups",
  "self-hosted deployment",
  "people",
  "privacy requests",
  "availability and cost",
  "errors, search and audit endpoints",
];

describe("the self-attack defense skill pack", () => {
  it("is listed in the package's files and every template exists", async () => {
    const manifest = JSON.parse(
      await readFile(path.join(ENGINE, "package.json"), "utf8"),
    );
    expect(manifest.files).toContain("skills/self-attack-defense");
    const templates = await readdir(path.join(PACK, "templates"));
    expect(templates.sort()).toEqual(TEMPLATES.map((n) => `${n}.json`).sort());
    for (const name of TEMPLATES) await json("templates", `${name}.json`);
  });

  it("defines seven roles and phases A to H, naming the validator of each", async () => {
    const skill = await read("SKILL.md");
    for (const role of [
      "Security lead",
      "Red operator",
      "Blue engineer",
      "Verifier",
      "Network and cloud reviewer",
      "Supply-chain reviewer",
      "Incident lead",
    ])
      expect(skill).toContain(`| ${role}`);
    for (const phase of "ABCDEFGH")
      expect(skill).toMatch(
        new RegExp(`^\\| ${phase} +\\|.*defense check-`, "m"),
      );
    for (const rule of [
      "revert-fail / restore-pass",
      "loopback-only",
      "Agents never",
      "Never touch a host outside",
      "consecutive clean rounds",
    ])
      expect(skill).toContain(rule);
    for (const template of TEMPLATES)
      expect(skill).toContain(`${template}.json`);
  });

  it("ships the matrix with every minimum row, the columns and no row covered", async () => {
    const matrix = await json("templates", "matrix.json");
    expect(matrix.columns).toEqual([
      "threats",
      "controlToday",
      "evidence",
      "missingItem",
      "stage",
      "lastTestDate",
    ]);
    expect(matrix.rows.map((r: { surface: string }) => r.surface)).toEqual(
      MINIMUM_ROWS,
    );
    for (const row of matrix.rows) {
      expect(row.covered).toBe(false);
      expect(row.evidence).toBeNull();
      expect(row.missingItem).not.toBe("");
    }
  });

  it("keeps the catalogue data-only: not reviewed, owner installs, empty provenance, no commands", async () => {
    const catalogue = await json("tools.json");
    expect(catalogue.tools.length).toBeGreaterThanOrEqual(20);
    const ids = new Set<string>();
    for (const tool of catalogue.tools) {
      expect(Object.keys(tool).sort()).toEqual(
        [
          "id",
          "installBy",
          "intendedRole",
          "licence",
          "name",
          "namedBy",
          "note",
          "provenance",
          "purpose",
          "reviewStatus",
          "sourceRepository",
          "status",
        ].sort(),
      );
      expect(ids.has(tool.id)).toBe(false);
      ids.add(tool.id);
      expect(tool).toMatchObject({
        status: "candidate",
        reviewStatus: "not reviewed",
        installBy: "owner",
      });
      expect(["owner", "lead"]).toContain(tool.namedBy);
      if (tool.sourceRepository !== "to confirm")
        expect(tool.sourceRepository).toMatch(
          /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/,
        );
      expect(tool.licence).not.toBe("");
      expect(Object.values(tool.provenance).filter((v) => v !== null)).toEqual([
        [],
      ]);
    }
  });

  it("lists every tool the owner named", async () => {
    const catalogue = await json("tools.json");
    const owner = catalogue.tools
      .filter((t: { namedBy: string }) => t.namedBy === "owner")
      .map((t: { id: string }) => t.id)
      .sort();
    expect(owner).toEqual(
      ["artex", "artex-global", "decepticon", "infisical", "strix"].sort(),
    );
  });

  it("holds no command an agent could run to fetch or start a tool", async () => {
    const forbidden =
      /\b(curl|wget|git clone|npm (i|install)|npx|pip3? install|brew install|docker (pull|run)|go install|sudo|eval)\b|\|\s*(ba|z)?sh\b/i;
    const files = [
      "SKILL.md",
      "tools.json",
      ...TEMPLATES.map((n) => `templates/${n}.json`),
    ];
    for (const file of files)
      expect(await read(file), file).not.toMatch(forbidden);
  });

  it("blocks the attack loop until the planned gates exist and offers no manual escape", async () => {
    const skill = await read("SKILL.md");
    expect(skill).toMatch(
      /must not start\s+until those commands exist and pass/,
    );
    expect(skill).toMatch(/stop and record\s+"blocked"/);
    expect(skill).toMatch(/never proceed/);
    expect(skill).not.toMatch(/by hand|manually and record|do the step/i);
  });

  it("claims no review in any catalogue name or note while the review status is not reviewed", async () => {
    const catalogue = await json("tools.json");
    for (const tool of catalogue.tools) {
      expect(tool.reviewStatus).toBe("not reviewed");
      expect(`${tool.name} ${tool.purpose}`, tool.id).not.toMatch(
        /\breviewed\b/i,
      );
      expect(tool.note ?? "", tool.id).not.toMatch(
        /\b(has been|was|is|already) (reviewed|vetted|admitted)\b/i,
      );
    }
  });

  it("carries the generic hardening items in each stage, all unchecked", async () => {
    const hardening = await json("templates", "stage-hardening.json");
    expect(Object.keys(hardening.stages).sort()).toEqual(
      ["at hosting", "at launch", "now"].sort(),
    );
    const ids: string[] = [];
    for (const [stage, items] of Object.entries(hardening.stages) as [
      string,
      { id: string; description: string; done: boolean; evidence: unknown }[],
    ][]) {
      expect(items.length, stage).toBeGreaterThan(5);
      for (const item of items) {
        expect(item.description.length, item.id).toBeGreaterThan(20);
        expect(item.done).toBe(false);
        expect(item.evidence).toBeNull();
        ids.push(item.id);
      }
    }
    expect(new Set(ids).size).toBe(38);
    for (const anchor of ["H01", "H07", "H12", "H17"]) {
      expect(ids, anchor).toContain(anchor);
    }
  });

  it("populates the advisory worked example from the advisory, mapped to matrix rows, with no indicators", async () => {
    const intake = await json("templates", "advisory-intake.json");
    const matrix = await json("templates", "matrix.json");
    const rowIds = matrix.rows.map((r: { id: string }) => r.id);
    expect(intake.points.length).toBeGreaterThanOrEqual(20);
    for (const p of intake.points) {
      expect(p.point.length).toBeGreaterThan(20);
      expect(rowIds).toContain(p.matrixRow);
      expect(["control today", "gap", "open item"]).toContain(p.mapsTo);
    }
    expect(JSON.stringify(intake)).not.toMatch(
      /\b\d{1,3}(\.\d{1,3}){3}\b|\[\.\]|\bT1\d{3}\b|https?:\/\/|[0-9a-f]{32,}/i,
    );
  });

  it("passes the example target definition through `defense check-target`", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "graph-skill-pack-"));
    const data = await mkdtemp(path.join(tmpdir(), "graph-skill-pack-data-"));
    try {
      await checked("git", ["init", "-q"], { cwd: root });
      const run = (...args: string[]) =>
        new Promise<{ code: number; stdout: string }>((resolve) =>
          execFile(
            process.execPath,
            ["--import", "tsx", CLI, "-C", root, ...args],
            {
              cwd: ENGINE,
              env: { ...process.env, GRAPH_ENGINE_DATA_DIR: data, CI: "" },
              timeout: 60_000,
            },
            (error, stdout) =>
              resolve({
                code: error
                  ? Number((error as { code?: number }).code ?? 1)
                  : 0,
                stdout,
              }),
          ),
        );
      await run("init");
      const day = (offset: number) =>
        new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
      const definition = await json(
        "templates",
        "target-definition.example.json",
      );
      // The template's dates are examples; the project's own declaration sets
      // the real ones.
      definition.authorization.authorizedOn = day(-1);
      definition.authorization.expiresOn = day(30);
      const config = JSON.parse(
        await readFile(path.join(root, ".graph/project.json"), "utf8"),
      );
      config.security = {
        liveTargets: [
          {
            id: definition.targetId,
            image: `toy/shop@sha256:${"a".repeat(64)}`,
            port: 3000,
            authorizedBy: definition.authorization.authorizedBy,
            authorizedOn: definition.authorization.authorizedOn,
            note: "synthetic toy project",
          },
        ],
      };
      await writeFile(
        path.join(root, ".graph/project.json"),
        JSON.stringify(config),
      );
      await mkdir(path.join(root, "tests/fixtures/toy-data"), {
        recursive: true,
      });
      await mkdir(path.join(root, ".graph/defense/targets"), {
        recursive: true,
      });
      await writeFile(
        path.join(root, ".graph/defense/targets/toy-shop.json"),
        JSON.stringify(definition),
      );
      const result = await run("defense", "check-target", "toy-shop", "--json");
      expect(JSON.parse(result.stdout)).toMatchObject({
        decision: "definition-acceptable",
        reasons: [],
      });
      expect(result.code).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(data, { recursive: true, force: true });
    }
  }, 120_000);
});
