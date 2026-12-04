import { afterEach, describe, expect, it } from "vitest";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  assertProjectConfig,
  assertProjectPolicy,
  DEFAULT_POLICY,
  type ProjectConfig,
  type ProjectPolicy,
} from "@agile-graph/contracts";
import { applyProposal } from "../src/execution/workspace.js";
import { manifestExecutionChanged } from "../src/execution/manifest-execution.js";
import {
  automationPathRefusal,
  DEFAULT_AUTOMATION_PATHS,
  foldPathText,
  isAllowedPath,
  normalizePatchPath,
} from "../src/policy.js";
import {
  AGENT_SETTINGS_ENTRIES,
  AUTO_RUN_CONFIG_ENTRIES,
  INSTRUCTION_FILE_ENTRIES,
  isAgentConfig,
  MCP_CONFIG_ENTRIES,
} from "../src/security/files.js";
import { proposalSchema } from "../src/workers/api.js";
import { hash } from "../src/util.js";

const REFUSED = /Automation path needs approval/;
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function workspace(files: Record<string, string> = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "graph-automation-"));
  directories.push(root);
  for (const [name, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await writeFile(path.join(root, name), content);
  }
  return root;
}
/** Every file below the root with its content, links named by target. */
async function snapshot(root: string, dir = ""): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(path.join(root, dir), {
    withFileTypes: true,
  })) {
    const relative = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(`${relative}/`);
      out.push(...(await snapshot(root, relative)));
    } else if (entry.isSymbolicLink()) out.push(`${relative} -> link`);
    else
      out.push(
        `${relative} = ${await readFile(path.join(root, relative), "utf8")}`,
      );
  }
  return out.sort();
}
const policyWith = (
  workerEditableAutomationPaths?: string[],
): ProjectPolicy => ({
  ...structuredClone(DEFAULT_POLICY),
  ...(workerEditableAutomationPaths ? { workerEditableAutomationPaths } : {}),
});
const create = (file: string) => ({
  path: file,
  before: null,
  after: "echo toy\n",
});
const apply = (
  root: string,
  changes: { path: string; before: string | null; after: string }[],
  policy: ProjectPolicy = policyWith(),
) => applyProposal(root, { summary: "toy", requests: [], changes }, policy);
async function refusedUnchanged(
  files: Record<string, string>,
  changes: { path: string; before: string | null; after: string }[],
  message: RegExp = REFUSED,
  policy?: ProjectPolicy,
) {
  const root = await workspace(files);
  const before = await snapshot(root);
  await expect(apply(root, changes, policy)).rejects.toThrow(message);
  expect(await snapshot(root)).toEqual(before);
}

/** A concrete file for a default pattern, at the root and one level down. */
const example = (pattern: string) =>
  pattern.endsWith("/**") ? `${pattern.slice(0, -3)}/toy.txt` : pattern;

describe("the default automation list", () => {
  it("names every path of the story, with a depth for each", () => {
    expect(
      DEFAULT_AUTOMATION_PATHS.map((entry) => entry.pattern).sort(),
    ).toEqual(
      [
        ".githooks/**",
        ".husky/**",
        ".git-hooks/**",
        ".github/workflows/**",
        ".github/actions/**",
        ".gitlab-ci.yml",
        ".circleci/**",
        "azure-pipelines.yml",
        "Jenkinsfile",
        ".claude/**",
        ".codex/**",
        ".cursor/**",
        ".cursorrules",
        ".windsurf/**",
        ".windsurfrules",
        ".clinerules",
        ".clinerules/**",
        ".devin/**",
        ".gemini/**",
        ".github/copilot-instructions.md",
        ".mcp.json",
        "AGENTS.md",
        "CLAUDE.md",
        "CLAUDE.local.md",
        "GEMINI.md",
        "AGENTS.*.md",
        "CLAUDE.*.md",
        "GEMINI.*.md",
        "SKILL.md",
        ".github/instructions/**",
        ".github/prompts/**",
        ".aider*",
        ".continue/**",
        ".roo/**",
        ".kiro/**",
        ".junie/**",
        ".amazonq/**",
        ".zed/**",
        "opencode.json",
        "opencode.jsonc",
        ".vscode/mcp.json",
        ".vscode/tasks.json",
        ".vscode/settings.json",
        ".vscode/launch.json",
        ".devcontainer/**",
        ".devcontainer.json",
        ".gitmodules",
        ".gitattributes",
        ".npmrc",
        ".yarnrc",
        ".yarnrc.yml",
        ".pnpmfile.cjs",
        ".envrc",
        ".pre-commit-config.yaml",
        "lefthook.yml",
        "lefthook.yaml",
        ".lefthook.yml",
        ".lefthook.yaml",
        "lefthook-local.yml",
        "lefthook-local.yaml",
        ".lefthook/**",
        ".lefthook-local/**",
        ".yarn/releases/**",
        ".yarn/plugins/**",
        "AGENT.md",
        ".rules",
        ".github/agents/**",
        ".opencode/**",
      ].sort(),
    );
    for (const entry of DEFAULT_AUTOMATION_PATHS)
      expect(["root", "any"]).toContain(entry.depth);
  });
});

it("every default automation path is refused when a patch creates it", async () => {
  for (const { pattern } of DEFAULT_AUTOMATION_PATHS)
    await refusedUnchanged({ "README.md": "toy\n" }, [
      create(example(pattern)),
    ]);
});
it("every default automation path is refused when a patch changes it", async () => {
  for (const { pattern } of DEFAULT_AUTOMATION_PATHS) {
    const file = example(pattern);
    await refusedUnchanged({ [file]: "original line\n" }, [
      { path: file, before: "original line", after: "echo toy" },
    ]);
  }
});
it("every default automation path is refused in another letter case", async () => {
  for (const { pattern } of DEFAULT_AUTOMATION_PATHS) {
    const file = example(pattern);
    await refusedUnchanged({}, [create(file.toUpperCase())]);
    await refusedUnchanged({}, [create(file.toLowerCase())]);
  }
});
it("every default automation path is also refused in a subdirectory when its depth is any", async () => {
  for (const { pattern, depth } of DEFAULT_AUTOMATION_PATHS)
    if (depth === "any")
      await refusedUnchanged({}, [create(`pkg/sub/${example(pattern)}`)]);
});
it("every default automation path applies only at the repository root when its depth is root", async () => {
  for (const { pattern, depth } of DEFAULT_AUTOMATION_PATHS)
    if (depth === "root") {
      const nested = `pkg/sub/${example(pattern)}`;
      const root = await workspace();
      await apply(root, [create(nested)]);
      expect(await readFile(path.join(root, nested), "utf8")).toBe(
        "echo toy\n",
      );
    }
});

describe("spelling and normalisation", () => {
  const spellings = [
    ".GitHub/workflows/x.yml",
    ".GITHUB/WORKFLOWS/x.yml",
    "agents.md",
    "Claude.MD",
    "docs/agents.md",
    "a/b/.Husky/pre-commit",
    "./.githooks/pre-push",
    "src/../.githooks/pre-push",
    "x/./../.githooks/pre-push",
    ".githooks//pre-push",
    ".githooks\\pre-push",
    ".github\\workflows\\x.yml",
    "src\\..\\AGENTS.md",
    ".githooks/pre-push.",
    ".githooks/pre-push ",
    ".githooks/pre-push. .",
    "AGENTS.md.",
    "AGENTS.md ",
    ".githooks./pre-push",
    "AGENTS.md::$DATA",
    "AGENTS.md:stream",
    ".githooks/pre-push\0.txt",
    "AGENTS.md\0x",
    ".githooks\0/pre-push",
    "AG\0ENTS.md",
  ];
  it("refuses every alternative spelling of a listed path and writes nothing", async () => {
    for (const spelling of spellings)
      await refusedUnchanged({ "README.md": "toy\n" }, [create(spelling)]);
  });

  it("normalises a path the way a file system resolves it", () => {
    expect(normalizePatchPath("./a//b/../c/.")).toBe("a/c");
    expect(normalizePatchPath("a\\b\\..\\c")).toBe("a/c");
    expect(normalizePatchPath("AGENTS.md. ")).toBe("AGENTS.md");
    expect(normalizePatchPath("AGENTS.md::$DATA")).toBe("AGENTS.md");
    expect(normalizePatchPath("a/b\0c")).toBe("a/b");
    expect(normalizePatchPath("../../x")).toBe("x");
  });

  it("applies case-insensitively and with backslashes as on Windows", () => {
    const policy = policyWith();
    for (const windows of [
      ".GitHub\\Workflows\\CI.yml",
      "Docs\\Agents.MD",
      "PKG\\.VSCODE\\Tasks.JSON",
    ])
      expect(automationPathRefusal(windows, policy)).toMatch(REFUSED);
    expect(automationPathRefusal("src\\index.ts", policy)).toBeUndefined();
  });

  it("names the path and the setting that would allow it", () => {
    const message = automationPathRefusal(".githooks/pre-push", policyWith());
    expect(message).toContain(".githooks/pre-push");
    expect(message).toContain("policy.workerEditableAutomationPaths");
  });
});

describe("patch forms", () => {
  it("refuses a rename into an automation path (a creation there) and keeps the source", async () => {
    await refusedUnchanged({ "scripts/pre-push.sh": "echo toy\n" }, [
      create(".githooks/pre-push"),
    ]);
  });
  it("refuses a copy into an automation path", async () => {
    await refusedUnchanged({ "docs/guide.md": "toy\n" }, [
      { path: ".claude/agents/guide.md", before: null, after: "toy\n" },
    ]);
  });
  it("refuses a deletion of an automation file, whether it empties the file or not", async () => {
    await refusedUnchanged({ "AGENTS.md": "toy rules\n" }, [
      { path: "AGENTS.md", before: "toy rules\n", after: "" },
    ]);
    await refusedUnchanged({ "AGENTS.md": "toy rules\n" }, [
      { path: "AGENTS.md", before: "toy rules", after: "" },
    ]);
  });
  it("refuses a patch whose second change is an automation path and writes neither", async () => {
    const root = await workspace({ "README.md": "toy\n" });
    const before = await snapshot(root);
    await expect(
      apply(root, [create("src/ok.ts"), create(".husky/pre-commit")]),
    ).rejects.toThrow(REFUSED);
    expect(await snapshot(root)).toEqual(before);
  });
  it("cannot express a symlink, a mode change or a typed entry", () => {
    for (const extra of [
      { mode: "100755" },
      { type: "symlink", target: ".githooks/pre-push" },
      { rename: ".githooks/pre-push" },
    ])
      expect(() =>
        proposalSchema.parse({
          summary: "toy",
          requests: [],
          changes: [{ path: "x", before: null, after: "y", ...extra }],
        }),
      ).toThrow();
  });
  it("refuses a change through an existing symlink named for, or pointing at, an automation path", async () => {
    const root = await workspace({
      ".githooks/pre-push": "original\n",
      "docs/real.md": "toy\n",
    });
    await symlink(".githooks/pre-push", path.join(root, "notes.md"));
    await symlink("docs/real.md", path.join(root, "AGENTS.md"));
    await symlink(".githooks", path.join(root, "linked"));
    const before = await snapshot(root);
    for (const change of [
      { path: "notes.md", before: "original", after: "echo toy" },
      { path: "AGENTS.md", before: "toy", after: "echo toy" },
      { path: "linked/pre-push", before: "original", after: "echo toy" },
    ])
      await expect(apply(root, [change])).rejects.toThrow();
    expect(await snapshot(root)).toEqual(before);
    expect(await readFile(path.join(root, ".githooks/pre-push"), "utf8")).toBe(
      "original\n",
    );
    expect(await readFile(path.join(root, "docs/real.md"), "utf8")).toBe(
      "toy\n",
    );
  });
});

describe("worker-editable automation paths (opt-in)", () => {
  it("allows a listed path and only that path", async () => {
    const policy = policyWith([".githooks/pre-push", "agents.md"]);
    const root = await workspace();
    await apply(
      root,
      [create(".githooks/pre-push"), create("AGENTS.md")],
      policy,
    );
    expect(await readFile(path.join(root, ".githooks/pre-push"), "utf8")).toBe(
      "echo toy\n",
    );
    await refusedUnchanged(
      {},
      [create(".githooks/pre-commit")],
      REFUSED,
      policy,
    );
    await refusedUnchanged({}, [create("docs/AGENTS.md")], REFUSED, policy);
  });
  it("allows a path under a listed glob", async () => {
    const policy = policyWith([".github/workflows/*.yml"]);
    const root = await workspace();
    await apply(root, [create(".github/workflows/ci.yml")], policy);
    await refusedUnchanged(
      {},
      [create(".github/workflows/sub/x.yml")],
      REFUSED,
      policy,
    );
    await refusedUnchanged(
      {},
      [create(".github/actions/a.yml")],
      REFUSED,
      policy,
    );
  });
  it("leaves ordinary paths to the usual rules", async () => {
    const root = await workspace();
    await apply(root, [create("src/a.ts")], policyWith([".githooks/**"]));
  });
  it("cannot re-allow .graph, .git or node_modules, even in a policy that skipped validation", async () => {
    const policy = policyWith([
      ".graph/project.json",
      ".git/hooks/x",
      "node_modules/x/index.js",
      "**",
    ]);
    for (const file of [
      ".graph/project.json",
      ".git/hooks/x",
      "node_modules/x/index.js",
    ])
      await refusedUnchanged(
        {},
        [create(file)],
        /outside allowed project scope/,
        policy,
      );
  });
  it("is a validation error to list .graph, .git or node_modules", () => {
    const config = (entries: string[]): ProjectConfig => ({
      version: "1.0.0",
      projectId: "toyproject",
      name: "Toy project",
      policy: policyWith(entries),
      verification: [],
    });
    for (const entry of [
      ".graph/project.json",
      ".git/hooks/x",
      "sub/.GIT/hooks/x",
      "node_modules/**",
    ])
      expect(() => assertProjectConfig(config([entry]))).toThrow(
        /never change|a worker may never/,
      );
    expect(() =>
      assertProjectConfig(config([".githooks/pre-push"])),
    ).not.toThrow();
  });
  it("is bounded: at most 50 entries of at most 200 characters", () => {
    const fifty = Array.from({ length: 50 }, (_, i) => `.githooks/h${i}`);
    expect(() => assertProjectPolicy(policyWith(fifty))).not.toThrow();
    expect(() =>
      assertProjectPolicy(policyWith([...fifty, ".githooks/extra"])),
    ).toThrow(/workerEditableAutomationPaths/);
    expect(() =>
      assertProjectPolicy(policyWith([`.githooks/${"a".repeat(190)}`])),
    ).not.toThrow(); // 200 characters
    expect(() =>
      assertProjectPolicy(policyWith([`.githooks/${"a".repeat(191)}`])),
    ).toThrow(/workerEditableAutomationPaths/);
    expect(() => assertProjectPolicy(policyWith([""]))).toThrow();
    expect(() => assertProjectPolicy(policyWith([".a", ".a"]))).toThrow();
  });
  it("refuses entries that could invert or escape the match", () => {
    for (const entry of [
      "!AGENTS.md",
      "/AGENTS.md",
      "../AGENTS.md",
      "a\\b",
      "C:x",
    ])
      expect(() => assertProjectPolicy(policyWith([entry]))).toThrow();
  });
});

describe("policy hash", () => {
  it("is unchanged for a policy that does not set the field", () => {
    // Recorded from the default policy before the field existed.
    expect(hash(DEFAULT_POLICY)).toBe(
      "ee602f1d8de2d570be8977c5c497b7ea0134cbbc8b81983ca4fde81ba25bb25f",
    );
    expect(hash(policyWith())).toBe(hash(DEFAULT_POLICY));
    expect(DEFAULT_POLICY).not.toHaveProperty("workerEditableAutomationPaths");
    expect(hash(policyWith([".githooks/pre-push"]))).not.toBe(
      hash(DEFAULT_POLICY),
    );
  });
});

describe("ordinary paths", () => {
  it("still apply to source, tests and near-miss names", async () => {
    const root = await workspace();
    const files = [
      "src/index.ts",
      "tests/index.test.ts",
      "docs/agents-guide.md",
      "AGENTS.md.bak",
      "notes/CLAUDE.md.txt",
      ".github/ISSUE_TEMPLATE/bug.md",
      ".vscode/extensions.json",
      "pkg/.github/workflows/x.yml",
      "pkg/lefthook.yml",
      "githooks/pre-push",
    ];
    await apply(root, files.map(create));
    for (const file of files)
      expect(await readFile(path.join(root, file), "utf8")).toBe("echo toy\n");
    for (const file of files)
      expect(automationPathRefusal(file, policyWith())).toBeUndefined();
  });
});

describe("package manifest review flag", () => {
  const manifest = (extra: Record<string, unknown>) =>
    JSON.stringify({ name: "toy", version: "1.0.0", ...extra });
  const base = manifest({ scripts: { test: "vitest run" } });
  it("flags a change to scripts, lifecycle scripts and bin", () => {
    for (const after of [
      manifest({ scripts: { test: "vitest run", build: "tsc" } }),
      manifest({ scripts: { test: "vitest run", postinstall: "node a.js" } }),
      manifest({ scripts: { test: "vitest run", prepare: "node a.js" } }),
      manifest({ scripts: { test: "vitest run", preinstall: "node a.js" } }),
      manifest({ scripts: { test: "vitest run", install: "node a.js" } }),
      manifest({ scripts: { test: "vitest run" }, bin: { toy: "cli.js" } }),
      manifest({ scripts: { test: "vitest run" }, bin: "cli.js" }),
      manifest({}),
      "{ not json",
    ])
      expect(manifestExecutionChanged(base, after)).toBe(true);
    expect(manifestExecutionChanged(null, manifest({ bin: "cli.js" }))).toBe(
      true,
    );
    expect(manifestExecutionChanged(base, null)).toBe(true);
  });
  it("does not flag a change that leaves what runs alone", () => {
    expect(
      manifestExecutionChanged(
        base,
        manifest({ version: "1.0.1", scripts: { test: "vitest run" } }),
      ),
    ).toBe(false);
    expect(manifestExecutionChanged(null, manifest({ version: "1.0.0" }))).toBe(
      false,
    );
    expect(manifestExecutionChanged(base, base)).toBe(false);
  });
});

describe("folding the way a case-insensitive file system does", () => {
  const spellings = [
    "AGENTſ.md",
    "docs/AGENTſ.md",
    "ſKILL.md",
    ".huſky/pre-commit",
    ".vscode/taſks.json",
    ".github/workflows/ci.ymL",
    "AGENTS.md",
    "ＡＧＥＮＴＳ.md",
  ];
  it("refuses creating and modifying long-s, Kelvin and ligature spellings and leaves the workspace unchanged", async () => {
    for (const file of spellings) {
      await refusedUnchanged({ "README.md": "toy\n" }, [create(file)]);
      await refusedUnchanged({ [file]: "original line\n" }, [
        { path: file, before: "original line", after: "echo toy" },
      ]);
    }
    expect(foldPathText("\uFB05\uFB06\u017F\u212A")).toBe("ststsk");
    for (const file of [".gitattributeſ", ".\u212Airo/a", ".huſky/\uFB06"])
      expect(automationPathRefusal(file, policyWith())).toMatch(REFUSED);
  });
  it("refuses a protected-directory spelling with a long s", async () => {
    await refusedUnchanged(
      { "README.md": "toy\n" },
      [create("node_moduleſ/x/index.js")],
      /outside allowed project scope/,
    );
    expect(isAllowedPath("node_moduleſ/x", policyWith())).toBe(false);
    expect(isAllowedPath(".GIT/x", policyWith())).toBe(false);
    expect(isAllowedPath("src/ok.ts", policyWith())).toBe(true);
  });
  it("refuses a case alias of a directory that exists on disk, by name", async () => {
    const root = await workspace({ ".husky/pre-commit": "echo one\n" });
    const before = await snapshot(root);
    await expect(
      apply(root, [
        { path: ".HUSKY/pre-commit", before: "echo one", after: "echo two" },
      ]),
    ).rejects.toThrow(REFUSED);
    expect(await snapshot(root)).toEqual(before);
  });
});

describe("agent instruction and configuration files", () => {
  // One sample for every alternative of the scanner's own file matchers
  // (src/security/files.ts), at the root and in a subdirectory.
  const recognised = [
    ".claude/settings.json",
    ".claude/settings.local.json",
    ".mcp.json",
    ".cursor/mcp.json",
    ".vscode/mcp.json",
    ".vscode/settings.json",
    ".gemini/settings.json",
    ".codex/config.toml",
    ".roo/mcp.json",
    "opencode.json",
    "opencode.jsonc",
    ".zed/settings.json",
    "AGENTS.md",
    "AGENTS.override.md",
    "CLAUDE.md",
    "CLAUDE.local.md",
    "GEMINI.md",
    "SKILL.md",
    ".cursorrules",
    ".windsurfrules",
    ".github/copilot-instructions.md",
    ".cursor/rules/style.mdc",
    ".claude/agents/reviewer.md",
    ".claude/commands/ship.md",
    ".github/instructions/ts.instructions.md",
    ".github/prompts/plan.prompt.md",
    ".windsurf/rules/style.md",
    ".clinerules",
    ".clinerules/style.md",
    ".roo/rules/style.md",
    ".roo/rules-code/style.md",
    ".vscode/tasks.json",
    ".vscode/launch.json",
  ];
  it("protects a sample of every alternative the security scanner itself lists, at any depth", () => {
    const entries = [
      ...AGENT_SETTINGS_ENTRIES,
      ...MCP_CONFIG_ENTRIES,
      ...INSTRUCTION_FILE_ENTRIES,
      ...AUTO_RUN_CONFIG_ENTRIES,
    ];
    expect(entries.length).toBeGreaterThan(0);
    for (const { sample } of entries)
      for (const name of [sample, `pkg/sub/${sample}`]) {
        expect(isAgentConfig(name), `${name} is recognised`).toBe(true);
        expect(
          automationPathRefusal(name, policyWith()),
          `${name} is protected`,
        ).toMatch(REFUSED);
      }
  });
  it("protects every file the security scanner recognises as agent configuration", () => {
    for (const file of recognised) {
      for (const name of [file, `pkg/sub/${file}`]) {
        expect(isAgentConfig(name), `${name} is recognised`).toBe(true);
        expect(
          automationPathRefusal(name, policyWith()),
          `${name} is protected`,
        ).toMatch(REFUSED);
      }
    }
  });
  it("protects the override, variant and tool-specific instruction files at any depth and case", async () => {
    for (const file of [
      "AGENTS.override.md",
      "docs/agents.OVERRIDE.md",
      "AGENTS.team.md",
      "CLAUDE.team.md",
      "GEMINI.local.md",
      ".github/instructions/ts.instructions.md",
      "pkg/.github/prompts/x.prompt.md",
      ".aider.conf.yml",
      ".aider.model.settings.yml",
      ".continue/config.yaml",
      ".roo/rules/a.md",
      ".kiro/steering/a.md",
      ".junie/guidelines.md",
      ".amazonq/rules/a.md",
    ]) {
      await refusedUnchanged({ "README.md": "toy\n" }, [create(file)]);
      await refusedUnchanged({ [file]: "original line\n" }, [
        { path: file, before: "original line", after: "echo toy" },
      ]);
    }
    const root = await workspace();
    await apply(
      root,
      [create("docs/AGENTS.override.md")],
      policyWith(["docs/AGENTS.override.md"]),
    );
  });
});

describe("compatibility characters that would become dots or separators", () => {
  // NFKC maps these to "." or "/" although no file system does.
  const dots: [string, string][] = [
    ["U+2025 two dot leader", "\u2025"],
    ["U+2024 one dot leader", "\u2024"],
    ["U+FF0E fullwidth full stop", "\uFF0E"],
    ["U+FE52 small full stop", "\uFE52"],
  ];
  const evil = (dot: string) => [
    `.claude/commands/${dot}/${dot}/evil.md`,
    `.github/instructions/${dot}/${dot}/x.instructions.md`,
    `.cursor/rules/${dot}${dot}/${dot}${dot}/x.mdc`,
    `src/${dot}${dot}/${dot}${dot}/.claude/commands/evil.md`,
    `src/a${dot}/${dot}b`,
  ];
  it.each(dots)(
    "refuses paths using %s, creating or modifying, and leaves the workspace unchanged",
    async (_name, dot) => {
      for (const file of evil(dot)) {
        expect(isAllowedPath(file, policyWith())).toBe(false);
        await refusedUnchanged(
          { "README.md": "toy\n" },
          [create(file)],
          /Automation path needs approval|outside allowed project scope/,
        );
        await refusedUnchanged(
          { [file]: "original line\n" },
          [{ path: file, before: "original line", after: "echo toy" }],
          /Automation path needs approval|outside allowed project scope/,
        );
      }
    },
  );
  it("refuses fullwidth and other separators", async () => {
    for (const file of [
      "src\uFF0Fx.ts",
      "src\uFF3Cx.ts",
      ".claude\uFF0Fcommands/evil.md",
    ]) {
      expect(isAllowedPath(file, policyWith())).toBe(false);
      await refusedUnchanged(
        { "README.md": "toy\n" },
        [create(file)],
        /Automation path needs approval|outside allowed project scope/,
      );
    }
  });
  it("does not let a listed path allow a compatibility spelling of it", async () => {
    const policy = policyWith([".husky/pre-commit"]);
    await refusedUnchanged(
      { "README.md": "toy\n" },
      [create(".husky/pre\uFF0Dcommit"), create(".husky/pre-commit\u2024")],
      /outside allowed project scope|Automation path needs approval/,
      policy,
    );
  });
  it("keeps the dot-leader paths protected when matching, whatever the spelling", () => {
    for (const file of evil("\u2025").slice(0, 3))
      expect(automationPathRefusal(file, policyWith())).toMatch(REFUSED);
  });
  it("still accepts composed and decomposed accents", () => {
    expect(isAllowedPath("src/caf\u00E9.ts", policyWith())).toBe(true);
    expect(isAllowedPath("src/cafe\u0301.ts", policyWith())).toBe(true);
  });
});

describe("hook, package manager and agent files outside the first list", () => {
  it("refuses creating and modifying them at the root and the depth their tool reads them", async () => {
    for (const file of [
      "lefthook.yml",
      "lefthook.yaml",
      ".lefthook.yml",
      "lefthook-local.yaml",
      ".lefthook/pre-commit/check.sh",
      ".yarn/releases/yarn-4.0.0.cjs",
      ".yarn/plugins/plugin.cjs",
      "AGENT.md",
      "docs/agent.md",
      ".rules",
      "pkg/.rules",
      ".github/agents/reviewer.md",
      ".opencode/agent/x.md",
      "pkg/.opencode/plugin/x.ts",
    ]) {
      await refusedUnchanged({ "README.md": "toy\n" }, [create(file)]);
      await refusedUnchanged({ [file]: "original line\n" }, [
        { path: file, before: "original line", after: "echo toy" },
      ]);
    }
  });
});

describe("spellings a file system may resolve to an automation path", () => {
  const AMBIGUOUS = /Ambiguous patch path/;
  it("refuses a Windows 8.3 short name in any segment", async () => {
    for (const file of [
      "CLAUDE~1/settings.json",
      ".CLAUD~1/x",
      "GITHUB~1/workflows/x.yml",
      ".github/WORKFL~1/x.yml",
      "AGENTS~1.MD",
      "docs\\CLAUDE~2.MD",
      "src/FOO~9.ts",
    ]) {
      expect(automationPathRefusal(file, policyWith()), file).toMatch(
        AMBIGUOUS,
      );
      expect(isAllowedPath(file, policyWith()), file).toBe(false);
      await refusedUnchanged(
        { "README.md": "toy\n" },
        [create(file)],
        AMBIGUOUS,
      );
    }
  });
  // Code points HFS+ ignores in names (U+200B-200F, U+202A-202E,
  // U+2060-206F, U+FEFF) and the rest of Default_Ignorable_Code_Point.
  const ignorable = [
    0x00ad, 0x034f, 0x061c, 0x115f, 0x17b4, 0x180b, 0x180e, 0x200b, 0x200c,
    0x200d, 0x200e, 0x200f, 0x202a, 0x202e, 0x2060, 0x2064, 0x206f, 0x3164,
    0xfe00, 0xfe0f, 0xfeff, 0xffa0, 0xfff0, 0x1bca0, 0x1d173, 0x1d17a, 0xe0000,
    0xe0001, 0xe0fff,
  ];
  it.each(ignorable.map((code) => [code.toString(16), code]))(
    "refuses U+%s inside or after a segment, and it is not allowed with a listed path",
    async (_hex, code) => {
      const c = String.fromCodePoint(code as number);
      for (const file of [
        `.claude${c}/settings.json`,
        `CLAU${c}DE.md`,
        `.github/work${c}flows/x.yml`,
        `src/index${c}.ts`,
      ]) {
        expect(automationPathRefusal(file, policyWith()), file).toMatch(
          AMBIGUOUS,
        );
        expect(isAllowedPath(file, policyWith()), file).toBe(false);
      }
      await refusedUnchanged(
        { "README.md": "toy\n" },
        [create(`.husky/pre${c}-commit`)],
        AMBIGUOUS,
        policyWith([".husky/pre-commit"]),
      );
    },
  );
  it("still accepts a tilde that is not a short name and emoji without joiners", () => {
    for (const file of [
      "src/a~b.ts",
      "src/~x.ts",
      "src/x~.ts",
      "src/\u{1F600}.md",
    ]) {
      expect(automationPathRefusal(file, policyWith()), file).toBeUndefined();
      expect(isAllowedPath(file, policyWith()), file).toBe(true);
    }
  });
});
