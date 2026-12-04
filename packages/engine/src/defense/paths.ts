import path from "node:path";

/** Which path rules apply. Injected so both run on every operating system. */
export type Platform = "win32" | "posix";

export const pathFor = (platform: Platform): path.PlatformPath =>
  platform === "win32" ? path.win32 : path.posix;

/**
 * The project's fixture folders, as project-relative paths with `/`. A
 * record cannot name its own: a target that chose where "synthetic" data
 * lives could point at anything.
 */
export const FIXTURE_ROOTS: readonly string[] = [
  "fixtures",
  "test/fixtures",
  "tests/fixtures",
  ".graph/defense/fixtures",
];

const RESERVED = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i;

export type SourceProblem =
  { kind: "outside"; detail: string } | { kind: "invalid"; detail: string };

/**
 * A mount source is a portable, project-relative path: `/` only, plain
 * characters, no `.` or `..`, no drive, UNC or home forms, and no name
 * Windows reserves. Checked the same on every platform, so a record that
 * passes here means the same thing on Windows and POSIX.
 */
export function mountSourceProblem(source: string): SourceProblem | undefined {
  if (source === "" || source.length > 256)
    return { kind: "invalid", detail: "empty or longer than 256 characters" };
  if (/^[\\/]/.test(source) || /^[A-Za-z]:/.test(source))
    return {
      kind: "outside",
      detail: "an absolute, UNC or drive path is outside the fixtures",
    };
  if (source.startsWith("~"))
    return { kind: "outside", detail: "a home-directory path is outside" };
  if (!/^[A-Za-z0-9._/-]+$/.test(source))
    return {
      kind: "invalid",
      detail:
        "only letters, digits, dot, underscore, hyphen and / are allowed (no backslash, colon, variable or space)",
    };
  const segments = source.split("/");
  if (segments.includes(".."))
    return { kind: "outside", detail: "a .. segment can leave the fixtures" };
  for (const segment of segments) {
    if (segment === "" || segment === ".")
      return { kind: "invalid", detail: "an empty or . segment" };
    if (segment.endsWith("."))
      return { kind: "invalid", detail: "a segment ends with a dot" };
    if (RESERVED.test(segment))
      return { kind: "invalid", detail: "a Windows reserved device name" };
  }
  return undefined;
}

/** The fixture root a relative source sits in, matched as the platform does. */
export function fixtureRootOf(
  source: string,
  platform: Platform,
): string | undefined {
  const fold = (text: string) =>
    platform === "win32" ? text.toLowerCase() : text;
  const candidate = fold(source);
  return FIXTURE_ROOTS.find((root) => {
    const folded = fold(root);
    return candidate === folded || candidate.startsWith(`${folded}/`);
  });
}

/**
 * A real path as the check compares it. On Windows the `\\?\C:\` prefix
 * that native realpath adds is dropped; any other device, extended UNC or
 * UNC form is unusable, so undefined.
 */
export function normalizeReal(
  real: string,
  platform: Platform,
): string | undefined {
  const p = pathFor(platform);
  let text = real;
  if (platform === "win32") {
    if (/^\\\\\?\\[A-Za-z]:\\/.test(text)) text = text.slice(4);
    else if (/^(?:\\\\|\/\/)/.test(text)) return undefined;
    if (!/^[A-Za-z]:\\/.test(text)) return undefined;
  } else if (!text.startsWith("/")) return undefined;
  return p.normalize(text).replace(/(?<=.)[\\/]+$/, "");
}

/** Whether two normalised paths are the same file name for the platform. */
export function samePath(a: string, b: string, platform: Platform): boolean {
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** Whether `candidate` is `base` or below it; case-insensitive on Windows. */
export function isInside(
  base: string,
  candidate: string,
  platform: Platform,
): boolean {
  const p = pathFor(platform);
  const fold = (text: string) =>
    (platform === "win32" ? text.toLowerCase() : text).replace(/[\\/]+$/, "");
  const root = fold(p.resolve(base));
  const target = fold(p.resolve(candidate));
  return target === root || target.startsWith(root + p.sep);
}
