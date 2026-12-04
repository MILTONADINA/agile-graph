import { describe, it, expect, afterEach, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  rename,
  writeFile,
  readFile,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import {
  DEFAULT_POLICY,
  type ExecutionPlan,
  type ProjectConfig,
  type RunRecord,
} from "@agile-graph/contracts";
import {
  initializeProject,
  configureProvider,
  loadProject,
  projectDataDir,
  PROJECT_FILE,
} from "../src/project.js";
import { GraphEngine } from "../src/service.js";
import { stoppedAtReview } from "../src/overview.js";
import { classifyError } from "../src/feedback.js";
import { findingSignature } from "../src/workers/review.js";
import { similarFilesNote } from "../src/execution/requested-sources.js";
import { viewing, viewingEdits } from "./worker-view.js";
import { applyProposal } from "../src/execution/workspace.js";
import { invokeApiWorker, StructuredOutputError } from "../src/workers/api.js";
import { contextForProvider } from "../src/policy.js";
import type { WorkerResult } from "../src/workers/api.js";
import { findingId } from "../src/workers/review.js";
import { checked, writeJson } from "../src/util.js";
import * as util from "../src/util.js";
import { planSha256, RunStore } from "../src/store.js";
import { ContextEngine } from "../src/context/index.js";

const roots: string[] = [];
const engines: GraphEngine[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const engine of engines.splice(0)) await engine.close();
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
// Stands in for container checks in a test whose run stops before them, so
// the run starts without the check images on this machine.
const unreachedVerify = async (): Promise<never> => {
  throw new Error("This test's run does not reach its checks");
};
async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), "graph-execution-"));
  roots.push(root);
  await checked("git", ["init", "-b", "dev"], { cwd: root });
  await checked("git", ["config", "user.name", "Graph Test"], { cwd: root });
  await checked("git", ["config", "core.autocrlf", "false"], { cwd: root });
  await checked("git", ["config", "user.email", "test@example.invalid"], {
    cwd: root,
  });
  await writeFile(
    path.join(root, "math.cjs"),
    "exports.add = (a, b) => a - b;\n",
  );
  await writeFile(
    path.join(root, "math.test.cjs"),
    "const assert = require('node:assert/strict'); const {add} = require('./math.cjs'); assert.equal(add(2, 3), 5);\n",
  );
  const config = await initializeProject(root);
  config.policy.providers = ["local"];
  config.verification = [
    { image: "node:24-alpine", argv: ["node", "--test", "math.test.cjs"] },
  ];
  await writeJson(path.join(root, PROJECT_FILE), config);
  await checked("git", ["add", "."], { cwd: root });
  await checked("git", ["commit", "-m", "test: initial fixture"], {
    cwd: root,
  });
  const data = projectDataDir(config.projectId);
  roots.push(data);
  await configureProvider(data, {
    id: "local",
    kind: "local",
    model: "fixture",
    endpoint: "http://127.0.0.1:11434/v1",
  });
  return { root, config, data };
}
// Stands in for a `graph-engine run` process that reserved these runs as
// their owner and was then killed (SIGKILL, an out-of-memory kill or a
// closed terminal), so nothing finishes them. An engine that was already
// open, such as the dashboard's or an MCP server's, did its start-up
// recovery before they existed.
async function orphanRuns(
  data: string,
  projectId: string,
  runs: RunRecord[],
): Promise<void> {
  const moduleUrl = new URL("../src/store.ts", import.meta.url).href;
  const script = `
    import { RunStore } from ${JSON.stringify(moduleUrl)};
    const store = new RunStore(process.env.GRAPH_TEST_DATA_DIR, process.env.GRAPH_TEST_PROJECT_ID);
    await store.ownerReady();
    for (const run of JSON.parse(process.env.GRAPH_TEST_RUNS)) store.reserve(run, 100);
    process.stdout.write("READY\\n");
    process.stdin.resume();
  `;
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GRAPH_TEST_DATA_DIR: data,
        GRAPH_TEST_PROJECT_ID: projectId,
        GRAPH_TEST_RUNS: JSON.stringify(runs),
      },
      stdio: ["pipe", "pipe", "pipe"],
    },
  );
  const exited = once(child, "exit");
  try {
    const [chunk] = await once(child.stdout!, "data", {
      signal: AbortSignal.timeout(10000),
    });
    expect(String(chunk)).toContain("READY");
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await exited;
  }
}
describe("managed execution", () => {
  it("gives the worker a failing check's stdout even when stderr has unrelated warnings", async () => {
    const { root } = await fixture();
    const feedback: (string | undefined)[] = [];
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: viewing(["math.cjs"], async (input) => {
        feedback.push(input.feedback);
        return {
          model: "fixture",
          proposal: {
            summary: "Fix addition",
            requests: [],
            changes: [
              feedback.length === 1
                ? { path: "math.cjs", before: "a - b", after: "a * b" }
                : { path: "math.cjs", before: "a * b", after: "a + b" },
            ],
          },
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        };
      }),
      verify: async (workspace, checks, _policy, snapshotHash) => {
        const source = await readFile(path.join(workspace, "math.cjs"), "utf8");
        const passing = source.includes("a + b");
        return checks.map((check) => ({
          ...check,
          code: passing ? 0 : 1,
          stdout: passing ? "" : "COMPILATION ERROR math.cjs:1 wrong operator",
          stderr: "warning: cache directory is not writable",
          snapshotHash,
        }));
      },
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["The addition test passes"],
    });
    const result = await engine.wait((await engine.start(plan.id)).id);
    expect(result.status).toBe("succeeded");
    expect(feedback[1]).toContain(
      "COMPILATION ERROR math.cjs:1 wrong operator",
    );
    expect(feedback[1]).toContain("warning: cache directory is not writable");
  });

  it("returns an edit of a file the worker was never shown as feedback, then applies it once requested", async () => {
    const { root } = await fixture();
    const feedback: (string | undefined)[] = [];
    let calls = 0;
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: async (input) => {
        feedback.push(input.feedback);
        calls++;
        const edit = { path: "math.cjs", before: "a - b", after: "a + b" };
        const seen = input.context.items.some(
          (item) => item.source?.path === "math.cjs",
        );
        return {
          model: "fixture",
          proposal: {
            summary: "Fix addition",
            // Edit blind on the first call, then ask, then edit.
            requests: calls === 2 && !seen ? ["math.cjs"] : [],
            changes: calls === 2 && !seen ? [] : [edit],
          },
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        };
      },
      verify: async (workspace, checks, _policy, snapshotHash) => {
        const source = await readFile(path.join(workspace, "math.cjs"), "utf8");
        return checks.map((check) => ({
          ...check,
          code: source.includes("a + b") ? 0 : 1,
          stdout: "",
          stderr: "",
          snapshotHash,
        }));
      },
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["The addition test passes"],
    });
    const result = await engine.wait((await engine.start(plan.id)).id);
    expect(result.status).toBe("succeeded");
    expect(feedback[0] ?? "").toBe("");
    expect(feedback[1]).toContain("which were not shown to you");
    expect(feedback[1]).toContain("math.cjs#L1-L1");
  });

  it("warns when a plan may need more model calls than the run-wide turn budget", async () => {
    const { root } = await fixture();
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["The addition test passes"],
    });
    expect(engine.turnWarning(plan)).toBeUndefined();
    engine.config.policy.maxTurns = 2;
    expect(engine.turnWarning(plan)).toContain(
      "but policy.maxTurns allows 2 for the whole run",
    );
    // A raised limit needs a fresh plan, and voids resume and review-approve
    // for a run already started.
    expect(engine.turnWarning(plan)).toContain(
      "raise policy.maxTurns and plan again before starting",
    );
    expect(engine.turnWarning(plan)).toContain(
      "voids resume and review-approve",
    );
  });

  it("names each configured worker that cannot be used and why", async () => {
    const { root, data } = await fixture();
    await configureProvider(data, {
      id: "cloud",
      kind: "openai",
      model: "fixture",
    });
    const config = JSON.parse(
      await readFile(path.join(root, PROJECT_FILE), "utf8"),
    );
    config.policy.providers = [];
    await writeJson(path.join(root, PROJECT_FILE), config);
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
    });
    engines.push(engine);
    const plan = engine.createPlan({
      objective: "Fix addition",
      acceptance: ["The addition test passes"],
    });
    await expect(plan).rejects.toThrow(
      "No permitted worker is available. Configured workers that cannot be used: local: Project policy does not allow provider local (add it to policy.providers with graph-engine provider-enable local); cloud: Project policy does not allow provider cloud",
    );
    await expect(
      engine.createPlan({
        objective: "Fix addition",
        acceptance: ["The addition test passes"],
        providerId: "missing",
      }),
    ).rejects.toThrow("No permitted worker is available.");
  });
  it("requires security review for API-key and token identifiers in a real-task objective", async () => {
    const { root } = await fixture();
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: async () => {
        throw new Error("Stop after review scope is recorded");
      },
      verify: unreachedVerify,
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective:
        "Implement the regression in packages/engine/tests/cloud-export-prefixed-secret.regression.test.ts by changing only packages/engine/src/policy.ts. The containsSecret function must detect long literal assignments in unquoted namespaced SERVICE_API_KEY, quoted JSON key SERVICE_API_KEY, and camelCase serviceApiKey. It must not classify a generateAccessToken(user.id) function call as a secret.",
      acceptance: ["The regression test passes"],
    });
    const run = await engine.start(plan.id);
    await engine.wait(run.id);
    const scope = engine.store
      .events(run.id)
      .find((event) => event.type === "context.tools_completed");
    expect(scope?.data.reviewRequired).toBe("security");
  });

  it("stops repeated source requests when the worker receives no new evidence", async () => {
    const { root } = await fixture();
    let calls = 0;
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: async () => {
        calls++;
        return {
          model: "fixture",
          proposal: {
            summary: "Request the same full source again",
            requests: ["math.cjs"],
            changes: [],
          },
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        };
      },
      verify: async () => {
        throw new Error("Repeated requests must stop before verification");
      },
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix the addition bug in math.cjs",
      acceptance: ["The addition test passes"],
    });
    const run = await engine.start(plan.id);
    const result = await engine.wait(run.id);
    expect(result.status).toBe("failed");
    // The first repeat is answered with feedback; the second stops the run.
    expect(calls).toBe(3);
    expect(result.error).toMatch(/repeated.*source request/i);
  });
  // docs/worker-context-excerpts.md: requested evidence accumulates, an
  // oversized file returns an outline, ranges are served, and an edit to
  // lines of a partly seen file that were never shown becomes feedback.
  it("works through outlines, line ranges and patch feedback on a large file", async () => {
    const { root } = await fixture();
    const large = Array.from(
      // Over the default 16k-token budget even counted at 3 bytes a token.
      { length: 3600 },
      (_, index) => `exports.value${index + 1} = ${index + 1};`,
    ).join("\n");
    await writeFile(path.join(root, "large.cjs"), `${large}\n`);
    await checked("git", ["add", "large.cjs"], { cwd: root });
    await checked("git", ["commit", "-m", "test: large file"], { cwd: root });
    const received: {
      items: { path: string; kind: string; start: number; end: number }[];
      feedback?: string;
    }[] = [];
    const proposals = [
      { requests: ["math.test.cjs"], changes: [] },
      { requests: ["large.cjs"], changes: [] },
      { requests: ["large.cjs#L10-L12"], changes: [] },
      {
        requests: [],
        changes: [
          {
            path: "large.cjs",
            before: "exports.value600 = 600;",
            after: "exports.value600 = 601;",
          },
        ],
      },
      { requests: ["large.cjs#L600-L600"], changes: [] },
      {
        requests: [],
        changes: [
          {
            path: "large.cjs",
            before: "exports.value600 = 600;",
            after: "exports.value600 = 601;",
          },
        ],
      },
    ];
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: async (input) => {
        received.push({
          items: input.context.items.map((item) => ({
            path: item.source?.path ?? "",
            kind: item.kind,
            start: item.source?.startLine ?? 0,
            end: item.source?.endLine ?? 0,
          })),
          feedback: input.feedback,
        });
        return {
          model: "fixture",
          proposal: { summary: "Step", ...proposals[received.length - 1]! },
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        };
      },
      verify: async (_workspace, checks, _policy, snapshotHash) =>
        checks.map((check) => ({
          ...check,
          code: 0,
          stdout: "passed",
          stderr: "",
          snapshotHash,
        })),
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix the addition bug in math.cjs",
      acceptance: ["The addition test passes"],
    });
    const result = await engine.wait((await engine.start(plan.id)).id);
    expect(received).toHaveLength(6);
    const paths = (turn: number) => received[turn]!.items.map((i) => i.path);
    expect(paths(0)).toContain("math.cjs");
    // Earlier evidence is carried forward with each request.
    expect(paths(1)).toEqual(
      expect.arrayContaining(["math.cjs", "math.test.cjs"]),
    );
    expect(received[2]!.items).toContainEqual({
      path: "large.cjs",
      kind: "outline",
      start: 1,
      end: 3601,
    });
    expect(received[3]!.items).toContainEqual({
      path: "large.cjs",
      kind: "code",
      start: 10,
      end: 12,
    });
    expect(received[4]!.feedback).toContain(
      "The change to large.cjs edits lines 600-600, which were not shown to you",
    );
    expect(received[5]!.items).toContainEqual({
      path: "large.cjs",
      kind: "code",
      start: 600,
      end: 600,
    });
    expect(result.status).toBe("succeeded");
  });
  it("tells the worker a patched file does not exist instead of blaming its before text", async () => {
    const { root } = await fixture();
    await writeFile(path.join(root, "math.ts"), "export const d = a - b;\n");
    await checked("git", ["add", "math.ts"], { cwd: root });
    await checked("git", ["commit", "-m", "test: math"], { cwd: root });
    const feedback: (string | undefined)[] = [];
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: async (input) => {
        feedback.push(input.feedback);
        return {
          model: "fixture",
          proposal: {
            summary: "Edit",
            requests: [],
            changes: [
              {
                path: feedback.length === 1 ? "math.js" : "math.ts",
                before: "a - b",
                after: "a + b",
              },
            ],
          },
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        };
      },
      verify: async (_workspace, checks, _policy, snapshotHash) =>
        checks.map((check) => ({
          ...check,
          code: 0,
          stdout: "passed",
          stderr: "",
          snapshotHash,
        })),
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Add in math.ts",
      acceptance: ["d adds"],
    });
    const result = await engine.wait((await engine.start(plan.id)).id);
    expect(feedback).toHaveLength(2);
    expect(feedback[1]).toContain("Patch target does not exist: math.js");
    expect(feedback[1]).toContain("Create it");
    expect(feedback[1]).toContain("similar name: math.cjs, math.ts");
    expect(feedback[1]).not.toContain("exactly one matching");
    expect(classifyError(feedback[1]!)).toBe("missing-file");
    expect(result.status).toBe("succeeded");
  });
  it("suggests only readable files when a patched file does not exist", async () => {
    const run = async (
      files: Record<string, string>,
      policy: Record<string, unknown>,
      missing = "math.js",
      deleted: string[] = [],
    ) => {
      const { root, config } = await fixture();
      config.policy = { ...config.policy, ...policy };
      await writeJson(path.join(root, PROJECT_FILE), config);
      for (const [file, text] of Object.entries(files)) {
        await mkdir(path.dirname(path.join(root, file)), { recursive: true });
        await writeFile(path.join(root, file), text);
      }
      await checked("git", ["add", "."], { cwd: root });
      await checked("git", ["commit", "-m", "test: files"], { cwd: root });
      for (const file of deleted) await rm(path.join(root, file));
      const feedback: (string | undefined)[] = [];
      const engine = await GraphEngine.open(root, {
        dockerAvailable: async () => true,
        worker: async (input) => {
          feedback.push(input.feedback);
          return {
            model: "fixture",
            proposal: {
              summary: "Edit",
              requests: [],
              changes: [
                {
                  path: feedback.length === 1 ? missing : "math.cjs",
                  before: "a - b",
                  after: "a + b",
                },
              ],
            },
            usage: {
              inputTokens: 1,
              outputTokens: 1,
              cachedTokens: 0,
              costUsd: 0,
              estimated: false,
            },
          };
        },
        verify: async (_workspace, checks, _policy, snapshotHash) =>
          checks.map((check) => ({
            ...check,
            code: 0,
            stdout: "passed",
            stderr: "",
            snapshotHash,
          })),
      });
      engines.push(engine);
      const plan = await engine.createPlan({
        objective: "Add in math.cjs",
        acceptance: ["adds"],
      });
      await engine.wait((await engine.start(plan.id)).id);
      return feedback[1]!;
    };
    // At most three, the same name in other directories included; a file
    // with another base name is never suggested.
    const many = await run(
      {
        "math.ts": "x\n",
        "lib/math.js": "x\n",
        "src/math.js": "x\n",
        "other.ts": "x\n",
      },
      {},
    );
    const listed = many.split("similar name: ")[1]!.replace(/\.$/, "");
    expect(listed.split(", ")).toHaveLength(3);
    expect(listed).toContain("math.cjs");
    expect(listed).not.toContain("other.ts");
    // A file policy excludes or a cloud worker may not receive is never named.
    const excluded = await run(
      { "secrets/math.ts": "private\n", "src/math.ts": "x\n" },
      { excludedPaths: ["secrets/**"] },
    );
    expect(excluded).toContain("src/math.ts");
    expect(excluded).not.toContain("secrets/math.ts");
    // A credential-named directory, and a tracked file deleted from disk.
    const tokenDir = "gh" + "p_" + "Q7mZ2xK9vB4nR8tW3yL6pD1sF5hJ0cGa";
    const unreadable = await run(
      { [`${tokenDir}/math.ts`]: "x\n", "gone/math.ts": "x\n" },
      {},
      "math.js",
      ["gone/math.ts"],
    );
    expect(unreadable).not.toContain(tokenDir);
    expect(unreadable).not.toContain("gone/math.ts");
    const none = await run(
      { "secrets/util.ts": "private\n" },
      { excludedPaths: ["secrets/**"] },
      "util.js",
    );
    expect(none).toContain("No existing file has a similar name");
    expect(none).not.toContain("secrets");
  });
  it("suggests only exportable, non-credential files to a cloud worker", async () => {
    const { root, config } = await fixture();
    const tokenDir = "gh" + "p_" + "Q7mZ2xK9vB4nR8tW3yL6pD1sF5hJ0cGa";
    for (const file of ["math.ts", "notes/math.md", `${tokenDir}/math.ts`]) {
      await mkdir(path.dirname(path.join(root, file)), { recursive: true });
      await writeFile(path.join(root, file), "x\n");
    }
    await checked("git", ["add", "."], { cwd: root });
    await checked("git", ["commit", "-m", "test: files"], { cwd: root });
    const policy = {
      ...config.policy,
      exportPaths: ["math.cjs", "math.ts", `${tokenDir}/**`],
    };
    const note = await similarFilesNote(
      root,
      "Patch target does not exist: math.js",
      { kind: "cloud" } as never,
      policy,
    );
    expect(note).toContain("math.cjs, math.ts");
    expect(note).not.toContain("notes/");
    expect(note).not.toContain(tokenDir);
  });
  it("suggests no file reached through a symlinked parent directory", async () => {
    const { root, config } = await fixture();
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src/math.ts"), "x\n");
    await checked("git", ["add", "."], { cwd: root });
    await checked("git", ["commit", "-m", "test: src"], { cwd: root });
    // Git still tracks src/math.ts, but src/ now points outside the project.
    const outside = await mkdtemp(path.join(os.tmpdir(), "similar-outside-"));
    await writeFile(path.join(outside, "math.ts"), "outside\n");
    await rm(path.join(root, "src"), { recursive: true });
    await symlink(outside, path.join(root, "src"), "dir");
    const policy = { ...config.policy, exportPaths: ["math.js", "src/**"] };
    for (const kind of ["local", "cloud"]) {
      const note = await similarFilesNote(
        root,
        "Patch target does not exist: math.js",
        { kind } as never,
        policy,
      );
      expect(note).not.toContain("src/math.ts");
    }
  });
  it("returns an ambiguous patch to the worker instead of failing the run", async () => {
    const { root } = await fixture();
    await writeFile(
      path.join(root, "twice.cjs"),
      "exports.a = 1;\nexports.b = 1;\n",
    );
    await checked("git", ["add", "twice.cjs"], { cwd: root });
    await checked("git", ["commit", "-m", "test: twice"], { cwd: root });
    const feedback: (string | undefined)[] = [];
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: async (input) => {
        feedback.push(input.feedback);
        return {
          model: "fixture",
          proposal: {
            summary: "Edit",
            requests: [],
            changes: [
              {
                path: "twice.cjs",
                before: feedback.length === 1 ? " = 1;" : "exports.b = 1;",
                after: feedback.length === 1 ? " = 2;" : "exports.b = 2;",
              },
            ],
          },
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        };
      },
      verify: async (_workspace, checks, _policy, snapshotHash) =>
        checks.map((check) => ({
          ...check,
          code: 0,
          stdout: "passed",
          stderr: "",
          snapshotHash,
        })),
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Change b in twice.cjs",
      acceptance: ["b is 2"],
    });
    const result = await engine.wait((await engine.start(plan.id)).id);
    expect(feedback).toHaveLength(2);
    expect(feedback[1]).toContain(
      "Patch precondition failed: twice.cjs must contain exactly one matching substring",
    );
    expect(result.status).toBe("succeeded");
  });

  it("returns malformed or truncated worker output to the worker as feedback instead of failing the run", async () => {
    const { root } = await fixture();
    const feedback: (string | undefined)[] = [];
    const usage = (outputTokens: number) => ({
      inputTokens: 5,
      outputTokens,
      cachedTokens: 0,
      costUsd: 0,
      estimated: true,
    });
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: async (input) => {
        feedback.push(input.feedback);
        if (feedback.length === 1)
          throw new StructuredOutputError(
            "Worker output did not match the proposal schema: invalid JSON",
            "malformed-output",
            usage(11),
          );
        // A usable answer in between resets the one-repair bound.
        if (feedback.length === 2)
          return {
            model: "fixture",
            proposal: { summary: "Read", requests: ["math.cjs"], changes: [] },
            usage: usage(1),
          };
        if (feedback.length === 3)
          throw new StructuredOutputError(
            "Provider local output reached maxOutputTokens; the proposal may be truncated",
            "truncated-output",
            usage(13),
          );
        return {
          model: "fixture",
          proposal: {
            summary: "Fix addition",
            requests: [],
            changes: [{ path: "math.cjs", before: "a - b", after: "a + b" }],
          },
          usage: usage(17),
        };
      },
      verify: async (_workspace, checks, _policy, snapshotHash) =>
        checks.map((check) => ({
          ...check,
          code: 0,
          stdout: "passed",
          stderr: "",
          snapshotHash,
        })),
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["passes"],
    });
    const run = await engine.wait((await engine.start(plan.id)).id);
    expect(run.error ?? "").toBe("");
    expect(run.status).toBe("succeeded");
    expect(feedback).toHaveLength(4);
    expect(feedback[1]).toContain("not a valid JSON proposal");
    expect(feedback[3]).toContain("cut off at the output token limit");
    expect(
      engine.store
        .events(run.id)
        .filter((event) => event.type === "proposal.returned")
        .map((event) => event.data.reason),
    ).toEqual(["malformed-output", "truncated-output"]);
    // The unusable calls' reported spend is still recorded.
    expect(run.usage.outputTokens).toBe(11 + 1 + 13 + 17);
  });

  it("stops a worker whose structured output is unusable twice in a row", async () => {
    const { root } = await fixture();
    let calls = 0;
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: async () => {
        calls++;
        throw new StructuredOutputError(
          "Worker output did not match the proposal schema: invalid JSON",
          "malformed-output",
          {
            inputTokens: 5,
            outputTokens: 7,
            cachedTokens: 0,
            costUsd: 0,
            estimated: true,
          },
        );
      },
      verify: unreachedVerify,
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["passes"],
    });
    const run = await engine.wait((await engine.start(plan.id)).id);
    expect(run.status).toBe("failed");
    expect(run.error).toContain("did not match the proposal schema");
    expect(calls).toBe(2);
  });

  it("answers a directory or missing source request with the files the worker may read", async () => {
    const { root } = await fixture();
    await mkdir(path.join(root, "lib/nested"), { recursive: true });
    await writeFile(path.join(root, "lib/nested/deep.cjs"), "exports.d = 1;\n");
    await writeFile(path.join(root, "lib/util.cjs"), "exports.u = 1;\n");
    await writeFile(path.join(root, "lib/.env"), "SECRET=1\n");
    await checked("git", ["add", "-f", "lib"], { cwd: root });
    await checked("git", ["commit", "-m", "test: lib"], { cwd: root });
    const received: string[] = [];
    const proposals = [
      { requests: ["lib"], changes: [] },
      { requests: ["lib/missing/nothing.ts"], changes: [] },
      { requests: ["lib/util.cjs"], changes: [] },
      { requests: ["math.cjs"], changes: [] },
      {
        requests: [],
        changes: [{ path: "math.cjs", before: "a - b", after: "a + b" }],
      },
    ];
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: async (input) => {
        received.push(
          input.context.items
            .filter((item) => item.kind === "outline")
            .map((item) => item.text)
            .join("\n---\n"),
        );
        return {
          model: "fixture",
          proposal: { summary: "Step", ...proposals[received.length - 1]! },
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        };
      },
      verify: async (_workspace, checks, _policy, snapshotHash) =>
        checks.map((check) => ({
          ...check,
          code: 0,
          stdout: "passed",
          stderr: "",
          snapshotHash,
        })),
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["The addition test passes"],
    });
    const result = await engine.wait((await engine.start(plan.id)).id);
    expect(received[1]).toContain("lib is a directory. Its files:");
    expect(received[1]).toContain("- lib/nested/deep.cjs");
    expect(received[1]).toContain("- lib/util.cjs");
    expect(received[1]).not.toContain(".env");
    expect(received[2]).toContain(
      "lib/missing/nothing.ts does not exist. Files under lib:",
    );
    expect(received.join("\n")).not.toContain(result.workspace);
    expect(result.status).toBe("succeeded");
  });

  it("stops a worker that keeps requesting the same missing source", async () => {
    const { root } = await fixture();
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: async () => ({
        model: "fixture",
        proposal: {
          summary: "Ask for a nonexistent file",
          requests: ["missing.ts"],
          changes: [],
        },
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cachedTokens: 0,
          costUsd: 0,
          estimated: false,
        },
      }),
      verify: unreachedVerify,
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["The addition test passes"],
    });
    const result = await engine.wait((await engine.start(plan.id)).id);
    expect(result.status).toBe("failed");
    expect(result.error).toContain(
      "repeated source requests without new evidence",
    );
    expect(result.error).not.toContain(result.workspace);
  });

  it("never accepts a patch whose new source is Git-ignored and absent from the verifier view", async () => {
    const { root } = await fixture();
    await writeFile(path.join(root, ".gitignore"), "hidden.ts\n");
    let checksCalled = 0,
      calls = 0;
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: viewing(["math.cjs"], async () => ({
        model: "fixture",
        proposal: {
          summary: "Invisible new source",
          requests: [],
          changes: [
            ++calls === 1
              ? {
                  path: "hidden.ts",
                  before: null,
                  after: "export const value=1;\n",
                }
              : { path: "math.cjs", before: "a - b", after: "a + b" },
          ],
        },
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cachedTokens: 0,
          costUsd: 0,
          estimated: false,
        },
      })),
      verify: async (_workspace, checks, _policy, snapshotHash) => {
        checksCalled++;
        return checks.map((check) => ({
          ...check,
          code: 0,
          stdout: "passed",
          stderr: "",
          snapshotHash,
        }));
      },
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Create source",
      acceptance: ["Generated source is independently checked"],
    });
    const run = await engine.start(plan.id),
      result = await engine.wait(run.id);
    expect(result.status).toBe("failed");
    expect(checksCalled).toBe(0);
    expect(result.error).toContain("verification inventory");
    // The patch is rolled back, so the ignored file is in neither the
    // checkout nor the retained workspace, and the run never recorded it as
    // applied.
    await expect(readFile(path.join(root, "hidden.ts"))).rejects.toThrow();
    await expect(
      readFile(path.join(result.workspace!, "hidden.ts")),
    ).rejects.toThrow();
    const types = engine.store.events(run.id).map((event) => event.type);
    expect(types).toContain("patch.rolled_back");
    expect(types).not.toContain("patch.applied");
    // A reconciled resume asks the worker again instead of failing on the
    // same file.
    await engine.resume(run.id, true);
    const resumed = await engine.wait(run.id);
    expect(resumed.error ?? "").toBe("");
    expect(resumed.status).toBe("succeeded");
    expect(calls).toBe(2);
    expect(checksCalled).toBe(1);
  });
  it("refuses a patch whose before text matches at overlapping positions", async () => {
    const { root } = await fixture();
    await writeFile(path.join(root, "gaps.txt"), "a\n\n\nb\n", "utf8");
    await writeFile(path.join(root, "mid.txt"), "x aaa y\n", "utf8");
    for (const [file, before] of [
      ["gaps.txt", "\n\n"],
      ["mid.txt", "aa"],
    ] as const)
      await expect(
        applyProposal(
          root,
          {
            summary: "overlap",
            requests: [],
            changes: [{ path: file, before, after: "Z" }],
          },
          DEFAULT_POLICY,
        ),
      ).rejects.toThrow(
        `Patch precondition failed: ${file} must contain exactly one matching substring`,
      );
    expect(await readFile(path.join(root, "gaps.txt"), "utf8")).toBe(
      "a\n\n\nb\n",
    );
    expect(await readFile(path.join(root, "mid.txt"), "utf8")).toBe(
      "x aaa y\n",
    );
  });
  it("validates a whole patch before changing any file", async () => {
    const { root } = await fixture();
    await expect(
      applyProposal(
        root,
        {
          summary: "bad",
          requests: [],
          changes: [
            { path: "math.cjs", before: "a - b", after: "a + b" },
            { path: "missing.ts", before: "missing", after: "new" },
          ],
        },
        DEFAULT_POLICY,
      ),
    ).rejects.toThrow("Patch target does not exist: missing.ts");
    expect(await readFile(path.join(root, "math.cjs"), "utf8")).toContain(
      "a - b",
    );
    await expect(
      applyProposal(
        root,
        {
          summary: "bad",
          requests: [],
          changes: [{ path: ".graph/project.json", before: null, after: "{}" }],
        },
        DEFAULT_POLICY,
      ),
    ).rejects.toThrow("scope");
  });
  it("judges an edit to a file with existing credential-like fixtures by what it adds", async () => {
    const { root } = await fixture();
    // Assembled so this test source does not itself look like a credential.
    const existing = "Zq7Lm2Xp" + "9Rt4Vb8Nc3Kd";
    const added = "Hw5Tj8Qe" + "2Ys6Ua1Fg7Pm";
    const file = "fixtures.test.cjs";
    const baseline =
      `const serviceToken = "${existing}";\n` +
      "const accessToken =\n  undefined;\n" +
      "module.exports = {};\n";
    await writeFile(path.join(root, file), baseline);
    const edit = (before: string, after: string) =>
      applyProposal(
        root,
        {
          summary: "edit",
          requests: [],
          changes: [{ path: file, before, after }],
        },
        DEFAULT_POLICY,
      );
    await expect(
      edit("module.exports = {};", "module.exports = { ready: true };"),
    ).resolves.toEqual([file]);
    expect(await readFile(path.join(root, file), "utf8")).toContain(
      `const serviceToken = "${existing}";`,
    );
    for (const [before, after] of [
      ["module.exports", `const backupToken = "${added}";\nmodule.exports`],
      ["module.exports", `const serviceToken = "${existing}";\nmodule.exports`],
      [existing, added],
      ["  undefined;", `  "${added}";`],
    ])
      await expect(edit(before!, after!), after).rejects.toThrow(
        `Patch includes a potential secret in ${file}`,
      );
    await expect(
      applyProposal(
        root,
        {
          summary: "create",
          requests: [],
          changes: [
            {
              path: "created.cjs",
              before: null,
              after: `const serviceToken = "${existing}";\n`,
            },
          ],
        },
        DEFAULT_POLICY,
      ),
    ).rejects.toThrow("Patch includes a potential secret in created.cjs");
    expect(await readFile(path.join(root, file), "utf8")).not.toContain(added);
  });
  it("retains the original worktree and persists independent verification evidence", async () => {
    const { root } = await fixture();
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: viewing(["math.cjs"], async () => ({
        model: "fixture",
        proposal: {
          summary: "Fix addition",
          requests: [],
          changes: [{ path: "math.cjs", before: "a - b", after: "a + b" }],
        },
        usage: {
          inputTokens: 10,
          outputTokens: 10,
          cachedTokens: 0,
          costUsd: 0,
          estimated: false,
        },
      })),
      verify: async (workspace, checks, _policy, snapshotHash) => {
        expect(
          await readFile(path.join(workspace, "math.cjs"), "utf8"),
        ).toContain("a + b");
        return checks.map((check) => ({
          ...check,
          code: 0,
          stdout: "test passed",
          stderr: "",
          snapshotHash,
        }));
      },
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["2 + 3 is 5"],
    });
    const run = await engine.start(plan.id);
    const result = await engine.wait(run.id);
    expect(result.status).toBe("succeeded");
    expect(result.usage.inputTokens).toBe(11);
    expect(await readFile(path.join(root, "math.cjs"), "utf8")).toContain(
      "a - b",
    );
    expect(
      engine.store
        .events(run.id)
        .some((e) => e.type === "verification.completed"),
    ).toBe(true);
    // One turn to read math.cjs, one to edit it.
    expect(
      engine.store.events(run.id).filter((e) => e.type === "worker.dispatched"),
    ).toHaveLength(2);
  });
  it("does not let an optimistic worker override a failed check", async () => {
    const { root } = await fixture();
    const config = JSON.parse(
      await readFile(path.join(root, PROJECT_FILE), "utf8"),
    ) as ProjectConfig;
    config.policy.maxAttempts = 1;
    await writeJson(path.join(root, PROJECT_FILE), config);
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: async () => ({
        model: "fixture",
        proposal: { summary: "Everything passed", requests: [], changes: [] },
        usage: {
          inputTokens: null,
          outputTokens: null,
          cachedTokens: null,
          costUsd: null,
          estimated: false,
        },
      }),
      verify: async (_workspace, checks, _policy, snapshotHash) =>
        checks.map((check) => ({
          ...check,
          code: 1,
          stdout: "",
          stderr: "assertion failed",
          snapshotHash,
        })),
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["tests pass"],
    });
    const run = await engine.start(plan.id);
    expect((await engine.wait(run.id)).status).toBe("failed");
    expect(engine.store.run(run.id).usage.inputTokens).toBeNull();
  });
  it("rejects source and policy changes between planning and dispatch", async () => {
    const { root } = await fixture();
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["tests pass"],
    });
    await writeFile(path.join(root, "math.cjs"), "// user changed source\n");
    await expect(engine.start(plan.id)).rejects.toThrow("Source changed");
    const fresh = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["tests pass"],
    });
    const config = await initializeProject(root);
    config.policy.maxAttempts = 1;
    await writeJson(path.join(root, PROJECT_FILE), config);
    await expect(engine.start(fresh.id)).rejects.toThrow("Policy changed");
  });
  it("dispatches a cloud worker under the policy its last check verified, not one another caller's reload installs after it", async () => {
    const { root, config, data } = await fixture();
    await writeFile(
      path.join(root, "private-addition.cjs"),
      "// PRIVATE_ADDITION_MARKER\nexports.addPrivate = (a, b) => a + b; // addition\n",
    );
    Object.assign(config.policy, {
      inference: "allowlisted",
      network: "allowlisted",
      providers: ["cloud"],
      exportPaths: ["math.cjs", "math.test.cjs"],
      maxAttempts: 1,
    });
    const checkedText = JSON.stringify(config, null, 2) + "\n";
    await writeFile(path.join(root, PROJECT_FILE), checkedText);
    await checked("git", ["add", "."], { cwd: root });
    await checked("git", ["commit", "-m", "test: private file"], {
      cwd: root,
    });
    await configureProvider(data, {
      id: "cloud",
      kind: "openai",
      model: "fixture",
      // Never contacted: the worker stub below stands in for the request.
      endpoint: "http://127.0.0.1:9/v1",
    });
    const sent: { paths: string[]; exportPaths: string[] }[] = [];
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: async (input) => {
        sent.push({
          paths: contextForProvider(
            input.context,
            input.provider,
            input.policy,
          ).items.map((item) => item.source!.path),
          exportPaths: [...input.policy.exportPaths],
        });
        throw new Error("Stop after the first dispatch");
      },
      verify: unreachedVerify,
    });
    engines.push(engine);
    // While a dispatch awaits the export authorization, the project file is
    // briefly widened and another caller in this process reloads it; the
    // file is restored before the run checks the policy again.
    const authorize = engine.context.withCurrentExportAuthorization.bind(
      engine.context,
    );
    vi.spyOn(
      engine.context,
      "withCurrentExportAuthorization",
    ).mockImplementation(async (packet) => {
      const authorized = await authorize(packet);
      const widened = JSON.parse(checkedText) as ProjectConfig;
      widened.policy.exportPaths = ["**"];
      await writeJson(path.join(root, PROJECT_FILE), widened);
      await engine.refresh();
      await writeFile(path.join(root, PROJECT_FILE), checkedText);
      return authorized;
    });
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["add returns the sum"],
    });
    const run = await engine.start(plan.id);
    await engine.wait(run.id);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.exportPaths).toEqual(["math.cjs", "math.test.cjs"]);
    expect(sent[0]!.paths).not.toContain("private-addition.cjs");
  });
  it("warns about a plan made without checks and, once checks exist, says to create a new plan", async () => {
    const { root, config } = await fixture();
    const checks = config.verification;
    await writeJson(path.join(root, PROJECT_FILE), {
      ...config,
      verification: [],
    });
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["tests pass"],
    });
    expect(plan.verification).toEqual([]);
    expect(engine.planWarnings(plan)).toEqual([
      expect.stringContaining(
        "This plan has no verification commands, so it cannot run",
      ),
    ]);
    await expect(engine.start(plan.id)).rejects.toThrow(
      "Configure verification commands with graph-engine check-add, then create a new plan",
    );
    // What check-add does: the project gains a check, the plan keeps none.
    await writeJson(path.join(root, PROJECT_FILE), config);
    await expect(engine.start(plan.id)).rejects.toThrow(
      "This plan was created before any verification command was configured; create a new plan",
    );
    const fresh = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["tests pass"],
    });
    expect(fresh.verification).toEqual(checks);
    expect(engine.planWarnings(fresh)).toEqual([]);
  });
  it("reloads the policy exactly as the project file has it, dropping removed keys and keeping the file's key order", async () => {
    const { root, config } = await fixture();
    config.policy.requirePlanApproval = true;
    await writeJson(path.join(root, PROJECT_FILE), config);
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
    });
    engines.push(engine);
    const live = engine.config.policy;
    expect(live.requirePlanApproval).toBe(true);
    // The operator drops the plan-approval requirement and adds a working
    // set in the middle of the policy, as an edit by hand would.
    const edited: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(config.policy)) {
      if (key === "requirePlanApproval") continue;
      edited[key] = value;
      if (key === "excludedPaths") edited.workingSet = ["math.cjs"];
    }
    await writeJson(path.join(root, PROJECT_FILE), {
      ...config,
      policy: edited,
    });
    await engine.refresh();
    const fresh = (await loadProject(root)).policy;
    // A running DAG holds the policy object, so it is updated in place.
    expect(engine.config.policy).toBe(live);
    expect("requirePlanApproval" in engine.config.policy).toBe(false);
    expect(Object.keys(engine.config.policy)).toEqual(Object.keys(fresh));
    // Indexing and context use the same policy as the file.
    expect("requirePlanApproval" in engine.context.policy).toBe(false);
    expect(engine.context.policy).toEqual(fresh);
    // A plan made in this process matches one made by a fresh process.
    expect(util.hash(engine.config.policy)).toBe(util.hash(fresh));
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["tests pass"],
    });
    expect(plan.policyHash).toBe(util.hash(fresh));
  });
  it("stops narrowing indexing to a working set removed from the project file, so a plan made in a long-lived engine starts in a fresh one", async () => {
    const { root, config } = await fixture();
    config.policy.requirePlanApproval = true;
    config.policy.workingSet = ["math.cjs"];
    await writeJson(path.join(root, PROJECT_FILE), config);
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
    });
    engines.push(engine);
    const narrowed = await engine.context.index({ semantic: false });
    // The operator removes the working set and the plan-approval
    // requirement by hand.
    const {
      workingSet: _workingSet,
      requirePlanApproval: _approval,
      ...policy
    } = config.policy;
    await writeJson(path.join(root, PROJECT_FILE), { ...config, policy });
    await engine.refresh();
    expect("workingSet" in engine.context.policy).toBe(false);
    expect("requirePlanApproval" in engine.context.policy).toBe(false);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["tests pass"],
    });
    expect(plan.snapshotId).not.toBe(narrowed.id);
    // A fresh process indexes the same files, which start() compares.
    const other = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
    });
    engines.push(other);
    expect(plan.snapshotId).toBe(
      (await other.context.index({ semantic: false })).id,
    );
  });
  it("does not mark a live process interrupted when another client opens its store", async () => {
    const { root, data, config } = await fixture();
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: async (input) => {
        await new Promise<void>((_resolve, reject) =>
          input.signal?.addEventListener(
            "abort",
            () => reject(new Error("cancelled")),
            { once: true },
          ),
        );
        throw new Error("unreachable");
      },
      verify: unreachedVerify,
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["tests pass"],
    });
    const run = await engine.start(plan.id);
    const other = new RunStore(data, config.projectId);
    await other.recoverInterrupted();
    expect(other.run(run.id).status).not.toBe("needs_reconciliation");
    other.close();
    await engine.cancel(run.id);
    expect((await engine.wait(run.id)).status).toBe("cancelled");
  });
  it("recovers runs whose process died before a long-lived engine cancels, resumes or starts one", async () => {
    const { root, config, data } = await fixture();
    // The dashboard's or an MCP server's engine, open before the runs below
    // were reserved.
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: viewing(["math.cjs"], async () => ({
        model: "fixture",
        proposal: {
          summary: "Fix addition",
          requests: [],
          changes: [{ path: "math.cjs", before: "a - b", after: "a + b" }],
        },
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cachedTokens: 0,
          costUsd: 0,
          estimated: false,
        },
      })),
      verify: async (_workspace, checks, _policy, snapshotHash) =>
        checks.map((check) => ({
          ...check,
          code: 0,
          stdout: "",
          stderr: "",
          snapshotHash,
        })),
    });
    engines.push(engine);
    const plans: ExecutionPlan[] = [];
    for (let index = 0; index < 7; index++)
      plans.push(
        await engine.createPlan({
          objective: "Fix addition",
          acceptance: ["tests pass"],
        }),
      );
    const orphan = (id: string, plan: ExecutionPlan): RunRecord => ({
      id,
      plan,
      status: "running",
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      usage: engine.store.usage(plan.id),
    });
    // Two dead runs fill both of the project's worker slots (maxWorkers 2).
    expect(config.policy.maxWorkers).toBe(2);
    await orphanRuns(data, config.projectId, [
      orphan("orphan-one", plans[0]!),
      orphan("orphan-two", plans[1]!),
    ]);
    expect(engine.store.run("orphan-one").status).toBe("running");
    const started = await engine.start(plans[2]!.id);
    expect(engine.store.run("orphan-one").status).toBe("needs_reconciliation");
    expect(engine.store.run("orphan-two").status).toBe("needs_reconciliation");
    expect((await engine.wait(started.id)).status).toBe("succeeded");

    await orphanRuns(data, config.projectId, [
      orphan("orphan-three", plans[3]!),
      orphan("orphan-four", plans[4]!),
      orphan("orphan-five", plans[5]!),
      orphan("orphan-six", plans[6]!),
    ]);
    // No process would read a cancel request, so the run is recorded as
    // needing reconciliation instead.
    await expect(engine.cancel("orphan-three")).rejects.toThrow(
      "Run is not active: it needs reconciliation",
    );
    expect(engine.store.run("orphan-three").status).toBe(
      "needs_reconciliation",
    );
    expect(
      engine.store.events("orphan-three").map((event) => event.type),
    ).toEqual(["recovery.required"]);
    // A person who reconciled it can resume it at once, although two more
    // dead runs held both worker slots.
    expect(engine.store.run("orphan-four").status).toBe("running");
    await engine.resume("orphan-four", true);
    const resumed = await engine.wait("orphan-four");
    expect(resumed.error ?? "").toBe("");
    expect(resumed.status).toBe("succeeded");
    expect(engine.store.run("orphan-five").status).toBe("needs_reconciliation");
    expect(engine.store.run("orphan-six").status).toBe("needs_reconciliation");
  });
  it("records a worker dispatch only once its call is reserved, so a run cancelled while waiting for a slot resumes", async () => {
    const { root } = await fixture();
    const worker = vi.fn(
      viewing(["math.cjs"], async () => ({
        model: "fixture",
        proposal: {
          summary: "Fix addition",
          requests: [],
          changes: [{ path: "math.cjs", before: "a - b", after: "a + b" }],
        },
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cachedTokens: 0,
          costUsd: 0,
          estimated: false,
        },
      })),
    );
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker,
      verify: async (_workspace, checks, _policy, snapshotHash) =>
        checks.map((check) => ({
          ...check,
          code: 0,
          stdout: "passed",
          stderr: "",
          snapshotHash,
        })),
    });
    engines.push(engine);
    // Other work holds both worker slots, so the run waits for one.
    expect(await engine.store.tryAcquireWorker("held-a", 2)).toBe(true);
    expect(await engine.store.tryAcquireWorker("held-b", 2)).toBe(true);
    const acquire = engine.store.tryAcquireWorker.bind(engine.store);
    let waiting!: () => void;
    const blocked = new Promise<void>((resolve) => {
      waiting = resolve;
    });
    vi.spyOn(engine.store, "tryAcquireWorker").mockImplementation(
      async (...args) => {
        const acquired = await acquire(...args);
        if (!acquired) waiting();
        return acquired;
      },
    );
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["tests pass"],
    });
    const run = await engine.start(plan.id);
    await blocked;
    await engine.cancel(run.id);
    expect((await engine.wait(run.id)).status).toBe("cancelled");
    expect(worker).not.toHaveBeenCalled();
    expect(
      engine.store
        .events(run.id)
        .filter((event) => event.type === "worker.dispatched"),
    ).toHaveLength(0);
    engine.store.releaseWorker("held-a");
    engine.store.releaseWorker("held-b");
    await engine.resume(run.id, true);
    const resumed = await engine.wait(run.id);
    expect(resumed.error).toBeUndefined();
    expect(resumed.status).toBe("succeeded");
    expect(worker).toHaveBeenCalledTimes(2);
    // One dispatch for the read turn and one for the edit.
    expect(
      engine.store
        .events(run.id)
        .filter((event) => event.type === "worker.dispatched"),
    ).toHaveLength(2);
  });
  it("re-verifies a retained patch on resume without replaying the worker", async () => {
    const { root } = await fixture();
    let calls = 0,
      checks = 0;
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: viewing(["math.cjs"], async () => {
        calls++;
        return {
          model: "fixture",
          proposal: {
            summary: "Fix addition",
            requests: [],
            changes: [{ path: "math.cjs", before: "a - b", after: "a + b" }],
          },
          usage: {
            inputTokens: 10,
            outputTokens: 10,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        };
      }),
      verify: async (_workspace, commands, _policy, snapshotHash) => {
        if (++checks === 1)
          throw new Error("Verification temporarily unavailable");
        return commands.map((check) => ({
          ...check,
          code: 0,
          stdout: "passed",
          stderr: "",
          snapshotHash,
        }));
      },
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["addition passes"],
    });
    const run = await engine.start(plan.id);
    expect((await engine.wait(run.id)).status).toBe("failed");
    await expect(engine.resume(run.id)).rejects.toThrow("reconciliation");
    await engine.resume(run.id, true);
    const resumed = await engine.wait(run.id);
    expect(resumed.status).toBe("succeeded");
    expect(resumed.error).toBeUndefined();
    expect(calls).toBe(1);
    expect(checks).toBe(2);
    expect(
      engine.store
        .events(run.id)
        .some((event) => event.type === "step.reconciled"),
    ).toBe(true);
  });
  it("reuses an unchanged failed snapshot on resume and gives the next worker its stored failure", async () => {
    const { root } = await fixture();
    let calls = 0;
    let checks = 0;
    const feedback: (string | undefined)[] = [];
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: viewingEdits(async (input) => {
        feedback.push(input.feedback);
        calls++;
        if (calls === 2) throw new Error("Worker temporarily unavailable");
        // The retained failure must be reused before this dispatch, not
        // merely produce the same total after another verification.
        expect(checks).toBe(calls === 1 ? 0 : 1);
        return {
          model: "fixture",
          proposal: {
            summary: "Fix addition",
            requests: [],
            changes: [
              calls === 1
                ? { path: "math.cjs", before: "a - b", after: "a * b" }
                : { path: "math.cjs", before: "a * b", after: "a + b" },
            ],
          },
          usage: {
            inputTokens: 10,
            outputTokens: 10,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        };
      }),
      verify: async (_workspace, commands, _policy, snapshotHash) => {
        checks++;
        return commands.map((check) => ({
          ...check,
          code: checks === 1 ? 1 : 0,
          stdout: checks === 1 ? "addition expected 5, received 6" : "passed",
          stderr: "",
          snapshotHash,
        }));
      },
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["addition passes"],
    });
    const run = await engine.start(plan.id);
    expect((await engine.wait(run.id)).status).toBe("failed");
    expect(checks).toBe(1);
    expect(calls).toBe(2);
    const completed = engine.store
      .events(run.id)
      .find((event) => event.type === "verification.completed")!;
    await engine.resume(run.id, true);
    const resumed = await engine.wait(run.id);
    expect(resumed.error).toBeUndefined();
    expect(resumed.status).toBe("succeeded");
    expect(calls).toBe(3);
    expect(checks).toBe(2);
    expect(feedback[2]).toContain("node --test math.test.cjs exited 1");
    expect(feedback[2]).toContain("addition expected 5, received 6");
    const reused = engine.store
      .events(run.id)
      .filter((event) => event.type === "verification.reused");
    expect(reused).toHaveLength(1);
    expect(reused[0]!.stepId).toBe(completed.stepId);
    expect(reused[0]!.data).toEqual({
      snapshotHash: completed.data.snapshotHash,
    });
  });
  it("re-verifies a changed failed snapshot on resume", async () => {
    const { root } = await fixture();
    let calls = 0;
    let checks = 0;
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: viewingEdits(async () => {
        if (++calls === 2) throw new Error("Worker temporarily unavailable");
        return {
          model: "fixture",
          proposal: {
            summary: "Fix addition",
            requests: [],
            changes: [{ path: "math.cjs", before: "a - b", after: "a * b" }],
          },
          usage: {
            inputTokens: 10,
            outputTokens: 10,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        };
      }),
      verify: async (_workspace, commands, _policy, snapshotHash) => {
        checks++;
        return commands.map((check) => ({
          ...check,
          code: checks === 1 ? 1 : 0,
          stdout: checks === 1 ? "addition expected 5, received 6" : "passed",
          stderr: "",
          snapshotHash,
        }));
      },
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["addition passes"],
    });
    const run = await engine.start(plan.id);
    const failed = await engine.wait(run.id);
    expect(failed.status).toBe("failed");
    expect(checks).toBe(1);
    await writeFile(
      path.join(failed.workspace!, "math.cjs"),
      "exports.add = (a, b) => a + b;\n",
    );
    await engine.resume(run.id, true);
    const resumed = await engine.wait(run.id);
    expect(resumed.error).toBeUndefined();
    expect(resumed.status).toBe("succeeded");
    expect(calls).toBe(2);
    expect(checks).toBe(2);
    expect(
      engine.store
        .events(run.id)
        .filter((event) => event.type === "verification.reused"),
    ).toHaveLength(0);
  });
  it.each([
    "interrupted verification",
    "passing checks",
    "container infrastructure failure",
    "verifier setup failure",
    "incomplete checks",
    "different check commands",
  ])("re-verifies on resume after %s", async (condition) => {
    const { root } = await fixture();
    let calls = 0;
    let checks = 0;
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: viewingEdits(async () => {
        if (++calls > 1) throw new Error("Worker temporarily unavailable");
        return {
          model: "fixture",
          proposal: {
            summary: "Fix addition",
            requests: [],
            changes: [{ path: "math.cjs", before: "a - b", after: "a * b" }],
          },
          usage: {
            inputTokens: 10,
            outputTokens: 10,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        };
      }),
      verify: async (_workspace, commands, _policy, snapshotHash) => {
        checks++;
        return commands.map((check) => ({
          ...check,
          code: checks === 1 ? 1 : 0,
          stdout: "addition check",
          stderr: "",
          snapshotHash,
        }));
      },
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["addition passes"],
    });
    const run = await engine.start(plan.id);
    expect((await engine.wait(run.id)).status).toBe("failed");
    const completed = engine.store
      .events(run.id)
      .find((event) => event.type === "verification.completed")!;
    // Model the last persisted evidence at recovery. An older complete
    // failure must not override a newer interrupted or ineligible check set.
    engine.store.event(
      run.id,
      condition === "interrupted verification"
        ? "verification.started"
        : "verification.completed",
      {
        snapshotHash: completed.data.snapshotHash,
        checks:
          condition === "incomplete checks"
            ? []
            : plan.verification.map((check) => ({
                ...check,
                argv:
                  condition === "different check commands"
                    ? ["node", "--version"]
                    : check.argv,
                code:
                  condition === "passing checks"
                    ? 0
                    : condition === "container infrastructure failure"
                      ? 125
                      : condition === "verifier setup failure"
                        ? 78
                        : 1,
                stdout: "addition check",
                stderr:
                  condition === "verifier setup failure"
                    ? "[graph-verifier:setup-failed] unavailable"
                    : "",
              })),
      },
      completed.stepId,
    );
    await engine.resume(run.id, true);
    const resumed = await engine.wait(run.id);
    expect(resumed.error).toBeUndefined();
    expect(resumed.status).toBe("succeeded");
    expect(calls).toBe(2);
    expect(checks).toBe(2);
    expect(
      engine.store
        .events(run.id)
        .filter((event) => event.type === "verification.reused"),
    ).toHaveLength(0);
  });
  it("resumes a run after reconciliation deleted a file its worker wrote", async () => {
    // A new file the worker created, then a tracked file it edited.
    for (const deleted of ["notes.txt", "math.cjs"]) {
      const { root } = await fixture();
      let calls = 0,
        checks = 0;
      const engine = await GraphEngine.open(root, {
        dockerAvailable: async () => true,
        worker: viewing(["math.cjs"], async () => {
          calls++;
          return {
            model: "fixture",
            proposal: {
              summary: "Fix addition",
              requests: [],
              changes: [
                { path: "math.cjs", before: "a - b", after: "a + b" },
                { path: "notes.txt", before: null, after: "debug\n" },
              ],
            },
            usage: {
              inputTokens: 10,
              outputTokens: 10,
              cachedTokens: 0,
              costUsd: 0,
              estimated: false,
            },
          };
        }),
        verify: async (_workspace, commands, _policy, snapshotHash) => {
          if (++checks === 1)
            throw new Error("Verification temporarily unavailable");
          return commands.map((check) => ({
            ...check,
            code: 0,
            stdout: "passed",
            stderr: "",
            snapshotHash,
          }));
        },
      });
      engines.push(engine);
      const plan = await engine.createPlan({
        objective: "Fix addition",
        acceptance: ["addition passes"],
      });
      const run = await engine.start(plan.id);
      const failed = await engine.wait(run.id);
      expect(failed.status).toBe("failed");
      // The operator removes the file while reconciling the workspace.
      await rm(path.join(failed.workspace!, deleted));
      await engine.resume(run.id, true);
      const resumed = await engine.wait(run.id);
      expect(resumed.error).toBeUndefined();
      expect(resumed.status).toBe("succeeded");
      expect(calls).toBe(1);
      expect(checks).toBe(2);
    }
  });
  // The fake docker is a shell script, which Windows cannot run.
  it.skipIf(process.platform === "win32")(
    "refuses to start or resume a run whose verification image is missing, before any worker call",
    async () => {
      const { root, config } = await fixture();
      config.verification = [
        { image: "node:24-alpine", argv: ["node", "--test"] },
        { image: "graph-missing:local", argv: ["node", "--test"] },
        { image: "graph-missing:local", argv: ["node", "--version"] },
      ];
      await writeJson(path.join(root, PROJECT_FILE), config);
      await checked("git", ["commit", "-am", "test: checks"], { cwd: root });
      // A docker that has only the images listed in its `images` file.
      const bin = await mkdtemp(path.join(os.tmpdir(), "graph-docker-bin-"));
      roots.push(bin);
      const images = path.join(bin, "images");
      const inspected = path.join(bin, "inspected");
      await writeFile(
        path.join(bin, "docker"),
        [
          "#!/bin/sh",
          'if [ "$1 $2" = "image inspect" ]; then',
          "  for last; do :; done",
          `  echo "$last" >> ${JSON.stringify(inspected)}`,
          `  grep -qxF "$last" ${JSON.stringify(images)} && { echo sha256:${"a".repeat(64)}; exit 0; }`,
          '  echo "Error: No such image: $last" >&2; exit 1',
          "fi",
          "exit 1",
          "",
        ].join("\n"),
      );
      await chmod(path.join(bin, "docker"), 0o755);
      vi.stubEnv("PATH", `${bin}${path.delimiter}${process.env.PATH ?? ""}`);
      await writeFile(images, "node:24-alpine\n");
      let calls = 0;
      const engine = await GraphEngine.open(root, {
        dockerAvailable: async () => true,
        worker: async () => {
          calls++;
          throw new Error("Worker unavailable");
        },
      });
      engines.push(engine);
      const plan = await engine.createPlan({
        objective: "Fix addition",
        acceptance: ["addition passes"],
      });
      // The message leaves the operator's image name to the local detail,
      // which the CLI and a local MCP client print.
      const refusal = await engine.start(plan.id).then(
        () => undefined,
        (error: unknown) => error,
      );
      expect(refusal).toBeInstanceOf(util.LocalDetailError);
      expect((refusal as Error).message).toContain(
        "A verification image one of the plan's checks runs in is not on this machine",
      );
      expect((refusal as Error).message).not.toContain("graph-missing");
      const detail = util.localErrorMessage(refusal);
      expect(detail).toContain(
        "Verification image graph-missing:local is not on this machine",
      );
      expect(detail).toContain("docker pull graph-missing:local");
      expect(calls).toBe(0);
      expect(engine.store.runs()).toHaveLength(0);
      // Each distinct image is inspected once.
      expect(
        (await readFile(inspected, "utf8")).trim().split("\n").sort(),
      ).toEqual(["graph-missing:local", "node:24-alpine"]);
      // Once built, the same plan runs.
      await writeFile(images, "node:24-alpine\ngraph-missing:local\n");
      const run = await engine.start(plan.id);
      expect((await engine.wait(run.id)).status).toBe("failed");
      expect(calls).toBe(1);
      // Removed again (a docker prune), resume refuses before the worker.
      await writeFile(images, "node:24-alpine\n");
      await expect(engine.resume(run.id, true)).rejects.toThrow(
        "A verification image one of the plan's checks runs in is not on this machine",
      );
      expect(calls).toBe(1);
      expect(engine.store.run(run.id).status).toBe("failed");
    },
  );
  it("stops a publishing run whose checkout changed between the clean check and its workspace", async () => {
    const changes: [
      (root: string) => Promise<unknown>,
      (root: string) => Promise<unknown>,
    ][] = [
      // An editor saves a new file while the workspace is being created;
      // the operator deletes it again.
      [
        (root) => writeFile(path.join(root, "notes.txt"), "draft\n"),
        (root) => rm(path.join(root, "notes.txt")),
      ],
      // Or a commit lands, which would become the workspace's base; the
      // operator moves the checkout back to the planned commit.
      [
        (root) =>
          checked("git", ["commit", "--allow-empty", "-m", "test: later"], {
            cwd: root,
          }),
        (root) =>
          checked("git", ["reset", "--hard", "HEAD~1"], {
            cwd: root,
          }),
      ],
    ];
    for (const [change, undo] of changes) {
      const { root, config, data } = await fixture();
      config.policy.publication = "commit";
      await writeJson(path.join(root, PROJECT_FILE), config);
      await checked("git", ["commit", "-am", "test: publish"], { cwd: root });
      let calls = 0;
      const engine = await GraphEngine.open(root, {
        dockerAvailable: async () => true,
        worker: async () => {
          calls++;
          throw new Error("The worker must not be called");
        },
        verify: async () => {
          throw new Error("Verification must not run");
        },
      });
      engines.push(engine);
      const plan = await engine.createPlan({
        objective: "Fix addition",
        acceptance: ["addition passes"],
      });
      // start() recovers dead-owner runs after its clean check and before
      // the run creates its workspace.
      const recover = engine.store.recoverInterrupted.bind(engine.store);
      const spy = vi.spyOn(engine.store, "recoverInterrupted");
      spy.mockImplementation(async (...args) => {
        await change(root);
        return recover(...args);
      });
      const run = await engine.start(plan.id, { approvedByPerson: true });
      const result = await engine.wait(run.id);
      expect(result.status).toBe("failed");
      expect(result.error).toContain("checkout changed");
      expect(result.error).toContain("workspace was removed");
      // A plan starts only one run, so the refusal never says to start it
      // again.
      expect(result.error).not.toContain("start the plan again");
      expect(result.error).toContain("--reconciled");
      expect(calls).toBe(0);
      // The refused workspace is not the run's, and it and its branch are
      // gone, so nothing holds a copy of the local change or its commit.
      expect(result.workspace).toBeUndefined();
      await expect(
        stat(path.join(data, "workspaces", run.id)),
      ).rejects.toMatchObject({ code: "ENOENT" });
      await expect(
        checked(
          "git",
          ["show-ref", "--verify", "--quiet", `refs/heads/graph/${run.id}`],
          { cwd: root },
        ),
      ).rejects.toThrow();
      spy.mockRestore();
      await expect(engine.resume(run.id, true)).rejects.toThrow(
        "Source changed",
      );
      expect(calls).toBe(0);
      // With the change undone the checkout is as planned, and a reconciled
      // resume creates a clean workspace from it and reaches the worker.
      await undo(root);
      const resumed = await engine.wait((await engine.resume(run.id, true)).id);
      expect(resumed.error).not.toContain("checkout changed");
      expect(calls).toBe(1);
    }
  });
  it("records a decision call's debit as an estimate unless it is the charge the provider reported", async () => {
    const { root, config } = await fixture();
    config.policy.maxCostUsd = 1;
    await writeJson(path.join(root, PROJECT_FILE), config);
    const engine = await GraphEngine.open(root);
    engines.push(engine);
    const settled = async (
      ownerId: string,
      reportedCostUsd: number | null,
      chargedUsd: number,
    ) => {
      const budget = (
        engine as unknown as {
          decisionBudget(ownerId: string): {
            reserve(input: {
              callId: string;
              provider: string;
              amountUsd: number;
            }): Promise<void>;
            settle(usage: Record<string, unknown>): Promise<void>;
          };
        }
      ).decisionBudget(ownerId);
      await budget.reserve({
        callId: `decision-${ownerId}`,
        provider: "jev",
        amountUsd: 0.01,
      });
      await budget.settle({
        callId: `decision-${ownerId}`,
        provider: "jev",
        model: "fixture",
        questionCount: 1,
        inputTokens: 10,
        outputTokens: 10,
        reportedCostUsd,
        estimatedCostUsd: 0.01,
        chargedUsd,
        reservedUsd: 0.01,
        priceVersion: "reviewed",
        costUnknown: false,
        outcome: "completed",
      });
      return engine.store.usage(ownerId);
    };
    // A reviewed per-request price above the reported charge is debited,
    // and that debit is not what the provider measured.
    expect(await settled("conservative", 0.004, 0.01)).toMatchObject({
      costUsd: 0.01,
      estimated: true,
    });
    expect(await settled("unreported", null, 0.01)).toMatchObject({
      estimated: true,
    });
    expect(await settled("measured", 0.01, 0.01)).toMatchObject({
      costUsd: 0.01,
      estimated: false,
    });
  });
  it("reserves resumed runs transactionally across independent clients", async () => {
    const { root, data, config } = await fixture();
    const engine = await GraphEngine.open(root);
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["passes"],
    });
    const timestamp = new Date().toISOString();
    const usage = {
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
      estimated: true,
    };
    engine.store.saveRun({
      id: "failed-one",
      plan,
      status: "failed",
      createdAt: timestamp,
      updatedAt: timestamp,
      usage,
    });
    engine.store.saveRun({
      id: "failed-two",
      plan,
      status: "failed",
      createdAt: timestamp,
      updatedAt: timestamp,
      usage,
    });
    const other = new RunStore(data, config.projectId);
    try {
      engine.store.reserveResume("failed-one", 1);
      expect(() => other.reserveResume("failed-one", 1)).toThrow("resumption");
      expect(() => other.reserveResume("failed-two", 1)).toThrow("concurrency");
      expect(other.run("failed-two").status).toBe("failed");
    } finally {
      other.close();
    }
  });
  it("converges a finished run into a new plan of only its unmet criteria, changing nothing else", async () => {
    const { root } = await fixture();
    const engine = await GraphEngine.open(root);
    engines.push(engine);
    const original = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["AC1: 2 + 3 is 5", "AC2: 0 + 0 is 0", "AC3: 1 + 1 is 2"],
    });
    const timestamp = new Date().toISOString();
    const usage = {
      inputTokens: 0,
      outputTokens: 0,
      cachedTokens: 0,
      costUsd: 0,
      estimated: true,
    };
    const finished = (id: string, status: RunRecord["status"]) => {
      engine.store.saveRun({
        id,
        plan: original,
        status,
        createdAt: timestamp,
        updatedAt: timestamp,
        usage,
      });
      return id;
    };
    const reviewed = finished("reviewed", "failed");
    engine.store.event(reviewed, "review.completed", {
      providerId: "local",
      passed: false,
      criteria: [
        { met: "yes", evidence: "fixed" },
        { met: "no", evidence: "still 1" },
        { met: "unknown", evidence: "not shown" },
      ],
    });
    const beforeRun = engine.store.run(reviewed);
    const beforeEvents = engine.store.events(reviewed);
    const beforeHash = planSha256(engine.store.plan(original.id));

    const converged = await engine.convergeRun(reviewed);
    expect(converged.unmet).toEqual(["AC2: 0 + 0 is 0", "AC3: 1 + 1 is 2"]);
    const followUp = converged.plan!;
    expect(followUp.id).not.toBe(original.id);
    expect(followUp.objective).toBe("Follow-up of run reviewed: Fix addition");
    expect(followUp.acceptance).toEqual(converged.unmet);
    expect(engine.store.plan(followUp.id)).toEqual(followUp);
    // Add-only: the run, its events and its plan are as they were.
    expect(engine.store.run(reviewed)).toEqual(beforeRun);
    expect(engine.store.events(reviewed)).toEqual(beforeEvents);
    expect(planSha256(engine.store.plan(original.id))).toBe(beforeHash);

    // Converging the follow-up's own run keeps one prefix, naming that run.
    engine.store.saveRun({
      id: "again",
      plan: followUp,
      status: "failed",
      createdAt: timestamp,
      updatedAt: timestamp,
      usage,
    });
    engine.store.event("again", "review.completed", {
      providerId: "local",
      passed: false,
      criteria: [{ met: "yes" }, { met: "no" }],
    });
    const again = await engine.convergeRun("again");
    expect(again.unmet).toEqual(["AC3: 1 + 1 is 2"]);
    expect(again.plan!.objective).toBe("Follow-up of run again: Fix addition");

    const met = finished("met", "succeeded");
    engine.store.event(met, "review.completed", {
      providerId: "local",
      passed: true,
      criteria: [{ met: "yes" }, { met: "yes" }, { met: "yes" }],
    });
    const createPlan = vi.spyOn(engine, "createPlan");
    expect(await engine.convergeRun(met)).toEqual({ runId: met, unmet: [] });
    expect(createPlan).not.toHaveBeenCalled();

    await expect(
      engine.convergeRun(finished("unreviewed", "failed")),
    ).rejects.toThrow("has no completed AI review");
    await expect(
      engine.convergeRun(finished("active", "running")),
    ).rejects.toThrow("converge only a run that has finished");
  });
  it("does not export private source or filenames from verification logs", async () => {
    const { root, config, data } = await fixture();
    config.policy = {
      ...config.policy,
      inference: "allowlisted",
      network: "allowlisted",
      allowedHosts: ["api.openai.com"],
      providers: ["cloud"],
      exportPaths: ["math.cjs"],
      maxAttempts: 2,
    };
    await writeJson(path.join(root, PROJECT_FILE), config);
    await configureProvider(data, {
      id: "cloud",
      kind: "openai",
      model: "fixture",
    });
    let workers = 0,
      checks = 0;
    const canary = "private/payroll-canary.ts: private customer business data";
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: async (input) => {
        if (++workers === 2) {
          expect(input.feedback).toContain("Required verification failed");
          expect(input.feedback).not.toContain(canary);
          expect(input.feedback).not.toContain("payroll");
        }
        return {
          model: "fixture",
          proposal: { summary: "proposal", requests: [], changes: [] },
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        };
      },
      verify: async (_workspace, commands, _policy, snapshotHash) =>
        commands.map((check) => ({
          ...check,
          code: ++checks === 1 ? 1 : 0,
          stdout: canary,
          stderr: canary,
          snapshotHash,
        })),
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["passes"],
    });
    const run = await engine.start(plan.id);
    expect((await engine.wait(run.id)).status).toBe("succeeded");
    expect(workers).toBe(2);
  });
  it("answers a cloud worker's request for a non-exportable file with feedback, then applies its change", async () => {
    const { root, config, data } = await fixture();
    config.policy = {
      ...config.policy,
      inference: "allowlisted",
      network: "allowlisted",
      allowedHosts: ["api.openai.com"],
      providers: ["cloud"],
      exportPaths: ["math.cjs"],
    };
    await writeJson(path.join(root, PROJECT_FILE), config);
    await configureProvider(data, {
      id: "cloud",
      kind: "openai",
      model: "fixture",
    });
    const inputs: { feedback?: string; context: string }[] = [];
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: viewing(["math.cjs"], async (input) => {
        inputs.push({
          feedback: input.feedback,
          context: JSON.stringify(input.context),
        });
        return {
          model: "fixture",
          proposal:
            inputs.length === 1
              ? {
                  summary: "Need the test",
                  requests: ["math.cjs", "math.test.cjs"],
                  changes: [],
                }
              : {
                  summary: "Fix addition",
                  requests: [],
                  changes: [
                    { path: "math.cjs", before: "a - b", after: "a + b" },
                  ],
                },
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        };
      }),
      verify: async (_workspace, checks, _policy, snapshotHash) =>
        checks.map((check) => ({
          ...check,
          code: 0,
          stdout: "",
          stderr: "",
          snapshotHash,
        })),
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["passes"],
    });
    const run = await engine.wait((await engine.start(plan.id)).id);
    expect(run.error ?? "").toBe("");
    expect(run.status).toBe("succeeded");
    expect(inputs).toHaveLength(2);
    // Refused whole, before anything is read, and named only as requested.
    expect(inputs[1]!.feedback).toContain(
      "You requested math.test.cjs, which this project does not share with your provider, so nothing was read.",
    );
    expect(inputs[1]!.context).not.toContain("assert.equal(add(2, 3), 5)");
    expect(
      engine.store
        .events(run.id)
        .filter((event) => event.type === "proposal.returned")
        .map((event) => event.data.reason),
    ).toEqual(["not-exportable"]);
  });
  it("answers a cloud worker's patch to a non-exportable or credential-named path the same way whether or not the file exists, without reading it", async () => {
    const PRIVATE = "private-deployment-value";
    // Built at run time, so this source holds no token-shaped literal.
    const tokenName = "gh" + "p_" + "Q7mZ2xK9vB4nR8tW3yL6pD1sF5hJ0cGa";
    // A path outside exportPaths, and an exportable one whose name looks
    // like a credential (the worker is never shown it, as a request for it
    // is refused).
    const targets = [
      {
        file: "notes/plan.md",
        exportPaths: ["math.cjs"],
        named: "notes/plan.md",
      },
      {
        file: `notes/${tokenName}.md`,
        exportPaths: ["math.cjs", "notes/**"],
        named: "1 path whose name looks like a credential",
      },
    ];
    // A creation over the file, and an edit whose before is in it: without
    // the refusal the first fails only when the file exists, and the second
    // applies only when it does.
    const cases = targets.flatMap((target) => [
      { target, change: { path: target.file, before: null, after: "x\n" } },
      { target, change: { path: target.file, before: PRIVATE, after: "x" } },
    ]);
    for (const { target, change } of cases) {
      const outcomes: unknown[] = [];
      for (const exists of [true, false]) {
        const { root, config, data } = await fixture();
        if (exists) {
          await mkdir(path.join(root, "notes"));
          await writeFile(path.join(root, target.file), `plan: ${PRIVATE}\n`);
        }
        config.policy = {
          ...config.policy,
          inference: "allowlisted",
          network: "allowlisted",
          allowedHosts: ["api.openai.com"],
          providers: ["cloud"],
          exportPaths: target.exportPaths,
        };
        await writeJson(path.join(root, PROJECT_FILE), config);
        await checked("git", ["add", "."], { cwd: root });
        await checked("git", ["commit", "-m", "test: private file"], {
          cwd: root,
        });
        await configureProvider(data, {
          id: "cloud",
          kind: "openai",
          model: "fixture",
        });
        const inputs: { feedback?: string; context: string }[] = [];
        const engine = await GraphEngine.open(root, {
          dockerAvailable: async () => true,
          worker: viewing(["math.cjs"], async (input) => {
            inputs.push({
              feedback: input.feedback,
              context: JSON.stringify(input.context),
            });
            return {
              model: "fixture",
              proposal: {
                summary: "Change the deployment",
                requests: [],
                changes: [change],
              },
              usage: {
                inputTokens: 1,
                outputTokens: 1,
                cachedTokens: 0,
                costUsd: 0,
                estimated: false,
              },
            };
          }),
          verify: async (_workspace, checks, _policy, snapshotHash) =>
            checks.map((check) => ({
              ...check,
              code: 0,
              stdout: "",
              stderr: "",
              snapshotHash,
            })),
        });
        engines.push(engine);
        const plan = await engine.createPlan({
          objective: "Change the deployment",
          acceptance: ["passes"],
        });
        const run = await engine.wait((await engine.start(plan.id)).id);
        expect(JSON.stringify(inputs)).not.toContain(PRIVATE);
        expect(JSON.stringify(inputs)).not.toContain(tokenName);
        // Nothing was written in the run's workspace either.
        if (run.workspace)
          expect(
            await readFile(path.join(run.workspace, target.file), "utf8").catch(
              () => "absent",
            ),
          ).toBe(exists ? `plan: ${PRIVATE}\n` : "absent");
        outcomes.push({
          status: run.status,
          error: run.error,
          feedback: inputs.map((input) => input.feedback ?? ""),
          returned: engine.store
            .events(run.id)
            .filter((event) => event.type === "proposal.returned")
            .map((event) => event.data.reason),
          applied: engine.store
            .events(run.id)
            .filter((event) => event.type === "patch.applied").length,
        });
      }
      // The provider sees the same answer either way: feedback once that
      // names only the path it sent, then the step stops.
      expect(outcomes[0]).toEqual(outcomes[1]);
      expect(outcomes[0]).toMatchObject({
        status: "failed",
        returned: ["not-exportable"],
        applied: 0,
      });
      expect((outcomes[0] as { feedback: string[] }).feedback[1]).toContain(
        `You proposed changes to ${target.named}, which this project does not share with your provider, so nothing was read or written.`,
      );
    }
  }, 120_000);
  it("answers a cloud worker's request for a credential-named file with feedback it can receive, then applies its change", async () => {
    const { root, config, data } = await fixture();
    // Built at run time, so this source holds no token-shaped literal.
    const tokenName = "gh" + "p_" + "Q7mZ2xK9vB4nR8tW3yL6pD1sF5hJ0cGa";
    const named = `fixtures/${tokenName}.json`;
    await mkdir(path.join(root, "fixtures"));
    await writeFile(path.join(root, named), '{ "fixture": true }\n');
    config.policy = {
      ...config.policy,
      inference: "allowlisted",
      network: "allowlisted",
      allowedHosts: ["api.openai.com"],
      providers: ["cloud"],
      // Exportable by policy: the refusal is the credential screen's.
      exportPaths: ["math.cjs", "fixtures/**"],
    };
    await writeJson(path.join(root, PROJECT_FILE), config);
    await checked("git", ["add", "."], { cwd: root });
    await checked("git", ["commit", "-m", "test: credential-named fixture"], {
      cwd: root,
    });
    await configureProvider(data, {
      id: "cloud",
      kind: "openai",
      model: "fixture",
      apiKeyEnv: "GRAPH_TEST_API_KEY",
    });
    vi.stubEnv("GRAPH_TEST_API_KEY", "fixture-only-not-a-real-key");
    const proposals = [
      { summary: "Need the fixture", requests: [named], changes: [] },
      { summary: "Read the source", requests: ["math.cjs"], changes: [] },
      {
        summary: "Fix addition",
        requests: [],
        changes: [{ path: "math.cjs", before: "a - b", after: "a + b" }],
      },
    ];
    const sent: string[] = [];
    // The real API worker, so its dispatch guard sees the feedback.
    const providerFetch = vi.fn(
      async (_url: string, init: { body: string }) => {
        sent.push(String(init.body));
        return new Response(
          JSON.stringify({
            model: "fixture",
            output: [
              {
                content: [
                  {
                    type: "output_text",
                    text: JSON.stringify(proposals[sent.length - 1]),
                  },
                ],
              },
            ],
            usage: { input_tokens: 10, output_tokens: 5 },
          }),
        );
      },
    );
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: (input) => invokeApiWorker(input, providerFetch),
      verify: async (_workspace, checks, _policy, snapshotHash) =>
        checks.map((check) => ({
          ...check,
          code: 0,
          stdout: "",
          stderr: "",
          snapshotHash,
        })),
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["passes"],
    });
    const run = await engine.wait((await engine.start(plan.id)).id);
    expect(run.error ?? "").toBe("");
    expect(run.status).toBe("succeeded");
    // One round of feedback, which counts the path rather than naming it,
    // then a request for the file the change edits.
    expect(sent).toHaveLength(3);
    expect(sent[1]).toContain(
      "You requested 1 path whose name looks like a credential, which this project does not share with your provider, so nothing was read.",
    );
    for (const body of sent) expect(body).not.toContain(tokenName);
    expect(
      engine.store
        .events(run.id)
        .filter((event) => event.type === "proposal.returned")
        .map((event) => event.data.reason),
    ).toEqual(["not-exportable"]);
  });
  it("allows repeated close notifications", async () => {
    const { root } = await fixture();
    const engine = await GraphEngine.open(root);
    engines.push(engine);
    await Promise.all([engine.close(), engine.close()]);
    await expect(engine.close()).resolves.toBeUndefined();
  });
  // Windows refuses to rename or remove a folder holding an open database
  // file, so a close() that resolved early shows as EBUSY in teardown.
  it("releases the database files once close resolves", async () => {
    const { root, data } = await fixture();
    const engine = await GraphEngine.open(root);
    engines.push(engine);
    await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["addition passes"],
    });
    await engine.close();
    const moved = `${data}-moved`;
    roots.push(moved);
    await rename(data, moved);
    await expect(stat(moved)).resolves.toBeTruthy();
  });
  // A person's Ctrl-C closes the engine while `run` or `resume` may still be
  // checking that the run can go ahead. close() then finds no run to cancel,
  // so the run must not be launched once those checks finish.
  it("launches no run when the engine starts closing while start or resume checks it can run", async () => {
    const { root, data, config } = await fixture();
    const worker = vi.fn(
      viewing(["math.cjs"], async () => ({
        model: "fixture",
        proposal: {
          summary: "Fix addition",
          requests: [],
          changes: [{ path: "math.cjs", before: "a - b", after: "a + b" }],
        },
        usage: {
          inputTokens: 1,
          outputTokens: 1,
          cachedTokens: 0,
          costUsd: 0,
          estimated: false,
        },
      })),
    );
    let checks = 0;
    // Holds the Docker probe once armed, so the test can close the engine
    // while start or resume awaits it.
    let held: { probed: () => void; answer: Promise<boolean> } | undefined;
    const engineWith = async () => {
      const engine = await GraphEngine.open(root, {
        dockerAvailable: async () => {
          if (!held) return true;
          held.probed();
          return held.answer;
        },
        worker,
        verify: async (_workspace, commands, _policy, snapshotHash) => {
          if (++checks === 1)
            throw new Error("Verification temporarily unavailable");
          return commands.map((check) => ({
            ...check,
            code: 0,
            stdout: "passed",
            stderr: "",
            snapshotHash,
          }));
        },
      });
      engines.push(engine);
      return engine;
    };
    // Starts `setup` and, while it awaits the Docker probe, closes the
    // engine. The context engine's close is held until setup has settled,
    // as one still indexing holds it, so setup would otherwise reach the
    // run store before it closes.
    const closeDuringSetup = async <T>(
      engine: GraphEngine,
      setup: () => Promise<T>,
    ) => {
      let probed!: () => void;
      const probing = new Promise<void>((resolve) => (probed = resolve));
      let answer!: (available: boolean) => void;
      held = {
        probed,
        answer: new Promise<boolean>((resolve) => (answer = resolve)),
      };
      const settled = setup().then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
      await probing;
      held = undefined;
      const closeContext = engine.context.close.bind(engine.context);
      let finish!: () => void;
      const finishing = new Promise<void>((resolve) => (finish = resolve));
      vi.spyOn(engine.context, "close").mockImplementation(async () => {
        await finishing;
        await closeContext();
      });
      const closing = engine.close();
      answer(true);
      try {
        return await settled;
      } finally {
        finish();
        await closing;
      }
    };
    const stored = () => {
      const store = new RunStore(data, config.projectId);
      try {
        return store.runs();
      } finally {
        store.close();
      }
    };

    // A run whose first attempt failed after its workspace was created, so
    // a resume goes straight from its checks to launching the run.
    const first = await engineWith();
    const plan = await first.createPlan({
      objective: "Fix addition",
      acceptance: ["addition passes"],
    });
    const failed = await first.wait((await first.start(plan.id)).id);
    expect(failed.status).toBe("failed");
    expect(failed.workspace).toBeTruthy();
    expect(worker).toHaveBeenCalledTimes(2);
    expect(checks).toBe(1);
    const resumed = await closeDuringSetup(first, () =>
      first.resume(failed.id, true),
    );
    expect(resumed).toEqual({
      error: new Error("The engine is closing, so the run was not resumed"),
    });
    expect(stored()).toMatchObject([{ id: failed.id, status: "failed" }]);

    // A fresh plan, since a plan starts only one run.
    const second = await engineWith();
    const fresh = await second.createPlan({
      objective: "Fix addition again",
      acceptance: ["addition passes"],
    });
    const started = await closeDuringSetup(second, () =>
      second.start(fresh.id),
    );
    expect(started).toEqual({
      error: new Error("The engine is closing, so the run was not started"),
    });
    expect(stored()).toMatchObject([{ id: failed.id, status: "failed" }]);
    // Neither setup reached the worker or the checks.
    expect(worker).toHaveBeenCalledTimes(2);
    expect(checks).toBe(1);
  });
  it.runIf(process.env.GRAPH_ENGINE_DOCKER_TESTS === "1")(
    "executes real offline Docker verification on an isolated source view",
    async () => {
      const { root } = await fixture();
      const engine = await GraphEngine.open(root, {
        worker: viewing(["math.cjs"], async () => ({
          model: "fixture",
          proposal: {
            summary: "Fix addition",
            requests: [],
            changes: [{ path: "math.cjs", before: "a - b", after: "a + b" }],
          },
          usage: {
            inputTokens: 10,
            outputTokens: 10,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        })),
      });
      engines.push(engine);
      const plan = await engine.createPlan({
        objective: "Fix addition",
        acceptance: ["node test succeeds"],
      });
      const run = await engine.start(plan.id);
      const result = await engine.wait(run.id);
      expect(
        result.error,
        JSON.stringify(engine.store.events(run.id)),
      ).toBeUndefined();
      expect(result.status).toBe("succeeded");
    },
  );
});

describe("security gate", () => {
  const passingVerify: NonNullable<
    Parameters<typeof GraphEngine.open>[1]
  >["verify"] = async (_workspace, checks, _policy, snapshotHash) =>
    checks.map((check) => ({
      ...check,
      code: 0,
      stdout: "passed",
      stderr: "",
      snapshotHash,
    }));
  const fixingProposal = async (): Promise<WorkerResult> => ({
    model: "fixture",
    proposal: {
      summary: "Fix addition",
      requests: [],
      changes: [{ path: "math.cjs", before: "a - b", after: "a + b" }],
    },
    usage: {
      inputTokens: 1,
      outputTokens: 1,
      cachedTokens: 0,
      costUsd: 0,
      estimated: false,
    },
  });
  const fixingWorker = viewing(["math.cjs"], fixingProposal);
  const finding = (fingerprint: string) => ({
    tool: "semgrep",
    rule: "javascript.eval-detected",
    path: "math.cjs",
    line: 1,
    message: "eval",
    fingerprint,
  });
  const run = async (
    baseline: string[] | Record<string, unknown> | undefined,
    scan: Parameters<typeof GraphEngine.open>[1] extends infer D
      ? D extends { securityScan?: infer S }
        ? S
        : never
      : never,
    // One attempt keeps a gate failure final; more let findings become
    // feedback the worker can fix.
    attempts = 1,
    worker = fixingWorker,
  ) => {
    const { root, config } = await fixture();
    config.policy.maxAttempts = attempts;
    await writeJson(path.join(root, PROJECT_FILE), config);
    await checked("git", ["commit", "--allow-empty", "-am", "test: attempts"], {
      cwd: root,
    });
    if (baseline) {
      await writeFile(
        path.join(root, ".graph/security-baseline.json"),
        JSON.stringify(
          Array.isArray(baseline)
            ? {
                version: 1,
                findings: baseline.map((fingerprint) => ({
                  fingerprint,
                  tool: "semgrep",
                  rule: "javascript.eval-detected",
                  path: "math.cjs",
                })),
              }
            : baseline,
        ),
      );
      await checked("git", ["add", ".graph/security-baseline.json"], {
        cwd: root,
      });
      await checked("git", ["commit", "-m", "test: baseline"], { cwd: root });
      // An uncommitted edit accepting everything must not count.
      await writeFile(
        path.join(root, ".graph/security-baseline.json"),
        JSON.stringify({
          version: 1,
          findings: [{ fingerprint: "introduced" }],
        }),
      );
    }
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: viewing(["math.cjs"], worker),
      verify: passingVerify,
      securityScan: scan,
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["2 + 3 is 5"],
    });
    const result = await engine.wait((await engine.start(plan.id)).id);
    return {
      result,
      engine,
      root,
      events: engine.store.events(result.id),
    };
  };

  it("fails a run whose verified result adds a finding missing from the reviewed baseline", async () => {
    const { result, events } = await run(["accepted"], async () => ({
      tools: ["semgrep"],
      findings: [finding("accepted"), finding("introduced")],
      errors: [],
      unscanned: [],
    }));
    expect(result.status).toBe("failed");
    expect(result.error).toContain(
      "Security scan found 1 finding(s) not in the reviewed baseline",
    );
    expect(
      events.find((event) => event.type === "security.scan_completed")?.data,
    ).toMatchObject({
      findings: 2,
      new: [{ rule: "javascript.eval-detected" }],
    });
    expect(events.map((event) => event.type)).not.toContain(
      "publication.started",
    );
  });

  it("returns new findings to the worker as feedback and succeeds once they are fixed", async () => {
    const feedback: (string | undefined)[] = [];
    let scans = 0;
    const { result, events } = await run(
      ["accepted"],
      async () => ({
        tools: ["semgrep"],
        findings: ++scans === 1 ? [finding("introduced")] : [],
        errors: [],
        unscanned: [],
      }),
      3,
      async (input) => {
        feedback.push(input.feedback);
        return {
          model: "fixture",
          proposal: {
            summary: "Fix addition",
            requests: [],
            changes: [
              feedback.length === 1
                ? { path: "math.cjs", before: "a - b", after: "a + b" }
                : {
                    path: "math.cjs",
                    before: "a + b;",
                    after: "a + b; // no eval",
                  },
            ],
          },
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        };
      },
    );
    expect(result.error ?? "").toBe("");
    expect(result.status).toBe("succeeded");
    expect(feedback[1]).toContain(
      "The security scan found 1 finding(s) that are not in the project's reviewed baseline",
    );
    expect(feedback[1]).toContain(
      "math.cjs:1 [semgrep javascript.eval-detected]",
    );
    expect(
      events.filter((event) => event.type === "security.scan_started"),
    ).toHaveLength(2);
    expect(events.at(-1)?.type).toBeDefined();
  });

  it("summarizes security findings past the first 20 and records which earlier findings were fixed", async () => {
    const feedback: (string | undefined)[] = [];
    // Scanner fingerprints are hex digests; they must survive storage as
    // they are to be compared on the next scan.
    const print = (index: number) => index.toString(16).padStart(32, "a");
    const many = Array.from({ length: 23 }, (_, index) => ({
      ...finding(print(index)),
      rule: index < 21 ? "javascript.eval-detected" : "javascript.other",
    }));
    let scans = 0;
    const { result, events } = await run(
      ["accepted"],
      async () => ({
        tools: ["semgrep"],
        findings: ++scans === 1 ? many : [many[0]!],
        errors: [],
        unscanned: [],
      }),
      2,
      async (input) => {
        feedback.push(input.feedback);
        return {
          model: "fixture",
          proposal: {
            summary: "Fix addition",
            requests: [],
            changes: [
              feedback.length === 1
                ? { path: "math.cjs", before: "a - b", after: "a + b" }
                : {
                    path: "math.cjs",
                    before: "a + b;",
                    after: "a + b; // no eval",
                  },
            ],
          },
          usage: {
            inputTokens: 1,
            outputTokens: 1,
            cachedTokens: 0,
            costUsd: 0,
            estimated: false,
          },
        };
      },
    );
    expect(result.status).toBe("failed");
    const listed = feedback[1]!
      .split("\n")
      .filter((line) => line.startsWith("- math.cjs"));
    expect(listed).toHaveLength(20);
    expect(feedback[1]).toContain(
      "- and 3 more: semgrep javascript.eval-detected (1), semgrep javascript.other (2)",
    );
    const scansCompleted = events.filter(
      (event) => event.type === "security.scan_completed",
    );
    expect(scansCompleted[0]?.data.new).toContainEqual(
      expect.objectContaining({ fingerprint: print(0) }),
    );
    const verified = events.filter(
      (event) => event.type === "security.verify_fix",
    );
    expect(verified).toHaveLength(1);
    expect(verified[0]!.data).toEqual({
      fixed: many.slice(1).map((item) => item.fingerprint),
      stillPresent: [print(0)],
    });
  });

  it("compares every earlier new fingerprint, not only the 200 listed in full", async () => {
    const print = (index: number) => index.toString(16).padStart(32, "b");
    const many = Array.from({ length: 205 }, (_, index) =>
      finding(print(index)),
    );
    let scans = 0;
    let attempts = 0;
    const { result, events } = await run(
      ["accepted"],
      async () => ({
        tools: ["semgrep"],
        findings: ++scans === 1 ? many : [],
        errors: [],
        unscanned: [],
      }),
      2,
      viewing(["math.cjs"], async () => ({
        ...(await fixingProposal()),
        proposal: {
          summary: "Fix addition",
          requests: [],
          changes: [
            ++attempts === 1
              ? { path: "math.cjs", before: "a - b", after: "a + b" }
              : {
                  path: "math.cjs",
                  before: "a + b;",
                  after: "a + b; // no eval",
                },
          ],
        },
      })),
    );
    expect(result.status).toBe("succeeded");
    const first = events.find(
      (event) => event.type === "security.scan_completed",
    )!.data;
    expect(first.new).toHaveLength(200);
    expect(first.newFingerprints).toEqual(many.map((item) => item.fingerprint));
    expect(first).not.toHaveProperty("fingerprintsTruncated");
    const verified = events.find(
      (event) => event.type === "security.verify_fix",
    )!.data;
    expect(verified).toEqual({
      fixed: many.map((item) => item.fingerprint),
      stillPresent: [],
    });
  });

  it("gates dependency advisories only on lockfiles the run changed", async () => {
    const advisory = (lockfile: string) => async () => ({
      tools: ["osv-scanner"],
      findings: [
        {
          tool: "osv-scanner",
          rule: "GHSA-35jh-r3h4-6jhm",
          path: lockfile,
          line: 3,
          message: "lodash@4.17.15 (npm): Command Injection in lodash",
          resource: "lodash@4.17.15",
          fingerprint: `osv-${lockfile}`,
        },
      ],
      errors: [],
      unscanned: [],
    });
    // A new advisory about a dependency the run did not touch is recorded.
    const untouched = await run(["accepted"], advisory("package-lock.json"));
    expect(untouched.result.status).toBe("succeeded");
    expect(
      untouched.events.find((event) => event.type === "security.scan_completed")
        ?.data,
    ).toMatchObject({
      new: [],
      advisory: [expect.objectContaining({ rule: "GHSA-35jh-r3h4-6jhm" })],
    });
    // The same advisory on a lockfile the run wrote holds the change back.
    const written = await run(["accepted"], advisory("math.cjs"));
    expect(written.result.status).toBe("failed");
    expect(written.result.error).toContain(
      "Security scan found 1 finding(s) not in the reviewed baseline",
    );
  });

  // The catalog lists lockfile names in lower case; Cargo.lock, Gemfile.lock
  // and Pipfile.lock are capitalized on disk. pubspec.lock is Dart's (the
  // Pub ecosystem in OSV).
  it.each([
    ["package-lock.json", '{ "lockfileVersion": 3, "packages": {} }\n'],
    ["Cargo.lock", "version = 3\n"],
    ["pubspec.lock", 'packages: {}\nsdks:\n  dart: ">=3.8.0 <4.0.0"\n'],
    ["Gemfile.lock", "GEM\n  specs:\n"],
    ["Pipfile.lock", '{ "default": {} }\n'],
  ])(
    "does not pass a run that changed a lockfile when no dependency database was downloaded (%s)",
    async (lockfile, contents) => {
      const clean = async () => ({
        tools: ["semgrep"],
        findings: [],
        errors: [],
        unscanned: [],
      });
      const lockfileWorker = viewing(["math.cjs"], async () => ({
        ...(await fixingProposal()),
        proposal: {
          summary: "Fix addition and pin a dependency",
          requests: [],
          changes: [
            { path: "math.cjs", before: "a - b", after: "a + b" },
            {
              path: lockfile,
              before: null,
              after: contents,
            },
          ],
        },
      }));
      const changed = await run(["accepted"], clean, 1, lockfileWorker);
      expect(changed.result.status).toBe("failed");
      expect(changed.result.error).toContain(
        `This run changed ${lockfile}, but no OSV vulnerability database has been downloaded`,
      );
      // The download needs the OSV host allowed, and that policy change
      // voids the run unless the policy is put back exactly.
      expect(changed.result.error).toContain(
        "osv-vulnerabilities.storage.googleapis.com in policy.allowedHosts",
      );
      expect(changed.result.error).toContain(
        "restore .graph/project.json exactly as it was",
      );
      expect(changed.result.error).toContain(
        `graph-engine resume ${changed.result.id} --reconciled`,
      );
      expect(
        changed.events.find((event) => event.type === "security.tool_not_run")
          ?.data,
      ).toMatchObject({ tool: "osv-scanner", lockfiles: [lockfile] });
      expect(
        changed.engine.store.outcomes(changed.result.id).at(-1)?.security,
      ).not.toBe("passed");
    },
  );

  it("warns when a run starts that a changed lockfile would stop it for want of a dependency database", async () => {
    const start = async (options: {
      lockfile: boolean | string;
      database: boolean;
    }) => {
      const { root, data } = await fixture();
      await writeFile(
        path.join(root, ".graph/security-baseline.json"),
        JSON.stringify({ version: 1, findings: [] }),
      );
      if (options.lockfile)
        await writeFile(
          path.join(
            root,
            typeof options.lockfile === "string"
              ? options.lockfile
              : "package-lock.json",
          ),
          '{ "lockfileVersion": 3, "packages": {} }\n',
        );
      await checked("git", ["add", "."], { cwd: root });
      await checked("git", ["commit", "-m", "test: baseline"], { cwd: root });
      if (options.database) {
        await mkdir(path.join(data, "security-db", "osv"), {
          recursive: true,
        });
        await writeFile(
          path.join(data, "security-db", "osv", "graph-updated.json"),
          JSON.stringify({ updatedAt: new Date().toISOString() }),
        );
      }
      const engine = await GraphEngine.open(root, {
        dockerAvailable: async () => true,
        worker: fixingWorker,
        verify: passingVerify,
        securityScan: async () => ({
          tools: ["semgrep"],
          findings: [],
          errors: [],
          unscanned: [],
        }),
      });
      engines.push(engine);
      const plan = await engine.createPlan({
        objective: "Fix addition",
        acceptance: ["2 + 3 is 5"],
      });
      const started = await engine.start(plan.id);
      // Recorded before the run does any work.
      const warning = engine.store
        .events(started.id)
        .find((event) => event.type === "security.database_missing");
      await engine.wait(started.id);
      return warning;
    };
    const warning = await start({ lockfile: true, database: false });
    expect(warning?.data).toMatchObject({
      tool: "osv-scanner",
      lockfiles: ["package-lock.json"],
    });
    expect(String(warning?.data.message)).toContain(
      "osv-vulnerabilities.storage.googleapis.com in policy.allowedHosts",
    );
    expect(String(warning?.data.message)).toContain(
      "restore .graph/project.json exactly as it was",
    );
    // Any lockfile OSV-Scanner reads counts, not only a fixed list of names.
    for (const name of ["uv.lock", "requirements-dev.txt", "bun.lock"])
      expect(
        (await start({ lockfile: name, database: false }))?.data,
      ).toMatchObject({ lockfiles: [name] });
    // No lockfile to scan, or a downloaded database: nothing to warn about.
    expect(await start({ lockfile: false, database: false })).toBeUndefined();
    expect(await start({ lockfile: true, database: true })).toBeUndefined();
  }, 120_000);

  it("records the security gate in each run's outcome", async () => {
    const failing = await run(["accepted"], async () => ({
      tools: ["semgrep"],
      findings: [finding("introduced")],
      errors: [],
      unscanned: [],
    }));
    const passing = await run(["accepted"], async () => ({
      tools: ["semgrep"],
      findings: [finding("accepted")],
      errors: [],
      unscanned: [],
    }));
    const unscanned = await run(undefined, async () => ({
      tools: [],
      findings: [],
      errors: [],
      unscanned: [],
    }));
    for (const [{ engine, result }, security] of [
      [failing, "failed"],
      [passing, "passed"],
      [unscanned, "not-run"],
    ] as const)
      expect(engine.store.outcomes(result.id).at(-1)?.security).toBe(security);
  });

  it("accepts a result whose findings are all in the baseline, and refuses an incomplete scan", async () => {
    const accepted = await run(["accepted"], async () => ({
      tools: ["semgrep"],
      findings: [finding("accepted")],
      errors: [],
      unscanned: [],
    }));
    expect(accepted.result.status).toBe("succeeded");
    const incomplete = await run(["accepted"], async () => ({
      tools: ["semgrep"],
      findings: [],
      errors: ["semgrep: exited 2"],
      unscanned: [],
    }));
    expect(incomplete.result.status).toBe("failed");
    expect(incomplete.result.error).toContain("Security scan was incomplete");
  });

  it("refuses changed files the scanner could not read and malformed baselines", async () => {
    const unreadable = await run(["accepted"], async () => ({
      tools: ["hadolint"],
      findings: [],
      errors: [],
      unscanned: [{ path: "math.cjs", reason: "binary content" }],
    }));
    expect(unreadable.result.status).toBe("failed");
    expect(unreadable.result.error).toContain(
      "could not read 1 file(s) this run wrote (math.cjs: binary content)",
    );
    const malformed = await run({ version: 1 }, async () => ({
      tools: [],
      findings: [],
      errors: [],
      unscanned: [],
    }));
    expect(malformed.result.status).toBe("failed");
    expect(malformed.result.error).toContain(
      "is not a valid security baseline",
    );
  });

  it("keeps the gate of the run's own base commit when the checkout changes", async () => {
    const introduced = async () => ({
      tools: ["semgrep"],
      findings: [finding("introduced")],
      errors: [],
      unscanned: [{ path: "logo.png", reason: "binary content" }],
    });
    const { result, engine, root } = await run(["accepted"], introduced);
    expect(result.error).toContain("1 finding(s) not in the reviewed baseline");
    // An unreadable file the worker did not write is not held against it.
    expect(result.error).not.toContain("logo.png");
    await checked("git", ["checkout", "--quiet", "--force", "HEAD~1"], {
      cwd: root,
    });
    const before = engine.store.events(result.id).length;
    await engine.resume(result.id, true);
    const resumed = await engine.wait(result.id);
    expect(resumed.status).toBe("failed");
    // The resumed scan still judges against the run's own base commit, so
    // the finding is still new although the checkout no longer has it.
    const rescans = engine.store
      .events(result.id)
      .slice(before)
      .filter((event) => event.type === "security.scan_completed");
    expect(rescans.length).toBeGreaterThan(0);
    expect(rescans[0]!.data.new).toEqual([
      expect.objectContaining({ rule: "javascript.eval-detected" }),
    ]);
  });

  it("does not scan a project that keeps no reviewed baseline", async () => {
    let scanned = false;
    const { result } = await run(undefined, async () => {
      scanned = true;
      return { tools: [], findings: [], errors: [], unscanned: [] };
    });
    expect(result.status).toBe("succeeded");
    expect(scanned).toBe(false);
  });
});

describe("code review gate", () => {
  const passingVerify: NonNullable<
    Parameters<typeof GraphEngine.open>[1]
  >["verify"] = async (_workspace, checks, _policy, snapshotHash) =>
    checks.map((check) => ({
      ...check,
      code: 0,
      stdout: "passed",
      stderr: "",
      snapshotHash,
    }));
  const usage = {
    inputTokens: 1,
    outputTokens: 1,
    cachedTokens: 0,
    costUsd: 0,
    estimated: false,
  };
  type Review = {
    verdict: "approve" | "request-changes";
    summary: string;
    criteria: {
      criterion: string;
      met: "yes" | "no" | "unknown";
      evidence: string;
    }[];
    findings: {
      severity: "blocking" | "advisory";
      path: string | null;
      line: number | null;
      message: string;
    }[];
    scanRulings?: {
      id: string;
      ruling: "raised" | "dropped";
      reason: string;
    }[];
  };
  const approve: Review = {
    verdict: "approve",
    summary: "Looks right",
    criteria: [{ criterion: "2 + 3 is 5", met: "yes", evidence: "a + b" }],
    findings: [],
  };
  type FixCheck = {
    verdict: "fixed" | "still_present" | "inconclusive";
    evidence: string;
  };
  const setup = async (options: {
    reviews: (Review | Error)[];
    /** Answers for checks of earlier findings; each defaults to fixed. */
    fixChecks?: (FixCheck | Error)[];
    reviewer?: { kind: "local" | "openai" };
    /** Runs the worker as a cloud provider, ahead of the reviewer. */
    cloudWorker?: boolean;
    attempts?: number;
    extraChanges?: { path: string; before: null; after: string }[];
    prepare?: (root: string) => Promise<void>;
    configure?: (config: ProjectConfig, root: string) => Promise<void>;
    /** Runs as the worker is called for the given (1-based) round. */
    beforeWorker?: (round: number, data: string) => Promise<void>;
    /** The decision client for the optional review-round priors. */
    reviewPriorDecide?: NonNullable<
      Parameters<typeof GraphEngine.open>[1]
    >["reviewPriorDecide"];
    /** Builds the review from the scan findings the reviewer was given. */
    reviewFrom?: (given: { id: string; status: string }[]) => unknown;
    securityScan?: Parameters<typeof GraphEngine.open>[1] extends infer D
      ? D extends { securityScan?: infer S }
        ? S
        : never
      : never;
  }) => {
    const { root, config, data } = await fixture();
    const reviewerKind = options.reviewer?.kind ?? "local";
    config.policy.providers = [
      options.cloudWorker ? "cloud" : "local",
      "reviewer",
    ];
    config.policy.maxAttempts = options.attempts ?? 3;
    if (reviewerKind !== "local" || options.cloudWorker) {
      config.policy.inference = "allowlisted";
      config.policy.network = "allowlisted";
      config.policy.allowedHosts = ["api.openai.com"];
    }
    config.review = { providerId: "reviewer" };
    await options.configure?.(config, root);
    await writeJson(path.join(root, PROJECT_FILE), config);
    await checked("git", ["commit", "-am", "test: reviewer"], { cwd: root });
    await configureProvider(data, {
      id: "reviewer",
      kind: reviewerKind,
      model: "reviewer-fixture",
      ...(reviewerKind === "openai"
        ? { apiKeyEnv: "GRAPH_TEST_REVIEW_KEY" }
        : {}),
    });
    if (options.cloudWorker) {
      await configureProvider(data, {
        id: "cloud",
        kind: "openai",
        model: "fixture",
      });
    }
    const feedback: (string | undefined)[] = [];
    const reviewed: string[] = [];
    const fixChecked: { id: string; diff: string }[] = [];
    const reviews = [...options.reviews];
    const fixChecks = [...(options.fixChecks ?? [])];
    await options.prepare?.(root);
    const engine = await GraphEngine.open(root, {
      dockerAvailable: async () => true,
      worker: viewing(["math.cjs", "math.test.cjs"], async (input) => {
        feedback.push(input.feedback);
        await options.beforeWorker?.(feedback.length, data);
        return {
          model: "fixture",
          proposal: {
            summary: "Fix addition",
            requests: [],
            changes:
              feedback.length === 1
                ? [
                    { path: "math.cjs", before: "a - b", after: "a + b" },
                    ...(options.extraChanges ?? []),
                  ]
                : [
                    {
                      path: "math.test.cjs",
                      before: "assert.equal(add(2, 3), 5);",
                      after:
                        "assert.equal(add(2, 3), 5);\nassert.equal(add(1, 1), 2);",
                    },
                  ],
          },
          usage,
        };
      }),
      verify: passingVerify,
      ...(options.reviewPriorDecide
        ? { reviewPriorDecide: options.reviewPriorDecide }
        : {}),
      ...(options.securityScan ? { securityScan: options.securityScan } : {}),
      review: async (input) => {
        reviewed.push(input.diff);
        const next = reviews.shift() ?? approve;
        if (next instanceof Error) throw next;
        const built = options.reviewFrom
          ? (options.reviewFrom(input.scanFindings ?? []) as Review)
          : next;
        return { review: built, model: "reviewer-fixture", usage };
      },
      verifyFix: async (input) => {
        fixChecked.push({ id: input.finding.id, diff: input.diff });
        const next = fixChecks.shift() ?? {
          verdict: "fixed" as const,
          evidence: "gone",
        };
        if (next instanceof Error) throw next;
        return { result: next, model: "reviewer-fixture", usage };
      },
    });
    engines.push(engine);
    const plan = await engine.createPlan({
      objective: "Fix addition",
      acceptance: ["2 + 3 is 5"],
      ...(options.cloudWorker ? { providerId: "cloud" } : {}),
    });
    const result = await engine.wait(
      (await engine.start(plan.id, { approvedByPerson: true })).id,
    );
    return {
      root,
      config,
      engine,
      result,
      feedback,
      reviewed,
      fixChecked,
      events: engine.store.events(result.id),
    };
  };

  it("lets a person approve in place of the reviewer, recorded as a person's approval", async () => {
    const changes: Review = {
      verdict: "request-changes",
      summary: "Add more tests",
      criteria: [{ criterion: "2 + 3 is 5", met: "yes", evidence: "a + b" }],
      findings: [],
    };
    // One attempt: the run stops at review with its checks passed.
    const { engine, result } = await setup({
      reviews: [changes, changes, changes],
      attempts: 1,
    });
    expect(result.status).toBe("failed");
    await expect(engine.approveReview(result.id, "   ")).rejects.toThrow(
      "Say why you approve the change",
    );
    await engine.approveReview(
      result.id,
      "I reviewed the change and the tests myself",
    );
    await engine.resume(result.id, true);
    const resumed = await engine.wait(result.id);
    expect(resumed.error ?? "").toBe("");
    expect(resumed.status).toBe("succeeded");
    const outcome = engine.store.outcomes(result.id).at(-1)!;
    expect(outcome.review).toEqual({
      verdict: "approved-by-person",
      passed: true,
      by: "person",
    });
    await engine.recordAcceptance(result.id, { accepted: true });
    expect(engine.store.outcomes(result.id).at(-1)!.humanAcceptance).toBe(
      "accepted",
    );
  });

  it("refuses a person's approval when the checks did not pass or the change moved", async () => {
    const changes: Review = {
      verdict: "request-changes",
      summary: "Add more tests",
      criteria: [],
      findings: [],
    };
    const { engine, result } = await setup({
      reviews: [changes, changes, changes],
      attempts: 1,
    });
    // The retained change no longer matches the snapshot that passed.
    await writeFile(
      path.join(result.workspace!, "math.cjs"),
      "exports.add = (a, b) => a * b;\n",
    );
    await expect(engine.approveReview(result.id, "Looks fine")).rejects.toThrow(
      "no longer matches the snapshot whose checks passed",
    );
    // A run that never reached review cannot be approved this way.
    const { engine: other, result: noReview } = await (async () => {
      const { root } = await fixture();
      const plain = await GraphEngine.open(root, {
        dockerAvailable: async () => true,
        worker: async () => {
          throw new Error("worker unavailable");
        },
        verify: unreachedVerify,
      });
      engines.push(plain);
      const plan = await plain.createPlan({
        objective: "Fix addition",
        acceptance: ["2 + 3 is 5"],
      });
      return {
        engine: plain,
        result: await plain.wait((await plain.start(plan.id)).id),
      };
    })();
    expect(noReview.status).toBe("failed");
    await expect(other.approveReview(noReview.id, "ok")).rejects.toThrow(
      "did not stop at code review",
    );
  });

  it("refuses a person's approval for a run the reviewer approved that failed afterwards", async () => {
    const { engine, result } = await setup({
      reviews: [approve],
      reviewFrom: (given) => ({
        ...approve,
        scanRulings: given.map(({ id }) => ({
          id,
          ruling: "dropped" as const,
          reason: "toy",
        })),
      }),
      attempts: 1,
      prepare: async (root) => {
        await writeFile(
          path.join(root, ".graph/security-baseline.json"),
          JSON.stringify({ version: 1, findings: [] }),
        );
        await checked("git", ["add", ".graph/security-baseline.json"], {
          cwd: root,
        });
        await checked("git", ["commit", "-m", "test: baseline"], {
          cwd: root,
        });
      },
      securityScan: async () => ({
        tools: ["semgrep"],
        findings: [
          {
            tool: "semgrep",
            rule: "javascript.eval-detected",
            path: "math.cjs",
            line: 1,
            message: "eval",
            fingerprint: "new",
          },
        ],
        errors: [],
        unscanned: [],
      }),
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("Security scan found");
    // Checks passed, but a run that failed afterwards awaits no acceptance.
    expect(result.completion).toBeUndefined();
    await expect(engine.approveReview(result.id, "Looks fine")).rejects.toThrow(
      "did not stop at code review",
    );
  });

  it("refuses a person's approval when the latest attempt stopped before reaching review again", async () => {
    const changes: Review = {
      verdict: "request-changes",
      summary: "Add more tests",
      criteria: [],
      findings: [],
    };
    const { engine, result } = await setup({
      reviews: [changes, changes, changes],
      attempts: 1,
    });
    expect(result.status).toBe("failed");
    // A resume that stopped before running its checks (in context assembly,
    // say): the earlier attempt's review is not where this attempt stopped.
    engine.store.event(result.id, "recovery.acknowledged", {});
    engine.store.event(result.id, "run.started", { resuming: true });
    await expect(engine.approveReview(result.id, "Looks fine")).rejects.toThrow(
      "latest attempt did not stop at code review",
    );
    expect(
      engine.store
        .events(result.id)
        .some((event) => event.type === "review.person_approved"),
    ).toBe(false);
  });

  describe("scan rulings", () => {
    const baselineOnly = async (root: string) => {
      await writeFile(
        path.join(root, ".graph/security-baseline.json"),
        JSON.stringify({
          version: 1,
          findings: ["old", "supp"].map((fingerprint) => ({
            fingerprint,
            tool: "semgrep",
            rule: "r",
            path: "a.js",
          })),
        }),
      );
      await checked("git", ["add", ".graph/security-baseline.json"], {
        cwd: root,
      });
      await checked("git", ["commit", "-m", "test: baseline"], { cwd: root });
    };
    const scanOf =
      (...fingerprints: string[]) =>
      async () => ({
        tools: ["semgrep"],
        findings: fingerprints.map((fingerprint) => ({
          tool: fingerprint === "supp" ? "suppression" : "semgrep",
          rule: "r",
          path: "math.cjs",
          line: 1,
          message: "flagged",
          fingerprint,
        })),
        errors: [],
        unscanned: [],
      });
    type Given = { id: string; status: string }[];
    const ruled = (given: Given, kind: "raised" | "dropped") => ({
      ...approve,
      scanRulings: given.map(({ id }) => ({ id, ruling: kind, reason: "why" })),
    });
    const seen: Given[] = [];

    it("gives the reviewer every finding, baselined and suppression with a status and ID, and records the rulings", async () => {
      seen.length = 0;
      const { result, events } = await setup({
        reviews: [approve],
        attempts: 1,
        prepare: baselineOnly,
        securityScan: scanOf("old", "supp"),
        reviewFrom: (given: Given) => {
          seen.push(given);
          return ruled(given, "dropped");
        },
      });
      expect(seen[0]!.map((item) => item.status).sort()).toEqual([
        "baselined",
        "suppression",
      ]);
      const done = events.find((event) => event.type === "review.completed")
        ?.data as {
        scanRulings: { id: string; ruling: string; reason: string }[];
      };
      expect(done.scanRulings).toHaveLength(2);
      expect(done.scanRulings[0]).toMatchObject({
        ruling: "dropped",
        reason: "why",
      });
      expect(result.status).toBe("succeeded");
    });

    it("fails the review as not completed when the answer omits an ID", async () => {
      const { result, events } = await setup({
        reviews: [approve],
        attempts: 1,
        prepare: baselineOnly,
        securityScan: scanOf("old"),
      });
      expect(result.status).toBe("failed");
      expect(result.error).toContain("Code review did not complete");
      expect(result.error).toContain("omitted");
      expect(events.some((event) => event.type === "review.completed")).toBe(
        false,
      );
    });

    it("fails the review as not completed when the answer names an ID it was not given", async () => {
      const { result } = await setup({
        reviews: [
          {
            ...approve,
            scanRulings: [{ id: "Fnope", ruling: "raised", reason: "x" }],
          } as never,
        ],
        attempts: 1,
        prepare: baselineOnly,
        securityScan: scanOf(),
      });
      expect(result.status).toBe("failed");
      expect(result.error).toContain("Code review did not complete");
      expect(result.error).toContain("not given");
    });

    it("gives a cloud reviewer a finding in a path it may not receive by ID, tool and rule alone, and the gate still runs", async () => {
      vi.stubEnv("GRAPH_TEST_REVIEW_KEY", "fixture-only-not-a-real-key");
      const given: (Given[number] & {
        path: string;
        line: number;
        message?: string;
      })[] = [];
      const { result, events } = await setup({
        reviewer: { kind: "openai" },
        reviews: [approve],
        attempts: 1,
        prepare: baselineOnly,
        configure: async (config) => {
          config.policy.exportPaths = ["math.cjs", "math.test.cjs"];
        },
        securityScan: async () => ({
          tools: ["semgrep"],
          findings: [
            {
              tool: "semgrep",
              rule: "r",
              path: "private/notes.txt",
              line: 7,
              message: "do not send this",
              fingerprint: "fresh",
            },
          ],
          errors: [],
          unscanned: [],
        }),
        reviewFrom: (seen: Given) => {
          given.push(...(seen as typeof given));
          return ruled(seen, "dropped");
        },
      });
      expect(given).toHaveLength(1);
      expect(given[0]).toMatchObject({ path: "(withheld)", line: 0 });
      expect(given[0]).not.toHaveProperty("message");
      expect(result.status).toBe("failed");
      expect(result.error).toContain("Security scan found");
      expect(
        events.some((event) => event.type === "security.gate_passed"),
      ).toBe(false);
    });

    it("keeps a local reviewer's feedback quoting a non-export path away from a cloud worker", async () => {
      vi.stubEnv("GRAPH_TEST_REVIEW_KEY", "fixture-only-not-a-real-key");
      const changes = (given: Given) => ({
        ...approve,
        verdict: "request-changes" as const,
        summary: "Fix the finding in private/notes.txt",
        scanRulings: given.map(({ id }) => ({
          id,
          ruling: "raised" as const,
          reason: "private/notes.txt leaks a value",
        })),
      });
      const { feedback } = await setup({
        cloudWorker: true,
        reviews: [approve],
        attempts: 2,
        prepare: baselineOnly,
        configure: async (config) => {
          config.policy.exportPaths = ["math.cjs", "math.test.cjs"];
        },
        securityScan: async () => ({
          tools: ["semgrep"],
          findings: [
            {
              tool: "semgrep",
              rule: "r",
              path: "private/notes.txt",
              line: 7,
              message: "do not send this",
              fingerprint: "fresh",
            },
          ],
          errors: [],
          unscanned: [],
        }),
        reviewFrom: changes,
      });
      expect(feedback).toHaveLength(2);
      expect(feedback[1]).toContain("Code review requested changes");
      expect(feedback[1]).not.toContain("private/notes.txt");
      expect(feedback[1]).not.toContain("do not send this");
    });

    it("withholds a local reviewer's stored finding from a reviewer reconfigured to a cloud provider, and from the worker", async () => {
      vi.stubEnv("GRAPH_TEST_REVIEW_KEY", "fixture-only-not-a-real-key");
      const quoted = "do not send this value";
      const raised = (given: Given) => ({
        ...approve,
        verdict: "request-changes" as const,
        summary: "Fix it",
        findings: [
          {
            severity: "blocking" as const,
            path: "private/notes.txt",
            line: 7,
            message: quoted,
          },
        ],
        scanRulings: given.map(({ id }) => ({
          id,
          ruling: "raised" as const,
          reason: "leaks a value",
        })),
      });
      const { feedback, fixChecked, events } = await setup({
        cloudWorker: true,
        reviews: [approve],
        attempts: 3,
        prepare: baselineOnly,
        configure: async (config) => {
          config.policy.exportPaths = ["math.cjs", "math.test.cjs"];
        },
        beforeWorker: async (round, data) => {
          // The reviewer is switched to a cloud provider before the retry.
          if (round === 2)
            await configureProvider(data, {
              id: "reviewer",
              kind: "openai",
              model: "reviewer-fixture",
              apiKeyEnv: "GRAPH_TEST_REVIEW_KEY",
            });
        },
        securityScan: async () => ({
          tools: ["semgrep"],
          findings: [
            {
              tool: "semgrep",
              rule: "r",
              path: "private/notes.txt",
              line: 7,
              message: quoted,
              fingerprint: "fresh",
            },
          ],
          errors: [],
          unscanned: [],
        }),
        reviewFrom: raised,
      });
      const completed = events.filter(
        (event) => event.type === "review.completed",
      );
      // The cloud reviewer is never asked about the stored finding.
      expect(fixChecked).toHaveLength(0);
      for (const text of feedback.slice(1)) {
        expect(text).not.toContain("private/notes.txt");
        expect(text).not.toContain(quoted);
      }
      expect(completed[0]?.data.scanExportable).toBe(false);
    });

    it("never lets a dropped ruling clear the security gate", async () => {
      const { result, events } = await setup({
        reviews: [approve],
        attempts: 1,
        prepare: baselineOnly,
        securityScan: scanOf("old", "fresh"),
        reviewFrom: (given: Given) => ruled(given, "dropped"),
      });
      expect(
        events.find((event) => event.type === "review.completed")?.data,
      ).toMatchObject({ passed: true });
      expect(result.status).toBe("failed");
      expect(result.error).toContain("Security scan found");
      expect(
        events.some((event) => event.type === "security.gate_passed"),
      ).toBe(false);
    });

    it("keeps the review stop visible to a person's approval: no scan_started follows a review that threw", async () => {
      const { events } = await setup({
        reviews: [approve],
        attempts: 1,
        prepare: baselineOnly,
        securityScan: scanOf("old"),
      });
      expect(events.some((event) => event.type === "review.completed")).toBe(
        false,
      );
      expect(
        events.some((event) => event.type === "security.scan_started"),
      ).toBe(false);
      expect(stoppedAtReview(events)).toBe(true);
    });

    it("scans once per verified snapshot, shared by the review and the gate", async () => {
      let calls = 0;
      const scan = scanOf("old");
      const { result } = await setup({
        reviews: [approve],
        attempts: 1,
        prepare: baselineOnly,
        securityScan: async (...args: Parameters<typeof scan>) => {
          calls += 1;
          return scan(...args);
        },
        reviewFrom: (given: Given) => ruled(given, "dropped"),
      });
      expect(result.status).toBe("succeeded");
      expect(calls).toBe(1);
    });

    it("does not blame the reviewer when the scan itself stops the run", async () => {
      const lockfile = "package-lock.json";
      const { result, events } = await setup({
        reviews: [approve],
        attempts: 1,
        prepare: baselineOnly,
        securityScan: scanOf(),
        extraChanges: [
          {
            path: lockfile,
            before: null,
            after: '{ "lockfileVersion": 3, "packages": {} }\n',
          },
        ],
      });
      expect(result.status).toBe("failed");
      expect(result.error).toContain("no OSV vulnerability database");
      expect(result.error).not.toMatch(/^Code review did not complete/);
      expect(result.error).not.toContain("Code review did not complete");
      expect(stoppedAtReview(events)).toBe(false);
    });

    it("rules on more results than the old fixed cap of 100", async () => {
      const fingerprints = Array.from({ length: 150 }, (_, i) => `old${i}`);
      const { result, events } = await setup({
        reviews: [approve],
        attempts: 1,
        prepare: async (root) => {
          await writeFile(
            path.join(root, ".graph/security-baseline.json"),
            JSON.stringify({
              version: 1,
              findings: fingerprints.map((fingerprint) => ({
                fingerprint,
                tool: "semgrep",
                rule: "r",
                path: "math.cjs",
              })),
            }),
          );
          await checked("git", ["add", ".graph/security-baseline.json"], {
            cwd: root,
          });
          await checked("git", ["commit", "-m", "test: baseline"], {
            cwd: root,
          });
        },
        securityScan: scanOf(...fingerprints),
        reviewFrom: (given: Given) => ruled(given, "dropped"),
      });
      expect(result.error ?? "").toBe("");
      expect(result.status).toBe("succeeded");
      const done = events.find((event) => event.type === "review.completed")
        ?.data as { scanRulings: unknown[] };
      expect(done.scanRulings).toHaveLength(150);
    });

    it("sends a message only for a new finding, never for a baselined one or a suppression", async () => {
      const messages: { status: string; message?: string }[] = [];
      await setup({
        reviews: [approve],
        attempts: 1,
        prepare: baselineOnly,
        securityScan: scanOf("old", "supp", "fresh"),
        reviewFrom: (given: Given) => {
          messages.push(...(given as typeof messages));
          return ruled(given, "dropped");
        },
      });
      const by = (status: string) =>
        messages.find((item) => item.status === status);
      expect(by("new")?.message).toBe("flagged");
      expect(by("baselined")?.message).toBeUndefined();
      expect(by("suppression")?.message).toBeUndefined();
    });

    it("gives a reviewer nothing when the scan has no findings", async () => {
      const { result, events } = await setup({
        reviews: [approve],
        attempts: 1,
        prepare: baselineOnly,
        securityScan: scanOf(),
      });
      expect(result.status).toBe("succeeded");
      expect(
        (
          events.find((event) => event.type === "review.completed")
            ?.data as Record<string, unknown>
        ).scanRulings,
      ).toBeUndefined();
    });
  });

  it("completes only after the reviewer approves, and records the review", async () => {
    const { result, reviewed, events } = await setup({ reviews: [approve] });
    expect(result.error ?? "").toBe("");
    expect(result.status).toBe("succeeded");
    expect(reviewed[0]).toContain("+exports.add = (a, b) => a + b;");
    expect(
      events.find((event) => event.type === "review.completed")?.data,
    ).toMatchObject({ passed: true, verdict: "approve" });
  });

  it("sends requested changes back to the worker and completes after approval", async () => {
    const { result, feedback } = await setup({
      reviews: [
        {
          verdict: "request-changes",
          summary: "Needs a second test",
          criteria: [{ criterion: "2 + 3 is 5", met: "yes", evidence: "ok" }],
          findings: [
            {
              severity: "blocking",
              path: "math.test.cjs",
              line: 1,
              message: "Add a test for another sum",
            },
          ],
        },
        approve,
      ],
    });
    expect(result.status).toBe("succeeded");
    expect(feedback).toHaveLength(2);
    expect(feedback[1]).toContain(
      "Blocking in math.test.cjs:1: Add a test for another sum",
    );
  });

  it("re-checks earlier blocking findings before reviewing again, skips the full review while one is unfixed, and stops on the third repeat", async () => {
    const blocking = {
      severity: "blocking" as const,
      path: "math.test.cjs",
      line: 1,
      message: "Add a test for another sum",
    };
    const { result, feedback, reviewed, fixChecked, events } = await setup({
      reviews: [
        {
          verdict: "request-changes",
          summary: "Needs a second test",
          criteria: [{ criterion: "2 + 3 is 5", met: "yes", evidence: "ok" }],
          findings: [
            blocking,
            {
              severity: "advisory",
              path: null,
              line: null,
              message: "Name the test",
            },
          ],
        },
        approve,
      ],
      fixChecks: [
        { verdict: "still_present", evidence: "Only one sum is tested" },
        { verdict: "still_present", evidence: "Only one sum is tested" },
      ],
    });
    // The finding is still present on attempts 2 and 3: the first repeat
    // asks for a structural fix, and the third rejection stops the run.
    expect(result.status).toBe("failed");
    expect(classifyError(result.error ?? "")).toBe("repeated-review-finding");
    const id = findingId(blocking);
    const completed = events.filter(
      (event) => event.type === "review.completed",
    );
    // The finding's ID is recorded with it, and the check names it.
    expect(completed[0]!.data.findings).toContainEqual(
      expect.objectContaining({ id, severity: "blocking" }),
    );
    expect(fixChecked.map((check) => check.id)).toEqual([id, id]);
    expect(reviewed).toHaveLength(1);
    expect(completed.map((event) => event.data.stage ?? "review")).toEqual([
      "review",
      "verify-fix",
      "verify-fix",
    ]);
    expect(completed[1]!.data).toMatchObject({
      passed: false,
      findings: [expect.objectContaining({ id })],
    });
    expect(feedback).toHaveLength(3);
    expect(feedback[1]).toContain(
      "Optional advisory findings (not required to pass review):",
    );
    expect(feedback[2]).toContain("Make a structural fix");
  });

  it("carries earlier rejections' signatures into the next repair round, asks for a structural fix on the first repeat, and stops as blocked on the third", async () => {
    const finding = {
      severity: "blocking" as const,
      path: "math.test.cjs",
      line: 1,
      message: "Add a test for another sum",
    };
    const { result, feedback, events } = await setup({
      reviews: [
        {
          verdict: "request-changes",
          summary: "Needs a second test",
          criteria: [{ criterion: "2 + 3 is 5", met: "yes", evidence: "ok" }],
          findings: [finding],
        },
      ],
      fixChecks: [
        { verdict: "still_present", evidence: "Still one sum" },
        { verdict: "still_present", evidence: "Still one sum" },
      ],
    });
    const signature = findingSignature(finding);
    expect(feedback[1]).toContain("already raised");
    expect(feedback[1]).toContain(signature);
    expect(feedback[1]).not.toContain("Make a structural fix");
    expect(feedback[2]).toContain("Make a structural fix");
    expect(feedback[2]).toContain(signature);
    expect(result.status).toBe("failed");
    expect(result.error).toContain(signature);
    expect(result.error).toContain("three rounds in a row");
    expect(classifyError(result.error ?? "")).toBe("repeated-review-finding");
    // Never an accept, and no attempt is spent after the third rejection.
    expect(feedback).toHaveLength(3);
    expect(
      events.filter((event) => event.type === "review.completed"),
    ).toHaveLength(3);
    const repeats = events.filter(
      (event) => event.type === "review.repeated_finding",
    );
    expect(repeats.map((event) => event.data)).toMatchObject([
      { action: "structural-fix", signatures: [signature], streak: 2 },
      { action: "blocked", signatures: [signature], streak: 3 },
    ]);
    // The cost of the repeat: the minutes of the rounds that raised it.
    expect(repeats[1]!.data.minutes).toEqual(expect.any(Number));
    const completed = events.filter(
      (event) => event.type === "review.completed",
    );
    expect(completed[0]!.data.minutes).toEqual(expect.any(Number));
    expect(completed[0]!.data.findings).toContainEqual(
      expect.objectContaining({ signature }),
    );
  });

  it("continues after a structural fix when the next check passes, and records the check count", async () => {
    const finding = {
      severity: "blocking" as const,
      path: "math.test.cjs",
      line: 1,
      message: "Add a test for another sum",
    };
    const { result, feedback, events } = await setup({
      reviews: [
        {
          verdict: "request-changes",
          summary: "Needs a second test",
          criteria: [{ criterion: "2 + 3 is 5", met: "yes", evidence: "ok" }],
          findings: [finding],
        },
        approve,
      ],
      fixChecks: [
        { verdict: "still_present", evidence: "Still one sum" },
        { verdict: "fixed", evidence: "Both sums are tested" },
      ],
    });
    expect(result.error ?? "").toBe("");
    expect(result.status).toBe("succeeded");
    expect(feedback).toHaveLength(3);
    expect(feedback[2]).toContain("Make a structural fix");
    expect(
      events.find((event) => event.type === "review.repeated_finding")?.data,
    ).toMatchObject({ action: "structural-fix" });
    // The approval is recorded with the checks it ran.
    const approved = events
      .filter((event) => event.type === "review.completed")
      .at(-1)!;
    expect(approved.data).toMatchObject({ passed: true });
    expect(approved.data.checksRun).toEqual(expect.any(Number));
    expect(approved.data.checksRun as number).toBeGreaterThan(0);
  });

  it("continues when the next rejection raises a different finding", async () => {
    const { result, feedback } = await setup({
      reviews: [
        requestChanges([blockingFinding("Add a test for another sum")]),
        requestChanges([blockingFinding("Rename the helper")]),
        approve,
      ],
      fixChecks: [{ verdict: "fixed", evidence: "done" }],
      attempts: 4,
    });
    expect(result.error ?? "").toBe("");
    expect(result.status).toBe("succeeded");
    expect(feedback[2]).toContain("already raised");
    expect(feedback[2]).toContain("Add a test for another sum");
  });

  const blockingFinding = (message: string) => ({
    severity: "blocking" as const,
    path: "math.test.cjs",
    line: 1,
    message,
  });
  const requestChanges = (
    findings: ReturnType<typeof blockingFinding>[],
  ): Review => ({
    verdict: "request-changes",
    summary: "Needs more tests",
    criteria: [{ criterion: "2 + 3 is 5", met: "yes", evidence: "ok" }],
    findings,
  });

  describe("review-round priors (policy.reviewPrior)", () => {
    const enable = (
      reviewPrior: { enabled: boolean; exportAuthorized?: boolean },
      cap: number | null = 1,
      exportPaths = ["math.cjs", "math.test.cjs"],
    ) => ({
      configure: async (config: ProjectConfig) => {
        config.policy.reviewPrior = reviewPrior;
        config.policy.exportPaths = exportPaths;
        if (cap !== null) config.policy.decisionMaxCostUsd = cap;
      },
    });
    // Reads as "accept": not substantive, already ruled, no owner needed.
    const acceptish = (id: string) =>
      id === "substantive"
        ? { choice: "no", confidence: 0.99 }
        : id === "already_ruled"
          ? { choice: "yes", confidence: 0.99 }
          : id === "owner_needed"
            ? { choice: "no", confidence: 0.99 }
            : { choice: "yes", confidence: 0.95 };
    let recordCount = 0;
    const fakeJev = () =>
      vi.fn(async (options: { questions: { id: string }[] }) => ({
        selections: {},
        usage: [],
        records: options.questions.map((question) => {
          const answer = acceptish(question.id);
          return {
            version: "1.0.0",
            id: `rec-${question.id}-${recordCount++}`,
            projectId: "unit",
            category: "review_prior",
            candidates: ["no", "yes"],
            selected: answer.choice,
            baseline: "no",
            provider: "jev",
            modelVersion: "fake",
            policyVersion: "p",
            confidence: answer.confidence,
            mode: "shadow" as const,
            action: "review" as const,
            createdAt: new Date().toISOString(),
            evidence: { questionId: question.id },
          };
        }),
      }));
    const rejections = () => [
      requestChanges([blockingFinding("Reject dot-dot segments")]),
      requestChanges([blockingFinding("Reject encoded dot-dot too")]),
      requestChanges([blockingFinding("Reject backslash separators")]),
    ];

    it("scores verify-fix rejections too, before the repeat rule stops the run", async () => {
      const decide = fakeJev();
      const { result, events } = await setup({
        reviews: [requestChanges([blockingFinding("Reject dot-dot segments")])],
        fixChecks: [
          { verdict: "still_present", evidence: "Still accepts ../" },
          { verdict: "still_present", evidence: "Still accepts ../" },
        ],
        reviewPriorDecide: decide as never,
        ...enable({ enabled: true, exportAuthorized: true }),
      });
      const completed = events.filter(
        (event) => event.type === "review.completed",
      );
      expect(completed.map((event) => event.data.stage ?? "review")).toEqual([
        "review",
        "verify-fix",
        "verify-fix",
      ]);
      // The first round has nothing earlier; both verify-fix rounds score.
      expect(decide).toHaveBeenCalledTimes(2);
      expect(
        events.filter((event) => event.type === "review.prior"),
      ).toHaveLength(2);
      expect(result.status).toBe("failed");
    });

    it("makes no decision call when the option is absent or disabled", async () => {
      for (const configure of [undefined, enable({ enabled: false })]) {
        const decide = fakeJev();
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        const { events } = await setup({
          reviews: rejections(),
          reviewPriorDecide: decide as never,
          ...(configure ?? {}),
        });
        vi.unstubAllGlobals();
        expect(decide).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
        expect(
          events.filter((event) => event.type.startsWith("review.prior")),
        ).toEqual([]);
      }
    });

    // One case per test: each is a full three-round run.
    it.each([
      ["no cap", () => enable({ enabled: true, exportAuthorized: true }, null)],
      [
        "a zero cap",
        () => enable({ enabled: true, exportAuthorized: true }, 0),
      ],
      ["no export authorization", () => enable({ enabled: true })],
      [
        "export authorization false",
        () => enable({ enabled: true, exportAuthorized: false }),
      ],
      // Authorized, but the changed files are outside exportPaths.
      [
        "unexportable paths",
        () => enable({ enabled: true, exportAuthorized: true }, 1, []),
      ],
    ])("refuses with %s, sending nothing", async (_name, configure) => {
      {
        const configured = configure();
        const decide = fakeJev();
        const { events } = await setup({
          reviews: rejections(),
          reviewPriorDecide: decide as never,
          ...configured,
        });
        expect(decide).not.toHaveBeenCalled();
        const skipped = events.filter(
          (event) => event.type === "review.prior_skipped",
        );
        expect(skipped.length).toBeGreaterThan(0);
        expect(events.some((event) => event.type === "review.prior")).toBe(
          false,
        );
      }
    });

    it("records advisory scores and never turns a rejection into an accept", async () => {
      const decide = fakeJev();
      const { result, events, reviewed } = await setup({
        reviews: rejections(),
        reviewPriorDecide: decide as never,
        ...enable({ enabled: true, exportAuthorized: true }),
      });
      // The first review has no earlier one to compare with.
      expect(decide).toHaveBeenCalledTimes(2);
      const priors = events.filter((event) => event.type === "review.prior");
      expect(priors).toHaveLength(2);
      expect(priors[0]!.data).toMatchObject({
        advisory: true,
        flagged: true,
        scores: {
          same_class: 0.95,
          substantive: expect.closeTo(0.01),
          already_ruled: 0.99,
        },
      });
      // Every verdict stays the reviewer's: no round passed, no attempt
      // was cut short, and the run did not succeed.
      const completed = events.filter(
        (event) => event.type === "review.completed",
      );
      expect(completed.map((event) => event.data.passed)).toEqual([
        false,
        false,
        false,
      ]);
      expect(reviewed).toHaveLength(3);
      expect(result.status).toBe("failed");
    });

    it("fails open to no prior when the decision call fails, and says so", async () => {
      const decide = vi.fn(async () => {
        throw new Error("Decision provider HTTP 503");
      });
      const { result, events } = await setup({
        reviews: rejections(),
        reviewPriorDecide: decide as never,
        ...enable({ enabled: true, exportAuthorized: true }),
      });
      expect(decide).toHaveBeenCalled();
      expect(
        events.filter((event) => event.type === "review.prior_failed")[0]!.data,
      ).toMatchObject({ advisory: true, reason: "Decision provider HTTP 503" });
      expect(events.some((event) => event.type === "review.prior")).toBe(false);
      // The review ran as it would without the feature.
      expect(
        events.filter((event) => event.type === "review.completed"),
      ).toHaveLength(3);
      expect(result.status).toBe("failed");
    });
  });

  it("checks at most 20 earlier findings and records the rest inconclusive, which blocks", async () => {
    const findings = Array.from({ length: 21 }, (_, index) =>
      blockingFinding(`Add test ${index + 1}`),
    );
    const { result, reviewed, fixChecked, events } = await setup({
      attempts: 2,
      reviews: [requestChanges(findings)],
      // Room for 20 fix checks in the run's shared turn budget.
      configure: async (config) => {
        config.policy.maxTurns = 40;
      },
    });
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/^Code review/);
    // Every check answered fixed, but the 21st was never checked.
    expect(fixChecked).toHaveLength(20);
    expect(reviewed).toHaveLength(1);
    const checks = events.filter((event) => event.type === "review.verify_fix");
    expect(checks).toHaveLength(21);
    expect(checks.at(-1)!.data).toMatchObject({
      findingId: findingId(findings[20]!),
      verdict: "inconclusive",
      evidence: "Not checked: a review checks at most 20 earlier findings",
    });
    expect(
      events.filter((event) => event.type === "review.completed").at(-1)?.data,
    ).toMatchObject({
      passed: false,
      stage: "verify-fix",
      findings: [expect.objectContaining({ id: findingId(findings[20]!) })],
    });
  });

  it("stops the run without passing review when a fix check fails, and reuses that snapshot's fixed verdicts on resume", async () => {
    const first = blockingFinding("Add a test for another sum");
    const second = blockingFinding("Add a test for zero");
    const { engine, result, reviewed, fixChecked, events } = await setup({
      attempts: 2,
      reviews: [requestChanges([first, second])],
      fixChecks: [
        { verdict: "fixed", evidence: "Another sum is tested" },
        new Error("reviewer unavailable"),
      ],
    });
    expect(result.status).toBe("failed");
    expect(result.error).toBe(
      "Code review did not complete: reviewer unavailable",
    );
    // No full review ran and nothing recorded the review as passed.
    expect(reviewed).toHaveLength(1);
    expect(
      events.filter(
        (event) =>
          event.type === "review.completed" && event.data.passed !== false,
      ),
    ).toEqual([]);
    expect(fixChecked.map((check) => check.id)).toEqual([
      findingId(first),
      findingId(second),
    ]);
    // Resumed at the same snapshot: the first finding's fixed verdict is
    // reused, so only the second is checked again before the full review.
    await engine.resume(result.id, true);
    const resumed = await engine.wait(result.id);
    expect(resumed.error ?? "").toBe("");
    expect(resumed.status).toBe("succeeded");
    expect(fixChecked.map((check) => check.id)).toEqual([
      findingId(first),
      findingId(second),
      findingId(second),
    ]);
    expect(reviewed).toHaveLength(2);
    const checks = engine.store
      .events(result.id)
      .filter((event) => event.type === "review.verify_fix")
      .map((event) => event.data);
    expect(checks).toHaveLength(3);
    expect(checks[1]).toEqual({
      findingId: findingId(first),
      verdict: "fixed",
      evidence: "Another sum is tested",
      snapshotHash: checks[0]!.snapshotHash,
      reused: true,
    });
    expect(checks[2]).toMatchObject({
      findingId: findingId(second),
      verdict: "fixed",
      snapshotHash: checks[0]!.snapshotHash,
    });
    expect(checks[2]).not.toHaveProperty("reused");
  });

  it("runs each fix check in the reviewer's worker slot under a reserved, turn-counted call", async () => {
    const reserve = vi.spyOn(RunStore.prototype, "reserveCall");
    const acquire = vi.spyOn(RunStore.prototype, "tryAcquireWorker");
    const settle = vi.spyOn(RunStore.prototype, "settleCall");
    const { result, reviewed, fixChecked, config } = await setup({
      reviews: [requestChanges([blockingFinding("Add a test for zero")])],
    });
    expect(result.status).toBe("succeeded");
    expect(reviewed).toHaveLength(2);
    expect(fixChecked).toHaveLength(1);
    const reviewerCalls = reserve.mock.calls.filter(([, callId]) =>
      callId.startsWith("worker-review-"),
    );
    // The first review, the fix check and the second review.
    expect(reviewerCalls).toHaveLength(3);
    for (const [, callId, provider, reservedUsd, , maxTurns] of reviewerCalls) {
      expect(provider).toBe("reviewer");
      expect(reservedUsd).not.toBeNull();
      expect(maxTurns).toBe(config.policy.maxTurns);
      expect(acquire.mock.calls.map(([slot]) => slot)).toContain(callId);
      expect(settle.mock.calls.map(([, settled]) => settled)).toContain(callId);
    }
  });

  it("lets a person approve a run that stopped at an unfixed earlier finding", async () => {
    const { engine, result, reviewed, events } = await setup({
      attempts: 2,
      reviews: [
        {
          verdict: "request-changes",
          summary: "Needs a second test",
          criteria: [{ criterion: "2 + 3 is 5", met: "yes", evidence: "ok" }],
          findings: [
            {
              severity: "blocking",
              path: "math.test.cjs",
              line: 1,
              message: "Add a test for another sum",
            },
          ],
        },
      ],
      fixChecks: [{ verdict: "still_present", evidence: "One sum" }],
    });
    expect(result.status).toBe("failed");
    expect(reviewed).toHaveLength(1);
    expect(
      events.filter((event) => event.type === "review.completed").at(-1)?.data,
    ).toMatchObject({ passed: false, stage: "verify-fix" });
    await engine.approveReview(result.id, "I checked the tests myself");
    await engine.resume(result.id, true);
    const resumed = await engine.wait(result.id);
    expect(resumed.error ?? "").toBe("");
    expect(resumed.status).toBe("succeeded");
    // The person's approval stood in: no further fix check or review ran.
    expect(reviewed).toHaveLength(1);
    expect(
      engine.store
        .events(result.id)
        .filter((event) => event.type === "review.verify_fix"),
    ).toHaveLength(1);
  });

  it("does not accept an approval with a criterion it could not confirm", async () => {
    const { result } = await setup({
      attempts: 1,
      reviews: [
        {
          ...approve,
          criteria: [
            { criterion: "2 + 3 is 5", met: "unknown", evidence: "not shown" },
          ],
        },
      ],
    });
    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/^Code review (still )?requested changes/);
  });

  it("shows the reviewer every file the worker wrote and nothing else", async () => {
    const { result, reviewed } = await setup({
      reviews: [approve],
      extraChanges: [
        // Attributes in the change must not hide it from the reviewer.
        { path: ".gitattributes", before: null, after: "*.cjs -diff\n" },
        {
          path: "café.cjs",
          before: null,
          after: "module.exports = HIDDEN_PAYLOAD();\n",
        },
      ],
      // The operator's own uncommitted edit is not the worker's change.
      prepare: (root) =>
        writeFile(path.join(root, "notes.cjs"), "exports.operator = 1;\n"),
    });
    expect(result.status).toBe("succeeded");
    expect(reviewed[0]).toContain("+exports.add = (a, b) => a + b;");
    expect(reviewed[0]).toContain("+module.exports = HIDDEN_PAYLOAD();");
    expect(reviewed[0]).not.toContain("exports.operator");
  });

  it("shows raw bytes whatever encoding the change's attributes declare", async () => {
    const { result, reviewed } = await setup({
      reviews: [approve],
      extraChanges: [
        {
          path: ".gitattributes",
          before: null,
          after: "*.cjs working-tree-encoding=UTF-16LE eol=crlf ident\n",
        },
        // An even byte length decodes as UTF-16LE, which Git would show the
        // reviewer as unrelated characters.
        {
          path: "payload.cjs",
          before: null,
          after: "module.exports = 42;\n\n",
        },
      ],
    });
    expect(reviewed[0]).toContain("+module.exports = 42;");
    expect(result.status).toBe("succeeded");
    expect(reviewed[0]).toContain("+exports.add = (a, b) => a + b;");
    expect(reviewed[0]).toContain(
      "+*.cjs working-tree-encoding=UTF-16LE eol=crlf ident",
    );
  });

  it("keeps the reviewer a run started with across a resume", async () => {
    const { root, config, engine, result, reviewed } = await setup({
      attempts: 1,
      reviews: [new Error("reviewer unavailable")],
    });
    expect(result.status).toBe("failed");
    expect(result.error).toBe(
      "Code review did not complete: reviewer unavailable",
    );
    delete config.review;
    await writeJson(path.join(root, PROJECT_FILE), config);
    await engine.resume(result.id, true);
    const resumed = await engine.wait(result.id);
    expect(reviewed).toHaveLength(2);
    expect(resumed.status).toBe("succeeded");
  });

  // A draft-PR run against a fake GitHub remote. `push` decides each push's
  // exit code; the PR lookup always finds an open PR.
  const publishing = (push: () => number) => {
    const actualCommand = util.command;
    vi.spyOn(util, "command").mockImplementation(
      async (executable, argv, options) => {
        if (executable === "git" && argv.includes("push"))
          return push()
            ? { code: 1, stdout: "", stderr: "network unreachable" }
            : { code: 0, stdout: "", stderr: "" };
        if (executable === "gh")
          return {
            code: 0,
            stdout: "https://github.com/test-owner/test-repo/pull/1\n",
            stderr: "",
          };
        return actualCommand(executable, argv, options);
      },
    );
    return async (config: ProjectConfig, root: string) => {
      config.policy.publication = "draft-pr";
      config.policy.network = "allowlisted";
      config.policy.allowedHosts = ["github.com"];
      config.github = {
        repository: "test-owner/test-repo",
        baseBranch: "dev",
        remote: "origin",
      };
      await checked(
        "git",
        [
          "remote",
          "add",
          "origin",
          "https://github.com/test-owner/test-repo.git",
        ],
        { cwd: root },
      );
    };
  };

  it("reviews the run's whole change against its base commit after a publication commit", async () => {
    let pushes = 0;
    const { engine, result, reviewed } = await setup({
      reviews: [approve, approve],
      // A path that needs security review, so the escalation is checked too.
      extraChanges: [
        { path: "auth.cjs", before: null, after: "exports.allow = 1;\n" },
      ],
      // The first push fails after the run's commit was created.
      configure: publishing(() => (++pushes === 1 ? 1 : 0)),
    });
    expect(result.status).toBe("needs_reconciliation");
    expect(result.commit).toBeUndefined();
    const before = engine.store.events(result.id).length;
    await engine.resume(result.id, true);
    const resumed = await engine.wait(result.id);
    expect(resumed.error ?? "").toBe("");
    expect(resumed.status).toBe("succeeded");
    expect(resumed.pullRequest).toBe(
      "https://github.com/test-owner/test-repo/pull/1",
    );
    // The resumed review sees the change although the workspace HEAD is now
    // the run's own commit.
    expect(reviewed).toHaveLength(2);
    expect(reviewed[1]).toContain("+exports.add = (a, b) => a + b;");
    expect(reviewed[1]).toContain("+exports.allow = 1;");
    expect(
      engine.store
        .events(result.id)
        .slice(before)
        .find((event) => event.type === "acceptance.pending_review")?.data,
    ).toMatchObject({ reviewScope: "security" });
  });

  it("needs reconciliation, not a plain cancel, when cancelled after the branch was pushed", async () => {
    const { result } = await setup({
      reviews: [approve],
      configure: publishing(() => {
        const engine = engines.at(-1)!;
        // The run executes in this engine, so the cancel reaches it at once.
        void engine.cancel(engine.store.runs()[0]!.id);
        return 0;
      }),
    });
    expect(result.status).toBe("needs_reconciliation");
    expect(result.error).not.toContain("before publication");
    expect(result.error).toContain("pushed");
  });

  it("fails, not needs reconciliation, when a resumed attempt stops before publishing again", async () => {
    const changes: Review = {
      verdict: "request-changes",
      summary: "Add more tests",
      criteria: [{ criterion: "2 + 3 is 5", met: "yes", evidence: "a + b" }],
      findings: [],
    };
    let pushes = 0;
    const { engine, result } = await setup({
      reviews: [approve, changes, changes],
      attempts: 1,
      // The first attempt's push fails after publication started.
      configure: publishing(() => (++pushes === 1 ? 1 : 0)),
    });
    expect(result.status).toBe("needs_reconciliation");
    await engine.resume(result.id, true);
    const resumed = await engine.wait(result.id);
    // The earlier attempt's publication was acknowledged on resume; this
    // attempt stopped at code review and never published.
    expect(resumed.error).toMatch(/^Code review (still )?requested changes/);
    expect(resumed.status).toBe("failed");
    expect(pushes).toBe(1);
    // So a person can still approve it in the reviewer's place.
    await engine.approveReview(result.id, "Reviewed by hand");
    await engine.resume(result.id, true);
    const approved = await engine.wait(result.id);
    expect(approved.error ?? "").toBe("");
    expect(approved.status).toBe("succeeded");
    expect(pushes).toBe(2);
  });

  it("records a pending acceptance only on a run whose publication succeeded", async () => {
    const { engine, result } = await setup({
      reviews: [approve],
      configure: publishing(() => 1),
    });
    expect(result.status).toBe("needs_reconciliation");
    expect(result.completion).toBeUndefined();
    expect(engine.store.run(result.id).completion).toBeUndefined();
    expect(
      engine.store
        .events(result.id)
        .some((event) => event.type === "acceptance.pending_review"),
    ).toBe(true);
    await engine.resume(result.id, true);
    const resumed = await engine.wait(result.id);
    expect(resumed.status).toBe("needs_reconciliation");
    expect(engine.store.run(result.id).completion).toBeUndefined();
  });

  it("leaves no pending acceptance on a run whose process dies while it captures memory after publication", async () => {
    // The run's memory capture after publication is where its process dies
    // (SIGKILL, an out-of-memory kill or a closed terminal). Another
    // process reads the run there, then recovers it as the next engine to
    // open would. This process goes on only so the test can close it.
    let during: RunRecord | undefined;
    let recovered: RunRecord | undefined;
    const createMemory = ContextEngine.prototype.createMemory;
    vi.spyOn(ContextEngine.prototype, "createMemory").mockImplementation(
      async function (this: ContextEngine, input) {
        if (input.text.startsWith("Completed task:")) {
          const engine = engines.at(-1)!;
          const data = projectDataDir(engine.config.projectId);
          const runId = engine.store.runs()[0]!.id;
          const other = new RunStore(data, engine.config.projectId);
          try {
            during = other.run(runId);
            const db = new Database(path.join(data, "runs.sqlite"));
            db.prepare(
              "UPDATE owner_proofs SET verifier=? WHERE kind='run' AND id=?",
            ).run("d".repeat(64), runId);
            db.close();
            await other.recoverInterrupted(runId);
            recovered = other.run(runId);
          } finally {
            other.close();
          }
        }
        return createMemory.call(this, input);
      },
    );
    const { result } = await setup({
      reviews: [approve],
      configure: publishing(() => 0),
    });
    expect(during?.status).toBe("verifying");
    expect(during?.pullRequest).toBe(
      "https://github.com/test-owner/test-repo/pull/1",
    );
    expect(during?.completion).toBeUndefined();
    expect(recovered?.status).toBe("needs_reconciliation");
    expect(recovered?.completion).toBeUndefined();
    // A run that completes still awaits a person's acceptance.
    expect(result.status).toBe("succeeded");
    expect(result.completion?.humanAcceptance).toBe("pending");
  });

  it("refuses a cloud reviewer for non-exportable changes and reports a failed review", async () => {
    vi.stubEnv("GRAPH_TEST_REVIEW_KEY", "fixture-only-not-a-real-key");
    const cloud = await setup({
      reviewer: { kind: "openai" },
      reviews: [approve],
    });
    expect(cloud.result.status).toBe("failed");
    expect(cloud.result.error).toContain(
      "the change touches paths a cloud reviewer may not receive",
    );
    const broken = await setup({ reviews: [new Error("malformed output")] });
    expect(broken.result.status).toBe("failed");
    expect(broken.result.error).toBe(
      "Code review did not complete: malformed output",
    );
  });

  it("lets a person approve a change a cloud reviewer may not receive", async () => {
    vi.stubEnv("GRAPH_TEST_REVIEW_KEY", "fixture-only-not-a-real-key");
    const { engine, result, reviewed } = await setup({
      reviewer: { kind: "openai" },
      reviews: [approve],
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain(
      "the change touches paths a cloud reviewer may not receive",
    );
    // Nothing was sent, and the record says the review was blocked rather
    // than started.
    const events = engine.store.events(result.id);
    expect(events.map((event) => event.type)).not.toContain("review.started");
    expect(
      events.find((event) => event.type === "review.blocked")?.data,
    ).toEqual({
      providerId: "reviewer",
      reason: "the change touches paths a cloud reviewer may not receive",
    });
    // The run's reviewer and export policy are fixed, so a resume alone is
    // blocked at review the same way and never reaches the reviewer.
    await engine.resume(result.id, true);
    const retried = await engine.wait(result.id);
    expect(retried.status).toBe("failed");
    expect(retried.error).toContain(
      "the change touches paths a cloud reviewer may not receive",
    );
    expect(
      engine.store
        .events(result.id)
        .filter((event) => event.type === "review.blocked"),
    ).toHaveLength(2);
    expect(reviewed).toEqual([]);
    // The checks passed, so a person can stand in for the reviewer.
    await engine.approveReview(result.id, "Reviewed the private change myself");
    await engine.resume(result.id, true);
    const resumed = await engine.wait(result.id);
    expect(resumed.error ?? "").toBe("");
    expect(resumed.status).toBe("succeeded");
    expect(reviewed).toEqual([]);
    expect(engine.store.outcomes(result.id).at(-1)!.review).toEqual({
      verdict: "approved-by-person",
      passed: true,
      by: "person",
    });
  });
});
