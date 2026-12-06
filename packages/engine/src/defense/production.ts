const WORDS = new Set(["prod", "production", "live"]);

const wordsOf = (text: string) =>
  text
    .split(/[^A-Za-z]+/)
    .map((word) => word.toLowerCase())
    .find((word) => WORDS.has(word));

/**
 * The first of `prod`, `production` or `live` that appears as a whole word.
 * Any run of non-letters is a separator, and the match ignores case
 * (`pRoD`, `LIVE`). A change of case also separates words (`appLive`,
 * `APILive`), but only as an addition: the plain reading is tried first.
 * So `prod2` and `my-LIVE-db` match while `olive` and `product` do not.
 */
export function productionWord(text: string): string | undefined {
  const plain = wordsOf(text.normalize("NFKC"));
  if (plain) return plain;
  return wordsOf(
    text
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2"),
  );
}

/**
 * Percent-decodes until the text stops changing, at most three rounds.
 * Undefined when an escape is malformed or still present after three rounds.
 */
export function decodeStable(text: string): string | undefined {
  let current = text;
  for (let round = 0; round < 3; round++) {
    if (!current.includes("%")) return current;
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      return undefined;
    }
    if (next === current) break;
    current = next;
  }
  return /%[0-9A-Fa-f]{2}|%/.test(current) ? undefined : current;
}
