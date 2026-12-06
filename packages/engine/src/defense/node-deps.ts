import { constants } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { lookup } from "node:dns/promises";
import { normalizeReal } from "./paths.js";
import type { DefenseDeps, DefenseFs, FileInfo } from "./check-target.js";
import { nodeGit } from "./node-git.js";
import type { RatchetDeps } from "./ratchet.js";

const kindOf = (entry: {
  isSymbolicLink(): boolean;
  isFile(): boolean;
  isDirectory(): boolean;
}): FileInfo["kind"] =>
  entry.isSymbolicLink()
    ? "symlink"
    : entry.isFile()
      ? "file"
      : entry.isDirectory()
        ? "directory"
        : "other";

const fail = (code: string) => Object.assign(new Error(code), { code });

/** The real file system for the check: reads only, never follows a link to read. */
export const nodeFs: DefenseFs = {
  async lstat(file): Promise<FileInfo | undefined> {
    try {
      const info = await lstat(file);
      return { kind: kindOf(info), size: info.size };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return undefined;
      throw error;
    }
  },
  realpath: (file) => realpath(file),
  async list(dir, limit) {
    const handle = await opendir(dir);
    const entries: { name: string; kind: FileInfo["kind"] }[] = [];
    try {
      for await (const entry of handle) {
        entries.push({ name: entry.name, kind: kindOf(entry) });
        if (entries.length > limit) break;
      }
    } catch (error) {
      // The loop closes the handle on exit; a failed close is not a result.
      if ((error as NodeJS.ErrnoException).code !== "ERR_DIR_CLOSED")
        throw error;
    }
    return entries;
  },
  async readText(file, maxBytes, expectedReal) {
    // O_NOFOLLOW protects only the last component, and is absent on
    // Windows. So the opened object itself is checked: a regular file whose
    // device and inode are those of the expected real path, looked up after
    // the open. A directory on the path swapped in between shows up as a
    // different object or a different real path.
    const handle = await open(
      file,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
    try {
      const opened = await handle.stat({ bigint: true });
      if (!opened.isFile()) throw fail("ENOTFILE");
      if (opened.size > BigInt(maxBytes)) throw fail("TOO_LARGE");
      // Bound the bytes actually read, not only the size reported.
      const buffer = Buffer.alloc(maxBytes + 1);
      let length = 0;
      while (length <= maxBytes) {
        const { bytesRead } = await handle.read(
          buffer,
          length,
          maxBytes + 1 - length,
          length,
        );
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      if (length > maxBytes) throw fail("TOO_LARGE");
      const now = await lstat(expectedReal, { bigint: true });
      if (
        !now.isFile() ||
        now.dev !== opened.dev ||
        now.ino !== opened.ino ||
        normalizeReal(
          await realpath(file),
          process.platform === "win32" ? "win32" : "posix",
        ) !== expectedReal
      )
        throw fail("CHANGED");
      const bytes = buffer.subarray(0, length);
      // TextDecoder would drop a BOM silently, so look at the bytes first.
      if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
        throw fail("BOM");
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
        bytes,
      );
    } finally {
      await handle.close();
    }
  },
};

/**
 * The operating system's resolver (`getaddrinfo`: the hosts file first). The
 * check calls it only for `localhost` and `.localhost` names, never for an
 * address literal. With `resolve: false` there is no resolver at all.
 */
export const nodeDeps = (options: { resolve?: boolean } = {}): DefenseDeps => ({
  platform: process.platform === "win32" ? "win32" : "posix",
  now: () => new Date(),
  ...(options.resolve === false
    ? {}
    : {
        resolve: async (name: string) =>
          (await lookup(name, { all: true, verbatim: true })).map(
            (entry) => entry.address,
          ),
      }),
  fs: nodeFs,
});

/** The real file system and Git for the file gates. Reads only. */
export const nodeGateDeps = (): RatchetDeps => ({
  platform: process.platform === "win32" ? "win32" : "posix",
  now: () => new Date(),
  fs: nodeFs,
  git: nodeGit,
});
