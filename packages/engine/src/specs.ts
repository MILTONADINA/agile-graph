import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { safePath, wholeRepository } from "./policy.js";
import type { ProjectPolicy } from "@agile-graph/contracts";

/** Feature specs live here, one Markdown file per feature, grouped by area. */
export const SPECS_DIR = "specs";
export const SPEC_STATUSES = ["draft", "ready", "implemented"] as const;
export type SpecStatus = (typeof SPEC_STATUSES)[number];
const REQUIRED_SECTIONS = [
  "Problem",
  "Acceptance criteria",
  "Security considerations",
  "Non-goals",
] as const;
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface SpecTestLink {
  path: string;
  name: string;
}
export interface SpecCriterion {
  id: string;
  text: string;
  tests: SpecTestLink[];
}
export interface Spec {
  path: string;
  title: string;
  id: string;
  status: string;
  area: string;
  epic?: string;
  sections: Record<string, string>;
  criteria: SpecCriterion[];
  /**
   * Lines in "Acceptance criteria" that start like a criterion (`- AC<n>`)
   * but are not in the form `- AC<n>: text`, so no criterion was read from
   * them; `line` counts from 1 in the file (#318).
   */
  malformed: { line: number; text: string }[];
}

/**
 * Reads a spec written as plain Markdown:
 *
 *     # Title
 *     - ID: slug
 *     - Status: draft | ready | implemented
 *     - Area: slug
 *     - Epic: optional text
 *     ## Problem / ## Acceptance criteria / ## Security considerations / ## Non-goals
 *     - AC1: criterion text
 *       wrapped text and nested bullets, part of the criterion
 *       - Test: path/to/file.test.ts :: exact test name
 */
/**
 * Tracks Markdown code fences line by line, matched by delimiter as in
 * CommonMark: a fence opens with three or more backticks or tildes, and only
 * a line of the same character, at least as long and with no info string,
 * closes it. A four-backtick block can therefore hold a three-backtick
 * example. Fences indented under a list item count, as in a criterion.
 */
class Fences {
  private opened: { char: string; length: number } | undefined;
  /** Whether the lines read so far leave a fence open. */
  get inside(): boolean {
    return this.opened !== undefined;
  }
  /** Reads one line; true when it opens or closes a fence. */
  read(line: string): boolean {
    const delimiter = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (!delimiter) return false;
    const run = delimiter[1]!,
      info = delimiter[2]!;
    if (!this.opened) {
      // A backtick fence's info string may not contain a backtick.
      if (run[0] === "`" && info.includes("`")) return false;
      this.opened = { char: run[0]!, length: run.length };
      return true;
    }
    if (
      run[0] !== this.opened.char ||
      run.length < this.opened.length ||
      info.trim()
    )
      return false;
    this.opened = undefined;
    return true;
  }
}

export function parseSpec(relativePath: string, text: string): Spec {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const title =
    lines
      .find((line) => line.startsWith("# "))
      ?.slice(2)
      .trim() ?? "";
  // No prototype: a "## __proto__" heading must be a section like any other,
  // not a write to the object's prototype that silently drops its body.
  const meta: Record<string, string> = Object.create(null);
  const sections: Record<string, string[]> = Object.create(null);
  let section: string | undefined;
  // Every line after a heading belongs to its section, so a section line's
  // file line number is its heading's plus its offset.
  const sectionStart: Record<string, number> = Object.create(null);
  const fences = new Fences();
  for (const [index, line] of lines.entries()) {
    // Example Markdown inside a code fence is text, never structure.
    if (fences.read(line) || fences.inside) {
      if (section) sections[section]!.push(line);
      continue;
    }
    const heading = /^## (.+)$/.exec(line);
    if (heading) {
      section = heading[1]!.trim();
      sections[section] = [];
      sectionStart[section] = index + 1;
      continue;
    }
    if (section) sections[section]!.push(line);
    else {
      const field = /^- ([A-Za-z]+): (.*)$/.exec(line);
      if (field) meta[field[1]!.toLowerCase()] = field[2]!.trim();
    }
  }
  const criteria: SpecCriterion[] = [];
  const malformed: Spec["malformed"] = [];
  // After a malformed criterion line, test links belong to no criterion
  // until the next well-formed one, rather than to the one before it.
  let orphaned = false;
  const firstCriterionLine = (sectionStart["Acceptance criteria"] ?? 0) + 1;
  // The criterion that indented lines still belong to. Its wrapped lines and
  // nested bullets are part of what a worker must satisfy, so they are kept;
  // only a line back at the margin ends it. Blank lines do not, so a nested
  // list separated by an empty line stays with its criterion.
  let open: SpecCriterion | undefined;
  const criterionFences = new Fences();
  for (const [offset, line] of (
    sections["Acceptance criteria"] ?? []
  ).entries()) {
    // A fenced block indented under a criterion is part of what it asks for,
    // so its lines, delimiters included, are kept as text; nothing inside a
    // fence is ever read as a criterion or a test link. A fence opened at
    // the margin ends the criterion, like any other margin line.
    const wasInside = criterionFences.inside;
    const delimiter = criterionFences.read(line);
    if (delimiter && !wasInside && !/^\s/.test(line)) open = undefined;
    if (delimiter || criterionFences.inside) {
      if (open && line.trim()) open.text += ` ${line.trim()}`;
      continue;
    }
    const criterion = /^- (AC\d+[a-z]?): (.+)$/.exec(line);
    if (criterion) {
      open = { id: criterion[1]!, text: criterion[2]!.trim(), tests: [] };
      criteria.push(open);
      orphaned = false;
      continue;
    }
    if (/^- AC\d/.test(line)) {
      malformed.push({
        line: firstCriterionLine + offset,
        text: line.slice(0, 80),
      });
      open = undefined;
      orphaned = true;
      continue;
    }
    const test = /^\s+- Test: (.+?) :: (.+)$/.exec(line);
    if (test) {
      // As before, a test link belongs to the last criterion listed.
      if (!orphaned)
        criteria.at(-1)?.tests.push({
          path: test[1]!.trim(),
          name: test[2]!.trim(),
        });
      continue;
    }
    if (!line.trim()) continue;
    // Joined with single spaces, as Markdown joins a wrapped paragraph; a
    // nested bullet keeps its "- " so the list still reads as one.
    if (/^\s/.test(line) && open) open.text += ` ${line.trim()}`;
    else open = undefined;
  }
  return {
    path: relativePath,
    title,
    id: meta.id ?? "",
    status: meta.status ?? "",
    area: meta.area ?? "",
    ...(meta.epic ? { epic: meta.epic } : {}),
    sections: Object.fromEntries(
      Object.entries(sections).map(([name, body]) => [
        name,
        body.join("\n").trim(),
      ]),
    ),
    criteria,
    malformed,
  };
}

export interface SpecClarification {
  section: string;
  question: string;
}

/**
 * The open questions written inline as `[NEEDS CLARIFICATION: question]` in
 * the sections a plan is built from, matched in any case and also without a
 * colon or a question, as `[NEEDS CLARIFICATION]`. A guess at an open
 * question would become a worker's requirement, so a ready spec may not hold
 * any. Fenced code is an example, never an open question.
 */
export function clarifications(spec: Spec): SpecClarification[] {
  const found: SpecClarification[] = [];
  for (const section of REQUIRED_SECTIONS) {
    const fences = new Fences();
    const text = (spec.sections[section] ?? "")
      .split("\n")
      .filter((line) => !fences.read(line) && !fences.inside)
      .join("\n");
    // In any case, with or without a colon and a question.
    for (const match of text.matchAll(
      /\[\s*needs\s+clarification\b\s*:?([^\]]*)\]/gi,
    ))
      found.push({
        section,
        question:
          match[1]!.replace(/\s+/g, " ").trim() || "(no question written)",
      });
  }
  return found;
}

async function specFiles(root: string): Promise<string[]> {
  const files: string[] = [];
  const walk = async (relative: string) => {
    let entries;
    try {
      entries = await readdir(path.join(root, relative), {
        withFileTypes: true,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const child = `${relative}/${entry.name}`;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) await walk(child);
      else if (
        entry.isFile() &&
        entry.name.endsWith(".md") &&
        entry.name !== "README.md"
      )
        files.push(child);
    }
  };
  await walk(SPECS_DIR);
  return files;
}

/**
 * Source text with its `//` and `/* *\/` comments blanked out, keeping line
 * breaks. Quotes and template literals are skipped, so a glob such as
 * `"**\/*.md"` inside a string is not mistaken for the start of a comment
 * that would hide every test after it.
 */
export function withoutComments(text: string): string {
  let out = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    const next = text[index + 1];
    if (char === '"' || char === "'" || char === "`") {
      let end = index + 1;
      while (end < text.length && text[end] !== char) {
        if (text[end] === "\\") end++;
        else if (char !== "`" && text[end] === "\n") break;
        end++;
      }
      out += text.slice(index, end + 1);
      index = end + 1;
    } else if (
      char === "/" &&
      next !== "/" &&
      next !== "*" &&
      regexMayStart(text, index)
    ) {
      // A regex literal is copied whole, so a quote in it opens no string.
      let end = index + 1;
      let inClass = false;
      while (end < text.length && text[end] !== "\n") {
        if (text[end] === "\\") end++;
        else if (text[end] === "[") inClass = true;
        else if (text[end] === "]") inClass = false;
        else if (text[end] === "/" && !inClass) break;
        end++;
      }
      if (text[end] === "/") {
        out += text.slice(index, end + 1);
        index = end + 1;
      } else {
        out += char;
        index++;
      }
    } else if (char === "\\") {
      // Outside strings a backslash escapes a regex character, so `\//`
      // ends a regex rather than starting a comment.
      out += text.slice(index, index + 2);
      index += 2;
    } else if (char === "/" && next === "/") {
      const end = text.indexOf("\n", index);
      const stop = end === -1 ? text.length : end;
      out += " ".repeat(stop - index);
      index = stop;
    } else if (char === "/" && next === "*") {
      const end = text.indexOf("*/", index + 2);
      const stop = end === -1 ? text.length : end + 2;
      out += text.slice(index, stop).replace(/[^\n]/g, " ");
      index = stop;
    } else {
      out += char;
      index++;
    }
  }
  return out;
}

/**
 * Whether a test file defines a runnable test with exactly this name: an
 * `it(`/`test(` call (optionally `.only`, `.concurrent`, `.each(...)`, or a
 * platform `skipIf(...)`/`runIf(...)`) whose first argument is the name.
 * Skipped or todo tests, comments and longer names do not count.
 */
export function definesTest(text: string, name: string): boolean {
  const quoted = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const modifiers =
    "(?:\\.(?:only|concurrent|sequential))?(?:\\.(?:each|skipIf|runIf)\\((?:[^()]|\\([^()]*\\))*\\))?";
  // Commented-out tests do not run, so comments are removed first.
  const code = withoutComments(text);
  return new RegExp(
    `(?:^|[^.\\w])(?:it|test)${modifiers}\\(\\s*(["'\`])${quoted}\\1`,
    "m",
  ).test(code);
}

// A gate's condition: runIf(X === "1"), skipIf(!(X === "1")) or
// skipIf(X !== "1") all need X set to "1".
const GATE =
  "\\.(runIf|skipIf)\\(\\s*(!?)\\(?\\s*process\\.env\\.([A-Za-z0-9_]+)\\s*(===|!==)\\s*[\"'`]1[\"'`]\\s*\\)?\\s*\\)";
function switchOf(kind: string, negated: string, variable: string, op: string) {
  const needsSet =
    kind === "runIf"
      ? negated !== "!" && op === "==="
      : (negated === "!" && op === "===") || (negated !== "!" && op === "!==");
  return needsSet ? variable : undefined;
}

/**
 * The environment switch a linked test needs to run: declared on the test
 * (`it.runIf(process.env.NAME === "1")("name", ...)`, or `test.`, or the
 * `skipIf` forms), or on a `describe` block that contains it.
 */
/**
 * Marks every offset inside a comment or a string, template or regex literal
 * (delimiters included), in one left-to-right pass, so text written there is
 * never read as structure and a `/*` inside a regex is not a comment (#319).
 */
function literalOffsets(code: string): Uint8Array {
  const inside = new Uint8Array(code.length + 1);
  let index = 0;
  while (index < code.length) {
    const char = code[index]!;
    if (char === '"' || char === "'" || char === "`") {
      let end = index + 1;
      while (end < code.length && code[end] !== char) {
        if (code[end] === "\\") end++;
        else if (char !== "`" && code[end] === "\n") break;
        end++;
      }
      inside.fill(1, index, Math.min(end + 1, code.length));
      index = end + 1;
    } else if (char === "/" && code[index + 1] === "/") {
      const end = code.indexOf("\n", index);
      const stop = end === -1 ? code.length : end;
      inside.fill(1, index, stop);
      index = stop;
    } else if (char === "/" && code[index + 1] === "*") {
      const end = code.indexOf("*/", index + 2);
      const stop = end === -1 ? code.length : end + 2;
      inside.fill(1, index, stop);
      index = stop;
    } else if (char === "/" && regexMayStart(code, index)) {
      // A regex literal: up to the next unescaped `/` outside a class.
      let end = index + 1;
      let inClass = false;
      while (end < code.length && code[end] !== "\n") {
        if (code[end] === "\\") end++;
        else if (code[end] === "[") inClass = true;
        else if (code[end] === "]") inClass = false;
        else if (code[end] === "/" && !inClass) break;
        end++;
      }
      if (code[end] === "/") {
        inside.fill(1, index, end + 1);
        index = end + 1;
      } else index++;
    } else if (char === "\\") index += 2;
    else index++;
  }
  return inside;
}

/** Whether a `/` here starts a regex: nothing before it ends a value. */
function regexMayStart(code: string, at: number): boolean {
  const before = code.slice(Math.max(0, at - 16), at).trimEnd();
  // `x++ / 2`: a postfix increment or decrement ends a value.
  if (/[\w$)\]]\s*(?:\+\+|--)$/.test(before)) return false;
  return (
    before === "" ||
    /[(,=:[!&|?{};+\-*%<>~^]$/.test(before) ||
    /(?:^|[^\w$])(?:return|typeof|case|in|of|delete|void|yield|await)$/.test(
      before,
    )
  );
}

export function testSwitch(source: string, name: string): string | undefined {
  // Comments and code inside literals neither define nor gate a test.
  const text = source;
  const literal = literalOffsets(text);
  const quoted = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // The first match whose `it` or `test` is code, not text inside a string.
  const outside = (pattern: RegExp) =>
    [...text.matchAll(pattern)].find(
      (match) => !literal[match.index + match[0].search(/(?:it|test)\b/)],
    );
  const own = outside(
    new RegExp(
      `(?:^|[^.\\w])(?:it|test)${GATE}\\(\\s*(["'\`])${quoted}\\5`,
      "gm",
    ),
  );
  if (own) return switchOf(own[1]!, own[2]!, own[3]!, own[4]!);
  const at = outside(
    new RegExp(
      `(?:^|[^.\\w])(?:it|test)(?:\\.\\w+(?:\\([^)]*\\))?)?\\(\\s*(["'\`])${quoted}\\1`,
      "gm",
    ),
  )?.index;
  if (at === undefined) return undefined;
  // The innermost gated describe block whose braces enclose the test.
  const blocks = new RegExp(`(?:^|[^.\\w])describe${GATE}\\(`, "gm");
  // One linear pass pairs every brace and records the next opening brace at
  // each offset, so many gated blocks cost no more than one scan.
  const closeOf = new Int32Array(text.length + 1).fill(-1);
  const nextOpen = new Int32Array(text.length + 1).fill(-1);
  const stack: number[] = [];
  for (let index = 0; index < text.length; index++) {
    if (literal[index]) continue;
    if (text[index] === "{") stack.push(index);
    else if (text[index] === "}" && stack.length) closeOf[stack.pop()!] = index;
  }
  for (let index = text.length - 1; index >= 0; index--)
    nextOpen[index] =
      text[index] === "{" && !literal[index] ? index : nextOpen[index + 1]!;
  let found: string | undefined;
  for (const match of text.matchAll(blocks)) {
    // A match may begin with the character before `describe`.
    if (literal[match.index + match[0].indexOf("describe")]) continue;
    const open = nextOpen[match.index + match[0].length]!;
    if (open < 0 || open > at) continue;
    const close = closeOf[open]!;
    if (close > at)
      found = switchOf(match[1]!, match[2]!, match[3]!, match[4]!) ?? found;
  }
  return found;
}

/**
 * Whether a workflow step runs a test file with an environment switch set:
 * the step's text names the file (as its package-relative tests/ path) and
 * sets the variable to "1". A light reading of the workflow text, not YAML.
 */
export function ciRunsWithSwitch(
  workflows: readonly string[],
  file: string,
  variable: string,
): boolean {
  const local = file.replace(/^.*?(?=tests\/)/, "");
  const setting = new RegExp(`\\b${variable}:\\s*["']?1["']?\\s*$`, "m");
  return workflows.some((workflow) =>
    workflow
      .split(/\n\s*- (?=name:|uses:|run:)/)
      .some((step) => step.includes(local) && setting.test(step)),
  );
}

export interface SpecReport {
  specs: {
    path: string;
    id: string;
    title: string;
    status: string;
    criteria: number;
    linked: number;
  }[];
  errors: string[];
}

/**
 * Checks every spec: required fields and sections, unique IDs, and for
 * implemented specs that each acceptance criterion links at least one test
 * whose file exists and contains the named test.
 */
export async function checkSpecs(
  root: string,
  policy: ProjectPolicy,
): Promise<SpecReport> {
  const errors: string[] = [];
  const specs: SpecReport["specs"] = [];
  const ids = new Map<string, string>();
  const fileText = new Map<string, string | null>();
  const readTestFile = async (file: string): Promise<string | null> => {
    if (!fileText.has(file)) {
      let text: string | null = null;
      try {
        // Symlinks, escapes and excluded or protected paths never count;
        // tests may sit outside a working set.
        const absolute = await safePath(root, file, wholeRepository(policy));
        if ((await stat(absolute)).isFile())
          text = await readFile(absolute, "utf8");
      } catch {
        text = null;
      }
      fileText.set(file, text);
    }
    return fileText.get(file)!;
  };
  // CI workflows, when the repository has any, decide whether a test that
  // only runs behind an environment switch counts as proof.
  // Only a missing directory means "no CI". Any other read error is a
  // problem: an unreadable directory counts as no workflows and an
  // unreadable file is left out, so neither verifies a switched test (#274).
  const workflowDir = path.join(root, ".github", "workflows");
  const unreadable = (where: string, error: unknown) =>
    errors.push(
      `${where}: cannot be read (${(error as NodeJS.ErrnoException).code ?? "error"}), so CI cannot be checked for tests behind an environment switch`,
    );
  let readable: string[] | undefined;
  try {
    const names = await readdir(workflowDir);
    readable = [];
    for (const name of names.filter((entry) => /\.ya?ml$/.test(entry)).sort())
      try {
        readable.push(await readFile(path.join(workflowDir, name), "utf8"));
      } catch (error) {
        unreadable(`.github/workflows/${name}`, error);
      }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      unreadable(".github/workflows", error);
      readable = [];
    }
  }
  const workflows = readable;
  for (const file of await specFiles(root)) {
    const spec = parseSpec(file, await readFile(path.join(root, file), "utf8"));
    const problem = (message: string) => errors.push(`${file}: ${message}`);
    if (!spec.title) problem("missing a '# Title' line");
    if (!SLUG.test(spec.id))
      problem("ID must be lowercase letters, digits and hyphens");
    else if (ids.has(spec.id))
      problem(`ID ${spec.id} is also used by ${ids.get(spec.id)}`);
    else ids.set(spec.id, file);
    if (path.posix.basename(file, ".md") !== spec.id)
      problem(`file name must be ${spec.id}.md`);
    if (!(SPEC_STATUSES as readonly string[]).includes(spec.status))
      problem(`Status must be one of ${SPEC_STATUSES.join(", ")}`);
    if (!SLUG.test(spec.area)) problem("Area must be a lowercase slug");
    else if (path.posix.dirname(file) !== `${SPECS_DIR}/${spec.area}`)
      problem(`must live in ${SPECS_DIR}/${spec.area}/`);
    for (const section of REQUIRED_SECTIONS)
      if (!spec.sections[section]) problem(`missing '## ${section}' section`);
    for (const bad of spec.malformed)
      problem(
        `line ${bad.line} is not a criterion: write it as '- AC<n>: text' (${JSON.stringify(bad.text)})`,
      );
    const seen = new Set<string>();
    for (const criterion of spec.criteria) {
      if (seen.has(criterion.id)) problem(`${criterion.id} is listed twice`);
      seen.add(criterion.id);
    }
    if (spec.status !== "draft" && !spec.criteria.length)
      problem("a ready or implemented spec needs at least one AC line");
    // A draft may still hold open questions; answering them is what makes
    // it ready.
    if (spec.status !== "draft")
      for (const open of clarifications(spec))
        problem(
          `needs clarification in '## ${open.section}': ${open.question}`,
        );
    let linked = 0;
    for (const criterion of spec.criteria) {
      let verified = 0;
      const unrun: string[] = [];
      for (const test of criterion.tests) {
        const text = await readTestFile(test.path);
        if (text === null)
          problem(`${criterion.id} links ${test.path}, which does not exist`);
        else if (!definesTest(text, test.name))
          problem(
            `${criterion.id} links "${test.name}", which ${test.path} does not contain`,
          );
        else {
          const variable = workflows && testSwitch(text, test.name);
          if (variable && !ciRunsWithSwitch(workflows, test.path, variable))
            unrun.push(`"${test.name}" (needs ${variable}=1)`);
          else verified++;
        }
      }
      if (verified) linked++;
      else if (spec.status === "implemented")
        problem(
          unrun.length
            ? `${criterion.id} links only tests that no CI step runs: ${unrun.join(", ")}`
            : `${criterion.id} has no verified test link`,
        );
    }
    specs.push({
      path: file,
      id: spec.id,
      title: spec.title,
      status: spec.status,
      criteria: spec.criteria.length,
      linked,
    });
  }
  return { specs, errors };
}

/** The Markdown for a new draft spec. */
export function specTemplate(options: {
  id: string;
  title: string;
  area: string;
  epic?: string;
}): string {
  if (!SLUG.test(options.id) || !SLUG.test(options.area))
    throw new Error(
      "ID and area must be lowercase letters, digits and hyphens",
    );
  const title = options.title.trim();
  if (!title || /[\r\n]/.test(title)) throw new Error("Give a one-line title");
  if (options.epic && /[\r\n]/.test(options.epic))
    throw new Error("Give a one-line epic");
  return [
    `# ${title}`,
    "",
    `- ID: ${options.id}`,
    "- Status: draft",
    `- Area: ${options.area}`,
    ...(options.epic ? [`- Epic: ${options.epic.trim()}`] : []),
    "",
    "<!-- Write an open question inline as [NEEDS CLARIFICATION: the question]. A draft may hold them; spec-check and plan refuse a ready spec until each is answered. -->",
    "",
    "## Problem",
    "",
    "Who needs what, and why. Describe the behaviour, not the implementation.",
    "",
    "## Acceptance criteria",
    "",
    "- AC1: One observable, testable outcome.",
    "",
    "Under each criterion, link the tests that prove it once they exist, as",
    "an indented `- Test: <path> :: <exact test name>` line.",
    "",
    "## Security considerations",
    "",
    "Trust boundaries, inputs from outside, secrets, permissions, and abuse cases.",
    "",
    "## Non-goals",
    "",
    "What this spec deliberately does not cover.",
    "",
  ].join("\n");
}

/** The objective and acceptance criteria a plan takes from a spec. */
export function planFromSpec(spec: Spec): {
  objective: string;
  acceptance: string[];
} {
  if (!["ready", "implemented"].includes(spec.status))
    throw new Error(
      `Spec ${spec.id} is ${spec.status || "unmarked"}; mark it ready before planning`,
    );
  if (!spec.criteria.length)
    throw new Error(`Spec ${spec.id} has no acceptance criteria`);
  const open = clarifications(spec);
  if (open.length)
    throw new Error(
      `Spec ${spec.id} has ${open.length} open ${open.length === 1 ? "question" : "questions"} marked NEEDS CLARIFICATION; answer ${open.length === 1 ? "it" : "them"} in the spec before planning: ${open.map((entry) => `${entry.question} (${entry.section})`).join("; ")}`,
    );
  const security = spec.sections["Security considerations"];
  return {
    objective: [
      `${spec.title} (spec ${spec.path})`,
      "",
      spec.sections.Problem ?? "",
      ...(security ? ["", `Security considerations: ${security}`] : []),
      ...(spec.sections["Non-goals"]
        ? ["", `Non-goals: ${spec.sections["Non-goals"]}`]
        : []),
    ]
      .join("\n")
      .trim(),
    acceptance: spec.criteria.map(
      (criterion) => `${criterion.id}: ${criterion.text}`,
    ),
  };
}
