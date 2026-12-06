import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { initializeProject, PROJECT_FILE } from "../src/project.js";
import { writeJson } from "../src/util.js";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const BUILD_SOURCE = new URL("../src/build-source.ts", import.meta.url).href;
const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

/**
 * A project whose policy lets automatic feedback submit, a pre-action hook
 * (the dist freshness check) that always throws, and every way to start a
 * process or open a network connection recording itself and failing.
 */
async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "graph-defense-fb-"));
  directories.push(directory);
  const root = path.join(directory, "project");
  const data = path.join(directory, "data");
  await Promise.all([root, data].map((dir) => mkdir(dir)));
  const project = await initializeProject(root, "Synthetic defense fixture");
  project.policy.inference = "allowlisted";
  project.policy.network = "allowlisted";
  project.policy.allowedHosts = ["api.github.com"];
  await writeJson(path.join(root, PROJECT_FILE), project);
  const attempts = path.join(directory, "attempts.log");
  const stub = path.join(directory, "build-source-stub.mjs");
  const hook = path.join(directory, "hook.mjs");
  await writeFile(
    stub,
    `export * from ${JSON.stringify(BUILD_SOURCE)};
export function checkDistFreshness() { throw new Error("synthetic pre-action failure"); }
`,
  );
  await writeFile(
    hook,
    `import { registerHooks, syncBuiltinESMExports } from "node:module";
import childProcess from "node:child_process";
import net from "node:net";
import fs from "node:fs";
const note = (what) => fs.appendFileSync(${JSON.stringify(attempts)}, what + "\\n");
for (const name of ["spawn", "spawnSync", "exec", "execFile", "execSync", "execFileSync", "fork"]) {
  childProcess[name] = function (...args) {
    note(name + " " + String(args[0]));
    throw new Error("no process may start in this fixture");
  };
}
net.Socket.prototype.connect = function () { note("connect"); throw new Error("no connection"); };
globalThis.fetch = () => { note("fetch"); throw new Error("no fetch"); };
syncBuiltinESMExports();
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "./build-source.js" && context.parentURL?.endsWith("/src/cli.ts"))
      return { url: ${JSON.stringify(pathToFileURL(stub).href)}, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
`,
  );
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GRAPH_ENGINE_DATA_DIR: data,
    GRAPH_ENGINE_NO_FEEDBACK: "",
    CI: "",
    GITHUB_ACTIONS: "",
    VITEST: "",
    NODE_ENV: "",
    NODE_TEST_CONTEXT: "",
  };
  delete env.NODE_OPTIONS;
  const run = (...args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
      execFile(
        process.execPath,
        [
          "--import",
          "tsx",
          "--import",
          pathToFileURL(hook).href,
          CLI,
          "-C",
          root,
          ...args,
        ],
        {
          cwd: fileURLToPath(new URL("../", import.meta.url)),
          env,
          timeout: 30_000,
        },
        (error, stdout, stderr) =>
          resolve({
            code: error ? Number((error as { code?: number }).code ?? 1) : 0,
            stdout,
            stderr,
          }),
      ),
    );
  const attempted = async () =>
    (await readFile(attempts, "utf8").catch(() => ""))
      .trim()
      .split("\n")
      .filter(Boolean);
  return { run, attempted, data };
}

describe("the defense command group and automatic feedback", () => {
  it("control: another command that fails in the same hook does reach the feedback path", async () => {
    const test = await fixture();
    const result = await test.run("providers");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("synthetic pre-action failure");
    expect(result.stderr).toContain("GRAPH_ENGINE_NO_FEEDBACK=1");
  }, 60_000);

  it("keeps the documented JSON refusal and exit 2 when a hook fails, and starts nothing", async () => {
    const test = await fixture();
    const result = await test.run(
      "defense",
      "check-target",
      "toy-shop",
      "--json",
    );
    expect(result.code).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({
      schemaVersion: 1,
      command: "defense check-target",
      targetId: "toy-shop",
      decision: "refused",
      definitionAccepted: false,
      runtime: "unverified",
      reasons: [{ code: "internal-error" }],
    });
    expect(result.stderr).not.toContain("GRAPH_ENGINE_NO_FEEDBACK");
    expect(result.stderr).not.toContain("feedback");
    expect(await test.attempted()).toEqual([]);
    expect(await readdir(test.data)).toEqual([]);
  }, 60_000);

  it("prints the text refusal and exit 2 without --json, and still starts nothing", async () => {
    const test = await fixture();
    const result = await test.run("defense", "check-target", "toy-shop");
    expect(result.code).toBe(2);
    expect(result.stdout).toContain("refused: toy-shop");
    expect(result.stdout).toContain("internal-error");
    expect(result.stderr).not.toContain("GRAPH_ENGINE_NO_FEEDBACK");
    expect(await test.attempted()).toEqual([]);
    expect(await readdir(test.data)).toEqual([]);
  }, 60_000);

  it.each(["check-matrix", "check-report", "check-ratchet"])(
    "keeps the documented JSON refusal and exit 2 for %s when a hook fails, and starts nothing",
    async (gate) => {
      const test = await fixture();
      const result = await test.run("defense", gate, "--json");
      expect(result.code).toBe(2);
      expect(JSON.parse(result.stdout)).toMatchObject({
        schemaVersion: 1,
        command: `defense ${gate}`,
        decision: "refused",
        accepted: false,
        reasons: [{ code: "internal-error" }],
      });
      expect(result.stderr).not.toContain("feedback");
      expect(await test.attempted()).toEqual([]);
      expect(await readdir(test.data)).toEqual([]);
    },
    60_000,
  );
});
