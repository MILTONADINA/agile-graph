import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, open, stat, unlink } from "node:fs/promises";
import path from "node:path";
import { hasPosixPermissions, type Platform } from "./mission/platform.js";

const TOKEN_FORMAT = /^[0-9a-f]{64}\n?$/;

/** A refusal to use a token file, in words an operator can act on. Never carries the token. */
export class TokenFileError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "TokenFileError";
  }
}

export type TokenFileOptions = {
  platform?: Platform;
  /** The user id the file must belong to; defaults to the process's. */
  uid?: number | undefined;
};

function checkHandle(
  file: string,
  info: Awaited<ReturnType<typeof stat>>,
  platform: Platform,
  uid: number | undefined,
): void {
  if (!info.isFile())
    throw new TokenFileError(`The token file ${file} is not a regular file`);
  if (info.nlink > 1)
    throw new TokenFileError(`The token file ${file} has more than one link`);
  // On Windows the user profile's ACL is the boundary: mode bits and owner
  // ids mean nothing there, so only the checks above and below apply.
  if (!hasPosixPermissions(platform)) return;
  if ((Number(info.mode) & 0o077) !== 0)
    throw new TokenFileError(
      `The token file ${file} is readable or writable by group or others; run chmod 600 on it`,
    );
  if (uid !== undefined && info.uid !== uid)
    throw new TokenFileError(`The token file ${file} belongs to another user`);
}

async function readExisting(
  file: string,
  platform: Platform,
  uid: number | undefined,
): Promise<string | null> {
  let entry;
  try {
    entry = await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (entry.isSymbolicLink())
    throw new TokenFileError(`The token file ${file} is a symbolic link`);
  if (!entry.isFile())
    throw new TokenFileError(`The token file ${file} is not a regular file`);
  let handle;
  try {
    // O_NONBLOCK so a FIFO swapped in after the lstat cannot hang the open.
    handle = await open(
      file,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP")
      throw new TokenFileError(`The token file ${file} is a symbolic link`, {
        cause: error,
      });
    throw error;
  }
  try {
    checkHandle(file, await handle.stat(), platform, uid);
    const buffer = Buffer.alloc(128);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = buffer.subarray(0, bytesRead).toString("utf8");
    if (!TOKEN_FORMAT.test(text))
      throw new TokenFileError(
        `The token file ${file} must hold exactly 64 lowercase hex characters`,
      );
    return text.trim();
  } finally {
    await handle.close();
  }
}

/**
 * The folder must exist and be a directory, and on a posix platform group and
 * others must not be able to write to it unless it is sticky: otherwise
 * another user could remove or replace the token file without reading it.
 */
async function checkParent(parent: string, platform: Platform): Promise<void> {
  let info;
  try {
    info = await stat(parent);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT")
      throw new TokenFileError(
        `The folder ${parent} for the token file does not exist; create it first`,
        { cause: error },
      );
    if (code === "ENOTDIR")
      throw new TokenFileError(`${parent} is not a directory`, {
        cause: error,
      });
    throw error;
  }
  if (!info.isDirectory())
    throw new TokenFileError(`${parent} is not a directory`);
  if (
    hasPosixPermissions(platform) &&
    (Number(info.mode) & 0o022) !== 0 &&
    (Number(info.mode) & 0o1000) === 0
  )
    throw new TokenFileError(
      `The folder ${parent} for the token file is writable by group or others; run chmod go-w on it`,
    );
}

/**
 * The server token kept in `file`, so a restarted server accepts the keys its
 * open tabs already hold. An existing file is checked and read; a missing one
 * is created with 32 random bytes in hex, exclusively and with mode 0600
 * (written to a private temporary file and linked into place, so a reader
 * never sees a half-written token and two creators agree on one). The parent
 * directory must already exist and, on a posix platform, not be writable by
 * group or others unless it is sticky. Throws a TokenFileError, never echoing the
 * token, when the file is unsafe.
 */
export async function loadOrCreateToken(
  file: string,
  options: TokenFileOptions = {},
): Promise<string> {
  const platform = options.platform ?? process.platform;
  const uid =
    "uid" in options
      ? options.uid
      : typeof process.getuid === "function"
        ? process.getuid()
        : undefined;
  await checkParent(path.dirname(file), platform);
  const existing = await readExisting(file, platform, uid);
  if (existing) return existing;
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const handle = await open(
    temporary,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    await handle.writeFile(`${randomBytes(32).toString("hex")}\n`);
  } finally {
    await handle.close();
  }
  try {
    await link(temporary, file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
  const made = await readExisting(file, platform, uid);
  if (!made)
    throw new TokenFileError(`The token file ${file} could not be created`);
  return made;
}
