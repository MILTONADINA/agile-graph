// Dockerfile names: Dockerfile, Dockerfile.dev, Dockerfile-dev,
// Dockerfile.prod.local, Containerfile and api.dockerfile. A name that ends
// in a source, data or template extension is not a Dockerfile.
const DOCKERFILE =
  /(^|\/)((dockerfile|containerfile)([.-][a-z0-9_-]+)*|[^/]+\.dockerfile)$/i;
const NOT_DOCKERFILE =
  /\.(dockerignore|template|tmpl|md|txt|json|ya?ml|toml|lock|sh|ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|cs|rb|php|kt|swift|c|h|cpp|hpp)$/i;

export function isDockerfile(file: string): boolean {
  return DOCKERFILE.test(file) && !NOT_DOCKERFILE.test(file);
}

// AI-agent configuration the agent-config tool reads. Matched by exact name,
// so an example such as .cursor/mcp.example.json is not configuration.
// Every alternative carries a sample name, so a test can check that each one
// also has a protected automation path (policy.ts).
export interface AgentConfigEntry {
  /** Regular-expression source of the alternative, without the `(^|/)` and `$` anchors. */
  readonly source: string;
  /** A file name the alternative matches, relative to a directory. */
  readonly sample: string;
}
const alternation = (entries: readonly AgentConfigEntry[]) =>
  new RegExp(`(^|/)(${entries.map((e) => e.source).join("|")})$`, "i");
export const AGENT_SETTINGS_ENTRIES: readonly AgentConfigEntry[] = [
  {
    source: String.raw`\.claude\/settings(\.[a-z0-9_-]+)*\.json`,
    sample: ".claude/settings.local.json",
  },
];
export const MCP_CONFIG_ENTRIES: readonly AgentConfigEntry[] = [
  { source: String.raw`\.mcp\.json`, sample: ".mcp.json" },
  { source: String.raw`\.cursor\/mcp\.json`, sample: ".cursor/mcp.json" },
  { source: String.raw`\.vscode\/mcp\.json`, sample: ".vscode/mcp.json" },
  {
    source: String.raw`\.vscode\/settings\.json`,
    sample: ".vscode/settings.json",
  },
  {
    source: String.raw`\.gemini\/settings\.json`,
    sample: ".gemini/settings.json",
  },
  { source: String.raw`\.codex\/config\.toml`, sample: ".codex/config.toml" },
  { source: String.raw`\.roo\/mcp\.json`, sample: ".roo/mcp.json" },
  { source: String.raw`opencode\.jsonc?`, sample: "opencode.jsonc" },
  { source: String.raw`\.zed\/settings\.json`, sample: ".zed/settings.json" },
];
// Instruction files and directories: Claude Code subagents and commands,
// Copilot instructions and prompts, Windsurf, Cline and Roo rules (only
// .roo/rules*/, so .roo/mcp.json is read as MCP configuration, not prose).
export const INSTRUCTION_FILE_ENTRIES: readonly AgentConfigEntry[] = [
  { source: String.raw`agents(\.override)?\.md`, sample: "AGENTS.override.md" },
  { source: String.raw`claude(\.local)?\.md`, sample: "CLAUDE.local.md" },
  { source: String.raw`gemini\.md`, sample: "GEMINI.md" },
  { source: String.raw`skill\.md`, sample: "SKILL.md" },
  { source: String.raw`\.cursorrules`, sample: ".cursorrules" },
  { source: String.raw`\.windsurfrules`, sample: ".windsurfrules" },
  {
    source: String.raw`\.github\/copilot-instructions\.md`,
    sample: ".github/copilot-instructions.md",
  },
  {
    source: String.raw`\.cursor\/rules\/.+`,
    sample: ".cursor/rules/style.mdc",
  },
  {
    source: String.raw`\.claude\/(agents|commands)\/.+`,
    sample: ".claude/agents/reviewer.md",
  },
  {
    source: String.raw`\.github\/instructions\/(.+\/)?[^/]+\.instructions\.md`,
    sample: ".github/instructions/ts.instructions.md",
  },
  {
    source: String.raw`\.github\/prompts\/(.+\/)?[^/]+\.prompt\.md`,
    sample: ".github/prompts/plan.prompt.md",
  },
  {
    source: String.raw`\.windsurf\/rules\/.+`,
    sample: ".windsurf/rules/style.md",
  },
  { source: String.raw`\.clinerules(\/.+)?`, sample: ".clinerules/style.md" },
  {
    source: String.raw`\.roo\/rules(-[^/]+)?\/.+`,
    sample: ".roo/rules-code/style.md",
  },
];
// VS Code tasks and launch configurations, which can run a command when the
// folder opens or before a debug session starts.
export const AUTO_RUN_CONFIG_ENTRIES: readonly AgentConfigEntry[] = [
  {
    source: String.raw`\.vscode\/(tasks|launch)\.json`,
    sample: ".vscode/launch.json",
  },
];
const AGENT_SETTINGS = alternation(AGENT_SETTINGS_ENTRIES);
const MCP_CONFIG = alternation(MCP_CONFIG_ENTRIES);
const INSTRUCTION_FILE = alternation(INSTRUCTION_FILE_ENTRIES);
const AUTO_RUN_CONFIG = alternation(AUTO_RUN_CONFIG_ENTRIES);

/** A Claude Code settings file: hooks, helpers and permissions. */
export function isAgentSettings(file: string): boolean {
  return AGENT_SETTINGS.test(file);
}

/** A file that declares MCP servers for an agent. */
export function isMcpConfig(file: string): boolean {
  return MCP_CONFIG.test(file);
}

/** A file an agent reads as instructions. */
export function isInstructionFile(file: string): boolean {
  return INSTRUCTION_FILE.test(file);
}

/** A VS Code tasks.json or launch.json. */
export function isAutoRunConfig(file: string): boolean {
  return AUTO_RUN_CONFIG.test(file);
}

export function isAgentConfig(file: string): boolean {
  return (
    isAgentSettings(file) ||
    isMcpConfig(file) ||
    isInstructionFile(file) ||
    isAutoRunConfig(file)
  );
}
