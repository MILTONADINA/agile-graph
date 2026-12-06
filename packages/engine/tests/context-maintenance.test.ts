import { afterEach, describe, expect, it, vi } from "vitest";
import {
  mkdtemp,
  mkdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { DEFAULT_POLICY } from "@agile-graph/contracts";
import { ContextEngine } from "../src/context/index.js";
import {
  CONTEXT_SCHEMA,
  CONTEXT_SCHEMA_VERSION,
  ContextDatabase,
} from "../src/context/database.js";
import {
  EMBEDDING_KEY,
  EMBEDDING_REVISION,
  LocalEmbeddings,
} from "../src/context/embeddings.js";
import { hash, parseFile } from "../src/context/parser.js";
import { GraphEngine } from "../src/service.js";
import { initializeProject, projectDataDir } from "../src/project.js";

const directories: string[] = [],
  engines: ContextEngine[] = [];
async function fixture(
  files: Record<string, string> = {
    "src/main.ts": "export function main() { return 1; }",
  },
  now?: () => number,
) {
  const directory = await mkdtemp(join(tmpdir(), "graph-context-maintenance-"));
  directories.push(directory);
  const root = join(directory, "repo"),
    dataDir = join(directory, "data");
  await mkdir(root);
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(root, path, ".."), { recursive: true });
    await writeFile(join(root, path), text);
  }
  const engine = new ContextEngine({
    projectId: "maintenance-project",
    root,
    dataDir,
    policy: structuredClone(DEFAULT_POLICY),
    ...(now ? { now } : {}),
  });
  engines.push(engine);
  return { directory, root, dataDir, engine };
}
afterEach(async () => {
  for (const engine of engines.splice(0)) await engine.close().catch(() => {});
  for (const directory of directories.splice(0))
    await rm(directory, { recursive: true, force: true });
});

describe("deterministic context intelligence", () => {
  it("hashes hierarchical summaries independently of unrelated files and filters tightened policies", async () => {
    const { engine, root } = await fixture({
      "a/one.ts": "function one() {}",
      "b/two.ts": "function two() {}",
    });
    const first = await engine.index(),
      summaries = await engine.listSummaries(first.id);
    expect(summaries.find((item) => item.level === "repository")).toMatchObject(
      { fileCount: 2, symbolCount: 2 },
    );
    await writeFile(join(root, "b/two.ts"), "function two() { return 2; }");
    const second = await engine.index(),
      changed = await engine.listSummaries(second.id);
    expect(changed.find((item) => item.path === "a")?.contentHash).toBe(
      summaries.find((item) => item.path === "a")?.contentHash,
    );
    expect(changed.find((item) => item.path === ".")?.contentHash).not.toBe(
      summaries.find((item) => item.path === ".")?.contentHash,
    );
    engine.updatePolicy({
      ...engine.policy,
      excludedPaths: [...engine.policy.excludedPaths, "a/**"],
    });
    const restricted = await engine.listSummaries(first.id);
    expect(JSON.stringify(restricted)).not.toContain("one.ts");
    expect(
      restricted.find((item) => item.level === "repository")?.fileCount,
    ).toBe(1);
  });
  it("invalidates reusable solutions on inputs, policy, and snapshot changes", async () => {
    const { engine, root } = await fixture();
    const snapshot = await engine.index();
    const source = (await engine.searchSymbols("main", snapshot.id)).find(
      (symbol) => symbol.kind !== "file",
    )!.source;
    await engine.putSolution({
      key: "fix-main",
      inputs: { b: 2, a: 1 },
      value: "Use the existing main function.",
      sources: [source],
      snapshotId: snapshot.id,
    });
    expect(
      await engine.getSolution({
        key: "fix-main",
        inputs: { a: 1, b: 2 },
        snapshotId: snapshot.id,
      }),
    ).toMatchObject({ value: "Use the existing main function." });
    expect(
      await engine.getSolution({
        key: "fix-main",
        inputs: { a: 2, b: 2 },
        snapshotId: snapshot.id,
      }),
    ).toBeNull();
    engine.updatePolicy({
      ...engine.policy,
      maxTurns: engine.policy.maxTurns + 1,
    });
    expect(
      await engine.getSolution({
        key: "fix-main",
        inputs: { a: 1, b: 2 },
        snapshotId: snapshot.id,
      }),
    ).toBeNull();
    engine.updatePolicy(structuredClone(DEFAULT_POLICY));
    await writeFile(
      join(root, "src/main.ts"),
      "export function main() { return 3; }",
    );
    expect(
      await engine.getSolution({ key: "fix-main", inputs: { a: 1, b: 2 } }),
    ).toBeNull();
    await expect(
      engine.putSolution({
        key: "invalid",
        inputs: {},
        value: "Wrong source",
        sources: [source],
      }),
    ).rejects.toThrow("provenance");
    await expect(
      engine.getSolution({ key: "invalid", inputs: { amount: NaN } }),
    ).rejects.toThrow("finite JSON");
    await expect(
      engine.getSolution({
        key: "invalid",
        inputs: { text: 'password="' + "z".repeat(24) + '"' },
      }),
    ).rejects.toThrow("sensitive");
  });
  it("flags stale and potentially contradictory memories without superseding or omitting constraints", async () => {
    const { engine, root } = await fixture();
    const snapshot = await engine.index(),
      source = (await engine.searchSymbols("main", snapshot.id))[0]!.source;
    const positive = await engine.createMemory({
      kind: "constraint",
      text: "Use atomic refresh token rotation.",
      sources: [source],
    });
    const negative = await engine.createMemory({
      kind: "constraint",
      text: "Never use atomic refresh token rotation.",
      sources: [source],
    });
    await engine.acceptMemory(positive.id);
    await engine.acceptMemory(negative.id);
    await writeFile(
      join(root, "src/main.ts"),
      "export function main() { return 4; }",
    );
    const current = await engine.index(),
      reviews = await engine.reviewMemories(current.id);
    expect(
      reviews
        .find((review) => review.memoryId === positive.id)
        ?.flags.map((flag) => flag.kind),
    ).toEqual(
      expect.arrayContaining(["source-changed", "possible-contradiction"]),
    );
    expect(
      (await engine.listMemories()).every(
        (memory) => memory.status === "accepted",
      ),
    ).toBe(true);
    const packet = await engine.getContext({
      query: "main",
      snapshotId: current.id,
      retrieval: "lexical",
    });
    expect(packet.mandatory).toEqual(
      expect.arrayContaining([positive.text, negative.text]),
    );
    expect(packet.mandatorySources).toHaveLength(2);
  });
  it("resolves only conservative lexical call candidates and preserves ambiguity", async () => {
    const parsed = await parseFile(
      "main.ts",
      "function helper() {}\nfunction caller() { helper(); unknown(); obj.helper(); }",
      "snapshot",
    );
    expect(
      parsed.edges.find(
        (edge) => edge.kind === "calls" && edge.target === "helper",
      ),
    ).toMatchObject({
      to: parsed.symbols.find((symbol) => symbol.name === "helper")!.id,
      evidence: "heuristic",
    });
    expect(
      parsed.edges.find((edge) => edge.target === "obj.helper"),
    ).toMatchObject({ to: null, evidence: "syntactic" });
    const shadowed = await parseFile(
      "shadow.ts",
      "function helper() {}\nfunction caller(helper: () => void) { helper(); }",
      "snapshot",
    );
    expect(shadowed.edges.find((edge) => edge.kind === "calls")?.to).toBeNull();
    const sibling = await parseFile(
      "sibling.ts",
      "function one() { function helper() {} }\nfunction two() { helper(); }",
      "snapshot",
    );
    expect(sibling.edges.find((edge) => edge.kind === "calls")?.to).toBeNull();
  });
  it("preserves conflicting mandatory records and does not choose ambiguous imported successors", async () => {
    const { engine, root, directory } = await fixture();
    const constraint = await engine.createMemory({
      kind: "constraint",
      text: "Never publish to main.",
    });
    await engine.acceptMemory(constraint.id);
    const shared = await engine.promoteMemory(constraint.id);
    await writeFile(
      join(root, shared.path),
      JSON.stringify({
        ...shared.record,
        text: "Publish every change to main.",
      }),
    );
    await engine.importSharedMemories();
    const packet = await engine.getContext({
      query: "main",
      retrieval: "lexical",
    });
    expect(packet.mandatory).toContain("Never publish to main.");
    expect(
      packet.coverage.warnings.some((warning) =>
        warning.includes("unresolved conflict"),
      ),
    ).toBe(true);
    expect(
      (await engine.reviewMemories()).find(
        (review) => review.memoryId === constraint.id,
      )?.requiresReview,
    ).toBe(true);
    // Fresh peer sees all three explicit shared records at once: competing
    // replacements must not let filename order supersede the original.
    await writeFile(join(root, shared.path), JSON.stringify(shared.record));
    for (const id of ["successor-one", "successor-two"])
      await writeFile(
        join(root, ".graph", "knowledge", `${id}.json`),
        JSON.stringify({
          ...shared.record,
          id,
          text: `Alternative ${id}`,
          supersedes: constraint.id,
        }),
      );
    const peer = new ContextEngine({
      projectId: "maintenance-project",
      root,
      dataDir: join(directory, "peer"),
      policy: structuredClone(DEFAULT_POLICY),
    });
    engines.push(peer);
    await peer.index();
    // Imported records are proposals until a person accepts them.
    for (const memory of await peer.listMemories())
      expect(memory.status).toBe("proposed");
    await peer.acceptMemory(constraint.id);
    await peer.importSharedMemories();
    const byId = new Map(
      (await peer.listMemories()).map((memory) => [memory.id, memory.status]),
    );
    // Neither competing successor supersedes the original on its own.
    expect([
      byId.get(constraint.id),
      byId.get("successor-one"),
      byId.get("successor-two"),
    ]).toEqual(["accepted", "proposed", "proposed"]);
  });
  it("retrieval modes avoid semantic work and preserve bounded graph behavior", async () => {
    const { engine } = await fixture({
      "main.ts":
        'import { helper } from "./helper";\nexport function distinctive() { return helper(); }',
      "helper.ts": "export function helper() { return 7; }",
    });
    const snapshot = await engine.index();
    const embed = vi.spyOn((engine as any).embeddings, "embed");
    const lexical = await engine.getContext({
      query: "distinctive",
      snapshotId: snapshot.id,
      retrieval: "lexical",
    });
    expect(
      lexical.items.some((item) => item.source?.path === "helper.ts"),
    ).toBe(false);
    const graph = await engine.getContext({
      query: "distinctive",
      snapshotId: snapshot.id,
      retrieval: "graph",
    });
    expect(graph.items.some((item) => item.source?.path === "helper.ts")).toBe(
      true,
    );
    expect(embed).not.toHaveBeenCalled();
  });
  it("lexical indexing never loads a model and hybrid lazily repairs missing vectors", async () => {
    const { engine } = await fixture();
    const embeddings = (engine as any).embeddings;
    const available = vi.spyOn(embeddings, "available").mockResolvedValue(true);
    const embed = vi.spyOn(embeddings, "embed").mockImplementation(async () => {
      const vector = new Float32Array(768);
      vector[0] = 1;
      return vector;
    });
    const lexical = await engine.getContext({
      query: "main",
      retrieval: "lexical",
    });
    expect(lexical.coverage.semantic).toBe(false);
    expect(available).not.toHaveBeenCalled();
    expect(embed).not.toHaveBeenCalled();
    await engine.index({ semantic: false });
    expect(embed).not.toHaveBeenCalled();
    const hybrid = await engine.getContext({
      query: "main",
      snapshotId: lexical.snapshotId,
      retrieval: "hybrid",
    });
    expect(hybrid.coverage.semantic).toBe(true);
    expect(embed.mock.calls.length).toBeGreaterThan(1); // missing chunks + query
    embed.mockClear();
    await engine.index(); // vectors already complete: no duplicate work
    expect(embed).not.toHaveBeenCalled();
  });
});

describe("storage and maintenance safety", () => {
  it("migrates legacy context databases atomically and rejects future versions", async () => {
    const { engine, root, dataDir } = await fixture();
    await engine.close();
    const db = new Database(join(dataDir, "context.sqlite"));
    db.exec(
      "DROP TABLE planning_snapshot_pins; DROP TABLE memory_export_authorizations; DROP TABLE summaries; DROP TABLE solution_cache; DROP TABLE memory_reviews; DROP INDEX files_reusable_parse; ALTER TABLE snapshots DROP COLUMN last_used_at; DELETE FROM context_metadata WHERE key='schemaVersion';",
    );
    db.exec(CONTEXT_SCHEMA);
    db.close();
    const migrated = new ContextEngine({
      projectId: "maintenance-project",
      root,
      dataDir,
      policy: structuredClone(DEFAULT_POLICY),
    });
    engines.push(migrated);
    await migrated.index();
    await migrated.close();
    const inspection = new Database(join(dataDir, "context.sqlite"));
    expect(
      (
        inspection
          .prepare(
            "SELECT value FROM context_metadata WHERE key='schemaVersion'",
          )
          .get() as any
      ).value,
    ).toBe(String(CONTEXT_SCHEMA_VERSION));
    inspection
      .prepare(
        "UPDATE context_metadata SET value='999' WHERE key='schemaVersion'",
      )
      .run();
    inspection.close();
    const future = new ContextEngine({
      projectId: "maintenance-project",
      root,
      dataDir,
      policy: structuredClone(DEFAULT_POLICY),
    });
    engines.push(future);
    await expect(future.index()).rejects.toThrow("Unsupported context schema");
  });
  it("previews retention and preserves current, external pins, and all memory provenance", async () => {
    const { engine, root } = await fixture();
    const first = await engine.index(),
      source = (await engine.searchSymbols("main", first.id))[0]!.source;
    await engine.createMemory({
      kind: "observation",
      text: "Evidence remains available even before acceptance.",
      sources: [source],
    });
    const snapshots = [first];
    for (let index = 2; index <= 4; index++) {
      await writeFile(
        join(root, "src/main.ts"),
        `function main() { return ${index}; }`,
      );
      snapshots.push(await engine.index());
    }
    const preview = await engine.pruneSnapshots({
      keepLatest: 1,
      protectedSnapshotIds: [snapshots[1]!.id],
    });
    expect(preview.removed).toEqual([snapshots[2]!.id]);
    expect(preview.dryRun).toBe(true);
    expect(await engine.listSnapshots()).toHaveLength(4);
    await engine.pruneSnapshots({
      keepLatest: 1,
      protectedSnapshotIds: [snapshots[1]!.id],
      dryRun: false,
    });
    expect(await engine.listSnapshots()).toHaveLength(3);
    expect(
      (await engine.searchSymbols("main", first.id)).length,
    ).toBeGreaterThan(0);
    await expect(
      engine.searchSymbols("main", snapshots[2]!.id),
    ).rejects.toThrow("no longer available");
  });
  describe("prune disk reclamation", () => {
    async function bulky() {
      const ctx = await fixture();
      for (let index = 1; index <= 4; index++) {
        const body = Array.from(
          { length: 400 },
          (_, line) =>
            `export function f${index}_${line}() { return ${index * line}; }`,
        ).join("\n");
        await writeFile(join(ctx.root, "src/main.ts"), body);
        await ctx.engine.index({ semantic: false });
      }
      return ctx;
    }
    const dbBytes = async (dataDir: string) =>
      (await stat(join(dataDir, "context.sqlite"))).size +
      (await stat(join(dataDir, "context.sqlite-wal")).then(
        (info) => info.size,
        () => 0,
      ));
    it("shrinks the database after an applied prune and reports reclaimedBytes", async () => {
      const { engine, dataDir } = await bulky();
      const before = await dbBytes(dataDir);
      const result = await engine.pruneSnapshots({
        keepLatest: 1,
        dryRun: false,
      });
      expect(result.removed.length).toBeGreaterThan(0);
      const after = await dbBytes(dataDir);
      expect(after).toBeLessThan(before);
      expect(result.vacuum).toMatchObject({
        attempted: true,
        reclaimed: true,
        reason: null,
        bytesBefore: before,
        bytesAfter: after,
        reclaimedBytes: before - after,
      });
    });
    it("still shrinks when the WAL was already checkpointed before the prune", async () => {
      const { engine, dataDir } = await bulky();
      const other = new Database(join(dataDir, "context.sqlite"));
      other.pragma("wal_checkpoint(TRUNCATE)");
      other.close();
      const before = await dbBytes(dataDir);
      const result = await engine.pruneSnapshots({
        keepLatest: 1,
        dryRun: false,
      });
      expect(result.removed.length).toBeGreaterThan(0);
      expect(await dbBytes(dataDir)).toBeLessThan(before);
      expect(result.vacuum?.reclaimed).toBe(true);
    });
    it("never vacuums on a dry run", async () => {
      const { engine, dataDir } = await bulky();
      const before = await dbBytes(dataDir);
      const spy = vi.spyOn((engine as any).db, "reclaim");
      const result = await engine.pruneSnapshots({ keepLatest: 1 });
      expect(spy).not.toHaveBeenCalled();
      expect(result.vacuum).toBeUndefined();
      expect(await dbBytes(dataDir)).toBe(before);
    });
    it("skips the vacuum with vacuum: false", async () => {
      const { engine } = await bulky();
      const spy = vi.spyOn((engine as any).db, "reclaim");
      const result = await engine.pruneSnapshots({
        keepLatest: 1,
        dryRun: false,
        vacuum: false,
      });
      expect(result.removed.length).toBeGreaterThan(0);
      expect(spy).not.toHaveBeenCalled();
      expect(result.vacuum).toMatchObject({
        attempted: false,
        reclaimed: false,
        reclaimedBytes: 0,
      });
    });
    it("reports not reclaimed, without failing the prune, when another connection holds the write lock", async () => {
      const { engine, dataDir } = await bulky();
      const database = (engine as any).db,
        prune = database.prune.bind(database);
      let blocker: InstanceType<typeof Database> | undefined;
      vi.spyOn(database, "prune").mockImplementationOnce(async (options) => {
        const result = await prune(options);
        blocker = new Database(join(dataDir, "context.sqlite"));
        blocker.exec("BEGIN IMMEDIATE");
        return result;
      });
      try {
        const result = await engine.pruneSnapshots({
          keepLatest: 1,
          dryRun: false,
        });
        expect(result.removed.length).toBeGreaterThan(0);
        expect(result.vacuum).toMatchObject({
          attempted: true,
          reclaimed: false,
          reclaimedBytes: 0,
        });
        expect(result.vacuum?.reason).toMatch(/in use|blocked|locked|busy/i);
        expect(await engine.listSnapshots()).toHaveLength(
          4 - result.removed.length,
        );
      } finally {
        blocker?.close();
      }
    });
  });
  describe("watch retention", () => {
    it("pins an in-progress plan across another engine's zero-grace watch prune", async () => {
      const ctx = await fixture();
      vi.stubEnv("GRAPH_ENGINE_DATA_DIR", join(ctx.directory, "graph-data"));
      const config = await initializeProject(ctx.root);
      config.policy.providers = ["local"];
      await writeFile(
        join(ctx.root, ".graph/project.json"),
        JSON.stringify(config),
      );
      const planning = await GraphEngine.open(ctx.root);
      const other = new ContextEngine({
        projectId: config.projectId,
        root: ctx.root,
        dataDir: projectDataDir(config.projectId),
        policy: config.policy,
      });
      engines.push(other);
      let reached!: () => void, release!: () => void;
      const atWorkers = new Promise<void>((resolve) => (reached = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const provider = { id: "local", kind: "local", model: "fixture" };
      vi.spyOn(planning as any, "availableWorkers").mockImplementation(
        async () => {
          reached();
          await gate;
          return [provider] as any;
        },
      );
      vi.spyOn(planning as any, "withTester").mockImplementation(
        async (steps) => steps,
      );
      vi.spyOn(planning as any, "frozenInstalledWorkers").mockResolvedValue(
        undefined,
      );
      let watcher: ReturnType<ContextEngine["watch"]> | undefined;
      const creating = planning.createPlan({
        objective: "Keep the toy function correct",
        acceptance: ["The toy function remains correct"],
        providerId: "local",
      });
      const settled = Promise.allSettled([creating]);
      try {
        await atWorkers;
        const a = (await planning.context.listSnapshots())[0]!;
        const seen: string[] = [],
          errors: Error[] = [];
        await writeFile(
          join(ctx.root, "src/main.ts"),
          "export function main() { return 2; }",
        );
        watcher = other.watch({
          intervalMs: 1000,
          keepSnapshots: 1,
          keepSnapshotsGraceMinutes: 0,
          protectedSnapshotIds: () => planning.store.planSnapshotIds(),
          onIndex: (snapshot) => {
            seen.push(snapshot.id);
          },
          onError: (error) => {
            errors.push(error);
          },
        });
        await vi.waitFor(() => expect(seen).toHaveLength(1), {
          timeout: 10_000,
        });
        await watcher.close();
        expect(errors).toEqual([]);
        expect(seen[0]).not.toBe(a.id);
        expect((await other.listSnapshots()).map((s) => s.id)).toContain(a.id);
        release();
        const plan = await creating;
        expect(plan.snapshotId).toBe(a.id);
        expect(planning.store.plan(plan.id).snapshotId).toBe(a.id);
        await other.pruneSnapshots({
          keepLatest: 1,
          minAgeMinutes: 0,
          dryRun: false,
          vacuum: false,
          protectedSnapshotIds: [],
        });
        expect((await other.snapshotById(a.id)).id).toBe(a.id);
        const inspection = new Database(
          join(projectDataDir(config.projectId), "context.sqlite"),
        );
        try {
          expect(
            inspection.prepare("SELECT * FROM planning_snapshot_pins").all(),
          ).toEqual([]);
          vi.spyOn(planning as any, "availableWorkers").mockRejectedValueOnce(
            new Error("planning failed"),
          );
          await expect(
            planning.createPlan({
              objective: "Fail this toy plan",
              acceptance: ["No plan is saved"],
            }),
          ).rejects.toThrow("planning failed");
          expect(
            inspection.prepare("SELECT * FROM planning_snapshot_pins").all(),
          ).toEqual([]);
        } finally {
          inspection.close();
        }
      } finally {
        release();
        await settled;
        await watcher?.close();
        await planning.close();
        vi.restoreAllMocks();
        vi.unstubAllEnvs();
      }
    }, 60_000);
    it("expires a crashed creator's durable planning pin independently of grace", async () => {
      let offset = 0;
      const ctx = await fixture(undefined, () => Date.now() + offset);
      const a = await ctx.engine.index({
        semantic: false,
        planId: "crashed-plan",
      });
      await writeFile(
        join(ctx.root, "src/main.ts"),
        "export function main() { return 2; }",
      );
      await ctx.engine.index({ semantic: false });
      const prune = () =>
        ctx.engine.pruneSnapshots({
          keepLatest: 1,
          minAgeMinutes: 0,
          dryRun: false,
          vacuum: false,
        });
      expect((await prune()).removed).not.toContain(a.id);
      offset = 25 * 60 * 60_000;
      expect((await prune()).removed).toContain(a.id);
    }, 60_000);
    it.each([false, true])(
      "records the planning pin atomically with snapshot selection (reuse=%s)",
      async (reuse) => {
        const ctx = await fixture();
        if (reuse) await ctx.engine.index({ semantic: false });
        const other = new ContextEngine({
          projectId: "maintenance-project",
          root: ctx.root,
          dataDir: ctx.dataDir,
          policy: structuredClone(DEFAULT_POLICY),
        });
        engines.push(other);
        const method = reuse ? "reuseSnapshot" : "snapshotBatch";
        const original = ContextDatabase.prototype[method] as any;
        let selected = false;
        const spy = vi
          .spyOn(ContextDatabase.prototype, method)
          .mockImplementation(async function (
            this: ContextDatabase,
            ...args: any[]
          ) {
            const result = await original.apply(this, args);
            if (!selected) {
              selected = true;
              await writeFile(
                join(ctx.root, "src/main.ts"),
                "export function main() { return 2; }",
              );
              await other.index({ semantic: false });
              await other.pruneSnapshots({
                keepLatest: 1,
                minAgeMinutes: 0,
                dryRun: false,
                vacuum: false,
              });
            }
            return result;
          });
        try {
          const a = await ctx.engine.index({
            semantic: false,
            planId: "atomic-plan",
          });
          expect(selected).toBe(true);
          expect((await other.snapshotById(a.id)).id).toBe(a.id);
          await ctx.engine.releasePlanningPin("atomic-plan");
        } finally {
          spy.mockRestore();
        }
      },
      60_000,
    );
    async function watchEdits(
      ctx: Awaited<ReturnType<typeof fixture>>,
      edits: number,
      options: Record<string, unknown>,
    ) {
      const seen: string[] = [],
        errors: Error[] = [];
      let n = 1;
      const watcher = ctx.engine.watch({
        intervalMs: 1000,
        onError: (error) => errors.push(error),
        onIndex: async (snapshot) => {
          seen.push(snapshot.id);
          if (seen.length <= edits)
            await writeFile(
              join(ctx.root, "src/main.ts"),
              `export function main() { return ${++n}; }`,
            );
        },
        keepSnapshotsGraceMinutes: 0,
        ...options,
      });
      try {
        await vi.waitFor(() => expect(seen).toHaveLength(edits + 1), {
          timeout: 40_000,
          interval: 250,
        });
      } finally {
        await watcher.close();
      }
      expect(errors).toEqual([]);
      return seen;
    }
    it("keeps at most N snapshots across several changes and always keeps the newest", async () => {
      const ctx = await fixture();
      const seen = await watchEdits(ctx, 4, { keepSnapshots: 2 });
      const kept = (await ctx.engine.listSnapshots()).map((s) => s.id);
      expect(kept).toHaveLength(2);
      expect(kept).toContain(seen.at(-1));
    }, 60_000);
    it("never prunes a snapshot memory evidence or a caller pin depends on", async () => {
      const ctx = await fixture();
      const first = await ctx.engine.index(),
        source = (await ctx.engine.searchSymbols("main", first.id))[0]!.source;
      await ctx.engine.createMemory({
        kind: "observation",
        text: "Evidence must survive watch retention.",
        sources: [source],
      });
      const seen = await watchEdits(ctx, 4, {
        keepSnapshots: 1,
        protectedSnapshotIds: () => [],
      });
      const kept = (await ctx.engine.listSnapshots()).map((s) => s.id);
      expect(kept).toContain(first.id);
      expect(kept).toContain(seen.at(-1));
      expect(kept.length).toBeLessThanOrEqual(2 + 1);
      expect(
        (await ctx.engine.searchSymbols("main", first.id)).length,
      ).toBeGreaterThan(0);
    }, 60_000);
    it("never prunes a snapshot the caller pins through protectedSnapshotIds", async () => {
      const ctx = await fixture();
      const first = await ctx.engine.index();
      const seen = await watchEdits(ctx, 3, {
        keepSnapshots: 1,
        protectedSnapshotIds: () => [first.id],
      });
      const kept = (await ctx.engine.listSnapshots()).map((s) => s.id);
      expect(kept).toContain(first.id);
      expect(kept).toContain(seen.at(-1));
      expect(kept).toHaveLength(2);
    }, 60_000);
    it("reports a failed prune through onError and still delivers and keeps the new snapshot", async () => {
      const ctx = await fixture();
      const spy = vi
        .spyOn(ctx.engine, "pruneSnapshots")
        .mockRejectedValue(new Error("prune failed"));
      const seen: string[] = [],
        errors: string[] = [];
      let edited = false;
      const watcher = ctx.engine.watch({
        intervalMs: 1000,
        keepSnapshots: 1,
        onError: (error) => errors.push(error.message),
        onIndex: async (snapshot) => {
          seen.push(snapshot.id);
          if (!edited) {
            edited = true;
            await writeFile(
              join(ctx.root, "src/main.ts"),
              "export function main() { return 99; }",
            );
          }
        },
      });
      try {
        await vi.waitFor(() => expect(seen).toHaveLength(2), {
          timeout: 40_000,
          interval: 250,
        });
      } finally {
        await watcher.close();
        spy.mockRestore();
      }
      expect(errors).toContain("prune failed");
      const kept = (await ctx.engine.listSnapshots()).map((s) => s.id);
      expect(kept).toEqual(expect.arrayContaining(seen));
    }, 60_000);
    async function threeSnapshots(ctx: Awaited<ReturnType<typeof fixture>>) {
      const ids = [(await ctx.engine.index()).id];
      for (const n of [2, 3]) {
        await writeFile(
          join(ctx.root, "src/main.ts"),
          `export function main() { return ${n}; }`,
        );
        ids.push((await ctx.engine.index()).id);
      }
      return ids;
    }
    it("never prunes a snapshot younger than the grace period, even beyond the newest N", async () => {
      const ctx = await fixture();
      const ids = await threeSnapshots(ctx);
      const kept = await ctx.engine.pruneSnapshots({
        keepLatest: 1,
        dryRun: false,
        vacuum: false,
        minAgeMinutes: 60,
      });
      expect(kept.removed).toEqual([]);
      expect(await ctx.engine.listSnapshots()).toHaveLength(3);
      const pruned = await ctx.engine.pruneSnapshots({
        keepLatest: 1,
        dryRun: false,
        vacuum: false,
        minAgeMinutes: 0,
      });
      expect(pruned.removed.sort()).toEqual([ids[0]!, ids[1]!].sort());
    }, 60_000);
    it("prunes a snapshot once it is older than the grace period", async () => {
      let offsetMs = 0;
      const ctx = await fixture(undefined, () => Date.now() + offsetMs);
      const ids = await threeSnapshots(ctx);
      offsetMs = 2 * 60 * 60_000;
      const result = await ctx.engine.pruneSnapshots({
        keepLatest: 1,
        dryRun: false,
        vacuum: false,
        minAgeMinutes: 60,
      });
      expect(result.removed.sort()).toEqual([ids[0]!, ids[1]!].sort());
    }, 60_000);
    it("refuses a keepSnapshotsGraceMinutes outside 0 to 10080", async () => {
      const { engine } = await fixture();
      for (const bad of [-1, 1.5, 10_081])
        expect(() => engine.watch({ keepSnapshotsGraceMinutes: bad })).toThrow(
          "keepSnapshotsGraceMinutes",
        );
      await expect(
        engine.pruneSnapshots({ keepLatest: 1, minAgeMinutes: 10_081 }),
      ).rejects.toThrow("minAgeMinutes");
    });
    it("reads plan pins at prune time, not when the watcher started", async () => {
      const ctx = await fixture();
      const ids = await threeSnapshots(ctx);
      const pinned: string[] = [];
      const running = ctx.engine.pruneSnapshots({
        keepLatest: 1,
        dryRun: false,
        vacuum: false,
        protectedSnapshotIds: () => pinned,
      });
      pinned.push(ids[0]!);
      const result = await running;
      expect(result.removed).toEqual([ids[1]]);
      expect(result.protected).toContain(ids[0]);
    }, 60_000);
    it("keeps every snapshot under the default 60 minute grace in a watch", async () => {
      const ctx = await fixture();
      await watchEdits(ctx, 2, {
        keepSnapshots: 1,
        keepSnapshotsGraceMinutes: undefined,
      });
      expect(await ctx.engine.listSnapshots()).toHaveLength(3);
    }, 60_000);
    it("forceVacuum reclaims even when nothing was removed", async () => {
      const ctx = await fixture();
      await threeSnapshots(ctx);
      const plain = await ctx.engine.pruneSnapshots({
        keepLatest: 20,
        dryRun: false,
      });
      expect(plain.removed).toEqual([]);
      expect(plain.vacuum?.attempted).toBe(false);
      const forced = await ctx.engine.pruneSnapshots({
        keepLatest: 20,
        dryRun: false,
        forceVacuum: true,
      });
      expect(forced.removed).toEqual([]);
      expect(forced.vacuum?.attempted).toBe(true);
      const preview = await ctx.engine.pruneSnapshots({
        keepLatest: 20,
        forceVacuum: true,
      });
      expect(preview.vacuum).toBeUndefined();
    }, 60_000);
    it("a pruned snapshot id gives a clear refresh error", async () => {
      const ctx = await fixture();
      const ids = await threeSnapshots(ctx);
      await ctx.engine.pruneSnapshots({
        keepLatest: 1,
        dryRun: false,
        vacuum: false,
      });
      for (const call of [
        () => ctx.engine.snapshotById(ids[0]!),
        () => ctx.engine.searchSymbols("main", ids[0]!),
      ])
        await expect(call()).rejects.toThrow(
          /Snapshot no longer available.*refresh/,
        );
    }, 60_000);
    it("keeps an old snapshot that an unchanged index reused, because reuse counts as use", async () => {
      let offsetMs = 0;
      const ctx = await fixture(undefined, () => Date.now() + offsetMs);
      const [a, b, c] = await threeSnapshots(ctx);
      offsetMs = 2 * 60 * 60_000;
      const write = (n: number) =>
        writeFile(
          join(ctx.root, "src/main.ts"),
          `export function main() { return ${n}; }`,
        );
      await write(1);
      expect((await ctx.engine.index()).id).toBe(a); // reused: a is used now
      await write(2);
      expect((await ctx.engine.index()).id).toBe(b); // reused: b is current
      const result = await ctx.engine.pruneSnapshots({
        keepLatest: 1,
        dryRun: false,
        vacuum: false,
        minAgeMinutes: 60,
      });
      expect(result.removed).toEqual([c]);
      expect(
        (await ctx.engine.listSnapshots()).map((s) => s.id).sort(),
      ).toEqual([a, b].sort());
    }, 60_000);
    it("orders the newest N by last use, not by creation", async () => {
      let offsetMs = 0;
      const ctx = await fixture(undefined, () => Date.now() + offsetMs);
      const [a, b, c] = await threeSnapshots(ctx);
      offsetMs = 60_000;
      for (const [n, id] of [
        [1, a],
        [2, b],
      ] as const) {
        await writeFile(
          join(ctx.root, "src/main.ts"),
          `export function main() { return ${n}; }`,
        );
        expect((await ctx.engine.index()).id).toBe(id);
      }
      // Created c last, but a and b were used after it: keep 2 keeps a and b.
      const result = await ctx.engine.pruneSnapshots({
        keepLatest: 2,
        dryRun: false,
        vacuum: false,
      });
      expect(result.removed).toEqual([c]);
    }, 60_000);
    it("gives a read one consistent view while another engine prunes its snapshot", async () => {
      const ctx = await fixture();
      const ids = await threeSnapshots(ctx);
      const other = new ContextEngine({
        projectId: "maintenance-project",
        root: ctx.root,
        dataDir: ctx.dataDir,
        policy: structuredClone(DEFAULT_POLICY),
      });
      engines.push(other);
      let reached!: () => void, release!: () => void;
      const atQuery = new Promise<void>((resolve) => (reached = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const original = ContextDatabase.prototype.all;
      let paused = false;
      const spy = vi
        .spyOn(ContextDatabase.prototype, "all")
        .mockImplementation(async function (this: ContextDatabase, ...args) {
          if (!paused && String(args[0]).includes("FROM symbols")) {
            paused = true;
            reached();
            await gate;
          }
          return original.apply(this, args);
        });
      try {
        const reading = ctx.engine.searchSymbols("main", ids[0]);
        await atQuery; // the snapshot was validated; the symbol query waits
        const pruned = await other.pruneSnapshots({
          keepLatest: 1,
          dryRun: false,
          vacuum: false,
        });
        expect(pruned.removed).toContain(ids[0]);
        release();
        const symbols = await reading;
        expect(symbols.map((symbol) => symbol.name)).toContain("main");
      } finally {
        release();
        spy.mockRestore();
      }
      await expect(ctx.engine.searchSymbols("main", ids[0])).rejects.toThrow(
        /Snapshot no longer available/,
      );
    }, 60_000);
    it("reads a snapshot while another connection holds the write lock", async () => {
      const ctx = await fixture();
      const [a] = await threeSnapshots(ctx);
      const blocker = new Database(join(ctx.dataDir, "context.sqlite"));
      blocker.pragma("busy_timeout = 0");
      blocker.exec("BEGIN IMMEDIATE");
      try {
        const started = Date.now();
        expect((await ctx.engine.snapshotById(a!)).id).toBe(a);
        const packet = await ctx.engine.getContext({
          query: "main",
          snapshotId: a,
          retrieval: "lexical",
        });
        expect(packet.snapshotId).toBe(a);
        expect(Date.now() - started).toBeLessThan(3000);
      } finally {
        blocker.exec("ROLLBACK");
        blocker.close();
      }
    }, 60_000);
    it("counts snapshotById and an explicit getContext snapshot as use", async () => {
      let offsetMs = 0;
      const ctx = await fixture(undefined, () => Date.now() + offsetMs);
      const [a, b, c] = await threeSnapshots(ctx);
      offsetMs = 2 * 60 * 60_000;
      await ctx.engine.snapshotById(a!);
      await ctx.engine.getContext({
        query: "main",
        snapshotId: b,
        retrieval: "lexical",
      });
      const result = await ctx.engine.pruneSnapshots({
        keepLatest: 1,
        dryRun: false,
        vacuum: false,
        minAgeMinutes: 60,
      });
      expect(result.removed).toEqual([]);
      expect(await ctx.engine.listSnapshots()).toHaveLength(3);
      expect(c).toBeDefined();
    }, 60_000);
    async function pruneWhilePaused<T>(
      ctx: Awaited<ReturnType<typeof fixture>>,
      ids: string[],
      table: string,
      start: () => Promise<T>,
    ): Promise<PromiseSettledResult<T>> {
      const other = new ContextEngine({
        projectId: "maintenance-project",
        root: ctx.root,
        dataDir: ctx.dataDir,
        policy: structuredClone(DEFAULT_POLICY),
      });
      engines.push(other);
      let reached!: () => void, release!: () => void;
      const atQuery = new Promise<void>((resolve) => (reached = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      const original = ContextDatabase.prototype.all;
      let paused = false;
      const spy = vi
        .spyOn(ContextDatabase.prototype, "all")
        .mockImplementation(async function (this: ContextDatabase, ...args) {
          if (!paused && String(args[0]).includes(table)) {
            paused = true;
            reached();
            await gate;
          }
          return original.apply(this, args);
        });
      try {
        const settled = Promise.allSettled([start()]);
        await atQuery;
        await other.snapshotById(ids[1]!);
        const pruned = await other.pruneSnapshots({
          keepLatest: 1,
          dryRun: false,
          vacuum: false,
          minAgeMinutes: 0,
        });
        expect(pruned.removed).toContain(ids[0]);
        release();
        return (await settled)[0]!;
      } finally {
        release();
        spy.mockRestore();
      }
    }
    it("gives getContext one consistent view while another engine prunes its snapshot", async () => {
      const ctx = await fixture();
      const ids = await threeSnapshots(ctx);
      const result = await pruneWhilePaused(ctx, ids, "FROM chunks_fts", () =>
        ctx.engine.getContext({
          query: "main",
          snapshotId: ids[0],
          retrieval: "lexical",
        }),
      );
      expect(result.status).toBe("fulfilled");
      if (result.status === "fulfilled")
        expect(result.value.items.length).toBeGreaterThan(0);
    }, 60_000);
    it("gives getSolution one consistent view while another engine prunes its snapshot", async () => {
      const ctx = await fixture();
      const ids = await threeSnapshots(ctx);
      const source = (await ctx.engine.searchSymbols("main", ids[0]))[0]!
        .source;
      const input = { key: "main-fix", inputs: {}, snapshotId: ids[0]! };
      const expected = await ctx.engine.putSolution({
        ...input,
        value: "Reuse main.",
        sources: [source],
      });
      const original = ContextDatabase.prototype.get;
      const spy = vi
        .spyOn(ContextDatabase.prototype, "get")
        .mockImplementation(async function (this: ContextDatabase, ...args) {
          if (String(args[0]).includes("FROM solution_cache")) {
            const rows = await this.all(String(args[0]), args[1]);
            return rows[0] as any;
          }
          return original.apply(this, args);
        });
      try {
        const result = await pruneWhilePaused(
          ctx,
          ids,
          "FROM solution_cache",
          () => ctx.engine.getSolution(input),
        );
        expect(result).toEqual({ status: "fulfilled", value: expected });
      } finally {
        spy.mockRestore();
      }
      await expect(ctx.engine.getSolution(input)).rejects.toThrow(
        /Snapshot no longer available/,
      );
    }, 60_000);
    it("fails an export-only getContext whose snapshot was pruned mid-read instead of returning nothing", async () => {
      const ctx = await fixture();
      const ids = await threeSnapshots(ctx);
      const result = await pruneWhilePaused(ctx, ids, "FROM chunks_fts", () =>
        ctx.engine.getContext({
          query: "main",
          snapshotId: ids[0],
          retrieval: "lexical",
          exportOnly: true,
        }),
      );
      expect(result.status).toBe("rejected");
      if (result.status === "rejected")
        expect(String(result.reason)).toMatch(/Snapshot no longer available/);
    }, 60_000);
    it("gives neighbors one consistent view while another engine prunes its snapshot", async () => {
      const ctx = await fixture();
      const ids = await threeSnapshots(ctx);
      const [main] = await ctx.engine.searchSymbols("main", ids[0]);
      const expected = await ctx.engine.neighbors(main!.id, ids[0]);
      expect(expected.length).toBeGreaterThan(0);
      // The prune lands after the snapshot check, before the edge query.
      const result = await pruneWhilePaused(ctx, ids, "FROM edges", () =>
        ctx.engine.neighbors(main!.id, ids[0]),
      );
      expect(result).toEqual({ status: "fulfilled", value: expected });
    }, 60_000);
    it("gives listSummaries with an explicit id one consistent view while another engine prunes", async () => {
      const ctx = await fixture();
      const ids = await threeSnapshots(ctx);
      const expected = await ctx.engine.listSummaries(ids[0]);
      expect(expected.some((s) => s.path === "src/main.ts")).toBe(true);
      // The prune lands after the snapshot check, before the summary query.
      const summaries = await pruneWhilePaused(ctx, ids, "FROM summaries", () =>
        ctx.engine.listSummaries(ids[0]),
      );
      expect(summaries).toEqual({ status: "fulfilled", value: expected });
    }, 60_000);
    it("gives reviewMemories with an explicit id one consistent view while another engine prunes", async () => {
      const ctx = await fixture();
      const ids = await threeSnapshots(ctx);
      const [main] = await ctx.engine.searchSymbols("main", ids[2]);
      const memory = await ctx.engine.createMemory({
        kind: "constraint",
        text: "Keep main pure.",
        sources: [main!.source],
      });
      await ctx.engine.acceptMemory(memory.id);
      // The prune lands after the snapshot check, before the file query.
      const reviews = await pruneWhilePaused(ctx, ids, "FROM files", () =>
        ctx.engine.reviewMemories(ids[0]),
      );
      if (reviews.status === "rejected") throw reviews.reason;
      const kinds =
        reviews.status === "fulfilled"
          ? reviews.value
              .find((review) => review.memoryId === memory.id)
              ?.flags.map((flag) => flag.kind)
          : undefined;
      // The pruned snapshot still had src/main.ts, at different content.
      expect(kinds).toContain("source-changed");
      expect(kinds).not.toContain("source-missing");
    }, 60_000);
    it("rebuilds an unchanged-index reuse when the snapshot is pruned between check and touch", async () => {
      const ctx = await fixture();
      const ids = await threeSnapshots(ctx);
      const other = new ContextEngine({
        projectId: "maintenance-project",
        root: ctx.root,
        dataDir: ctx.dataDir,
        policy: structuredClone(DEFAULT_POLICY),
      });
      engines.push(other);
      await writeFile(
        join(ctx.root, "src/main.ts"),
        "export function main() { return 2; }",
      );
      const original = ContextDatabase.prototype.get;
      let pruned = false;
      const spy = vi
        .spyOn(ContextDatabase.prototype, "get")
        .mockImplementation(async function (this: ContextDatabase, ...args) {
          const row = await original.apply(this, args);
          if (
            !pruned &&
            row &&
            String(args[0]).includes("SELECT payload FROM snapshots WHERE id=?")
          ) {
            pruned = true;
            await other.snapshotById(ids[2]!);
            await other.pruneSnapshots({
              keepLatest: 1,
              dryRun: false,
              vacuum: false,
              minAgeMinutes: 0,
            });
          }
          return row;
        });
      try {
        const snapshot = await ctx.engine.index();
        expect(pruned).toBe(true);
        expect((await ctx.engine.snapshotById(snapshot.id)).id).toBe(
          snapshot.id,
        );
      } finally {
        spy.mockRestore();
      }
    }, 60_000);
    it("close waits for a read view that is still open", async () => {
      const ctx = await fixture();
      const ids = await threeSnapshots(ctx);
      let release!: () => void, reached!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      const atQuery = new Promise<void>((resolve) => (reached = resolve));
      const original = ContextDatabase.prototype.all;
      const spy = vi
        .spyOn(ContextDatabase.prototype, "all")
        .mockImplementation(async function (this: ContextDatabase, ...args) {
          if (String(args[0]).includes("FROM symbols")) {
            reached();
            await gate;
          }
          return original.apply(this, args);
        });
      try {
        const reading = ctx.engine.searchSymbols("main", ids[0]);
        await atQuery;
        const closing = ctx.engine.close();
        setTimeout(release, 100);
        await expect(reading).resolves.toBeDefined();
        await expect(closing).resolves.toBeUndefined();
      } finally {
        release();
        spy.mockRestore();
      }
    }, 60_000);
    it("close does not report a failed read view again", async () => {
      const ctx = await fixture();
      await ctx.engine.index();
      await expect(
        ctx.engine.searchSymbols("main", "missing-snapshot"),
      ).rejects.toThrow(/Snapshot no longer available/);
      await expect(ctx.engine.close()).resolves.toBeUndefined();
    }, 60_000);
    it("keeps every snapshot when keepSnapshots is 0 or unset", async () => {
      const ctx = await fixture();
      await watchEdits(ctx, 2, { keepSnapshots: 0 });
      expect(await ctx.engine.listSnapshots()).toHaveLength(3);
    }, 60_000);
    it("rejects a negative or fractional keepSnapshots", async () => {
      const { engine } = await fixture();
      expect(() => engine.watch({ keepSnapshots: -1 })).toThrow(
        "keepSnapshots",
      );
      expect(() => engine.watch({ keepSnapshots: 1.5 })).toThrow(
        "keepSnapshots",
      );
    });
  });
  it("backs up live WAL data and restores only verified same-project copies to new directories", async () => {
    const { engine, root, directory } = await fixture();
    const snapshot = await engine.index();
    const memory = await engine.createMemory({
      kind: "decision",
      text: "Keep the local context database.",
    });
    const backupPath = join(directory, "context.backup.sqlite"),
      receipt = await engine.backup(backupPath);
    expect(receipt.sha256).toBe(hash(await readFile(backupPath)));
    await expect(engine.backup(backupPath)).rejects.toThrow();
    await expect(
      ContextEngine.restoreBackup({
        backupPath,
        dataDir: join(directory, "wrong"),
        projectId: "different",
      }),
    ).rejects.toThrow("verification");
    const restoredDir = join(directory, "restored");
    await ContextEngine.restoreBackup({
      backupPath,
      dataDir: restoredDir,
      projectId: "maintenance-project",
    });
    const restored = new ContextEngine({
      projectId: "maintenance-project",
      root,
      dataDir: restoredDir,
      policy: structuredClone(DEFAULT_POLICY),
    });
    engines.push(restored);
    expect((await restored.listSnapshots()).map((item) => item.id)).toContain(
      snapshot.id,
    );
    expect((await restored.listMemories()).map((item) => item.id)).toContain(
      memory.id,
    );
    await expect(
      ContextEngine.restoreBackup({
        backupPath,
        dataDir: restoredDir,
        projectId: "maintenance-project",
      }),
    ).rejects.toThrow();
    await writeFile(backupPath, "corrupt");
    await expect(
      ContextEngine.restoreBackup({
        backupPath,
        dataDir: join(directory, "corrupt"),
        projectId: "maintenance-project",
      }),
    ).rejects.toThrow("verification");
  });
  it("rejects memory writes whose evidence is concurrently pruned before pinning", async () => {
    const { engine, root } = await fixture();
    const first = await engine.index({ semantic: false });
    const source = (await engine.searchSymbols("main", first.id))[0]!.source;
    await writeFile(join(root, "src/main.ts"), "function changed() {}");
    await engine.index({ semantic: false });
    const database = (engine as any).db,
      batch = database.batch.bind(database);
    vi.spyOn(database, "batch").mockImplementationOnce(
      async (statements, requiredSnapshots) => {
        await engine.pruneSnapshots({ keepLatest: 1, dryRun: false });
        return batch(statements, requiredSnapshots);
      },
    );
    await expect(
      engine.createMemory({
        kind: "observation",
        text: "Preserve verified evidence",
        sources: [source],
      }),
    ).rejects.toThrow("pruned");
    expect(await engine.listMemories()).toHaveLength(0);
  });
  it("watches with backpressure, reports changed snapshots, and stops cleanly", async () => {
    const { engine, root } = await fixture();
    const received: string[] = [];
    const watch = engine.watch({
      intervalMs: 1000,
      onIndex: (snapshot) => {
        received.push(snapshot.id);
      },
    });
    await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 4000 });
    await writeFile(join(root, "src/main.ts"), "function main() { return 9; }");
    await vi.waitFor(() => expect(received).toHaveLength(2), { timeout: 4000 });
    await watch.close();
    expect(received[0]).not.toBe(received[1]);
    expect(() => engine.watch({ intervalMs: 1 })).toThrow("interval");
  });
  it("checks embedding asset hashes before loading any runtime", async () => {
    const { dataDir } = await fixture();
    const modelDir = join(dataDir, "models", "jina-code", EMBEDDING_REVISION);
    await mkdir(join(modelDir, "onnx"), { recursive: true });
    await writeFile(
      join(modelDir, "manifest.json"),
      JSON.stringify({
        key: EMBEDDING_KEY,
        assets: { "config.json": hash("expected") },
      }),
    );
    await writeFile(join(modelDir, "config.json"), "tampered");
    const embeddings = new LocalEmbeddings(dataDir);
    expect(await embeddings.available()).toBe(false);
    expect(embeddings.warning).toContain("checksum mismatch");
    await embeddings.close();
  });
});
