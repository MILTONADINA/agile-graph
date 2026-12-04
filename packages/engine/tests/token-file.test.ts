import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import {
  chmod,
  link,
  lstat,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GraphEngine } from "../src/service.js";
import { initializeProject } from "../src/project.js";
import { createServer } from "../src/server.js";
import { loadOrCreateToken, TokenFileError } from "../src/token-file.js";

const GOOD = "ab".repeat(32);
const posix = process.platform !== "win32";
let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "graph-token-file-"));
  file = path.join(dir, "token");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const put = async (content: string, mode = 0o600) => {
  await writeFile(file, content, { mode });
  await chmod(file, mode);
};

describe("serve --token-file", () => {
  it("creates a 64-hex token, mode 0600, and reuses it on the next start", async () => {
    const first = await loadOrCreateToken(file);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    if (posix) expect((await lstat(file)).mode & 0o777).toBe(0o600);
    expect((await lstat(file)).nlink).toBe(1);
    expect(await loadOrCreateToken(file)).toBe(first);
    expect(await readFile(file, "utf8")).toBe(`${first}\n`);
  });

  it("accepts the file with or without one trailing newline", async () => {
    await put(GOOD);
    expect(await loadOrCreateToken(file)).toBe(GOOD);
    await put(`${GOOD}\n`);
    expect(await loadOrCreateToken(file)).toBe(GOOD);
  });

  it("makes a restarted server accept the key the first server issued", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "graph-token-root-"));
    try {
      await initializeProject(root);
      const engine = await GraphEngine.open(root);
      const servers = [];
      try {
        const token = await loadOrCreateToken(file);
        const one = createServer(engine, token);
        servers.push(one.app);
        const request = (app: typeof one.app, bearer: string) =>
          app.inject({
            method: "GET",
            url: "/api/project",
            headers: { host: "localhost", authorization: `Bearer ${bearer}` },
          });
        expect((await request(one.app, token)).statusCode).toBe(200);
        await one.app.close();
        // "Restart": a new server reads the same file.
        const two = createServer(engine, await loadOrCreateToken(file));
        servers.push(two.app);
        expect(two.token).toBe(token);
        expect((await request(two.app, token)).statusCode).toBe(200);
        expect((await request(two.app, "0".repeat(64))).statusCode).toBe(401);
      } finally {
        for (const app of servers) await app.close().catch(() => undefined);
        await engine.close();
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("refuses a parent folder that does not exist, and does not create it", async () => {
    const missing = path.join(dir, "nope", "token");
    await expect(loadOrCreateToken(missing)).rejects.toThrow(/does not exist/);
    await expect(lstat(path.join(dir, "nope"))).rejects.toThrow();
  });

  it.skipIf(!posix)(
    "refuses a folder others can write to unless it is sticky",
    async () => {
      await put(GOOD);
      for (const mode of [0o777, 0o770, 0o757]) {
        await chmod(dir, mode);
        const error = await loadOrCreateToken(file, {
          platform: "linux",
        }).catch((e) => e);
        expect(error).toBeInstanceOf(TokenFileError);
        expect(error.message).toMatch(/folder .* writable by group or others/);
        expect(error.message).not.toContain(GOOD);
        await expect(
          loadOrCreateToken(path.join(dir, "fresh"), { platform: "linux" }),
        ).rejects.toThrow(/writable by group or others/);
        await expect(lstat(path.join(dir, "fresh"))).rejects.toThrow();
      }
      // A shared temporary folder: the sticky bit stops others removing the file.
      await chmod(dir, 0o1777);
      expect(await loadOrCreateToken(file, { platform: "linux" })).toBe(GOOD);
      await chmod(dir, 0o777);
      expect(await loadOrCreateToken(file, { platform: "win32" })).toBe(GOOD);
      await chmod(dir, 0o700);
    },
  );

  it("refuses a parent path that runs through a file", async () => {
    await put(GOOD);
    await expect(
      loadOrCreateToken(path.join(file, "token")),
    ).rejects.toBeInstanceOf(TokenFileError);
  });

  it("refuses a symbolic link, even to a good file", async () => {
    const real = path.join(dir, "real");
    await writeFile(real, GOOD, { mode: 0o600 });
    await symlink(real, file);
    await expect(loadOrCreateToken(file)).rejects.toThrow(/symbolic link/);
    await symlink(path.join(dir, "gone"), path.join(dir, "dangling"));
    await expect(loadOrCreateToken(path.join(dir, "dangling"))).rejects.toThrow(
      /symbolic link/,
    );
  });

  it("refuses a directory", async () => {
    await expect(loadOrCreateToken(dir)).rejects.toThrow(/not a regular file/);
  });

  it.skipIf(!posix)("refuses a FIFO without hanging", async () => {
    execFileSync("mkfifo", [file]);
    await expect(loadOrCreateToken(file)).rejects.toThrow(/not a regular file/);
  });

  it("refuses a file with more than one hard link", async () => {
    await put(GOOD);
    await link(file, path.join(dir, "other-name"));
    await expect(loadOrCreateToken(file)).rejects.toThrow(/more than one link/);
  });

  it.skipIf(!posix).each([0o640, 0o604, 0o660, 0o606, 0o644, 0o666])(
    "refuses mode %o on a posix platform",
    async (mode) => {
      await put(GOOD, mode);
      await expect(
        loadOrCreateToken(file, { platform: "linux" }),
      ).rejects.toThrow(/group or others/);
    },
  );

  it.skipIf(!posix)("refuses a file owned by another user", async () => {
    await put(GOOD);
    const me = process.getuid!();
    await expect(
      loadOrCreateToken(file, { platform: "darwin", uid: me + 1 }),
    ).rejects.toThrow(/another user/);
    expect(await loadOrCreateToken(file, { platform: "darwin", uid: me })).toBe(
      GOOD,
    );
  });

  it.each([
    ["too short", "ab".repeat(31)],
    ["too long", "ab".repeat(33)],
    ["uppercase", "AB".repeat(32)],
    ["not hex", "zz".repeat(32)],
    ["two newlines", `${GOOD}\n\n`],
    ["trailing space", `${GOOD} `],
    ["carriage return", `${GOOD}\r\n`],
    ["leading newline", `\n${GOOD}`],
    ["empty", ""],
    ["a prefix", `token=${GOOD}`],
  ])("refuses content that is %s", async (_name, content) => {
    await put(content);
    const error = await loadOrCreateToken(file).catch((e) => e);
    expect(error).toBeInstanceOf(TokenFileError);
    expect(error.message).toMatch(/64 lowercase hex/);
    expect(error.message).not.toContain(GOOD);
  });

  describe("on Windows, where mode and owner mean nothing", () => {
    it("skips the mode and owner checks", async () => {
      await put(GOOD, 0o666);
      expect(
        await loadOrCreateToken(file, { platform: "win32", uid: 12345 }),
      ).toBe(GOOD);
    });

    it("still refuses a symbolic link, extra links and bad content", async () => {
      const real = path.join(dir, "real");
      await writeFile(real, GOOD);
      await symlink(real, file);
      await expect(
        loadOrCreateToken(file, { platform: "win32" }),
      ).rejects.toThrow(/symbolic link/);
      await rm(file);
      await link(real, file);
      await expect(
        loadOrCreateToken(file, { platform: "win32" }),
      ).rejects.toThrow(/more than one link/);
      await rm(file);
      await rm(real);
      await put("nope");
      await expect(
        loadOrCreateToken(file, { platform: "win32" }),
      ).rejects.toThrow(/64 lowercase hex/);
    });

    it("creates a missing file too", async () => {
      expect(await loadOrCreateToken(file, { platform: "win32" })).toMatch(
        /^[0-9a-f]{64}$/,
      );
    });
  });
});
