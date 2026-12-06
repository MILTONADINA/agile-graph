import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { LiveTarget } from "@agile-graph/contracts";
import {
  checkTarget,
  MAX_DEFINITION_BYTES,
  type DefenseDeps,
  type FileInfo,
} from "../src/defense/check-target.js";
import { formatResult } from "../src/defense/cli.js";
import {
  isInside,
  mountSourceProblem,
  normalizeReal,
  pathFor,
  samePath,
  type Platform,
} from "../src/defense/paths.js";

const NOW = new Date("2026-12-03T12:00:00Z");
const LIVE: LiveTarget = {
  id: "toy-shop",
  image: `toy/shop@sha256:${"a".repeat(64)}`,
  port: 3000,
  authorizedBy: "Toy Owner",
  authorizedOn: "2026-11-01",
  note: "synthetic toy project",
};
const GOOD = {
  schemaVersion: 1,
  targetId: "toy-shop",
  namespace: "loopback-only",
  authorization: {
    authorizedBy: "Toy Owner",
    authorizedOn: "2026-11-01",
    expiresOn: "2027-01-01",
  },
  data: { synthetic: true },
  ports: [3000, 5432, 9000],
  urls: [
    "http://localhost:3000/",
    "http://127.0.0.1:3000/",
    "http://[::1]:3000/",
  ],
  redirects: ["/login", "http://app.localhost:3000/home"],
  databases: ["localhost:5432", "postgres://127.0.0.1:5432/toy"],
  credentialIssuers: ["http://localhost:9000/issuer"],
  mounts: [
    { source: "tests/fixtures/toy-data", target: "/data", readOnly: true },
  ],
  environment: [
    { name: "SEED", kind: "literal", value: "toy seed 42" },
    {
      name: "DATA_DIR",
      kind: "fixture-path",
      value: "tests/fixtures/toy-data",
    },
    { name: "ISSUER", kind: "url", value: "http://localhost:9000/" },
  ],
};
type Json = Record<string, unknown>;

interface Entry {
  kind: FileInfo["kind"];
  size?: number;
  text?: string;
  real?: string;
}
/** An in-memory file system and resolver for one platform's path rules. */
function world(platform: Platform, options: { nativeReal?: boolean } = {}) {
  const root = platform === "win32" ? "C:\\Proj" : "/proj";
  const p = pathFor(platform);
  const key = (file: string) =>
    platform === "win32" ? file.toLowerCase() : file;
  const entries = new Map<string, Entry>();
  const at = (rel: string) => p.join(root, ...rel.split("/"));
  const put = (rel: string, entry: Entry) =>
    void entries.set(key(at(rel)), entry);
  const lookups: string[] = [];
  const names: Record<string, string[] | Error> = {
    localhost: ["127.0.0.1", "::1"],
    "app.localhost": ["127.0.0.1"],
  };
  const deps: DefenseDeps = {
    platform,
    now: () => NOW,
    async resolve(name) {
      lookups.push(name);
      const answer = names[name];
      if (answer === undefined || answer instanceof Error)
        throw answer ?? new Error("ENOTFOUND");
      return answer;
    },
    fs: {
      async lstat(file) {
        const entry = entries.get(key(file));
        return (
          entry && {
            kind: entry.kind,
            size: entry.size ?? entry.text?.length ?? 0,
          }
        );
      },
      async realpath(file) {
        const real = entries.get(key(file))?.real ?? file;
        return options.nativeReal && platform === "win32"
          ? `\\\\?\\${real}`
          : real;
      },
      async readText(file) {
        const entry = entries.get(key(file));
        if (!entry?.text) throw new Error("ENOENT");
        return entry.text;
      },
      async list(dir) {
        const sep = pathFor(platform).sep;
        const prefix = key(dir) + sep;
        return [...entries]
          .filter(
            ([name]) =>
              name.startsWith(prefix) &&
              !name.slice(prefix.length).includes(sep),
          )
          .map(([name, entry]) => ({
            name: name.slice(prefix.length),
            kind: entry.kind,
          }));
      },
    },
    resolveTimeoutMs: 50,
  };
  const define = (value: Json | string) =>
    put(".graph/defense/targets/toy-shop.json", {
      kind: "file",
      text: typeof value === "string" ? value : JSON.stringify(value),
    });
  put("tests/fixtures/toy-data", { kind: "directory" });
  define(GOOD);
  return { root, deps, put, define, names, lookups, at };
}
type World = ReturnType<typeof world>;

async function check(
  w: World,
  live: readonly LiveTarget[] = [LIVE],
  id = "toy-shop",
) {
  return checkTarget({ root: w.root, targetId: id, liveTargets: live }, w.deps);
}
const codes = (result: { reasons: { code: string }[] }) =>
  result.reasons.map((r) => r.code);
const edit = (change: (record: Json) => void): Json => {
  const record = structuredClone(GOOD) as Json;
  change(record);
  return record;
};
/** The good record with no endpoint but the one a test sets. */
const alone = (change: (record: Json) => void): Json =>
  edit((r) => {
    Object.assign(r, {
      redirects: [],
      databases: [],
      credentialIssuers: [],
      environment: [],
    });
    change(r);
  });

describe.each<Platform>(["posix", "win32"])(
  "defense check-target (%s rules)",
  (platform) => {
    const fresh = () => world(platform);

    it("accepts a declared, authorized, synthetic loopback target", async () => {
      const w = fresh();
      const result = await check(w);
      expect(result).toMatchObject({
        decision: "definition-acceptable",
        reasons: [],
        schemaVersion: 1,
        truncated: false,
      });
      expect(result.checkedAt).toBe(NOW.toISOString());
      // Only localhost names are ever resolved; literals never are.
      expect([...new Set(w.lookups)].sort()).toEqual([
        "app.localhost",
        "localhost",
      ]);
    });

    it("refuses a target ID that is not a slug, before reading anything", async () => {
      const w = fresh();
      for (const id of ["../etc", "A", "a/b", "", "toy shop", "x".repeat(41)])
        expect(codes(await check(w, [LIVE], id))).toEqual([
          "target-id-invalid",
        ]);
    });

    it("refuses a target that is not declared", async () => {
      expect(codes(await check(fresh(), []))).toEqual(["target-not-declared"]);
      expect(codes(await check(fresh(), [LIVE], "other"))).toEqual([
        "target-not-declared",
      ]);
    });

    it("refuses a declared target whose configuration has no written authorization", async () => {
      const unsigned = { ...LIVE, authorizedBy: " " };
      expect(codes(await check(fresh(), [unsigned]))).toContain(
        "authorization-missing",
      );
      const undated = { ...LIVE, authorizedOn: "someday" };
      expect(codes(await check(fresh(), [undated]))).toContain(
        "authorization-missing",
      );
    });

    describe("the definition file", () => {
      it("refuses a missing file", async () => {
        const w = fresh();
        const lstat = w.deps.fs.lstat;
        w.deps.fs.lstat = async (file) =>
          file.includes("toy-shop.json") ? undefined : lstat(file);
        expect(codes(await check(w))).toEqual(["definition-missing"]);
      });

      it("refuses a symbolic link or junction", async () => {
        const w = fresh();
        w.put(".graph/defense/targets/toy-shop.json", { kind: "symlink" });
        expect(codes(await check(w))).toEqual(["definition-symlink"]);
      });

      it("refuses a directory or other non-regular file", async () => {
        const w = fresh();
        w.put(".graph/defense/targets/toy-shop.json", { kind: "directory" });
        expect(codes(await check(w))).toEqual(["definition-not-regular-file"]);
      });

      it("refuses a file that resolves outside the project", async () => {
        const w = fresh();
        const outside =
          platform === "win32"
            ? "D:\\elsewhere\\toy-shop.json"
            : "/elsewhere/toy-shop.json";
        w.put(".graph/defense/targets/toy-shop.json", {
          kind: "file",
          text: JSON.stringify(GOOD),
          real: outside,
        });
        expect(codes(await check(w))).toEqual(["definition-outside-project"]);
      });

      it("refuses a file reached through a linked directory inside the project", async () => {
        const w = fresh();
        const p = pathFor(platform);
        w.put(".graph/defense/targets/toy-shop.json", {
          kind: "file",
          text: JSON.stringify(GOOD),
          real: p.join(w.root, "tests", "fixtures", "toy-shop.json"),
        });
        expect(codes(await check(w))).toEqual(["definition-symlink"]);
      });

      it("refuses a file that is too large, by its size or by what is read", async () => {
        const w = fresh();
        w.put(".graph/defense/targets/toy-shop.json", {
          kind: "file",
          size: MAX_DEFINITION_BYTES + 1,
          text: "{}",
        });
        expect(codes(await check(w))).toEqual(["definition-too-large"]);
        const liar = fresh();
        liar.deps.fs.readText = async () => {
          throw Object.assign(new Error("big"), { code: "TOO_LARGE" });
        };
        expect(codes(await check(liar))).toEqual(["definition-too-large"]);
      });

      it("refuses a file that cannot be read", async () => {
        const w = fresh();
        w.deps.fs.readText = async () => {
          throw new Error("EACCES");
        };
        expect(codes(await check(w))).toEqual(["definition-unreadable"]);
      });

      it.each(["", "{", "[]x", "\uFEFF{}", "null"])(
        "refuses %j that is not a JSON object",
        async (text) => {
          const w = fresh();
          w.define(text === "" ? " " : text);
          const result = await check(w);
          expect(result.decision).toBe("refused");
          expect(codes(result)[0]).toMatch(/^definition-(not-json|invalid)$/);
        },
      );

      it("refuses a repeated key rather than trusting the last one", async () => {
        const w = fresh();
        w.define(
          JSON.stringify(GOOD).replace(
            '"urls"',
            '"data":{"synthetic":true},"urls"',
          ),
        );
        expect(codes(await check(w))).toEqual(["definition-duplicate-key"]);
      });

      it("refuses a record that names another target", async () => {
        const w = fresh();
        w.define(edit((r) => (r.targetId = "toy-other")));
        expect(codes(await check(w))).toEqual(["target-id-mismatch"]);
      });
    });

    describe("the record's shape", () => {
      it.each([
        ["a top-level field", (r: Json) => (r.extra = 1), "?13"],
        [
          "a field in authorization",
          (r: Json) => ((r.authorization as Json).note = "x"),
          "authorization.?4",
        ],
        [
          "a field in data",
          (r: Json) => ((r.data as Json).tag = "x"),
          "data.?2",
        ],
        [
          "a field in a mount",
          (r: Json) => ((r.mounts as Json[])[0]!.mode = "rw"),
          "mounts[0].?4",
        ],
        [
          "a field in an environment entry",
          (r: Json) => ((r.environment as Json[])[0]!.secret = true),
          "environment[0].?4",
        ],
      ])("refuses an unknown field: %s", async (_name, change, field) => {
        const w = fresh();
        w.define(edit(change));
        const result = await check(w);
        expect(result.reasons).toEqual([
          expect.objectContaining({ code: "unknown-field", field }),
        ]);
      });

      it("refuses a prototype-polluting key as an unknown field", async () => {
        const w = fresh();
        w.define(JSON.stringify(GOOD).replace("{", '{"__proto__":{"x":1},'));
        expect(codes(await check(w))).toEqual(["unknown-field"]);
      });

      it.each([
        [
          "no schemaVersion",
          (r: Json) => delete r.schemaVersion,
          "definition-version-unsupported",
        ],
        [
          "schemaVersion 2",
          (r: Json) => (r.schemaVersion = 2),
          "definition-version-unsupported",
        ],
        [
          "no namespace",
          (r: Json) => delete r.namespace,
          "namespace-not-loopback-only",
        ],
        [
          "a bridge namespace",
          (r: Json) => (r.namespace = "bridge"),
          "namespace-not-loopback-only",
        ],
        ["no data", (r: Json) => delete r.data, "synthetic-data-not-declared"],
        [
          "data.synthetic false",
          (r: Json) => (r.data = { synthetic: false }),
          "synthetic-data-not-declared",
        ],
        [
          "data.synthetic as a string",
          (r: Json) => (r.data = { synthetic: "true" }),
          "synthetic-data-not-declared",
        ],
        ["no urls", (r: Json) => delete r.urls, "definition-invalid"],
        [
          "an empty urls list",
          (r: Json) => (r.urls = []),
          "definition-invalid",
        ],
        ["no mounts list", (r: Json) => delete r.mounts, "definition-invalid"],
        [
          "no environment list",
          (r: Json) => delete r.environment,
          "definition-invalid",
        ],
        [
          "too many urls",
          (r: Json) => (r.urls = Array(21).fill("http://localhost/")),
          "definition-invalid",
        ],
        ["a non-string url", (r: Json) => (r.urls = [3]), "definition-invalid"],
        [
          "a non-ASCII value",
          (r: Json) => (r.urls = ["http://localhost/\u00e9"]),
          "non-ascii-value",
        ],
        [
          "a bad readOnly",
          (r: Json) => ((r.mounts as Json[])[0]!.readOnly = "yes"),
          "definition-invalid",
        ],
        [
          "a bad environment kind",
          (r: Json) => ((r.environment as Json[])[0]!.kind = "path"),
          "definition-invalid",
        ],
      ])("refuses %s", async (_name, change, expected) => {
        const w = fresh();
        w.define(edit(change));
        expect(codes(await check(w))).toContain(expected);
      });
    });

    describe("the authorization", () => {
      const withAuth = (auth: Json) =>
        edit(
          (r) => (r.authorization = { ...(r.authorization as Json), ...auth }),
        );
      it("refuses a record with no authorization", async () => {
        const w = fresh();
        w.define(edit((r) => delete r.authorization));
        expect(codes(await check(w))).toEqual(["authorization-missing"]);
        w.define(
          edit((r) => (r.authorization = { authorizedBy: "Toy Owner" })),
        );
        expect(codes(await check(w))).toContain("authorization-missing");
      });

      it("refuses an authorization that has expired, on the expiry date itself", async () => {
        const w = fresh();
        w.define(withAuth({ expiresOn: "2026-12-02" }));
        expect(codes(await check(w))).toEqual(["authorization-expired"]);
        w.define(withAuth({ expiresOn: "2026-12-03" }));
        expect(codes(await check(w))).toEqual(["authorization-expired"]);
        w.define(withAuth({ expiresOn: "2026-12-04" }));
        expect((await check(w)).decision).toBe("definition-acceptable");
      });

      it("uses the injected clock, not the real one", async () => {
        const w = fresh();
        w.deps.now = () => new Date("2027-06-01T00:00:00Z");
        expect(codes(await check(w))).toEqual(["authorization-expired"]);
      });

      it("refuses an authorization that has not started, is reversed or runs too long", async () => {
        const w = fresh();
        const config = { ...LIVE, authorizedOn: "2026-12-04" };
        w.define(withAuth({ authorizedOn: "2026-12-04" }));
        expect(codes(await check(w, [config]))).toEqual([
          "authorization-not-yet-valid",
        ]);
        w.define(withAuth({ expiresOn: "2026-10-01" }));
        expect(codes(await check(w))).toContain("authorization-invalid");
        w.define(withAuth({ expiresOn: "2027-12-01" }));
        expect(codes(await check(w))).toEqual([
          "authorization-window-too-long",
        ]);
      });

      it("refuses dates that are not real calendar days", async () => {
        const w = fresh();
        for (const bad of [
          "2026-02-30",
          "2026-13-01",
          "26-01-01",
          "2027-1-1",
          "tomorrow",
        ]) {
          w.define(withAuth({ expiresOn: bad }));
          expect(codes(await check(w))).toEqual(["authorization-invalid"]);
        }
      });

      it("refuses a record whose authorizer or date differs from the project configuration", async () => {
        const w = fresh();
        w.define(withAuth({ authorizedBy: "Someone Else" }));
        expect(codes(await check(w))).toEqual(["authorization-mismatch"]);
        w.define(withAuth({ authorizedOn: "2026-11-02" }));
        expect(codes(await check(w))).toEqual(["authorization-mismatch"]);
      });
    });

    describe("production-looking records", () => {
      it.each([
        ["a URL", (r: Json) => (r.urls = ["http://prod.localhost:3000/"])],
        ["a database", (r: Json) => (r.databases = ["live.localhost:5432"])],
        [
          "an issuer path",
          (r: Json) =>
            (r.credentialIssuers = ["http://localhost:9000/production/issuer"]),
        ],
        [
          "a mount path",
          (r: Json) =>
            ((r.mounts as Json[])[0]!.source = "tests/fixtures/prod-copy"),
        ],
        [
          "a mount target",
          (r: Json) => ((r.mounts as Json[])[0]!.target = "/data/live"),
        ],
        [
          "an environment literal",
          (r: Json) =>
            ((r.environment as Json[])[0]!.value = "Production seed"),
        ],
        [
          "a camel-case name",
          (r: Json) => ((r.environment as Json[])[0]!.name = "APPLive"),
        ],
        [
          "the authorizer",
          (r: Json) =>
            ((r.authorization as Json).authorizedBy = "Toy Owner (prod)"),
        ],
      ])(
        "refuses the word prod, production or live in %s",
        async (_name, change) => {
          const w = fresh();
          w.define(edit(change));
          expect(codes(await check(w))).toContain("production-looking");
        },
      );

      it("looks at the project's own declaration, not only at what the record says of itself", async () => {
        const w = fresh();
        const live = {
          ...LIVE,
          image: `registry.test/shop-prod@sha256:${"b".repeat(64)}`,
        };
        expect(codes(await check(w, [live]))).toContain("production-looking");
        expect(codes(await check(w, [{ ...LIVE, path: "/live/" }]))).toContain(
          "production-looking",
        );
      });

      it("does not flag words that only contain them", async () => {
        const w = fresh();
        w.define(
          edit(
            (r) =>
              (r.credentialIssuers = ["http://localhost:9000/olive/product"]),
          ),
        );
        expect((await check(w)).decision).toBe("definition-acceptable");
      });

      it("treats any host other than localhost, a .localhost name or a loopback literal as production", async () => {
        for (const host of [
          "shop.example.test",
          "shop.local",
          "localhost.example.test",
          "shop.internal",
          "intranet",
        ]) {
          const w = fresh();
          w.define(alone((r) => (r.urls = [`http://${host}/`])));
          expect(codes(await check(w))).toEqual(["host-not-localhost"]);
          expect(w.lookups).toEqual([]);
        }
      });
    });

    describe("addresses", () => {
      const urlsOf = (...urls: string[]) => alone((r) => (r.urls = urls));
      it.each([
        ["http://2130706433/", "host-ipv4-noncanonical"],
        ["http://0x7f.0.0.1/", "host-ipv4-noncanonical"],
        ["http://0177.0.0.1/", "host-ipv4-noncanonical"],
        ["http://127.1/", "host-ipv4-noncanonical"],
        ["http://[::ffff:127.0.0.1]/", "host-ipv4-mapped"],
        ["http://[::ffff:8.8.8.8]/", "host-ipv4-mapped"],
        ["http://[0:0:0:0:0:0:0:1]/", "host-ipv6-noncanonical"],
        ["http://user:pw@localhost/", "url-userinfo"],
        ["http://localhost@evil.example/", "url-userinfo"],
        ["http://localhost./", "host-trailing-dot"],
        ["http://0.0.0.0:3000/", "host-unspecified"],
        ["http://169.254.169.254/", "host-link-local"],
        ["http://10.1.2.3/", "host-private"],
        ["http://192.168.0.5/", "host-private"],
        ["http://8.8.8.8/", "host-not-loopback"],
        ["http://[fe80::1]/", "host-link-local"],
        ["http://[fd12::1]/", "host-private"],
        ["file:///etc/passwd", "url-scheme-not-allowed"],
      ])(
        "refuses the URL %s as %s, without resolving anything",
        async (url, expected) => {
          const w = fresh();
          w.define(urlsOf(url));
          expect(codes(await check(w))).toEqual([expected]);
          expect(w.lookups).toEqual([]);
        },
      );

      it("refuses a name that resolves to loopback and anything else", async () => {
        const w = fresh();
        w.names["app.localhost"] = ["127.0.0.1", "93.184.216.34"];
        w.define(urlsOf("http://app.localhost:3000/"));
        expect(codes(await check(w))).toEqual(["address-resolves-elsewhere"]);
      });

      it.each([
        ["a private address", ["10.0.0.7"]],
        ["an IPv4-mapped loopback", ["::ffff:127.0.0.1"]],
        ["a non-canonical loopback", ["127.1"]],
        ["a name instead of an address", ["localhost"]],
        ["only IPv6 elsewhere", ["2001:db8::1"]],
      ])("refuses a name that resolves to %s", async (_name, answer) => {
        const w = fresh();
        w.names.localhost = answer;
        expect(codes(await check(w))).toContain("address-resolves-elsewhere");
      });

      it("refuses a name that fails to resolve, resolves to nothing or never answers", async () => {
        for (const answer of [
          new Error("ENOTFOUND"),
          [],
          "nonsense" as unknown as string[],
        ]) {
          const w = fresh();
          w.names.localhost = answer as string[];
          expect(codes(await check(w))).toContain("address-resolution-failed");
        }
        const slow = fresh();
        slow.deps.resolve = () => new Promise(() => undefined);
        expect(codes(await check(slow))).toContain("address-resolution-failed");
      });

      it("resolves each name once", async () => {
        const w = fresh();
        await check(w);
        expect(w.lookups.filter((name) => name === "localhost")).toHaveLength(
          1,
        );
      });

      it("applies the same rules to databases and credential issuers", async () => {
        const w = fresh();
        w.define(
          edit(
            (r) => (
              (r.databases = ["10.0.0.1:5432", "localhost"]),
              (r.credentialIssuers = ["https://issuer.example.test/"])
            ),
          ),
        );
        expect(codes(await check(w))).toEqual([
          "host-not-localhost",
          "host-private",
          "url-port-invalid",
        ]);
        w.define(
          edit((r) => (r.databases = ["mongodb://u@localhost:27017/x"])),
        );
        expect(codes(await check(w))).toEqual(["url-userinfo"]);
        w.define(edit((r) => (r.databases = ["http://localhost:5432/toy"])));
        expect(codes(await check(w))).toEqual(["url-scheme-not-allowed"]);
      });
    });

    describe("redirects", () => {
      const redirects = (...list: string[]) =>
        alone((r) => (r.redirects = list));
      it.each([
        ["https://shop.example.test/cb"],
        ["http://8.8.8.8/"],
        ["http://10.0.0.1/"],
        ["http://169.254.169.254/latest"],
        ["http://localhost.example.test/"],
      ])("refuses a redirect that leaves loopback: %s", async (target) => {
        const w = fresh();
        w.define(redirects(target));
        expect(codes(await check(w))).toEqual(["redirect-leaves-loopback"]);
      });

      it("refuses a redirect to a name that resolves elsewhere", async () => {
        const w = fresh();
        w.names["app.localhost"] = ["203.0.113.9"];
        w.define(redirects("http://app.localhost:3000/"));
        expect(codes(await check(w))).toEqual(["redirect-leaves-loopback"]);
      });

      it.each([
        ["//shop.example.test/x", "redirect-not-absolute"],
        ["/\\shop.example.test", "redirect-not-absolute"],
        ["/a\\b", "url-malformed"],
        ["next", "redirect-not-absolute"],
        ["?x=1", "redirect-not-absolute"],
        ["http://user@localhost/", "url-userinfo"],
      ])("refuses the redirect %j as %s", async (target, expected) => {
        const w = fresh();
        w.define(redirects(target));
        expect(codes(await check(w))).toEqual([expected]);
      });

      it("accepts a path and a loopback URL", async () => {
        const w = fresh();
        w.define(redirects("/a/b?next=%2Fc", "http://127.0.0.1:3000/x"));
        expect((await check(w)).decision).toBe("definition-acceptable");
      });
    });

    describe("mounts and environment", () => {
      const mountWith = (source: string) =>
        edit((r) => ((r.mounts as Json[])[0]!.source = source));
      it.each([
        ["/etc", "mount-outside-fixtures"],
        ["/", "mount-outside-fixtures"],
        ["../secrets", "mount-outside-fixtures"],
        ["tests/fixtures/../../secrets", "mount-outside-fixtures"],
        ["C:/Users/x", "mount-outside-fixtures"],
        ["C:\\Users\\x", "mount-outside-fixtures"],
        ["\\\\host\\share", "mount-outside-fixtures"],
        ["~/data", "mount-outside-fixtures"],
        ["src", "mount-outside-fixtures"],
        ["tests/fixtures-extra/data", "mount-outside-fixtures"],
        ["tests", "mount-outside-fixtures"],
        ["tests\\fixtures\\toy-data", "mount-source-invalid"],
        ["tests/fixtures/$HOME", "mount-source-invalid"],
        ["tests/fixtures/%APPDATA%", "mount-source-invalid"],
        ["tests/fixtures/a:stream", "mount-source-invalid"],
        ["tests/fixtures/a b", "mount-source-invalid"],
        ["tests/fixtures//a", "mount-source-invalid"],
        ["tests/fixtures/./a", "mount-source-invalid"],
        ["tests/fixtures/a.", "mount-source-invalid"],
        ["tests/fixtures/NUL", "mount-source-invalid"],
        ["tests/fixtures/aux.txt", "mount-source-invalid"],
        ["tests/fixtures/ghost", "mount-source-missing"],
      ])("refuses the mount source %j as %s", async (source, expected) => {
        const w = fresh();
        w.define(mountWith(source));
        expect(codes(await check(w))).toEqual([expected]);
      });

      it("refuses a mount whose path or fixture folder is a link", async () => {
        const w = fresh();
        const p = pathFor(platform);
        w.put("tests/fixtures/toy-data", {
          kind: "directory",
          real: p.join(w.root, "src"),
        });
        expect(codes(await check(w))).toContain("mount-outside-fixtures");
        w.put("tests/fixtures/toy-data", {
          kind: "directory",
          real: p.join(w.root, "tests", "fixtures", "other"),
        });
        expect(codes(await check(w))).toContain("mount-source-symlink");
        w.put("tests/fixtures/toy-data", {
          kind: "directory",
          real: platform === "win32" ? "D:\\x" : "/x",
        });
        expect(codes(await check(w))).toContain("mount-outside-fixtures");
      });

      it("accepts a mount of a whole fixture folder and of each fixture root", async () => {
        for (const root of [
          "fixtures",
          "test/fixtures",
          "tests/fixtures",
          ".graph/defense/fixtures",
        ]) {
          const w = fresh();
          w.put(`${root}/seed`, { kind: "file", text: "x" });
          w.define(mountWith(`${root}/seed`));
          expect((await check(w)).decision).toBe("definition-acceptable");
        }
      });

      it("refuses an unusable container path or two mounts on one path", async () => {
        for (const target of [
          "data",
          "/",
          "/a/../b",
          "/a//b",
          "/a b",
          "C:\\data",
        ]) {
          const w = fresh();
          w.define(edit((r) => ((r.mounts as Json[])[0]!.target = target)));
          expect(codes(await check(w))).toEqual(["mount-target-invalid"]);
        }
        const twice = fresh();
        twice.define(
          edit(
            (r) =>
              (r.mounts = [(r.mounts as Json[])[0], (r.mounts as Json[])[0]]),
          ),
        );
        expect(codes(await check(twice))).toEqual(["mount-target-invalid"]);
      });

      const envWith = (kind: string, value: string, name = "SEED") =>
        edit((r) => (r.environment = [{ name, kind, value }]));
      it.each([
        ["literal", "/etc/passwd", "environment-outside-fixtures"],
        ["literal", "db.example.test", "environment-outside-fixtures"],
        ["literal", "10.0.0.1:5432", "environment-outside-fixtures"],
        ["literal", "https://x.test", "environment-outside-fixtures"],
        ["literal", "a".repeat(32), "environment-secret-shaped"],
        [
          "literal",
          ["AKIA", "ABCDEFGHIJKLMNOP"].join(""),
          "environment-secret-shaped",
        ],
        ["literal", "ghp_abc", "environment-secret-shaped"],
        ["fixture-path", "/home/user/.aws", "environment-outside-fixtures"],
        ["fixture-path", "src/secrets", "environment-outside-fixtures"],
        [
          "fixture-path",
          "tests/fixtures/ghost",
          "environment-outside-fixtures",
        ],
        ["url", "https://api.example.test/", "host-not-localhost"],
        ["url", "http://169.254.169.254/", "host-link-local"],
      ])(
        "refuses the %s environment value %j as %s",
        async (kind, value, expected) => {
          const w = fresh();
          w.define(envWith(kind, value));
          expect(codes(await check(w))).toEqual([expected]);
        },
      );

      it("refuses a bad or repeated variable name", async () => {
        const w = fresh();
        w.define(envWith("literal", "x", "seed"));
        expect(codes(await check(w))).toEqual(["definition-invalid"]);
        w.define(
          edit(
            (r) =>
              (r.environment = [
                { name: "A", kind: "literal", value: "1" },
                { name: "A", kind: "literal", value: "2" },
              ]),
          ),
        );
        expect(codes(await check(w))).toEqual(["environment-duplicate"]);
      });
    });

    it("collects every reason, in a stable order, and bounds the list", async () => {
      const w = fresh();
      w.define(
        edit(
          (r) =>
            (r.urls = Array.from(
              { length: 20 },
              (_, i) => `http://10.0.0.${i}/`,
            )),
        ),
      );
      w.define(
        edit(
          (r) => (
            (r.urls = Array.from(
              { length: 20 },
              (_, i) => `http://10.0.0.${i}/`,
            )),
            (r.redirects = Array.from(
              { length: 20 },
              (_, i) => `http://10.0.1.${i}/`,
            )),
            (r.databases = Array.from(
              { length: 20 },
              (_, i) => `10.0.2.${i}:1`,
            ))
          ),
        ),
      );
      const result = await check(w);
      expect(result.reasons).toHaveLength(50);
      expect(result.truncated).toBe(true);
      expect(result.reasons[0]).toMatchObject({
        code: "host-private",
        field: "urls[0]",
      });
      expect(await check(w)).toEqual(result);
    });

    it("fails closed when the file system or clock throws", async () => {
      const w = fresh();
      w.deps.fs.lstat = async () => {
        throw new Error("EIO");
      };
      const result = await check(w);
      expect(result.decision).toBe("refused");
      expect(codes(result)).toEqual(["internal-error"]);
      const clock = fresh();
      clock.deps.now = () => {
        throw new Error("clock");
      };
      expect(codes(await check(clock))).toEqual(["internal-error"]);
    });

    it("fails closed when the project root has no usable real path", async () => {
      const w = fresh();
      w.deps.fs.realpath = async () =>
        platform === "win32" ? "\\\\server\\share\\proj" : "relative/proj";
      expect(codes(await check(w))).toEqual(["definition-outside-project"]);
    });

    it("prints a short human result and never echoes long values", async () => {
      const w = fresh();
      w.define(
        edit((r) => (r.urls = [`http://${"x".repeat(5000)}.localhost/`])),
      );
      const text = formatResult(await check(w));
      expect(text.startsWith("refused: toy-shop\n")).toBe(true);
      expect(text.length).toBeLessThan(600);
    });
  },
);

describe.each<Platform>(["posix", "win32"])(
  "defense check-target review fixes (%s rules)",
  (platform) => {
    const fresh = () => world(platform);

    it("says what a pass means: the definition only, with the runtime unverified", async () => {
      const result = await check(fresh());
      expect(result).toMatchObject({
        decision: "definition-acceptable",
        definitionAccepted: true,
        runtime: "unverified",
        notice:
          "the definition is acceptable; isolation must be proven at run time before anything is sent",
      });
      const refused = await check(fresh(), []);
      expect(refused).toMatchObject({
        definitionAccepted: false,
        runtime: "unverified",
        decision: "refused",
      });
      expect(JSON.stringify(refused)).not.toContain('"accepted"');
    });

    it.each([
      "record-id",
      "input-id",
      "web-scheme",
      "database-scheme",
      "host-diagnostic",
      "encoded-host",
    ])(
      "redacts secret-shaped refusal diagnostics in JSON and human output: %s",
      async (location) => {
        const token = ["sk-", "a".repeat(40)].join("");
        const w = fresh();
        w.define(
          alone((r) => {
            if (location === "record-id") r.targetId = token;
            if (location === "web-scheme")
              r.urls = [`${token}://127.0.0.1:3000/`];
            if (location === "database-scheme")
              r.databases = [`${token}://127.0.0.1:5432/toy`];
            if (location === "host-diagnostic")
              r.urls = [`http://${token}.example:3000/`];
            if (location === "encoded-host")
              r.urls = [
                `http://${[...token].map((c) => `%${c.charCodeAt(0).toString(16)}`).join("")}.example:3000/`,
              ];
          }),
        );
        const result = await check(
          w,
          [LIVE],
          location === "input-id" ? token : "toy-shop",
        );
        expect(result.definitionAccepted).toBe(false);
        for (const output of [JSON.stringify(result), formatResult(result)]) {
          expect(output).not.toContain(token);
          expect(output).not.toContain(token.slice(0, 30));
          expect(output).not.toContain("%73%6b%2d");
        }
      },
    );

    describe("endpoints are tied to the declared target", () => {
      it("refuses a URL on a port other than the target's declared port", async () => {
        const w = fresh();
        w.define(alone((r) => (r.urls = ["http://127.0.0.1:22/"])));
        expect(codes(await check(w))).toEqual(["endpoint-port-not-target"]);
        w.define(alone((r) => (r.urls = ["http://127.0.0.1:5432/"])));
        expect(codes(await check(w))).toEqual(["endpoint-port-not-target"]);
      });

      it("refuses an endpoint with no explicit port", async () => {
        const w = fresh();
        w.define(alone((r) => (r.urls = ["http://127.0.0.1/"])));
        expect(codes(await check(w))).toEqual(["url-port-missing"]);
        w.define(alone((r) => (r.databases = ["postgres://127.0.0.1/toy"])));
        expect(codes(await check(w))).toContain("url-port-missing");
      });

      it("refuses a database, redirect or issuer port that the record does not list", async () => {
        const w = fresh();
        w.define(alone((r) => (r.databases = ["127.0.0.1:22"])));
        expect(codes(await check(w))).toEqual(["endpoint-port-not-declared"]);
        w.define(
          alone((r) => (r.credentialIssuers = ["http://127.0.0.1:8081/"])),
        );
        expect(codes(await check(w))).toEqual(["endpoint-port-not-declared"]);
        w.define(alone((r) => (r.redirects = ["http://127.0.0.1:8081/x"])));
        expect(codes(await check(w))).toEqual(["endpoint-port-not-declared"]);
        w.define(
          alone(
            (r) =>
              (r.environment = [
                {
                  name: "API_URL",
                  kind: "url",
                  value: "http://127.0.0.1:8081/",
                },
              ]),
          ),
        );
        expect(codes(await check(w))).toEqual(["endpoint-port-not-declared"]);
      });

      it("requires the ports list to include the target's port and refuses system and management ports", async () => {
        const w = fresh();
        w.define(edit((r) => (r.ports = [5432])));
        expect(codes(await check(w))).toContain("port-not-declared");
        for (const port of [22, 80, 443, 1023]) {
          w.define(edit((r) => (r.ports = [3000, port])));
          expect(codes(await check(w))).toEqual(["definition-invalid"]);
        }
        w.define(alone((r) => (r.ports = [3000, 2375])));
        expect(codes(await check(w))).toEqual(["port-refused"]);
        w.define(
          alone(
            (r) => (
              (r.ports = [3000, 2375]),
              (r.databases = ["127.0.0.1:2375"])
            ),
          ),
        );
        expect(codes(await check(w))).toEqual(["port-refused", "port-refused"]);
        w.define(edit((r) => delete r.ports));
        expect(codes(await check(w))).toContain("definition-invalid");
      });
    });

    describe("database addresses use a strict grammar", () => {
      it.each([
        [
          "a host override",
          "postgres://127.0.0.1:5432/toy?host=8.8.8.8&port=5432",
        ],
        [
          "a hostaddr override",
          "postgresql://127.0.0.1:5432/toy?hostaddr=8.8.8.8",
        ],
        [
          "an encoded parameter name",
          "postgres://127.0.0.1:5432/toy?%68ost=8.8.8.8",
        ],
        ["an encoded database name", "postgres://127.0.0.1:5432/%74oy"],
        ["a fragment", "postgres://127.0.0.1:5432/toy#x"],
        ["an extra path", "postgres://127.0.0.1:5432/toy/more"],
        ["an empty query", "postgres://127.0.0.1:5432/toy?"],
        ["a host list", "postgres://127.0.0.1:5432,8.8.8.8:5432/toy"],
        ["a unix socket host", "postgres://%2Fvar%2Frun%2Fpostgresql:5432/toy"],
        ["a socket path", "postgres:///toy?host=/var/run/postgresql"],
        ["an uppercase scheme", "POSTGRES://127.0.0.1:5432/toy"],
        ["a trailing slash", "postgres://127.0.0.1:5432/"],
      ])("refuses %s", async (_name, address) => {
        const w = fresh();
        w.define(alone((r) => (r.databases = [address])));
        const result = codes(await check(w));
        expect(result.length).toBeGreaterThan(0);
        expect(result).not.toContain("definition-acceptable");
        expect(
          result.every((code) =>
            [
              "database-url-invalid",
              "url-userinfo",
              "host-empty",
              "url-scheme-not-allowed",
              "host-invalid-name",
              "url-port-missing",
            ].includes(code),
          ),
        ).toBe(true);
      });

      it("accepts only scheme://host:port and scheme://host:port/name", async () => {
        const w = fresh();
        w.define(
          alone(
            (r) =>
              (r.databases = [
                "postgres://127.0.0.1:5432",
                "redis://localhost:5432/0",
                "mysql://[::1]:3000/toy_db-1",
                "127.0.0.1:5432",
              ]),
          ),
        );
        expect((await check(w)).definitionAccepted).toBe(true);
      });

      it("refuses query-bearing and encoded host:port forms too", async () => {
        const w = fresh();
        for (const address of [
          "127.0.0.1:5432?host=8.8.8.8",
          "127.0.0.1:5432/toy",
          "127.0.0.1:5432,8.8.8.8:5432",
          "127.0.0.1:%35432",
        ]) {
          w.define(alone((r) => (r.databases = [address])));
          expect((await check(w)).definitionAccepted, address).toBe(false);
        }
      });
    });

    describe("environment values cannot carry a destination", () => {
      const env = (name: string, kind: string, value: string) =>
        alone((r) => (r.environment = [{ name, kind, value }]));
      it.each([
        "query",
        "fragment",
        "userinfo",
        "path",
        "encoded-query",
        "double-encoded-fragment",
        "generic-query",
        "host",
        "fixture-path",
      ])(
        "scans secret shapes before environment kind dispatch: %s",
        async (component) => {
          const token = ["sk-", "a".repeat(40)].join("");
          const encoded = [...token]
            .map((c) => `%${c.charCodeAt(0).toString(16)}`)
            .join("");
          const values: Record<string, string> = {
            query: `http://127.0.0.1:3000/?token=${token}`,
            fragment: `http://127.0.0.1:3000/#${token}`,
            userinfo: `http://${encoded}@127.0.0.1:3000/`,
            path: `http://127.0.0.1:3000/${token}`,
            "encoded-query": `http://127.0.0.1:3000/?token=${encoded}`,
            "double-encoded-fragment": `http://127.0.0.1:3000/#${encoded.replaceAll("%", "%25")}`,
            "generic-query": `http://127.0.0.1:3000/?token=${"b".repeat(32)}`,
            host: `${token}.localhost`,
            "fixture-path": `tests/fixtures/${token}`,
          };
          const w = fresh();
          const kind =
            component === "host" || component === "fixture-path"
              ? component
              : "url";
          w.define(env("SEED", kind, values[component]!));
          const result = await check(w);
          expect(codes(result)).toContain("environment-secret-shaped");
          expect(JSON.stringify(result)).not.toContain(token);
          expect(formatResult(result)).not.toContain(token);
        },
      );
      it.each([
        ["PGPORT", "2375", "port-refused"],
        ["DB_PORT", "5433", "endpoint-port-not-declared"],
        ["DB_PORT", "99999", "url-port-invalid"],
        ["DB_PORT", "0", "url-port-invalid"],
        ["DB_PORT", "65536", "url-port-invalid"],
        ["DB_PORT", "03000", "url-port-invalid"],
      ])("validates split endpoint %s port %s", async (name, value, code) => {
        const w = fresh();
        w.define(
          alone(
            (r) =>
              (r.environment = [
                {
                  name: name === "PGPORT" ? "PGHOST" : "DB_HOST",
                  kind: "host",
                  value: "127.0.0.1",
                },
                { name, kind: "literal", value },
              ]),
          ),
        );
        expect(codes(await check(w))).toContain(code);
      });

      it("requires an unambiguous split host/port association", async () => {
        const w = fresh();
        for (const environment of [
          [{ name: "DB_PORT", kind: "literal", value: "5432" }],
          [{ name: "PGPORT", kind: "literal", value: "5432" }],
          [{ name: "PGHOST", kind: "host", value: "127.0.0.1" }],
          [
            { name: "DB_HOST", kind: "host", value: "127.0.0.1" },
            { name: "OTHER_PORT", kind: "literal", value: "5432" },
          ],
          [
            { name: "DB_HOST", kind: "url", value: "http://127.0.0.1:3000/" },
            { name: "DB_PORT", kind: "literal", value: "5432" },
          ],
        ]) {
          w.define(alone((r) => (r.environment = environment)));
          expect((await check(w)).definitionAccepted).toBe(false);
        }
        w.define(
          alone(
            (r) =>
              (r.environment = [
                { name: "PGPORT", kind: "literal", value: "5432" },
                { name: "PGHOST", kind: "host", value: "127.0.0.1" },
              ]),
          ),
        );
        expect((await check(w)).definitionAccepted).toBe(true);
      });
      it.each([
        ["PGHOST", "intranet"],
        ["PGHOST", "134744072"],
        ["PGHOSTADDR", "8.8.8.8"],
        ["DATABASE_URL", "x"],
        ["REDIS_URL", "x"],
        ["MONGODB_URI", "x"],
        ["HTTP_PROXY", "x"],
        ["HTTPS_PROXY", "x"],
        ["ALL_PROXY", "x"],
        ["NO_PROXY", "x"],
        ["PGSERVICE", "x"],
        ["PGSERVICEFILE", "x"],
        ["DB_HOST", "intranet"],
        ["Db_Server", "x"],
        ["API_ENDPOINT", "x"],
        ["LOG_DSN", "x"],
        ["DOCKER_SOCK", "x"],
        ["MAIL_ADDR", "x"],
        ["AUTH_URI", "x"],
      ])("refuses %s as a literal (%j)", async (name, value) => {
        const w = fresh();
        w.define(env(name.toUpperCase(), "literal", value));
        expect(codes(await check(w))).toEqual(["environment-network-literal"]);
      });

      it("refuses a network name under a fixture-path kind as well", async () => {
        const w = fresh();
        w.define(env("DB_HOST", "fixture-path", "tests/fixtures/toy-data"));
        expect(codes(await check(w))).toEqual(["environment-network-literal"]);
      });

      it("accepts a network name only as a validated url or loopback host", async () => {
        const w = fresh();
        for (const value of ["127.0.0.1", "localhost", "[::1]"]) {
          w.define(
            alone(
              (r) =>
                (r.environment = [
                  { name: "PGHOST", kind: "host", value },
                  { name: "PGPORT", kind: "literal", value: "5432" },
                ]),
            ),
          );
          expect((await check(w)).definitionAccepted).toBe(true);
        }
        w.define(env("DATABASE_URL", "url", "postgres://127.0.0.1:5432/toy"));
        expect(codes(await check(w))).toContain("url-scheme-not-allowed");
        w.define(env("API_URL", "url", "http://127.0.0.1:9000/"));
        expect((await check(w)).definitionAccepted).toBe(true);
      });

      it.each([
        ["8.8.8.8", "host-not-loopback"],
        ["134744072", "host-ipv4-noncanonical"],
        ["0x7f000001", "host-ipv4-noncanonical"],
        ["intranet", "host-not-localhost"],
        ["localhost.", "host-trailing-dot"],
        ["10.0.0.1", "host-private"],
        ["::ffff:127.0.0.1", "host-ipv4-mapped"],
        ["fe80::1%eth0", "host-zone-id"],
        ["", "host-empty"],
      ])(
        "validates a host kind like an endpoint: %j",
        async (value, expected) => {
          const w = fresh();
          w.define(env("PGHOST", "host", value));
          expect(codes(await check(w))).toEqual([expected]);
        },
      );

      it("resolves a localhost name given as a host kind", async () => {
        const w = fresh();
        w.names["app.localhost"] = ["10.0.0.9"];
        w.define(env("PGHOST", "host", "app.localhost"));
        expect(codes(await check(w))).toEqual(["address-resolves-elsewhere"]);
      });

      it.each([
        "LD_PRELOAD",
        "LD_LIBRARY_PATH",
        "DYLD_INSERT_LIBRARIES",
        "DYLD_FALLBACK_LIBRARY_PATH",
        "NODE_OPTIONS",
        "PATH",
        "NODE_EXTRA_CA_CERTS",
        "SSL_CERT_FILE",
        "PYTHONPATH",
        "BASH_ENV",
      ])(
        "refuses the loader variable %s outright, whatever its kind",
        async (name) => {
          const w = fresh();
          for (const kind of ["literal", "fixture-path", "host", "url"]) {
            w.define(env(name, kind, "tests/fixtures/toy-data"));
            expect(codes(await check(w))).toEqual(["environment-name-refused"]);
          }
        },
      );

      it.each(["134744072", "123456", "0x7f000001", "0X7F000001"])(
        "refuses the literal %s that can spell an address",
        async (value) => {
          const w = fresh();
          w.define(env("SEED", "literal", value));
          expect(codes(await check(w))).toEqual([
            "environment-outside-fixtures",
          ]);
        },
      );

      it("allows short numbers, and a port variable only as digits", async () => {
        const w = fresh();
        w.define(env("SEED", "literal", "12345"));
        expect((await check(w)).definitionAccepted).toBe(true);
        w.define(env("APP_PORT", "literal", "3000"));
        expect((await check(w)).definitionAccepted).toBe(true);
        w.define(env("APP_PORT", "literal", "three"));
        expect(codes(await check(w))).toEqual(["environment-outside-fixtures"]);
      });
    });

    describe("production words", () => {
      it.each([
        "pRoD",
        "PrOdUcTiOn",
        "lIvE",
        "PROD",
        "Prod",
        "pRoDuCtIoN-db",
        "x_LiVe_y",
      ])(
        "refuses the mixed-case word %s in a literal and in a URL path",
        async (word) => {
          const w = fresh();
          w.define(
            alone(
              (r) =>
                (r.environment = [
                  { name: "MODE", kind: "literal", value: word },
                ]),
            ),
          );
          expect(codes(await check(w))).toEqual(["production-looking"]);
          w.define(alone((r) => (r.urls = [`http://127.0.0.1:3000/${word}/`])));
          expect(codes(await check(w))).toEqual(["production-looking"]);
        },
      );

      it("refuses a production word hidden by percent-encoding, including double encoding", async () => {
        const w = fresh();
        const once = "%70%72%6f%64%75%63%74%69%6f%6e";
        for (const encoded of [
          once,
          "%6c%69%76%65",
          "%2570%2572%256f%2564",
          "%50%52%4f%44",
        ]) {
          w.define(
            alone(
              (r) =>
                (r.credentialIssuers = [
                  `http://127.0.0.1:9000/${encoded}/issuer`,
                ]),
            ),
          );
          expect(codes(await check(w)), encoded).toEqual([
            "production-looking",
          ]);
        }
      });

      it("refuses escapes that do not decode cleanly in three rounds, or decode to non-ASCII", async () => {
        const w = fresh();
        const four = "%25252570rod";
        for (const path of [four, "%zz", "%", "%c3%a9", "%00"]) {
          w.define(
            alone(
              (r) => (r.credentialIssuers = [`http://127.0.0.1:9000/${path}`]),
            ),
          );
          const result = codes(await check(w));
          expect(result.length, path).toBeGreaterThan(0);
          expect(
            result.every((code) =>
              [
                "url-encoding-ambiguous",
                "non-ascii-value",
                "production-looking",
              ].includes(code),
            ),
            path,
          ).toBe(true);
        }
      });

      it("still accepts words that only contain them, in plain and encoded form", async () => {
        const w = fresh();
        w.define(
          alone(
            (r) =>
              (r.credentialIssuers = [
                "http://127.0.0.1:9000/%6flive/%70roduct/Olive",
              ]),
          ),
        );
        expect((await check(w)).definitionAccepted).toBe(true);
      });
    });

    describe("mounted trees", () => {
      const dir = "tests/fixtures/toy-data";
      it("refuses a source that is a socket, pipe or device", async () => {
        const w = fresh();
        w.put(dir, { kind: "other" });
        expect(codes(await check(w))).toContain("mount-source-special");
      });

      it.each(["symlink", "other"] as const)(
        "refuses a descendant of kind %s, at any depth",
        async (kind) => {
          const w = fresh();
          w.put(`${dir}/a`, { kind: "directory" });
          w.put(`${dir}/a/b`, { kind: "directory" });
          w.put(`${dir}/a/b/c`, { kind });
          expect(codes(await check(w))).toContain("mount-descendant-refused");
        },
      );

      it("accepts a tree of plain files and directories", async () => {
        const w = fresh();
        w.put(`${dir}/a`, { kind: "directory" });
        w.put(`${dir}/a/seed.json`, { kind: "file", text: "{}" });
        expect((await check(w)).definitionAccepted).toBe(true);
      });

      it("refuses a tree with more than 10,000 entries or deeper than 32 levels", async () => {
        const wide = fresh();
        for (let i = 0; i <= 10_000; i++)
          wide.put(`${dir}/f${i}`, { kind: "file", size: 1 });
        expect(codes(await check(wide))).toContain("mount-tree-too-large");
        const deep = fresh();
        let at = dir;
        for (let i = 1; i <= 33; i++) {
          at += `/d${i}`;
          deep.put(at, { kind: "directory" });
        }
        expect(codes(await check(deep))).toContain("mount-tree-too-large");
        const ok = fresh();
        at = dir;
        for (let i = 1; i <= 30; i++) {
          at += `/d${i}`;
          ok.put(at, { kind: "directory" });
        }
        expect((await check(ok)).definitionAccepted).toBe(true);
      });

      it("refuses a fixture-path environment value with a bad tree", async () => {
        const w = fresh();
        w.put(`${dir}/x`, { kind: "symlink" });
        w.define(
          alone(
            (r) => (
              (r.mounts = []),
              (r.environment = [
                { name: "DATA_DIR", kind: "fixture-path", value: dir },
              ])
            ),
          ),
        );
        expect(codes(await check(w))).toEqual(["environment-outside-fixtures"]);
      });

      it("walks each mounted source once", async () => {
        const w = fresh();
        let listed = 0;
        const list = w.deps.fs.list;
        w.deps.fs.list = async (...args) => (listed++, list(...args));
        await check(w);
        expect(listed).toBe(1);
      });
    });

    describe("the definition file is checked as opened", () => {
      it("refuses a path that resolves differently after the read", async () => {
        const w = fresh();
        const real = w.deps.fs.realpath;
        const seen = new Map<string, number>();
        w.deps.fs.realpath = async (file) => {
          const count = (seen.get(file) ?? 0) + 1;
          seen.set(file, count);
          return file.endsWith("toy-shop.json") && count > 1
            ? platform === "win32"
              ? "D:\\elsewhere\\toy-shop.json"
              : "/elsewhere/toy-shop.json"
            : real(file);
        };
        expect(codes(await check(w))).toEqual(["definition-changed"]);
      });

      it.each([
        ["CHANGED", "definition-changed"],
        ["BOM", "definition-bom"],
        ["ELOOP", "definition-symlink"],
      ])("maps the reader's %s to %s", async (code, expected) => {
        const w = fresh();
        w.deps.fs.readText = async () => {
          throw Object.assign(new Error(code), { code });
        };
        expect(codes(await check(w))).toEqual([expected]);
      });

      it("passes the expected real path to the reader", async () => {
        const w = fresh();
        let seen = "";
        const read = w.deps.fs.readText;
        w.deps.fs.readText = async (file, max, real) => (
          (seen = real),
          read(file, max, real)
        );
        await check(w);
        expect(seen).toBe(
          pathFor(platform).join(
            w.root,
            ".graph",
            "defense",
            "targets",
            "toy-shop.json",
          ),
        );
      });
    });

    describe("names are refused when resolution is off", () => {
      it("sends nothing: a name is refused and an address literal still passes", async () => {
        const w = fresh();
        delete w.deps.resolve;
        const result = await check(w);
        expect(
          codes(result).every((code) => code === "name-resolution-disabled"),
        ).toBe(true);
        expect(result.reasons.length).toBeGreaterThan(0);
        expect(w.lookups).toEqual([]);
        w.define(
          alone(
            (r) => (
              (r.urls = ["http://127.0.0.1:3000/", "http://[::1]:3000/"]),
              (r.mounts = [])
            ),
          ),
        );
        expect((await check(w)).definitionAccepted).toBe(true);
        w.define(
          alone((r) => {
            r.urls = ["http://127.0.0.1:3000/"];
            r.redirects = ["http://app.localhost:3000/x"];
          }),
        );
        expect(codes(await check(w))).toEqual(
          ["redirect-leaves-loopback"].map(() => "name-resolution-disabled"),
        );
      });
    });
  },
);

describe("Windows path behaviour", () => {
  it("compares paths without regard to case on win32 only", () => {
    expect(isInside("C:\\Proj", "c:\\proj\\Tests\\Fixtures", "win32")).toBe(
      true,
    );
    expect(isInside("C:\\Proj", "C:\\Project\\x", "win32")).toBe(false);
    expect(isInside("C:\\Proj", "D:\\Proj\\x", "win32")).toBe(false);
    expect(isInside("C:\\Proj", "C:\\Proj\\..\\Other", "win32")).toBe(false);
    expect(isInside("/proj", "/Proj/x", "posix")).toBe(false);
    expect(isInside("/proj", "/proj/x", "posix")).toBe(true);
    expect(isInside("/proj", "/project/x", "posix")).toBe(false);
    expect(samePath("C:\\A\\b", "c:\\a\\B", "win32")).toBe(true);
    expect(samePath("/A/b", "/a/B", "posix")).toBe(false);
  });

  it("drops the extended-length prefix of a native real path and refuses other device and UNC forms", () => {
    expect(normalizeReal("\\\\?\\C:\\Proj\\x", "win32")).toBe("C:\\Proj\\x");
    expect(normalizeReal("C:\\Proj\\x\\", "win32")).toBe("C:\\Proj\\x");
    expect(normalizeReal("\\\\?\\UNC\\srv\\share", "win32")).toBeUndefined();
    expect(normalizeReal("\\\\srv\\share\\x", "win32")).toBeUndefined();
    expect(normalizeReal("\\\\.\\COM1", "win32")).toBeUndefined();
    expect(normalizeReal("//srv/share", "win32")).toBeUndefined();
    expect(normalizeReal("relative", "posix")).toBeUndefined();
    expect(normalizeReal("/a/b/", "posix")).toBe("/a/b");
  });

  it("accepts a project whose real paths carry the native prefix and different case", async () => {
    const w = world("win32", { nativeReal: true });
    expect((await check(w)).decision).toBe("definition-acceptable");
    w.put("tests/fixtures/toy-data", {
      kind: "directory",
      real: "c:\\PROJ\\Tests\\Fixtures\\Toy-Data",
    });
    expect((await check(w)).decision).toBe("definition-acceptable");
  });

  it("matches fixture folders without regard to case on win32 but not on posix", async () => {
    const win = world("win32");
    win.put("Tests/Fixtures/toy-data", { kind: "directory" });
    win.define(
      edit(
        (r) => ((r.mounts as Json[])[0]!.source = "Tests/Fixtures/toy-data"),
      ),
    );
    expect((await check(win)).decision).toBe("definition-acceptable");
    const posix = world("posix");
    posix.put("Tests/Fixtures/toy-data", { kind: "directory" });
    posix.define(
      edit(
        (r) => ((r.mounts as Json[])[0]!.source = "Tests/Fixtures/toy-data"),
      ),
    );
    expect(codes(await check(posix))).toEqual(["mount-outside-fixtures"]);
  });

  it("refuses Windows-only escapes in every mount source, on every platform", () => {
    for (const source of [
      "tests/fixtures/CON",
      "tests/fixtures/com1.txt",
      "tests/fixtures/a.",
      "tests/fixtures/a ",
      "tests/fixtures/a:b",
      "C:foo",
      "\\\\?\\C:\\x",
      "\\\\.\\pipe\\x",
      "/\\x",
    ])
      expect(mountSourceProblem(source), source).toBeDefined();
    expect(mountSourceProblem("tests/fixtures/toy-data")).toBeUndefined();
  });

  it("builds the definition path with the platform's separator and reads no file modes", async () => {
    const w = world("win32");
    const seen: string[] = [];
    const lstat = w.deps.fs.lstat;
    w.deps.fs.lstat = async (file) => (seen.push(file), lstat(file));
    await check(w);
    expect(seen[0]).toBe("C:\\Proj\\.graph\\defense\\targets\\toy-shop.json");
    expect(Object.keys((await lstat(seen[0]!)) ?? {}).sort()).toEqual([
      "kind",
      "size",
    ]);
  });

  it("states the junction rule: a link of any kind is refused by kind or by real path", async () => {
    const w = world("win32");
    w.put(".graph/defense", {
      kind: "directory",
      real: "C:\\Elsewhere\\defense",
    });
    w.put(".graph/defense/targets/toy-shop.json", {
      kind: "file",
      text: JSON.stringify(GOOD),
      real: "C:\\Elsewhere\\defense\\targets\\toy-shop.json",
    });
    expect(codes(await check(w))).toEqual(["definition-outside-project"]);
  });
});

describe("the check never touches the network or runs anything", () => {
  const dir = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "src",
    "defense",
  );
  const imports = readdirSync(dir)
    .filter((file) => file.endsWith(".ts"))
    .map((file) => [file, readFileSync(path.join(dir, file), "utf8")] as const);

  it("imports no network, process or socket module, apart from the one resolver", () => {
    for (const [file, text] of imports) {
      const modules = [...text.matchAll(/from "([^"]+)"/g)].map(
        (match) => match[1]!,
      );
      for (const name of modules.filter((m) =>
        /^node:(net|http|https|http2|tls|dgram|child_process|worker_threads|cluster|vm)$/.test(
          m,
        ),
      ))
        throw new Error(`${file} imports ${name}`);
      if (file !== "node-deps.ts")
        expect(modules, file).not.toContain("node:dns/promises");
    }
  });

  it("calls only the injected resolver, and only through node-deps.ts", () => {
    for (const [file, text] of imports) {
      if (file === "node-deps.ts") continue;
      expect(text, file).not.toMatch(
        /(?<![.\w])(?:fetch|XMLHttpRequest|WebSocket|spawn|exec|execFile|fork)\s*\(/,
      );
    }
  });
});
