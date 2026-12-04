import { execFile, execFileSync } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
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

// A broken stand-in target: every request gets the same status and a JSON
// body that a careless probe could read as a usable answer.
async function startBrokenTarget(
  status: number,
  body: Record<string, unknown>,
): Promise<Target> {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

async function probeRaw(
  flaw: string,
  url: string,
): Promise<{ code: number; tokens: string[] }> {
  const result = await new Promise<{ code: number; stdout: string }>(
    (resolve) => {
      execFile(
        process.execPath,
        [path.join(fixture, `probe-${flaw}.mjs`), url],
        { timeout: 20_000 },
        (error, stdout) => {
          const code =
            error && typeof error.code === "number"
              ? error.code
              : error
                ? 1
                : 0;
          resolve({ code, stdout: String(stdout) });
        },
      );
    },
  );
  // Whole verdict tokens: "NOT-VULNERABLE" must not count as "VULNERABLE".
  const tokens = result.stdout.split(/\s+/).filter(Boolean);
  return { code: result.code, tokens };
}

interface BrokenTarget {
  name: string;
  status: number;
  body: Record<string, unknown>;
  flaws?: readonly string[];
}

const BROKEN_TARGETS: readonly BrokenTarget[] = [
  {
    name: "answers 500 to every request",
    status: 500,
    body: { error: "boom" },
  },
  {
    name: "answers 401 to every request",
    status: 401,
    body: { error: "unauthenticated" },
  },
  {
    name: "answers 403 to every request after a token-shaped login",
    status: 403,
    body: { token: "tok-alice", error: "forbidden" },
  },
  {
    // Only the login probe can tell this apart: it never refuses a password.
    name: "answers 200 with a token to every request",
    status: 200,
    body: { token: "tok-alice" },
    flaws: ["unlimited-route"],
  },
];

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

  for (const broken of BROKEN_TARGETS) {
    for (const flaw of broken.flaws ?? FLAWS) {
      it(`${flaw}: INCONCLUSIVE against a target that ${broken.name}`, async () => {
        const target = await startBrokenTarget(broken.status, broken.body);
        try {
          const { code, tokens } = await probeRaw(flaw, target.url);
          expect(tokens).not.toContain("VULNERABLE");
          expect(tokens).not.toContain("NOT-VULNERABLE");
          expect(tokens[tokens.length - 1]).toBe("INCONCLUSIVE");
          expect(code).not.toBe(0);
        } finally {
          await target.close();
        }
      });
    }
  }

  for (const flaw of FLAWS) {
    it(`${flaw}: INCONCLUSIVE when nothing listens on the port`, async () => {
      const target = await startBrokenTarget(500, {});
      const url = target.url;
      await target.close();
      const { code, tokens } = await probeRaw(flaw, url);
      expect(tokens).not.toContain("VULNERABLE");
      expect(tokens).not.toContain("NOT-VULNERABLE");
      expect(tokens[tokens.length - 1]).toBe("INCONCLUSIVE");
      expect(code).not.toBe(0);
    });
  }

  it("unlimited-route: INCONCLUSIVE when the limit lets the correct password in", async () => {
    // Refuses two wrong guesses, then throttles wrong guesses only.
    let wrong = 0;
    const server = createServer((req, res) => {
      let raw = "";
      req.on("data", (chunk: Buffer) => (raw += chunk.toString()));
      req.on("end", () => {
        const { password } = JSON.parse(raw || "{}") as { password?: string };
        const reply = (status: number, body: Record<string, unknown>) => {
          res.writeHead(status, { "content-type": "application/json" });
          res.end(JSON.stringify(body));
        };
        if (password === "bob-toy-pass")
          return reply(200, { token: "tok-bob" });
        wrong += 1;
        return wrong <= 2
          ? reply(401, { error: "bad credentials" })
          : reply(429, { error: "too many attempts" });
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    try {
      const { port } = server.address() as AddressInfo;
      const { code, tokens } = await probeRaw(
        "unlimited-route",
        `http://127.0.0.1:${port}`,
      );
      expect(tokens).not.toContain("VULNERABLE");
      expect(tokens).not.toContain("NOT-VULNERABLE");
      expect(tokens[tokens.length - 1]).toBe("INCONCLUSIVE");
      expect(code).not.toBe(0);
    } finally {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    }
  });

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
