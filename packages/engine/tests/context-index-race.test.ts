import { afterEach, describe, expect, it, vi } from "vitest";
import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DEFAULT_POLICY } from "@agile-graph/contracts";

// Runs after indexing has checked one path and before it reads it, as a file
// that changes while `index` runs would.
const hooks = vi.hoisted(() => ({
  afterRealpath: undefined as ((path: string) => void) | undefined,
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const realpath = (async (path: string, ...rest: unknown[]) => {
    const result = await (actual.realpath as any)(path, ...rest);
    const hook = hooks.afterRealpath;
    if (hook && String(path).endsWith("target.md")) {
      hooks.afterRealpath = undefined;
      hook(String(path));
    }
    return result;
  }) as typeof actual.realpath;
  return { ...actual, realpath, default: { ...actual, realpath } };
});

const { ContextEngine } = await import("../src/context/index.js");

const exec = promisify(execFile);
const directories: string[] = [];
const engines: InstanceType<typeof ContextEngine>[] = [];
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "graph-index-race-"));
  directories.push(directory);
  const root = join(directory, "repo");
  await mkdir(root);
  await exec("git", ["init", "-b", "main", root]);
  await writeFile(join(root, "target.md"), "zebra placeholder\n");
  await writeFile(join(directory, "outside.txt"), "OUTSIDE_MARKER zebra\n");
  const engine = new ContextEngine({
    projectId: "test-project",
    root,
    dataDir: join(directory, "data"),
    policy: structuredClone(DEFAULT_POLICY),
  });
  engines.push(engine);
  return { directory, root, engine };
}
afterEach(async () => {
  hooks.afterRealpath = undefined;
  for (const engine of engines.splice(0)) await engine.close().catch(() => {});
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});
async function stored(directory: string): Promise<string> {
  let text = "";
  for (const suffix of ["", "-wal"])
    text += await readFile(
      join(directory, "data", `context.sqlite${suffix}`),
      "latin1",
    ).catch(() => "");
  return text;
}

describe("a file that changes while it is indexed", () => {
  it("never reads through a symlink swapped in after the path was checked", async () => {
    const { directory, engine } = await fixture();
    hooks.afterRealpath = (path) => {
      rmSync(path);
      symlinkSync(join(directory, "outside.txt"), path);
    };
    const snapshot = await engine.index({ semantic: false });
    await engine.close();
    expect(snapshot.coverage.errors).toContain(
      "target.md: file unavailable during indexing",
    );
    expect(await stored(directory)).not.toContain("OUTSIDE_MARKER");
  });

  it("keeps the 1 MiB limit when the file grows after it was checked", async () => {
    const { directory, engine } = await fixture();
    hooks.afterRealpath = (path) =>
      writeFileSync(path, `GROWN_MARKER ${"x".repeat(2 * 1024 * 1024)}\n`);
    const snapshot = await engine.index({ semantic: false });
    await engine.close();
    expect(snapshot.coverage.errors).toContain(
      "target.md: skipped file larger than 1 MiB",
    );
    expect(await stored(directory)).not.toContain("GROWN_MARKER");
  });

  it.skipIf(process.platform === "win32")(
    "does not wait on a FIFO swapped in after the path was checked",
    async () => {
      const { engine } = await fixture();
      hooks.afterRealpath = (path) => {
        rmSync(path);
        execFileSync("mkfifo", [path]);
      };
      const snapshot = await engine.index({ semantic: false });
      expect(snapshot.coverage.errors).toContain(
        "target.md: file unavailable during indexing",
      );
    },
    20_000,
  );
});
