import { execFile, execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";

const run = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = path.join(here, "fixtures", "defense-sample-target");
const engineRoot = path.resolve(here, "..");

interface Target {
  url: string;
  close: () => Promise<void>;
}
const { startSampleTarget } = (await import(
  pathToFileURL(path.join(fixture, "server.mjs")).href
)) as { startSampleTarget: (o?: { fixes?: string[] }) => Promise<Target> };

const FLAWS = ["missing-authorization", "idor", "unlimited-route"] as const;

async function probe(flaw: string, fixes: string[]): Promise<string> {
  const target = await startSampleTarget({ fixes });
  try {
    const { stdout } = await run(
      process.execPath,
      [path.join(fixture, `probe-${flaw}.mjs`), target.url],
      { timeout: 20_000 },
    );
    const lines = stdout.trim().split("\n");
    return lines[lines.length - 1] ?? "";
  } finally {
    await target.close();
  }
}

describe("defense sample target", () => {
  it("binds to loopback on an ephemeral port", async () => {
    const target = await startSampleTarget();
    try {
      expect(target.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    } finally {
      await target.close();
    }
  });

  it("rejects an unknown fix name", async () => {
    await expect(startSampleTarget({ fixes: ["nope"] })).rejects.toThrow(
      /unknown fix/,
    );
  });

  for (const flaw of FLAWS) {
    it(`${flaw}: VULNERABLE without its fix, NOT-VULNERABLE with it`, async () => {
      expect(await probe(flaw, [])).toBe("VULNERABLE");
      expect(await probe(flaw, [flaw])).toBe("NOT-VULNERABLE");
    });

    it(`${flaw}: the other fixes do not close it`, async () => {
      const others = FLAWS.filter((f) => f !== flaw);
      expect(await probe(flaw, others)).toBe("VULNERABLE");
    });

    it(`${flaw}: its fix leaves the other flaws open`, async () => {
      for (const other of FLAWS.filter((f) => f !== flaw)) {
        expect(await probe(other, [flaw])).toBe("VULNERABLE");
      }
    });
  }

  it("never ships in the npm package", () => {
    const out = execFileSync(
      "npm",
      ["pack", "--dry-run", "--json", "--ignore-scripts"],
      { cwd: engineRoot, encoding: "utf8" },
    );
    const [pack] = JSON.parse(out.slice(out.indexOf("["))) as {
      files: { path: string }[];
    }[];
    const paths = (pack?.files ?? []).map((f) => f.path);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.filter((p) => /(^|\/)tests?\//.test(p))).toEqual([]);
    expect(paths.filter((p) => p.includes("defense-sample-target"))).toEqual(
      [],
    );
  });
});
