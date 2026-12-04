import { afterEach, describe, expect, it } from "vitest";
import { execFile } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
  readFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checked } from "../src/util.js";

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

// Dates relative to today, so the test does not expire.
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const LIVE = {
  id: "toy-shop",
  image: `toy/shop@sha256:${"a".repeat(64)}`,
  port: 3000,
  authorizedBy: "Toy Owner",
  authorizedOn: day(-1),
  note: "synthetic toy project",
};
const record = (urls: string[] = ["http://localhost:3000/"]) => ({
  schemaVersion: 1,
  targetId: "toy-shop",
  namespace: "loopback-only",
  authorization: {
    authorizedBy: "Toy Owner",
    authorizedOn: day(-1),
    expiresOn: day(30),
  },
  data: { synthetic: true },
  ports: [3000, 5432, 9000],
  urls,
  redirects: ["/login"],
  databases: ["127.0.0.1:5432"],
  credentialIssuers: ["http://localhost:9000/"],
  mounts: [
    { source: "tests/fixtures/toy-data", target: "/data", readOnly: true },
  ],
  environment: [{ name: "SEED", kind: "literal", value: "toy 42" }],
});

async function toyProject(options: { live?: unknown[] } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), "graph-defense-"));
  const data = await mkdtemp(path.join(tmpdir(), "graph-defense-data-"));
  directories.push(root, data);
  await checked("git", ["init", "-q"], { cwd: root });
  const run = (...args: string[]) =>
    new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
      execFile(
        process.execPath,
        ["--import", "tsx", CLI, "-C", root, ...args],
        {
          cwd: fileURLToPath(new URL("../", import.meta.url)),
          env: {
            ...process.env,
            GRAPH_ENGINE_DATA_DIR: data,
            CI: "",
            GRAPH_ENGINE_NO_FEEDBACK: "",
          },
          timeout: 60_000,
        },
        (error, stdout, stderr) =>
          resolve({
            code: error ? Number((error as { code?: number }).code ?? 1) : 0,
            stdout,
            stderr,
          }),
      ),
    );
  await run("init");
  const config = JSON.parse(
    await readFile(path.join(root, ".graph/project.json"), "utf8"),
  );
  config.security = { liveTargets: options.live ?? [LIVE] };
  await writeFile(
    path.join(root, ".graph/project.json"),
    JSON.stringify(config),
  );
  await mkdir(path.join(root, "tests/fixtures/toy-data"), { recursive: true });
  await mkdir(path.join(root, ".graph/defense/targets"), { recursive: true });
  const define = (value: unknown, id = "toy-shop") =>
    writeFile(
      path.join(root, ".graph/defense/targets", `${id}.json`),
      typeof value === "string" ? value : JSON.stringify(value),
    );
  return { root, run, define };
}

describe("graph-engine defense check-target", () => {
  it("accepts a synthetic loopback target and exits 0, in JSON and in text", async () => {
    const { run, define } = await toyProject();
    await define(record());
    const json = await run("defense", "check-target", "toy-shop", "--json");
    expect(json.code).toBe(0);
    expect(JSON.parse(json.stdout)).toMatchObject({
      schemaVersion: 1,
      command: "defense check-target",
      targetId: "toy-shop",
      decision: "definition-acceptable",
      reasons: [],
      truncated: false,
    });
    const text = await run("defense", "check-target", "toy-shop");
    expect(text).toMatchObject({
      code: 0,
      stdout: expect.stringContaining("definition acceptable: toy-shop\n"),
    });
  }, 120_000);

  it("refuses a production-looking target with exit 1 and a named reason", async () => {
    const { run, define } = await toyProject();
    await define(record(["https://shop.example.test/"]));
    const json = await run("defense", "check-target", "toy-shop", "--json");
    expect(json.code).toBe(1);
    expect(JSON.parse(json.stdout)).toMatchObject({
      decision: "refused",
      reasons: [{ code: "host-not-localhost", field: "urls[0]" }],
    });
    const text = await run("defense", "check-target", "toy-shop");
    expect(text.code).toBe(1);
    expect(text.stdout).toContain("refused: toy-shop");
    expect(text.stdout).toContain("host-not-localhost (urls[0])");
  }, 120_000);

  it("refuses a target that is not declared, an unsafe ID and a project without configuration", async () => {
    const { run, define } = await toyProject({ live: [] });
    await define(record());
    const undeclared = await run(
      "defense",
      "check-target",
      "toy-shop",
      "--json",
    );
    expect(undeclared.code).toBe(1);
    expect(JSON.parse(undeclared.stdout).reasons[0].code).toBe(
      "target-not-declared",
    );
    const unsafe = await run(
      "defense",
      "check-target",
      "../toy-shop",
      "--json",
    );
    expect(unsafe.code).toBe(1);
    expect(JSON.parse(unsafe.stdout).reasons[0].code).toBe("target-id-invalid");
    const empty = await mkdtemp(path.join(tmpdir(), "graph-defense-empty-"));
    directories.push(empty);
    const none = await new Promise<{ code: number; stdout: string }>(
      (resolve) =>
        execFile(
          process.execPath,
          [
            "--import",
            "tsx",
            CLI,
            "-C",
            empty,
            "defense",
            "check-target",
            "toy-shop",
            "--json",
          ],
          {
            cwd: fileURLToPath(new URL("../", import.meta.url)),
            timeout: 60_000,
          },
          (error, stdout) =>
            resolve({
              code: error ? Number((error as { code?: number }).code ?? 1) : 0,
              stdout,
            }),
        ),
    );
    expect(none.code).toBe(1);
    expect(JSON.parse(none.stdout).reasons[0].code).toBe(
      "project-config-unreadable",
    );
  }, 120_000);

  it("refuses a definition that is a symbolic link, too large or not JSON", async () => {
    const { root, run, define } = await toyProject();
    const real = path.join(root, "elsewhere.json");
    await writeFile(real, JSON.stringify(record()));
    const file = path.join(root, ".graph/defense/targets/toy-shop.json");
    await symlink(real, file);
    const linked = JSON.parse(
      (await run("defense", "check-target", "toy-shop", "--json")).stdout,
    );
    expect(linked.reasons.map((r: { code: string }) => r.code)).toEqual([
      "definition-symlink",
    ]);
    await rm(file);
    await define(`{"pad":"${"x".repeat(70_000)}"}`);
    const big = await run("defense", "check-target", "toy-shop", "--json");
    expect(big.code).toBe(1);
    expect(JSON.parse(big.stdout).reasons[0].code).toBe("definition-too-large");
    await define("not json");
    expect(
      JSON.parse(
        (await run("defense", "check-target", "toy-shop", "--json")).stdout,
      ).reasons[0].code,
    ).toBe("definition-not-json");
  }, 120_000);

  it("refuses a mount that is a link out of the fixtures, using the real file system", async () => {
    const { root, run, define } = await toyProject();
    const outside = await mkdtemp(path.join(tmpdir(), "graph-defense-out-"));
    directories.push(outside);
    await symlink(outside, path.join(root, "tests/fixtures/linked"));
    const bad = record();
    bad.mounts[0]!.source = "tests/fixtures/linked";
    await define(bad);
    const result = JSON.parse(
      (await run("defense", "check-target", "toy-shop", "--json")).stdout,
    );
    expect(result.reasons).toEqual([
      expect.objectContaining({
        code: "mount-outside-fixtures",
        field: "mounts[0].source",
      }),
    ]);
  }, 120_000);

  it("sends no traffic to the target it names", async () => {
    let connections = 0;
    const server = createServer((_request, response) => response.end("hi"));
    server.on("connection", () => connections++);
    servers.push(server);
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const { port } = server.address() as AddressInfo;
    const { run, define } = await toyProject({ live: [{ ...LIVE, port }] });
    const value = record([`http://127.0.0.1:${port}/`]);
    value.ports = [port, 5432, 9000];
    await define(value);
    expect((await run("defense", "check-target", "toy-shop")).code).toBe(0);
    const hostile = record([
      `http://127.0.0.1:${port}/`,
      "http://10.255.255.1:3000/",
    ]);
    hostile.ports = [port, 3000];
    await define(hostile);
    expect((await run("defense", "check-target", "toy-shop")).code).toBe(1);
    expect(connections).toBe(0);
  }, 120_000);
});
