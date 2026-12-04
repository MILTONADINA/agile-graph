import { afterEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

// Every docker call is answered here instead of run; a scanner "run" plants
// its report in the /out mount, as a container writing there could.
const mocks = vi.hoisted(() => ({ command: vi.fn() }));
vi.mock("../src/util.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/util.js")>()),
  command: mocks.command,
}));
import { runSecurityScan } from "../src/security/scan.js";

const IMAGE_ID = `sha256:${"a".repeat(64)}`;
const directories: string[] = [];
const directory = async () => {
  const created = await mkdtemp(path.join(os.tmpdir(), "graph-scan-report-"));
  directories.push(created);
  return created;
};
afterEach(async () => {
  mocks.command.mockReset();
  for (const created of directories.splice(0))
    await rm(created, { recursive: true, force: true });
});

function scannerWrites(plant: (report: string) => Promise<void>) {
  mocks.command.mockImplementation(async (_executable, argv: string[]) => {
    if (argv[0] === "image")
      return { code: 0, stdout: `${IMAGE_ID}\n`, stderr: "" };
    if (argv[0] === "run" && argv[argv.indexOf(IMAGE_ID) + 1] === "gitleaks") {
      const mount = argv.find((arg) => arg.endsWith(",target=/out"))!;
      const out = mount.slice(
        "type=bind,source=".length,
        -",target=/out".length,
      );
      await plant(path.join(out, "gitleaks.json"));
    }
    return { code: 0, stdout: "", stderr: "" };
  });
}

async function scan(root: string) {
  await writeFile(path.join(root, "a.txt"), "hello\n");
  return runSecurityScan({
    root,
    image: "graph-security:local",
    profile: { files: ["a.txt"], authorizedTargets: [], configuredTools: [] },
  });
}

describe("a scanner's report file", () => {
  it("is not read through a symlink to a host file", async () => {
    const root = await directory();
    const host = await directory();
    const secret = path.join(host, "host.txt");
    await writeFile(secret, "HOSTSECRETVALUE-not-json\n");
    scannerWrites((report) => symlink(secret, report));
    const result = await scan(root);
    const error = result.errors.find((line) => line.startsWith("gitleaks:"));
    expect(error).toContain("not a regular file");
    expect(result.errors.join("\n")).not.toContain("HOSTSECRET");
  });

  it.skipIf(process.platform === "win32")(
    "does not hang the scan when it is a FIFO",
    async () => {
      const root = await directory();
      scannerWrites(async (report) => {
        execFileSync("mkfifo", [report]);
      });
      const result = await scan(root);
      expect(
        result.errors.find((line) => line.startsWith("gitleaks:")),
      ).toContain("not a regular file");
    },
    10_000,
  );

  it("is refused when it is larger than the report limit", async () => {
    const root = await directory();
    scannerWrites(async (report) => {
      await writeFile(report, "");
      await truncate(report, 64_000_001);
    });
    const result = await scan(root);
    expect(
      result.errors.find((line) => line.startsWith("gitleaks:")),
    ).toContain("larger than 64 MB");
  });
});
