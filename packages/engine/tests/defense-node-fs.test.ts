import { afterEach, describe, expect, it } from "vitest";
import {
  link,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import path from "node:path";
import type { LiveTarget } from "@agile-graph/contracts";
import {
  checkTarget,
  MAX_DEFINITION_BYTES,
} from "../src/defense/check-target.js";
import { nodeDeps, nodeFs } from "../src/defense/node-deps.js";

const directories: string[] = [];
afterEach(async () => {
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
const execFileAsync = promisify(execFile);
const windows = process.platform === "win32";

async function scratch() {
  const dir = await realpath(
    await mkdtemp(path.join(tmpdir(), "graph-defense-fs-")),
  );
  directories.push(dir);
  return dir;
}
const day = (offset: number) =>
  new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
const LIVE: LiveTarget = {
  id: "toy-shop",
  image: `toy/shop@sha256:${"a".repeat(64)}`,
  port: 3000,
  authorizedBy: "Toy Owner",
  authorizedOn: day(-1),
  note: "synthetic",
};
const record = {
  schemaVersion: 1,
  targetId: "toy-shop",
  namespace: "loopback-only",
  authorization: {
    authorizedBy: "Toy Owner",
    authorizedOn: day(-1),
    expiresOn: day(30),
  },
  data: { synthetic: true },
  ports: [3000],
  urls: ["http://127.0.0.1:3000/"],
  redirects: [],
  databases: [],
  credentialIssuers: [],
  mounts: [{ source: "tests/fixtures/toy-data", target: "/data" }],
  environment: [],
};
async function project() {
  const root = await scratch();
  await mkdir(path.join(root, "tests/fixtures/toy-data"), { recursive: true });
  await mkdir(path.join(root, ".graph/defense/targets"), { recursive: true });
  const file = path.join(root, ".graph/defense/targets/toy-shop.json");
  await writeFile(file, JSON.stringify(record));
  const run = async () =>
    (
      await checkTarget(
        { root, targetId: "toy-shop", liveTargets: [LIVE] },
        nodeDeps({ resolve: false }),
      )
    ).reasons.map((reason) => reason.code);
  return { root, file, run };
}

describe("nodeFs.readText at the real file boundary", () => {
  it("reads a plain file and refuses a UTF-8 byte-order mark in the bytes", async () => {
    const dir = await scratch();
    const plain = path.join(dir, "plain.json");
    const bom = path.join(dir, "bom.json");
    await writeFile(plain, '{"a":1}');
    await writeFile(
      bom,
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":1}')]),
    );
    expect(await nodeFs.readText(plain, 100, plain)).toBe('{"a":1}');
    await expect(nodeFs.readText(bom, 100, bom)).rejects.toMatchObject({
      code: "BOM",
    });
  });

  it("bounds the bytes it reads, at the limit and one past it", async () => {
    const dir = await scratch();
    const exact = path.join(dir, "exact.json");
    const over = path.join(dir, "over.json");
    await writeFile(exact, " ".repeat(64));
    await writeFile(over, " ".repeat(65));
    expect((await nodeFs.readText(exact, 64, exact)).length).toBe(64);
    await expect(nodeFs.readText(over, 64, over)).rejects.toMatchObject({
      code: "TOO_LARGE",
    });
  });

  it("refuses invalid UTF-8", async () => {
    const dir = await scratch();
    const bad = path.join(dir, "bad.json");
    await writeFile(bad, Buffer.from([0x7b, 0xff, 0x7d]));
    await expect(nodeFs.readText(bad, 100, bad)).rejects.toThrow();
  });

  it("refuses a file that is not the object at the expected real path", async () => {
    const dir = await scratch();
    const opened = path.join(dir, "opened.json");
    const expected = path.join(dir, "expected.json");
    await writeFile(opened, "{}");
    await writeFile(expected, "{}");
    await expect(nodeFs.readText(opened, 100, expected)).rejects.toMatchObject({
      code: "CHANGED",
    });
    await expect(
      nodeFs.readText(opened, 100, path.join(dir, "missing.json")),
    ).rejects.toThrow();
  });

  it("refuses a file reached through a parent directory that was swapped for a link", async () => {
    const dir = await scratch();
    await mkdir(path.join(dir, "real"));
    await mkdir(path.join(dir, "elsewhere"));
    await writeFile(path.join(dir, "real/f.json"), "{}");
    await writeFile(path.join(dir, "elsewhere/f.json"), "{}");
    const expected = path.join(dir, "real/f.json");
    // The checked path now goes through a link to another directory.
    await rm(path.join(dir, "real"), { recursive: true });
    await symlink(path.join(dir, "elsewhere"), path.join(dir, "real"), "dir");
    await expect(
      nodeFs.readText(path.join(dir, "real/f.json"), 100, expected),
    ).rejects.toMatchObject({ code: "CHANGED" });
  });

  it.skipIf(windows)(
    "does not follow a link at the last component",
    async () => {
      const dir = await scratch();
      await writeFile(path.join(dir, "target.json"), "{}");
      await symlink(path.join(dir, "target.json"), path.join(dir, "link.json"));
      await expect(
        nodeFs.readText(
          path.join(dir, "link.json"),
          100,
          path.join(dir, "target.json"),
        ),
      ).rejects.toMatchObject({ code: "ELOOP" });
    },
  );

  it("lists entries by kind without following links, and stops past the limit", async () => {
    const dir = await scratch();
    await mkdir(path.join(dir, "sub"));
    await writeFile(path.join(dir, "file"), "x");
    await symlink(path.join(dir, "file"), path.join(dir, "link"));
    const entries = Object.fromEntries(
      (await nodeFs.list(dir, 100)).map((e) => [e.name, e.kind]),
    );
    expect(entries).toEqual({
      sub: "directory",
      file: "file",
      link: "symlink",
    });
    expect((await nodeFs.list(dir, 1)).length).toBe(2);
  });
});

describe("checkTarget through the real file system", () => {
  it("accepts the plain project, with no resolver at all", async () => {
    const { run } = await project();
    expect(await run()).toEqual([]);
  });

  it("refuses a byte-order mark that TextDecoder would have dropped", async () => {
    const { file, run } = await project();
    await writeFile(
      file,
      Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from(JSON.stringify(record)),
      ]),
    );
    expect(await run()).toEqual(["definition-bom"]);
  });

  it("refuses a definition larger than the bound", async () => {
    const { file, run } = await project();
    await writeFile(
      file,
      ` ${JSON.stringify(record)}${" ".repeat(MAX_DEFINITION_BYTES)}`,
    );
    expect(await run()).toEqual(["definition-too-large"]);
  });

  it("refuses a definition behind a linked directory", async () => {
    const { root, run } = await project();
    const outside = await scratch();
    await writeFile(
      path.join(outside, "toy-shop.json"),
      JSON.stringify(record),
    );
    await rm(path.join(root, ".graph/defense/targets"), { recursive: true });
    await symlink(outside, path.join(root, ".graph/defense/targets"), "dir");
    expect(await run()).toEqual(["definition-outside-project"]);
  });

  it.skipIf(windows)(
    "refuses a mounted directory holding a link or a named pipe, and a pipe as the mount source",
    async () => {
      const { root, run } = await project();
      const data = path.join(root, "tests/fixtures/toy-data");
      await writeFile(path.join(data, "seed.json"), "{}");
      expect(await run()).toEqual([]);
      await symlink("/etc", path.join(data, "etc-link"));
      expect(await run()).toEqual(["mount-descendant-refused"]);
      await rm(path.join(data, "etc-link"));
      await mkdir(path.join(data, "deep/er"), { recursive: true });
      await symlink(path.join(root, "src"), path.join(data, "deep/er/up"));
      expect(await run()).toEqual(["mount-descendant-refused"]);
      await rm(path.join(data, "deep"), { recursive: true });
      await execFileAsync("mkfifo", [path.join(data, "pipe")]);
      expect(await run()).toEqual(["mount-descendant-refused"]);
      await rm(path.join(data, "pipe"));
      await rm(data, { recursive: true });
      await execFileAsync("mkfifo", [data]);
      expect(await run()).toEqual(["mount-source-special"]);
      await rm(data);
      await mkdir(data);
      await writeFile(path.join(data, "seed.json"), "{}");
      // A hard link is a regular file to every API; the check does not claim to see it.
      await link(path.join(data, "seed.json"), path.join(data, "copy.json"));
      expect(await run()).toEqual([]);
    },
  );
});
