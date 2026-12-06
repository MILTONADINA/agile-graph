import { afterEach, describe, expect, it } from "vitest";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { devNull, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { checked } from "../src/util.js";
import { ownerApproves } from "./owner-consent.js";
import { ENGINE_VERSION } from "../src/package-layout.js";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const directories: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

async function project() {
  const root = await mkdtemp(path.join(tmpdir(), "graph-cli-"));
  const data = await mkdtemp(path.join(tmpdir(), "graph-cli-data-"));
  directories.push(root, data);
  await checked("git", ["init", "-q"], { cwd: root });
  // `preload` modules are imported after tsx, so their hooks resolve first.
  const argv = (args: string[], preload: string[] = []) => [
    "--import",
    "tsx",
    ...preload.flatMap((file) => ["--import", pathToFileURL(file).href]),
    CLI,
    "-C",
    root,
    ...args,
  ];
  // No terminal, no CI switch: a person could never be prompted here.
  const options = (extra: Record<string, string> = {}) => ({
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: {
      ...process.env,
      GRAPH_ENGINE_DATA_DIR: data,
      CI: "",
      GRAPH_ENGINE_NO_FEEDBACK: "",
      ...extra,
    },
    windowsHide: true,
  });
  const run =
    (extra: Record<string, string>) =>
    (...args: string[]) =>
      new Promise<{ code: number; stdout: string; stderr: string }>(
        (resolve) => {
          execFile(
            process.execPath,
            argv(args),
            { ...options(extra), timeout: 60_000, maxBuffer: 1_000_000 },
            (error, stdout, stderr) =>
              resolve({
                code: error
                  ? Number((error as { code?: number }).code ?? 1)
                  : 0,
                stdout,
                stderr,
              }),
          );
        },
      );
  // A running command, for a test that interrupts it.
  const start = (...args: string[]) =>
    spawn(process.execPath, argv(args), options());
  const startPreloadedWith = (
    extra: Record<string, string>,
    preload: string[],
    ...args: string[]
  ) => spawn(process.execPath, argv(args, preload), options(extra));
  const startPreloaded = (preload: string[], ...args: string[]) =>
    startPreloadedWith({}, preload, ...args);
  // Keep a controlling terminal open without sending a line or EOF. Python
  // owns and reaps the child; no `script` shell or terminal survives it.
  const startTerminalWith = (
    extra: Record<string, string>,
    preload: string[],
    ...args: string[]
  ) =>
    spawn(
      "python3",
      [
        "-c",
        [
          "import errno, os, pty, select, signal, sys, time",
          "output = os.dup(1)",
          "pid, master = pty.fork()",
          "if pid == 0:",
          "    os.dup2(output, 1)",
          "    os.close(output)",
          "    os.execv(sys.argv[1], sys.argv[1:])",
          "os.close(output)",
          "status = None",
          "deadline = time.monotonic() + 15",
          "try:",
          "    while time.monotonic() < deadline:",
          "        ended, value = os.waitpid(pid, os.WNOHANG)",
          "        if ended:",
          "            status = value",
          "            break",
          "        if select.select([master], [], [], 0.05)[0]:",
          "            try:",
          "                data = os.read(master, 65536)",
          "                if data: os.write(2, data)",
          "            except OSError as error:",
          "                if error.errno != errno.EIO: raise",
          "finally:",
          "    try: os.killpg(pid, signal.SIGKILL)",
          "    except ProcessLookupError: pass",
          "    if status is None: os.waitpid(pid, 0)",
          "    os.close(master)",
          "sys.exit(124 if status is None else os.waitstatus_to_exitcode(status))",
        ].join("\n"),
        process.execPath,
        ...argv(args, preload),
      ],
      options(extra),
    );
  const startWith = (extra: Record<string, string>, ...args: string[]) =>
    startPreloadedWith(extra, [], ...args);
  const graph = Object.assign(run({}), {
    with: run,
    start,
    startPreloaded,
    startPreloadedWith,
    startTerminalWith,
    startWith,
  });
  return { root, data, graph };
}

// A committed project whose local planner, qwen, counts its calls and
// proposes one step, answers HTTP 500, or never answers, as `mode` says.
async function decomposeProject() {
  const { root, graph } = await project();
  const planner = {
    requests: 0,
    mode: "answer" as "answer" | "fail" | "hold",
    covers: undefined as string[] | undefined,
  };
  const server = createServer((request, response) => {
    planner.requests++;
    request.resume();
    request.on("end", () => {
      if (planner.mode === "hold") return;
      if (planner.mode === "fail") return void response.writeHead(500).end();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  rationale: "One step is enough.",
                  steps: [
                    {
                      id: "fix",
                      objective: "Fix addition in math.cjs",
                      dependsOn: [],
                      ...(planner.covers ? { covers: planner.covers } : {}),
                    },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await graph("init");
  await graph(
    "provider-add",
    "qwen",
    "local",
    "fixture",
    "--endpoint",
    `http://127.0.0.1:${port}/v1`,
  );
  await writeFile(
    path.join(root, "math.cjs"),
    "exports.add = (a, b) => a - b;\n",
  );
  await checked("git", ["add", "."], { cwd: root });
  await checked(
    "git",
    [
      "-c",
      "user.name=Graph Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "test: fixture",
    ],
    { cwd: root },
  );
  const decompose = (out: string) => [
    "decompose",
    "Fix addition",
    "--accept",
    "2 + 3 is 5",
    "--planner",
    "qwen",
    "--out",
    out,
  ];
  return {
    root,
    graph,
    planner,
    server,
    decompose: (out: string) => graph(...decompose(out)),
    startDecompose: (out: string) => graph.start(...decompose(out)),
  };
}

// How a started command ended, or "still running" when it had not exited
// within the limit. The command is killed either way.
async function settled(child: ChildProcess, limitMs = 30_000) {
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk) => (stdout += chunk));
  child.stderr?.on("data", (chunk) => (stderr += chunk));
  const closed = once(child, "close");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const exit = await Promise.race([
      closed,
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("still running"), limitMs);
      }),
    ]);
    return { exit, stdout, stderr };
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
  }
}

// A committed project with a planned run: its local worker, qwen, proposes
// the fix, and a stand-in for Docker runs the check. A hung check never
// ends, like a hung test; a passing one exits 0 at once. The stand-in
// records the check's process ID and every other docker command it is
// given. A plan made under `publication` commits or opens a PR. With
// `slowRemove`, removing a check container takes 3 s, so the cleanup that
// cancelling a run performs is still going on for that long. With
// `requirePlanApproval`, the plan is made under a policy that requires a
// person's approval of every plan.
async function checkProject(
  check: "hung" | "passing",
  publication: "none" | "commit" = "none",
  { slowRemove = false, requirePlanApproval = false } = {},
) {
  const { root, data, graph } = await project();
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      // The worker must see math.cjs before it may edit it: it asks for the
      // file until the prompt carries its contents.
      const seen = Buffer.concat(chunks).toString("utf8").includes("a - b");
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: "Add instead of subtracting.",
                  changes: seen
                    ? [{ path: "math.cjs", before: "a - b", after: "a + b" }]
                    : [],
                  requests: seen ? [] : ["math.cjs"],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        }),
      );
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  await graph("init");
  await graph(
    "provider-add",
    "qwen",
    "local",
    "fixture",
    "--endpoint",
    `http://127.0.0.1:${port}/v1`,
  );
  await graph("check-add", "fixture:local", "node", "--test");
  if (publication !== "none" || requirePlanApproval) {
    const projectFile = path.join(root, ".graph/project.json");
    const config = JSON.parse(await readFile(projectFile, "utf8"));
    config.policy.publication = publication;
    if (requirePlanApproval) config.policy.requirePlanApproval = true;
    await writeFile(projectFile, `${JSON.stringify(config, null, 2)}\n`);
  }
  // Unlike `git -c ... commit`, local config also supplies the identity for
  // the later publication commit in the linked execution worktree.
  await checked("git", ["config", "user.name", "Graph Test"], { cwd: root });
  await checked("git", ["config", "user.email", "test@example.invalid"], {
    cwd: root,
  });
  await writeFile(
    path.join(root, "math.cjs"),
    "exports.add = (a, b) => a - b;\n",
  );
  await checked("git", ["add", "."], { cwd: root });
  await checked("git", ["commit", "-qm", "test: fixture"], { cwd: root });
  const plan = await graph(
    "plan",
    "Fix addition",
    "--accept",
    "2 + 3 is 5",
    "--provider",
    "qwen",
  );
  expect(plan.code).toBe(0);
  const bin = await mkdtemp(path.join(tmpdir(), "graph-cli-bin-"));
  directories.push(bin);
  const pidFile = path.join(bin, "check.pid");
  const log = path.join(bin, "docker.log");
  await writeFile(
    path.join(bin, "docker"),
    [
      "#!/bin/sh",
      'case "$1" in',
      "  info) echo 27.0.0 ;;",
      `  image) echo sha256:${"a".repeat(64)} ;;`,
      `  run) echo $$ > ${JSON.stringify(`${pidFile}.tmp`)} && mv ${JSON.stringify(`${pidFile}.tmp`)} ${JSON.stringify(pidFile)}`,
      check === "hung" ? "       exec sleep 300 ;;" : "       exit 0 ;;",
      ...(slowRemove
        ? [`  rm) echo "$*" >> ${JSON.stringify(log)} && sleep 3 ;;`]
        : []),
      `  *) echo "$*" >> ${JSON.stringify(log)} ;;`,
      "esac",
      "",
    ].join("\n"),
  );
  await chmod(path.join(bin, "docker"), 0o755);
  const withDocker = {
    PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
    // Publication must not borrow the developer's global Git identity.
    GIT_CONFIG_GLOBAL: devNull,
    GIT_CONFIG_NOSYSTEM: "1",
  };
  return {
    root,
    data,
    planId: JSON.parse(plan.stdout).id as string,
    pidFile,
    log,
    graph,
    // `preload` modules replace parts of the engine for the command.
    startRun: (planId: string, preload: string[] = []) =>
      graph.startPreloadedWith(withDocker, preload, "run", planId),
    startTerminalRun: (planId: string, preload: string[]) =>
      graph.startTerminalWith(withDocker, preload, "run", planId),
    // Another command, such as serve or mcp, with the same Docker.
    start: (...args: string[]) => graph.startWith(withDocker, ...args),
  };
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Waits until `ready` gives a value, failing if the command ends first or
// the limit passes; `output` says what the command printed.
async function until<T>(
  child: ChildProcess,
  what: string,
  ready: () => Promise<T | undefined> | T | undefined,
  output: () => string,
  limitMs = 90_000,
): Promise<T> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const value = await ready();
    if (value !== undefined) return value;
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error(`the command ended before ${what}: ${output()}`);
    if (Date.now() > deadline)
      throw new Error(`timed out waiting until ${what}: ${output()}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

// The process ID of a checkProject's hung check, once it has started.
const checkPid = (pidFile: string) =>
  readFile(pidFile, "utf8").then(
    (text) => Number(text.trim()),
    () => undefined,
  );

// Whether a checkProject's stand-in for Docker was asked to remove a check
// container, which a cancelled run does last.
const removing = (log: string) =>
  readFile(log, "utf8").then(
    (text) => (/^rm -f graph-check-/m.test(text) ? true : undefined),
    () => undefined,
  );

// How a started command exited, as [code, signal], or "still running" when
// it had not exited within the limit.
async function exitOf(
  exited: Promise<unknown[]>,
  limitMs = 30_000,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      exited,
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve("still running"), limitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

describe("command line", () => {
  it("sets up a project, permits a local worker when added, and warns about what would fail later", async () => {
    const { root, graph } = await project();
    const init = await graph("init");
    expect(init.code).toBe(0);
    expect(JSON.parse(init.stdout).policy.maxCostUsd).toBeNull();
    expect(init.stderr).toContain("No spending cap is set");

    const local = await graph(
      "provider-add",
      "qwen",
      "local",
      "fixture",
      "--endpoint",
      "http://127.0.0.1:1234/v1",
    );
    expect(local.code).toBe(0);
    const config = JSON.parse(
      await readFile(path.join(root, ".graph/project.json"), "utf8"),
    );
    expect(config.policy.providers).toContain("qwen");

    const cloud = await graph("provider-add", "cloud", "openai", "fixture");
    expect(cloud.stderr).toContain(
      "cloud is configured but not permitted by the project policy",
    );
    expect(cloud.stderr).toContain("no spending cap");

    const tester = await graph("tester", "missing");
    expect(tester.stderr).toContain("missing is not a configured worker yet");
  }, 120_000);

  it("sets up a project cloud MCP clients may use only when asked, with the export globs given", async () => {
    const { root, graph } = await project();
    const missing = await graph("init", "--cloud-mcp");
    expect(missing.code).not.toBe(0);
    expect(missing.stderr).toContain("--cloud-mcp needs at least one --export");
    const stray = await graph("init", "--export", "src/**");
    expect(stray.code).not.toBe(0);
    expect(stray.stderr).toContain("--export is only used with --cloud-mcp");

    const init = await graph(
      "init",
      "--cloud-mcp",
      "--export",
      "src/**",
      "--export",
      "!src/private/**",
    );
    expect(init.code).toBe(0);
    expect(init.stderr).toContain("Cloud MCP clients may now receive");
    const { policy } = JSON.parse(
      await readFile(path.join(root, ".graph/project.json"), "utf8"),
    );
    expect(policy).toMatchObject({
      inference: "allowlisted",
      network: "allowlisted",
      exportPaths: ["src/**", "!src/private/**"],
      providers: [],
      allowedHosts: [],
      maxCostUsd: null,
    });

    const again = await graph("init", "--cloud-mcp", "--export", "**");
    expect(again.code).not.toBe(0);
    expect(again.stderr).toContain("never changes an existing policy");
  }, 120_000);

  it("refuses a repeated or doubly negated --export glob without writing a project", async () => {
    const { root, graph } = await project();
    for (const args of [
      ["--export", "src/**", "--export", "src/**"],
      ["--export", "src/**", "--export", "!!x"],
    ]) {
      const init = await graph("init", "--cloud-mcp", ...args);
      expect(init.code).not.toBe(0);
      await expect(
        readFile(path.join(root, ".graph/project.json"), "utf8"),
      ).rejects.toMatchObject({ code: "ENOENT" });
    }
    const repaired = await graph("init", "--cloud-mcp", "--export", "src/**");
    expect(repaired.code).toBe(0);
  }, 120_000);

  it("keeps a plain init offline, so cloud MCP clients stay refused by default", async () => {
    const { graph } = await project();
    const init = await graph("init");
    expect(JSON.parse(init.stdout).policy).toMatchObject({
      inference: "local",
      network: "deny",
      exportPaths: [],
    });
  }, 120_000);

  it("says on stderr which .graph files to commit and which to keep out of Git", async () => {
    const { root, graph } = await project();
    const init = await graph("init");
    expect(init.code).toBe(0);
    // stdout stays the JSON project document.
    expect(() => JSON.parse(init.stdout)).not.toThrow();
    const guidance = init.stderr
      .split("\n")
      .filter((line) => line.includes("Commit .graph/project.json"));
    expect(guidance).toHaveLength(1);
    expect(guidance[0]).toContain(
      "Keep .graph/local/, .graph/cache/ and .graph/workspaces/ out of Git",
    );
    // init writes no .gitignore inside .graph or at the project root.
    await expect(
      readFile(path.join(root, ".graph/.gitignore"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      readFile(path.join(root, ".gitignore"), "utf8"),
    ).rejects.toMatchObject({ code: "ENOENT" });
  }, 120_000);

  it("explains an unusable worker, records the difficulty kind privately, and never prompts without a person", async () => {
    const { graph } = await project();
    await graph("init");
    await graph("provider-add", "cloud", "openai", "fixture");
    const plan = await graph(
      "plan",
      "Fix addition",
      "--accept",
      "The addition test passes",
    );
    expect(plan.code).toBe(1);
    expect(plan.stderr).toContain(
      "No permitted worker is available. Configured workers that cannot be used: cloud: Project policy does not allow provider cloud",
    );
    expect(plan.stderr).not.toContain("Open it as a GitHub issue");
    const log = await graph("feedback-log");
    expect(JSON.parse(log.stdout).kinds).toMatchObject({
      "worker-unavailable": { count: 1 },
    });
    const report = await graph("feedback", "--log", "Planning", "was", "clear");
    expect(report.code).toBe(0);
    const { report: text, issue } = JSON.parse(report.stdout);
    expect(text).toContain("worker-unavailable x1");
    expect(text).toContain("Planning was clear");
    expect(issue).toMatch(
      /^https:\/\/github\.com\/MILTONADINA\/agile-graph\/issues\/new\?/,
    );
    expect((await graph("feedback-log", "--clear")).stdout).toContain(
      '"kinds": {}',
    );
  }, 120_000);

  it("adds a chat provider only with its endpoint and API key variable, and never permits it without --enable", async () => {
    const { root, graph } = await project();
    await graph("init");
    const missing = await graph(
      "provider-add",
      "gateway",
      "chat",
      "hosted-fixture",
      "--api-key-env",
      "GATEWAY_KEY",
    );
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain(
      "A chat provider needs its HTTPS endpoint",
    );
    const keyless = await graph(
      "provider-add",
      "gateway",
      "chat",
      "hosted-fixture",
      "--endpoint",
      "https://gateway.example/v1",
    );
    expect(keyless.code).toBe(1);
    expect(keyless.stderr).toContain(
      "A chat provider needs the environment variable",
    );
    const conflicting = await graph(
      "provider-add",
      "gateway",
      "chat",
      "hosted-fixture",
      "--key-env",
      "ONE_KEY",
      "--api-key-env",
      "OTHER_KEY",
    );
    expect(conflicting.code).toBe(1);
    expect(conflicting.stderr).toContain("name different variables");
    const added = await graph(
      "provider-add",
      "gateway",
      "chat",
      "hosted-fixture",
      "--endpoint",
      "https://gateway.example/v1",
      "--api-key-env",
      "GATEWAY_KEY",
      "--input-cost",
      "1",
      "--output-cost",
      "2",
    );
    expect(added.code).toBe(0);
    expect(JSON.parse(added.stdout)).toMatchObject({
      id: "gateway",
      kind: "chat",
      endpoint: "https://gateway.example/v1",
      apiKeyEnv: "GATEWAY_KEY",
    });
    expect(added.stderr).toContain(
      "gateway is configured but not permitted by the project policy",
    );
    const config = JSON.parse(
      await readFile(path.join(root, ".graph/project.json"), "utf8"),
    );
    expect(config.policy.providers).not.toContain("gateway");
  }, 120_000);

  it("permits a configured worker with provider-enable without changing its configuration", async () => {
    const { root, graph } = await project();
    await graph("init");
    const added = await graph(
      "provider-add",
      "cloud",
      "anthropic",
      "fixture",
      "--key-env",
      "FIXTURE_KEY",
      "--input-cost",
      "3",
      "--output-cost",
      "15",
      "--efforts",
      "low,high",
      "--default-effort",
      "low",
      "--max-context",
      "12000",
    );
    expect(added.stderr).toContain("graph-engine provider-enable cloud");
    expect(added.stderr).not.toContain("rerun with --enable");
    const before = JSON.parse((await graph("providers")).stdout);
    const plan = await graph(
      "plan",
      "Fix addition",
      "--accept",
      "The addition test passes",
    );
    expect(plan.code).toBe(1);
    expect(plan.stderr).toContain(
      "add it to policy.providers with graph-engine provider-enable cloud",
    );
    expect(plan.stderr).not.toContain("provider-add cloud");
    expect((await graph("reviewer", "cloud")).stderr).toContain(
      "graph-engine provider-enable cloud",
    );

    const enabled = await graph("provider-enable", "cloud");
    expect(enabled.code).toBe(0);
    expect(JSON.parse(enabled.stdout)).toContain("cloud");
    const config = JSON.parse(
      await readFile(path.join(root, ".graph/project.json"), "utf8"),
    );
    expect(config.policy.providers).toContain("cloud");
    // The stored worker keeps its key variable, prices, efforts and limits.
    expect(JSON.parse((await graph("providers")).stdout)).toEqual(before);
    expect(before).toEqual([
      expect.objectContaining({
        id: "cloud",
        apiKeyEnv: "FIXTURE_KEY",
        inputCostPerMillion: 3,
        outputCostPerMillion: 15,
        efforts: ["low", "high"],
        defaultEffort: "low",
        maxContextTokens: 12000,
      }),
    ]);
    // Enabling again changes nothing; an unknown worker is refused.
    await graph("provider-enable", "cloud");
    expect(
      JSON.parse(
        await readFile(path.join(root, ".graph/project.json"), "utf8"),
      ).policy.providers.filter((id: string) => id === "cloud"),
    ).toEqual(["cloud"]);
    const missing = await graph("provider-enable", "missing");
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain(
      "missing is not a configured provider; add it with graph-engine provider-add",
    );
  }, 120_000);

  it("stores a check's command exactly as typed, with its own options and --", async () => {
    const { root, graph } = await project();
    await graph("init");
    const commands = [
      ["make", "-C", "sub", "test"],
      ["node", "--version"],
      ["mvn", "-B", "-V", "verify"],
      ["npx", "vitest", "run", "-h"],
      ["cargo", "test", "--", "--nocapture"],
      ["npm", "test", "--", "--run"],
    ];
    for (const argv of commands) {
      const added = await graph("check-add", "fixture:local", ...argv);
      expect(added.code).toBe(0);
      expect(added.stdout).not.toContain(ENGINE_VERSION);
    }
    // A leading -- only separates the command from check-add's own options.
    await graph("check-add", "fixture:local", "--", "pytest", "-x");
    const config = JSON.parse(
      await readFile(path.join(root, ".graph/project.json"), "utf8"),
    );
    expect(config.verification).toEqual(
      [...commands, ["pytest", "-x"]].map((argv) => ({
        image: "fixture:local",
        argv,
      })),
    );
    // The program's own options still work before the command.
    expect((await graph("--version")).stdout.trim()).toBe(ENGINE_VERSION);
  }, 120_000);

  it("answers malformed JSON-RPC lines over stdio and keeps serving", async () => {
    const { graph } = await project();
    await graph("init");
    const child = graph.start("mcp", "--client", "cloud");
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const messages = () =>
      stdout
        .split("\n")
        .filter((line) => line.trim())
        .map(
          (line) =>
            JSON.parse(line) as {
              id?: number | null;
              result?: unknown;
              error?: { code: number; message: string };
            },
        );
    const reply = (
      match: (message: ReturnType<typeof messages>[number]) => boolean,
      label: string,
    ) =>
      until(
        child,
        label,
        () => messages().find(match),
        () => stdout + stderr,
      );
    const write = (line: string) => child.stdin.write(`${line}\n`);
    try {
      write(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "cli-test", version: "0.0.0" },
          },
        }),
      );
      await reply((m) => m.id === 1, "initialize");
      write('{"jsonrpc":"2.0","method":"notifications/initialized"}');
      const cases: [string, number | null, number][] = [
        ["{not json", null, -32700],
        ['{"jsonrpc":"2.0","id":77}', 77, -32600],
        [
          '{"jsonrpc":"2.0","id":22,"method":"tools/call","params":{"name":"symbol_search","arguments":"x"}}',
          22,
          -32602,
        ],
      ];
      let ping = 100;
      for (const [line, id, code] of cases) {
        write(line);
        const answer = await reply(
          (m) => m.id === id && m.error?.code === code,
          `error ${code}`,
        );
        expect(answer.error?.message).not.toMatch(
          /invalid_type|"code"|expected/,
        );
        ping += 1;
        write(JSON.stringify({ jsonrpc: "2.0", id: ping, method: "ping" }));
        const pong = await reply((m) => m.id === ping, `ping ${ping}`);
        expect(pong.result).toEqual({});
      }
    } finally {
      child.kill();
      await once(child, "exit");
    }
  }, 120_000);

  it("names the flag and the file when --steps or policy --file cannot be read or parsed", async () => {
    const { root, graph } = await project();
    await graph("init");
    await writeFile(path.join(root, "broken.json"), "{");
    const missing = await graph(
      "plan",
      "obj",
      "--accept",
      "c",
      "--steps",
      "missing.json",
    );
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain(
      "--steps: cannot read missing.json (no such file)",
    );
    expect(missing.stderr).not.toContain("ENOENT");
    const broken = path.join(root, "broken.json");
    const malformed = await graph(
      "plan",
      "obj",
      "--accept",
      "c",
      "--steps",
      broken,
    );
    expect(malformed.stderr).toContain(
      `--steps: ${broken} is not valid JSON (line 1, column 2)`,
    );
    const policy = await graph("policy", "--file", broken);
    expect(policy.code).toBe(1);
    expect(policy.stderr).toContain(`--file: ${broken} is not valid JSON`);
    const noPolicy = await graph("policy", "--file", "missing.json");
    expect(noPolicy.stderr).toContain(
      "--file: cannot read missing.json (no such file)",
    );
  }, 120_000);

  it("names the flag, not an internal field, for a bad flag value", async () => {
    const { graph } = await project();
    await graph("init");
    const cases: [string[], string][] = [
      [["memory-add", "x", "--kind", "bogus"], "--kind"],
      [
        ["provider-add", "q", "local", "m", "--local-thinking", "maybe"],
        "--local-thinking",
      ],
      [
        [
          "provider-add",
          "h",
          "chat",
          "m",
          "--endpoint",
          "https://example.invalid/v1",
          "--input-cost",
          "REVIEWED_PRICE",
          "--output-cost",
          "0",
        ],
        "--input-cost must be a number of 0 or more",
      ],
      [
        ["snapshots-prune", "--keep", "abc"],
        "--keep must be a positive whole number",
      ],
      [
        ["provider-add", "q", "local", "m", "--local-thinking-budget", "-1"],
        "--local-thinking-budget must be a whole number of 0 or more",
      ],
    ];
    for (const [args, flag] of cases) {
      const result = await graph(...args);
      expect(result.code, args.join(" ")).toBe(1);
      expect(result.stderr).toContain(flag);
      expect(result.stderr).not.toMatch(
        /"code":|invalid_value|inputCostPerMillion|keepLatest/,
      );
    }
    // Zero is a valid thinking budget (the provider schema allows it).
    const zero = await graph(
      "provider-add",
      "q",
      "local",
      "m",
      "--local-thinking-budget",
      "0",
    );
    expect(zero.code, zero.stderr).toBe(0);
    const kind = await graph("memory-add", "x", "--kind", "bogus");
    expect(kind.stderr).toContain(
      "observation, decision, requirement, constraint, solution",
    );
  }, 120_000);

  it("names an unknown run or memory ID, and says empty memory text is required", async () => {
    const { graph } = await project();
    await graph("init");
    for (const args of [
      ["inspect", "NOPE"],
      ["cancel", "NOPE"],
    ]) {
      const result = await graph(...args);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("No run named NOPE");
      expect(result.stderr).not.toContain("record not found");
    }
    // An oversized or odd ID is not echoed back.
    const long = await graph("inspect", "x".repeat(500));
    expect(long.stderr).toContain("No run with that ID");
    expect(long.stderr).not.toContain("x".repeat(100));
    const memory = await graph("memory-accept", "NOPE");
    expect(memory.code).toBe(1);
    expect(memory.stderr).toContain("No memory named NOPE");
    expect(memory.stderr).not.toContain("unavailable");
    const empty = await graph("memory-add", "");
    expect(empty.code).toBe(1);
    expect(empty.stderr).toContain("Memory text is required");
    // A credential-like text keeps the sensitive-text refusal.
    const secret = await graph("memory-add", `token ghp_${"a".repeat(36)}`);
    expect(secret.code).toBe(1);
    expect(secret.stderr).toContain("Invalid or sensitive memory record");
  }, 120_000);

  it("refuses outcomes for an unknown run and init --name that would rename a project", async () => {
    const { graph } = await project();
    expect((await graph("init", "--name", "toy")).code).toBe(0);
    const unknown = await graph("outcomes", "NOPE");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain("No run named NOPE");
    expect((await graph("outcomes")).code).toBe(0);
    const renamed = await graph("init", "--name", "other");
    expect(renamed.code).toBe(1);
    expect(renamed.stderr).toContain('project "toy"');
    expect(renamed.stderr).toContain('--name "other"');
    const same = await graph("init", "--name", "toy");
    expect(same.code).toBe(0);
    expect(JSON.parse(same.stdout).name).toBe("toy");
    expect((await graph("init")).code).toBe(0);
  }, 120_000);

  it("names --budget for a malformed budget and keeps the policy message for one over the policy", async () => {
    const { graph } = await project();
    await graph("init");
    for (const value of ["abc", "-5", "1.5", "0"]) {
      const refused = await graph("context", "q", "--budget", value);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(
        "--budget must be a positive whole number",
      );
      expect(refused.stderr).not.toContain("project policy");
    }
    const over = await graph("context", "q", "--budget", "999999999");
    expect(over.code).toBe(1);
    expect(over.stderr).toContain("Context budget is outside project policy");
  }, 120_000);

  it("refuses check-add's own flags after the image unless the command starts with --", async () => {
    const { root, graph } = await project();
    await graph("init");
    for (const [flag, argv] of [
      ["--id", ["node", "--id", "x"]],
      ["--id", ["node", "--id=x"]],
      ["--optional", ["node", "--test", "--optional"]],
    ] as const) {
      const refused = await graph("check-add", "fixture:local", ...argv);
      expect(refused.code).toBe(1);
      expect(refused.stderr).toContain(`put ${flag} before the image`);
    }
    const file = path.join(root, ".graph/project.json");
    expect(JSON.parse(await readFile(file, "utf8")).verification).toEqual([]);
    // A command that takes --id itself goes after --, and a tool's own --
    // passes later tokens through.
    expect(
      (await graph("check-add", "fixture:local", "--", "tool", "--id", "x"))
        .code,
    ).toBe(0);
    expect(
      (
        await graph(
          "check-add",
          "fixture:local",
          "cargo",
          "test",
          "--",
          "--optional",
        )
      ).code,
    ).toBe(0);
    expect(
      JSON.parse(await readFile(file, "utf8")).verification.map(
        (check: { argv: string[] }) => check.argv,
      ),
    ).toEqual([
      ["tool", "--id", "x"],
      ["cargo", "test", "--", "--optional"],
    ]);
  }, 120_000);

  it("registers only safe pinned generators, preserves argv, and revokes old revisions", async () => {
    const { root, graph } = await project();
    await graph("init");
    const image = `sha256:${"a".repeat(64)}`;
    const add = () =>
      graph(
        "generator-add",
        "toy-client",
        image,
        "--output",
        "src/generated",
        "--read",
        "api/**/*.yaml",
        "--",
        "node",
        "--output",
        "src/generated",
        "-C",
        "toy",
        "--",
        "--nocapture",
      );
    const first = await add();
    expect(first.code).toBe(0);
    const registration = JSON.parse(first.stdout);
    expect(registration).toMatchObject({
      id: "toy-client",
      image,
      argv: [
        "node",
        "--output",
        "src/generated",
        "-C",
        "toy",
        "--",
        "--nocapture",
      ],
      outputs: ["src/generated"],
      reads: ["api/**/*.yaml"],
    });
    expect(registration.revision).toMatch(/^[a-f0-9-]{36}$/);
    const second = await add();
    expect(second.code).toBe(0);
    const replacement = JSON.parse(second.stdout);
    expect(replacement.revision).not.toBe(registration.revision);
    expect(JSON.parse((await graph("generators")).stdout)).toEqual([
      replacement,
    ]);

    await writeFile(path.join(root, ".gitignore"), "*.log\n");
    for (const args of [
      [
        "generator-add",
        "bad",
        "node:latest",
        "--output",
        "src/generated",
        "--",
        "node",
      ],
      [
        "generator-add",
        "bad",
        image,
        "--output",
        ".graph/project.json",
        "--",
        "node",
      ],
      ["generator-add", "bad", image, "--output", "src/.env", "--", "node"],
      [
        "generator-add",
        "bad",
        image,
        "--output",
        "generated.log",
        "--",
        "node",
      ],
      ["generator-add", "bad", image, "--output", "src/generated", "node"],
    ])
      expect((await graph(...args)).code, args.join(" ")).toBe(1);
    expect(JSON.parse((await graph("generators")).stdout)).toEqual([
      replacement,
    ]);
    expect((await graph("generator-remove", "toy-client")).code).toBe(0);
    expect(JSON.parse((await graph("generators")).stdout)).toEqual([]);
  }, 120_000);

  it("shows the frozen generator registration in plan-approve", async () => {
    const { graph } = await project();
    await graph("init");
    const image = `sha256:${"a".repeat(64)}`;
    const added = await graph(
      "generator-add",
      "toy-client",
      image,
      "--output",
      "src/generated",
      "--",
      "generate",
      "--deterministic",
    );
    expect(added.code).toBe(0);
    const frozen = JSON.parse(added.stdout);
    const outside = await mkdtemp(
      path.join(tmpdir(), "graph-generator-steps-"),
    );
    directories.push(outside);
    const stepsFile = path.join(outside, "steps.json");
    await writeFile(
      stepsFile,
      JSON.stringify([
        {
          id: "client",
          kind: "generator",
          objective: "Regenerate the toy client",
          dependsOn: [],
          generatorId: "toy-client",
        },
      ]),
    );
    const planned = await graph(
      "plan",
      "Regenerate client",
      "--accept",
      "The client is generated",
      "--steps",
      stepsFile,
    );
    expect(planned.code).toBe(0);
    const plan = JSON.parse(planned.stdout);
    expect(plan.generators).toEqual([frozen]);
    const shown = await graph("plan-approve", plan.id);
    expect(shown.code).toBe(0);
    const approval = JSON.parse(shown.stdout);
    expect(approval.steps[0].generatorId).toBe("toy-client");
    expect(approval.generators).toEqual([frozen]);
    expect(approval.planSha256).toMatch(/^[a-f0-9]{64}$/);
  }, 120_000);

  // The fake docker is a shell script, which Windows cannot run.
  it.skipIf(process.platform === "win32")(
    "exits nonzero when the run it waited for did not succeed",
    async () => {
      const { root, graph } = await project();
      await graph("init");
      // The worker's endpoint refuses connections, so the run fails inside
      // the engine rather than the command throwing.
      await graph(
        "provider-add",
        "qwen",
        "local",
        "fixture",
        "--endpoint",
        "http://127.0.0.1:1/v1",
      );
      await graph("check-add", "fixture:local", "node", "--test");
      await writeFile(path.join(root, "math.cjs"), "exports.add = 1;\n");
      await checked("git", ["add", "."], { cwd: root });
      await checked(
        "git",
        [
          "-c",
          "user.name=Graph Test",
          "-c",
          "user.email=test@example.invalid",
          "commit",
          "-qm",
          "test: fixture",
        ],
        { cwd: root },
      );
      const plan = await graph(
        "plan",
        "Fix addition",
        "--accept",
        "The addition test passes",
        "--provider",
        "qwen",
      );
      expect(plan.code).toBe(0);
      // A docker that answers only the availability probe and says the
      // check image exists, so the run starts; no check can run.
      const bin = await mkdtemp(path.join(tmpdir(), "graph-cli-bin-"));
      directories.push(bin);
      await writeFile(
        path.join(bin, "docker"),
        `#!/bin/sh\n[ "$1" = info ] && { echo 27.0.0; exit 0; }\n[ "$1" = image ] && { echo sha256:${"a".repeat(64)}; exit 0; }\nexit 1\n`,
      );
      await chmod(path.join(bin, "docker"), 0o755);
      const withDocker = graph.with({
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
      });
      const run = await withDocker("run", JSON.parse(plan.stdout).id);
      const failed = JSON.parse(run.stdout);
      expect(failed.status).toBe("failed");
      expect(run.code).toBe(1);
      const resumed = await withDocker("resume", failed.id, "--reconciled");
      expect(JSON.parse(resumed.stdout).status).toBe("failed");
      expect(resumed.code).toBe(1);
    },
    120_000,
  );

  it("claims the decompose output file before calling the planner, and removes it when no proposal arrives", async () => {
    const { root, planner, decompose } = await decomposeProject();

    // An existing file is never overwritten, and neither it nor a
    // directory that does not exist costs a planner call.
    const existing = path.join(root, "steps.json");
    await writeFile(existing, "keep\n");
    const refused = await decompose(existing);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("EEXIST");
    expect(await readFile(existing, "utf8")).toBe("keep\n");
    const missing = await decompose(path.join(root, "missing", "steps.json"));
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("ENOENT");
    expect(planner.requests).toBe(0);

    // A failed planner call leaves no empty steps file behind.
    planner.mode = "fail";
    const failedOut = path.join(root, "failed.json");
    const failed = await decompose(failedOut);
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain("returned HTTP 500");
    expect(planner.requests).toBe(1);
    await expect(stat(failedOut)).rejects.toMatchObject({ code: "ENOENT" });

    planner.mode = "answer";
    const out = path.join(root, "proposed.json");
    const proposed = await decompose(out);
    expect(proposed.code).toBe(0);
    expect(planner.requests).toBe(2);
    expect(JSON.parse(await readFile(out, "utf8"))).toEqual([
      expect.objectContaining({
        id: "fix",
        kind: "worker",
        providerId: "qwen",
      }),
    ]);
    if (process.platform !== "win32")
      expect((await stat(out)).mode & 0o777).toBe(0o600);
  }, 120_000);

  // Windows has no catchable SIGINT for a child process to receive.
  it.skipIf(process.platform === "win32")(
    "cancels decompose on Ctrl-C during the planner call and removes the claimed file, so the same --out can be retried",
    async () => {
      const { root, planner, server, decompose, startDecompose } =
        await decomposeProject();
      planner.mode = "hold";
      const out = path.join(root, "steps.json");
      const arrived = once(server, "request");
      const child = startDecompose(out);
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const closed = once(child, "close");
      let exit: unknown[];
      try {
        await Promise.race([
          arrived,
          closed.then(() => {
            throw new Error(
              `decompose ended before the planner call: ${stderr}`,
            );
          }),
        ]);
        // Claimed and still empty while the planner thinks.
        expect((await stat(out)).size).toBe(0);
        child.kill("SIGINT");
        exit = await closed;
      } finally {
        child.kill("SIGKILL");
      }
      // Nothing is left behind to refuse a retry with the same --out.
      await expect(stat(out)).rejects.toMatchObject({ code: "ENOENT" });
      expect(exit).toEqual([130, null]);
      expect(stderr).toContain("Cancelling the decomposition");
      expect(JSON.parse(stdout)).toEqual({ cancelled: true });

      planner.mode = "answer";
      const retried = await decompose(out);
      expect(retried.code).toBe(0);
      expect(planner.requests).toBe(2);
      expect(JSON.parse(await readFile(out, "utf8"))).toEqual([
        expect.objectContaining({ id: "fix", providerId: "qwen" }),
      ]);
    },
    120_000,
  );

  it("includes acceptance-criteria coverage in the decompose output when the planner names it", async () => {
    const { graph, planner, decompose } = await decomposeProject();
    const outside = await mkdtemp(path.join(tmpdir(), "graph-cli-covers-"));
    directories.push(outside);
    // The fixture's single criterion has no ID, and the planner names none.
    const plain = await decompose(path.join(outside, "plain.json"));
    expect(plain.code).toBe(0);
    expect(JSON.parse(plain.stdout)).not.toHaveProperty("coverage");

    planner.covers = ["AC1", "AC3"];
    const out = path.join(outside, "covered.json");
    const covered = await graph(
      "decompose",
      "Fix addition",
      "--accept",
      "AC1: 2 + 3 is 5",
      "AC2: 0 + 0 is 0",
      "--planner",
      "qwen",
      "--out",
      out,
    );
    expect(covered.code).toBe(0);
    const proposal = JSON.parse(covered.stdout);
    expect(proposal.coverage).toEqual({ uncovered: ["AC2"], unknown: ["AC3"] });
    expect(JSON.parse(await readFile(out, "utf8"))).toEqual([
      expect.objectContaining({ id: "fix", covers: ["AC1", "AC3"] }),
    ]);
  }, 120_000);

  it("warns before the planner call when the decompose output is inside the project and not ignored by Git", async () => {
    const { root, planner, decompose } = await decomposeProject();
    const warning = "is inside the project and not ignored by Git";
    // Shown before the planner is called, so even a failed call carries it.
    planner.mode = "fail";
    const failed = await decompose(path.join(root, "steps.json"));
    expect(failed.code).toBe(1);
    expect(failed.stderr).toContain(`steps.json ${warning}`);
    planner.mode = "answer";
    const insideOut = path.join(root, "steps.json");
    const inside = await decompose(insideOut);
    expect(inside.code).toBe(0);
    expect(inside.stderr).toContain(`steps.json ${warning}`);
    expect(inside.stderr).toContain(
      "Before plan --steps, move it outside the project or to a Git-ignored path",
    );
    // The suggested next command never plans from the bound file itself.
    const insideNext: string = JSON.parse(inside.stdout).next;
    expect(insideNext).toContain(
      "move it outside the project or to a Git-ignored path, then: graph-engine plan",
    );
    expect(insideNext).not.toContain(`--steps ${insideOut}`);

    // A path reached through a link into the project is still inside it.
    const elsewhere = await mkdtemp(path.join(tmpdir(), "graph-cli-steps-"));
    directories.push(elsewhere);
    const link = path.join(elsewhere, "project-link");
    await symlink(root, link, "junction");
    const linked = await decompose(path.join(link, "linked-steps.json"));
    expect(linked.code).toBe(0);
    expect(linked.stderr).toContain(`linked-steps.json ${warning}`);

    // An ignored path, or one outside the project, is not bound as source.
    await writeFile(
      path.join(root, ".git", "info", "exclude"),
      "ignored-steps.json\n",
    );
    const ignoredOut = path.join(root, "ignored-steps.json");
    const ignored = await decompose(ignoredOut);
    expect(ignored.code).toBe(0);
    expect(ignored.stderr).not.toContain(warning);
    expect(JSON.parse(ignored.stdout).next).toContain(`--steps ${ignoredOut}`);
    const outsideOut = path.join(elsewhere, "steps.json");
    const outside = await decompose(outsideOut);
    expect(outside.code).toBe(0);
    expect(outside.stderr).not.toContain(warning);
    expect(JSON.parse(outside.stdout).next).toContain(`--steps ${outsideOut}`);
    expect(planner.requests).toBe(5);
  }, 120_000);

  it("warns about a plan made without checks, and says to create a new plan once checks are added", async () => {
    const { graph } = await project();
    await graph("init");
    await graph(
      "provider-add",
      "qwen",
      "local",
      "fixture",
      "--endpoint",
      "http://127.0.0.1:1/v1",
    );
    const plan = await graph(
      "plan",
      "Fix addition",
      "--accept",
      "The addition test passes",
      "--provider",
      "qwen",
    );
    expect(plan.code).toBe(0);
    expect(plan.stderr).toContain(
      "This plan has no verification commands, so it cannot run",
    );
    expect(plan.stderr).toContain("then create a new plan");
    const planId = JSON.parse(plan.stdout).id;
    expect(
      (await graph("check-add", "fixture:local", "node", "--test")).code,
    ).toBe(0);
    const run = await graph("run", planId);
    expect(run.code).toBe(1);
    expect(run.stderr).toContain(
      "This plan was created before any verification command was configured; create a new plan",
    );
    const fresh = await graph(
      "plan",
      "Fix addition",
      "--accept",
      "The addition test passes",
      "--provider",
      "qwen",
    );
    expect(fresh.code).toBe(0);
    expect(fresh.stderr).not.toContain("no verification commands");
  }, 120_000);

  it("records nothing when feedback is turned off", async () => {
    const { graph } = await project();
    await graph("init");
    const plan = await graph.with({ GRAPH_ENGINE_NO_FEEDBACK: "1" })(
      "plan",
      "Fix addition",
      "--accept",
      "The addition test passes",
    );
    expect(plan.code).toBe(1);
    expect(JSON.parse((await graph("feedback-log")).stdout).kinds).toEqual({});
  }, 120_000);

  it("scaffolds a draft spec and checks specs", async () => {
    const { root, graph } = await project();
    await graph("init");
    const created = await graph(
      "spec-new",
      "billing",
      "invoice-list",
      "--title",
      "Invoice list",
    );
    expect(created.code).toBe(0);
    expect(
      await readFile(path.join(root, "specs/billing/invoice-list.md"), "utf8"),
    ).toContain("- Status: draft");
    const check = await graph("spec-check");
    expect(check.code).toBe(0);
    expect(JSON.parse(check.stdout).errors).toEqual([]);
  }, 120_000);

  it("refuses a live scan of a target that is not authorized, before starting Docker", async () => {
    const { root, graph } = await project();
    await graph("init");
    const config = JSON.parse(
      await readFile(path.join(root, ".graph/project.json"), "utf8"),
    );
    config.security = {
      liveTargets: [
        {
          id: "juice-shop",
          image: `bkimminich/juice-shop@sha256:${"a".repeat(64)}`,
          port: 3000,
          authorizedBy: "Owner",
          authorizedOn: "2026-09-27",
          note: "Authorized for testing",
        },
      ],
    };
    await writeFile(
      path.join(root, ".graph/project.json"),
      JSON.stringify(config),
    );
    // No docker on PATH: a refusal must come before any Docker call.
    const empty = await mkdtemp(path.join(tmpdir(), "graph-cli-path-"));
    directories.push(empty);
    for (const id of ["toy-express", "https://juice-shop.example"]) {
      const scan = await graph.with({ PATH: empty })("security-live-scan", id);
      expect(scan.code).toBe(1);
      expect(scan.stderr).toContain("is not an authorized live target");
      expect(scan.stderr).toContain("(authorized: juice-shop)");
      expect(scan.stderr).not.toContain("Docker");
    }
    expect(
      JSON.parse((await graph("feedback-log")).stdout).kinds,
    ).toMatchObject({ "live-scan": { count: 2 } });
    const plan = JSON.parse((await graph("security-plan")).stdout);
    const zap = plan.selected.find(({ id }: { id: string }) => id === "zap");
    expect(zap).toMatchObject({
      runnable: false,
      runWith: "graph-engine security-live-scan <target-id>",
    });
    expect(zap.reason).toContain("juice-shop");
  }, 120_000);

  // An open engine keeps its database worker, and so the process, alive:
  // a long-running command that fails must still exit.
  it("exits when serve, mcp or watch fails, instead of keeping the process alive", async () => {
    const { graph } = await project();
    await graph("init");
    // A port another server holds fails only after the engine has opened.
    const busy = createServer();
    servers.push(busy);
    await new Promise<void>((resolve) => busy.listen(0, "127.0.0.1", resolve));
    const { port } = busy.address() as AddressInfo;
    // An MCP server that fails to start, after the engine has opened: a
    // resolve hook gives the CLI a serveMcp that rejects.
    const stubs = await mkdtemp(path.join(tmpdir(), "graph-cli-stub-"));
    directories.push(stubs);
    const mcpFailure = "stub: the MCP transport failed to connect";
    await writeFile(
      path.join(stubs, "mcp.mjs"),
      `export async function serveMcp() { throw new Error(${JSON.stringify(mcpFailure)}); }\nexport function createMcpServer() {}\nexport function mcpToolHashes() { return {}; }\nexport function mcpToolHashUnion() { return {}; }\n`,
    );
    // tsx registers in-thread hooks, and later ones resolve first.
    const failingMcp = path.join(stubs, "register.mjs");
    await writeFile(
      failingMcp,
      [
        'import { registerHooks } from "node:module";',
        "registerHooks({",
        "  resolve(specifier, context, nextResolve) {",
        '    if (specifier === "./mcp.js" && context.parentURL?.endsWith("/src/cli.ts"))',
        '      return { url: new URL("./mcp.mjs", import.meta.url).href, shortCircuit: true };',
        "    return nextResolve(specifier, context);",
        "  },",
        "});",
        "",
      ].join("\n"),
    );
    const cases: [string[], string, string[]?][] = [
      [["serve", "--port", String(port)], "EADDRINUSE"],
      [["serve", "--port", "99999"], "--port must be a whole number"],
      [["mcp", "--client", "locall"], "--client must be local or cloud"],
      [["mcp", "--client", "local"], mcpFailure, [failingMcp]],
      [
        ["watch", "--interval", "10"],
        "Watch interval must be between 1000 and 3600000 ms",
      ],
    ];
    const results = await Promise.all(
      cases.map(async ([args, , preload]) => {
        const child = preload
          ? graph.startPreloaded(preload, ...args)
          : graph.start(...args);
        let stderr = "";
        child.stdout.resume();
        child.stderr.on("data", (chunk) => (stderr += chunk));
        const closed = once(child, "close");
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const exit = await Promise.race([
            closed,
            new Promise<string>((resolve) => {
              timer = setTimeout(() => resolve("still running"), 30_000);
            }),
          ]);
          return { exit, stderr };
        } finally {
          clearTimeout(timer);
          child.kill("SIGKILL");
        }
      }),
    );
    for (const [index, [args, message]] of cases.entries()) {
      expect({ args, ...results[index] }).toMatchObject({
        args,
        exit: [1, null],
        stderr: expect.stringContaining(message),
      });
    }
  }, 120_000);

  it("closes the database and exits 1 with one stderr line when serve or mcp hits an unhandled rejection or uncaught exception", async () => {
    const { graph, data } = await project();
    await graph("init");
    const stubs = await mkdtemp(path.join(tmpdir(), "graph-cli-stub-"));
    directories.push(stubs);
    const secret = "sk-" + "a".repeat(40);
    const leaked = `/Users/some one/private/${secret}/file.txt password=hunter2 \u001b[2E`;
    const hook = (stub: string, from: string) =>
      [
        'import { registerHooks } from "node:module";',
        "registerHooks({",
        "  resolve(specifier, context, nextResolve) {",
        `    if (specifier === ${JSON.stringify(from)} && context.parentURL?.endsWith("/src/cli.ts"))`,
        `      return { url: new URL(${JSON.stringify(stub)}, import.meta.url).href, shortCircuit: true };`,
        "    return nextResolve(specifier, context);",
        "  },",
        "});",
        "",
      ].join("\n");
    // A server that starts, then fails later from an unawaited promise.
    const fault = (how: string) =>
      how === "reject"
        ? `Promise.reject(new Error(${JSON.stringify(`boom at ${leaked}\nsecond line`)}))`
        : `throw new Error(${JSON.stringify(`boom at ${leaked}`)})`;
    const preloads: Record<string, string> = {};
    for (const how of ["reject", "throw"]) {
      await writeFile(
        path.join(stubs, `mcp-${how}.mjs`),
        `export async function serveMcp() { setTimeout(() => { ${fault(how)}; }, 200); return { close: async () => {} }; }\nexport function createMcpServer() {}\nexport function mcpToolHashes() { return {}; }\nexport function mcpToolHashUnion() { return {}; }\n`,
      );
      await writeFile(
        path.join(stubs, `server-${how}.mjs`),
        `export function createServer() { return { token: "t", app: { listen: async () => { setTimeout(() => { ${fault(how)}; }, 200); return "http://127.0.0.1:1"; }, close: async () => {} } }; }\n`,
      );
      for (const [kind, from] of [
        ["mcp", "./mcp.js"],
        ["server", "./server.js"],
      ] as const) {
        const register = path.join(stubs, `register-${kind}-${how}.mjs`);
        await writeFile(register, hook(`${kind}-${how}.mjs`, from));
        preloads[`${kind}-${how}`] = register;
      }
    }
    const walFiles = async (directory: string): Promise<string[]> => {
      const found: string[] = [];
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) found.push(...(await walFiles(full)));
        else if (/-(wal|shm)$/.test(entry.name)) found.push(full);
      }
      return found;
    };
    const cases: [string, string[]][] = [
      ["mcp-reject", ["mcp", "--client", "local"]],
      ["mcp-throw", ["mcp", "--client", "local"]],
      ["server-reject", ["serve", "--port", "0"]],
      ["server-throw", ["serve", "--port", "0"]],
    ];
    for (const [name, args] of cases) {
      const child = graph.startPreloaded([preloads[name]!], ...args);
      let stderr = "";
      child.stdout.resume();
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const closed = once(child, "close");
      let timer: ReturnType<typeof setTimeout> | undefined;
      const exit = await Promise.race([
        closed,
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve("still running"), 30_000);
        }),
      ]);
      clearTimeout(timer);
      child.kill("SIGKILL");
      expect({ name, exit }).toEqual({ name, exit: [1, null] });
      const lines = stderr.split("\n").filter((line) => line.trim());
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(/^Fatal error: boom at <path>/);
      expect(stderr).not.toContain(secret);
      expect(stderr).not.toContain("/Users/some");
      expect(stderr).not.toContain("private");
      expect(stderr).not.toContain("hunter2");
      expect(stderr).not.toContain("\u001b");
      // The store closed: no write-ahead log is left open, and a new command
      // can open the project.
      expect(await walFiles(data)).toEqual([]);
      expect((await graph("runs")).code).toBe(0);
    }
  }, 180_000);

  it("runs the real close methods on a fatal error, bounds a close that hangs at 5 seconds, and covers watch", async () => {
    const { graph, data } = await project();
    await graph("init");
    const stubs = await mkdtemp(path.join(tmpdir(), "graph-cli-stub-"));
    directories.push(stubs);
    const marks = path.join(stubs, "marks.log");
    const service = pathToFileURL(
      fileURLToPath(new URL("../src/service.ts", import.meta.url)),
    ).href;
    const hook = (stub: string, from: string) =>
      [
        'import { registerHooks } from "node:module";',
        "registerHooks({",
        "  resolve(specifier, context, nextResolve) {",
        `    if (specifier === ${JSON.stringify(from)} && context.parentURL?.endsWith("/src/cli.ts"))`,
        `      return { url: new URL(${JSON.stringify(stub)}, import.meta.url).href, shortCircuit: true };`,
        "    return nextResolve(specifier, context);",
        "  },",
        "});",
        "",
      ].join("\n");
    // The real engine, with a watcher that fails later and a close that
    // records its call, and hangs when GRAPH_TEST_HANG is set.
    await writeFile(
      path.join(stubs, "service.mjs"),
      [
        'import { appendFileSync } from "node:fs";',
        `import { GraphEngine as Real } from ${JSON.stringify(service)};`,
        `export * from ${JSON.stringify(service)};`,
        "const mark = (name) => appendFileSync(process.env.GRAPH_TEST_MARKS, name + '\\n');",
        "const hang = () => process.env.GRAPH_TEST_HANG ? new Promise(() => {}) : undefined;",
        "export const GraphEngine = {",
        "  async open(...args) {",
        "    const engine = await Real.open(...args);",
        "    const close = engine.close.bind(engine);",
        "    engine.close = async () => { mark('engine-close'); await close(); };",
        "    engine.context.watch = async () => {",
        "      setTimeout(() => {",
        "        if (process.env.GRAPH_TEST_FAULT === 'reject') Promise.reject(new Error('watch boom'));",
        "        else throw new Error('watch boom');",
        "      }, 200);",
        "      return { close: async () => { mark('watcher-close'); await hang(); } };",
        "    };",
        "    return engine;",
        "  },",
        "};",
        "",
      ].join("\n"),
    );
    const watchHook = path.join(stubs, "register-watch.mjs");
    await writeFile(watchHook, hook("service.mjs", "./service.js"));
    // serve and mcp: servers whose close methods record their calls.
    await writeFile(
      path.join(stubs, "mcp.mjs"),
      `import { appendFileSync } from "node:fs";\nexport async function serveMcp() { setTimeout(() => { throw new Error("mcp boom"); }, 200); return { close: async () => { appendFileSync(process.env.GRAPH_TEST_MARKS, "server-close\\n"); } }; }\nexport function createMcpServer() {}\nexport function mcpToolHashes() { return {}; }\nexport function mcpToolHashUnion() { return {}; }\n`,
    );
    await writeFile(
      path.join(stubs, "server.mjs"),
      `import { appendFileSync } from "node:fs";\nexport function createServer() { return { token: "t", app: { listen: async () => { setTimeout(() => { throw new Error("serve boom"); }, 200); return "http://127.0.0.1:1"; }, close: async () => { appendFileSync(process.env.GRAPH_TEST_MARKS, "server-close\\n"); } } }; }\n`,
    );
    const mcpHook = path.join(stubs, "register-mcp.mjs");
    await writeFile(mcpHook, hook("mcp.mjs", "./mcp.js"));
    const serveHook = path.join(stubs, "register-serve.mjs");
    await writeFile(serveHook, hook("server.mjs", "./server.js"));
    const walFiles = async (directory: string): Promise<string[]> => {
      const found: string[] = [];
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) found.push(...(await walFiles(full)));
        else if (/-(wal|shm)$/.test(entry.name)) found.push(full);
      }
      return found;
    };
    const cases: {
      name: string;
      args: string[];
      hook: string;
      env: Record<string, string>;
      marks: string[];
      slow?: boolean;
    }[] = [
      {
        name: "watch rejection",
        args: ["watch", "--interval", "1000"],
        hook: watchHook,
        env: { GRAPH_TEST_FAULT: "reject" },
        marks: ["watcher-close", "engine-close"],
      },
      {
        name: "watch exception",
        args: ["watch", "--interval", "1000"],
        hook: watchHook,
        env: { GRAPH_TEST_FAULT: "throw" },
        marks: ["watcher-close", "engine-close"],
      },
      {
        name: "mcp",
        args: ["mcp", "--client", "local"],
        hook: mcpHook,
        env: {},
        marks: ["server-close"],
      },
      {
        name: "serve",
        args: ["serve", "--port", "0"],
        hook: serveHook,
        env: {},
        marks: ["server-close"],
      },
      {
        // A watcher whose close never finishes: the process still exits 1
        // after the 5 second bound, and the engine's close is never reached.
        name: "watch with a close that hangs",
        args: ["watch", "--interval", "1000"],
        hook: watchHook,
        env: { GRAPH_TEST_FAULT: "throw", GRAPH_TEST_HANG: "1" },
        marks: ["watcher-close"],
        slow: true,
      },
    ];
    for (const item of cases) {
      await rm(marks, { force: true });
      await writeFile(marks, "");
      const child = graph.startPreloadedWith(
        { ...item.env, GRAPH_TEST_MARKS: marks },
        [item.hook],
        ...item.args,
      );
      let stderr = "";
      let stdout = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const closed = once(child, "close");
      let faultedAt: number | undefined;
      const poll = setInterval(() => {
        if (stderr.includes("Fatal error")) faultedAt ??= Date.now();
      }, 20);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const exit = await Promise.race([
        closed,
        new Promise<string>((resolve) => {
          timer = setTimeout(() => resolve("still running"), 30_000);
        }),
      ]);
      const endedAt = Date.now();
      clearInterval(poll);
      clearTimeout(timer);
      child.kill("SIGKILL");
      expect({ name: item.name, exit }).toEqual({
        name: item.name,
        exit: [1, null],
      });
      const lines = stderr.split("\n").filter((line) => line.trim());
      expect({ name: item.name, lines: lines.length }).toEqual({
        name: item.name,
        lines: 1,
      });
      expect(lines[0]).toMatch(/^Fatal error: (watch|mcp|serve) boom/);
      expect(stdout).not.toContain("Fatal error");
      expect({
        name: item.name,
        marks: (await readFile(marks, "utf8")).split("\n").filter(Boolean),
      }).toEqual({ name: item.name, marks: item.marks });
      if (item.slow) {
        // The bound is 5 seconds from the error, not sooner and not never.
        expect(faultedAt).toBeDefined();
        const waited = endedAt - faultedAt!;
        expect(waited).toBeGreaterThanOrEqual(4_500);
        expect(waited).toBeLessThan(15_000);
      } else {
        expect(await walFiles(data)).toEqual([]);
        expect((await graph("runs")).code).toBe(0);
      }
    }
  }, 240_000);

  it("prints the MCP call log with mcp-log, newest first, filtered by --tool and bounded by --limit", async () => {
    const { root, data, graph } = await project();
    await graph("init");
    const { projectId } = JSON.parse(
      await readFile(path.join(root, ".graph/project.json"), "utf8"),
    );
    expect(JSON.parse((await graph("mcp-log")).stdout)).toEqual([]);
    const { RunStore } = await import("../src/store.js");
    const store = new RunStore(
      path.join(data, "projects", projectId),
      projectId,
    );
    try {
      for (const tool of ["context_get", "run_list", "context_get"]) {
        const callId = store.beginMcpCall({
          tool,
          clientKind: "cloud",
          argsSha256: "a".repeat(64),
        });
        store.finishMcpCall(callId, { outcome: "ok" });
      }
    } finally {
      store.close();
    }
    const all = JSON.parse((await graph("mcp-log")).stdout) as {
      tool: string;
      clientKind: string;
      argsSha256: string;
      outcome: string;
    }[];
    expect(all.map((entry) => entry.tool)).toEqual([
      "context_get",
      "run_list",
      "context_get",
    ]);
    expect(all[0]).toMatchObject({
      clientKind: "cloud",
      argsSha256: "a".repeat(64),
      outcome: "ok",
    });
    const filtered = JSON.parse(
      (await graph("mcp-log", "--tool", "context_get", "--limit", "1")).stdout,
    );
    expect(filtered).toEqual([all[0]]);
    const bad = await graph("mcp-log", "--limit", "0");
    expect(bad.code).not.toBe(0);
    expect(bad.stderr).toContain("--limit must be a whole number");
  }, 120_000);

  it("refuses an unknown --allow-tool name before starting the MCP server", async () => {
    const { graph } = await project();
    await graph("init");
    const refused = await graph("mcp", "--allow-tool", "run_delete");
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain("--allow-tool does not know run_delete");
  }, 120_000);

  it("lists tool definition hashes with mcp-tools --hashes and refuses to start mcp when a pinned hash in --tool-hashes or mcp.toolHashes drifts", async () => {
    const { graph, root } = await project();
    await graph("init");
    const names = await graph("mcp-tools");
    expect(names.code).toBe(0);
    expect(JSON.parse(names.stdout)).toEqual(
      expect.arrayContaining(["context_get", "symbol_search"]),
    );
    const listed = await graph("mcp-tools", "--hashes");
    expect(listed.code).toBe(0);
    const hashes = JSON.parse(listed.stdout) as Record<string, string>;
    expect(hashes.context_get).toMatch(/^[a-f0-9]{64}$/);
    // Optional tools count only when allowed, as for mcp.
    expect(hashes.run_start).toBeUndefined();
    const allowed = JSON.parse(
      (await graph("mcp-tools", "--hashes", "--allow-tool", "run_start"))
        .stdout,
    ) as Record<string, string>;
    expect(allowed.run_start).toMatch(/^[a-f0-9]{64}$/);
    const union = JSON.parse(
      (await graph("mcp-tools", "--hashes", "--all-configurations")).stdout,
    ) as Record<string, string>;
    expect(union).toMatchObject(hashes);
    expect(union.run_start).toBe(allowed.run_start);
    expect(union.run_status).toMatch(/^[a-f0-9]{64}$/);
    const bare = await graph("mcp-tools", "--all-configurations");
    expect(bare.code).not.toBe(0);
    expect(bare.stderr).toContain("--all-configurations needs --hashes");
    const drifted = { ...hashes, context_get: "0".repeat(64) };
    const pins = path.join(root, "pins.json");
    await writeFile(pins, JSON.stringify(drifted));
    const refused = await graph("mcp", "--tool-hashes", pins);
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain("Refusing to start the MCP server");
    expect(refused.stderr).toContain("--tool-hashes; changed: context_get");
    const file = path.join(root, ".graph/project.json");
    const config = JSON.parse(await readFile(file, "utf8"));
    await writeFile(
      file,
      JSON.stringify({ ...config, mcp: { toolHashes: drifted } }),
    );
    const projectRefused = await graph("mcp");
    expect(projectRefused.code).not.toBe(0);
    expect(projectRefused.stderr).toContain(
      ".graph/project.json mcp.toolHashes; changed: context_get",
    );
  }, 120_000);

  // A run database this engine refuses to open must end the command, not
  // leave it running on the context engine's database worker.
  it("exits with the error when the engine cannot open its run database, instead of keeping the process alive", async () => {
    const newer = await project();
    await newer.graph("init");
    const runDatabase = async (root: string, data: string) => {
      const { projectId } = JSON.parse(
        await readFile(path.join(root, ".graph/project.json"), "utf8"),
      );
      const directory = path.join(data, "projects", projectId);
      await mkdir(directory, { recursive: true });
      return path.join(directory, "runs.sqlite");
    };
    // Left by a newer engine: this one refuses a downgrade.
    const db = new Database(await runDatabase(newer.root, newer.data));
    db.pragma("user_version = 6");
    db.close();
    const corrupt = await project();
    await corrupt.graph("init");
    await writeFile(
      await runDatabase(corrupt.root, corrupt.data),
      "not a database\n".repeat(512),
    );
    const cases: [Awaited<ReturnType<typeof project>>, string[], string][] = [
      [newer, ["runs"], "Run database is newer than this engine"],
      [
        newer,
        ["mcp", "--client", "local"],
        "Run database is newer than this engine",
      ],
      [
        newer,
        ["serve", "--port", "0"],
        "Run database is newer than this engine",
      ],
      [corrupt, ["runs"], "file is not a database"],
    ];
    const results = await Promise.all(
      cases.map(([{ graph }, args]) => settled(graph.start(...args))),
    );
    for (const [index, [, args, message]] of cases.entries())
      expect({ args, ...results[index] }).toMatchObject({
        args,
        exit: [1, null],
        stderr: expect.stringContaining(message),
      });
  }, 120_000);

  it("opens a new project's data directory from several commands at once", async () => {
    const { graph } = await project();
    await graph("init");
    // No command has opened the engine yet, so each one races to create
    // and switch the new run and context databases to WAL.
    const results = await Promise.all(
      Array.from({ length: 4 }, () => settled(graph.start("runs"))),
    );
    for (const result of results)
      expect({ ...result, stdout: result.stdout.trim() }).toMatchObject({
        exit: [0, null],
        stdout: "[]",
      });
  }, 120_000);

  // Windows has no catchable SIGINT for a child process to receive, and the
  // fake docker is a shell script.
  it.skipIf(process.platform === "win32")(
    "cancels a run on Ctrl-C, stopping its check container, and exits once it is cleaned up",
    async () => {
      const { data, planId, pidFile, log, startRun } =
        await checkProject("hung");
      const child = startRun(planId);
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const closed = once(child, "close");
      let pid: number | undefined;
      try {
        // Wait until the check has started; it never ends by itself.
        const deadline = Date.now() + 90_000;
        while (pid === undefined) {
          if (child.exitCode !== null || child.signalCode !== null)
            throw new Error(`run ended before its check started: ${stderr}`);
          if (Date.now() > deadline)
            throw new Error(`the check never started: ${stderr}`);
          pid = await readFile(pidFile, "utf8").then(
            (text) => Number(text.trim()),
            () => undefined,
          );
          if (pid === undefined)
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
        child.kill("SIGINT");
        const outcome = await settled(child);
        // The check's process group is killed before the command exits,
        // and the run is recorded as cancelled.
        expect({ exit: outcome.exit, checkRunning: alive(pid) }).toEqual({
          exit: [130, null],
          checkRunning: false,
        });
        expect(JSON.parse(outcome.stdout)).toMatchObject({
          status: "cancelled",
        });
        expect(stderr).toContain("Cancelling the run");
      } finally {
        child.kill("SIGKILL");
        await closed;
        if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
      }
      // Its container is killed and removed, and its verification view is
      // removed.
      const commands = await readFile(log, "utf8");
      expect(commands).toMatch(/^kill graph-check-/m);
      expect(commands).toMatch(/^rm -f graph-check-/m);
      expect(
        (await readdir(data, { recursive: true })).filter((entry) =>
          path.basename(entry).startsWith("verification-"),
        ),
      ).toEqual([]);
    },
    150_000,
  );

  // A run Ctrl-C stops once its publication has started may already have
  // committed, pushed or opened a pull request, so it needs reconciliation,
  // and the command keeps the exit code that asks a person for it.
  it.skipIf(process.platform === "win32")(
    "exits 2, not 130, when Ctrl-C stops a run whose publication had started",
    async () => {
      const { root, data, planId, startRun } = await checkProject(
        "passing",
        "commit",
      );
      // A plan that publishes needs a person's approval at a terminal first.
      await ownerApproves(root, data, [planId]);
      // A resolve hook gives the engine a publication that records it has
      // started, then waits until the run is cancelled, as a slow push does.
      const stubs = await mkdtemp(path.join(tmpdir(), "graph-cli-stub-"));
      directories.push(stubs);
      const publishing = path.join(stubs, "publishing");
      await writeFile(
        path.join(stubs, "publish.mjs"),
        [
          'import { writeFile } from "node:fs/promises";',
          "export async function publishRun(_root, _run, _config, _hash, signal) {",
          `  await writeFile(${JSON.stringify(publishing)}, "started\\n");`,
          "  await new Promise((_resolve, reject) => {",
          '    const stop = () => reject(new Error("Run cancelled during publication after its commit was created; reconcile the run branch before resuming"));',
          "    if (signal.aborted) stop();",
          '    else signal.addEventListener("abort", stop, { once: true });',
          "  });",
          "}",
          "",
        ].join("\n"),
      );
      const stubPublication = path.join(stubs, "register.mjs");
      await writeFile(
        stubPublication,
        [
          'import { registerHooks } from "node:module";',
          "registerHooks({",
          "  resolve(specifier, context, nextResolve) {",
          '    if (specifier === "./execution/publish.js" && context.parentURL?.endsWith("/src/service.ts"))',
          '      return { url: new URL("./publish.mjs", import.meta.url).href, shortCircuit: true };',
          "    return nextResolve(specifier, context);",
          "  },",
          "});",
          "",
        ].join("\n"),
      );
      const child = startRun(planId, [stubPublication]);
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const closed = once(child, "close");
      try {
        const deadline = Date.now() + 90_000;
        for (;;) {
          if (child.exitCode !== null || child.signalCode !== null)
            throw new Error(`run ended before publishing: ${stderr}`);
          if (Date.now() > deadline)
            throw new Error(`the run never reached publication: ${stderr}`);
          if (
            await stat(publishing).then(
              () => true,
              () => false,
            )
          )
            break;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
        child.kill("SIGINT");
        const outcome = await settled(child);
        expect(outcome.exit).toEqual([2, null]);
        expect(JSON.parse(outcome.stdout)).toMatchObject({
          status: "needs_reconciliation",
          error: expect.stringContaining("reconcile the run branch"),
        });
        expect(stderr).toContain("Cancelling the run");
      } finally {
        child.kill("SIGKILL");
        await closed;
      }
    },
    150_000,
  );

  // A closed terminal or a dropped SSH session sends SIGHUP, and nothing
  // the command writes afterwards can be read. Windows has no SIGHUP for a
  // child process to receive, and the fake docker is a shell script.
  it.skipIf(process.platform === "win32")(
    "cancels a run on SIGHUP, as when its terminal closes, stopping its check container although its output can no longer be written",
    async () => {
      const { data, planId, pidFile, log, graph, startRun } =
        await checkProject("hung");
      const child = startRun(planId);
      let stderr = "";
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const exited = once(child, "exit");
      let pid: number | undefined;
      try {
        pid = await until(
          child,
          "its check started",
          () => checkPid(pidFile),
          () => stderr,
        );
        // The terminal is gone: writing to it now fails.
        child.stdout.destroy();
        child.stderr.destroy();
        child.kill("SIGHUP");
        expect({
          exit: await exitOf(exited),
          checkRunning: alive(pid),
        }).toEqual({ exit: [130, null], checkRunning: false });
      } finally {
        child.kill("SIGKILL");
        if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
      }
      // Recorded as cancelled by this process, not recovered later as
      // needs_reconciliation, as a run whose owner died would be.
      const runs = await graph("runs");
      expect(JSON.parse(runs.stdout)).toEqual([
        expect.objectContaining({ status: "cancelled" }),
      ]);
      const commands = await readFile(log, "utf8");
      expect(commands).toMatch(/^kill graph-check-/m);
      expect(commands).toMatch(/^rm -f graph-check-/m);
      expect(
        (await readdir(data, { recursive: true })).filter((entry) =>
          path.basename(entry).startsWith("verification-"),
        ),
      ).toEqual([]);
    },
    150_000,
  );

  it.skipIf(process.platform === "win32")(
    "cancels decompose on SIGHUP during the planner call, as when its terminal closes, and removes the claimed file",
    async () => {
      const { root, planner, server, startDecompose } =
        await decomposeProject();
      planner.mode = "hold";
      const out = path.join(root, "steps.json");
      const arrived = once(server, "request");
      const child = startDecompose(out);
      let stderr = "";
      child.stdout.resume();
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const exited = once(child, "exit");
      try {
        await Promise.race([
          arrived,
          exited.then(() => {
            throw new Error(
              `decompose ended before the planner call: ${stderr}`,
            );
          }),
        ]);
        child.kill("SIGHUP");
        expect(await exitOf(exited)).toEqual([130, null]);
      } finally {
        child.kill("SIGKILL");
      }
      await expect(stat(out)).rejects.toMatchObject({ code: "ENOENT" });
      expect(stderr).toContain("Cancelling the decomposition");
    },
    120_000,
  );

  // The dashboard's runs are cancelled when serve stops. An API client is
  // following the run's event stream, which must not keep the server from
  // closing. Removing the check container takes 3 s here, and a second
  // Ctrl-C then must not end the process before the run has been stopped
  // and recorded.
  it.skipIf(process.platform === "win32")(
    "ends open event streams and keeps cancelling the runs the dashboard started when Ctrl-C is pressed again while serve stops, then exits",
    async () => {
      const { planId, pidFile, log, graph, start } = await checkProject(
        "hung",
        "none",
        { slowRemove: true },
      );
      const child = start("serve", "--port", "0");
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const output = () => stdout + stderr;
      const exited = once(child, "exit");
      let pid: number | undefined;
      try {
        const [, address, token] = await until(
          child,
          "the dashboard listened",
          () =>
            /^(http:\/\/\S+)\/#token=([0-9a-f]+)$/m.exec(stdout) ?? undefined,
          output,
        );
        const response = await fetch(`${address}/api/runs`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ planId }),
        });
        expect(response.status).toBe(200);
        const run = (await response.json()) as { id: string };
        pid = await until(
          child,
          "its check started",
          () => checkPid(pidFile),
          output,
        );
        // The run has recorded events by now, so the stream answers at once.
        const events = await fetch(`${address}/api/runs/${run.id}/events`, {
          headers: { authorization: `Bearer ${token}` },
        });
        expect(events.status).toBe(200);
        const reader = events.body!.getReader();
        const stream = (async () => {
          for (;;) if ((await reader.read()).done) return "ended";
        })().catch((error: unknown) => `failed: ${String(error)}`);
        child.kill("SIGINT");
        await until(
          child,
          "the check container was being removed",
          () => removing(log),
          output,
        );
        child.kill("SIGINT");
        expect({
          exit: await exitOf(exited),
          checkRunning: alive(pid),
        }).toEqual({ exit: [0, null], checkRunning: false });
        expect(await stream).toBe("ended");
      } finally {
        child.kill("SIGKILL");
        if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
      }
      expect(stderr.match(/Stopping the dashboard/g)).toHaveLength(1);
      const runs = await graph("runs");
      expect(JSON.parse(runs.stdout)).toEqual([
        expect.objectContaining({ status: "cancelled" }),
      ]);
    },
    150_000,
  );

  // An MCP client's runs are cancelled when the server stops, here on
  // SIGHUP, as when the terminal that started it closes; the same signal
  // arriving again while that cleanup is going on must not cut it short.
  it.skipIf(process.platform === "win32")(
    "stops the MCP server on SIGHUP and keeps cancelling the runs it started when the signal arrives again during cleanup",
    async () => {
      const { root, data, planId, pidFile, log, graph, start } =
        await checkProject("hung", "none", { slowRemove: true });
      // A run an MCP client starts needs a person's stored approval, which
      // takes a person at a terminal: here, the command handler with one.
      await ownerApproves(root, data, [planId]);
      const child = start("mcp", "--client", "local", "--allow-run");
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const output = () => stdout + stderr;
      const exited = once(child, "exit");
      // Newline-delimited JSON-RPC, as an MCP client speaks it over stdio.
      const send = (message: Record<string, unknown>) =>
        child.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
        );
      const reply = (id: number) =>
        until(
          child,
          `the reply to request ${id}`,
          () =>
            stdout
              .split("\n")
              .filter((line) => line.trim())
              .map((line) => JSON.parse(line) as { id?: number })
              .find((message) => message.id === id) as
              { result?: { isError?: boolean } } | undefined,
          output,
        );
      let pid: number | undefined;
      try {
        send({
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "cli-test", version: "0.0.0" },
          },
        });
        await reply(1);
        send({ method: "notifications/initialized" });
        send({
          id: 2,
          method: "tools/call",
          params: { name: "run_start", arguments: { planId } },
        });
        expect((await reply(2)).result?.isError).toBeFalsy();
        pid = await until(
          child,
          "its check started",
          () => checkPid(pidFile),
          output,
        );
        child.kill("SIGHUP");
        await until(
          child,
          "the check container was being removed",
          () => removing(log),
          output,
        );
        child.kill("SIGHUP");
        expect({
          exit: await exitOf(exited),
          checkRunning: alive(pid),
        }).toEqual({ exit: [0, null], checkRunning: false });
      } finally {
        child.kill("SIGKILL");
        if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
      }
      expect(stderr.match(/Stopping the MCP server/g)).toHaveLength(1);
      const runs = await graph("runs");
      expect(JSON.parse(runs.stdout)).toEqual([
        expect.objectContaining({ status: "cancelled" }),
      ]);
    },
    150_000,
  );

  it("refuses a watch --keep-snapshots value that is not a whole number of 0 or more", async () => {
    const { graph } = await project();
    await graph("init");
    const refused = await graph("watch", "--keep-snapshots", "-1");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("--keep-snapshots must be a whole number");
  });

  it("refuses a watch --keep-snapshots-grace-minutes value that is not a whole number of 0 or more", async () => {
    const { graph } = await project();
    await graph("init");
    const refused = await graph(
      "watch",
      "--keep-snapshots-grace-minutes",
      "-1",
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      "--keep-snapshots-grace-minutes must be a whole number",
    );
  });

  it("snapshots-prune --apply --vacuum reclaims even when nothing was removed", async () => {
    const { graph } = await project();
    await graph("init");
    await graph("index");
    const plain = await graph("snapshots-prune", "--apply");
    expect(JSON.parse(plain.stdout).vacuum.attempted).toBe(false);
    const forced = await graph("snapshots-prune", "--apply", "--vacuum");
    expect(forced.code).toBe(0);
    const out = JSON.parse(forced.stdout);
    expect(out.removed).toEqual([]);
    expect(out.vacuum.attempted).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "stops watch on SIGHUP, as when its terminal closes, closing its engine before it exits",
    async () => {
      const { graph } = await project();
      await graph("init");
      const child = graph.start("watch", "--interval", "1000");
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => (stdout += chunk));
      child.stderr.on("data", (chunk) => (stderr += chunk));
      const exited = once(child, "exit");
      try {
        await until(
          child,
          "it indexed the project",
          () => (stdout.includes("}") ? true : undefined),
          () => stdout + stderr,
        );
        child.kill("SIGHUP");
        expect(await exitOf(exited)).toEqual([0, null]);
      } finally {
        child.kill("SIGKILL");
      }
      expect(stderr).toContain("Stopping the watch");
    },
    120_000,
  );

  it("narrows the configured tester's test-file globs with tester --writes, and refuses --writes when no tester is set", async () => {
    const { root, graph } = await project();
    await graph("init");
    const refused = await graph("tester", "--writes", "tests/unit/**");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      "No tester is set; give its provider ID: graph-engine tester <providerId> --writes",
    );
    await graph(
      "provider-add",
      "qwen",
      "local",
      "fixture",
      "--endpoint",
      "http://127.0.0.1:1/v1",
    );
    expect((await graph("tester", "qwen")).code).toBe(0);
    const narrowed = await graph("tester", "--writes", "tests/unit/**");
    expect(narrowed.code).toBe(0);
    const tester = { providerId: "qwen", writes: ["tests/unit/**"] };
    expect(JSON.parse(narrowed.stdout)).toEqual({ tester });
    expect(
      JSON.parse(await readFile(path.join(root, ".graph/project.json"), "utf8"))
        .tester,
    ).toEqual(tester);
  }, 120_000);

  it("refuses tester --writes that took a provider ID written after it as a glob, keeping the configured tester", async () => {
    const { root, graph } = await project();
    await graph("init");
    for (const id of ["qwen", "laya"])
      await graph(
        "provider-add",
        id,
        "local",
        "fixture",
        "--endpoint",
        "http://127.0.0.1:1/v1",
      );
    expect((await graph("tester", "qwen")).code).toBe(0);
    const refused = await graph("tester", "--writes", "src/**", "laya");
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      "put the provider ID before --writes: graph-engine tester laya --writes <glob...>",
    );
    expect(
      JSON.parse(await readFile(path.join(root, ".graph/project.json"), "utf8"))
        .tester,
    ).toEqual({ providerId: "qwen" });
  }, 120_000);

  it("says to run init or pass -C when there is no project, and init still creates one", async () => {
    const { root, graph } = await project();
    const missing = await graph("tester");
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain(
      `No Agile Graph project at ${root}: run graph-engine init there, or pass -C <project root> before the command`,
    );
    expect(missing.stderr).not.toContain("ENOENT");
    expect((await graph("init")).code).toBe(0);
    expect((await graph("tester")).code).toBe(0);
  }, 120_000);

  it("describes every command and option in --help", async () => {
    const { graph } = await project();
    // A preload replaces parseAsync, so the CLI builds its whole command tree
    // and prints whatever lacks help text instead of running a command.
    const stubs = await mkdtemp(path.join(tmpdir(), "graph-cli-help-"));
    directories.push(stubs);
    const commander = pathToFileURL(
      createRequire(import.meta.url).resolve("commander"),
    ).href;
    const preload = path.join(stubs, "walk-help.mjs");
    await writeFile(
      preload,
      [
        `import { Command } from ${JSON.stringify(commander)};`,
        "Command.prototype.parseAsync = async function () {",
        "  const missing = [];",
        "  const walk = (command, name) => {",
        "    if (name && !command.description()) missing.push(name);",
        "    for (const option of command.options)",
        "      if (!option.description) missing.push(`${name || 'graph-engine'} ${option.flags}`);",
        "    for (const child of command.commands) walk(child, child.name());",
        "  };",
        "  walk(this, '');",
        "  process.stdout.write(JSON.stringify(missing));",
        "  process.exit(0);",
        "};",
        "",
      ].join("\n"),
    );
    const child = graph.startPreloaded([preload], "--help");
    let stdout = "";
    child.stdout?.on("data", (chunk) => (stdout += String(chunk)));
    const [code] = await once(child, "exit");
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual([]);
  }, 120_000);

  it("says there is no such project directory when init gets a missing -C, and creates none", async () => {
    const { root, graph } = await project();
    const missing = path.join(root, "projcet");
    const result = await graph("-C", missing, "init");
    expect(result.code).toBe(1);
    expect(result.stderr).toContain(`No such project directory: ${missing}`);
    expect(result.stderr).not.toContain("ENOENT");
    await expect(stat(missing)).rejects.toMatchObject({ code: "ENOENT" });
  }, 120_000);

  it("names the zero-price fix for an unpriced local worker under a cost cap, when it is set up and at planning", async () => {
    const { root, graph } = await project();
    await graph("init");
    // The checked-in project policy caps spending at 0.
    const file = path.join(root, ".graph/project.json");
    const config = JSON.parse(await readFile(file, "utf8"));
    config.policy.maxCostUsd = 0;
    await writeFile(file, JSON.stringify(config));
    const endpoint = ["--endpoint", "http://127.0.0.1:1/v1"];
    const fix =
      "graph-engine provider-add qwen local fixture --input-cost 0 --output-cost 0";
    const added = await graph(
      "provider-add",
      "qwen",
      "local",
      "fixture",
      ...endpoint,
    );
    expect(added.code).toBe(0);
    expect(added.stderr).toContain(fix);
    expect((await graph("provider-enable", "qwen")).stderr).toContain(fix);
    expect((await graph("reviewer", "qwen")).stderr).toContain(fix);
    expect((await graph("tester", "qwen")).stderr).toContain(fix);
    const planArgs = [
      "plan",
      "Fix addition",
      "--accept",
      "The addition test passes",
      "--provider",
      "qwen",
    ];
    const refused = await graph(...planArgs);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      "This provider cannot support the configured cost budget",
    );
    expect(refused.stderr).toContain(fix);
    expect(refused.stderr).not.toContain("metered API worker");

    // Following the advice makes the worker usable under the cap.
    const priced = await graph(
      "provider-add",
      "qwen",
      "local",
      "fixture",
      ...endpoint,
      "--input-cost",
      "0",
      "--output-cost",
      "0",
    );
    expect(priced.code).toBe(0);
    expect(priced.stderr).not.toContain("--input-cost");
    expect((await graph(...planArgs)).code).toBe(0);
  }, 120_000);

  it("tells an installed agent under a cost cap that recorded prices cannot admit it, when it is set up and at planning", async () => {
    const { root, graph } = await project();
    await graph("init");
    // A policy that permits installed agents, still capped at 0 as the
    // checked-in project is.
    const file = path.join(root, ".graph/project.json");
    const config = JSON.parse(await readFile(file, "utf8"));
    config.policy.inference = "allowlisted";
    config.policy.network = "allowlisted";
    config.policy.maxCostUsd = 0;
    await writeFile(file, JSON.stringify(config));
    const refusal =
      "an installed claude agent reports no cost the engine can enforce, so it cannot run under a numeric policy.maxCostUsd whatever prices are recorded for it. Use an openai, anthropic, chat or local worker";
    // Recording prices is not the fix, so the advice never asks for them.
    const added = await graph(
      "provider-add",
      "sub",
      "claude",
      "fixture",
      "--input-cost",
      "3",
      "--output-cost",
      "15",
      "--enable",
    );
    expect(added.code).toBe(0);
    expect(added.stderr).toContain(refusal);
    expect(added.stderr).not.toContain("configure pricing");
    expect((await graph("tester", "sub")).stderr).toContain(refusal);
    const refused = await graph(
      "plan",
      "Fix addition",
      "--accept",
      "The addition test passes",
      "--provider",
      "sub",
    );
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain(
      `sub: This provider cannot support the configured cost budget: ${refusal}`,
    );
    expect(refused.stderr).not.toContain("configure pricing");
  }, 120_000);

  it("warns when the reviewer is set to an installed agent, which cannot review, instead of only when a run starts", async () => {
    const { root, graph } = await project();
    await graph("init");
    // A policy that permits installed agents, with no cost cap (the init
    // default), so no cost warning is given in place of this one.
    const file = path.join(root, ".graph/project.json");
    const config = JSON.parse(await readFile(file, "utf8"));
    config.policy.inference = "allowlisted";
    config.policy.network = "allowlisted";
    expect(config.policy.maxCostUsd).toBeNull();
    await writeFile(file, JSON.stringify(config));
    expect(
      (await graph("provider-add", "sub", "claude", "fixture", "--enable"))
        .code,
    ).toBe(0);
    const warning = "installed agents cannot review yet";
    const installed = await graph("reviewer", "sub");
    expect(installed.code).toBe(0);
    expect(installed.stderr).toContain(
      `Runs cannot use sub as their reviewer: it is an installed claude agent, and ${warning}`,
    );
    expect(JSON.parse(installed.stdout)).toEqual({
      review: { providerId: "sub" },
    });
    // An API or local reviewer is not warned about.
    await graph(
      "provider-add",
      "qwen",
      "local",
      "fixture",
      "--endpoint",
      "http://127.0.0.1:1/v1",
    );
    const local = await graph("reviewer", "qwen");
    expect(local.code).toBe(0);
    expect(local.stderr).not.toContain(warning);
  }, 120_000);

  it("sets the security auditor and its threat model without turning on the review gate", async () => {
    const { root, graph } = await project();
    await graph("init");
    await graph(
      "provider-add",
      "qwen",
      "local",
      "fixture",
      "--endpoint",
      "http://127.0.0.1:1/v1",
    );
    const set = await graph("auditor", "qwen");
    expect(set.code).toBe(0);
    expect(JSON.parse(set.stdout)).toEqual({ audit: { providerId: "qwen" } });
    const modelled = await graph(
      "auditor",
      "--threat-model",
      "docs/threat-model.md",
    );
    expect(JSON.parse(modelled.stdout)).toEqual({
      audit: { providerId: "qwen", threatModel: "docs/threat-model.md" },
    });
    const config = JSON.parse(
      await readFile(path.join(root, ".graph/project.json"), "utf8"),
    );
    expect(config.audit).toEqual({
      providerId: "qwen",
      threatModel: "docs/threat-model.md",
    });
    expect(config.review).toBeUndefined();
    // A threat model outside the repository is refused.
    expect(
      (await graph("auditor", "--threat-model", "../outside.md")).code,
    ).not.toBe(0);
    const cleared = await graph("auditor", "--clear");
    expect(JSON.parse(cleared.stdout)).toEqual({ audit: null });
  }, 120_000);

  it("shows everything plan-approve's approval covers, including each step's effort", async () => {
    const { graph } = await project();
    await graph("init");
    await graph(
      "provider-add",
      "qwen",
      "local",
      "fixture",
      "--endpoint",
      "http://127.0.0.1:1/v1",
      "--efforts",
      "low,high",
    );
    // Outside the project, so the steps file is not bound as source.
    const outside = await mkdtemp(path.join(tmpdir(), "graph-cli-steps-"));
    directories.push(outside);
    const steps = path.join(outside, "steps.json");
    await writeFile(
      steps,
      JSON.stringify([
        {
          id: "test",
          kind: "worker",
          objective: "Test addition",
          dependsOn: [],
          providerId: "qwen",
        },
        {
          id: "fix",
          kind: "worker",
          objective: "Fix addition",
          dependsOn: ["test"],
          providerId: "qwen",
          effort: "high",
        },
      ]),
    );
    const plan = await graph(
      "plan",
      "Fix addition",
      "--accept",
      "The tests pass",
      "--steps",
      steps,
    );
    expect(plan.code).toBe(0);
    const planId = JSON.parse(plan.stdout).id;
    const shown = await graph("plan-approve", planId);
    expect(shown.code).toBe(0);
    const output = JSON.parse(shown.stdout);
    expect(output.steps).toEqual([
      expect.objectContaining({ id: "test", providerId: "qwen", effort: null }),
      expect.objectContaining({
        id: "fix",
        providerId: "qwen",
        effort: "high",
      }),
    ]);
    expect(output).toHaveProperty("routing");
    // The plan alone, with the content hash an approval binds, for tools
    // that bind to it, and the command that approves exactly that content.
    // Approval state is plan-status's to report, not part of the plan shown.
    expect(output.planSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(output.next).toBe(
      `Review the plan above, then approve exactly this content with graph-engine plan-approve ${planId} --yes --expect ${output.planSha256}; graph-engine plan-status ${planId} shows whether it is approved`,
    );
    for (const state of ["approved", "approval", "approvalMatchesPlan"])
      expect(output).not.toHaveProperty(state);
  }, 120_000);

  it("shows acceptance-criteria coverage in plan-approve when steps name the criteria they cover", async () => {
    const { graph } = await project();
    await graph("init");
    await graph(
      "provider-add",
      "qwen",
      "local",
      "fixture",
      "--endpoint",
      "http://127.0.0.1:1/v1",
    );
    const outside = await mkdtemp(path.join(tmpdir(), "graph-cli-steps-"));
    directories.push(outside);
    const write = async (name: string, steps: object[]) => {
      const file = path.join(outside, name);
      await writeFile(file, JSON.stringify(steps));
      return file;
    };
    const worker = (id: string, extra: object = {}) => ({
      id,
      kind: "worker",
      objective: `Do ${id}`,
      dependsOn: [],
      providerId: "qwen",
      ...extra,
    });
    const shown = async (stepsFile: string) => {
      const plan = await graph(
        "plan",
        "Add invoices",
        "--accept",
        "AC1: Invoices are listed",
        "AC2: Anonymous requests are refused",
        "--steps",
        stepsFile,
      );
      expect(plan.code).toBe(0);
      const approve = await graph("plan-approve", JSON.parse(plan.stdout).id);
      expect(approve.code).toBe(0);
      return JSON.parse(approve.stdout);
    };
    const covered = await shown(
      await write("covered.json", [
        worker("list", { covers: ["AC1", "AC7"] }),
        worker("docs"),
      ]),
    );
    expect(covered.steps).toEqual([
      expect.objectContaining({ id: "list", covers: ["AC1", "AC7"] }),
      expect.objectContaining({ id: "docs", covers: null }),
    ]);
    expect(covered.coverage).toEqual({ uncovered: ["AC2"], unknown: ["AC7"] });
    // No step names any criterion: no coverage to show, not "all uncovered".
    const plain = await shown(await write("plain.json", [worker("all")]));
    expect(plain).not.toHaveProperty("coverage");

    // converge needs a run that exists.
    const converge = await graph("converge", "no-such-run");
    expect(converge.code).toBe(1);
  }, 120_000);

  it("approves several plans only with --expect giving each plan's current planSha256, and none when one is missing or differs", async () => {
    const { root, data, graph } = await project();
    await graph("init");
    await graph(
      "provider-add",
      "qwen",
      "local",
      "fixture",
      "--endpoint",
      "http://127.0.0.1:1/v1",
    );
    const planned = async (objective: string) => {
      const plan = await graph(
        "plan",
        objective,
        "--accept",
        "The tests pass",
        "--provider",
        "qwen",
      );
      expect(plan.code).toBe(0);
      return JSON.parse(plan.stdout).id as string;
    };
    const first = await planned("Fix addition");
    const second = await planned("Fix subtraction");
    const approvedCount = async () =>
      (
        JSON.parse((await graph("plan-status", first, second)).stdout) as {
          approved: boolean;
        }[]
      ).filter((status) => status.approved).length;
    const shown = await graph("plan-approve", first, second);
    expect(shown.code).toBe(0);
    const listed = JSON.parse(shown.stdout) as { planSha256: string }[];
    const hashes = listed.map((plan) => plan.planSha256);
    const next = `Review the plans above, then approve exactly this content with graph-engine plan-approve ${first} ${second} --yes --expect ${hashes.join(",")}; graph-engine plan-status ${first} ${second} shows whether they are approved`;
    expect(listed).toEqual([
      expect.objectContaining({ planId: first, next }),
      expect.objectContaining({ planId: second, next }),
    ]);
    for (const plan of listed) expect(plan).not.toHaveProperty("approved");
    // An unknown plan is named, and nothing is shown or approved.
    const unknown = await graph("plan-approve", first, "no-such-plan");
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain(
      "Plan no-such-plan does not exist in this project",
    );
    // Without --expect, nothing is approved and the current hashes are listed.
    const bare = await graph("plan-approve", first, second, "--yes");
    expect(bare.code).toBe(1);
    expect(bare.stderr).toContain(
      "Approving several plans at once needs --expect with each plan's current planSha256",
    );
    expect(bare.stderr).toContain(hashes.join(","));
    expect(await approvedCount()).toBe(0);
    // One wrong hash approves neither plan.
    const wrong = await graph(
      "plan-approve",
      first,
      second,
      "--yes",
      "--expect",
      `${hashes[0]},${"0".repeat(64)}`,
    );
    expect(wrong.code).toBe(1);
    expect(wrong.stderr).toContain(
      `Plan ${second} does not match the planSha256 --expect gives, so nothing was approved`,
    );
    expect(wrong.stderr).toContain(hashes.join(","));
    expect(await approvedCount()).toBe(0);
    // So do too few hashes, a repeated plan, and a wrong hash for one plan.
    for (const args of [
      [first, second, "--yes", "--expect", hashes[0]!],
      [first, first, "--yes", "--expect", `${hashes[0]},${hashes[0]}`],
      [first, "--yes", "--expect", hashes[1]!],
    ]) {
      const refused = await graph("plan-approve", ...args);
      expect(refused.code).toBe(1);
    }
    expect(await approvedCount()).toBe(0);
    // With every hash right, the command line still approves nothing
    // without a person at a terminal.
    const piped = await graph(
      "plan-approve",
      first,
      second,
      "--yes",
      "--expect",
      hashes.join(","),
    );
    expect(piped.code).toBe(1);
    expect(piped.stderr).toContain("needs the project's owner at a terminal");
    expect(await approvedCount()).toBe(0);
    // Each plan's current hash, in the order named, approves both at once
    // for a person at a terminal (the command handler, with one injected).
    const approved = await ownerApproves(root, data, [first, second], hashes);
    expect(approved).toEqual([
      expect.objectContaining({
        planId: first,
        planSha256: hashes[0],
        approvedVia: "owner-gate",
      }),
      expect.objectContaining({
        planId: second,
        planSha256: hashes[1],
        approvedVia: "owner-gate",
      }),
    ]);
    expect(await approvedCount()).toBe(2);
  }, 120_000);

  // The fake docker is a shell script, which Windows cannot run.
  it.skipIf(process.platform === "win32")(
    "refuses graph-engine run of a plan that publishes until a person has approved it, recording nothing, and runs it once approved at a terminal",
    async () => {
      const { root, data, planId, graph, startRun } = await checkProject(
        "passing",
        "commit",
      );
      const refused = await settled(startRun(planId), 60_000);
      expect(refused.exit).toEqual([1, null]);
      expect(refused.stderr).toContain(
        `a person must approve it first with graph-engine plan-approve ${planId} --yes, at a terminal`,
      );
      expect(refused.stderr).toContain("Nothing was run");
      expect(refused.stdout).toBe("");
      expect(JSON.parse((await graph("runs")).stdout)).toEqual([]);
      expect(
        JSON.parse((await graph("plan-status", planId)).stdout),
      ).toMatchObject({ approved: false, approval: null });
      const [approval] = await ownerApproves(root, data, [planId]);
      expect(approval).toMatchObject({ planId, approvedVia: "owner-gate" });
      const started = await settled(startRun(planId), 120_000);
      // The message carries the run's own output, so a platform-specific
      // failure explains itself in the test report.
      expect(
        started.exit,
        `${started.stderr.slice(-1500)}\n${started.stdout.slice(-1500)}`,
      ).toEqual([0, null]);
      expect(JSON.parse(started.stdout).status).toBe("succeeded");
    },
    240_000,
  );

  // Both transports remain open and silent. An input read fails immediately,
  // and the deadline also catches any prompt waiting on an unguarded path.
  it.skipIf(process.platform === "win32").each(["pipe", "terminal"] as const)(
    "finishes graph-engine run without reading owner input from an open %s",
    async (transport) => {
      const { root, data, planId, graph, startRun, startTerminalRun } =
        await checkProject("passing", "commit");
      const preload = [
        fileURLToPath(
          new URL("./fixtures/forbid-run-input.mjs", import.meta.url),
        ),
      ];
      const run = () =>
        transport === "pipe"
          ? startRun(planId, preload)
          : startTerminalRun(planId, preload);
      const refused = await settled(run(), 20_000);
      expect(refused.stderr).toContain(`input guard: ${transport}`);
      expect(refused.exit, refused.stderr).toEqual([1, null]);
      expect(refused.stderr).toContain("Nothing was run");
      expect(JSON.parse((await graph("runs")).stdout)).toEqual([]);
      expect(
        JSON.parse((await graph("plan-status", planId)).stdout),
      ).toMatchObject({
        approved: false,
        approval: null,
      });
      // This helper injects the terminal in-process and closes both databases
      // before returning; it opens no terminal and starts no child process.
      await ownerApproves(root, data, [planId]);
      const started = await settled(run(), 20_000);
      expect(started.stderr).toContain(`input guard: ${transport}`);
      expect(started.exit, `${started.stderr}\n${started.stdout}`).toEqual([
        0,
        null,
      ]);
      expect(JSON.parse(started.stdout)).toMatchObject({
        status: "succeeded",
        commit: expect.stringMatching(/^[a-f0-9]{40}$/),
      });
    },
    120_000,
  );

  it("warns, without refusing, when a new policy stops requiring plan approval", async () => {
    const { root, graph } = await project();
    await graph("init");
    const file = path.join(root, ".graph/project.json");
    const { requirePlanApproval: _absent, ...policy } = JSON.parse(
      await readFile(file, "utf8"),
    ).policy;
    // Reviewed policy files kept outside the project.
    const outside = await mkdtemp(path.join(tmpdir(), "graph-cli-policy-"));
    directories.push(outside);
    let files = 0;
    const replace = async (value: Record<string, unknown>) => {
      const reviewed = path.join(outside, `policy-${files++}.json`);
      await writeFile(reviewed, JSON.stringify(value));
      return graph("policy", "--file", reviewed);
    };
    const warning =
      "warning: the new policy no longer sets requirePlanApproval to true, so plan approval will no longer be enforced";
    const on = await replace({ ...policy, requirePlanApproval: true });
    expect(on.code).toBe(0);
    expect(on.stderr).not.toContain(warning);
    // Turning it off is applied, and said plainly.
    const off = await replace({ ...policy, requirePlanApproval: false });
    expect(off.code).toBe(0);
    expect(off.stderr).toContain(warning);
    expect(JSON.parse(off.stdout).requirePlanApproval).toBe(false);
    // So is dropping the key.
    await replace({ ...policy, requirePlanApproval: true });
    const dropped = await replace(policy);
    expect(dropped.code).toBe(0);
    expect(dropped.stderr).toContain(warning);
    expect(JSON.parse(await readFile(file, "utf8")).policy).not.toHaveProperty(
      "requirePlanApproval",
    );
    // A policy that never required approval says nothing about it.
    const unchanged = await replace({ ...policy, maxTurns: 13 });
    expect(unchanged.code).toBe(0);
    expect(unchanged.stderr).not.toContain(warning);
  }, 120_000);

  // The fake docker is a shell script, which Windows cannot run.
  it.skipIf(process.platform === "win32")(
    "refuses graph-engine run of a plan that does not publish until plan-approve --yes when the project requires plan approval, and the run records that approval as made by a person at a terminal",
    async () => {
      const { root, data, planId, graph, startRun } = await checkProject(
        "passing",
        "none",
        { requirePlanApproval: true },
      );
      const { projectId } = JSON.parse(
        await readFile(path.join(root, ".graph/project.json"), "utf8"),
      );
      // Every row of the run database a plan's status could touch.
      const rows = () => {
        const db = new Database(
          path.join(data, "projects", projectId, "runs.sqlite"),
          { readonly: true },
        );
        try {
          return ["plans", "plan_approvals", "runs", "run_events"].map(
            (table) => db.prepare(`SELECT * FROM ${table}`).all(),
          );
        } finally {
          db.close();
        }
      };
      const refused = await settled(startRun(planId), 60_000);
      expect(refused.exit).toEqual([1, null]);
      expect(refused.stderr).toContain(
        `A person reviews it with graph-engine plan-approve ${planId} and approves it with graph-engine plan-approve ${planId} --yes; graph-engine run does not count as approval here`,
      );
      // plan-status reports the plan unapproved and changes no run data.
      const stored = rows();
      const unapproved = await graph("plan-status", planId);
      expect(unapproved.code).toBe(0);
      const before = JSON.parse(unapproved.stdout);
      expect(before).toEqual({
        planId,
        planSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        approved: false,
        approval: null,
        approvalMatchesPlan: false,
      });
      expect(rows()).toEqual(stored);
      const shown = JSON.parse((await graph("plan-approve", planId)).stdout);
      expect(shown).toMatchObject({ planId, planSha256: before.planSha256 });
      expect(shown).not.toHaveProperty("approved");
      // Approved as its hint says, bound to the content just reviewed, and
      // by a person at a terminal: the command line refuses without one.
      const piped = await graph(
        "plan-approve",
        planId,
        "--yes",
        "--expect",
        shown.planSha256,
      );
      expect(piped.code).toBe(1);
      expect(piped.stderr).toContain("needs the project's owner at a terminal");
      expect(rows()).toEqual(stored);
      const [approval] = await ownerApproves(
        root,
        data,
        [planId],
        [shown.planSha256],
      );
      expect(approval).toMatchObject({
        planId,
        planSha256: before.planSha256,
        approvedVia: "owner-gate",
      });
      const approvedRows = rows();
      const status = await graph("plan-status", planId);
      expect(JSON.parse(status.stdout)).toEqual({
        planId,
        planSha256: before.planSha256,
        approved: true,
        approval: {
          planId,
          approvedAt: approval.approvedAt,
          planSha256: before.planSha256,
          approvedVia: "owner-gate",
        },
        approvalMatchesPlan: true,
      });
      expect(rows()).toEqual(approvedRows);
      const started = await settled(startRun(planId), 120_000);
      expect(started.exit).toEqual([0, null]);
      const run = JSON.parse(started.stdout);
      expect(run.status).toBe("succeeded");
      // The run's receipt names the approval it started under.
      const receipt = JSON.parse((await graph("run-receipt", run.id)).stdout);
      expect(
        (receipt.events as { type: string; data: unknown }[])
          .filter((event) => event.type === "plan.approval_used")
          .map((event) => event.data),
      ).toEqual([
        {
          planSha256: before.planSha256,
          approvedAt: approval.approvedAt,
          approvedVia: "owner-gate",
        },
      ]);
      // No provenance statement until a person accepts the result.
      const pending = await graph("run-provenance", run.id);
      expect(pending.code).not.toBe(0);
      expect(pending.stderr).toContain("only for a run a person accepted");
      expect((await graph("accept", run.id)).code).toBe(0);
      const statement = JSON.parse(
        (await graph("run-provenance", run.id)).stdout,
      );
      expect(statement).toMatchObject({
        _type: "https://in-toto.io/Statement/v1",
        predicateType:
          "https://github.com/MILTONADINA/agile-graph/provenance/run/v1",
        subject: [
          {
            name: "graph-engineering+workspace-snapshot",
            digest: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
          },
        ],
        predicate: {
          runId: run.id,
          planSha256: before.planSha256,
          approval: {
            planSha256: before.planSha256,
            matchesPlan: true,
            approvedVia: "owner-gate",
          },
          signed: false,
        },
      });
      // The statement written at acceptance is the one the command builds.
      expect(
        JSON.parse(
          await readFile(
            path.join(
              data,
              "projects",
              projectId,
              "provenance",
              `${run.id}.intoto.json`,
            ),
            "utf8",
          ),
        ),
      ).toEqual(statement);
      const out = path.join(root, "provenance-out.json");
      expect((await graph("run-provenance", run.id, "--out", out)).code).toBe(
        0,
      );
      expect(JSON.parse(await readFile(out, "utf8"))).toEqual(statement);
      // The command reads the statement stored at acceptance rather than
      // recomputing it from the current policy and providers.
      const storedPath = path.join(
        data,
        "projects",
        projectId,
        "provenance",
        `${run.id}.intoto.json`,
      );
      const tampered = {
        ...statement,
        predicate: {
          ...statement.predicate,
          decisionMode: "promoted",
          timestamps: {
            ...statement.predicate.timestamps,
            acceptedAt: "2001-01-01T00:00:00.000Z",
          },
        },
      };
      await writeFile(storedPath, JSON.stringify(tampered));
      expect(
        JSON.parse((await graph("run-provenance", run.id)).stdout),
      ).toEqual(tampered);
      await rm(storedPath);
      expect(
        JSON.parse((await graph("run-provenance", run.id)).stdout),
      ).toEqual(statement);
    },
    300_000,
  );

  it("names memory-accept as how a person accepts a cited knowledge finding", async () => {
    const { graph } = await project();
    const help = await graph("knowledge-cite", "--help");
    expect(help.code).toBe(0);
    const text = help.stdout.replace(/\s+/g, " ");
    expect(text).toContain(
      "a person accepts it with graph-engine memory-accept <id>",
    );
    expect(text).not.toContain("memory review");
  }, 120_000);
});

describe("planning warnings", () => {
  it("estimates the model calls a plan's roles need", async () => {
    const { likelyWorkerTurns } = await import("../src/planning.js");
    const step = { kind: "worker" as const };
    expect(
      likelyWorkerTurns(
        { steps: [step, step] as never },
        { reviewer: true, maxAttempts: 3 },
      ),
    ).toBe(2 * 3 + 1 + 2 * (1 + 3) + 2 * 3);
    expect(
      likelyWorkerTurns(
        { steps: [step] as never },
        {
          reviewer: false,
          maxAttempts: 1,
        },
      ),
    ).toBe(3);
  });
});

// A committed project and a stand-in for Docker whose scanner containers
// never end, like a scan that runs for its full 30 minutes. It records the
// container's process ID and every other docker command it is given. The
// command's temporary directory is one this test can inspect. `run`, when
// given, replaces what a scanner container does: shell lines with the
// container's /out directory in $out.
async function scannerProject(run?: string[]) {
  const { root, graph } = await project();
  await graph("init");
  const projectFile = path.join(root, ".graph/project.json");
  const config = JSON.parse(await readFile(projectFile, "utf8"));
  // Only security-db-update needs the database host.
  config.policy.network = "allowlisted";
  config.policy.allowedHosts = ["osv-vulnerabilities.storage.googleapis.com"];
  await writeFile(projectFile, `${JSON.stringify(config, null, 2)}\n`);
  await writeFile(path.join(root, "index.js"), "module.exports = 1;\n");
  await writeFile(path.join(root, "package-lock.json"), "{}\n");
  await checked("git", ["add", "."], { cwd: root });
  await checked(
    "git",
    [
      "-c",
      "user.name=Graph Test",
      "-c",
      "user.email=test@example.invalid",
      "commit",
      "-qm",
      "test: fixture",
    ],
    { cwd: root },
  );
  const bin = await mkdtemp(path.join(tmpdir(), "graph-cli-bin-"));
  const temp = await mkdtemp(path.join(tmpdir(), "graph-cli-tmp-"));
  directories.push(bin, temp);
  const pidFile = path.join(bin, "scanner.pid");
  const log = path.join(bin, "docker.log");
  await writeFile(
    path.join(bin, "docker"),
    [
      "#!/bin/sh",
      'case "$1" in',
      "  version) echo 27.0.0 ;;",
      `  image) echo sha256:${"a".repeat(64)} ;;`,
      ...(run
        ? [
            "  run)",
            '    out=""',
            '    for arg in "$@"; do',
            '      case "$arg" in',
            '        type=bind,source=*,target=/out) out="${arg#type=bind,source=}"; out="${out%,target=/out}" ;;',
            "      esac",
            "    done",
            ...run.map((line) => `    ${line}`),
            "    ;;",
          ]
        : [
            `  run) echo $$ > ${JSON.stringify(`${pidFile}.tmp`)} && mv ${JSON.stringify(`${pidFile}.tmp`)} ${JSON.stringify(pidFile)}`,
            "       exec sleep 300 ;;",
          ]),
      `  *) echo "$*" >> ${JSON.stringify(log)} ;;`,
      "esac",
      "",
    ].join("\n"),
  );
  await chmod(path.join(bin, "docker"), 0o755);
  return {
    root,
    temp,
    pidFile,
    log,
    run: (...args: string[]) =>
      graph.with({
        PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
        TMPDIR: temp,
      })(...args),
    start: (...args: string[]) =>
      graph.startWith(
        {
          PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
          TMPDIR: temp,
        },
        ...args,
      ),
  };
}

// Starts `command`, waits for its scanner container, sends `signal` and
// checks the command stopped that container by name, removed its temporary
// copy (named `copy`) and exited 130.
async function stopsScanOnSignal(
  command: "security-scan" | "security-db-update",
  signal: NodeJS.Signals,
  container: string,
  copy: string,
) {
  const { temp, pidFile, log, start } = await scannerProject();
  const child = start(command);
  let stderr = "";
  child.stderr.on("data", (chunk) => (stderr += chunk));
  const closed = once(child, "close");
  let pid: number | undefined;
  try {
    // Wait until a scanner has started; it never ends by itself.
    const deadline = Date.now() + 60_000;
    while (pid === undefined) {
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(`${command} ended before a scanner: ${stderr}`);
      if (Date.now() > deadline)
        throw new Error(`no scanner started: ${stderr}`);
      pid = await readFile(pidFile, "utf8").then(
        (text) => Number(text.trim()),
        () => undefined,
      );
      if (pid === undefined)
        await new Promise((resolve) => setTimeout(resolve, 200));
    }
    // The scan's copy of the repository exists while it runs.
    expect((await readdir(temp)).some((entry) => entry.startsWith(copy))).toBe(
      true,
    );
    child.kill(signal);
    const outcome = await settled(child);
    expect({ exit: outcome.exit, scannerRunning: alive(pid) }).toEqual({
      exit: [130, null],
      scannerRunning: false,
    });
    expect(stderr).toContain("Cancelling");
  } finally {
    child.kill("SIGKILL");
    await closed;
    if (pid !== undefined && alive(pid)) process.kill(pid, "SIGKILL");
  }
  // The container is killed by name and removed, and the copy is gone.
  const commands = await readFile(log, "utf8");
  expect(commands).toMatch(new RegExp(`^kill ${container}`, "m"));
  expect(commands).toMatch(new RegExp(`^rm -f ${container}`, "m"));
  expect(
    (await readdir(temp)).filter((entry) => entry.startsWith(copy)),
  ).toEqual([]);
}

// Windows has no catchable SIGINT for a child process to receive, and the
// fake docker is a shell script.
describe.skipIf(process.platform === "win32")(
  "security commands on a stop signal",
  () => {
    it("security-scan on SIGINT stops its scanner container, removes its copy of the repository and exits 130", async () => {
      await stopsScanOnSignal(
        "security-scan",
        "SIGINT",
        "graph-scan-",
        "graph-security-",
      );
    }, 120_000);
    it("security-scan on SIGHUP stops its scanner container, removes its copy of the repository and exits 130", async () => {
      await stopsScanOnSignal(
        "security-scan",
        "SIGHUP",
        "graph-scan-",
        "graph-security-",
      );
    }, 120_000);
    it("security-db-update on SIGTERM stops its scanner container, removes its copy of the repository and exits 130", async () => {
      await stopsScanOnSignal(
        "security-db-update",
        "SIGTERM",
        "graph-osv-",
        "graph-osv-",
      );
    }, 120_000);
  },
);

describe.skipIf(process.platform === "win32")("security-scan --sarif", () => {
  it("writes the scan's redacted findings, their baseline state and an incomplete scan's errors as SARIF", async () => {
    // Built by concatenation so the source itself holds no credential shape.
    const token = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8";
    const report = JSON.stringify([
      {
        RuleID: "github-pat",
        File: "/scan/index.js",
        StartLine: 1,
        Description: `GitHub token ${token}`,
      },
    ]);
    // gitleaks reports one finding; every other scanner fails.
    const { root, run } = await scannerProject([
      'case "$*" in',
      `  *" gitleaks dir "*) printf '%s' '${report}' > "$out/gitleaks.json" ;;`,
      '  *) echo "scanner crashed" >&2; exit 2 ;;',
      "esac",
    ]);
    const file = path.join(root, "scan.sarif");
    const result = await run("security-scan", "--sarif", file);
    expect(result.code).toBe(1);
    const text = await readFile(file, "utf8");
    expect(text).not.toContain(token);
    const log = JSON.parse(text);
    expect(log.version).toBe("2.1.0");
    const [sarif] = log.runs;
    expect(sarif.results).toHaveLength(1);
    expect(sarif.results[0]).toMatchObject({
      ruleId: "gitleaks/github-pat",
      baselineState: "new",
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: "index.js", uriBaseId: "%SRCROOT%" },
            region: { startLine: 1 },
          },
        },
      ],
    });
    const [invocation] = sarif.invocations;
    expect(invocation.executionSuccessful).toBe(false);
    expect(invocation.toolExecutionNotifications).toContainEqual({
      level: "error",
      message: { text: expect.stringContaining("exited 2: scanner crashed") },
    });
  }, 120_000);
});
