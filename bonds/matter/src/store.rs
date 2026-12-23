//! Private 1-table store (`matter_channel_bindings`) for OpenMatter Channel Bond.

use std::str::FromStr;
use std::time::Duration;

use async_trait::async_trait;
use openma_core::schema::SqlDialect;
use sqlx::Row;
use sqlx::sqlite::{
    SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions, SqliteSynchronous,
};
use thiserror::Error;

use crate::contract::{MatterChannelBinding, render_matter_bond_ddl};

#[derive(Debug, Error)]
pub enum MatterStoreError {
    #[error("matter store backend error: {0}")]
    Backend(String),
}

fn map_err(e: sqlx::Error) -> MatterStoreError {
    MatterStoreError::Backend(e.to_string())
}

#[async_trait]
pub trait MatterChannelStore: Send + Sync {
    async fn get_binding(
        &self,
        workspace_id: &str,
        platform: &str,
        external_thread_id: &str,
    ) -> Result<Option<MatterChannelBinding>, MatterStoreError>;

    async fn get_or_create_binding(
        &self,
        binding: MatterChannelBinding,
    ) -> Result<MatterChannelBinding, MatterStoreError>;

    async fn find_by_session_thread(
        &self,
        workspace_id: &str,
        session_id: &str,
        thread_id: &str,
    ) -> Result<Option<MatterChannelBinding>, MatterStoreError>;

    async fn list_bindings(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<MatterChannelBinding>, MatterStoreError>;
}

#[derive(Clone)]
pub struct SqlxSqliteMatterStore {
    pool: SqlitePool,
}

impl SqlxSqliteMatterStore {
    pub async fn from_pool(pool: SqlitePool) -> Result<Self, MatterStoreError> {
        let store = Self { pool };
        store.migrate().await?;
        Ok(store)
    }

    pub async fn connect_in_memory() -> Result<Self, MatterStoreError> {
        let pool = SqlitePoolOptions::new()
            .max_connections(1)
            .connect("sqlite::memory:")
            .await
            .map_err(map_err)?;
        let store = Self { pool };
        store.migrate().await?;
        Ok(store)
    }

    pub async fn connect_file(path: &str) -> Result<Self, MatterStoreError> {
        let opts = SqliteConnectOptions::from_str(&format!("sqlite://{path}"))
            .map_err(map_err)?
            .create_if_missing(true)
            .journal_mode(SqliteJournalMode::Wal)
            .synchronous(SqliteSynchronous::Normal)
            .busy_timeout(Duration::from_secs(5));
        let pool = SqlitePoolOptions::new()
            .max_connections(4)
            .connect_with(opts)
            .await
            .map_err(map_err)?;
        let store = Self { pool };
        store.migrate().await?;
        Ok(store)
    }

    async fn migrate(&self) -> Result<(), MatterStoreError> {
        for stmt in render_matter_bond_ddl(SqlDialect::Sqlite) {
            sqlx::query(&stmt)
                .execute(&self.pool)
                .await
                .map_err(map_err)?;
        }
        Ok(())
    }
}

fn row_to_binding(row: &sqlx::sqlite::SqliteRow) -> MatterChannelBinding {
    MatterChannelBinding {
        workspace_id: row.get("workspace_id"),
        platform: row.get("platform"),
        external_thread_id: row.get("external_thread_id"),
        session_id: row.get("session_id"),
        thread_id: row.get("thread_id"),
        agent_id: row.get("agent_id"),
        metadata_json: row.get("metadata_json"),
        created_at_ms: row.get("created_at_ms"),
        updated_at_ms: row.get("updated_at_ms"),
    }
}

#[async_trait]
impl MatterChannelStore for SqlxSqliteMatterStore {
    async fn get_binding(
        &self,
        workspace_id: &str,
        platform: &str,
        external_thread_id: &str,
    ) -> Result<Option<MatterChannelBinding>, MatterStoreError> {
        let row = sqlx::query(
            "SELECT workspace_id, platform, external_thread_id, session_id, thread_id, agent_id, \
                    metadata_json, created_at_ms, updated_at_ms \
             FROM matter_channel_bindings \
             WHERE workspace_id = ? AND platform = ? AND external_thread_id = ?",
        )
        .bind(workspace_id)
        .bind(platform)
        .bind(external_thread_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_err)?;
        Ok(row.as_ref().map(row_to_binding))
    }

    async fn get_or_create_binding(
        &self,
        binding: MatterChannelBinding,
    ) -> Result<MatterChannelBinding, MatterStoreError> {
        // Atomic idempotent insert-if-absent: concurrent webhooks converge on the same binding.
        sqlx::query(
            "INSERT OR IGNORE INTO matter_channel_bindings \
             (workspace_id, platform, external_thread_id, session_id, thread_id, agent_id, \
              metadata_json, created_at_ms, updated_at_ms) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&binding.workspace_id)
        .bind(&binding.platform)
        .bind(&binding.external_thread_id)
        .bind(&binding.session_id)
        .bind(&binding.thread_id)
        .bind(&binding.agent_id)
        .bind(&binding.metadata_json)
        .bind(binding.created_at_ms)
        .bind(binding.updated_at_ms)
        .execute(&self.pool)
        .await
        .map_err(map_err)?;

        self.get_binding(
            &binding.workspace_id,
            &binding.platform,
            &binding.external_thread_id,
        )
        .await?
        .ok_or_else(|| MatterStoreError::Backend("binding disappeared after insert".to_string()))
    }

    async fn find_by_session_thread(
        &self,
        workspace_id: &str,
        session_id: &str,
        thread_id: &str,
    ) -> Result<Option<MatterChannelBinding>, MatterStoreError> {
        let row = sqlx::query(
            "SELECT workspace_id, platform, external_thread_id, session_id, thread_id, agent_id, \
                    metadata_json, created_at_ms, updated_at_ms \
             FROM matter_channel_bindings \
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ? \
             ORDER BY created_at_ms ASC, platform ASC, external_thread_id ASC \
             LIMIT 1",
        )
        .bind(workspace_id)
        .bind(session_id)
        .bind(thread_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_err)?;
        Ok(row.as_ref().map(row_to_binding))
    }

    async fn list_bindings(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<MatterChannelBinding>, MatterStoreError> {
        let rows = sqlx::query(
            "SELECT workspace_id, platform, external_thread_id, session_id, thread_id, agent_id, \
                    metadata_json, created_at_ms, updated_at_ms \
             FROM matter_channel_bindings \
             WHERE workspace_id = ? \
             ORDER BY created_at_ms ASC, platform ASC, external_thread_id ASC",
        )
        .bind(workspace_id)
        .fetch_all(&self.pool)
        .await
        .map_err(map_err)?;
        Ok(rows.iter().map(row_to_binding).collect())
    }
}
