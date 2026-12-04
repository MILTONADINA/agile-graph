import { describe, expect, it } from "vitest";
import { parseFile } from "../src/context/parser.js";
import { goPackageGroups } from "../src/context/go-resolver.js";

describe("Go resolver build-constraint filenames", () => {
  it.each([
    "zos",
    "hurd",
    "nacl",
    "sparc64",
    "ppc",
    "riscv",
    "s390",
    "amd64p32",
    "arm64be",
    "armbe",
    "mips64p32",
  ])("abstains on a _%s.go file suffix", async (suffix) => {
    const files = await Promise.all(
      Object.entries({
        "go.mod": "module example.invalid/app\ngo 1.20\n",
        "main.go": "package app\nfunc A(){}\n",
        [`impl_${suffix}.go`]: "package app\nfunc B(){}\n",
      }).map(([name, text]) => parseFile(name, text, "snapshot")),
    );
    expect(goPackageGroups(files).groups).toEqual([]);
  });
});
