import { createRequire } from "node:module";
import { Worker } from "node:worker_threads";

export interface Statement {
  sql: string;
  params?: unknown[];
  /** Fail the entire transaction if a concurrent writer changed the expected row. */
  expectedChanges?: number;
}

// SQLite's synchronous native API belongs to this dedicated thread. Statements
// are data, never executable worker source. One worker serializes each engine.
export class ContextDatabase {
  private worker: Worker;
  private sequence = 0;
  private pending = new Map<
    number,
    { resolve: (value: any) => void; reject: (error: Error) => void }
  >();
  private closed = false;
  private closing?: Promise<void>;
  constructor(path: string, options: { readonly?: boolean } = {}) {
    const require = createRequire(import.meta.url);
    this.worker = new Worker(
      `
      const { parentPort, workerData } = require('node:worker_threads');
      const Database = require(workerData.databaseModule);
      const db = new Database(workerData.path, { readonly: workerData.readonly });
      const { existsSync } = require('node:fs');
      const runStorePath = require('node:path').join(require('node:path').dirname(workerData.path), 'runs.sqlite');
      let runsAttached = false;
      db.pragma('busy_timeout = 5000');
      // Two client processes can initialize the same project simultaneously.
      // Changing journal mode may report BUSY without honoring busy_timeout.
      for (let attempt = 0; !workerData.readonly; attempt++) {
        try { db.pragma('journal_mode = WAL'); db.pragma('synchronous = FULL'); break; }
        catch (error) {
          if (error.code !== 'SQLITE_BUSY' || attempt >= 6) throw error;
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, (delay => Math.floor(delay / 2 + Math.random() * (delay / 2)))(Math.min(50 * 2 ** attempt, 500)));
        }
      }
      db.pragma('foreign_keys = ON');
      // Unicode case folding for name search; SQLite's LIKE folds ASCII only (#298).
      db.function('graph_fold', { deterministic: true }, value => typeof value === 'string' ? value.normalize('NFC').toLowerCase().replaceAll('\u03c2', '\u03c3') : value);
      let vectorError = null;
      try { require(workerData.vectorModule).load(db); } catch (error) { vectorError = error.message; }
      const handle = async ({ id, operation, sql, params, statements, snapshotId, migrations, destination, keepLatest, dryRun, protectedSnapshotIds, protectedAfter, projectId, requiredSnapshots, planId, pinExpiresAt, now }) => {
        try {
          if (operation === 'prune' && !runsAttached && existsSync(runStorePath)) {
            db.prepare('ATTACH DATABASE ? AS run_store').run(runStorePath);
            runsAttached = true;
          }
          let value;
          if (operation === 'exec') value = db.exec(sql) && null;
          else if (operation === 'backup') { await db.backup(destination); value = null; }
          else if (operation === 'migrate') value = db.transaction(() => {
            db.exec('CREATE TABLE IF NOT EXISTS context_metadata (key TEXT PRIMARY KEY,value TEXT NOT NULL)');
            const owner = db.prepare("SELECT value FROM context_metadata WHERE key='projectId'").get();
            if (owner && owner.value !== projectId) throw new Error('Context database belongs to a different project');
            const row = db.prepare("SELECT value FROM context_metadata WHERE key='schemaVersion'").get();
            const version = row ? Number(row.value) : 0;
            if (!Number.isInteger(version) || version < 0 || version > migrations.length) throw new Error('Unsupported context schema version');
            for (let index = version; index < migrations.length; index++) db.exec(migrations[index]);
            db.prepare("INSERT OR REPLACE INTO context_metadata(key,value) VALUES('schemaVersion',?)").run(String(migrations.length));
            return migrations.length;
          }).immediate();
          else if (operation === 'prune') value = db.transaction(() => {
            // Newest means most recently created or used (reused by an unchanged index, opened for a plan or packet).
            const usedAt = row => Math.max(Date.parse(JSON.parse(row.payload).createdAt) || 0, row.last_used_at || 0);
            const snapshots = db.prepare('SELECT id,payload,last_used_at FROM snapshots ORDER BY rowid DESC').all()
              .map((row, order) => ({ row, order, at: usedAt(row) }))
              .sort((a, b) => b.at - a.at || a.order - b.order)
              .map(entry => entry.row);
            const protectedIds = new Set([...protectedSnapshotIds, ...snapshots.slice(0, keepLatest).map(row => row.id)]);
            for (const row of db.prepare('SELECT snapshot_id FROM planning_snapshot_pins WHERE expires_at > ?').all(now)) protectedIds.add(row.snapshot_id);
            // Read saved plans under the same cross-database write lock as pruning.
            // A planning pin is not released until savePlan commits in runs.sqlite.
            if (runsAttached) for (const row of db.prepare('SELECT json FROM run_store.plans').all()) protectedIds.add(JSON.parse(row.json).snapshotId);
            const current = db.prepare("SELECT value FROM context_metadata WHERE key='currentSnapshot'").get();
            if (current) protectedIds.add(current.value);
            const worktrees = new Set();
            for (const row of snapshots) { const snapshot = JSON.parse(row.payload); if (!worktrees.has(snapshot.worktreeId)) { protectedIds.add(row.id); worktrees.add(snapshot.worktreeId); } if (typeof protectedAfter === 'number' && usedAt(row) > protectedAfter) protectedIds.add(row.id); }
            for (const row of db.prepare('SELECT payload FROM memories').all()) for (const source of JSON.parse(row.payload).sources) protectedIds.add(source.snapshotId);
            const removed = snapshots.filter(row => !protectedIds.has(row.id)).map(row => row.id);
            if (!dryRun) {
              for (const snapshot of removed) {
                for (const table of ['solution_cache','memory_reviews','summaries','chunk_embeddings','chunks_fts','chunks','edges','symbols','files']) db.prepare('DELETE FROM ' + table + ' WHERE snapshot_id=?').run(snapshot);
                db.prepare('DELETE FROM snapshots WHERE id=?').run(snapshot);
              }
              db.prepare('DELETE FROM embeddings WHERE cache_key NOT IN (SELECT cache_key FROM chunk_embeddings)').run();
              db.prepare('DELETE FROM planning_snapshot_pins WHERE expires_at <= ?').run(now);
            }
            return { dryRun, removed, protected: snapshots.filter(row => protectedIds.has(row.id)).map(row => row.id) };
          }).immediate();
          else if (operation === 'reclaim') {
            // Outside any transaction. VACUUM needs exclusive access, so a short
            // busy timeout and a bounded, jittered retry; never throws on BUSY.
            try {
              db.pragma('busy_timeout = 250');
              value = { reclaimed: false, reason: 'not attempted' };
              for (let attempt = 0; attempt < 4; attempt++) {
                try {
                  const [checkpoint] = db.pragma('wal_checkpoint(TRUNCATE)');
                  if (checkpoint && checkpoint.busy) throw Object.assign(new Error('checkpoint blocked by another connection'), { code: 'SQLITE_BUSY' });
                  db.exec('VACUUM');
                  // VACUUM itself writes through the WAL; truncate it again.
                  const [after] = db.pragma('wal_checkpoint(TRUNCATE)');
                  if (after && after.busy) throw Object.assign(new Error('checkpoint after vacuum blocked by another connection'), { code: 'SQLITE_BUSY' });
                  value = { reclaimed: true, reason: null };
                  break;
                } catch (error) {
                  const busy = error.code === 'SQLITE_BUSY' || error.code === 'SQLITE_LOCKED' || /SQLITE_(BUSY|LOCKED)/.test(error.code || '');
                  value = { reclaimed: false, reason: busy ? 'database is in use by another process (' + error.message + ')' : 'vacuum failed: ' + error.message };
                  if (!busy) break;
                  if (attempt < 3) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, (delay => Math.floor(delay / 2 + Math.random() * (delay / 2)))(Math.min(50 * 2 ** attempt, 500)));
                }
              }
            } finally { db.pragma('busy_timeout = 5000'); }
          }
          else if (operation === 'batch') value = db.transaction(() => {
            for (const required of requiredSnapshots || []) if (!db.prepare('SELECT 1 FROM snapshots WHERE id=?').get(required)) throw new Error('Memory snapshot evidence was pruned before it could be pinned');
            return statements.map(s => {
              const result = db.prepare(s.sql).run(...(s.params || []));
              if (s.expectedChanges !== undefined && result.changes !== s.expectedChanges) throw new Error('Concurrent memory update; reload and review again');
              return result;
            });
          }).immediate();
          else if (operation === 'snapshotBatch') value = db.transaction(() => {
            if (db.prepare('SELECT id FROM snapshots WHERE id=?').get(snapshotId)) {
              if (planId) db.prepare('INSERT INTO planning_snapshot_pins VALUES(?,?,?)').run(planId, snapshotId, pinExpiresAt);
              return false;
            }
            for (const statement of statements) db.prepare(statement.sql).run(...(statement.params || []));
            if (planId) db.prepare('INSERT INTO planning_snapshot_pins VALUES(?,?,?)').run(planId, snapshotId, pinExpiresAt);
            return true;
          }).immediate();
          else if (operation === 'touch') {
            // Advisory write: wait only briefly for a lock another writer holds.
            db.pragma('busy_timeout = 50');
            try { value = db.prepare(sql).run(...(params || [])).changes; }
            finally { db.pragma('busy_timeout = 5000'); }
          }
          else if (operation === 'reuseSnapshot') value = db.transaction(() => {
            const row = db.prepare('SELECT payload FROM snapshots WHERE id=? AND project_id=?').get(snapshotId, projectId);
            if (!row) return null;
            db.prepare('UPDATE snapshots SET last_used_at=? WHERE id=?').run(params[0], snapshotId);
            db.prepare("INSERT OR REPLACE INTO context_metadata(key,value) VALUES('currentSnapshot',?)").run(snapshotId);
            if (planId) db.prepare('INSERT INTO planning_snapshot_pins VALUES(?,?,?)').run(planId, snapshotId, pinExpiresAt);
            return row;
          }).immediate();
          else if (operation === 'vectorStatus') value = vectorError;
          else if (operation === 'close') { db.close(); value = null; }
          else value = db.prepare(sql)[operation](...(params || []));
          parentPort.postMessage({ id, value });
          if (operation === 'close') parentPort.close();
        } catch (error) { parentPort.postMessage({ id, error: error.message }); }
      };
      let queue = Promise.resolve();
      parentPort.on('message', message => { queue = queue.then(() => handle(message)); });
    `,
      {
        eval: true,
        // The fixed worker program is CommonJS. Do not inherit a caller's
        // --input-type=module, loaders, or preload programs into this thread.
        execArgv: [],
        workerData: {
          path,
          readonly: options.readonly ?? false,
          databaseModule: require.resolve("better-sqlite3"),
          vectorModule: require.resolve("sqlite-vec"),
        },
      },
    );
    this.worker.on("message", ({ id, value, error }) => {
      const operation = this.pending.get(id);
      this.pending.delete(id);
      if (error) operation?.reject(new Error(error));
      else operation?.resolve(value);
    });
    this.worker.on("error", (error) => this.fail(error));
    this.worker.on("exit", (code) => {
      if (!this.closed)
        this.fail(new Error(`Context database worker exited (${code})`));
    });
  }
  private fail(error: Error) {
    for (const item of this.pending.values()) item.reject(error);
    this.pending.clear();
    this.closed = true;
  }
  private request(operation: string, payload: object = {}): Promise<any> {
    // Once close() has started, the worker stops listening after it answers
    // the close message, so a request posted now would never settle.
    if (this.closed || this.closing !== undefined)
      return Promise.reject(new Error("Context database is closed"));
    return this.send(operation, payload);
  }
  private send(operation: string, payload: object = {}): Promise<any> {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        this.worker.postMessage({ id, operation, ...payload });
      } catch (error) {
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  exec(sql: string): Promise<void> {
    return this.request("exec", { sql });
  }
  run(sql: string, params: unknown[] = []): Promise<void> {
    return this.request("run", { sql, params });
  }
  get<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    return this.request("get", { sql, params });
  }
  all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.request("all", { sql, params });
  }
  batch(
    statements: Statement[],
    requiredSnapshots: string[] = [],
  ): Promise<void> {
    return this.request("batch", { statements, requiredSnapshots });
  }
  snapshotBatch(
    snapshotId: string,
    statements: Statement[],
    pin?: { planId: string; pinExpiresAt: number },
  ): Promise<boolean> {
    return this.request("snapshotBatch", { snapshotId, statements, ...pin });
  }
  /** Best-effort write that gives up after a short lock wait; returns rows changed. */
  touch(sql: string, params: unknown[] = []): Promise<number> {
    return this.request("touch", { sql, params });
  }
  /**
   * One IMMEDIATE transaction: if the snapshot still exists, record its use and
   * make it current, and return its row; otherwise return null.
   */
  reuseSnapshot(
    projectId: string,
    snapshotId: string,
    usedAt: number,
    pin?: { planId: string; pinExpiresAt: number },
  ): Promise<{ payload: string } | null> {
    return this.request("reuseSnapshot", {
      projectId,
      snapshotId,
      params: [usedAt],
      ...pin,
    });
  }
  vectorStatus(): Promise<string | null> {
    return this.request("vectorStatus");
  }
  migrate(projectId: string): Promise<number> {
    return this.request("migrate", {
      migrations: CONTEXT_MIGRATIONS,
      projectId,
    });
  }
  backup(destination: string): Promise<void> {
    return this.request("backup", { destination });
  }
  prune(options: {
    keepLatest: number;
    dryRun: boolean;
    protectedSnapshotIds: string[];
    now: number;
    /** Epoch ms: snapshots created after this are kept (a grace period). */
    protectedAfter?: number;
  }): Promise<{ dryRun: boolean; removed: string[]; protected: string[] }> {
    return this.request("prune", options);
  }
  reclaim(): Promise<{ reclaimed: boolean; reason: string | null }> {
    return this.request("reclaim");
  }
  // Resolves only once the worker thread has ended, so the database file and
  // its -wal and -shm files are released (Windows refuses to remove or rename
  // them until then). Concurrent calls share one close, and a failed close
  // still ends the worker. From the first call on, new requests are refused.
  close(): Promise<void> {
    return (this.closing ??= (async () => {
      try {
        if (!this.closed) await this.send("close");
      } finally {
        // Settle any request the worker never answered before it is ended.
        this.fail(new Error("Context database is closed"));
        await this.worker.terminate();
      }
    })());
  }
}

export const CONTEXT_SCHEMA = `
CREATE TABLE IF NOT EXISTS context_metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS snapshots (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, payload TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS files (snapshot_id TEXT NOT NULL REFERENCES snapshots(id), path TEXT NOT NULL, content_hash TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(snapshot_id,path));
CREATE TABLE IF NOT EXISTS symbols (snapshot_id TEXT NOT NULL REFERENCES snapshots(id), id TEXT NOT NULL, name TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(snapshot_id,id));
CREATE INDEX IF NOT EXISTS symbols_name ON symbols(snapshot_id,name);
CREATE TABLE IF NOT EXISTS edges (snapshot_id TEXT NOT NULL REFERENCES snapshots(id), id TEXT NOT NULL, source_id TEXT NOT NULL, target_id TEXT, payload TEXT NOT NULL, PRIMARY KEY(snapshot_id,id));
CREATE INDEX IF NOT EXISTS edges_source ON edges(snapshot_id,source_id);
CREATE INDEX IF NOT EXISTS edges_target ON edges(snapshot_id,target_id);
CREATE TABLE IF NOT EXISTS chunks (id TEXT NOT NULL, snapshot_id TEXT NOT NULL REFERENCES snapshots(id), path TEXT NOT NULL, content_hash TEXT NOT NULL, text TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(snapshot_id,id));
CREATE INDEX IF NOT EXISTS chunks_path ON chunks(snapshot_id,path);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(id UNINDEXED,snapshot_id UNINDEXED,path,text,tokenize='unicode61');
CREATE TABLE IF NOT EXISTS embeddings (cache_key TEXT PRIMARY KEY, model TEXT NOT NULL, dimensions INTEGER NOT NULL, vector BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS chunk_embeddings (snapshot_id TEXT NOT NULL, chunk_id TEXT NOT NULL, cache_key TEXT NOT NULL REFERENCES embeddings(cache_key), PRIMARY KEY(snapshot_id,chunk_id));
CREATE TABLE IF NOT EXISTS memories (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, status TEXT NOT NULL, payload TEXT NOT NULL);
`;

// Independent of PRAGMA user_version: the run store shares this database but
// owns its own migrations. Every migration and its version commit atomically.
export const CONTEXT_MIGRATIONS = [
  CONTEXT_SCHEMA,
  `CREATE TABLE summaries (snapshot_id TEXT NOT NULL REFERENCES snapshots(id), path TEXT NOT NULL, level TEXT NOT NULL, content_hash TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(snapshot_id,path,level));
   CREATE TABLE solution_cache (cache_key TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL REFERENCES snapshots(id), policy_hash TEXT NOT NULL, payload TEXT NOT NULL);
   CREATE TABLE memory_reviews (memory_id TEXT NOT NULL REFERENCES memories(id), snapshot_id TEXT NOT NULL REFERENCES snapshots(id), payload TEXT NOT NULL, PRIMARY KEY(memory_id,snapshot_id));`,
  "CREATE INDEX files_reusable_parse ON files(path,content_hash);",
  `ALTER TABLE chunk_embeddings RENAME TO old_chunk_embeddings;
   CREATE TABLE chunk_embeddings (snapshot_id TEXT NOT NULL,chunk_id TEXT NOT NULL,cache_key TEXT NOT NULL REFERENCES embeddings(cache_key),PRIMARY KEY(snapshot_id,chunk_id),FOREIGN KEY(chunk_id,snapshot_id) REFERENCES chunks(id,snapshot_id));
   INSERT INTO chunk_embeddings SELECT ce.snapshot_id,ce.chunk_id,ce.cache_key FROM old_chunk_embeddings ce JOIN chunks c ON c.id=ce.chunk_id AND c.snapshot_id=ce.snapshot_id;
   DROP TABLE old_chunk_embeddings;`,
  // Operator-recorded consent to export one memory's exact text to cloud
  // consumers. Kept out of .graph/knowledge so a repository write cannot grant it.
  "CREATE TABLE memory_export_authorizations (memory_id TEXT NOT NULL REFERENCES memories(id), text_sha256 TEXT NOT NULL, authorized_at TEXT NOT NULL, PRIMARY KEY(memory_id,text_sha256));",
  // Epoch ms of the last reuse or open of a snapshot; NULL means "never since
  // it was created", so retention falls back to its createdAt.
  "ALTER TABLE snapshots ADD COLUMN last_used_at INTEGER;",
  "CREATE TABLE planning_snapshot_pins (plan_id TEXT PRIMARY KEY, snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);",
];
export const CONTEXT_SCHEMA_VERSION = CONTEXT_MIGRATIONS.length;
