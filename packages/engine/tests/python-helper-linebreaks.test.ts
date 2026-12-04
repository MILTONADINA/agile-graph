import { describe, expect, it } from "vitest";
import { parseFile } from "../src/context/parser.js";
import { pythonRuntime, resolvePythonBindings } from "../src/context/python.js";

const runtime = await pythonRuntime();
const parse = (files: Record<string, string>) =>
  Promise.all(
    Object.entries(files).map(([path, text]) =>
      parseFile(path, text, "snapshot"),
    ),
  );

describe("python helper source offsets", () => {
  it.runIf(!!runtime).each([
    ["form feed", "\f"],
    ["line separator", " "],
    ["vertical tab", "\v"],
  ])("resolves calls after a %s inside a string", async (_name, ch) => {
    const files = await parse({
      "main.py": `def target():\n    pass\nx = "a${ch}b"\ntarget()\n`,
    });
    const result = await resolvePythonBindings(files, "snapshot");
    expect(result.resolvedCalls).toBe(1);
  });
});
