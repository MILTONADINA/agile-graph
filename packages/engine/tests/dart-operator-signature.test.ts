import { describe, expect, it } from "vitest";
import { performance } from "node:perf_hooks";
import { parseFile } from "../src/context/parser.js";

describe("Dart operator declarations", () => {
  it("names operators from the syntax tree", async () => {
    const parsed = await parseFile(
      "lib/ops.dart",
      [
        "class A {",
        "  bool operator ==(Object o) => true;",
        "  int operator [](int i) => 0;",
        "  void operator []=(int i, int v) {}",
        "  A operator ~() => this;",
        "  A operator >>>(A o) => this;",
        "  A operator /* plus */ +(A o) => this;",
        "}",
        "",
      ].join("\n"),
      "snapshot",
    );
    expect(
      parsed.symbols
        .filter((symbol) => symbol.kind === "operator_signature")
        .map((symbol) => symbol.name),
    ).toEqual([
      "operator ==",
      "operator []",
      "operator []=",
      "operator ~",
      "operator >>>",
      "operator +",
    ]);
  });

  // A comment in an operator signature is part of its text. Scanning that
  // text with a backtracking pattern took quadratic time in the comment's
  // length, from a single file under the 1 MiB index limit.
  it("stays linear in a long comment inside the signature", async () => {
    const text =
      "class A {\n  bool /*" +
      "operator.".repeat(30_000) +
      " */ operator ==(Object o) => true;\n}\n";
    const started = performance.now();
    const parsed = await parseFile("lib/long.dart", text, "snapshot");
    const elapsed = performance.now() - started;
    expect(parsed.errors).toEqual([]);
    expect(
      parsed.symbols.filter((symbol) => symbol.kind === "operator_signature"),
    ).toHaveLength(1);
    expect(parsed.symbols.at(-1)?.name).toBe("operator ==");
    expect(elapsed).toBeLessThan(5_000);
  });
});
