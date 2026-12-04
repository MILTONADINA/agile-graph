import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

// Every YAML line break, not only LF, so a lone CR or NEL cannot hide a line.
const LINE_BREAK = /\r\n|[\n\r\u0085\u2028\u2029]/;
const root = fileURLToPath(new URL("../", import.meta.url));
const workflowDir = `${root}.github/workflows/`;
const workflows = readdirSync(workflowDir)
  .filter((name) => /\.ya?ml$/.test(name))
  .map((name) => ({
    name,
    lines: readFileSync(workflowDir + name, "utf8").split(LINE_BREAK),
  }));

// Statements split on shell separators so `a || { b; }` is checked per command.
function commands(line) {
  return line
    .replace(/\s#.*$/, "")
    .replace(/^\s*(-\s+)?(run:\s*)?/, "")
    .split(/\|\||&&|;|\{|\}/)
    .map((part) => part.trim().replace(/^(\w+=\S*\s+)+/, ""))
    .filter(Boolean);
}

// Workflow jobs: the lines under each two-space-indented key below `jobs:`.
function jobs(workflow) {
  const result = [];
  let inJobs = false;
  workflow.lines.forEach((line, index) => {
    if (/^jobs:\s*$/.test(line)) inJobs = true;
    else if (/^\S/.test(line)) inJobs = false;
    const header = inJobs && /^ {2}([\w-]+):\s*$/.exec(line);
    if (header)
      result.push({ name: `${workflow.name}:${header[1]}`, entries: [] });
    else if (inJobs && result.length > 0)
      result.at(-1).entries.push({ line, number: index + 1 });
  });
  return result;
}

// npm's install and clean-install commands with every alias npm accepts.
const NPM_INSTALL =
  /^(ci|clean-install|ic|install-clean|isntall-clean|cit|clean-install-test|install-ci-test|it|install-test|add|i|in|ins|inst|insta|instal|install|isnt|isnta|isntal|isntall)$/;
// The words of an install command, or undefined when it installs nothing.
// A wrapper (`sudo`, `env`, `if`, a subshell) may come before the client and
// npm's options before its subcommand, so the client may be any word and the
// subcommand any later word before `--`. Any yarn, pnpm or bun command counts.
function installWords(command) {
  const all = command.replace(/[()]/g, " ").trim().split(/\s+/);
  const start = all.findIndex((word) => /^(npm|yarn|pnpm|bun)$/.test(word));
  if (start === -1) return undefined;
  const words = all.slice(start);
  if (words[0] !== "npm") return words;
  const end = words.indexOf("--");
  const args = end === -1 ? words.slice(1) : words.slice(1, end);
  return args.some((word) => NPM_INSTALL.test(word)) ? words : undefined;
}

// Only the npm client itself may be installed globally without the flag.
function globalNpmClient(words) {
  const operands = words.slice(1).filter((word) => !word.startsWith("-"));
  return (
    words[0] === "npm" &&
    words.some((word) => word === "-g" || word === "--global") &&
    operands.length === 2 &&
    NPM_INSTALL.test(operands[0]) &&
    /^npm@[\w.-]+$/.test(operands[1])
  );
}

function installCommands(job) {
  const found = [];
  for (const { line, number } of job.entries) {
    if (/^\s*#/.test(line)) continue;
    for (const command of commands(line)) {
      const words = installWords(command);
      if (words && !globalNpmClient(words)) {
        found.push({ command, words, line: number });
      }
    }
  }
  return found;
}

// Why an install may run lifecycle scripts, or undefined when it cannot.
function installProblem({ command, words }) {
  if (words[0] !== "npm")
    return `uses "${command}"; use npm ci --ignore-scripts`;
  const flags = words.filter((word) => /ignore[-_]scripts/i.test(word));
  if (
    !flags.includes("--ignore-scripts") ||
    flags.some((f) => f !== "--ignore-scripts")
  ) {
    return `runs "${command}" without --ignore-scripts`;
  }
  return undefined;
}

export function installProblems(text) {
  const entries = text
    .split(LINE_BREAK)
    .map((line, index) => ({ line, number: index + 1 }));
  return installCommands({ entries })
    .map((found) => {
      const problem = installProblem(found);
      return problem && `${found.line}: ${problem}`;
    })
    .filter(Boolean);
}

function rebuildAllowlists(job) {
  const lists = [];
  for (const { line, number } of job.entries) {
    if (/^\s*#/.test(line)) continue;
    for (const command of commands(line)) {
      const match = /^npm\s+rebuild\b(.*)$/.exec(command);
      if (match) {
        lists.push({
          line: number,
          list: match[1].trim().split(/\s+/).filter(Boolean).sort(),
        });
      }
    }
  }
  return lists;
}

function lockfileInstallScriptPackages() {
  const lock = JSON.parse(readFileSync(`${root}package-lock.json`, "utf8"));
  const names = new Set();
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path.startsWith("node_modules/") && entry.hasInstallScript) {
      names.add(
        path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length),
      );
    }
  }
  return [...names].sort();
}

test("the install check reads npm aliases, wrappers and option order", () => {
  for (const line of [
    "npm clean-install",
    "npm ic",
    "npm cit",
    "npm it",
    "npm isntall",
    "npm in left-pad",
    "npm --prefix packages/engine ci",
    "npm -w @agile-graph/engine install",
    "sudo npm ci",
    "env CI=1 npm ci",
    "time npm ci",
    "command npm ci",
    "timeout 600 npm ci",
    "(npm ci)",
    "if npm ci; then true; fi",
    "npm ci --ignore-scripts --ignore-scripts=false",
    "npm ci --ignore-scripts --no-ignore-scripts",
    "npm install -g npm@11.16.0 left-pad",
  ]) {
    assert.ok(
      installProblems(`      - run: ${line}\n`).length >= 1,
      `refused: ${line}`,
    );
  }
  for (const line of [
    "npm ci --ignore-scripts",
    "npm --prefix packages/engine ci --ignore-scripts",
    "npm install -g npm@11.16.0",
    "npm run build",
    "npm rebuild esbuild fsevents onnxruntime-node protobufjs",
    "npm test -w @agile-graph/engine -- -t 'it is installed in ci'",
  ]) {
    assert.deepEqual(installProblems(`      - run: ${line}\n`), [], line);
  }
});

test("every workflow dependency install ignores lifecycle scripts", () => {
  let total = 0;
  for (const workflow of workflows) {
    for (const job of jobs(workflow)) {
      for (const found of installCommands(job)) {
        total += 1;
        const problem = installProblem(found);
        assert.equal(
          problem,
          undefined,
          `${job.name}:${found.line} ${problem}`,
        );
      }
    }
  }
  assert.ok(total > 0, "expected at least one npm ci in the workflows");
});

test("each job that installs rebuilds exactly the allowlist", () => {
  const expected = lockfileInstallScriptPackages();
  assert.ok(expected.length > 0, "lockfile lists no install-script packages");
  for (const workflow of workflows) {
    for (const job of jobs(workflow)) {
      if (installCommands(job).length === 0) continue;
      const lists = rebuildAllowlists(job);
      assert.ok(
        lists.length > 0,
        `${job.name} installs without an npm rebuild`,
      );
      for (const { line, list } of lists) {
        assert.deepEqual(
          list,
          expected,
          `${job.name}:${line} rebuild list differs from package-lock.json install-script packages`,
        );
      }
    }
  }
});
