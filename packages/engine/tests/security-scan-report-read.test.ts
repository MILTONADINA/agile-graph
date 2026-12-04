import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

// Docker is replaced: each scanner "run" leaves in the output mount what the
// test says, so the tests read how the engine treats a scanner's report.
const mocks = vi.hoisted(() => ({ command: vi.fn() }));
vi.mock("../src/util.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/util.js")>()),
  command: mocks.command,
}));
import { runSecurityScan } from "../src/security/scan.js";

const IMAGE_ID = `sha256:${"a".repeat(64)}`;
const directories: string[] = [];
const directory = async () => {
  const created = await mkdtemp(path.join(os.tmpdir(), "graph-report-read-"));
  directories.push(created);
  return created;
};
afterEach(async () => {
  mocks.command.mockReset();
  for (const created of directories.splice(0))
    await rm(created, { recursive: true, force: true });
});

// The host directory mounted at /out, from a docker run's argv.
const outMount = (argv: string[]) =>
  /source=([^,]+),target=\/out$/.exec(
    argv.find((arg) => arg.endsWith("target=/out")) ?? "",
  )![1]!;

function fakeDocker(leave: (out: string) => Promise<void>) {
  mocks.command.mockImplementation(async (_executable, argv: string[]) => {
    if (argv[0] === "image")
      return { code: 0, stdout: `${IMAGE_ID}\n`, stderr: "" };
    if (argv[0] === "run") await leave(outMount(argv));
    return { code: 0, stdout: "", stderr: "" };
  });
}

const scan = async () => {
  const root = await directory();
  await writeFile(path.join(root, "app.js"), "console.log(1);\n");
  return runSecurityScan({
    root,
    image: "graph-security:local",
    profile: {
      files: ["app.js"],
      authorizedTargets: [],
      configuredTools: ["gitleaks"],
      databases: [],
    },
  });
};

describe("a scanner's report is read only as a regular file in the output mount", () => {
  it("does not follow a report symlinked to a host file", async () => {
    const host = await directory();
    const outside = path.join(host, "private.json");
    await writeFile(
      outside,
      JSON.stringify([
        {
          RuleID: "host-file-read",
          File: "app.js",
          StartLine: 1,
          Description: "read from outside the output mount",
        },
      ]),
    );
    fakeDocker((out) => symlink(outside, path.join(out, "gitleaks.json")));
    const result = await scan();
    expect(result.findings.map((finding) => finding.rule)).not.toContain(
      "host-file-read",
    );
    expect(result.errors.join("\n")).toMatch(
      /gitleaks: .*report is not a regular file/,
    );
  });

  it.skipIf(process.platform === "win32")(
    "does not hang on a FIFO left in the report's place",
    async () => {
      fakeDocker(async (out) => {
        execFileSync("mkfifo", [path.join(out, "gitleaks.json")]);
      });
      const result = await scan();
      expect(result.errors.join("\n")).toMatch(
        /gitleaks: .*report is not a regular file/,
      );
    },
    10_000,
  );

  it("refuses an oversized report without reading it", async () => {
    fakeDocker(async (out) => {
      // Sparse: the size is reported without writing the bytes.
      const file = path.join(out, "gitleaks.json");
      await writeFile(file, "[]");
      execFileSync("truncate", ["-s", "300M", file]);
    });
    const result = await scan();
    expect(result.errors.join("\n")).toMatch(/gitleaks: .*larger than/);
  });
});
