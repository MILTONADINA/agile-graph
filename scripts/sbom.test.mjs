// The CycloneDX SBOMs the release workflow attaches: each names its published
// package as the subject and keeps that package's runtime graph, including
// the engine's optional peers.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { subjectSbom, workspaceSbom } from "./sbom.mjs";

for (const workspace of ["packages/contracts", "packages/engine"]) {
  test(`${workspace} SBOM names the published package as its subject`, async () => {
    const {
      name,
      version,
      devDependencies = {},
      peerDependencies = {},
    } = JSON.parse(
      await readFile(
        new URL(`../${workspace}/package.json`, import.meta.url),
        "utf8",
      ),
    );
    const bom = workspaceSbom(workspace);
    assert.equal(bom.bomFormat, "CycloneDX");
    assert.ok(bom.specVersion);
    assert.equal(bom.metadata.component["bom-ref"], `${name}@${version}`);
    assert.equal(
      bom.metadata.component.purl,
      `pkg:npm/${name.replace("@", "%40")}@${version}`,
    );
    const names = new Set(bom.components.map((component) => component.name));
    assert.ok(!names.has(name), "the subject is not also a component");
    assert.ok(!names.has("eslint") && !names.has("vitest"));
    for (const dependency of Object.keys(devDependencies))
      if (!(dependency in peerDependencies))
        assert.ok(!names.has(dependency), `dev-only ${dependency} is listed`);
    for (const peer of Object.keys(peerDependencies))
      assert.ok(names.has(peer), `optional peer ${peer} is missing`);
    const refs = new Set([
      bom.metadata.component["bom-ref"],
      ...bom.components.map((component) => component["bom-ref"]),
    ]);
    assert.equal(refs.size, bom.components.length + 1, "repeated bom-ref");
    assert.equal(
      new Set(bom.dependencies.map((entry) => entry.ref)).size,
      bom.dependencies.length,
      "repeated dependency ref",
    );
    for (const entry of bom.dependencies) {
      assert.ok(refs.has(entry.ref), `dangling dependency ref ${entry.ref}`);
      for (const ref of entry.dependsOn ?? [])
        assert.ok(refs.has(ref), `dangling dependsOn ref ${ref}`);
    }
  });
}

test("subjectSbom drops the root and what only the root reaches", () => {
  const bom = subjectSbom(
    {
      bomFormat: "CycloneDX",
      metadata: { component: { "bom-ref": "root@1" } },
      components: [
        { "bom-ref": "pkg@2", name: "pkg" },
        { "bom-ref": "dep@3", name: "dep" },
        { "bom-ref": "tool@4", name: "tool" },
      ],
      dependencies: [
        { ref: "root@1", dependsOn: ["pkg@2", "tool@4"] },
        { ref: "pkg@2", dependsOn: ["dep@3", "@types/x@5"] },
        { ref: "dep@3", dependsOn: [] },
        { ref: "tool@4", dependsOn: [] },
        { ref: "@types/x@5", dependsOn: [] },
      ],
    },
    "pkg",
    "2",
    ["@types/x"],
  );
  assert.equal(bom.metadata.component.name, "pkg");
  assert.deepEqual(
    bom.components.map((component) => component.name),
    ["dep"],
  );
  assert.deepEqual(
    bom.dependencies.map((entry) => entry.ref),
    ["pkg@2", "dep@3"],
  );
  assert.throws(() => subjectSbom(bom, "absent", "1"), /missing/);
});

test("subjectSbom merges a package npm lists at several install paths", () => {
  const bom = subjectSbom(
    {
      bomFormat: "CycloneDX",
      components: [
        { "bom-ref": "pkg@1", name: "pkg" },
        { "bom-ref": "a@1", name: "a" },
        { "bom-ref": "b@1", name: "b" },
        { "bom-ref": "dup@1", name: "dup" },
        { "bom-ref": "dup@1", name: "dup" },
        { "bom-ref": "x@1", name: "x" },
        { "bom-ref": "x@2", name: "x" },
      ],
      dependencies: [
        { ref: "pkg@1", dependsOn: ["a@1", "b@1"] },
        { ref: "a@1", dependsOn: ["dup@1"] },
        { ref: "b@1", dependsOn: ["dup@1"] },
        { ref: "dup@1", dependsOn: ["x@1"] },
        { ref: "dup@1", dependsOn: ["x@2"] },
        { ref: "x@1", dependsOn: [] },
        { ref: "x@2", dependsOn: [] },
      ],
    },
    "pkg",
    "1",
  );
  assert.deepEqual(
    bom.components.map((component) => component["bom-ref"]),
    ["a@1", "b@1", "dup@1", "x@1", "x@2"],
  );
  assert.deepEqual(
    bom.dependencies.find((entry) => entry.ref === "dup@1").dependsOn,
    ["x@1", "x@2"],
  );
  assert.equal(bom.dependencies.length, 6);
});
