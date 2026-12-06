import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  dirname,
  isAbsolute,
  join,
  posix,
  relative,
  resolve,
  sep,
} from "node:path";
import { promisify } from "node:util";
import ignore from "ignore";
import picomatch from "picomatch";
import {
  SCHEMA_VERSION,
  type CodeSymbol,
  type ContextItem,
  type ContextPacket,
  type GraphEdge,
  type MemoryKind,
  type MemoryRecord,
  type ProjectPolicy,
  type RepositorySnapshot,
  type SourceReference,
} from "@agile-graph/contracts";
import { ContextDatabase, type Statement } from "./database.js";
import {
  canonicalJson,
  summarizeFiles,
  reviewMemoryRecords,
  SUMMARY_VERSION,
  type ContextSummary,
  type MemoryReview,
  type SolutionInput,
  type CachedSolution,
} from "./intelligence.js";
import {
  backupDatabase,
  restoreContextBackup,
  type BackupReceipt,
} from "./maintenance.js";
export type {
  ContextSummary,
  MemoryReview,
  SolutionInput,
  CachedSolution,
} from "./intelligence.js";
export type { BackupReceipt } from "./maintenance.js";
import {
  EMBEDDING_DIMENSIONS,
  EMBEDDING_KEY,
  LocalEmbeddings,
} from "./embeddings.js";
import {
  chunkFile,
  hash,
  languageOf,
  PARSER_VERSION,
  parseFile,
  parserVersionFor,
  type ParsedFile,
} from "./parser.js";
import { DART_SYNTAX_VERSION } from "./dart-syntax.js";
import {
  containsSecret,
  inWorkingSet,
  isAllowedPath,
  reachesWorkingSet,
  unauthorizedMandatoryMemory,
  unexportableMandatoryMemory,
} from "../policy.js";
import { errorMessage, lineCount, subprocessEnvironment } from "../util.js";
import { resolveSnapshotBindings, SEMANTIC_VERSION } from "./semantic.js";
import {
  pythonRuntime,
  PYTHON_VERSION,
  resolvePythonBindings,
} from "./python.js";
import { GO_VERSION, goRuntime, resolveGoBindings } from "./go.js";
import { JAVA_VERSION, javaRuntime, resolveJavaBindings } from "./java.js";
import {
  CSHARP_VERSION,
  csharpRuntime,
  resolveCSharpBindings,
} from "./csharp.js";
import { RUST_VERSION, rustRuntime, resolveRustBindings } from "./rust.js";
import { DART_VERSION, dartRuntime, resolveDartBindings } from "./dart.js";
import {
  attachReviewedAssertions,
  memoryExpired,
  memoryNotYetValid,
  parseMemoryExpiry,
  parseMemoryValidFrom,
  parseReviewedAssertions,
  reviewSupersession,
} from "./memory-assertions.js";
import { estimateTokens } from "../tokens.js";
export { containsSecret } from "../policy.js";

const execFileAsync = promisify(execFile);
// Committed documentation fetched with graph-engine knowledge-add.
const KNOWLEDGE_PACK_DIR = ".graph/knowledge-packs";
const BUILTIN_EXCLUSIONS = [
  "**/.git/**",
  "**/node_modules/**",
  "**/.graph/local/**",
  "**/.graph/workspaces/**",
  "**/.graph/cache/**",
  "**/.graph/knowledge/**",
  "**/dist/**",
  "**/build/**",
  "**/coverage/**",
  "**/.venv/**",
  "**/__pycache__/**",
];
// One conservative estimate for every token budget; see tokens.ts.
export { estimateTokens };
// Preserve portable path identity. The .graph state folder is kept out of the
// index by excludedFromIndex; worker policy separately protects execution-control metadata.
const safePath = (path: string): boolean =>
  !!path &&
  !isAbsolute(path) &&
  !path.includes("\\") &&
  !/[<>:"|?*\x00-\x1f]/.test(path) &&
  !path
    .split("/")
    .some(
      (part) =>
        part === ".." ||
        part === "." ||
        part === "" ||
        /[. ]$/.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part),
    );
async function insideGitRepository(directory: string): Promise<boolean> {
  let current = resolve(directory);
  while (true) {
    try {
      await lstat(join(current, ".git"));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return true;
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}
/** The most candidate files one snapshot indexes. */
export const INDEX_FILE_LIMIT = 100_000;
const CANDIDATE_FILES_LIMIT_MESSAGE = `Index limit exceeded: at most ${INDEX_FILE_LIMIT} candidate files per snapshot. Set policy.workingSet to the directories you are working on.`;
const SOURCE_BYTES_LIMIT_MESSAGE =
  "Index limit exceeded: at most 256 MiB source bytes per snapshot. Set policy.workingSet to the directories you are working on.";

/**
 * Whether the context index leaves a path out: unsafe names, built-in and
 * policy exclusions, and paths outside the working set (knowledge packs
 * excepted). `ignoreWorkingSet` answers for the whole repository.
 */
export function excludedFromIndex(
  path: string,
  policy: ProjectPolicy,
  options: { directory?: boolean; ignoreWorkingSet?: boolean } = {},
): boolean {
  if (!safePath(path)) return true;
  // Knowledge packs serve every part of the repository, so a working set
  // never hides them.
  const pack =
    path === KNOWLEDGE_PACK_DIR ||
    path.startsWith(`${KNOWLEDGE_PACK_DIR}/`) ||
    (options.directory === true && KNOWLEDGE_PACK_DIR.startsWith(`${path}/`));
  if (
    !pack &&
    !options.ignoreWorkingSet &&
    !(options.directory
      ? reachesWorkingSet(path, policy)
      : inWorkingSet(path, policy))
  )
    return true;
  const segments = path.split("/");
  // The .graph state folder holds project state, private evidence and caches,
  // never indexed source. Committed knowledge packs stay indexed.
  if (!pack && segments.includes(".graph")) return true;
  const prefixes = segments.map((_, index) =>
    segments.slice(0, index + 1).join("/"),
  );
  return [...BUILTIN_EXCLUSIONS, ...policy.excludedPaths].some((pattern) =>
    prefixes.some((prefix) =>
      picomatch(pattern, {
        dot: true,
        nocase: true,
        basename: !pattern.includes("/"),
      })(prefix),
    ),
  );
}
/** Lines of one repository file, cited as a memory's source evidence. */
export interface SourceLocation {
  path: string;
  startLine: number;
  endLine: number;
}
/** Parses a source cited as <path>#L<start>-L<end>, or <path>#L<line>. */
export function parseSourceLocation(reference: string): SourceLocation {
  const match = /^(.+)#L([1-9]\d{0,8})(?:-L([1-9]\d{0,8}))?$/.exec(reference);
  if (!match)
    throw new Error(
      `Cite a source as <path>#L<start>-L<end> or <path>#L<line>, not ${JSON.stringify(reference)}`,
    );
  const startLine = Number(match[2]);
  return {
    path: match[1]!,
    startLine,
    endLine: match[3] === undefined ? startLine : Number(match[3]),
  };
}
type Payload = { payload: string };
type Chunk = { id: string; text: string; source: SourceReference };
const json = <T>(row: Payload): T => JSON.parse(row.payload);

export class ContextEngine {
  private mainDb!: ContextDatabase;
  private reader?: ContextDatabase;
  private readQueue: Promise<unknown> = Promise.resolve();
  private readonly touched = new Map<string, number>();
  private readonly readScope = new AsyncLocalStorage<ContextDatabase>();
  /** The connection in use: a read view's own reader, else the main one. */
  private get db(): ContextDatabase {
    return this.readScope.getStore() ?? this.mainDb;
  }
  private embeddings: LocalEmbeddings;
  private ready: Promise<void>;
  private indexing?: Promise<RepositorySnapshot>;
  private embeddingIndexes = new Map<string, Promise<void>>();
  private exportScopes = new Map<string, Promise<void>>();
  private exportScopeUsers = new Map<string, number>();
  private exportEvictions = new Map<string, Promise<void>>();
  private vectorError: string | null = null;
  private watchers = new Set<{ close(): Promise<void> }>();
  readonly projectId: string;
  readonly root: string;
  /**
   * Where `.graph/knowledge` is read from. It is the root, except for a
   * frozen snapshot of a workspace: policy never lets a patch write that
   * folder, so the live workspace's copy cannot change under a generation.
   */
  readonly knowledgeRoot: string;
  readonly dataDir: string;
  readonly policy: ProjectPolicy;
  // Wall clock for memory expiry, in epoch milliseconds; tests inject one.
  private readonly now: () => number;
  constructor(options: {
    projectId: string;
    root: string;
    knowledgeRoot?: string;
    dataDir: string;
    policy: ProjectPolicy;
    now?: () => number;
  }) {
    this.now = options.now ?? Date.now;
    this.projectId = options.projectId;
    this.root = resolve(options.root);
    this.knowledgeRoot = resolve(options.knowledgeRoot ?? options.root);
    this.dataDir = resolve(options.dataDir);
    this.policy = structuredClone(options.policy);
    this.embeddings = new LocalEmbeddings(this.dataDir);
    this.ready = this.initialize();
  }
  // Asynchronous indexing and retrieval read this object, so it keeps its
  // identity, but its contents become the given policy's exactly: a key
  // removed from the project file (a working set, say) stops narrowing
  // indexing, as it would in a fresh process.
  updatePolicy(policy: ProjectPolicy): void {
    const next = structuredClone(policy);
    const live: Partial<ProjectPolicy> = this.policy;
    for (const key of Object.keys(live) as (keyof ProjectPolicy)[])
      delete live[key];
    Object.assign(this.policy, next);
  }
  private async ensureExportScope(
    snapshotId: string,
    policy: ProjectPolicy,
  ): Promise<string> {
    const scope = hash(
      JSON.stringify({
        version: 1,
        snapshotId,
        excludedPaths: policy.excludedPaths,
        exportPaths: policy.exportPaths,
        workingSet: policy.workingSet,
      }),
    );
    const eviction = this.exportEvictions.get(scope);
    if (eviction) await eviction;
    let pending = this.exportScopes.get(scope);
    if (!pending) {
      pending = (async () => {
        // The table is connection-local. A failed build never becomes visible
        // to retrieval, and a new process rebuilds it from its own snapshot.
        await this.db.exec(
          "CREATE TEMP TABLE IF NOT EXISTS context_export_eligible (scope TEXT NOT NULL, chunk_id TEXT NOT NULL, PRIMARY KEY(scope,chunk_id))",
        );
        let cursor = "";
        while (true) {
          const rows = await this.db.all<{
            id: string;
            path: string;
            text: string;
          }>(
            "SELECT id,path,text FROM chunks WHERE snapshot_id=? AND id>? ORDER BY id LIMIT 256",
            [snapshotId, cursor],
          );
          if (!rows.length) break;
          cursor = rows.at(-1)!.id;
          const statements = rows
            .filter(
              (row) =>
                !this.excluded(row.path, policy) &&
                isAllowedPath(row.path, policy, true) &&
                !containsSecret(row.path) &&
                !containsSecret(row.text),
            )
            .map((row) => ({
              sql: "INSERT OR IGNORE INTO context_export_eligible(scope,chunk_id) VALUES(?,?)",
              params: [scope, row.id],
            }));
          if (statements.length) await this.db.batch(statements);
        }
      })().catch(async (error: unknown) => {
        try {
          await this.db.run(
            "DELETE FROM context_export_eligible WHERE scope=?",
            [scope],
          );
        } catch {
          // Preserve the original build error if the connection also failed.
        }
        throw error;
      });
      this.exportScopes.set(scope, pending);
    } else {
      // Keep recently used scopes while bounding temporary index retention.
      this.exportScopes.delete(scope);
      this.exportScopes.set(scope, pending);
    }
    this.exportScopeUsers.set(
      scope,
      (this.exportScopeUsers.get(scope) ?? 0) + 1,
    );
    try {
      await pending;
    } catch (error) {
      const users = this.exportScopeUsers.get(scope)! - 1;
      if (users > 0) this.exportScopeUsers.set(scope, users);
      else this.exportScopeUsers.delete(scope);
      this.exportScopes.delete(scope);
      throw error;
    }
    return scope;
  }
  private async releaseExportScope(scope: string): Promise<void> {
    const users = (this.exportScopeUsers.get(scope) ?? 1) - 1;
    if (users > 0) this.exportScopeUsers.set(scope, users);
    else this.exportScopeUsers.delete(scope);
    for (const candidate of this.exportScopes.keys()) {
      if (this.exportScopes.size <= 2) break;
      if (this.exportScopeUsers.has(candidate)) continue;
      this.exportScopes.delete(candidate);
      const eviction = this.db.run(
        "DELETE FROM context_export_eligible WHERE scope=?",
        [candidate],
      );
      this.exportEvictions.set(candidate, eviction);
      try {
        await eviction;
      } finally {
        this.exportEvictions.delete(candidate);
      }
    }
  }
  private async initialize(): Promise<void> {
    await mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    this.mainDb = new ContextDatabase(join(this.dataDir, "context.sqlite"));
    try {
      await this.db.migrate(this.projectId);
      await this.db.run(
        "INSERT OR IGNORE INTO context_metadata(key,value) VALUES(?,?)",
        ["projectId", this.projectId],
      );
      const existing = await this.db.get<{ value: string }>(
        "SELECT value FROM context_metadata WHERE key=?",
        ["projectId"],
      );
      if (existing?.value !== this.projectId)
        throw new Error("Context database belongs to a different project");
      this.vectorError = await this.db.vectorStatus();
      await chmod(join(this.dataDir, "context.sqlite"), 0o600);
    } catch (error) {
      await this.db.close();
      throw error;
    }
  }
  private excluded(
    path: string,
    policy: ProjectPolicy = this.policy,
    directory = false,
  ): boolean {
    return excludedFromIndex(path, policy, { directory });
  }
  private async git(args: string[]): Promise<string | null> {
    try {
      return (
        await execFileAsync(
          "git",
          ["-c", "core.fsmonitor=false", "-C", this.root, ...args],
          {
            env: subprocessEnvironment(),
            maxBuffer: 32 * 1024 * 1024,
            timeout: 10000,
          },
        )
      ).stdout;
    } catch {
      return null;
    }
  }
  private async inventory(): Promise<string[]> {
    let listed: string | null = null;
    try {
      listed = (
        await execFileAsync(
          "git",
          [
            "-c",
            "core.fsmonitor=false",
            "-C",
            this.root,
            "ls-files",
            "-z",
            "--cached",
            "--others",
            "--exclude-standard",
          ],
          {
            env: subprocessEnvironment(),
            // Large repositories list tens of megabytes of paths.
            maxBuffer: 512 * 1024 * 1024,
            timeout: 120_000,
          },
        )
      ).stdout;
    } catch (error) {
      // Inside a Git repository a failed listing is an error, never a
      // silent switch to a walk with different ignore rules. Look for the
      // repository on disk, since Git itself just failed.
      if (await insideGitRepository(this.root))
        throw new Error(
          `Could not list repository files with git: ${errorMessage(error)}`,
          { cause: error },
        );
    }
    if (listed !== null)
      return [...new Set(listed.split("\0").filter(Boolean))]
        .filter((path) => !this.excluded(path))
        .sort();
    const result: string[] = [];
    const walk = async (
      directory: string,
      inherited: { base: string; matcher: ReturnType<typeof ignore> }[],
    ): Promise<void> => {
      const rules = [...inherited];
      try {
        rules.push({
          base: directory,
          matcher: ignore().add(
            await readFile(join(directory, ".gitignore"), "utf8"),
          ),
        });
      } catch {
        /* optional */
      }
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const absolute = join(directory, entry.name),
          path = relative(this.root, absolute).split(sep).join("/");
        let ignored = false;
        for (const rule of rules) {
          const result = rule.matcher.test(
            relative(rule.base, absolute).split(sep).join("/") +
              (entry.isDirectory() ? "/" : ""),
          );
          if (result.ignored) ignored = true;
          else if (result.unignored) ignored = false;
        }
        if (
          entry.isSymbolicLink() ||
          this.excluded(path, this.policy, entry.isDirectory()) ||
          ignored
        )
          continue;
        if (entry.isDirectory()) await walk(absolute, rules);
        else if (entry.isFile()) {
          result.push(path);
          if (result.length > INDEX_FILE_LIMIT)
            throw new Error(CANDIDATE_FILES_LIMIT_MESSAGE);
        }
      }
    };
    await walk(this.root, [
      {
        base: this.root,
        matcher: ignore().add([
          ".git/",
          "node_modules/",
          ".graph/local/",
          ".graph/workspaces/",
          ".graph/cache/",
        ]),
      },
    ]);
    return result.sort();
  }
  async index(
    options: { semantic?: boolean; planId?: string } = {},
  ): Promise<RepositorySnapshot> {
    await this.ready;
    // A planning caller needs its own atomic snapshot selection and durable pin,
    // not an unpinned result shared with an already-running ordinary index.
    if (options.planId) while (this.indexing) await this.indexing;
    if (!this.indexing)
      this.indexing = this.buildIndex(options.planId).finally(() => {
        this.indexing = undefined;
      });
    const snapshot = await this.indexing;
    if (options.semantic !== false)
      await this.ensureSnapshotEmbeddings(snapshot.id);
    return snapshot;
  }
  async releasePlanningPin(planId: string): Promise<void> {
    await this.ready;
    await this.mainDb.run(
      "DELETE FROM planning_snapshot_pins WHERE plan_id=?",
      [planId],
    );
  }
  private async buildIndex(planId?: string): Promise<RepositorySnapshot> {
    // A crashed creator cannot retain snapshots indefinitely. This is independent
    // of the configurable retention grace; expired creations must start again.
    const pin = planId
      ? { planId, pinExpiresAt: this.now() + 24 * 60 * 60_000 }
      : undefined;
    const [canonicalRoot, revision, branch, paths] = await Promise.all([
      realpath(this.root),
      this.git(["rev-parse", "HEAD"]),
      this.git(["symbolic-ref", "--quiet", "--short", "HEAD"]),
      this.inventory(),
    ]);
    const worktreeId = hash(canonicalRoot);
    if (paths.length > INDEX_FILE_LIMIT)
      throw new Error(CANDIDATE_FILES_LIMIT_MESSAGE);
    const files: {
      path: string;
      text: string;
      hash: string;
      executableMode: number;
    }[] = [];
    const errors: string[] = [];
    let totalBytes = 0;
    for (const path of paths) {
      const absolute = join(this.root, path);
      try {
        const info = await lstat(absolute);
        if (!info.isFile() || info.isSymbolicLink()) continue;
        const canonical = await realpath(absolute);
        if (
          !canonical.startsWith(canonicalRoot + sep) ||
          canonical.startsWith(this.dataDir + sep)
        )
          continue;
        if (info.size > 1024 * 1024) {
          errors.push(`${path}: skipped file larger than 1 MiB`);
          continue;
        }
        const bytes = await readFile(absolute);
        totalBytes += bytes.length;
        if (totalBytes > 256 * 1024 * 1024)
          throw new RangeError(SOURCE_BYTES_LIMIT_MESSAGE);
        if (bytes.includes(0)) continue;
        const text = bytes.toString("utf8");
        if (containsSecret(text)) {
          errors.push(
            `${path}: omitted because a credential pattern was detected`,
          );
          continue;
        }
        files.push({
          path,
          text,
          hash: hash(text),
          executableMode: info.mode & 0o111,
        });
      } catch (error) {
        if (error instanceof RangeError) throw error;
        errors.push(`${path}: file unavailable during indexing`);
      }
    }
    const contentHash = hash(
      JSON.stringify(files.map((file) => [file.path, file.hash])),
    );
    // Parsing depends on bytes, but execution-sensitive repository identity
    // must also change when any indexed file's executable permission changes.
    const executableModes = files
      .filter((file) => file.executableMode !== 0)
      .map((file) => [file.path, file.executableMode]);
    const python = files.some((file) => file.path.endsWith(".py"))
      ? await pythonRuntime()
      : null;
    const go = files.some((file) => file.path.endsWith(".go"))
      ? await goRuntime()
      : null;
    const java = files.some((file) => file.path.endsWith(".java"))
      ? await javaRuntime()
      : null;
    const csharp = files.some((file) => file.path.endsWith(".cs"))
      ? await csharpRuntime()
      : null;
    const rust = files.some((file) => file.path.endsWith(".rs"))
      ? await rustRuntime()
      : null;
    // Only a repository that has Dart files gets the Dart key, so every other
    // repository keeps the snapshot identity (and stored plans) it had.
    const hasDart = files.some((file) => languageOf(file.path) === "dart");
    const dart = hasDart ? await dartRuntime() : null;
    const id = hash(
      JSON.stringify({
        project: this.projectId,
        worktreeId,
        revision: revision?.trim(),
        branch: branch?.trim(),
        contentHash,
        ...(executableModes.length > 0
          ? { executableModes: hash(JSON.stringify(executableModes)) }
          : {}),
        parser: PARSER_VERSION,
        staticBindings: SEMANTIC_VERSION,
        pythonBindings: [PYTHON_VERSION, python?.identity ?? "unavailable"],
        goBindings: [GO_VERSION, go?.identity ?? "unavailable"],
        javaBindings: [JAVA_VERSION, java?.identity ?? "unavailable"],
        csharpBindings: [CSHARP_VERSION, csharp?.identity ?? "unavailable"],
        rustBindings: [RUST_VERSION, rust?.identity ?? "unavailable"],
        ...(hasDart
          ? {
              dartSyntax: DART_SYNTAX_VERSION,
              dartBindings: [DART_VERSION, dart?.identity ?? "unavailable"],
            }
          : {}),
        summaries: SUMMARY_VERSION,
        excluded: this.policy.excludedPaths,
      }),
    );
    const existing = await this.db.get<Payload>(
      "SELECT payload FROM snapshots WHERE id=? AND project_id=?",
      [id, this.projectId],
    );
    // Check, record the use and make it current in one transaction, so a
    // prune cannot delete the snapshot in between; if it is gone, rebuild.
    const reused = existing
      ? await this.mainDb.reuseSnapshot(this.projectId, id, this.now(), pin)
      : null;
    if (reused) {
      this.touched.set(id, this.now());
      await this.importSharedMemories();
      return json(reused);
    }
    const snapshot: RepositorySnapshot = {
      version: SCHEMA_VERSION,
      id,
      projectId: this.projectId,
      worktreeId,
      revision: revision?.trim() || null,
      contentHash,
      createdAt: new Date().toISOString(),
      fileCount: files.length,
      languages: [],
      coverage: { parsed: 0, textOnly: 0, errors },
    };
    const statements: Statement[] = [];
    const parsedFiles: ParsedFile[] = [];
    const knownFiles = new Set(files.map((file) => file.path));
    for (const file of files) {
      const cached = await this.db.get<Payload>(
        "SELECT payload FROM files WHERE path=? AND content_hash=? LIMIT 1",
        [file.path, file.hash],
      );
      let parsed: ParsedFile;
      if (
        cached &&
        json<ParsedFile>(cached).parserVersion === parserVersionFor(file.path)
      ) {
        parsed = json<ParsedFile>(cached);
        for (const symbol of parsed.symbols) symbol.source.snapshotId = id;
        for (const edge of parsed.edges) edge.source.snapshotId = id;
      } else parsed = await parseFile(file.path, file.text, id);
      parsedFiles.push(parsed);
      for (const edge of parsed.edges)
        if (edge.kind === "imports") {
          edge.to = null;
          edge.evidence = "syntactic";
          const match = edge.target.match(
            /(?:from\s+|import\s+)(['"])(\.[^'"]+)\1/,
          );
          if (match && ["typescript", "javascript"].includes(parsed.language)) {
            const target = posix.normalize(
              posix.join(posix.dirname(file.path), match[2]!),
            );
            const candidates = [
              target,
              ...[
                ".ts",
                ".tsx",
                ".js",
                ".jsx",
                ".mts",
                ".cts",
                ".mjs",
                ".cjs",
              ].map((extension) => target + extension),
              ...[".ts", ".tsx", ".js", ".jsx"].map((extension) =>
                posix.join(target, "index" + extension),
              ),
            ];
            const resolved = candidates.filter((candidate) =>
              knownFiles.has(candidate),
            );
            // Only bind an unambiguous concrete file. Package exports, path
            // aliases, generated sources and overloaded resolution stay unresolved.
            if (resolved.length === 1) {
              edge.to = hash(`file:${resolved[0]}`);
              edge.evidence = "resolved";
            }
          }
        }
      snapshot.coverage[parsed.parsed ? "parsed" : "textOnly"]++;
      snapshot.coverage.errors.push(...parsed.errors);
      if (!snapshot.languages.includes(parsed.language))
        snapshot.languages.push(parsed.language);
    }
    const bindings = await Promise.all([
      resolveSnapshotBindings(parsedFiles, id),
      resolvePythonBindings(parsedFiles, id, { runtime: python }),
      resolveGoBindings(parsedFiles, id, { runtime: go }),
      resolveJavaBindings(parsedFiles, id, { runtime: java }),
      resolveCSharpBindings(parsedFiles, id, { runtime: csharp }),
      resolveRustBindings(parsedFiles, id, { runtime: rust }),
      resolveDartBindings(parsedFiles, id, { runtime: dart }),
    ]);
    snapshot.coverage.errors.push(
      ...bindings.flatMap((result) => result.diagnostics),
    );
    const bindingUpdates = new Map(
      bindings
        .flatMap((result) => result.updates)
        .map((edge) => [edge.id, edge]),
    );
    for (const parsed of parsedFiles) {
      statements.push({
        sql: "INSERT INTO files(snapshot_id,path,content_hash,payload) VALUES(?,?,?,?)",
        // Cache syntax extraction only. Compiler bindings depend on OTHER files
        // and must be recomputed when any snapshot input changes.
        params: [id, parsed.path, parsed.hash, JSON.stringify(parsed)],
      });
      for (const symbol of parsed.symbols)
        statements.push({
          sql: "INSERT INTO symbols(snapshot_id,id,name,payload) VALUES(?,?,?,?)",
          params: [id, symbol.id, symbol.name, JSON.stringify(symbol)],
        });
      for (const edge of parsed.edges)
        statements.push({
          sql: "INSERT INTO edges(snapshot_id,id,source_id,target_id,payload) VALUES(?,?,?,?,?)",
          params: [
            id,
            edge.id,
            edge.from,
            (bindingUpdates.get(edge.id) ?? edge).to,
            JSON.stringify(bindingUpdates.get(edge.id) ?? edge),
          ],
        });
      for (const chunk of chunkFile(parsed, id)) {
        statements.push({
          sql: "INSERT INTO chunks(id,snapshot_id,path,content_hash,text,payload) VALUES(?,?,?,?,?,?)",
          params: [
            chunk.id,
            id,
            parsed.path,
            parsed.hash,
            chunk.text,
            JSON.stringify(chunk),
          ],
        });
        statements.push({
          sql: "INSERT INTO chunks_fts(id,snapshot_id,path,text) VALUES(?,?,?,?)",
          params: [chunk.id, id, parsed.path, chunk.text],
        });
      }
    }
    snapshot.languages.sort();
    for (const summary of summarizeFiles(parsedFiles, id))
      statements.push({
        sql: "INSERT INTO summaries(snapshot_id,path,level,content_hash,payload) VALUES(?,?,?,?,?)",
        params: [
          id,
          summary.path,
          summary.level,
          summary.contentHash,
          JSON.stringify(summary),
        ],
      });
    statements.unshift({
      sql: "INSERT INTO snapshots(id,project_id,payload) VALUES(?,?,?)",
      params: [id, this.projectId, JSON.stringify(snapshot)],
    });
    statements.push({
      sql: "INSERT OR REPLACE INTO context_metadata(key,value) VALUES(?,?)",
      params: ["currentSnapshot", id],
    });
    const inserted = await this.db.snapshotBatch(id, statements, pin);
    if (!inserted) {
      await this.db.run(
        "INSERT OR REPLACE INTO context_metadata(key,value) VALUES(?,?)",
        ["currentSnapshot", id],
      );
      await this.importSharedMemories();
      return json<RepositorySnapshot>(
        (await this.db.get<Payload>(
          "SELECT payload FROM snapshots WHERE id=? AND project_id=?",
          [id, this.projectId],
        ))!,
      );
    }
    await this.importSharedMemories();
    return snapshot;
  }
  private async ensureSnapshotEmbeddings(snapshotId: string): Promise<void> {
    let pending = this.embeddingIndexes.get(snapshotId);
    if (!pending) {
      pending = (async () => {
        if (this.vectorError || !(await this.embeddings.available())) return;
        const rows = await this.db.all<Payload>(
          "SELECT c.payload FROM chunks c WHERE c.snapshot_id=? AND NOT EXISTS (SELECT 1 FROM chunk_embeddings ce JOIN embeddings e ON e.cache_key=ce.cache_key WHERE ce.snapshot_id=c.snapshot_id AND ce.chunk_id=c.id AND e.model=?)",
          [snapshotId, EMBEDDING_KEY],
        );
        if (rows.length)
          await this.embedChunks(
            snapshotId,
            rows
              .map((row) => json<Chunk>(row))
              .filter((chunk) => !this.excluded(chunk.source.path)),
          );
      })().finally(() => {
        this.embeddingIndexes.delete(snapshotId);
      });
      this.embeddingIndexes.set(snapshotId, pending);
    }
    await pending;
  }
  private async embedChunks(
    snapshotId: string,
    chunks: Chunk[],
  ): Promise<void> {
    if (this.vectorError || !(await this.embeddings.available())) return;
    for (const chunk of chunks) {
      const cacheKey = hash(`${EMBEDDING_KEY}:${chunk.text}`);
      const existing = await this.db.get(
        "SELECT cache_key FROM embeddings WHERE cache_key=?",
        [cacheKey],
      );
      if (!existing) {
        const vector = await this.embeddings.embed(chunk.text);
        if (!vector) return;
        await this.db.run(
          "INSERT OR IGNORE INTO embeddings(cache_key,model,dimensions,vector) VALUES(?,?,?,?)",
          [
            cacheKey,
            EMBEDDING_KEY,
            EMBEDDING_DIMENSIONS,
            Buffer.from(vector.buffer),
          ],
        );
      }
      await this.db.run(
        "INSERT OR REPLACE INTO chunk_embeddings(snapshot_id,chunk_id,cache_key) VALUES(?,?,?)",
        [snapshotId, chunk.id, cacheKey],
      );
    }
  }
  async provisionEmbeddings(): Promise<{
    model: string;
    revision: string;
    directory: string;
  }> {
    await this.ready;
    const result = await this.embeddings.provision(this.policy);
    for (const snapshot of await this.listSnapshots()) {
      const chunks = await this.db.all<Payload>(
        "SELECT payload FROM chunks WHERE snapshot_id=?",
        [snapshot.id],
      );
      await this.embedChunks(
        snapshot.id,
        chunks.map((row) => json<Chunk>(row)),
      );
    }
    return result;
  }
  async listSnapshots(): Promise<RepositorySnapshot[]> {
    await this.ready;
    return (
      await this.db.all<Payload>(
        "SELECT payload FROM snapshots WHERE project_id=? ORDER BY rowid DESC",
        [this.projectId],
      )
    ).map((row) => json<RepositorySnapshot>(row));
  }
  /** Return the selected snapshot, which may be older than the newest row. */
  async currentSnapshot(): Promise<RepositorySnapshot | null> {
    await this.ready;
    const current = await this.db.get<{ value: string }>(
      "SELECT value FROM context_metadata WHERE key=?",
      ["currentSnapshot"],
    );
    return current ? this.snapshot(current.value) : null;
  }
  /** Record that a snapshot was reused or opened, so retention counts it as recent. */
  private async touchSnapshot(id: string): Promise<void> {
    const now = this.now();
    const last = this.touched.get(id);
    if (last !== undefined && now - last >= 0 && now - last < 60_000) return;
    try {
      await this.mainDb.touch(
        "UPDATE snapshots SET last_used_at=? WHERE id=?",
        [now, id],
      );
      this.touched.set(id, now);
    } catch {
      // Last use is advisory: a busy or failed write must never fail a read,
      // and the retention grace period still covers a missed touch.
    }
  }
  /**
   * Runs read-only work on one consistent SQLite read transaction of its own
   * connection, so a prune from another process cannot delete rows between the
   * snapshot check and the queries (WAL readers do not block writers). Views
   * run one at a time per engine; a nested call joins the open view.
   */
  private async readView<T>(work: () => Promise<T>): Promise<T> {
    await this.ready;
    if (this.readScope.getStore()) return work();
    const turn = this.readQueue
      .catch(() => undefined)
      .then(async () => {
        this.reader ??= new ContextDatabase(
          join(this.dataDir, "context.sqlite"),
          { readonly: true },
        );
        const reader = this.reader;
        await reader.exec("BEGIN");
        try {
          return await this.readScope.run(reader, work);
        } finally {
          await reader.exec("COMMIT");
        }
      });
    this.readQueue = turn;
    return turn;
  }
  /** A stored snapshot of this project. */
  async snapshotById(id: string): Promise<RepositorySnapshot> {
    const snapshot = await this.snapshot(id);
    await this.touchSnapshot(id);
    return snapshot;
  }
  private async snapshot(id?: string): Promise<RepositorySnapshot> {
    await this.ready;
    if (!id) return this.index();
    const row = await this.db.get<Payload>(
      "SELECT payload FROM snapshots WHERE id=? AND project_id=?",
      [id, this.projectId],
    );
    if (!row)
      throw new Error(
        "Snapshot no longer available: it does not belong to this project or was pruned by retention; refresh to use the latest snapshot",
      );
    return json(row);
  }
  async searchSymbols(
    query: string,
    snapshotId?: string,
  ): Promise<CodeSymbol[]> {
    // Indexing writes, so resolve the current snapshot before the read view.
    const id = snapshotId ?? (await this.snapshot()).id;
    return this.readView(() => this.searchSymbolsRead(query, id));
  }
  private async searchSymbolsRead(
    query: string,
    snapshotId?: string,
  ): Promise<CodeSymbol[]> {
    const snapshot = await this.snapshot(snapshotId);
    // Both sides are folded the same way (NFC, lowercase, then final sigma
    // to sigma, since lowercasing picks the sigma form by context), so
    // non-ASCII names match case-insensitively too (#298).
    const escaped = query
      .normalize("NFC")
      .toLowerCase()
      .replaceAll("\u03c2", "\u03c3")
      .replace(/[\\%_]/g, "\\$&");
    let rows: Payload[];
    try {
      rows = await this.db.all<Payload>(
        "SELECT payload FROM symbols WHERE snapshot_id=? AND graph_fold(name) LIKE ? ESCAPE '\\' ORDER BY name LIMIT 100",
        [snapshot.id, `%${escaped}%`],
      );
    } catch (error) {
      // SQLite's own text names its internals; callers get a fixed message (#296).
      if (/pattern too complex/i.test(String((error as Error)?.message)))
        throw new Error("The symbol search query is too long; shorten it.", {
          cause: error,
        });
      throw error;
    }
    return rows
      .map((row) => json<CodeSymbol>(row))
      .filter((symbol) => !this.excluded(symbol.source.path));
  }
  async neighbors(
    symbolId: string,
    snapshotId?: string,
    depth = 1,
    options: { exportOnly?: boolean; policy?: ProjectPolicy } = {},
  ): Promise<GraphEdge[]> {
    const id = snapshotId ?? (await this.snapshot()).id;
    return this.readView(() =>
      this.neighborsRead(symbolId, id, depth, options),
    );
  }
  private async neighborsRead(
    symbolId: string,
    snapshotId?: string,
    depth = 1,
    options: { exportOnly?: boolean; policy?: ProjectPolicy } = {},
  ): Promise<GraphEdge[]> {
    const snapshot = await this.snapshot(snapshotId);
    const policy = options.policy ?? this.policy;
    if (!Number.isInteger(depth) || depth < 1 || depth > 3)
      throw new Error("Graph depth must be between 1 and 3");
    let frontier = [symbolId];
    const visited = new Set<string>();
    const edges = new Map<string, GraphEdge>();
    const symbols = new Map<string, Promise<CodeSymbol | undefined>>();
    const readSymbol = (id: string): Promise<CodeSymbol | undefined> => {
      let pending = symbols.get(id);
      if (!pending) {
        pending = this.db
          .get<Payload>(
            "SELECT payload FROM symbols WHERE snapshot_id=? AND id=?",
            [snapshot.id, id],
          )
          .then((row) => (row ? json<CodeSymbol>(row) : undefined));
        symbols.set(id, pending);
      }
      return pending;
    };
    const exportable = (symbol: CodeSymbol | undefined): boolean =>
      !!symbol &&
      !this.excluded(symbol.source.path, policy) &&
      isAllowedPath(symbol.source.path, policy, true) &&
      ![symbol.name, symbol.signature, symbol.source.path].some(containsSecret);
    for (
      let hop = 0;
      hop < depth && frontier.length && edges.size < 200;
      hop++
    ) {
      const next: string[] = [];
      for (const symbol of frontier.slice(0, 100)) {
        if (visited.has(symbol)) continue;
        visited.add(symbol);
        // Apply the cloud boundary before traversal: filtering only returned
        // edges would still reveal reachability through non-exportable nodes.
        if (options.exportOnly && !exportable(await readSymbol(symbol)))
          continue;
        const rows = await this.db.all<Payload>(
          "SELECT payload FROM edges WHERE snapshot_id=? AND (source_id=? OR target_id=?) LIMIT 200",
          [snapshot.id, symbol, symbol],
        );
        for (const row of rows) {
          const edge = json<GraphEdge>(row);
          if (this.excluded(edge.source.path, policy)) continue;
          const mappingSources = edge.resolution?.sources ?? [];
          if (
            options.exportOnly &&
            mappingSources.some(
              (source) =>
                this.excluded(source.path, policy) ||
                !isAllowedPath(source.path, policy, true) ||
                containsSecret(source.path),
            )
          )
            continue;
          if (
            mappingSources.some(
              (source) =>
                this.excluded(source.path, policy) ||
                source.snapshotId !== snapshot.id,
            )
          ) {
            // A hidden configuration cannot establish historical reachability.
            // Keep only the caller's own syntactic evidence, without its target
            // or private configuration paths/hashes.
            if (edge.from !== symbol) continue;
            edge.to = null;
            edge.evidence = "syntactic";
            delete edge.resolution;
          }
          if (
            options.exportOnly &&
            (!isAllowedPath(edge.source.path, policy, true) ||
              [edge.target, edge.source.path].some(containsSecret) ||
              !exportable(await readSymbol(edge.from)))
          )
            continue;
          if (edge.to) {
            const target = await readSymbol(edge.to);
            if (options.exportOnly && !exportable(target)) continue;
            if (!target || this.excluded(target.source.path, policy)) {
              edge.to = null;
              edge.evidence = "syntactic";
              delete edge.resolution;
            }
          }
          edges.set(edge.id, edge);
          next.push(edge.from);
          if (edge.to) next.push(edge.to);
          if (edges.size >= 200) break;
        }
      }
      frontier = next;
    }
    return [...edges.values()].slice(0, 200);
  }
  async getContext(input: {
    query: string;
    budgetTokens?: number;
    snapshotId?: string;
    mandatory?: string[];
    retrieval?: "lexical" | "graph" | "hybrid";
    exportOnly?: boolean;
    /**
     * The mandatory memory IDs a run in progress started with. Such a memory
     * stays mandatory after its validUntil passes, so a resumed run keeps the
     * requirements that shaped its first attempt. It only keeps a memory the
     * packet would otherwise drop for expiry; it never adds one, and the kept
     * memory goes through the same export checks as any other.
     */
    retainExpired?: readonly string[];
    /**
     * Repository paths to lead with, ahead of the paths the query names,
     * such as a tester's related tests and the code they exercise. Screened
     * like a path the query names: a priority hint within the budget, never
     * authority to read an excluded or unexportable file.
     */
    focusPaths?: readonly string[];
  }): Promise<ContextPacket> {
    const retrieval = input.retrieval ?? "hybrid";
    const exportOnly = input.exportOnly === true;
    const exportPolicy = exportOnly
      ? structuredClone(this.policy)
      : this.policy;
    if (!["lexical", "graph", "hybrid"].includes(retrieval))
      throw new Error("Unknown retrieval mode");
    // Lexical/graph retrieval must not pay embedding-index costs. Hybrid heals
    // missing vectors below, after cheap validation and mandatory-budget checks.
    const snapshot = input.snapshotId
      ? await this.snapshot(input.snapshotId)
      : await this.index({ semantic: false });
    if (input.snapshotId) await this.touchSnapshot(snapshot.id);
    const budget = input.budgetTokens ?? this.policy.maxContextTokens;
    if (
      !Number.isInteger(budget) ||
      budget < 1 ||
      budget > this.policy.maxContextTokens
    )
      throw new Error("Context budget is outside project policy");
    if (containsSecret(input.query) || input.mandatory?.some(containsSecret))
      throw new Error("Context request contains a credential pattern");
    const exportableChunk = (chunk: Chunk): boolean =>
      !this.excluded(chunk.source.path, exportPolicy) &&
      (!exportOnly ||
        (isAllowedPath(chunk.source.path, exportPolicy, true) &&
          !containsSecret(chunk.source.path) &&
          !containsSecret(chunk.text)));
    // An expired memory is dropped before anything else reads it: it never
    // enters the mandatory set, its export checks or the retrieved items.
    // Expiry only removes memories; it never adds text to a packet. A run in
    // progress keeps an expired requirement or constraint it started with.
    const now = this.now();
    const retainExpired = new Set(input.retainExpired ?? []);
    const expiredMemoryIds: string[] = [];
    const retainedMemoryIds: string[] = [];
    const pendingMemoryIds: string[] = [];
    const memories = (await this.listMemories()).filter((memory) => {
      if (!(
        memory.status === "accepted" ||
        (memory.status === "conflicted" &&
          ["constraint", "requirement"].includes(memory.kind))
      ))
        return false;
      // A memory that has not started yet is absent, like an expired one;
      // it is never retained for a run, which could not have started with it.
      if (memoryNotYetValid(memory, now)) {
        pendingMemoryIds.push(memory.id);
        return false;
      }
      if (!memoryExpired(memory, now)) return true;
      if (
        retainExpired.has(memory.id) &&
        ["constraint", "requirement"].includes(memory.kind)
      ) {
        retainedMemoryIds.push(memory.id);
        return true;
      }
      expiredMemoryIds.push(memory.id);
      return false;
    });
    const mandatoryMemories = memories.filter((memory) =>
      ["constraint", "requirement"].includes(memory.kind),
    );
    if (exportOnly) {
      const unexportable = unexportableMandatoryMemory(
        mandatoryMemories.map((memory) => ({
          memoryId: memory.id,
          kind: memory.kind,
          text: memory.text,
          visibility: memory.visibility,
          sources: memory.sources,
        })),
        exportPolicy,
      );
      if (unexportable) throw new Error(unexportable);
    }
    const authorizations = await this.exportAuthorizations();
    const mandatorySources = mandatoryMemories.map((memory) => {
      const textSha256 = hash(memory.text);
      return {
        memoryId: memory.id,
        text: memory.text,
        textSha256,
        visibility: memory.visibility,
        sources: memory.sources,
        exportAuthorized: authorizations.has(`${memory.id}:${textSha256}`),
      };
    });
    // Every contributing record must be authorized, including duplicates of
    // the same text, and nothing is dropped to make the export succeed.
    const unauthorized = mandatorySources.filter(
      (entry) => !entry.exportAuthorized,
    );
    if (exportOnly && unauthorized.length)
      throw new Error(unauthorizedMandatoryMemory(unauthorized));
    const mandatory = [
      ...new Set([
        ...(input.mandatory ?? []),
        ...mandatoryMemories.map((memory) => memory.text),
      ]),
    ];
    let used =
      estimateTokens(input.query) +
      mandatory.reduce((total, text) => total + estimateTokens(text), 0) +
      64;
    if (used > budget)
      throw new Error(
        `Mandatory context needs at least ${used} tokens; budget is ${budget}. Increase the permitted budget or refine the task.`,
      );
    const candidates = new Map<string, ContextItem>();
    const exportScope = exportOnly
      ? await this.ensureExportScope(snapshot.id, exportPolicy)
      : null;
    try {
      // Writes and embedding work finish before the read view opens, so every
      // retrieval query below reads one consistent database state.
      let queryVector: Awaited<ReturnType<LocalEmbeddings["embed"]>> = null;
      if (retrieval === "hybrid" && !this.vectorError) {
        await this.ensureSnapshotEmbeddings(snapshot.id);
        queryVector = await this.embeddings.embed(input.query);
      }
      // The export-eligible chunks live in a TEMP table of the main connection,
      // which a separate reader cannot see, so cloud-export retrieval keeps the
      // main connection and has no read view.
      const retrieve = async () => {
        // First statement of the view: it fixes the read snapshot and fails
        // if retention removed this snapshot after the earlier check.
        await this.snapshot(snapshot.id);
        const terms = [
          ...new Set(input.query.match(/[\p{L}\p{N}_]{2,}/gu) ?? []),
        ].slice(0, 24);
        if (terms.length) {
          const match = terms
            .map((term) => `"${term.replaceAll('"', '""')}"`)
            .join(" OR ");
          const rankTerms = terms.slice(0, 8).map((term) => term.toLowerCase());
          const publicRank = rankTerms
            .map(() => "(instr(lower(c.path || ' ' || c.text), ?) > 0)")
            .join(" + ");
          const rows = await this.db.all<Payload>(
            exportOnly
              ? `SELECT c.payload FROM chunks_fts JOIN chunks c ON c.id=chunks_fts.id AND c.snapshot_id=chunks_fts.snapshot_id JOIN context_export_eligible eligible ON eligible.chunk_id=c.id AND eligible.scope=? WHERE chunks_fts MATCH ? AND chunks_fts.snapshot_id=? ORDER BY (${publicRank}) DESC, length(c.text), c.id LIMIT 80`
              : "SELECT c.payload FROM chunks_fts JOIN chunks c ON c.id=chunks_fts.id AND c.snapshot_id=chunks_fts.snapshot_id WHERE chunks_fts MATCH ? AND chunks_fts.snapshot_id=? ORDER BY bm25(chunks_fts,0,0,4,1) LIMIT 80",
            exportOnly
              ? [exportScope, match, snapshot.id, ...rankTerms]
              : [match, snapshot.id],
          );
          const matching = rows
            .map((row) => json<Chunk>(row))
            .filter(exportableChunk);
          // Cloud ranking sees only eligible chunks and uses per-chunk signals,
          // never private-corpus BM25 statistics or an unbounded result set.
          matching.slice(0, 80).forEach((chunk, index) => {
            candidates.set(chunk.id, {
              ...chunk,
              kind: /\.(?:md|txt|rst|adoc)$/i.test(chunk.source.path)
                ? "document"
                : "code",
              score: 1 / (60 + index),
            });
          });
        }
        let semantic = false;
        const warnings = [...snapshot.coverage.errors];
        // IDs only: the text of an expired memory never reaches the packet.
        if (expiredMemoryIds.length)
          warnings.push(
            `Expired memory left out of context: ${expiredMemoryIds.join(", ")}. Review it with graph-engine memory-review, then propose a successor with memory-add --supersedes <id> if it still applies.`,
          );
        if (pendingMemoryIds.length)
          warnings.push(
            `Memory not yet valid left out of context: ${pendingMemoryIds.join(", ")}.`,
          );
        if (retainedMemoryIds.length)
          warnings.push(
            `Expired memory kept for the run in progress that started with it: ${retainedMemoryIds.join(", ")}.`,
          );
        for (const memory of mandatoryMemories)
          if (memory.status === "conflicted")
            warnings.push(
              `Mandatory memory ${memory.id} has an unresolved conflict; review is required and its original constraint remains in force.`,
            );
        if (retrieval === "hybrid" && !this.vectorError) {
          if (queryVector) {
            const rows = await this.db.all<Payload & { distance: number }>(
              exportOnly
                ? "SELECT c.payload, vec_distance_cosine(e.vector,?) AS distance FROM chunks c JOIN chunk_embeddings ce ON ce.snapshot_id=c.snapshot_id AND ce.chunk_id=c.id JOIN embeddings e ON e.cache_key=ce.cache_key JOIN context_export_eligible eligible ON eligible.chunk_id=c.id AND eligible.scope=? WHERE c.snapshot_id=? AND e.model=? ORDER BY distance,c.id LIMIT 80"
                : "SELECT c.payload, vec_distance_cosine(e.vector,?) AS distance FROM chunks c JOIN chunk_embeddings ce ON ce.snapshot_id=c.snapshot_id AND ce.chunk_id=c.id JOIN embeddings e ON e.cache_key=ce.cache_key WHERE c.snapshot_id=? AND e.model=? ORDER BY distance LIMIT 80",
              exportOnly
                ? [
                    Buffer.from(queryVector.buffer),
                    exportScope,
                    snapshot.id,
                    EMBEDDING_KEY,
                  ]
                : [Buffer.from(queryVector.buffer), snapshot.id, EMBEDDING_KEY],
            );
            const matching = rows
              .map((row) => json<Chunk>(row))
              .filter(exportableChunk)
              .slice(0, 80);
            semantic = matching.length > 0;
            matching.forEach((chunk, index) => {
              candidates.set(chunk.id, {
                ...chunk,
                kind: "code",
                score:
                  (candidates.get(chunk.id)?.score ?? 0) + 1 / (60 + index),
              });
            });
          } else warnings.push(this.embeddings.warning);
        } else if (retrieval === "hybrid")
          warnings.push(`Vector extension unavailable: ${this.vectorError}`);
        if (retrieval !== "hybrid")
          warnings.push(
            `Retrieval mode ${retrieval}: semantic search intentionally disabled`,
          );
        for (const memory of memories.filter(
          (memory) =>
            !exportOnly && !["constraint", "requirement"].includes(memory.kind),
        )) {
          const matches = terms.filter((term) =>
            memory.text.toLowerCase().includes(term.toLowerCase()),
          ).length;
          if (matches)
            candidates.set(memory.id, {
              id: memory.id,
              kind: "memory",
              text: memory.text,
              memoryId: memory.id,
              score: matches / Math.max(terms.length, 1) / 50,
            });
        }
        // An exact repository path in the task is stronger evidence than fuzzy
        // term overlap. Resolve only paths present in this frozen snapshot, and
        // preserve all normal exclusions; this is a priority hint, not authority
        // to read an arbitrary file or bypass the context budget.
        const pathHints = [
          ...new Set(
            [
              ...(input.focusPaths ?? []),
              ...(input.query.match(
                /(?<![A-Za-z0-9_./-])(?:[A-Za-z0-9_.-]+\/)*[A-Za-z0-9_.-]+/g,
              ) ?? []),
            ]
              .map((value) => value.replace(/[.,;:!?]+$/, ""))
              .filter(
                (value) =>
                  /\.[A-Za-z0-9]{1,8}$/.test(value) &&
                  isAllowedPath(value, exportPolicy, exportOnly) &&
                  (!exportOnly || !containsSecret(value)) &&
                  !this.excluded(value, exportPolicy),
              ),
          ),
        ].slice(0, 8);
        const rankingTerms = terms
          .filter((term) => term.length >= 4)
          .map((term) => term.toLowerCase());
        for (const hintedPath of pathHints) {
          const rows = await this.db.all<Payload>(
            "SELECT payload FROM chunks WHERE snapshot_id=? AND path=? ORDER BY rowid LIMIT 64",
            [snapshot.id, hintedPath],
          );
          const ranked = rows
            .map((row) => {
              const chunk = json<Chunk>(row);
              const lower = chunk.text.toLowerCase();
              const matches = rankingTerms.filter((term) =>
                lower.includes(term),
              );
              return {
                chunk,
                score:
                  1 +
                  matches.length / 100 +
                  1 / (1 + chunk.source.startLine) / 1000,
              };
            })
            .filter(({ chunk }) => exportableChunk(chunk))
            .sort(
              (a, b) =>
                b.score - a.score || a.chunk.id.localeCompare(b.chunk.id),
            )
            .slice(0, 12);
          for (const { chunk, score } of ranked)
            candidates.set(chunk.id, {
              ...chunk,
              kind: /\.(?:md|txt|rst|adoc)$/i.test(chunk.source.path)
                ? "document"
                : "code",
              score,
            });
        }
        const topPaths = [
          ...new Set(
            [...candidates.values()]
              .sort((a, b) => b.score - a.score)
              .slice(0, 5)
              .flatMap((item) => (item.source ? [item.source.path] : [])),
          ),
        ];
        for (const path of retrieval === "lexical" ? [] : topPaths) {
          const related = await this.neighbors(
            hash(`file:${path}`),
            snapshot.id,
            1,
            { exportOnly, policy: exportPolicy },
          );
          for (const edge of related.slice(0, 10)) {
            const target = edge.to
              ? await this.db.get<Payload>(
                  "SELECT payload FROM symbols WHERE snapshot_id=? AND id=?",
                  [snapshot.id, edge.to],
                )
              : undefined;
            const path = target
              ? json<CodeSymbol>(target).source.path
              : edge.source.path;
            if (
              this.excluded(path, exportPolicy) ||
              (exportOnly &&
                (!isAllowedPath(path, exportPolicy, true) ||
                  containsSecret(path)))
            )
              continue;
            const rows = await this.db.all<Payload>(
              "SELECT payload FROM chunks WHERE snapshot_id=? AND path=? LIMIT 8",
              [snapshot.id, path],
            );
            for (const row of rows) {
              const chunk = json<Chunk>(row);
              if (exportableChunk(chunk) && !candidates.has(chunk.id))
                candidates.set(chunk.id, {
                  ...chunk,
                  kind: "code",
                  score: 1 / 150,
                });
            }
          }
        }
        const items: ContextItem[] = [];
        const textHashes = new Set<string>();
        for (const candidate of [...candidates.values()]
          .filter(
            (item) =>
              !exportOnly ||
              (item.source !== undefined && exportableChunk(item as Chunk)),
          )
          .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))) {
          const digest = hash(candidate.text);
          if (textHashes.has(digest)) continue;
          const size =
            estimateTokens(candidate.text) +
            estimateTokens(candidate.source?.path ?? "") +
            48;
          if (used + size > budget) continue;
          used += size;
          textHashes.add(digest);
          items.push(candidate);
        }
        if (candidates.size > items.length)
          warnings.push(
            "Some candidates were omitted by the context budget or deduplication",
          );
        warnings.push(
          "Token estimate is a conservative UTF-8 byte bound; provider message framing is budgeted separately",
        );
        if (input.snapshotId)
          warnings.push(
            "Explicit snapshot requested: evidence represents that snapshot, not necessarily current working files",
          );
        // Documentation ages: say so when a retrieved knowledge pack is old.
        for (const packPath of new Set(
          items
            .map((item) => item.source?.path)
            .filter((file): file is string =>
              Boolean(file?.startsWith(`${KNOWLEDGE_PACK_DIR}/`)),
            ),
        )) {
          const row = await this.db.get<Payload>(
            "SELECT payload FROM files WHERE snapshot_id=? AND path=?",
            [snapshot.id, packPath],
          );
          const retrieved = row
            ? /^retrieved: (.+)$/m.exec(
                json<ParsedFile>(row).text.slice(0, 2000),
              )?.[1]
            : undefined;
          const age = retrieved
            ? (Date.now() - Date.parse(retrieved)) / 86_400_000
            : Number.NaN;
          if (!(age <= 180))
            warnings.push(
              `Knowledge pack ${packPath} was retrieved ${retrieved ?? "at an unknown time"}, over 180 days ago or undated; check the source for newer documentation`,
            );
        }
        return {
          version: SCHEMA_VERSION,
          projectId: this.projectId,
          snapshotId: snapshot.id,
          query: input.query,
          mandatory,
          mandatorySources,
          items,
          estimatedTokens: used,
          budgetTokens: budget,
          coverage: {
            semantic,
            graph:
              retrieval === "lexical"
                ? "Graph expansion intentionally disabled by lexical retrieval mode."
                : "Syntax declarations, imports and calls with bounded snapshot-only JS/TS, Python, Go, Java, C#, Rust and Dart declaration bindings where resolution metadata is present and a trusted runtime is available. Static bindings are not runtime proofs or full-program typechecks; unsupported, ambiguous or resource-limited cases retain syntactic/heuristic evidence. Expansion limited to 1 hop, 5 seed files.",
            warnings,
          },
        };
      };
      if (!exportOnly) return await this.readView(retrieve);
      const packet = await retrieve();
      // No read view here: fail rather than return an empty packet if a
      // prune removed the snapshot while this read ran.
      await this.snapshot(snapshot.id);
      return packet;
    } finally {
      if (exportScope) await this.releaseExportScope(exportScope);
    }
  }
  async listMemories(): Promise<MemoryRecord[]> {
    await this.ready;
    return (
      await this.db.all<Payload>(
        "SELECT payload FROM memories WHERE project_id=? ORDER BY rowid",
        [this.projectId],
      )
    ).map((row) => json<MemoryRecord>(row));
  }
  private validateMemory(record: MemoryRecord): void {
    // Empty text is a missing field, not a sensitive one (#281).
    if (typeof record.text === "string" && !record.text.trim())
      throw new Error("Memory text is required");
    if (
      record.version !== SCHEMA_VERSION ||
      record.projectId !== this.projectId ||
      !/^[a-zA-Z0-9_-]{8,80}$/.test(record.id) ||
      ![
        "observation",
        "decision",
        "requirement",
        "constraint",
        "solution",
      ].includes(record.kind) ||
      typeof record.text !== "string" ||
      !record.text.trim() ||
      record.text.length > 100000 ||
      containsSecret(record.text)
    )
      throw new Error("Invalid or sensitive memory record");
    if (
      !Array.isArray(record.sources) ||
      record.sources.some(
        (source) =>
          !safePath(source.path) ||
          this.excluded(source.path) ||
          !Number.isInteger(source.startLine) ||
          !Number.isInteger(source.endLine) ||
          source.startLine < 1 ||
          source.endLine < source.startLine ||
          typeof source.contentHash !== "string" ||
          typeof source.snapshotId !== "string",
      )
    )
      throw new Error("Memory has an invalid or excluded source");
    if (record.supersedes && !/^[a-zA-Z0-9_-]{8,80}$/.test(record.supersedes))
      throw new Error("Invalid superseded memory id");
    if (record.assertions !== undefined)
      record.assertions = parseReviewedAssertions(record.assertions);
    // A stored memory whose expiry has passed is still valid, but one that
    // expires at or before its own creation (a hand-edited or tampered
    // shared file) is not.
    if (record.validUntil !== undefined) {
      record.validUntil = parseMemoryExpiry(record.validUntil);
      if (Date.parse(record.validUntil) <= Date.parse(record.createdAt))
        throw new Error("A memory cannot expire before it was created");
    }
    if (record.validFrom !== undefined) {
      record.validFrom = parseMemoryValidFrom(record.validFrom);
      if (
        record.validUntil !== undefined &&
        Date.parse(record.validUntil) <= Date.parse(record.validFrom)
      )
        throw new Error("A memory cannot expire before it starts");
    }
  }
  /** A new expiry a person gives must still lie ahead. */
  private futureExpiry(input: string): string {
    const validUntil = parseMemoryExpiry(input);
    if (Date.parse(validUntil) <= this.now())
      throw new Error(
        `The memory expiry ${validUntil} has already passed; give a later expiry (validUntil, or --valid-until on the command line)`,
      );
    return validUntil;
  }
  /**
   * A person's proposal from the command line or dashboard. Each source is
   * cited as file lines and resolved against a fresh snapshot of the working
   * tree; a successor names the accepted memory its acceptance retires.
   */
  async proposeMemory(input: {
    text: string;
    kind: MemoryKind;
    sources?: SourceLocation[];
    supersedes?: string;
    validUntil?: string;
    validFrom?: string;
  }): Promise<MemoryRecord> {
    await this.ready;
    if (input.validUntil !== undefined) this.futureExpiry(input.validUntil);
    if (input.validFrom !== undefined) parseMemoryValidFrom(input.validFrom);
    if (input.supersedes !== undefined) {
      const previous = await this.memory(input.supersedes);
      if (previous.status !== "accepted")
        throw new Error(
          `Only an accepted memory can be superseded; ${previous.id} is ${previous.status}`,
        );
    }
    return this.createMemory({
      text: input.text,
      kind: input.kind,
      sources: await this.resolveSources(input.sources ?? []),
      ...(input.supersedes !== undefined
        ? { supersedes: input.supersedes }
        : {}),
      ...(input.validUntil !== undefined
        ? { validUntil: input.validUntil }
        : {}),
      ...(input.validFrom !== undefined ? { validFrom: input.validFrom } : {}),
    });
  }
  /**
   * Source evidence for cited file lines, taken from one fresh snapshot of
   * the working tree with the content hash that snapshot recorded, so the
   * evidence matches the index exactly. A file the index leaves out, or
   * lines past its end, are refused.
   */
  async resolveSources(
    locations: SourceLocation[],
  ): Promise<SourceReference[]> {
    await this.ready;
    if (!locations.length) return [];
    for (const { path: file, startLine, endLine } of locations) {
      if (!safePath(file))
        throw new Error(
          `Source ${JSON.stringify(file)} is not a repository-relative path with forward slashes`,
        );
      if (
        !Number.isInteger(startLine) ||
        !Number.isInteger(endLine) ||
        startLine < 1 ||
        endLine < startLine
      )
        throw new Error(
          `Source ${file} needs a line range L<start>-L<end> with 1 <= start <= end`,
        );
    }
    const snapshot = await this.index({ semantic: false });
    const sources: SourceReference[] = [];
    for (const { path: file, startLine, endLine } of locations) {
      const row = await this.db.get<Payload & { content_hash: string }>(
        "SELECT content_hash,payload FROM files WHERE snapshot_id=? AND path=?",
        [snapshot.id, file],
      );
      if (!row) {
        const exists = await lstat(join(this.root, file)).then(
          () => true,
          () => false,
        );
        throw new Error(
          exists
            ? `Source ${file} is not indexed, so it cannot be cited: it is excluded by policy or Git, outside the working set, not a regular text file, larger than 1 MiB, or matches a credential pattern`
            : `Source ${file} does not exist in the working tree`,
        );
      }
      const lines = lineCount(json<ParsedFile>(row).text);
      if (endLine > lines)
        throw new Error(
          lines
            ? `Source ${file} has ${lines} line${lines === 1 ? "" : "s"}; cite lines within 1-${lines}`
            : `Source ${file} is empty, so it has no lines to cite`,
        );
      sources.push({
        path: file,
        startLine,
        endLine,
        contentHash: row.content_hash,
        snapshotId: snapshot.id,
      });
    }
    return sources;
  }
  async createMemory(input: {
    text: string;
    kind: MemoryKind;
    sources?: SourceReference[];
    supersedes?: string;
    validUntil?: string;
    validFrom?: string;
    proposedBy?: "local" | "cloud";
  }): Promise<MemoryRecord> {
    await this.ready;
    const validFrom =
      input.validFrom !== undefined
        ? parseMemoryValidFrom(input.validFrom)
        : undefined;
    const validUntil =
      input.validUntil !== undefined
        ? this.futureExpiry(input.validUntil)
        : undefined;
    const record: MemoryRecord = {
      version: SCHEMA_VERSION,
      id: randomUUID(),
      projectId: this.projectId,
      kind: input.kind,
      text: input.text,
      visibility: "private",
      status: "proposed",
      createdAt: new Date(this.now()).toISOString(),
      sources: input.sources ?? [],
      ...(input.supersedes ? { supersedes: input.supersedes } : {}),
      ...(validUntil ? { validUntil } : {}),
      ...(validFrom ? { validFrom } : {}),
      ...(input.proposedBy ? { proposedBy: input.proposedBy } : {}),
    };
    this.validateMemory(record);
    if (record.supersedes) await this.memory(record.supersedes);
    await this.verifyMemorySources(record.sources);
    await this.db.batch(
      [
        {
          sql: "INSERT INTO memories(id,project_id,status,payload) VALUES(?,?,?,?)",
          params: [
            record.id,
            this.projectId,
            record.status,
            JSON.stringify(record),
          ],
        },
      ],
      [...new Set(record.sources.map((source) => source.snapshotId))],
    );
    return record;
  }
  private async verifyMemorySources(sources: SourceReference[]): Promise<void> {
    for (const source of sources) {
      await this.snapshot(source.snapshotId);
      const file = await this.db.get<Payload>(
        "SELECT payload FROM files WHERE snapshot_id=? AND path=? AND content_hash=?",
        [source.snapshotId, source.path, source.contentHash],
      );
      // The index's own ranges count the empty line after a final newline
      // (a whole-file symbol ends on it), and the engine hands those ranges
      // on as evidence, so this check keeps the index's count. A person's
      // citation is checked exactly in resolveSources and knowledge-cite.
      if (
        !file ||
        source.endLine > json<ParsedFile>(file).text.split("\n").length
      )
        throw new Error("Memory source does not match indexed evidence");
    }
  }
  private async exportAuthorizations(): Promise<Set<string>> {
    const rows = await this.db.all<{ memory_id: string; text_sha256: string }>(
      "SELECT memory_id,text_sha256 FROM memory_export_authorizations",
    );
    return new Set(rows.map((row) => `${row.memory_id}:${row.text_sha256}`));
  }
  /**
   * The packet with each mandatory source's export authorization read again
   * from the authorization table, so consent withdrawn after the packet was
   * built (memory-export-revoke) refuses the next cloud dispatch. It only
   * ever withdraws authorization; a source without a memory stays unauthorized.
   */
  async withCurrentExportAuthorization(
    packet: ContextPacket,
  ): Promise<ContextPacket> {
    await this.ready;
    if (!packet.mandatorySources) return packet;
    const authorizations = await this.exportAuthorizations();
    return {
      ...packet,
      mandatorySources: packet.mandatorySources.map((entry) => ({
        ...entry,
        exportAuthorized:
          entry.exportAuthorized === true &&
          entry.memoryId !== undefined &&
          entry.textSha256 !== undefined &&
          authorizations.has(`${entry.memoryId}:${entry.textSha256}`),
      })),
    };
  }
  /** Shows exactly what memoryExportAuthorize would release, without recording consent. */
  async memoryExportReview(id: string): Promise<{
    id: string;
    kind: MemoryKind;
    status: MemoryRecord["status"];
    visibility: MemoryRecord["visibility"];
    text: string;
    textSha256: string;
    /** SHA-256 of the stored record exactly as read, so a later accept can refuse a changed one. */
    payloadSha256: string;
    supersedes?: string;
    sources: SourceReference[];
    exportAuthorized: boolean;
  }> {
    await this.ready;
    const payload = await this.memoryPayload(id);
    const record = JSON.parse(payload) as MemoryRecord;
    this.validateMemory(record);
    const textSha256 = hash(record.text);
    return {
      id: record.id,
      kind: record.kind,
      status: record.status,
      visibility: record.visibility,
      text: record.text,
      textSha256,
      payloadSha256: hash(payload),
      ...(record.supersedes !== undefined
        ? { supersedes: record.supersedes }
        : {}),
      sources: record.sources,
      exportAuthorized: (await this.exportAuthorizations()).has(
        `${record.id}:${textSha256}`,
      ),
    };
  }
  /**
   * Records operator consent to export one accepted, shared memory's exact
   * text to cloud consumers. The caller must echo the SHA-256 of the text it
   * reviewed; sharing alone never authorizes export.
   */
  async authorizeMemoryExport(
    id: string,
    textSha256: string,
  ): Promise<{ id: string; textSha256: string; authorizedAt: string }> {
    const record = await this.checkMemoryExport(id, textSha256);
    const authorizedAt = new Date().toISOString();
    await this.db.run(
      "INSERT OR IGNORE INTO memory_export_authorizations(memory_id,text_sha256,authorized_at) VALUES(?,?,?)",
      [record.id, textSha256, authorizedAt],
    );
    return { id: record.id, textSha256, authorizedAt };
  }
  /**
   * Every check authorizeMemoryExport makes before it records consent, and
   * nothing recorded: the memory must be accepted, shared, free of
   * credentials, sourced inside exportPaths, and the SHA-256 must match its
   * exact text. The command line runs it first, so a person is never asked
   * to confirm an authorization that would be refused.
   */
  async checkMemoryExport(
    id: string,
    textSha256: string,
  ): Promise<MemoryRecord> {
    await this.ready;
    const record = await this.memory(id);
    this.validateMemory(record);
    if (record.status !== "accepted")
      throw new Error("Only accepted memories can be authorized for export");
    if (record.visibility !== "shared")
      throw new Error("Share the memory before authorizing its export");
    const replace = `propose a sourced replacement with graph-engine memory-add --kind ${record.kind} --source <path>#L<start>-L<end> --supersedes ${record.id} "<text>", then accept, share and authorize that one`;
    if (containsSecret(record.text))
      throw new Error(
        `Memory text matches a credential pattern, so it cannot be exported; ${replace}`,
      );
    if (record.sources.length === 0)
      throw new Error(
        `Memory needs source evidence inside the export policy before it can be exported, and ${record.id} has none; ${replace}`,
      );
    const outside = record.sources.filter(
      (source) =>
        !isAllowedPath(source.path, this.policy, true) ||
        containsSecret(source.path),
    );
    if (outside.length) {
      // A path that looks like a credential is counted, never printed.
      const named = outside
        .map((source) => source.path)
        .filter((path) => !containsSecret(path));
      const hidden = outside.length - named.length;
      throw new Error(
        `Memory needs source evidence inside the export policy before it can be exported; outside exportPaths: ${[
          ...named,
          ...(hidden
            ? [`${hidden} path(s) that match a credential pattern`]
            : []),
        ].join(", ")}. To cite evidence inside exportPaths, ${replace}`,
      );
    }
    await this.verifyMemorySources(record.sources);
    if (textSha256 !== hash(record.text))
      throw new Error("The SHA-256 does not match this memory's exact text");
    return record;
  }
  /** Withdraws every recorded cloud-export consent for one memory. */
  async revokeMemoryExport(
    id: string,
  ): Promise<{ id: string; removed: number }> {
    await this.ready;
    const record = await this.memory(id);
    const rows = await this.db.all<{ text_sha256: string }>(
      "SELECT text_sha256 FROM memory_export_authorizations WHERE memory_id=?",
      [record.id],
    );
    await this.db.run(
      "DELETE FROM memory_export_authorizations WHERE memory_id=?",
      [record.id],
    );
    return { id: record.id, removed: rows.length };
  }
  private async memoryPayload(id: string): Promise<string> {
    const row = await this.db.get<Payload>(
      "SELECT payload FROM memories WHERE id=? AND project_id=?",
      [id, this.projectId],
    );
    if (!row)
      throw new Error(
        /^[A-Za-z0-9_-]{1,80}$/.test(id)
          ? `No memory named ${id} in this project`
          : "No memory with that ID in this project",
      );
    return row.payload;
  }
  private async memory(id: string): Promise<MemoryRecord> {
    return JSON.parse(await this.memoryPayload(id)) as MemoryRecord;
  }
  async setMemoryAssertions(id: string, input: unknown): Promise<MemoryRecord> {
    await this.ready;
    const original = await this.memoryPayload(id);
    const previous = JSON.parse(original) as MemoryRecord;
    const record = attachReviewedAssertions(previous, input);
    this.validateMemory(record);
    await this.db.batch([
      {
        sql: "UPDATE memories SET payload=? WHERE id=? AND project_id=? AND status='proposed' AND payload=?",
        params: [JSON.stringify(record), id, this.projectId, original],
        expectedChanges: 1,
      },
    ]);
    return record;
  }
  /**
   * A person declines a proposal. It stays on record, private, and is never
   * accepted or retrieved; the reason is kept with it.
   */
  async rejectMemory(id: string, reason: string): Promise<MemoryRecord> {
    await this.ready;
    const trimmed = reason.trim();
    if (!trimmed) throw new Error("Say why the proposal is rejected");
    if (containsSecret(trimmed))
      throw new Error("The reason contains a potential secret; rephrase it");
    const original = await this.memoryPayload(id);
    const record: MemoryRecord = JSON.parse(original);
    if (record.status !== "proposed")
      throw new Error(
        `Only a proposed memory can be rejected; this one is ${record.status}`,
      );
    record.status = "rejected";
    record.rejectionReason = trimmed.slice(0, 2000);
    await this.db.batch([
      {
        sql: "UPDATE memories SET status=?,payload=? WHERE id=? AND project_id=? AND status='proposed' AND payload=?",
        params: [
          "rejected",
          JSON.stringify(record),
          id,
          this.projectId,
          original,
        ],
        expectedChanges: 1,
      },
    ]);
    return record;
  }
  /**
   * A person accepts a proposal, optionally setting or replacing the expiry
   * it was proposed with. An accepted memory's expiry is fixed; a successor
   * (memory-add --supersedes) changes it.
   */
  async acceptMemory(
    id: string,
    options: {
      validUntil?: string;
      validFrom?: string;
      /** The memoryExportReview payloadSha256 the person confirmed; refuse if the record is no longer that. */
      expectedPayloadSha256?: string;
    } = {},
  ): Promise<MemoryRecord> {
    await this.ready;
    const original = await this.memoryPayload(id);
    if (
      options.expectedPayloadSha256 !== undefined &&
      hash(original) !== options.expectedPayloadSha256
    )
      throw new Error(
        `Memory ${id} changed while you were confirming, so nothing was accepted; review it again and re-run memory-accept`,
      );
    const record = JSON.parse(original) as MemoryRecord;
    if (
      record.status === "superseded" ||
      record.status === "conflicted" ||
      record.status === "rejected"
    )
      throw new Error(
        `A ${record.status} memory cannot be accepted; propose a new one instead`,
      );
    this.validateMemory(record);
    if (record.status === "accepted") {
      if (
        options.validUntil !== undefined &&
        parseMemoryExpiry(options.validUntil) !== record.validUntil
      )
        throw new Error(
          `Memory ${record.id} is already accepted, so its expiry cannot change; propose a successor with memory-add --supersedes ${record.id} --valid-until <iso>`,
        );
      if (
        options.validFrom !== undefined &&
        parseMemoryValidFrom(options.validFrom) !== record.validFrom
      )
        throw new Error(
          `Memory ${record.id} is already accepted, so its validFrom cannot change; propose a successor with memory-add --supersedes ${record.id} --valid-from <iso>`,
        );
      return record;
    }
    if (options.validFrom !== undefined)
      record.validFrom = parseMemoryValidFrom(options.validFrom);
    if (options.validUntil !== undefined)
      record.validUntil = this.futureExpiry(options.validUntil);
    else if (
      record.validUntil !== undefined &&
      Date.parse(record.validUntil) <= this.now()
    )
      throw new Error(
        `The proposed expiry ${record.validUntil} has already passed; accept with a later --valid-until`,
      );
    this.validateMemory(record);
    record.status = "accepted";
    const statements: Statement[] = [];
    if (record.supersedes) {
      const previousPayload = await this.memoryPayload(record.supersedes);
      const previous = JSON.parse(previousPayload) as MemoryRecord;
      if (previous.status !== "accepted")
        throw new Error("Only an accepted memory can be superseded");
      this.validateMemory(previous);
      const findings = reviewSupersession(record, await this.listMemories());
      if (findings.length)
        throw new Error(
          `Supersession requires review: ${findings.map((finding) => finding.reason).join(" ")}`,
        );
      previous.status = "superseded";
      statements.push({
        sql: "UPDATE memories SET status=?,payload=? WHERE id=? AND project_id=? AND status='accepted' AND payload=? AND NOT EXISTS (SELECT 1 FROM memories AS sibling WHERE sibling.project_id=? AND sibling.id<>? AND sibling.status IN ('accepted','conflicted') AND json_extract(sibling.payload,'$.supersedes')=?)",
        params: [
          previous.status,
          JSON.stringify(previous),
          previous.id,
          this.projectId,
          previousPayload,
          this.projectId,
          record.id,
          previous.id,
        ],
        expectedChanges: 1,
      });
    }
    statements.push({
      sql: "UPDATE memories SET status=?,payload=? WHERE id=? AND project_id=? AND payload=?",
      params: [
        record.status,
        JSON.stringify(record),
        id,
        this.projectId,
        original,
      ],
      expectedChanges: 1,
    });
    await this.db.batch(statements);
    return record;
  }
  async promoteMemory(
    id: string,
  ): Promise<{ path: string; record: MemoryRecord }> {
    await this.ready;
    const original = await this.memoryPayload(id);
    const record = JSON.parse(original) as MemoryRecord;
    this.validateMemory(record);
    if (record.status !== "accepted")
      throw new Error("Only accepted memories can be shared");
    record.visibility = "shared";
    const directory = join(this.root, ".graph", "knowledge");
    await mkdir(directory, { recursive: true });
    const canonicalRoot = await realpath(this.root);
    if (!(await realpath(directory)).startsWith(canonicalRoot + sep))
      throw new Error("Shared knowledge directory escapes the project");
    const path = `.graph/knowledge/${id}.json`,
      absolute = join(this.root, path);
    const output = JSON.stringify(record, null, 2) + "\n";
    try {
      await writeFile(absolute, output, { flag: "wx", mode: 0o644 });
    } catch (error) {
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "EEXIST" &&
        (await readFile(absolute, "utf8")) === output
      ))
        throw error;
    }
    await this.db.batch([
      {
        sql: "UPDATE memories SET payload=? WHERE id=? AND project_id=? AND status='accepted' AND payload=?",
        params: [JSON.stringify(record), id, this.projectId, original],
        expectedChanges: 1,
      },
    ]);
    return { path, record };
  }
  async importSharedMemories(): Promise<number> {
    await this.ready;
    const directory = join(this.knowledgeRoot, ".graph", "knowledge");
    let entries: string[];
    try {
      if (
        !(await realpath(directory)).startsWith(
          (await realpath(this.knowledgeRoot)) + sep,
        )
      )
        throw new Error("Shared knowledge directory escapes the project");
      entries = await readdir(directory);
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return 0;
      throw error;
    }
    let imported = 0;
    for (const name of entries.sort()) {
      if (!/^[a-zA-Z0-9_-]{8,80}\.json$/.test(name)) continue;
      const path = join(directory, name),
        info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink() || info.size > 150000)
        continue;
      const record = JSON.parse(await readFile(path, "utf8")) as MemoryRecord;
      this.validateMemory(record);
      if (
        record.id !== name.slice(0, -5) ||
        record.visibility !== "shared" ||
        !["accepted", "superseded", "conflicted"].includes(record.status)
      )
        throw new Error(`Invalid shared memory ${name}`);
      const existing = await this.db.get<Payload>(
        "SELECT payload FROM memories WHERE id=? AND project_id=?",
        [record.id, this.projectId],
      );
      if (existing) {
        const previous = json<MemoryRecord>(existing);
        this.validateMemory(previous);
        if (
          previous.status === "accepted" &&
          (previous.text !== record.text ||
            previous.kind !== record.kind ||
            JSON.stringify(previous.sources) !==
              JSON.stringify(record.sources) ||
            canonicalJson(previous.assertions ?? null) !==
              canonicalJson(record.assertions ?? null) ||
            previous.supersedes !== record.supersedes ||
            previous.validUntil !== record.validUntil ||
            previous.validFrom !== record.validFrom)
        ) {
          previous.status = "conflicted";
          await this.db.batch([
            {
              sql: "UPDATE memories SET status=?,payload=? WHERE id=? AND project_id=? AND payload=?",
              params: [
                previous.status,
                JSON.stringify(previous),
                previous.id,
                this.projectId,
                existing.payload,
              ],
              expectedChanges: 1,
            },
          ]);
        }
        continue;
      }
      // A shared file is only a file in the working tree: it need not be
      // committed, and an agent can write one. A record new to this database
      // is therefore imported as a proposal, never as an accepted memory, and
      // a person accepts it with memory-accept. A claimed conflict must also
      // arrive as a proposal: conflicted requirements remain mandatory, so
      // only a previously accepted record may enter that state. Superseded
      // records bind nothing and keep their status. Engines on one database
      // (parallel plan steps) can import the same file at once: a row
      // inserted since the check above came from that same file, so the
      // later insert keeps it rather than failing.
      const arrived: MemoryRecord =
        record.status !== "superseded"
          ? { ...record, status: "proposed" }
          : record;
      await this.db.run(
        "INSERT INTO memories(id,project_id,status,payload) VALUES(?,?,?,?) ON CONFLICT(id) DO NOTHING",
        [arrived.id, this.projectId, arrived.status, JSON.stringify(arrived)],
      );
      imported++;
    }
    // Imported links can conflict or form cycles. Preserve every record for
    // review rather than letting filename order choose an architecture decision.
    const memoryRows = await this.db.all<Payload>(
      "SELECT payload FROM memories WHERE project_id=? ORDER BY rowid",
      [this.projectId],
    );
    const allMemories = memoryRows.map((row) => json<MemoryRecord>(row));
    const payloads = new Map(
      memoryRows.map((row) => [json<MemoryRecord>(row).id, row.payload]),
    );
    const byId = new Map(allMemories.map((record) => [record.id, record]));
    const guards: Statement[] = [];
    const transitions: Statement[] = [];
    for (const record of allMemories)
      if (record.status === "accepted" && record.supersedes) {
        if (reviewSupersession(record, allMemories).length) continue;
        const previous = byId.get(record.supersedes);
        if (!previous) continue;
        if (previous.status === "accepted") {
          this.validateMemory(previous);
          guards.push({
            sql: "UPDATE memories SET payload=payload WHERE id=? AND project_id=? AND status='accepted' AND payload=?",
            params: [record.id, this.projectId, payloads.get(record.id)!],
            expectedChanges: 1,
          });
          transitions.push({
            sql: "UPDATE memories SET status=?,payload=? WHERE id=? AND project_id=? AND status='accepted' AND payload=? AND NOT EXISTS (SELECT 1 FROM memories AS sibling WHERE sibling.project_id=? AND sibling.id<>? AND sibling.status IN ('accepted','conflicted') AND json_extract(sibling.payload,'$.supersedes')=?)",
            params: [
              "superseded",
              JSON.stringify({ ...previous, status: "superseded" }),
              previous.id,
              this.projectId,
              payloads.get(previous.id)!,
              this.projectId,
              record.id,
              previous.id,
            ],
            expectedChanges: 1,
          });
        }
      }
    // Validate every candidate before any transition; chain order must not pick
    // which ancestor survives. A concurrent edit/sibling rolls the batch back.
    if (transitions.length) await this.db.batch([...guards, ...transitions]);
    return imported;
  }
  async listSummaries(snapshotId?: string): Promise<ContextSummary[]> {
    // Indexing writes, so resolve the current snapshot before the read view.
    const id = snapshotId ?? (await this.snapshot()).id;
    return this.readView(() => this.listSummariesRead(id));
  }
  private async listSummariesRead(
    snapshotId: string,
  ): Promise<ContextSummary[]> {
    const snapshot = await this.snapshot(snapshotId);
    const rows = await this.db.all<Payload>(
      "SELECT payload FROM summaries WHERE snapshot_id=? ORDER BY level,path",
      [snapshot.id],
    );
    // Rebuild the hierarchy if policy tightened since this snapshot. A parent
    // aggregate may otherwise leak excluded filenames/symbols through its text.
    const paths = await this.db.all<{ path: string }>(
      "SELECT path FROM files WHERE snapshot_id=?",
      [snapshot.id],
    );
    if (paths.some((file) => this.excluded(file.path)) || !rows.length) {
      const files = (
        await this.db.all<Payload>(
          "SELECT payload FROM files WHERE snapshot_id=?",
          [snapshot.id],
        )
      )
        .map((row) => json<ParsedFile>(row))
        .filter((file) => !this.excluded(file.path));
      return summarizeFiles(files, snapshot.id);
    }
    return rows.map((row) => json<ContextSummary>(row));
  }
  private solutionIdentity(
    input: SolutionInput,
    snapshotId: string,
  ): { cacheKey: string; inputsHash: string; policyHash: string } {
    if (!input.key || input.key.length > 200 || containsSecret(input.key))
      throw new Error("Invalid or sensitive solution cache key");
    const serialized = canonicalJson(input.inputs);
    const sensitive = (value: unknown): boolean =>
      typeof value === "string"
        ? containsSecret(value)
        : Array.isArray(value)
          ? value.some(sensitive)
          : !!value && typeof value === "object"
            ? Object.entries(value).some(
                ([key, item]) => containsSecret(key) || sensitive(item),
              )
            : false;
    if (
      serialized.length > 100_000 ||
      containsSecret(serialized) ||
      sensitive(input.inputs)
    )
      throw new Error("Invalid or sensitive solution cache inputs");
    const inputsHash = hash(serialized),
      policyHash = hash(canonicalJson(this.policy));
    return {
      inputsHash,
      policyHash,
      cacheKey: hash(
        canonicalJson({
          version: 1,
          projectId: this.projectId,
          key: input.key,
          inputsHash,
          policyHash,
          snapshotId,
          parser: PARSER_VERSION,
        }),
      ),
    };
  }
  async putSolution(
    input: SolutionInput & { value: string; sources: SourceReference[] },
  ): Promise<CachedSolution> {
    const snapshot = await this.snapshot(input.snapshotId);
    const identity = this.solutionIdentity(input, snapshot.id);
    if (
      !input.value.trim() ||
      input.value.length > 100_000 ||
      containsSecret(input.value) ||
      !input.sources.length ||
      input.sources.length > 100
    )
      throw new Error(
        "Solution cache needs bounded, non-sensitive text and source evidence",
      );
    for (const source of input.sources) {
      if (
        this.excluded(source.path) ||
        source.snapshotId !== snapshot.id ||
        !Number.isInteger(source.startLine) ||
        source.startLine < 1 ||
        !Number.isInteger(source.endLine) ||
        source.endLine < source.startLine
      )
        throw new Error("Invalid solution source provenance");
      const file = await this.db.get<Payload>(
        "SELECT payload FROM files WHERE snapshot_id=? AND path=?",
        [snapshot.id, source.path],
      );
      if (
        !file ||
        json<ParsedFile>(file).hash !== source.contentHash ||
        source.endLine > json<ParsedFile>(file).text.split("\n").length
      )
        throw new Error("Solution source does not match snapshot evidence");
    }
    const record: CachedSolution = {
      key: input.key,
      value: input.value,
      sources: structuredClone(input.sources),
      snapshotId: snapshot.id,
      policyHash: identity.policyHash,
      inputsHash: identity.inputsHash,
      createdAt: new Date().toISOString(),
    };
    await this.db.run(
      "INSERT OR REPLACE INTO solution_cache(cache_key,snapshot_id,policy_hash,payload) VALUES(?,?,?,?)",
      [
        identity.cacheKey,
        snapshot.id,
        identity.policyHash,
        JSON.stringify(record),
      ],
    );
    return record;
  }
  async getSolution(input: SolutionInput): Promise<CachedSolution | null> {
    const id = input.snapshotId ?? (await this.snapshot()).id;
    return this.readView(() =>
      this.getSolutionRead({ ...input, snapshotId: id }),
    );
  }
  private async getSolutionRead(
    input: SolutionInput,
  ): Promise<CachedSolution | null> {
    const snapshot = await this.snapshot(input.snapshotId);
    const identity = this.solutionIdentity(input, snapshot.id);
    const row = await this.db.get<Payload>(
      "SELECT payload FROM solution_cache WHERE cache_key=? AND snapshot_id=? AND policy_hash=?",
      [identity.cacheKey, snapshot.id, identity.policyHash],
    );
    if (!row) return null;
    const record = json<CachedSolution>(row);
    return record.sources.some((source) => this.excluded(source.path)) ||
      containsSecret(record.value)
      ? null
      : record;
  }
  async reviewMemories(
    snapshotId?: string,
    options: { withinDays?: number } = {},
  ): Promise<MemoryReview[]> {
    const withinDays = options.withinDays ?? 14;
    if (!Number.isInteger(withinDays) || withinDays < 0 || withinDays > 3650)
      throw new Error("--within-days must be a whole number from 0 to 3650");
    const id = snapshotId ?? (await this.snapshot()).id;
    const { snapshot, files, memories } = await this.readView(async () => {
      const snapshot = await this.snapshot(id);
      return {
        snapshot,
        files: await this.db.all<{ path: string; content_hash: string }>(
          "SELECT path,content_hash FROM files WHERE snapshot_id=?",
          [snapshot.id],
        ),
        memories: await this.listMemories(),
      };
    });
    if (memories.length > 2000)
      throw new Error(
        "Memory review limit exceeded: review at most 2000 records per project",
      );
    const reviews = reviewMemoryRecords(
      memories,
      new Map(files.map((file) => [file.path, file.content_hash])),
      snapshot.id,
      (path) => this.excluded(path),
      { now: this.now(), withinDays },
    );
    // A prune after the read view removes the snapshot; its reviews are then
    // returned but not stored.
    await this.db.batch(
      reviews.map((review) => ({
        sql: "INSERT OR REPLACE INTO memory_reviews(memory_id,snapshot_id,payload) SELECT ?,id,? FROM snapshots WHERE id=?",
        params: [review.memoryId, JSON.stringify(review), snapshot.id],
      })),
    );
    return reviews;
  }
  watch(
    options: {
      intervalMs?: number;
      onIndex?: (snapshot: RepositorySnapshot) => void | Promise<void>;
      onError?: (error: Error) => void;
      /**
       * Keep only the newest N snapshots after each index that creates one
       * (plus anything pruneSnapshots always protects). Unset or 0 disables.
       * Rows only: no VACUUM on a tick.
       */
      keepSnapshots?: number;
      /**
       * A snapshot younger than this many minutes is never pruned, so a client
       * that holds a snapshot ID across calls keeps it (default 60, 0 to 10080).
       */
      keepSnapshotsGraceMinutes?: number;
      /**
       * Extra snapshot IDs owned by other stores (plans/runs). Read again
       * immediately before each prune, after the engine is idle.
       */
      protectedSnapshotIds?: () => string[];
    } = {},
  ): { close(): Promise<void> } {
    const keepSnapshots = options.keepSnapshots ?? 0;
    if (
      !Number.isInteger(keepSnapshots) ||
      keepSnapshots < 0 ||
      keepSnapshots > 100_000
    )
      throw new Error(
        "Watch keepSnapshots must be an integer from 0 to 100000",
      );
    const graceMinutes = options.keepSnapshotsGraceMinutes ?? 60;
    if (
      !Number.isInteger(graceMinutes) ||
      graceMinutes < 0 ||
      graceMinutes > 10_080
    )
      throw new Error(
        "Watch keepSnapshotsGraceMinutes must be an integer from 0 to 10080",
      );
    const interval = options.intervalMs ?? 5000;
    if (!Number.isFinite(interval) || interval < 1000 || interval > 3_600_000)
      throw new Error("Watch interval must be between 1000 and 3600000 ms");
    let stopped = false,
      timer: ReturnType<typeof setTimeout> | undefined,
      running: Promise<void> | undefined,
      previous: string | undefined;
    // Full content reconciliation is deliberate: mtime-only caches miss edits
    // after a branch switch or timestamp restoration. One scan at a time, bounded
    // by index limits; a delay after completion provides natural backpressure.
    const poll = async () => {
      try {
        const snapshot = await this.index();
        if (!stopped && snapshot.id !== previous) {
          previous = snapshot.id;
          if (keepSnapshots > 0)
            await this.pruneSnapshots({
              keepLatest: keepSnapshots,
              dryRun: false,
              vacuum: false,
              minAgeMinutes: graceMinutes,
              protectedSnapshotIds: () => [
                snapshot.id,
                ...(options.protectedSnapshotIds?.() ?? []),
              ],
            }).catch((error) =>
              options.onError?.(
                error instanceof Error ? error : new Error(String(error)),
              ),
            );
          await options.onIndex?.(snapshot);
        }
      } catch (error) {
        if (!stopped)
          options.onError?.(
            error instanceof Error ? error : new Error(String(error)),
          );
      } finally {
        if (!stopped) {
          timer = setTimeout(() => {
            running = poll();
          }, interval);
          timer.unref();
        }
      }
    };
    const watcher = {
      close: async () => {
        stopped = true;
        clearTimeout(timer);
        await running;
        this.watchers.delete(watcher);
      },
    };
    this.watchers.add(watcher);
    running = poll();
    return watcher;
  }
  async pruneSnapshots(
    options: {
      keepLatest?: number;
      dryRun?: boolean;
      /** A list, or a function read right before the delete (after the engine is idle). */
      protectedSnapshotIds?: string[] | (() => string[]);
      /** Keep snapshots created less than this many minutes ago (default 0). */
      minAgeMinutes?: number;
      /** Reclaim disk space after deleting (default true; never on a dry run). */
      vacuum?: boolean;
      /** VACUUM even when nothing was deleted (the way to shrink the file after watch retention). */
      forceVacuum?: boolean;
    } = {},
  ): Promise<{
    dryRun: boolean;
    removed: string[];
    protected: string[];
    vacuum?: {
      attempted: boolean;
      reclaimed: boolean;
      reason: string | null;
      bytesBefore: number;
      bytesAfter: number;
      reclaimedBytes: number;
    };
  }> {
    await this.ready;
    await this.indexing;
    await Promise.all(this.embeddingIndexes.values());
    const keep = options.keepLatest ?? 20;
    if (!Number.isInteger(keep) || keep < 1 || keep > 100_000)
      throw new Error(
        "Retention keepLatest must be a positive bounded integer",
      );
    const minAge = options.minAgeMinutes ?? 0;
    if (!Number.isInteger(minAge) || minAge < 0 || minAge > 10_080)
      throw new Error(
        "Retention minAgeMinutes must be an integer from 0 to 10080",
      );
    // Durable planning pins and saved plans are checked within the prune's
    // IMMEDIATE transaction, alongside memory provenance.
    const size = async () => {
      let total = 0;
      for (const suffix of ["", "-wal"])
        total += await stat(join(this.dataDir, `context.sqlite${suffix}`))
          .then((info) => info.size)
          .catch(() => 0);
      return total;
    };
    const dryRun = options.dryRun !== false;
    const bytesBefore = dryRun ? 0 : await size();
    // Optional caller pins supplement durable planning and saved-plan pins.
    const pins = options.protectedSnapshotIds;
    const protectedSnapshotIds =
      (typeof pins === "function" ? pins() : pins) ?? [];
    if (
      protectedSnapshotIds.length > 100_000 ||
      protectedSnapshotIds.some((id) => !/^[a-f0-9]{64}$/.test(id))
    )
      throw new Error("Invalid protected snapshot IDs");
    const result = await this.db.prune({
      keepLatest: keep,
      dryRun,
      protectedSnapshotIds,
      now: this.now(),
      ...(minAge > 0 ? { protectedAfter: this.now() - minAge * 60_000 } : {}),
    });
    if (result.dryRun) return result;
    if (
      (result.removed.length === 0 && !options.forceVacuum) ||
      options.vacuum === false
    )
      return {
        ...result,
        vacuum: {
          attempted: false,
          reclaimed: false,
          reason:
            result.removed.length === 0
              ? "no snapshots were removed"
              : "skipped (--no-vacuum)",
          bytesBefore,
          bytesAfter: await size(),
          reclaimedBytes: 0,
        },
      };
    // Outside the delete transaction: VACUUM cannot run inside one.
    const outcome = await this.db.reclaim().catch((error: unknown) => ({
      reclaimed: false,
      reason: `vacuum failed: ${errorMessage(error)}`,
    }));
    const bytesAfter = await size();
    return {
      ...result,
      vacuum: {
        attempted: true,
        ...outcome,
        bytesBefore,
        bytesAfter,
        reclaimedBytes: Math.max(0, bytesBefore - bytesAfter),
      },
    };
  }
  async backup(destination: string): Promise<BackupReceipt> {
    await this.ready;
    await this.indexing;
    return backupDatabase(this.db, this.projectId, this.dataDir, destination);
  }
  static restoreBackup = restoreContextBackup;
  async close(): Promise<void> {
    // Wait for every piece of outstanding work, even if one fails, before
    // the embeddings and the database under them are released.
    const settle = async (work: Promise<unknown>[]) =>
      (await Promise.allSettled(work)).flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      );
    const failures = await settle([
      ...[...this.watchers].map((watcher) => watcher.close()),
    ]);
    failures.push(
      ...(await settle([this.ready])),
      ...(await settle([Promise.resolve(this.indexing)])),
      ...(await settle([...this.embeddingIndexes.values()])),
    );
    // A read view still open must finish before its reader is closed.
    // A failed read was already reported to its caller.
    await this.readQueue.catch(() => undefined);
    try {
      await this.embeddings.close();
    } catch (error) {
      failures.push(error);
    }
    try {
      await this.reader?.close();
      await this.mainDb?.close();
    } catch (error) {
      failures.push(error);
    }
    if (failures.length) throw failures[0];
  }
}
