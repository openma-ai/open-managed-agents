//! Private MCP Bond 3-table store (`thread_mcp_states`, `mcp_tool_schemas`, `mcp_leases`).
//!
//! Strictly outside the 16+2 Pure Kernel `StoragePort` (`openma-storage`).
//! Zero FKs, zero native JSON columns, zero physical `pk` in domain logic or cursors.

use std::str::FromStr;
use std::time::Duration;

use async_trait::async_trait;
use openma_core::mcp_bond::{
    DEFAULT_MCP_LEASE_IDLE_MS, DEFAULT_SCHEMA_TOUCH_THROTTLE_MS, McpDiscoveryState,
    McpLeaseRecord, McpToolSchemaRecord, ThreadMcpStateRecord, render_mcp_bond_ddl,
};
use openma_core::schema::SqlDialect;
use openma_storage::ThreadKey;
use sqlx::Row;
use sqlx::sqlite::{
    SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions, SqliteSynchronous,
};
use thiserror::Error;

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

    fn row_to_state(row: &sqlx::sqlite::SqliteRow) -> Result<ThreadMcpStateRecord, McpBondError> {
        let transport_raw: String = row.get("transport_json");
        let transport_json = serde_json::from_str(&transport_raw)
            .map_err(|e| McpBondError::Backend(e.to_string()))?;
        Ok(ThreadMcpStateRecord {
            workspace_id: row.get("workspace_id"),
            session_id: row.get("session_id"),
            thread_id: row.get("thread_id"),
            server_name: row.get("server_name"),
            request_id: row.get("request_id"),
            request_seq: row.get::<i64, _>("request_seq") as u64,
            status: parse_status(&row.get::<String, _>("status")),
            schema_sha256: row.get("schema_sha256"),
            frozen_schema_sha256: row.get("frozen_schema_sha256"),
            window_generation: row.get::<i64, _>("window_generation") as u64,
            cooldown_until_ms: row.get("cooldown_until_ms"),
            needs_reprobe: row.get::<i64, _>("needs_reprobe") != 0,
            transport_json,
            error_code: row.get("error_code"),
            error_message: row.get("error_message"),
            updated_at_ms: row.get("updated_at_ms"),
        })
    }

    fn row_to_lease(row: &sqlx::sqlite::SqliteRow) -> McpLeaseRecord {
        McpLeaseRecord {
            workspace_id: row.get("workspace_id"),
            session_id: row.get("session_id"),
            route: row.get("route"),
            generation: row.get::<i64, _>("generation") as u64,
            state: row.get("state"),
            owner_id: row.get("owner_id"),
            expires_at_ms: row.get("expires_at_ms"),
            idle_expires_at_ms: row.get("idle_expires_at_ms"),
            pending_at_ms: row.get("pending_at_ms"),
            pending_demand: row.get::<i64, _>("pending_demand") as u64,
            updated_at_ms: row.get("updated_at_ms"),
        }
    }

    async fn upsert_lease_demand_tx(
        tx: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
        workspace_id: &str,
        session_id: &str,
        route: &str,
        now_ms: i64,
    ) -> Result<(), McpBondError> {
        let idle_exp = now_ms + (DEFAULT_MCP_LEASE_IDLE_MS as i64);
        sqlx::query(
            "INSERT INTO mcp_leases \
             (workspace_id, session_id, route, generation, state, owner_id, expires_at_ms, idle_expires_at_ms, pending_at_ms, pending_demand, updated_at_ms) \
             VALUES (?, ?, ?, 0, 'queued', NULL, 0, ?, ?, 1, ?) \
             ON CONFLICT (workspace_id, session_id, route) DO UPDATE SET \
               pending_demand = pending_demand + 1, \
               pending_at_ms = COALESCE(pending_at_ms, excluded.pending_at_ms), \
               idle_expires_at_ms = excluded.idle_expires_at_ms, \
               updated_at_ms = excluded.updated_at_ms",
        )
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
impl McpBondStore for SqlxSqliteMcpBondStore {
    async fn register_server_pending(
        &self,
        key: &ThreadKey,
        route: &str,
        server_name: &str,
        transport_json: &serde_json::Value,
        now_ms: i64,
    ) -> Result<ThreadMcpStateRecord, McpBondError> {
        let req_id = format!("mcpreq_{server_name}_{now_ms}");
        let mut tx = self.pool.begin().await.map_err(map_sqlx_err)?;
        sqlx::query(
            "INSERT INTO thread_mcp_states \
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
               updated_at_ms = excluded.updated_at_ms",
        )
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

        Self::upsert_lease_demand_tx(&mut tx, &key.workspace_id, &key.session_id, route, now_ms)
            .await?;

        let row = sqlx::query(
            "SELECT * FROM thread_mcp_states \
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND server_name = ?",
        )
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
        Self::upsert_lease_demand_tx(&mut tx, workspace_id, session_id, route, now_ms).await?;
        tx.commit().await.map_err(map_sqlx_err)?;
        Ok(())
    }

    async fn list_pending_leases(
        &self,
        route: &str,
        now_ms: i64,
        limit: usize,
    ) -> Result<Vec<McpLeaseRecord>, McpBondError> {
        let rows = sqlx::query(
            "SELECT * FROM mcp_leases \
             WHERE route = ? AND pending_at_ms IS NOT NULL AND expires_at_ms <= ? \
             ORDER BY pending_at_ms ASC, session_id ASC \
             LIMIT ?",
        )
        .bind(route)
        .bind(now_ms)
        .bind(limit as i64)
        .fetch_all(&self.pool)
        .await
        .map_err(map_sqlx_err)?;
        Ok(rows.iter().map(Self::row_to_lease).collect())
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
        let mut tx = self.pool.begin().await.map_err(map_sqlx_err)?;
        let res = sqlx::query(
            "UPDATE mcp_leases \
             SET generation = generation + 1, state = 'active', owner_id = ?, \
                 expires_at_ms = ?, idle_expires_at_ms = ?, updated_at_ms = ? \
             WHERE workspace_id = ? AND session_id = ? AND route = ? \
               AND generation = ? AND expires_at_ms <= ?",
        )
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
        let row = sqlx::query(
            "SELECT * FROM mcp_leases WHERE workspace_id = ? AND session_id = ? AND route = ?",
        )
        .bind(workspace_id)
        .bind(session_id)
        .bind(route)
        .fetch_one(&mut *tx)
        .await
        .map_err(map_sqlx_err)?;
        tx.commit().await.map_err(map_sqlx_err)?;
        Ok(Self::row_to_lease(&row))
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
        // Monotonic pending_demand guard: ONLY clears pending_at_ms if no new demand arrived mid-flight!
        sqlx::query(
            "UPDATE mcp_leases \
             SET state = 'stopped', owner_id = NULL, expires_at_ms = ?, \
                 pending_at_ms = CASE WHEN pending_demand <= ? THEN NULL ELSE pending_at_ms END, \
                 updated_at_ms = ? \
             WHERE workspace_id = ? AND session_id = ? AND route = ? \
               AND generation = ? AND owner_id = ?",
        )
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
        let throttle_cutoff = now_ms - (DEFAULT_SCHEMA_TOUCH_THROTTLE_MS as i64);
        sqlx::query(
            "INSERT INTO mcp_tool_schemas \
             (workspace_id, schema_sha256, tools_json, tool_count, created_at_ms, last_used_at_ms) \
             VALUES (?, ?, ?, ?, ?, ?) \
             ON CONFLICT (workspace_id, schema_sha256) DO UPDATE SET \
               last_used_at_ms = CASE WHEN last_used_at_ms < ? THEN excluded.last_used_at_ms ELSE last_used_at_ms END",
        )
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

        let row = sqlx::query(
            "SELECT * FROM mcp_tool_schemas WHERE workspace_id = ? AND schema_sha256 = ?",
        )
        .bind(workspace_id)
        .bind(schema_sha256)
        .fetch_one(&self.pool)
        .await
        .map_err(map_sqlx_err)?;
        Ok(McpToolSchemaRecord {
            workspace_id: row.get("workspace_id"),
            schema_sha256: row.get("schema_sha256"),
            tools_json: row.get("tools_json"),
            tool_count: row.get::<i64, _>("tool_count") as u64,
            created_at_ms: row.get("created_at_ms"),
            last_used_at_ms: row.get("last_used_at_ms"),
        })
    }

    async fn get_tool_schema(
        &self,
        workspace_id: &str,
        schema_sha256: &str,
    ) -> Result<Option<McpToolSchemaRecord>, McpBondError> {
        let opt = sqlx::query(
            "SELECT * FROM mcp_tool_schemas WHERE workspace_id = ? AND schema_sha256 = ?",
        )
        .bind(workspace_id)
        .bind(schema_sha256)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_sqlx_err)?;
        Ok(opt.map(|row| McpToolSchemaRecord {
            workspace_id: row.get("workspace_id"),
            schema_sha256: row.get("schema_sha256"),
            tools_json: row.get("tools_json"),
            tool_count: row.get::<i64, _>("tool_count") as u64,
            created_at_ms: row.get("created_at_ms"),
            last_used_at_ms: row.get("last_used_at_ms"),
        }))
    }

    async fn list_session_mcp_states(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<Vec<ThreadMcpStateRecord>, McpBondError> {
        let rows = sqlx::query(
            "SELECT * FROM thread_mcp_states \
             WHERE workspace_id = ? AND session_id = ? \
             ORDER BY thread_id ASC, server_name ASC",
        )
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
        let rows = sqlx::query(
            "SELECT * FROM thread_mcp_states \
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ? \
             ORDER BY server_name ASC",
        )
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
        let res = sqlx::query(
            "UPDATE thread_mcp_states \
             SET status = 'ready', \
                 schema_sha256 = ?, \
                 frozen_schema_sha256 = COALESCE(frozen_schema_sha256, ?), \
                 cooldown_until_ms = NULL, \
                 needs_reprobe = 0, \
                 error_code = NULL, \
                 error_message = NULL, \
                 updated_at_ms = ? \
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND server_name = ? \
               AND status = 'pending' AND request_seq = ?",
        )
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
        let res = sqlx::query(
            "UPDATE thread_mcp_states \
             SET status = ?, \
                 cooldown_until_ms = ?, \
                 needs_reprobe = 1, \
                 error_code = ?, \
                 error_message = ?, \
                 updated_at_ms = ? \
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND server_name = ? \
               AND status = 'pending' AND request_seq = ?",
        )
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
        sqlx::query(
            "UPDATE thread_mcp_states \
             SET needs_reprobe = 1, updated_at_ms = ? \
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND server_name = ?",
        )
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
        let req_id = format!("mcpreprobe_{server_name}_{now_ms}");
        let mut tx = self.pool.begin().await.map_err(map_sqlx_err)?;
        sqlx::query(
            "UPDATE thread_mcp_states \
             SET request_id = ?, request_seq = request_seq + 1, status = 'pending', \
                 cooldown_until_ms = NULL, needs_reprobe = 0, updated_at_ms = ? \
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND server_name = ?",
        )
        .bind(&req_id)
        .bind(now_ms)
        .bind(&key.workspace_id)
        .bind(&key.session_id)
        .bind(&key.thread_id)
        .bind(server_name)
        .execute(&mut *tx)
        .await
        .map_err(map_sqlx_err)?;

        Self::upsert_lease_demand_tx(&mut tx, &key.workspace_id, &key.session_id, route, now_ms)
            .await?;

        let row = sqlx::query(
            "SELECT * FROM thread_mcp_states \
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND server_name = ?",
        )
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
        let mut tx = self.pool.begin().await.map_err(map_sqlx_err)?;
        sqlx::query(
            "UPDATE thread_mcp_states \
             SET window_generation = window_generation + 1, \
                 frozen_schema_sha256 = NULL, \
                 request_seq = request_seq + 1, \
                 request_id = 'compact_' || CAST(window_generation + 1 AS TEXT), \
                 status = 'pending', \
                 cooldown_until_ms = NULL, \
                 needs_reprobe = 0, \
                 updated_at_ms = ? \
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ?",
        )
        .bind(now_ms)
        .bind(&key.workspace_id)
        .bind(&key.session_id)
        .bind(&key.thread_id)
        .execute(&mut *tx)
        .await
        .map_err(map_sqlx_err)?;

        Self::upsert_lease_demand_tx(&mut tx, &key.workspace_id, &key.session_id, route, now_ms)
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
        let req_id = format!("vault_inv_{server_name}_{now_ms}");
        let mut tx = self.pool.begin().await.map_err(map_sqlx_err)?;
        sqlx::query(
            "UPDATE thread_mcp_states \
             SET schema_sha256 = NULL, \
                 frozen_schema_sha256 = NULL, \
                 request_id = ?, \
                 request_seq = request_seq + 1, \
                 status = 'pending', \
                 cooldown_until_ms = NULL, \
                 needs_reprobe = 0, \
                 error_code = NULL, \
                 error_message = NULL, \
                 updated_at_ms = ? \
             WHERE workspace_id = ? AND session_id = ? AND server_name = ?",
        )
        .bind(&req_id)
        .bind(now_ms)
        .bind(workspace_id)
        .bind(session_id)
        .bind(server_name)
        .execute(&mut *tx)
        .await
        .map_err(map_sqlx_err)?;

        Self::upsert_lease_demand_tx(&mut tx, workspace_id, session_id, route, now_ms).await?;
        tx.commit().await.map_err(map_sqlx_err)?;
        Ok(())
    }
}
