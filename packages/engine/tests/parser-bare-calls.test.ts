import { describe, expect, it } from "vitest";
import { performance } from "node:perf_hooks";
import { parseFile } from "../src/context/parser.js";

// Bare-call linking looks each call's name up among the file's declarations.
// A lookup that rescans every symbol per call is quadratic in a file that
// stays under the 1 MiB index limit, and blocks the indexer for minutes.
describe("bare-call candidate lookup", () => {
  const cases = [
    {
      path: "src/many.js",
      text: "function f(){}\n".repeat(20_000) + "f()\n".repeat(60_000),
    },
    {
      path: "lib/many.dart",
      text:
        "void f(){}\n".repeat(20_000) +
        "void main(){\n" +
        "f();\n".repeat(60_000) +
        "}\n",
    },
  ];
  for (const { path, text } of cases)
    it(`stays near-linear for ${path}`, { timeout: 120_000 }, async () => {
      expect(Buffer.byteLength(text)).toBeLessThan(1024 * 1024);
      const started = performance.now();
      const parsed = await parseFile(path, text, "snapshot");
      const elapsed = performance.now() - started;
      expect(parsed.parsed).toBe(true);
      expect(parsed.errors).toEqual([]);
      const calls = parsed.edges.filter((edge) => edge.kind === "calls");
      expect(calls).toHaveLength(60_000);
      // Twenty thousand same-named declarations: every call stays ambiguous.
      expect(calls.every((edge) => edge.to === null)).toBe(true);
      expect(elapsed).toBeLessThan(20_000);
    });

  it("still links a unique same-file function", async () => {
    for (const [path, text] of [
      ["src/one.js", "function g(){}\nfunction h(){ g(); }\n"],
      ["lib/one.dart", "void g(){}\nvoid h(){ g(); }\n"],
    ] as const) {
      const parsed = await parseFile(path, text, "snapshot");
      const target = parsed.symbols.find((symbol) => symbol.name === "g")!;
      const call = parsed.edges.find((edge) => edge.kind === "calls")!;
      expect(call.to).toBe(target.id);
      expect(call.evidence).toBe("heuristic");
    }
  });
});
