// Preloaded only by CLI regressions: a run consumes stored consent, not input.
import fs from "node:fs";
import promises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

const refuse = () => {
  throw new Error("graph-engine run attempted to read owner input");
};
const input = process.stdin;
process.stderr.write(`input guard: ${input.isTTY ? "terminal" : "pipe"}\n`);
input.read = refuse;
input.resume = refuse;
for (const method of ["on", "once", "addListener"]) {
  const original = input[method];
  input[method] = function (event, ...args) {
    if (event === "data" || event === "readable") refuse();
    return original.call(this, event, ...args);
  };
}
for (const target of [fs, promises]) {
  for (const method of [
    "open",
    "openSync",
    "createReadStream",
    "readFile",
    "readFileSync",
    "read",
    "readSync",
  ]) {
    if (typeof target[method] !== "function") continue;
    const original = target[method];
    target[method] = function (file, ...args) {
      if (file === 0 || String(file) === "/dev/tty") refuse();
      return original.call(this, file, ...args);
    };
  }
}
syncBuiltinESMExports();
