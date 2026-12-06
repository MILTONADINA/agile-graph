/**
 * Strict JSON for a defense record: valid JSON, and no object that repeats a
 * key. `JSON.parse` keeps the last of two equal keys, while another parser
 * may keep the first, so a duplicate is refused rather than interpreted.
 */
export type StrictJson =
  | { ok: true; value: unknown }
  | { ok: false; code: "not-json" | "duplicate-key"; key?: string };

export function parseStrictJson(text: string): StrictJson {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { ok: false, code: "not-json" };
  }
  const key = duplicateKey(text);
  return key === undefined
    ? { ok: true, value }
    : { ok: false, code: "duplicate-key", key };
}

/** The first repeated key of any object in already-valid JSON text. */
function duplicateKey(text: string): string | undefined {
  // One entry per open container: the key set of an object, null for an array.
  const stack: (Set<string> | null)[] = [];
  let expectKey = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      if (expectKey) {
        const keys = stack[stack.length - 1];
        const key = JSON.parse(text.slice(i, j + 1)) as string;
        if (keys?.has(key)) return key;
        keys?.add(key);
        expectKey = false;
      }
      i = j;
    } else if (c === "{") {
      stack.push(new Set());
      expectKey = true;
    } else if (c === "[") {
      stack.push(null);
      expectKey = false;
    } else if (c === "}" || c === "]") {
      stack.pop();
      expectKey = false;
    } else if (c === ",") {
      expectKey = stack[stack.length - 1] instanceof Set;
    }
  }
  return undefined;
}
