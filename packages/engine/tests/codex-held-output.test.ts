import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_POLICY } from "@agile-graph/contracts";
import type { WorkerInput } from "../src/workers/api.js";

const mocks = vi.hoisted(() => ({ command: vi.fn() }));
vi.mock("../src/util.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/util.js")>()),
  command: mocks.command,
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    // The App Server is replaced by a real process that answers nothing and
    // leaves a descendant holding its stdout, then waits to be killed.
    spawn: (_executable: string, _argv: string[], options: any) =>
      actual.spawn(process.execPath, ["-e", fakeServer], options),
  };
});
import { invokeInstalledWorker } from "../src/workers/installed.js";

let pidFile = "";
let fakeServer = "";
let directory = "";
let escape = false;

const features = [
  "shell_tool",
  "unified_exec",
  "shell_snapshot",
  "hooks",
  "multi_agent",
  "apps",
  "plugins",
  "browser_use",
  "computer_use",
  "image_generation",
  "code_mode",
  "code_mode_host",
  "view_image",
  "memories",
  "skill_mcp_dependency_install",
];

const prepare = async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), "graph-codex-held-"));
  pidFile = path.join(directory, "pid");
  fakeServer = `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const held = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
  detached: ${escape},
  stdio: ["ignore", "inherit", "inherit"],
});
writeFileSync(${JSON.stringify(pidFile)}, String(held.pid));
setInterval(() => {}, 1000);
`;
};

beforeEach(() => {
  escape = false;
  mocks.command
    .mockReset()
    .mockImplementation(async (_executable: string, argv: string[]) => {
      if (argv[0] === "--version")
        return { code: 0, stdout: "0.155.1", stderr: "" };
      if (argv.includes("generate-json-schema")) {
        const root = argv[argv.indexOf("--out") + 1];
        await mkdir(path.join(root, "v2"));
        await writeFile(
          path.join(root, "v2", "TurnStartParams.json"),
          JSON.stringify({
            definitions: {
              SandboxPolicy: {
                oneOf: [
                  {
                    properties: {
                      type: { enum: ["readOnly"] },
                      access: {
                        oneOf: [
                          {
                            properties: {
                              type: { const: "restricted" },
                              readableRoots: { type: "array" },
                              includePlatformDefaults: { type: "boolean" },
                            },
                          },
                        ],
                      },
                    },
                  },
                ],
              },
            },
          }),
        );
        return { code: 0, stdout: "", stderr: "" };
      }
      if (argv[0] === "features")
        return {
          code: 0,
          stdout: features.map((f) => `${f} stable true`).join("\n"),
          stderr: "",
        };
      return { code: 1, stdout: "", stderr: "" };
    });
});

afterEach(async () => {
  const pid = Number(await readFile(pidFile, "utf8").catch(() => ""));
  if (pid > 0)
    try {
      process.kill(pid, "SIGKILL");
    } catch {}
  await rm(directory, { recursive: true, force: true });
});

function codexInput(): WorkerInput {
  return {
    provider: {
      id: "native",
      kind: "codex",
      model: "fixture-model",
      efforts: ["low"],
    },
    effort: "low",
    policy: {
      ...structuredClone(DEFAULT_POLICY),
      inference: "allowlisted",
      network: "allowlisted",
      providers: ["native"],
      allowedHosts: ["api.openai.com", "chatgpt.com"],
      installedWorkerTimeoutSeconds: 1,
    },
    objective: "Fix the boolean",
    acceptance: ["Return true"],
    context: {
      version: "1.0.0",
      projectId: "project-test",
      snapshotId: "snapshot-test",
      query: "boolean",
      mandatory: [],
      mandatorySources: [],
      items: [],
      estimatedTokens: 0,
      budgetTokens: 16000,
      coverage: { semantic: false, graph: "syntactic", warnings: [] },
    },
  };
}

describe("Codex App Server output held by a descendant", () => {
  it.skipIf(process.platform !== "linux")(
    "settles at the worker deadline and kills the descendant",
    async () => {
      await prepare();
      const started = Date.now();
      await expect(invokeInstalledWorker(codexInput())).rejects.toThrow(
        "timed out",
      );
      expect(Date.now() - started).toBeLessThan(8000);
      // Exited: gone, or a zombie its new parent has not reaped yet.
      const pid = Number(await readFile(pidFile, "utf8"));
      const state = await readFile(`/proc/${pid}/stat`, "utf8").catch(() => "");
      expect(state === "" || / Z /.test(state)).toBe(true);
    },
    20000,
  );

  it.skipIf(process.platform !== "linux")(
    "settles at the worker deadline when the descendant left the group",
    async () => {
      escape = true;
      await prepare();
      const started = Date.now();
      await expect(invokeInstalledWorker(codexInput())).rejects.toThrow(
        "timed out",
      );
      expect(Date.now() - started).toBeLessThan(8000);
    },
    20000,
  );
});
