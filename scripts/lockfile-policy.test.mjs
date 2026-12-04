import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";

// The evaluation receipts pin the root lockfile's third-party resolutions, but
// skip every key under packages/, so a dependency nested in a workspace (for
// example packages/engine/node_modules/...) can change its source unseen.
// This policy covers every installed entry in every tracked lockfile.
const root = path.resolve(import.meta.dirname, "..");
const lockfiles = [
  "package-lock.json",
  "evaluation/guest-runtime/package-lock.json",
  "evaluation/infrastructure-runtime/package-lock.json",
];
const registry = "https://registry.npmjs.org/";
const sha512 = /^sha512-[A-Za-z0-9+/]{86}==$/;

function lockfileViolations(lock) {
  const problems = [];
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    const at = key.lastIndexOf("node_modules/");
    if (at === -1) continue;
    const name = key.slice(at + "node_modules/".length);
    if (entry.link) {
      // Only the root's links to this repository's own workspaces.
      if (
        key !== `node_modules/${name}` ||
        !name.startsWith("@agile-graph/") ||
        entry.resolved !== `packages/${name.slice("@agile-graph/".length)}`
      )
        problems.push(`${key}: link to ${entry.resolved}`);
      continue;
    }
    const tarball = `${registry}${name}/-/${name.split("/").pop()}-${entry.version}.tgz`;
    if (entry.resolved !== tarball)
      problems.push(`${key}: resolved ${entry.resolved} is not ${tarball}`);
    if (typeof entry.integrity !== "string" || !sha512.test(entry.integrity))
      problems.push(`${key}: integrity is not one sha512 digest`);
  }
  return problems;
}

test("every tracked lockfile installs only npm registry tarballs", () => {
  for (const file of lockfiles) {
    const lock = JSON.parse(readFileSync(path.join(root, file), "utf8"));
    assert.deepEqual(lockfileViolations(lock), [], file);
  }
});

test("the policy reaches dependencies nested in a workspace", () => {
  const base = {
    version: "1.0.0",
    resolved: `${registry}@scope/pkg/-/pkg-1.0.0.tgz`,
    integrity: `sha512-${"A".repeat(86)}==`,
  };
  const key = "packages/engine/node_modules/@scope/pkg";
  const check = (entry) =>
    lockfileViolations({ packages: { [key]: { ...base, ...entry } } });
  assert.deepEqual(check({}), []);
  assert.equal(check({ resolved: "https://mirror.invalid/pkg.tgz" }).length, 1);
  assert.equal(
    check({ resolved: `${registry}other/-/other-1.0.0.tgz` }).length,
    1,
  );
  assert.equal(check({ integrity: "sha1-AAAA" }).length, 1);
  assert.equal(check({ integrity: undefined }).length, 1);
  assert.equal(check({ link: true, resolved: "../../outside" }).length, 1);
  assert.deepEqual(
    lockfileViolations({
      packages: {
        "node_modules/@agile-graph/engine": {
          link: true,
          resolved: "packages/engine",
        },
      },
    }),
    [],
  );
});

test("no tracked .npmrc overrides the registry", () => {
  const tracked = execFileSync("git", ["ls-files", "-z"], {
    cwd: root,
    encoding: "utf8",
  })
    .split("\0")
    .filter((file) => /(^|\/)\.(npmrc|yarnrc(\.yml)?)$/.test(file));
  assert.deepEqual(tracked, []);
});
