function parse(text: string | null): Record<string, unknown> | null | "bad" {
  if (text === null || text.trim() === "") return null;
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : "bad";
  } catch {
    return "bad";
  }
}

/**
 * Whether a package.json change touches what runs commands or installs
 * executables: the `scripts` table (any entry, so the lifecycle scripts
 * `preinstall`, `install`, `postinstall` and `prepare` are covered whatever
 * their position), the `bin` entries, or the `gypfile` and `directories.bin`
 * settings. A manifest that cannot be read as a JSON object counts as a
 * change, so it is reviewed rather than trusted.
 */
export function manifestExecutionChanged(
  before: string | null,
  after: string | null,
): boolean {
  if (before === after) return false;
  const left = parse(before),
    right = parse(after);
  if (left === "bad" || right === "bad") return true;
  const pick = (manifest: Record<string, unknown> | null) => {
    const directories = manifest?.directories;
    return JSON.stringify([
      manifest?.scripts ?? null,
      manifest?.bin ?? null,
      manifest?.gypfile ?? null,
      directories && typeof directories === "object"
        ? (directories as Record<string, unknown>).bin
        : null,
    ]);
  };
  return pick(left) !== pick(right);
}
