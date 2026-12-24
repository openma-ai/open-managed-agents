//! Private MCP Bond 3-table store (`thread_mcp_states`, `mcp_tool_schemas`, `mcp_leases`)
//! across SQLite, PostgreSQL, and MySQL (`utf8mb4_bin` safe).
//!
//! Strictly outside the 16+2 Pure Kernel `StoragePort` (`openma-storage`).
//! Zero FKs, zero native JSON columns, zero `FOR UPDATE`, zero physical `pk` in domain logic.

use std::str::FromStr;
use std::time::Duration;

use async_trait::async_trait;
use openma_core::schema::SqlDialect;
use openma_storage::ThreadKey;
use sqlx::Row;
use sqlx::mysql::MySqlPool;
use sqlx::postgres::PgPool;
use sqlx::sqlite::{
    SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions, SqliteSynchronous,
};
use thiserror::Error;

use crate::contract::{
    DEFAULT_MCP_LEASE_IDLE_MS, DEFAULT_SCHEMA_TOUCH_THROTTLE_MS, McpDiscoveryState,
    McpLeaseRecord, McpToolSchemaRecord, ThreadMcpStateRecord, render_mcp_bond_ddl,
};

#[derive(Debug, Error)]
pub enum McpBondError {
    #[error("not found: {0}")]
    NotFound(String),
    #[error("cas conflict: {0}")]
    CasConflict(String),
    #[error("mcp lease fence rejected for generation={expected_generation}")]
    LeaseFenceRejected { expected_generation: u64 },
    #[error("backend error: {0}")]
    Backend(String),
}

fn map_sqlx_err(e: sqlx::Error) -> McpBondError {
    McpBondError::Backend(e.to_string())
}

/// Decodes a UTF-8 text column across SQLite, PostgreSQL, and MySQL `COLLATE utf8mb4_bin`.
/// MySQL flags `utf8mb4_bin` columns as binary in wire metadata, so `Vec<u8>` fallback is required.
fn get_text<R: sqlx::Row>(row: &R, col: &str) -> Result<String, McpBondError>
where
    for<'a> &'a str: sqlx::ColumnIndex<R>,
    for<'a> String: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
    for<'a> Vec<u8>: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
{
    match row.try_get::<String, _>(col) {
        Ok(s) => Ok(s),
        Err(_) => {
            let bytes = row.try_get::<Vec<u8>, _>(col).map_err(map_sqlx_err)?;
            String::from_utf8(bytes).map_err(|e| McpBondError::Backend(e.to_string()))
        }
    }
}

fn get_opt_text<R: sqlx::Row>(row: &R, col: &str) -> Result<Option<String>, McpBondError>
where
    for<'a> &'a str: sqlx::ColumnIndex<R>,
    for<'a> Option<String>: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
    for<'a> Option<Vec<u8>>: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
{
    match row.try_get::<Option<String>, _>(col) {
        Ok(s) => Ok(s),
        Err(_) => match row.try_get::<Option<Vec<u8>>, _>(col).map_err(map_sqlx_err)? {
            Some(bytes) => String::from_utf8(bytes)
                .map(Some)
                .map_err(|e| McpBondError::Backend(e.to_string())),
            None => Ok(None),
        },
    }
}

/// Decodes an `INTEGER` boolean flag (`needs_reprobe`) cleanly across SQLite (`i64`/`i32`),
/// PostgreSQL (`INT4` -> `i32`), and MySQL (`INT` -> `i32`).
fn get_int_flag<R: sqlx::Row>(row: &R, col: &str) -> Result<bool, McpBondError>
where
    for<'a> &'a str: sqlx::ColumnIndex<R>,
    for<'a> i32: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
    for<'a> i64: sqlx::Decode<'a, R::Database> + sqlx::Type<R::Database>,
{
    match row.try_get::<i32, _>(col) {
        Ok(v) => Ok(v != 0),
        Err(_) => Ok(row.try_get::<i64, _>(col).map_err(map_sqlx_err)? != 0),
    }
}

fn p(dialect: SqlDialect, idx: usize) -> String {
    match dialect {
        SqlDialect::Postgres => format!("${idx}"),
        SqlDialect::Mysql | SqlDialect::Sqlite | SqlDialect::D1 => "?".to_string(),
    }
}

fn parse_status(raw: &str) -> McpDiscoveryState {
    match raw {
        "pending" => McpDiscoveryState::Pending,
        "ready" => McpDiscoveryState::Ready,
        "auth_failed" => McpDiscoveryState::AuthFailed,
        "connection_failed" => McpDiscoveryState::ConnectionFailed,
        _ => McpDiscoveryState::Uninitialized,
    }
}

fn status_str(st: McpDiscoveryState) -> &'static str {
    match st {
        McpDiscoveryState::Uninitialized => "uninitialized",
        McpDiscoveryState::Pending => "pending",
        McpDiscoveryState::Ready => "ready",
        McpDiscoveryState::AuthFailed => "auth_failed",
        McpDiscoveryState::ConnectionFailed => "connection_failed",
    }
}

const STATE_COLS: &str = "workspace_id, session_id, thread_id, server_name, request_id, \
    request_seq, status, schema_sha256, frozen_schema_sha256, window_generation, \
    cooldown_until_ms, needs_reprobe, transport_json, error_code, error_message, updated_at_ms";

const LEASE_COLS: &str = "workspace_id, session_id, route, generation, state, owner_id, \
    expires_at_ms, idle_expires_at_ms, pending_at_ms, pending_demand, updated_at_ms";

const SCHEMA_COLS: &str =
    "workspace_id, schema_sha256, tools_json, tool_count, created_at_ms, last_used_at_ms";

#[async_trait]
pub trait McpBondStore: Send + Sync {
    async fn register_server_pending(
        &self,
        key: &ThreadKey,
        route: &str,
        server_name: &str,
        transport_json: &serde_json::Value,
        now_ms: i64,
    ) -> Result<ThreadMcpStateRecord, McpBondError>;

    async fn bump_call_demand(
        &self,
        workspace_id: &str,
        session_id: &str,
        route: &str,
        now_ms: i64,
    ) -> Result<(), McpBondError>;

    async fn list_pending_leases(
        &self,
        route: &str,
        now_ms: i64,
        limit: usize,
    ) -> Result<Vec<McpLeaseRecord>, McpBondError>;

    #[allow(clippy::too_many_arguments)]
    async fn acquire_mcp_lease(
        &self,
        workspace_id: &str,
        session_id: &str,
        route: &str,
        expected_generation: u64,
        owner_id: &str,
        now_ms: i64,
        ttl_ms: i64,
    ) -> Result<McpLeaseRecord, McpBondError>;

    #[allow(clippy::too_many_arguments)]
    async fn release_mcp_lease(
        &self,
        workspace_id: &str,
        session_id: &str,
        route: &str,
        generation: u64,
        owner_id: &str,
        handled_demand: u64,
        now_ms: i64,
    ) -> Result<(), McpBondError>;

    async fn put_tool_schema(
        &self,
        workspace_id: &str,
        schema_sha256: &str,
        tools_json: &str,
        tool_count: u64,
        now_ms: i64,
    ) -> Result<McpToolSchemaRecord, McpBondError>;

    async fn get_tool_schema(
        &self,
        workspace_id: &str,
        schema_sha256: &str,
    ) -> Result<Option<McpToolSchemaRecord>, McpBondError>;

    async fn list_session_mcp_states(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<Vec<ThreadMcpStateRecord>, McpBondError>;

    async fn list_thread_mcp_states(
        &self,
        key: &ThreadKey,
    ) -> Result<Vec<ThreadMcpStateRecord>, McpBondError>;

    /// First-writer-wins CAS (`status = 'pending' AND request_seq = ?`):
    /// preserves existing `frozen_schema_sha256` within the current Compaction window.
    async fn cas_complete_discovery_ready(
        &self,
        key: &ThreadKey,
        server_name: &str,
        expected_request_seq: u64,
        schema_sha256: &str,
        now_ms: i64,
    ) -> Result<bool, McpBondError>;

    /// First-writer-wins CAS failure update: preserves `frozen_schema_sha256` intact for Prompt Cache.
    #[allow(clippy::too_many_arguments)]
    async fn cas_fail_discovery(
        &self,
        key: &ThreadKey,
        server_name: &str,
        expected_request_seq: u64,
        is_auth_error: bool,
        cooldown_until_ms: Option<i64>,
        error_code: &str,
        error_message: &str,
        now_ms: i64,
    ) -> Result<bool, McpBondError>;

    /// Marks `needs_reprobe = 1` without disturbing `frozen_schema_sha256`.
    async fn mark_needs_reprobe(
        &self,
        key: &ThreadKey,
        server_name: &str,
        now_ms: i64,
    ) -> Result<(), McpBondError>;

    /// Re-arms a `needs_reprobe` / expired-cooldown server back into `pending` with a fresh `request_seq`.
    async fn enqueue_reprobe(
        &self,
        key: &ThreadKey,
        route: &str,
        server_name: &str,
        now_ms: i64,
    ) -> Result<ThreadMcpStateRecord, McpBondError>;

    /// Compaction advances `base_seq`: bumps `window_generation`, unfreezes prefix, schedules fresh `tools/list`.
    async fn advance_compaction_window(
        &self,
        key: &ThreadKey,
        route: &str,
        now_ms: i64,
    ) -> Result<(), McpBondError>;

    /// Vault credential/binding update invalidates `schema_sha256` & `frozen_schema_sha256` and supersedes in-flight warmups.
    async fn invalidate_credentials(
        &self,
        workspace_id: &str,
        session_id: &str,
        route: &str,
        server_name: &str,
        now_ms: i64,
    ) -> Result<(), McpBondError>;
}

// ---------- Concrete Pool Wrappers (SQLite / PostgreSQL / MySQL) ----------

pub struct SqlxSqliteMcpBondStore {
    pool: SqlitePool,
}

impl SqlxSqliteMcpBondStore {
    pub async fn from_pool(pool: SqlitePool) -> Result<Self, McpBondError> {
        let store = Self { pool };
        store.migrate().await?;
        Ok(store)
    }

    pub async fn connect(url: &str) -> Result<Self, McpBondError> {
        let is_memory = url == "sqlite::memory:" || url.contains(":memory:");
        let mut opts = SqliteConnectOptions::from_str(url)
            .map_err(|e| McpBondError::Backend(e.to_string()))?
            .create_if_missing(true)
            .busy_timeout(Duration::from_secs(5));
        if !is_memory {
            opts = opts
                .journal_mode(SqliteJournalMode::Wal)
                .synchronous(SqliteSynchronous::Normal);
        }
        let pool = SqlitePoolOptions::new()
            .max_connections(if is_memory { 1 } else { 8 })
            .connect_with(opts)
            .await
            .map_err(map_sqlx_err)?;
        Self::from_pool(pool).await
    }

    pub async fn migrate(&self) -> Result<(), McpBondError> {
        for stmt in render_mcp_bond_ddl(SqlDialect::Sqlite) {
            sqlx::query(&stmt)
                .execute(&self.pool)
                .await
                .map_err(map_sqlx_err)?;
        }
        Ok(())
    }
}

pub struct SqlxPostgresMcpBondStore {
    pool: PgPool,
}

impl SqlxPostgresMcpBondStore {
    pub async fn from_pool(pool: PgPool) -> Result<Self, McpBondError> {
        let store = Self { pool };
        store.migrate().await?;
        Ok(store)
    }

    pub async fn connect(url: &str) -> Result<Self, McpBondError> {
        let pool = PgPool::connect(url).await.map_err(map_sqlx_err)?;
        Self::from_pool(pool).await
    }

    pub async fn migrate(&self) -> Result<(), McpBondError> {
        for stmt in render_mcp_bond_ddl(SqlDialect::Postgres) {
            sqlx::query(&stmt)
                .execute(&self.pool)
                .await
                .map_err(map_sqlx_err)?;
        }
        Ok(())
    }
}

pub struct SqlxMysqlMcpBondStore {
    pool: MySqlPool,
}

impl SqlxMysqlMcpBondStore {
    pub async fn from_pool(pool: MySqlPool) -> Result<Self, McpBondError> {
        let store = Self { pool };
        store.migrate().await?;
        Ok(store)
    }

    pub async fn connect(url: &str) -> Result<Self, McpBondError> {
        let pool = MySqlPool::connect(url).await.map_err(map_sqlx_err)?;
        Self::from_pool(pool).await
    }

    pub async fn migrate(&self) -> Result<(), McpBondError> {
        for stmt in render_mcp_bond_ddl(SqlDialect::Mysql) {
            sqlx::query(&stmt)
                .execute(&self.pool)
                .await
                .map_err(map_sqlx_err)?;
        }
        Ok(())
    }
}

// ---------- Dialect-Specific SQL Templates ----------

fn upsert_lease_demand_sql(d: SqlDialect) -> String {
    match d {
        SqlDialect::Mysql => "INSERT INTO mcp_leases \
             (workspace_id, session_id, route, generation, state, owner_id, expires_at_ms, idle_expires_at_ms, pending_at_ms, pending_demand, updated_at_ms) \
             VALUES (?, ?, ?, 0, 'queued', NULL, 0, ?, ?, 1, ?) \
             ON DUPLICATE KEY UPDATE \
               pending_demand = pending_demand + 1, \
               pending_at_ms = COALESCE(pending_at_ms, VALUES(pending_at_ms)), \
               idle_expires_at_ms = VALUES(idle_expires_at_ms), \
               updated_at_ms = VALUES(updated_at_ms)"
            .to_string(),
        SqlDialect::Postgres => "INSERT INTO mcp_leases \
             (workspace_id, session_id, route, generation, state, owner_id, expires_at_ms, idle_expires_at_ms, pending_at_ms, pending_demand, updated_at_ms) \
             VALUES ($1, $2, $3, 0, 'queued', NULL, 0, $4, $5, 1, $6) \
             ON CONFLICT (workspace_id, session_id, route) DO UPDATE SET \
               pending_demand = mcp_leases.pending_demand + 1, \
               pending_at_ms = COALESCE(mcp_leases.pending_at_ms, EXCLUDED.pending_at_ms), \
               idle_expires_at_ms = EXCLUDED.idle_expires_at_ms, \
               updated_at_ms = EXCLUDED.updated_at_ms"
            .to_string(),
        SqlDialect::Sqlite | SqlDialect::D1 => "INSERT INTO mcp_leases \
             (workspace_id, session_id, route, generation, state, owner_id, expires_at_ms, idle_expires_at_ms, pending_at_ms, pending_demand, updated_at_ms) \
             VALUES (?, ?, ?, 0, 'queued', NULL, 0, ?, ?, 1, ?) \
             ON CONFLICT (workspace_id, session_id, route) DO UPDATE SET \
               pending_demand = pending_demand + 1, \
               pending_at_ms = COALESCE(pending_at_ms, excluded.pending_at_ms), \
               idle_expires_at_ms = excluded.idle_expires_at_ms, \
               updated_at_ms = excluded.updated_at_ms"
            .to_string(),
    }
}

fn upsert_server_pending_sql(d: SqlDialect) -> String {
    match d {
        SqlDialect::Mysql => "INSERT INTO thread_mcp_states \
             (workspace_id, session_id, thread_id, server_name, request_id, request_seq, status, \
              schema_sha256, frozen_schema_sha256, window_generation, cooldown_until_ms, needs_reprobe, \
              transport_json, error_code, error_message, updated_at_ms) \
             VALUES (?, ?, ?, ?, ?, 1, 'pending', NULL, NULL, 1, NULL, 0, ?, NULL, NULL, ?) \
             ON DUPLICATE KEY UPDATE \
               request_id = VALUES(request_id), \
               request_seq = request_seq + 1, \
               status = 'pending', \
               cooldown_until_ms = NULL, \
               needs_reprobe = 0, \
               transport_json = VALUES(transport_json), \
               error_code = NULL, \
               error_message = NULL, \
               updated_at_ms = VALUES(updated_at_ms)"
            .to_string(),
        SqlDialect::Postgres => "INSERT INTO thread_mcp_states \
             (workspace_id, session_id, thread_id, server_name, request_id, request_seq, status, \
              schema_sha256, frozen_schema_sha256, window_generation, cooldown_until_ms, needs_reprobe, \
              transport_json, error_code, error_message, updated_at_ms) \
             VALUES ($1, $2, $3, $4, $5, 1, 'pending', NULL, NULL, 1, NULL, 0, $6, NULL, NULL, $7) \
             ON CONFLICT (workspace_id, session_id, thread_id, server_name) DO UPDATE SET \
               request_id = EXCLUDED.request_id, \
               request_seq = thread_mcp_states.request_seq + 1, \
               status = 'pending', \
               cooldown_until_ms = NULL, \
               needs_reprobe = 0, \
               transport_json = EXCLUDED.transport_json, \
               error_code = NULL, \
               error_message = NULL, \
               updated_at_ms = EXCLUDED.updated_at_ms"
            .to_string(),
        SqlDialect::Sqlite | SqlDialect::D1 => "INSERT INTO thread_mcp_states \
             (workspace_id, session_id, thread_id, server_name, request_id, request_seq, status, \
              schema_sha256, frozen_schema_sha256, window_generation, cooldown_until_ms, needs_reprobe, \
              transport_json, error_code, error_message, updated_at_ms) \
             VALUES (?, ?, ?, ?, ?, 1, 'pending', NULL, NULL, 1, NULL, 0, ?, NULL, NULL, ?) \
             ON CONFLICT (workspace_id, session_id, thread_id, server_name) DO UPDATE SET \
               request_id = excluded.request_id, \
               request_seq = request_seq + 1, \
               status = 'pending', \
               cooldown_until_ms = NULL, \
               needs_reprobe = 0, \
               transport_json = excluded.transport_json, \
               error_code = NULL, \
               error_message = NULL, \
               updated_at_ms = excluded.updated_at_ms"
            .to_string(),
    }
}

fn upsert_tool_schema_sql(d: SqlDialect) -> String {
    match d {
        SqlDialect::Mysql => "INSERT INTO mcp_tool_schemas \
             (workspace_id, schema_sha256, tools_json, tool_count, created_at_ms, last_used_at_ms) \
             VALUES (?, ?, ?, ?, ?, ?) \
             ON DUPLICATE KEY UPDATE \
               last_used_at_ms = CASE WHEN last_used_at_ms < ? THEN VALUES(last_used_at_ms) ELSE last_used_at_ms END"
            .to_string(),
        SqlDialect::Postgres => "INSERT INTO mcp_tool_schemas \
             (workspace_id, schema_sha256, tools_json, tool_count, created_at_ms, last_used_at_ms) \
             VALUES ($1, $2, $3, $4, $5, $6) \
             ON CONFLICT (workspace_id, schema_sha256) DO UPDATE SET \
               last_used_at_ms = CASE WHEN mcp_tool_schemas.last_used_at_ms < $7 THEN EXCLUDED.last_used_at_ms ELSE mcp_tool_schemas.last_used_at_ms END"
            .to_string(),
        SqlDialect::Sqlite | SqlDialect::D1 => "INSERT INTO mcp_tool_schemas \
             (workspace_id, schema_sha256, tools_json, tool_count, created_at_ms, last_used_at_ms) \
             VALUES (?, ?, ?, ?, ?, ?) \
             ON CONFLICT (workspace_id, schema_sha256) DO UPDATE SET \
               last_used_at_ms = CASE WHEN last_used_at_ms < ? THEN excluded.last_used_at_ms ELSE last_used_at_ms END"
            .to_string(),
    }
}

fn advance_compaction_sql(d: SqlDialect) -> String {
    // Note: in MySQL `SET` clauses evaluate left-to-right, so `request_id` MUST precede
    // `window_generation = window_generation + 1` to match PostgreSQL/SQLite semantics identically!
    match d {
        SqlDialect::Mysql => "UPDATE thread_mcp_states \
             SET request_id = CONCAT('compact_', CAST(window_generation + 1 AS CHAR)), \
                 window_generation = window_generation + 1, \
                 frozen_schema_sha256 = NULL, \
                 request_seq = request_seq + 1, \
                 status = 'pending', \
                 cooldown_until_ms = NULL, \
                 needs_reprobe = 0, \
                 updated_at_ms = ? \
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ?"
            .to_string(),
        SqlDialect::Postgres => "UPDATE thread_mcp_states \
             SET request_id = 'compact_' || CAST(window_generation + 1 AS TEXT), \
                 window_generation = window_generation + 1, \
                 frozen_schema_sha256 = NULL, \
                 request_seq = request_seq + 1, \
                 status = 'pending', \
                 cooldown_until_ms = NULL, \
                 needs_reprobe = 0, \
                 updated_at_ms = $1 \
             WHERE workspace_id = $2 AND session_id = $3 AND thread_id = $4"
            .to_string(),
        SqlDialect::Sqlite | SqlDialect::D1 => "UPDATE thread_mcp_states \
             SET request_id = 'compact_' || CAST(window_generation + 1 AS TEXT), \
                 window_generation = window_generation + 1, \
                 frozen_schema_sha256 = NULL, \
                 request_seq = request_seq + 1, \
                 status = 'pending', \
                 cooldown_until_ms = NULL, \
                 needs_reprobe = 0, \
                 updated_at_ms = ? \
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ?"
            .to_string(),
    }
}

// ---------- Unified Dialect-Parity Macro (SQLite + PostgreSQL + MySQL) ----------

macro_rules! impl_sqlx_mcp_store {
    ($struct_name:ident, $db:ty, $row:ty, $dialect:expr) => {
        impl $struct_name {
            fn row_to_state(row: &$row) -> Result<ThreadMcpStateRecord, McpBondError> {
                let transport_raw = get_text(row, "transport_json")?;
                let transport_json = serde_json::from_str(&transport_raw)
                    .map_err(|e| McpBondError::Backend(e.to_string()))?;
                Ok(ThreadMcpStateRecord {
                    workspace_id: get_text(row, "workspace_id")?,
                    session_id: get_text(row, "session_id")?,
                    thread_id: get_text(row, "thread_id")?,
                    server_name: get_text(row, "server_name")?,
                    request_id: get_text(row, "request_id")?,
                    request_seq: row.get::<i64, _>("request_seq") as u64,
                    status: parse_status(&get_text(row, "status")?),
                    schema_sha256: get_opt_text(row, "schema_sha256")?,
                    frozen_schema_sha256: get_opt_text(row, "frozen_schema_sha256")?,
                    window_generation: row.get::<i64, _>("window_generation") as u64,
                    cooldown_until_ms: row.get("cooldown_until_ms"),
                    needs_reprobe: get_int_flag(row, "needs_reprobe")?,
                    transport_json,
                    error_code: get_opt_text(row, "error_code")?,
                    error_message: get_opt_text(row, "error_message")?,
                    updated_at_ms: row.get("updated_at_ms"),
                })
            }

            fn row_to_lease(row: &$row) -> Result<McpLeaseRecord, McpBondError> {
                Ok(McpLeaseRecord {
                    workspace_id: get_text(row, "workspace_id")?,
                    session_id: get_text(row, "session_id")?,
                    route: get_text(row, "route")?,
                    generation: row.get::<i64, _>("generation") as u64,
                    state: get_text(row, "state")?,
                    owner_id: get_opt_text(row, "owner_id")?,
                    expires_at_ms: row.get("expires_at_ms"),
                    idle_expires_at_ms: row.get("idle_expires_at_ms"),
                    pending_at_ms: row.get("pending_at_ms"),
                    pending_demand: row.get::<i64, _>("pending_demand") as u64,
                    updated_at_ms: row.get("updated_at_ms"),
                })
            }

            fn row_to_schema(row: &$row) -> Result<McpToolSchemaRecord, McpBondError> {
                Ok(McpToolSchemaRecord {
                    workspace_id: get_text(row, "workspace_id")?,
                    schema_sha256: get_text(row, "schema_sha256")?,
                    tools_json: get_text(row, "tools_json")?,
                    tool_count: row.get::<i64, _>("tool_count") as u64,
                    created_at_ms: row.get("created_at_ms"),
                    last_used_at_ms: row.get("last_used_at_ms"),
                })
            }

            async fn upsert_lease_demand_tx(
                tx: &mut sqlx::Transaction<'_, $db>,
                workspace_id: &str,
                session_id: &str,
                route: &str,
                now_ms: i64,
            ) -> Result<(), McpBondError> {
                let idle_exp = now_ms + (DEFAULT_MCP_LEASE_IDLE_MS as i64);
                let sql = upsert_lease_demand_sql($dialect);
                sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(session_id)
                    .bind(route)
                    .bind(idle_exp)
                    .bind(now_ms)
                    .bind(now_ms)
                    .execute(&mut **tx)
                    .await
                    .map_err(map_sqlx_err)?;
                Ok(())
            }
        }

        #[async_trait]
        impl McpBondStore for $struct_name {
            async fn register_server_pending(
                &self,
                key: &ThreadKey,
                route: &str,
                server_name: &str,
                transport_json: &serde_json::Value,
                now_ms: i64,
            ) -> Result<ThreadMcpStateRecord, McpBondError> {
                let d = $dialect;
                let req_id = format!("mcpreq_{server_name}_{now_ms}");
                let mut tx = self.pool.begin().await.map_err(map_sqlx_err)?;
                let upsert_sql = upsert_server_pending_sql(d);
                sqlx::query(&upsert_sql)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(server_name)
                    .bind(&req_id)
                    .bind(transport_json.to_string())
                    .bind(now_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_sqlx_err)?;

                Self::upsert_lease_demand_tx(
                    &mut tx,
                    &key.workspace_id,
                    &key.session_id,
                    route,
                    now_ms,
                )
                .await?;

                let sel_sql = format!(
                    "SELECT {STATE_COLS} FROM thread_mcp_states \
                     WHERE workspace_id = {p1} AND session_id = {p2} AND thread_id = {p3} AND server_name = {p4}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                );
                let row = sqlx::query(&sel_sql)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(server_name)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(map_sqlx_err)?;
                tx.commit().await.map_err(map_sqlx_err)?;
                Self::row_to_state(&row)
            }

            async fn bump_call_demand(
                &self,
                workspace_id: &str,
                session_id: &str,
                route: &str,
                now_ms: i64,
            ) -> Result<(), McpBondError> {
                let mut tx = self.pool.begin().await.map_err(map_sqlx_err)?;
                Self::upsert_lease_demand_tx(&mut tx, workspace_id, session_id, route, now_ms)
                    .await?;
                tx.commit().await.map_err(map_sqlx_err)?;
                Ok(())
            }

            async fn list_pending_leases(
                &self,
                route: &str,
                now_ms: i64,
                limit: usize,
            ) -> Result<Vec<McpLeaseRecord>, McpBondError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT {LEASE_COLS} FROM mcp_leases \
                     WHERE route = {p1} AND pending_at_ms IS NOT NULL AND expires_at_ms <= {p2} \
                     ORDER BY pending_at_ms ASC, session_id ASC \
                     LIMIT {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let rows = sqlx::query(&sql)
                    .bind(route)
                    .bind(now_ms)
                    .bind(limit as i64)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_sqlx_err)?;
                rows.iter().map(Self::row_to_lease).collect()
            }

            async fn acquire_mcp_lease(
                &self,
                workspace_id: &str,
                session_id: &str,
                route: &str,
                expected_generation: u64,
                owner_id: &str,
                now_ms: i64,
                ttl_ms: i64,
            ) -> Result<McpLeaseRecord, McpBondError> {
                let d = $dialect;
                let mut tx = self.pool.begin().await.map_err(map_sqlx_err)?;
                let upd_sql = format!(
                    "UPDATE mcp_leases \
                     SET generation = generation + 1, state = 'active', owner_id = {p1}, \
                         expires_at_ms = {p2}, idle_expires_at_ms = {p3}, updated_at_ms = {p4} \
                     WHERE workspace_id = {p5} AND session_id = {p6} AND route = {p7} \
                       AND generation = {p8} AND expires_at_ms <= {p9}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                    p6 = p(d, 6),
                    p7 = p(d, 7),
                    p8 = p(d, 8),
                    p9 = p(d, 9),
                );
                let res = sqlx::query(&upd_sql)
                    .bind(owner_id)
                    .bind(now_ms + ttl_ms)
                    .bind(now_ms + (DEFAULT_MCP_LEASE_IDLE_MS as i64))
                    .bind(now_ms)
                    .bind(workspace_id)
                    .bind(session_id)
                    .bind(route)
                    .bind(expected_generation as i64)
                    .bind(now_ms)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_sqlx_err)?;
                if res.rows_affected() != 1 {
                    tx.rollback().await.map_err(map_sqlx_err)?;
                    return Err(McpBondError::CasConflict(format!(
                        "acquire_mcp_lease failed for generation={expected_generation}"
                    )));
                }
                let sel_sql = format!(
                    "SELECT {LEASE_COLS} FROM mcp_leases \
                     WHERE workspace_id = {p1} AND session_id = {p2} AND route = {p3}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let row = sqlx::query(&sel_sql)
                    .bind(workspace_id)
                    .bind(session_id)
                    .bind(route)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(map_sqlx_err)?;
                tx.commit().await.map_err(map_sqlx_err)?;
                Self::row_to_lease(&row)
            }

            async fn release_mcp_lease(
                &self,
                workspace_id: &str,
                session_id: &str,
                route: &str,
                generation: u64,
                owner_id: &str,
                handled_demand: u64,
                now_ms: i64,
            ) -> Result<(), McpBondError> {
                let d = $dialect;
                // Monotonic pending_demand guard: ONLY clears pending_at_ms if no new demand arrived mid-flight!
                let sql = format!(
                    "UPDATE mcp_leases \
                     SET state = 'stopped', owner_id = NULL, expires_at_ms = {p1}, \
                         pending_at_ms = CASE WHEN pending_demand <= {p2} THEN NULL ELSE pending_at_ms END, \
                         updated_at_ms = {p3} \
                     WHERE workspace_id = {p4} AND session_id = {p5} AND route = {p6} \
                       AND generation = {p7} AND owner_id = {p8}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                    p6 = p(d, 6),
                    p7 = p(d, 7),
                    p8 = p(d, 8),
                );
                sqlx::query(&sql)
                    .bind(now_ms)
                    .bind(handled_demand as i64)
                    .bind(now_ms)
                    .bind(workspace_id)
                    .bind(session_id)
                    .bind(route)
                    .bind(generation as i64)
                    .bind(owner_id)
                    .execute(&self.pool)
                    .await
                    .map_err(map_sqlx_err)?;
                Ok(())
            }

            async fn put_tool_schema(
                &self,
                workspace_id: &str,
                schema_sha256: &str,
                tools_json: &str,
                tool_count: u64,
                now_ms: i64,
            ) -> Result<McpToolSchemaRecord, McpBondError> {
                let d = $dialect;
                let throttle_cutoff = now_ms - (DEFAULT_SCHEMA_TOUCH_THROTTLE_MS as i64);
                let upsert_sql = upsert_tool_schema_sql(d);
                sqlx::query(&upsert_sql)
                    .bind(workspace_id)
                    .bind(schema_sha256)
                    .bind(tools_json)
                    .bind(tool_count as i64)
                    .bind(now_ms)
                    .bind(now_ms)
                    .bind(throttle_cutoff)
                    .execute(&self.pool)
                    .await
                    .map_err(map_sqlx_err)?;

                let sel_sql = format!(
                    "SELECT {SCHEMA_COLS} FROM mcp_tool_schemas \
                     WHERE workspace_id = {p1} AND schema_sha256 = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let row = sqlx::query(&sel_sql)
                    .bind(workspace_id)
                    .bind(schema_sha256)
                    .fetch_one(&self.pool)
                    .await
                    .map_err(map_sqlx_err)?;
                Self::row_to_schema(&row)
            }

            async fn get_tool_schema(
                &self,
                workspace_id: &str,
                schema_sha256: &str,
            ) -> Result<Option<McpToolSchemaRecord>, McpBondError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT {SCHEMA_COLS} FROM mcp_tool_schemas \
                     WHERE workspace_id = {p1} AND schema_sha256 = {p2}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let opt = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(schema_sha256)
                    .fetch_optional(&self.pool)
                    .await
                    .map_err(map_sqlx_err)?;
                opt.as_ref().map(Self::row_to_schema).transpose()
            }

            async fn list_session_mcp_states(
                &self,
                workspace_id: &str,
                session_id: &str,
            ) -> Result<Vec<ThreadMcpStateRecord>, McpBondError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT {STATE_COLS} FROM thread_mcp_states \
                     WHERE workspace_id = {p1} AND session_id = {p2} \
                     ORDER BY thread_id ASC, server_name ASC",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                );
                let rows = sqlx::query(&sql)
                    .bind(workspace_id)
                    .bind(session_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_sqlx_err)?;
                rows.iter().map(Self::row_to_state).collect()
            }

            async fn list_thread_mcp_states(
                &self,
                key: &ThreadKey,
            ) -> Result<Vec<ThreadMcpStateRecord>, McpBondError> {
                let d = $dialect;
                let sql = format!(
                    "SELECT {STATE_COLS} FROM thread_mcp_states \
                     WHERE workspace_id = {p1} AND session_id = {p2} AND thread_id = {p3} \
                     ORDER BY server_name ASC",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                );
                let rows = sqlx::query(&sql)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .fetch_all(&self.pool)
                    .await
                    .map_err(map_sqlx_err)?;
                rows.iter().map(Self::row_to_state).collect()
            }

            async fn cas_complete_discovery_ready(
                &self,
                key: &ThreadKey,
                server_name: &str,
                expected_request_seq: u64,
                schema_sha256: &str,
                now_ms: i64,
            ) -> Result<bool, McpBondError> {
                let d = $dialect;
                let sql = format!(
                    "UPDATE thread_mcp_states \
                     SET status = 'ready', \
                         schema_sha256 = {p1}, \
                         frozen_schema_sha256 = COALESCE(frozen_schema_sha256, {p2}), \
                         cooldown_until_ms = NULL, \
                         needs_reprobe = 0, \
                         error_code = NULL, \
                         error_message = NULL, \
                         updated_at_ms = {p3} \
                     WHERE workspace_id = {p4} AND session_id = {p5} AND thread_id = {p6} AND server_name = {p7} \
                       AND status = 'pending' AND request_seq = {p8}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                    p6 = p(d, 6),
                    p7 = p(d, 7),
                    p8 = p(d, 8),
                );
                let res = sqlx::query(&sql)
                    .bind(schema_sha256)
                    .bind(schema_sha256)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(server_name)
                    .bind(expected_request_seq as i64)
                    .execute(&self.pool)
                    .await
                    .map_err(map_sqlx_err)?;
                Ok(res.rows_affected() == 1)
            }

            async fn cas_fail_discovery(
                &self,
                key: &ThreadKey,
                server_name: &str,
                expected_request_seq: u64,
                is_auth_error: bool,
                cooldown_until_ms: Option<i64>,
                error_code: &str,
                error_message: &str,
                now_ms: i64,
            ) -> Result<bool, McpBondError> {
                let d = $dialect;
                let st = if is_auth_error {
                    status_str(McpDiscoveryState::AuthFailed)
                } else {
                    status_str(McpDiscoveryState::ConnectionFailed)
                };
                let effective_cooldown = if is_auth_error {
                    None
                } else {
                    cooldown_until_ms
                };
                // Crucially NEVER touches `frozen_schema_sha256` — preserves LLM Prompt Cache prefix!
                let sql = format!(
                    "UPDATE thread_mcp_states \
                     SET status = {p1}, \
                         cooldown_until_ms = {p2}, \
                         needs_reprobe = 1, \
                         error_code = {p3}, \
                         error_message = {p4}, \
                         updated_at_ms = {p5} \
                     WHERE workspace_id = {p6} AND session_id = {p7} AND thread_id = {p8} AND server_name = {p9} \
                       AND status = 'pending' AND request_seq = {p10}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                    p6 = p(d, 6),
                    p7 = p(d, 7),
                    p8 = p(d, 8),
                    p9 = p(d, 9),
                    p10 = p(d, 10),
                );
                let res = sqlx::query(&sql)
                    .bind(st)
                    .bind(effective_cooldown)
                    .bind(error_code)
                    .bind(error_message)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(server_name)
                    .bind(expected_request_seq as i64)
                    .execute(&self.pool)
                    .await
                    .map_err(map_sqlx_err)?;
                Ok(res.rows_affected() == 1)
            }

            async fn mark_needs_reprobe(
                &self,
                key: &ThreadKey,
                server_name: &str,
                now_ms: i64,
            ) -> Result<(), McpBondError> {
                let d = $dialect;
                let sql = format!(
                    "UPDATE thread_mcp_states \
                     SET needs_reprobe = 1, updated_at_ms = {p1} \
                     WHERE workspace_id = {p2} AND session_id = {p3} AND thread_id = {p4} AND server_name = {p5}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                );
                sqlx::query(&sql)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(server_name)
                    .execute(&self.pool)
                    .await
                    .map_err(map_sqlx_err)?;
                Ok(())
            }

            async fn enqueue_reprobe(
                &self,
                key: &ThreadKey,
                route: &str,
                server_name: &str,
                now_ms: i64,
            ) -> Result<ThreadMcpStateRecord, McpBondError> {
                let d = $dialect;
                let req_id = format!("mcpreprobe_{server_name}_{now_ms}");
                let mut tx = self.pool.begin().await.map_err(map_sqlx_err)?;
                let upd_sql = format!(
                    "UPDATE thread_mcp_states \
                     SET request_id = {p1}, request_seq = request_seq + 1, status = 'pending', \
                         cooldown_until_ms = NULL, needs_reprobe = 0, updated_at_ms = {p2} \
                     WHERE workspace_id = {p3} AND session_id = {p4} AND thread_id = {p5} AND server_name = {p6}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                    p6 = p(d, 6),
                );
                sqlx::query(&upd_sql)
                    .bind(&req_id)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(server_name)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_sqlx_err)?;

                Self::upsert_lease_demand_tx(
                    &mut tx,
                    &key.workspace_id,
                    &key.session_id,
                    route,
                    now_ms,
                )
                .await?;

                let sel_sql = format!(
                    "SELECT {STATE_COLS} FROM thread_mcp_states \
                     WHERE workspace_id = {p1} AND session_id = {p2} AND thread_id = {p3} AND server_name = {p4}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                );
                let row = sqlx::query(&sel_sql)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .bind(server_name)
                    .fetch_one(&mut *tx)
                    .await
                    .map_err(map_sqlx_err)?;
                tx.commit().await.map_err(map_sqlx_err)?;
                Self::row_to_state(&row)
            }

            async fn advance_compaction_window(
                &self,
                key: &ThreadKey,
                route: &str,
                now_ms: i64,
            ) -> Result<(), McpBondError> {
                let d = $dialect;
                let mut tx = self.pool.begin().await.map_err(map_sqlx_err)?;
                let upd_sql = advance_compaction_sql(d);
                sqlx::query(&upd_sql)
                    .bind(now_ms)
                    .bind(&key.workspace_id)
                    .bind(&key.session_id)
                    .bind(&key.thread_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_sqlx_err)?;

                Self::upsert_lease_demand_tx(
                    &mut tx,
                    &key.workspace_id,
                    &key.session_id,
                    route,
                    now_ms,
                )
                .await?;
                tx.commit().await.map_err(map_sqlx_err)?;
                Ok(())
            }

            async fn invalidate_credentials(
                &self,
                workspace_id: &str,
                session_id: &str,
                route: &str,
                server_name: &str,
                now_ms: i64,
            ) -> Result<(), McpBondError> {
                let d = $dialect;
                let req_id = format!("vault_inv_{server_name}_{now_ms}");
                let mut tx = self.pool.begin().await.map_err(map_sqlx_err)?;
                let upd_sql = format!(
                    "UPDATE thread_mcp_states \
                     SET schema_sha256 = NULL, \
                         frozen_schema_sha256 = NULL, \
                         request_id = {p1}, \
                         request_seq = request_seq + 1, \
                         status = 'pending', \
                         cooldown_until_ms = NULL, \
                         needs_reprobe = 0, \
                         error_code = NULL, \
                         error_message = NULL, \
                         updated_at_ms = {p2} \
                     WHERE workspace_id = {p3} AND session_id = {p4} AND server_name = {p5}",
                    p1 = p(d, 1),
                    p2 = p(d, 2),
                    p3 = p(d, 3),
                    p4 = p(d, 4),
                    p5 = p(d, 5),
                );
                sqlx::query(&upd_sql)
                    .bind(&req_id)
                    .bind(now_ms)
                    .bind(workspace_id)
                    .bind(session_id)
                    .bind(server_name)
                    .execute(&mut *tx)
                    .await
                    .map_err(map_sqlx_err)?;

                Self::upsert_lease_demand_tx(&mut tx, workspace_id, session_id, route, now_ms)
                    .await?;
                tx.commit().await.map_err(map_sqlx_err)?;
                Ok(())
            }
        }
    };
}

impl_sqlx_mcp_store!(
    SqlxSqliteMcpBondStore,
    sqlx::Sqlite,
    sqlx::sqlite::SqliteRow,
    SqlDialect::Sqlite
);
impl_sqlx_mcp_store!(
    SqlxPostgresMcpBondStore,
    sqlx::Postgres,
    sqlx::postgres::PgRow,
    SqlDialect::Postgres
);
impl_sqlx_mcp_store!(
    SqlxMysqlMcpBondStore,
    sqlx::MySql,
    sqlx::mysql::MySqlRow,
    SqlDialect::Mysql
);
