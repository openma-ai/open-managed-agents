/**
 * D1-compatible synchronous SQLite adapter over Cloudflare Durable Object `ctx.storage`
 * (`storage.sql` + `storage.transactionSync`), enabling ADR 0019 per-session SQLite sharding
 * (`1 Session = 1 Independent 10GB SQLite Shard`) with ZERO duplicated CAS SQL.
 *
 * All 9 lock-free CAS primitives from `d1-cas.mjs` execute identically on BOTH global D1
 * and per-session `SessionDO` SQLite, with atomic rollback on any `UNIQUE` or `NOT NULL`
 * epoch-fence guard violation.
 */

function execStatement(sqlApi, sql, params = []) {
  const cursor = sqlApi.exec(sql, ...params);
  const results = Array.isArray(cursor) ? cursor : [...cursor];
  let changes = 0;
  if (cursor && typeof cursor.rowsWritten === "number") {
    changes = cursor.rowsWritten;
  } else {
    try {
      const chCur = sqlApi.exec("SELECT changes() AS c");
      const chRows = Array.isArray(chCur) ? chCur : [...chCur];
      changes = Number(chRows[0]?.c ?? 0);
    } catch {
      changes = 0;
    }
  }
  return {
    success: true,
    results,
    meta: { changes },
  };
}

/**
 * Wraps Cloudflare Durable Object `ctx.storage` (`storage.sql` + `storage.transactionSync`)
 * behind the exact D1 `.prepare().bind().run() / .first() / .all()` + atomic `.batch()` contract.
 */
export function createDoSqlDatabase(storage) {
  if (!storage || !storage.sql) {
    throw new Error("SessionDO SQLite storage (`ctx.storage.sql`) is required");
  }
  const sqlApi = storage.sql;

  function makePrepared(sql, boundParams = []) {
    return {
      _sql: sql,
      _params: boundParams,
      bind(...params) {
        return makePrepared(sql, params);
      },
      async run() {
        return execStatement(sqlApi, sql, boundParams);
      },
      async all() {
        return execStatement(sqlApi, sql, boundParams);
      },
      async first() {
        const res = execStatement(sqlApi, sql, boundParams);
        return res.results[0] ?? null;
      },
    };
  }

  return {
    prepare(sql) {
      return makePrepared(sql, []);
    },
    async batch(statements) {
      if (!Array.isArray(statements) || statements.length === 0) {
        return [];
      }
      const runAll = () =>
        statements.map((stmt) => execStatement(sqlApi, stmt._sql, stmt._params));
      if (typeof storage.transactionSync === "function") {
        return storage.transactionSync(runAll);
      }
      // Fallback for minimal SQLite shims without transactionSync
      execStatement(sqlApi, "BEGIN IMMEDIATE");
      try {
        const out = runAll();
        execStatement(sqlApi, "COMMIT");
        return out;
      } catch (err) {
        try {
          execStatement(sqlApi, "ROLLBACK");
        } catch {
          // ignore rollback errors
        }
        throw err;
      }
    },
  };
}

/**
 * Bootstraps ONLY the 3 high-frequency per-session hot EventLog tables
 * (`session_events`, `session_threads`, `session_thread_leases` + indexes)
 * directly from Ring 1 `openma_wasm.wasm` (`render_kernel_ddl(d1)`) inside `SessionDO` SQLite.
 */
export function ensureSessionDoHotSchema(storage, dispatchWasm) {
  const { parsed } = dispatchWasm({ op: "render_kernel_ddl", dialect: "d1" });
  if (!parsed?.ok || !Array.isArray(parsed?.result?.statements)) {
    throw new Error(`Failed to render D1 hot DDL from openma_wasm.wasm: ${JSON.stringify(parsed)}`);
  }
  const hotStatements = parsed.result.statements.filter(
    (sql) =>
      sql.includes("CREATE TABLE IF NOT EXISTS session_events ") ||
      sql.includes("CREATE TABLE IF NOT EXISTS session_threads ") ||
      sql.includes("CREATE TABLE IF NOT EXISTS session_thread_leases ") ||
      sql.includes(" ON session_events ") ||
      sql.includes(" ON session_threads "),
  );
  for (const stmt of hotStatements) {
    storage.sql.exec(stmt);
  }
  // Idempotent additive column upgrades for pre-existing SessionDO SQLite shards
  const colRows = [...storage.sql.exec("PRAGMA table_info(session_threads)")];
  const colNames = new Set(colRows.map((r) => String(r.name)));
  if (!colNames.has("archived_seq")) {
    storage.sql.exec("ALTER TABLE session_threads ADD COLUMN archived_seq BIGINT NOT NULL DEFAULT 0");
  }
  if (!colNames.has("archive_manifest_key")) {
    storage.sql.exec("ALTER TABLE session_threads ADD COLUMN archive_manifest_key TEXT");
  }
  // Drop superseded write-amplifying indexes on pre-existing shards
  storage.sql.exec("DROP INDEX IF EXISTS idx_st_ws_ready_wake");
  storage.sql.exec("DROP INDEX IF EXISTS idx_st_ws_phase_updated");
  storage.sql.exec("DROP INDEX IF EXISTS idx_se_session_time");
  // Lightweight burst telemetry log (retained for DO burst observability)
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS do_burst_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      workspace_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL
    );
  `);
  return hotStatements.length;
}
