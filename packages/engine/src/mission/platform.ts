/**
 * Every platform decision of the mission code lives here, with the platform
 * injectable, so each Windows branch can be exercised on any operating system.
 */
export type Platform = NodeJS.Platform;

export const isWindows = (platform: Platform = process.platform): boolean =>
  platform === "win32";

/**
 * Whether file modes and owners mean anything. On Windows the user profile's
 * ACL is the boundary, so no check may refuse a file for its `mode` bits or
 * rely on `process.getuid` (which does not exist there).
 */
export const hasPosixPermissions = (
  platform: Platform = process.platform,
): boolean => !isWindows(platform);

/** Whether a command can be started as a process group and killed with a negative pid. */
export const hasProcessGroups = (
  platform: Platform = process.platform,
): boolean => !isWindows(platform);

/** Whether `ps` and `lsof` (or /proc) can list processes and their folders. */
export const canInspectProcesses = (
  platform: Platform = process.platform,
): boolean => !isWindows(platform);

/** A probe that cannot work on this platform: reported as "not available", never as a failure. */
export class NotAvailableError extends Error {}

export const PROCESSES_UNAVAILABLE =
  "process inspection is not available on Windows yet";

/** The hint added to a refused bind: Windows can reserve parts of the dynamic port range. */
export const portReservedHint = (
  platform: Platform = process.platform,
): string =>
  isWindows(platform)
    ? "; Windows may reserve this port (see `netsh int ipv4 show excludedportrange protocol=tcp`)"
    : "";

/** The path module for a platform, so comparisons behave as on that platform. */
import path from "node:path";
export const pathFor = (
  platform: Platform = process.platform,
): path.PlatformPath => (isWindows(platform) ? path.win32 : path.posix);
