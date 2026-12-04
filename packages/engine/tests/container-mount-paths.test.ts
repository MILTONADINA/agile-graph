import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_POLICY } from "@agile-graph/contracts";

// Docker splits a --mount value at commas and a later source= or target=
// wins, so a host directory whose path holds a comma would bind another
// directory. Every docker call is stubbed and recorded.
const mocks = vi.hoisted(() => ({
  command: vi.fn(),
  checked: vi.fn(),
  calls: [] as string[][],
}));
vi.mock("../src/util.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/util.js")>();
  const docker = async (argv: string[]) => {
    mocks.calls.push(argv);
    if (argv[0] === "image")
      return { code: 0, stdout: `sha256:${"a".repeat(64)}`, stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  };
  mocks.command.mockImplementation(
    (executable: string, argv: string[], options) =>
      executable === "docker"
        ? docker(argv)
        : actual.command(executable, argv, options),
  );
  mocks.checked.mockImplementation(
    async (executable: string, argv: string[], options) =>
      executable === "docker"
        ? (await docker(argv)).stdout
        : actual.checked(executable, argv, options),
  );
  return { ...actual, command: mocks.command, checked: mocks.checked };
});
import { verifyInContainer } from "../src/execution/docker.js";
import { assertMountable } from "../src/execution/container-removal.js";
import { runSecurityScan } from "../src/security/scan.js";

const roots: string[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  mocks.calls.length = 0;
  for (const root of roots.splice(0))
    await rm(root, { recursive: true, force: true });
});
// A parent whose name, split at commas, reads as further mount fields.
async function commaParent(): Promise<string> {
  const base = await mkdtemp(path.join(os.tmpdir(), "graph-mount-path-"));
  roots.push(base);
  const parent = path.join(base, "p,source=", "victim,target=", "x");
  await mkdir(parent, { recursive: true });
  return parent;
}

describe("container bind mount paths", () => {
  it("refuses a comma or line break and accepts a plain path", () => {
    expect(() => assertMountable("/tmp/a,source=/etc")).toThrow(
      /cannot be mounted safely/,
    );
    expect(() => assertMountable("/tmp/a\nb")).toThrow(
      /cannot be mounted safely/,
    );
    expect(() => assertMountable("/tmp/graph-security-abc")).not.toThrow();
  });

  it("verification refuses a view whose path would change the mount, without running a container or leaving the view", async () => {
    const parent = await commaParent();
    const workspace = path.join(parent, "run");
    await mkdir(workspace);
    await mocks.checked.getMockImplementation()!("git", ["init", "-q"], {
      cwd: workspace,
    });
    await writeFile(path.join(workspace, "toy.js"), "export const a = 1;\n");
    await expect(
      verifyInContainer(
        workspace,
        [{ image: "toy-verify", argv: ["check"] }],
        DEFAULT_POLICY,
        "snapshot",
      ),
    ).rejects.toThrow(/cannot be mounted safely/);
    expect(mocks.calls.filter((argv) => argv[0] === "run")).toEqual([]);
    expect(
      (await readdir(parent)).filter((entry) =>
        entry.startsWith("verification-"),
      ),
    ).toEqual([]);
  });

  it("a security scan refuses a temporary directory whose path would change the mount", async () => {
    const parent = await commaParent();
    const root = await mkdtemp(path.join(os.tmpdir(), "graph-mount-repo-"));
    roots.push(root);
    await writeFile(path.join(root, "toy.js"), "export const a = 1;\n");
    vi.stubEnv("TMPDIR", parent);
    await expect(
      runSecurityScan({
        root,
        image: "graph-security:local",
        profile: {
          files: ["toy.js"],
          authorizedTargets: [],
          configuredTools: [],
        },
      }),
    ).rejects.toThrow(/cannot be mounted safely/);
    expect(mocks.calls.filter((argv) => argv[0] === "run")).toEqual([]);
    expect(await readdir(parent)).toEqual([]);
  });
});
