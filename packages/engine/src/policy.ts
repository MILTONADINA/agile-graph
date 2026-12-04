import { createHash } from "node:crypto";
import path from "node:path";
import { lstat, readdir, realpath } from "node:fs/promises";
import picomatch from "picomatch";
import {
  globComplexityError,
  isApiKind,
  isInstalledKind,
  type ContextPacket,
  type ProjectPolicy,
  type ProviderConfig,
} from "@agile-graph/contracts";

const protectedPaths = [
  ".git/**",
  ".git",
  "**/.git/**",
  "**/.git",
  ".graph/**",
  ".graph",
  "**/.graph/local/**",
  "**/.graph/local",
  "**/.graph/cache/**",
  "**/.graph/cache",
  "**/.graph/workspaces/**",
  "**/.graph/workspaces",
  "**/.graph/project.json",
  "**/.graph/providers.json",
  "**/.graph/decisions.json",
  "node_modules/**",
  "node_modules",
  "**/node_modules/**",
  "**/node_modules",
];
/** Where in the repository a default automation path applies. */
export type AutomationPathDepth = "root" | "any";
/**
 * Files that run automatically (git hooks, CI, dev-container and package
 * manager configuration) or that instruct or configure agents. A worker
 * patch may not create or change them unless a person lists the path in
 * `policy.workerEditableAutomationPaths`. `root` entries apply only at the
 * repository root, because the tool reads them only there; `any` entries
 * apply at every depth, because the tool also reads them from a
 * subdirectory (agent instruction files, editor and package manager
 * settings, hook directories). Matching is case-insensitive on every
 * platform.
 */
export const DEFAULT_AUTOMATION_PATHS: readonly {
  pattern: string;
  depth: AutomationPathDepth;
}[] = [
  { pattern: ".githooks/**", depth: "any" },
  { pattern: ".husky/**", depth: "any" },
  { pattern: ".git-hooks/**", depth: "any" },
  { pattern: ".github/workflows/**", depth: "root" },
  { pattern: ".github/actions/**", depth: "root" },
  { pattern: ".gitlab-ci.yml", depth: "root" },
  { pattern: ".circleci/**", depth: "root" },
  { pattern: "azure-pipelines.yml", depth: "root" },
  { pattern: "Jenkinsfile", depth: "any" },
  { pattern: ".claude/**", depth: "any" },
  { pattern: ".codex/**", depth: "any" },
  { pattern: ".cursor/**", depth: "any" },
  { pattern: ".cursorrules", depth: "any" },
  { pattern: ".windsurf/**", depth: "any" },
  { pattern: ".windsurfrules", depth: "any" },
  { pattern: ".clinerules", depth: "any" },
  { pattern: ".clinerules/**", depth: "any" },
  { pattern: ".devin/**", depth: "any" },
  { pattern: ".gemini/**", depth: "any" },
  { pattern: ".github/copilot-instructions.md", depth: "any" },
  { pattern: ".mcp.json", depth: "any" },
  { pattern: "AGENTS.md", depth: "any" },
  { pattern: "CLAUDE.md", depth: "any" },
  { pattern: "CLAUDE.local.md", depth: "any" },
  { pattern: "GEMINI.md", depth: "any" },
  { pattern: "AGENTS.*.md", depth: "any" },
  { pattern: "CLAUDE.*.md", depth: "any" },
  { pattern: "GEMINI.*.md", depth: "any" },
  { pattern: "SKILL.md", depth: "any" },
  { pattern: ".github/instructions/**", depth: "any" },
  { pattern: ".github/prompts/**", depth: "any" },
  { pattern: ".aider*", depth: "any" },
  { pattern: ".continue/**", depth: "any" },
  { pattern: ".roo/**", depth: "any" },
  { pattern: ".kiro/**", depth: "any" },
  { pattern: ".junie/**", depth: "any" },
  { pattern: ".amazonq/**", depth: "any" },
  { pattern: ".zed/**", depth: "any" },
  { pattern: "opencode.json", depth: "any" },
  { pattern: "opencode.jsonc", depth: "any" },
  { pattern: ".vscode/mcp.json", depth: "any" },
  { pattern: ".vscode/tasks.json", depth: "any" },
  { pattern: ".vscode/settings.json", depth: "any" },
  { pattern: ".vscode/launch.json", depth: "any" },
  { pattern: ".devcontainer/**", depth: "root" },
  { pattern: ".devcontainer.json", depth: "root" },
  { pattern: ".gitmodules", depth: "root" },
  { pattern: ".gitattributes", depth: "any" },
  { pattern: ".npmrc", depth: "any" },
  { pattern: ".yarnrc", depth: "any" },
  { pattern: ".yarnrc.yml", depth: "any" },
  { pattern: ".pnpmfile.cjs", depth: "any" },
  { pattern: ".envrc", depth: "any" },
  { pattern: ".pre-commit-config.yaml", depth: "root" },
  { pattern: "lefthook.yml", depth: "root" },
  { pattern: "lefthook.yaml", depth: "root" },
  { pattern: ".lefthook.yml", depth: "root" },
  { pattern: ".lefthook.yaml", depth: "root" },
  { pattern: "lefthook-local.yml", depth: "root" },
  { pattern: "lefthook-local.yaml", depth: "root" },
  { pattern: ".lefthook/**", depth: "root" },
  { pattern: ".lefthook-local/**", depth: "root" },
  { pattern: ".yarn/releases/**", depth: "any" },
  { pattern: ".yarn/plugins/**", depth: "any" },
  { pattern: "AGENT.md", depth: "any" },
  { pattern: ".rules", depth: "any" },
  { pattern: ".github/agents/**", depth: "any" },
  { pattern: ".opencode/**", depth: "any" },
];
/**
 * Whether a patch path has a segment whose meaning depends on the file
 * system: a Windows 8.3 short name (`~` and a digit, as in `CLAUDE~1`), which
 * may name any long name, or a default-ignorable code point (zero-width and
 * bidirectional controls, variation selectors, tags, soft hyphen and the
 * like), which HFS+ drops from names and which no project path needs.
 */
export function ambiguousPatchPath(raw: string): boolean {
  return /~\d|\p{Default_Ignorable_Code_Point}/u.test(raw);
}
/**
 * Text as a case-insensitive file system compares names, for matching only:
 * compatibility composition (NFKC, which maps the Kelvin sign to K and the
 * ligature U+FB05 to "st"), then full case folding through upper case (which
 * maps U+017F LATIN SMALL LETTER LONG S to S). Used for patterns and paths
 * alike, so the two sides fold identically.
 */
export function foldPathText(text: string): string {
  return text
    .normalize("NFKC")
    .toLocaleUpperCase("und")
    .toLocaleLowerCase("und")
    .normalize("NFKC");
}
const automationMatchers = DEFAULT_AUTOMATION_PATHS.flatMap(
  ({ pattern, depth }) =>
    (depth === "any" ? [pattern, `**/${pattern}`] : [pattern]).map((glob) =>
      picomatch(foldPathText(glob), { dot: true, nocase: true }),
    ),
);
/**
 * A patch path as a file system would resolve it, for matching only: NUL
 * ends the name, a backslash separates, empty and `.` segments vanish, `..`
 * removes the segment before it, and each segment loses a stream suffix
 * (after `:`) and trailing dots and spaces, which Windows ignores.
 * Unicode is composed (NFC) and nothing else: compatibility folding
 * (NFKC) maps U+2025 to ".." and U+FF0F to "/", which no file system does, so
 * it is applied to each finished segment for matching only, and
 * `isAllowedPath` refuses any path that compatibility folding would change.
 */
export function normalizePatchPath(raw: string): string {
  const nul = raw.indexOf("\0");
  const segments: string[] = [];
  for (const part of (nul < 0 ? raw : raw.slice(0, nul))
    .normalize("NFC")
    .split(/[\\/]/)) {
    const segment = part.replace(/:.*$/, "").replace(/[. ]+$/, "");
    if (part === "..") segments.pop();
    else if (segment !== "") segments.push(segment);
  }
  return segments.join("/");
}
function automationSpellings(raw: string): string[] {
  // A NUL may truncate the name or be dropped, depending on the layer.
  return [
    ...new Set([
      normalizePatchPath(raw),
      normalizePatchPath(raw.replace(/\0/g, "")),
    ]),
  ];
}
/**
 * The message that refuses a worker patch to `relative`, or undefined when
 * the path is not an automation path or the policy lists it in
 * `workerEditableAutomationPaths`.
 */
export function automationPathRefusal(
  relative: string,
  policy: ProjectPolicy,
): string | undefined {
  // Neither can be matched by name, so no listing allows them.
  if (ambiguousPatchPath(relative))
    return `Ambiguous patch path: ${relative} contains a Windows short name (~ and a digit) or an invisible character a file system may ignore, so it could name an automation path. Use the full name without invisible characters.`;
  for (const normalized of automationSpellings(relative)) {
    const parts = normalized.split("/").map(foldPathText);
    const hit = parts.some((_, index) => {
      const prefix = parts.slice(0, index + 1).join("/");
      return automationMatchers.some((matches) => matches(prefix));
    });
    if (!hit) continue;
    const listed = (policy.workerEditableAutomationPaths ?? []).some((entry) =>
      picomatch(foldPathText(normalizePatchPath(entry)), {
        dot: true,
        nocase: true,
      })(foldPathText(normalized)),
    );
    if (!listed)
      return `Automation path needs approval: ${relative} runs automatically or instructs or configures agents. A person must list the path in policy.workerEditableAutomationPaths before a worker may change it; change another file instead.`;
  }
  return undefined;
}
/**
 * Whether a path is inside the policy's working set: equal to or below one
 * of its entries. Without a working set, every path is.
 */
export function inWorkingSet(relative: string, policy: ProjectPolicy): boolean {
  return (
    !policy.workingSet ||
    policy.workingSet.some(
      (entry) => relative === entry || relative.startsWith(`${entry}/`),
    )
  );
}
/** Whether a directory contains, or is inside, part of the working set. */
export function reachesWorkingSet(
  directory: string,
  policy: ProjectPolicy,
): boolean {
  return (
    inWorkingSet(directory, policy) ||
    policy.workingSet!.some((entry) => entry.startsWith(`${directory}/`))
  );
}
/**
 * The policy without its working set, for work that covers the whole
 * repository: verification, the run workspace copy, fingerprints and
 * publication. Exclusions and protected paths still apply.
 */
export function wholeRepository(policy: ProjectPolicy): ProjectPolicy {
  if (!policy.workingSet) return policy;
  const { workingSet: _workingSet, ...rest } = policy;
  return rest;
}
/**
 * Whether a glob list entry is a usable exclusion or inclusion: `!` alone,
 * `!!` double negation and empty entries have no clear meaning.
 */
export function validGlobEntry(pattern: string): boolean {
  return (
    pattern.length > 0 &&
    pattern !== "!" &&
    !pattern.startsWith("!!") &&
    // A glob that could backtrack for minutes is never compiled.
    globComplexityError(pattern) === undefined
  );
}
/**
 * Compiles an allowlist of globs such as `exportPaths` or a step's `writes`.
 * A `!pattern` entry is an exclusion: a path matches when some positive entry
 * matches it and no exclusion does. picomatch's own list semantics would
 * treat `!pattern` as "everything outside pattern" and so widen the list.
 * A list with no positive entry, or with an invalid entry, matches nothing.
 *
 * Each side errs toward matching less. Patterns and paths are compared in
 * Unicode NFC, so an exclusion typed as `café` also covers a file stored as
 * decomposed `café` (common on macOS). Exclusions ignore case, as a
 * case-insensitive file system does, and a slash-free exclusion such as
 * `!*.pem` applies at any depth, like `excludedPaths`. Inclusions stay
 * case-sensitive, and a slash-free inclusion still means the top level only.
 */
export function globAllowlist(
  patterns: readonly string[],
): (relative: string) => boolean {
  if (!patterns.every(validGlobEntry)) return () => false;
  const nfc = (text: string) => text.normalize("NFC");
  const include = patterns
    .filter((pattern) => !pattern.startsWith("!"))
    .map(nfc);
  const exclude = patterns
    .filter((pattern) => pattern.startsWith("!"))
    .map((pattern) => nfc(pattern.slice(1)));
  if (!include.length) return () => false;
  const included = picomatch(include, { dot: true, nonegate: true });
  const excluded = exclude.map((pattern) =>
    picomatch(pattern, {
      dot: true,
      nonegate: true,
      nocase: true,
      basename: !pattern.includes("/"),
    }),
  );
  return (relative) => {
    const candidate = nfc(relative);
    return (
      included(candidate) && !excluded.some((matches) => matches(candidate))
    );
  };
}
export function isAllowedPath(
  relative: string,
  policy: ProjectPolicy,
  forExport = false,
): boolean {
  // Policy matching and filesystem resolution must see exactly the same path.
  // In particular, picomatch does not normalize `./` but path.resolve does.
  const clean = relative;
  if (
    !clean ||
    clean.includes("\\") ||
    clean.includes("\0") ||
    clean.includes(":") ||
    // Compatibility characters (U+2025 two dot leader, U+FF0E, U+FF0F and
    // the like) are never legitimate in a project path, and folding them
    // can create "." and ".." segments or separators.
    clean.normalize("NFKC") !== clean.normalize("NFC") ||
    ambiguousPatchPath(clean) ||
    clean.startsWith("/") ||
    clean
      .split("/")
      .some(
        (s) =>
          s === "." ||
          s === ".." ||
          s === "" ||
          /[. ]$/.test(s) ||
          /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(s),
      )
  )
    return false;
  // Conservatively protect aliases even on case-sensitive machines; projects
  // routinely move to default case-insensitive macOS/Windows filesystems.
  // Exclusions compare in Unicode NFC, so a decomposed file name cannot
  // slip past an exclusion typed in the usual composed form.
  const nfcSegments = clean.split("/").map(foldPathText);
  const prefixes = nfcSegments.map((_, index) =>
    nfcSegments.slice(0, index + 1).join("/"),
  );
  if (!inWorkingSet(clean, policy)) return false;
  if (
    protectedPaths.some((pattern) =>
      prefixes.some((prefix) =>
        picomatch(foldPathText(pattern), { dot: true, nocase: true })(prefix),
      ),
    ) ||
    policy.excludedPaths.some((pattern) =>
      prefixes.some((prefix) =>
        picomatch(foldPathText(pattern), {
          dot: true,
          nocase: true,
          basename: !pattern.includes("/"),
        })(prefix),
      ),
    )
  )
    return false;
  return (
    !forExport ||
    (policy.exportPaths.length > 0 && globAllowlist(policy.exportPaths)(clean))
  );
}
/**
 * Resolves a policy-checked project path. With forExport, the path must also
 * be exportable, and every existing segment must have exactly that name on
 * disk: on a case-insensitive file system `notes/plan.md` would otherwise
 * open `notes/plan.MD`, a file the export rules never matched. The name
 * comparison is exact in case but not in Unicode form (a file stored
 * decomposed is still found by its composed name), and the file's own name
 * on disk must be exportable too.
 */
export async function safePath(
  root: string,
  relative: string,
  policy: ProjectPolicy,
  options: { forExport?: boolean } = {},
): Promise<string> {
  if (!isAllowedPath(relative, policy, options.forExport === true))
    throw new Error(`Path is outside allowed project scope: ${relative}`);
  const base = await realpath(root);
  const target = path.resolve(base, relative);
  const rel = path.relative(base, target);
  if (rel.startsWith("..") || path.isAbsolute(rel))
    throw new Error("Path escapes workspace");
  let current = base;
  for (const part of rel.split(path.sep)) {
    current = path.join(current, part);
    try {
      if ((await lstat(current)).isSymbolicLink())
        throw new Error(`Symlink is outside managed file scope: ${relative}`);
      if (options.forExport) {
        const wanted = part.normalize("NFC");
        const onDisk = (await readdir(path.dirname(current))).find(
          (entry) => entry.normalize("NFC") === wanted,
        );
        if (onDisk === undefined)
          throw new Error(
            `Path differs from the file's name on disk, so it is not exported: ${relative}`,
          );
        if (
          current === target &&
          !isAllowedPath(
            path
              .relative(base, path.join(path.dirname(current), onDisk))
              .split(path.sep)
              .join("/"),
            policy,
            true,
          )
        )
          throw new Error(
            `The file's name on disk is not exportable: ${relative}`,
          );
      }
      const canonical = path
        .relative(base, await realpath(current))
        .split(path.sep)
        .join("/");
      if (!isAllowedPath(canonical, policy))
        throw new Error(
          `Resolved path is outside allowed project scope: ${relative}`,
        );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return target;
}
// Template values ($VAR, ${VAR}, $(VAR), {name}, {{name}}, #{name}, <name>,
// [NAME], %(name)s, %{name}, %NAME%) and masked ones (****, ...) are not
// credentials, but only when the whole value has that shape: a value that
// merely begins with $, {, <, *, . or % is not exempted here.
const templateOrMask = (value: string): boolean =>
  /^(?:\$(?:\{[^{}]*\}|\([A-Za-z_]\w*\)|[A-Za-z_]\w*)|\$?\{\{[^{}]*\}\}|#?\{[^{}]*\}|<[^<>]*>|\[[^[\]]*\]|%(?:\([^()]*\)s|\{[^{}]*\}|\w+%)|(.)\1*)$/.test(
    value,
  );
// A value made only of placeholder words (password, yourpassword,
// passwordpassword), optionally followed by digits (password123) or by a
// separator and anything (SECRET_CANARY, your-password-here), is a fixture or
// an example. A placeholder word that merely begins a value
// (Password2024Summer, secretS3cureProdPw, testimony9Kq2Lm) does not exempt it.
const placeholderPassword =
  /^(?:pass(?:word)?|pwd|secret|credential|example|placeholder|changeme|your|test|dummy|fake|sample|redacted|fixture|xxx)+(?:[_-]|\d*$)/i;
// Whole-value templates, masks, placeholder words, interpolations and URLs
// are not credential values.
const inertValue = (value: string): boolean =>
  /\$\{|:\/\//.test(value) ||
  templateOrMask(value) ||
  placeholderPassword.test(value);
// Keep key recognition, detection and value redaction on one assignment
// grammar. Quoted object keys, env names and camelCase source identifiers are
// common ways for a credential to appear in otherwise exportable source
// files. The value is one of: 16 or more token characters (group 5, as
// before, not starting with a placeholder word); a quoted value of 12 to 256
// characters with no whitespace or quote (group 6); or an unquoted one on the
// same line that ends at whitespace, a quote, an escaped newline, tab or
// quote (as in "KEY=value\n" inside a string) or the end of the text, less
// one trailing ";" or "," (group 7). The last two are tried only after a name
// ending like a credential's, and their lengths are bounded, so long runs of
// other assignments without whitespace stay linear. The whitespace after
// [:=] is taken whole ((?=\S)): no value starts with whitespace, and giving
// it back one character at a time would rescan the run in both lookbehinds
// on every step, which is quadratic in the run's length.
const assignedCredential =
  /(?<![A-Za-z0-9_$])(["'`]?)([A-Za-z_][A-Za-z0-9_-]{0,127})\1\s*([:=])\s*(?=\S)(["'`]?)(?:(?!\$\{|process\.env|os\.environ|example|placeholder|your[-_]|test[-_]|undefined|null)([A-Za-z0-9+/_-]{16,}={0,2})(?![A-Za-z0-9_$.(?=])|(?<=(?:password|api[_-]?key|secret|access[_-]?(?:token|key)|token|private[_-]?key)(?:[_-]?(?:key|value))?["'`]?\s*[:=]\s*["'`]?)(?:(?<=["'`])([^\s"'`]{12,256})(?=\4)|(?<=[:=][ \t]*)((?:[^\s"'`\\]|\\[^\snrt"'`]){11,255}[^\s"'`;,\\])(?=[;,]?(?:[\s"'`]|\\[nrt"'`]|$))))/gi;
const credentialName = (name: string): boolean =>
  /(?:^|[_-])(?:password|api[_-]?key|secret|access[_-]?(?:token|key)|token|private[_-]?key)(?:[_-](?:key|value))?$/i.test(
    name,
  ) ||
  /(?:Password|ApiKey|Secret|AccessToken|AccessKey|Token|PrivateKey)(?:Key|Value)?$/.test(
    name,
  );
// A word that goes from digits back to letters twice (Lm2Vx9Kp4R), as a
// generated password does and an identifier, key or number rarely does. Hex
// (a UUID, hash or 0x1f2e3d literal) has no letter past F, so it is not one.
const generatedWord = (value: string): boolean =>
  (value.match(/[A-Za-z0-9]+/g) ?? []).some(
    (word) => /[G-Zg-z]/.test(word) && /\d[A-Za-z]+\d+[A-Za-z]/.test(word),
  );
// A quoted key path (auth.refreshToken, errors:invalid_token, keys/app.pem)
// or sigil name (?NoLineTerminatorHere, @scope/name, $auth.token) names a
// setting, not a password. A "$" inside a word (Welcome$2024x) is not part of
// a key path.
const keyPath = /^[?@#:.$]?[A-Za-z_][\w-]*(?:(?:\.|::?|\/)[A-Za-z_][\w-]*)*$/;
// An unquoted value that reads as code: a regular expression literal; one
// that starts with a comparison, arrow, negation or bracket (token=;,
// token=!0, token=(a), token=[a]); a word or member chain that ends there or
// goes on into a call, index, type argument, ternary, statement end, list,
// assignment, concatenation, comparison or logical operator; or a member
// chain with a non-null assertion (process.env.SECRET!). Apart from a regular
// expression, a value holding what code does not, a "#" other than a private
// member's, an "@" or a generated word, is not code.
const codeValue = (value: string): boolean =>
  /^\/(?![*/]).*\/[dgimsuyv]*$/.test(value) ||
  (!/(?<!\.)#|@/.test(value) &&
    !generatedWord(value) &&
    /^[=>;,!()[\]{}]|^[\w$]+(?:(?:\??\.|::|->)#?[A-Za-z_$][\w$]*)*(?:$|[([<{?;,)\]}=+]|!=|&&|\|\|)|^[\w$]+(?:(?:\??\.|::|->)#?[A-Za-z_$][\w$]*)+!(?![\w$])/.test(
      value,
    ));
// A punctuated unquoted value after ":" is YAML-like only on a line of its
// own: indentation, an optional list dash and dotted key prefix before it, and
// nothing but an optional comment after it. Both looks are bounded so a long
// line stays linear.
function ownLine(text: string, start: number, end: number): boolean {
  const before = text.slice(Math.max(0, start - 256), start);
  const lineStart = before.lastIndexOf("\n") + 1;
  if (lineStart === 0 && start > 256) return false;
  const after = /[ \t]*(?:\r?\n|$|#)/y;
  after.lastIndex = end;
  return (
    /^[ \t]*(?:-[ \t]+)?(?:[\w-]+\.)*$/.test(before.slice(lineStart)) &&
    after.test(text)
  );
}
// Whether an assignment match is a credential: its name is a credential's and
// its value is one. Values with punctuation are judged like URL passwords:
// templates, masks and placeholder words are not credentials, and neither are
// interpolations, URLs, quoted key paths without a generated word, and
// unquoted code.
function credentialAssignment(text: string, match: RegExpExecArray): boolean {
  if (!credentialName(match[2]!)) return false;
  if (match[5] !== undefined) return true;
  const quoted = match[6];
  const value = (quoted ?? match[7])!;
  if (!/[^A-Za-z0-9+/_-]/.test(value) || inertValue(value)) return false;
  if (quoted !== undefined) return !keyPath.test(value) || generatedWord(value);
  return (
    !codeValue(value) &&
    (match[3] === "=" ||
      ownLine(text, match.index, match.index + match[0].length))
  );
}
// Detection, findings and redaction all read assignments here. A token value
// cut short by punctuation ("sixteencharprefix!rest") extends through the rest
// of its run, so redaction removes all of it. A rejected match resumes inside
// its value, so a value that runs over a later assignment
// (user=bob&password=...) does not hide it.
function* assignedCredentials(
  text: string,
): Generator<{ start: number; valueStart: number; end: number }> {
  const pattern = new RegExp(assignedCredential);
  const rest = /[^\s"'`]{0,256}/y;
  for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
    let end = match.index + match[0].length;
    const valueStart = end - (match[5] ?? match[6] ?? match[7])!.length;
    if (!credentialAssignment(text, match)) {
      pattern.lastIndex = valueStart;
      continue;
    }
    if (match[5] !== undefined) {
      rest.lastIndex = end;
      end += rest.exec(text)![0].length;
      pattern.lastIndex = end;
    }
    yield { start: match.index, valueStart, end };
  }
}
function hasAssignedCredential(text: string): boolean {
  return !assignedCredentials(text).next().done;
}

// Every PEM private-key label: PKCS#1 (RSA), SEC1 (EC), DSA, OpenSSH, PKCS#8
// (plain and ENCRYPTED) and OpenPGP's PRIVATE KEY BLOCK. Detection, the END
// marker search and redaction share it, so they agree on what a key is.
const privateKeyLabel = String.raw`(?:[A-Z0-9.]+ )*PRIVATE KEY(?: BLOCK)?`;
// AWS access key IDs, sk- API keys and GitHub tokens, in any letter case.
// Detection and redaction are both built from this one source.
const apiKey = String.raw`\b(?:(?:AKIA|ASIA)[0-9A-Z]{16}|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{30,})\b`;
const knownKey = new RegExp(
  String.raw`-----BEGIN ${privateKeyLabel}-----|${apiKey}`,
  "i",
);
// Live vendor keys recognized by their fixed, case-sensitive prefixes: Stripe
// secret and restricted keys, Slack tokens and Google API keys. A value with
// a run of one repeated character (sk_live_xxxx…) or one starting with a
// placeholder word (xoxb-your-token) is documentation, not a key.
const liveToken =
  /\b(?:[rs]k_live_[A-Za-z0-9]{20,}|xox[abprs]-[A-Za-z0-9-]{20,}|AIza[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-]))/g;
const placeholderToken = (token: string): boolean =>
  /([A-Za-z0-9])\1{5}/i.test(token) ||
  /^(?:[rs]k_live_|xox[abprs]-|AIza)(?:example|placeholder|your|dummy|fake|sample|test)/i.test(
    token,
  );
function liveTokens(text: string): RegExpExecArray[] {
  return [...text.matchAll(liveToken)].filter(
    (match) => !placeholderToken(match[0]),
  );
}
// A password in a URL's userinfo (scheme://user:password@host). Group 1 is
// everything before the password, so redaction keeps the scheme, user and
// host. Like a WHATWG URL parser, the last "@" before the path ends the
// userinfo, so an unencoded "@" stays in the password. Lengths are bounded
// so a long run of scheme-like text or of "@" stays linear.
const urlCredential =
  /\b([A-Za-z][A-Za-z0-9+.-]{0,31}:\/\/([^\s:/?#@[\]"'`<>]{0,256}):)([^\s/?#[\]"'`<>]{1,256})@(?=[^\s/?#@])/g;
const percentDecoded = (value: string): string =>
  value.replace(/%([0-9A-Fa-f]{2})/g, (_match, hex: string) =>
    String.fromCharCode(Number.parseInt(hex, 16)),
  );
// A URL password is judged by its percent-decoded value, so an encoded first
// character (%2F...) does not exempt it; a template or mask is recognized in
// either form (%DB_PASSWORD% only raw, %24%7BVAR%7D only decoded). A short
// password, the user name repeated (postgres:postgres), a whole-value
// template or mask, and a password made only of placeholder words are
// fixtures and examples.
const trivialPassword = (user: string, password: string): boolean => {
  const decoded = percentDecoded(password);
  return (
    decoded.length < 8 ||
    decoded.toLowerCase() === percentDecoded(user).toLowerCase() ||
    templateOrMask(password) ||
    templateOrMask(decoded) ||
    placeholderPassword.test(decoded)
  );
};
function urlCredentials(text: string): RegExpExecArray[] {
  return [...text.matchAll(urlCredential)].filter(
    (match) => !trivialPassword(match[2]!, match[3]!),
  );
}
const namedToken =
  /\b[A-Z][A-Z0-9_]*_TOKEN\s*[:=]\s*["']?(?!\$\{|process\.env|os\.environ|<|example|placeholder|your[-_]|test[-_]|undefined|null)[A-Za-z0-9+/_-]{16,}={0,2}/;
const bearerHeader =
  /\bauthorization\s*:\s*bearer\s+(?!<|example|placeholder|your[-_]|test[-_])[A-Za-z0-9._~+/-]{16,}={0,2}(?=\s|$|["'])/i;
export function containsSecret(text: string): boolean {
  return (
    knownKey.test(text) ||
    hasAssignedCredential(text) ||
    namedToken.test(text) ||
    bearerHeader.test(text) ||
    liveTokens(text).length > 0 ||
    urlCredentials(text).length > 0
  );
}
const privateKeyFooter = new RegExp(`-----END ${privateKeyLabel}-----`, "gi");
// The same detectors as containsSecret, counted per finding; the map is
// non-empty exactly when containsSecret(text) is true. Detectors can match
// only part of a credential (a key header, a token cut at "."), so a finding
// is the detector plus the whole lines the match touches, and a private key
// header extends through its END marker. Line and footer lookups are shared
// across matches so long minified lines stay linear.
export function secretFindings(text: string): Map<string, number> {
  const newlines: number[] = [];
  for (let at = text.indexOf("\n"); at !== -1; at = text.indexOf("\n", at + 1))
    newlines.push(at);
  const firstNewlineAtOrAfter = (offset: number) => {
    let low = 0;
    let high = newlines.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (newlines[middle]! < offset) low = middle + 1;
      else high = middle;
    }
    return low;
  };
  const ranges = new Map<string, number>();
  const add = (detector: string, start: number, end: number) => {
    const previous = firstNewlineAtOrAfter(start) - 1;
    const next = firstNewlineAtOrAfter(end);
    const lineStart = previous < 0 ? 0 : newlines[previous]! + 1;
    const lineEnd = next < newlines.length ? newlines[next]! : text.length;
    const range = `${detector}:${lineStart}:${lineEnd}`;
    ranges.set(range, (ranges.get(range) ?? 0) + 1);
  };
  // The first footer starting at or after `searchedFrom` answers every later
  // offset up to that footer's start, and a failed search answers all later
  // offsets.
  let searchedFrom = -1;
  let footer: RegExpExecArray | null = null;
  const footerEnd = (offset: number) => {
    if (
      searchedFrom === -1 ||
      offset < searchedFrom ||
      (footer && footer.index < offset)
    ) {
      privateKeyFooter.lastIndex = offset;
      footer = privateKeyFooter.exec(text);
      searchedFrom = offset;
    }
    return footer ? footer.index + footer[0].length : undefined;
  };
  for (const [detector, pattern] of [
    ["key", knownKey],
    ["token", namedToken],
    ["bearer", bearerHeader],
  ] as const)
    for (const match of text.matchAll(
      new RegExp(pattern.source, `${pattern.flags}g`),
    )) {
      let end = match.index + match[0].length;
      if (/^-----BEGIN/i.test(match[0])) end = footerEnd(end) ?? end;
      add(detector, match.index, end);
    }
  for (const { start, end } of assignedCredentials(text))
    add("assigned", start, end);
  for (const match of liveTokens(text))
    add("live", match.index, match.index + match[0].length);
  for (const match of urlCredentials(text))
    add("url", match.index, match.index + match[0].length);
  const findings = new Map<string, number>();
  for (const [range, count] of ranges) {
    const [detector, start, end] = range.split(":");
    const finding = `${detector}\0${text.slice(Number(start), Number(end))}`;
    findings.set(finding, (findings.get(finding) ?? 0) + count);
  }
  return findings;
}
// True when `after` has a secret finding that `before` lacks, or has more
// copies of one, so an edit is judged by what it adds rather than by
// fixtures already in the file. A finding whose lines changed counts as added.
export function introducesSecret(before: string, after: string): boolean {
  const existing = secretFindings(before);
  for (const [finding, count] of secretFindings(after))
    if ((existing.get(finding) ?? 0) < count) return true;
  return false;
}
// Replaces the value of each assignment that screening detects.
function redactAssigned(text: string): string {
  let redacted = "";
  let from = 0;
  for (const { valueStart, end } of assignedCredentials(text)) {
    redacted += `${text.slice(from, valueStart)}[REDACTED]`;
    from = end;
  }
  return redacted + text.slice(from);
}
// Redaction is wider than detection for values named as a password, API
// key, secret or access token. Stored events, check output, run errors and
// review text are logs and messages, not source, and hold shapes screening
// leaves alone (PGPASSWORD=..., "connecting with password: ... to db", a
// value of 12 to 15 letters and digits, a value that looks like code), so
// any such value of 12 or more characters on the same line, up to an escaped
// newline, tab or quote, is redacted unless it is a whole-value template,
// mask, placeholder, interpolation or URL. Hiding a non-secret there costs
// little.
const namedValue =
  /((?:password|api[_-]?key|secret|access[_-]?token)[ \t]*[:=][ \t]*["'`]?)((?:[^\s"'`\\]|\\[^\snrt"'`]){12,})/gi;
// Redaction removes what containsSecret detects, and more (above). A private
// key header with no END marker (a truncated excerpt) is redacted through the
// end of the text: what follows may be key material, and an OpenPGP armor
// header can hold any character, so no shorter end is safe.
export function redact(text: string): string {
  return redactAssigned(text)
    .replace(
      namedValue,
      (
        match: string,
        prefix: string,
        value: string,
        offset: number,
        whole: string,
      ) => {
        // A name inside a shell expansion (${DB_PASSWORD:-fallback}) is
        // judged by its default value.
        const judged = /\$\{[\w-]*$/.test(
          whole.slice(Math.max(0, offset - 128), offset),
        )
          ? /^[-=?+]?([^}]*)/.exec(value)![1]!
          : value;
        return judged.length < 12 || inertValue(judged)
          ? match
          : `${prefix}[REDACTED]`;
      },
    )
    .replace(
      new RegExp(
        String.raw`-----BEGIN ${privateKeyLabel}-----(?:[\s\S]*?-----END ${privateKeyLabel}-----|[\s\S]*)`,
        "gi",
      ),
      "[REDACTED PRIVATE KEY]",
    )
    .replace(new RegExp(apiKey, "gi"), "[REDACTED]")
    .replace(liveToken, (token: string) =>
      placeholderToken(token) ? token : "[REDACTED]",
    )
    .replace(
      urlCredential,
      (match, prefix: string, user: string, password: string) =>
        trivialPassword(user, password) ? match : `${prefix}[REDACTED]@`,
    )
    .replace(
      /(\b[A-Z][A-Z0-9_]*_TOKEN\s*[:=]\s*)["']?[A-Za-z0-9+/_-]{16,}={0,2}["']?/g,
      "$1[REDACTED]",
    )
    .replace(
      /(\bauthorization\s*:\s*bearer\s+)[A-Za-z0-9._~+/-]{16,}={0,2}/gi,
      "$1[REDACTED]",
    );
}
/**
 * The last `length` characters of `text`, redacted before it is cut: cutting
 * first could split a secret so the part left is too short to recognise.
 */
export function redactTail(text: string, length: number): string {
  return redact(text).slice(-length);
}
export function assertEndpoint(
  endpoint: string,
  policy: ProjectPolicy,
  localOnly = false,
): URL {
  const url = new URL(endpoint);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (url.username || url.password)
    throw new Error("Credentials in endpoint URLs are prohibited");
  if (!["http:", "https:"].includes(url.protocol))
    throw new Error("Unsupported endpoint protocol");
  if (localOnly && !loopback)
    throw new Error("Local providers must use loopback endpoints");
  if (
    !loopback &&
    (policy.inference === "local" ||
      policy.network === "deny" ||
      url.protocol !== "https:" ||
      !policy.allowedHosts.includes(url.hostname))
  )
    throw new Error(`Project policy denies endpoint ${url.hostname}`);
  return url;
}
/**
 * An OpenAI-compatible chat provider is always a cloud consumer, whatever
 * its address: it needs an endpoint, HTTPS, and a host the policy lists,
 * with no loopback exception.
 */
export function assertChatEndpoint(
  endpoint: string | undefined,
  policy: ProjectPolicy,
): URL {
  if (!endpoint)
    throw new Error("A chat provider needs its HTTPS endpoint configured");
  const url = assertEndpoint(endpoint, policy);
  if (url.protocol !== "https:" || !policy.allowedHosts.includes(url.hostname))
    throw new Error(
      `Project policy denies endpoint ${url.hostname}: a chat provider needs an HTTPS endpoint on a host in policy.allowedHosts`,
    );
  return url;
}
export function assertProvider(
  provider: ProviderConfig,
  policy: ProjectPolicy,
  effort?: string,
): void {
  if (!policy.providers.includes(provider.id))
    throw new Error(`Project policy does not allow provider ${provider.id}`);
  if (
    provider.kind !== "local" &&
    (policy.inference === "local" || policy.network === "deny")
  )
    throw new Error(
      "Offline policy excludes cloud and installed-agent workers",
    );
  if (effort && !(provider.efforts ?? []).includes(effort))
    throw new Error(`Unsupported effort ${effort} for ${provider.id}`);
  if (provider.kind === "local")
    assertEndpoint(
      provider.endpoint ?? "http://127.0.0.1:11434/v1",
      policy,
      true,
    );
  else if (provider.kind === "openai")
    assertEndpoint(provider.endpoint ?? "https://api.openai.com/v1", policy);
  else if (provider.kind === "anthropic")
    assertEndpoint(provider.endpoint ?? "https://api.anthropic.com", policy);
  else if (provider.kind === "chat")
    assertChatEndpoint(provider.endpoint, policy);
  const refusal =
    policy.maxCostUsd === null ? undefined : costBudgetRefusal(provider);
  if (refusal) throw new Error(refusal);
}
/**
 * Why a worker cannot run under a numeric cost cap, with the fix, or
 * undefined when it can. A local worker (loopback only) costs nothing, but
 * it still needs its zero prices recorded; provider-add replaces the stored
 * worker, so the fix repeats its other options. An installed agent reports
 * no cost the engine can enforce, so recorded prices never admit it.
 */
export function costBudgetRefusal(
  provider: ProviderConfig,
): string | undefined {
  if (
    (isApiKind(provider.kind) || provider.kind === "local") &&
    provider.inputCostPerMillion !== undefined &&
    provider.outputCostPerMillion !== undefined
  )
    return undefined;
  if (isInstalledKind(provider.kind))
    return `This provider cannot support the configured cost budget: an installed ${provider.kind} agent reports no cost the engine can enforce, so it cannot run under a numeric policy.maxCostUsd whatever prices are recorded for it. Use an openai, anthropic, chat or local worker with its prices recorded instead`;
  if (provider.kind === "local")
    return `This provider cannot support the configured cost budget until its prices are recorded. A local worker costs nothing, so record zero prices with graph-engine provider-add ${provider.id} local ${provider.model} --input-cost 0 --output-cost 0, repeating its other options such as --endpoint, since provider-add replaces the stored worker`;
  return "This provider cannot support the configured cost budget; configure pricing or use a metered API worker";
}
/** One mandatory memory as the cloud-export gate sees it. */
export interface MandatoryExportEntry {
  memoryId?: string;
  kind?: string;
  text: string;
  visibility: "private" | "shared";
  sources: { path: string }[];
}
// A refusal names at most this many memories, then counts the rest.
const NAMED_MEMORY_LIMIT = 10;
function namedMemories(clauses: string[]): string {
  const more = clauses.length - NAMED_MEMORY_LIMIT;
  return (
    clauses.slice(0, NAMED_MEMORY_LIMIT).join("; ") +
    (more > 0 ? `; and ${more} more` : "")
  );
}
const memoryName = (entry: MandatoryExportEntry): string =>
  entry.memoryId ? `memory ${entry.memoryId}` : "a memory without an ID";
/**
 * Why a mandatory memory cannot leave for a cloud consumer as it stands, or
 * null when only an operator's authorization of its exact text is missing.
 */
function mandatoryExportBlocker(
  entry: MandatoryExportEntry,
  policy: ProjectPolicy,
): "credential" | "unsourced" | "outside" | "private" | null {
  if (containsSecret(entry.text)) return "credential";
  if (entry.sources.length === 0) return "unsourced";
  if (
    entry.sources.some(
      (source) =>
        !isAllowedPath(source.path, policy, true) ||
        containsSecret(source.path),
    )
  )
    return "outside";
  return entry.visibility === "shared" ? null : "private";
}
/**
 * The refusal for mandatory memory that cannot be exported as it stands, or
 * null. It names each memory and the operator command that unblocks it. It
 * reaches the refused cloud client, so it never carries a memory's text, the
 * text's hash or a source path.
 */
export function unexportableMandatoryMemory(
  entries: MandatoryExportEntry[],
  policy: ProjectPolicy,
): string | null {
  const reasons = {
    credential: "has text that matches a credential pattern",
    unsourced: "has no source evidence",
    outside: "cites source evidence outside exportPaths",
  };
  const clauses: string[] = [];
  for (const entry of entries) {
    const blocker = mandatoryExportBlocker(entry, policy);
    if (!blocker) continue;
    const id = entry.memoryId ?? "<id>";
    clauses.push(
      blocker === "private"
        ? `${memoryName(entry)} is private: graph-engine memory-share ${id}, then authorize its export`
        : `${memoryName(entry)} ${reasons[blocker]}: an operator proposes a sourced replacement with graph-engine memory-add --kind ${entry.kind ?? "<constraint|requirement>"} --source <path>#L<start>-L<end> --supersedes ${id} "<text>", then accepts, shares and authorizes it`,
    );
  }
  return clauses.length
    ? `Mandatory memory is not exportable to this client. ${namedMemories(clauses)}. Local workers and clients receive it without export.`
    : null;
}
/**
 * The refusal for shared, sourced mandatory memory an operator has not
 * authorized for export in its exact current text, naming each memory and
 * the command that reviews and authorizes it.
 */
export function unauthorizedMandatoryMemory(
  entries: MandatoryExportEntry[],
): string {
  return `Mandatory memory has not been authorized for export to this client. An operator reviews each memory's exact text and SHA-256 with the command named here, then records consent by running it again with --sha256 <hex>: ${namedMemories(
    entries.map(
      (entry) =>
        `${memoryName(entry)}: graph-engine memory-export-authorize ${entry.memoryId ?? "<id>"}`,
    ),
  )}.`;
}
/**
 * Gate for memory-derived mandatory context leaving for a cloud consumer.
 * Missing provenance, private or out-of-policy memory, and any text an
 * operator has not authorized for export reject the whole packet; mandatory
 * text is never dropped to make an export succeed. With attributedOnly, every
 * mandatory string must come from memory (no caller-supplied acceptance text).
 */
export function assertMandatoryExport(
  packet: ContextPacket,
  policy: ProjectPolicy,
  options: { attributedOnly: boolean },
): void {
  const entries = packet.mandatorySources;
  if (!entries)
    throw new Error(
      "Mandatory context has no memory provenance; cloud export is refused",
    );
  const unexportable = unexportableMandatoryMemory(entries, policy);
  if (unexportable) throw new Error(unexportable);
  const unauthorized = entries.filter(
    (entry) =>
      entry.exportAuthorized !== true ||
      entry.textSha256 !==
        createHash("sha256").update(entry.text).digest("hex"),
  );
  if (unauthorized.length)
    throw new Error(unauthorizedMandatoryMemory(unauthorized));
  const attributed = new Set(entries.map((entry) => entry.text));
  if (
    options.attributedOnly &&
    packet.mandatory.some((text) => !attributed.has(text))
  )
    throw new Error(
      "Mandatory context has no memory provenance; cloud export is refused",
    );
}
/** How a worker learns which requested sources did not fit its budget. */
export const NOT_INCLUDED_WARNING =
  "Not included, because the context budget is full: ";
export function contextForProvider(
  packet: ContextPacket,
  provider: ProviderConfig,
  policy: ProjectPolicy,
): ContextPacket {
  assertProvider(provider, policy);
  if (provider.kind === "local") return packet;
  if (containsSecret(packet.query) || packet.mandatory.some(containsSecret))
    throw new Error("Task or mandatory context contains a potential secret");
  // Worker packets also carry the plan's acceptance criteria as mandatory text.
  assertMandatoryExport(packet, policy, { attributedOnly: false });
  return {
    ...packet,
    // A file name can hold a credential as well as its text, as the MCP
    // boundary also checks.
    items: packet.items.filter(
      (item) =>
        item.source &&
        isAllowedPath(item.source.path, policy, true) &&
        !containsSecret(item.source.path) &&
        !containsSecret(item.text),
    ),
    // Local diagnostics can contain non-exportable filenames, parser excerpts,
    // or native-loader paths. Do not forward free-form coverage metadata.
    coverage: {
      semantic: packet.coverage.semantic,
      graph:
        "Syntax-based relationships; limited to explicitly exportable files.",
      warnings: [
        "Cloud packet includes only explicitly exportable source-backed items.",
        "Local indexing diagnostics are not exported.",
        "Token counts remain conservative estimates, not provider-reported usage.",
        // Names only files the worker requested, which were checked as
        // exportable before this note was written.
        ...packet.coverage.warnings.filter((warning) =>
          warning.startsWith(NOT_INCLUDED_WARNING),
        ),
      ],
    },
  };
}
export function assertPublication(
  policy: ProjectPolicy,
  branch: string,
  remoteHost = "github.com",
): void {
  if (
    /(?:^|\/)(?:main|master)$/.test(branch) ||
    branch.startsWith("-") ||
    !/^[a-zA-Z0-9_./-]+$/.test(branch)
  )
    throw new Error(
      "Publishing to main/master or an invalid branch is prohibited",
    );
  if (policy.publication === "none") throw new Error("Publication is disabled");
  if (
    policy.publication === "draft-pr" &&
    (policy.network === "deny" || !policy.allowedHosts.includes(remoteHost))
  )
    throw new Error("Project policy denies GitHub publication");
}
/**
 * The USD cap hosted typed decisions are charged against: the decision-only
 * daily cap when the policy sets one (null means none), else maxCostUsd.
 */
export function decisionCostCap(
  policy: Pick<ProjectPolicy, "maxCostUsd" | "decisionMaxCostUsd">,
): number | null {
  return policy.decisionMaxCostUsd !== undefined
    ? policy.decisionMaxCostUsd
    : policy.maxCostUsd;
}
