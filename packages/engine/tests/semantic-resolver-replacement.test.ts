import { describe, expect, it } from "vitest";
import {
  createSnapshotResolver,
  SNAPSHOT_ROOT,
} from "../src/context/semantic-resolver.js";
import type { ParsedFile } from "../src/context/parser.js";

const file = (path: string, text = ""): ParsedFile =>
  ({
    path,
    text,
    symbols: [
      {
        kind: "file",
        source: { path, hash: "h", startLine: 1, endLine: 1 },
      },
    ],
  }) as unknown as ParsedFile;

describe("snapshot resolver alias captures", () => {
  it("treats a captured specifier text literally, not as a replacement pattern", () => {
    const config = file(
      "tsconfig.json",
      JSON.stringify({
        compilerOptions: { paths: { "@/*": ["src/*"] } },
      }),
    );
    const sources = new Set([
      "src/x.ts",
      "src/src/x.ts",
      "tsconfig.json",
      "app.ts",
    ]);
    const resolve = createSnapshotResolver(
      new Set([...sources].map((path) => SNAPSHOT_ROOT + path)),
      [config],
      new Set(),
    );
    expect(resolve("@/x", SNAPSHOT_ROOT + "app.ts")?.path).toBe(
      SNAPSHOT_ROOT + "src/x.ts",
    );
    expect(resolve("@/$`x", SNAPSHOT_ROOT + "app.ts")).toBeUndefined();
  });
});
