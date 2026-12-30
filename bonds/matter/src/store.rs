//! Private 3-table store (`matter_channel_bindings`, `matter_deployments`, `matter_deployment_runs`)
//! for the OpenMatter Outer Bond, plus a universal `StorageBackedMatterStore` adapter over `StoragePort::bonds`
//! so PostgreSQL, MySQL, and InMemory hosts also run OpenMatter Deployments seamlessly.

use std::str::FromStr;
use std::time::Duration;

use async_trait::async_trait;
use openma_core::protocol::BondRecord;
use openma_core::schema::SqlDialect;
use openma_storage::StoragePort;
use sqlx::Row;
use sqlx::sqlite::{
    SqliteConnectOptions, SqliteJournalMode, SqlitePool, SqlitePoolOptions, SqliteSynchronous,
};
use thiserror::Error;

use crate::contract::{
    MatterChannelBinding, MatterDeploymentRecord, MatterDeploymentRunRecord, render_matter_bond_ddl,
};

pub const MATTER_CHANNEL_BOND_KIND: &str = "matter_channel_binding";
pub const MATTER_DEPLOYMENT_BOND_KIND: &str = "matter_deployment";
pub const MATTER_DEPLOYMENT_RUN_BOND_KIND: &str = "matter_deployment_run";

#[derive(Debug, Error)]
pub enum MatterStoreError {
    #[error("matter store backend error: {0}")]
    Backend(String),
    #[error("matter deployment revision conflict: expected {expected}, actual {actual}")]
    RevisionConflict { expected: u64, actual: u64 },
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

/// Private persistence trait for OpenMatter autonomous deployments & deployment runs (`INV-S31`).
#[async_trait]
pub trait MatterDeploymentStore: Send + Sync {
    async fn insert_deployment(
        &self,
        record: MatterDeploymentRecord,
    ) -> Result<MatterDeploymentRecord, MatterStoreError>;

    async fn get_deployment(
        &self,
        workspace_id: &str,
        deployment_id: &str,
    ) -> Result<Option<MatterDeploymentRecord>, MatterStoreError>;

    async fn replace_deployment(
        &self,
        expected_revision: u64,
        next: MatterDeploymentRecord,
    ) -> Result<MatterDeploymentRecord, MatterStoreError>;

    async fn list_deployments(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<MatterDeploymentRecord>, MatterStoreError>;

    async fn list_due_deployments(
        &self,
        workspace_id: &str,
        now_ms: i64,
    ) -> Result<Vec<MatterDeploymentRecord>, MatterStoreError>;

    async fn upsert_run(
        &self,
        run: MatterDeploymentRunRecord,
    ) -> Result<MatterDeploymentRunRecord, MatterStoreError>;

    async fn get_run(
        &self,
        workspace_id: &str,
        run_id: &str,
    ) -> Result<Option<MatterDeploymentRunRecord>, MatterStoreError>;

    async fn list_runs(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<MatterDeploymentRunRecord>, MatterStoreError>;
}

/// Combined store trait for full OpenMatter Bond (Reactive Channels + Proactive Deployments).
pub trait MatterStore: MatterChannelStore + MatterDeploymentStore {}
impl<T: MatterChannelStore + MatterDeploymentStore + ?Sized> MatterStore for T {}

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

#[async_trait]
impl MatterDeploymentStore for SqlxSqliteMatterStore {
    async fn insert_deployment(
        &self,
        record: MatterDeploymentRecord,
    ) -> Result<MatterDeploymentRecord, MatterStoreError> {
        let doc = serde_json::to_string(&record)
            .map_err(|e| MatterStoreError::Backend(e.to_string()))?;
        sqlx::query(
            "INSERT INTO matter_deployments \
             (workspace_id, deployment_id, revision, agent_id, status, next_run_at_ms, archived_at_ms, document_json, created_at_ms, updated_at_ms) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(&record.workspace_id)
        .bind(&record.id)
        .bind(record.revision as i64)
        .bind(&record.agent_id)
        .bind(record.status.as_str())
        .bind(record.next_run_at_ms)
        .bind(record.archived_at_ms)
        .bind(&doc)
        .bind(record.created_at_ms)
        .bind(record.updated_at_ms)
        .execute(&self.pool)
        .await
        .map_err(map_err)?;
        Ok(record)
    }

    async fn get_deployment(
        &self,
        workspace_id: &str,
        deployment_id: &str,
    ) -> Result<Option<MatterDeploymentRecord>, MatterStoreError> {
        let row = sqlx::query(
            "SELECT document_json FROM matter_deployments WHERE workspace_id = ? AND deployment_id = ?",
        )
        .bind(workspace_id)
        .bind(deployment_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_err)?;
        match row {
            None => Ok(None),
            Some(r) => {
                let doc: String = r.get("document_json");
                serde_json::from_str(&doc)
                    .map(Some)
                    .map_err(|e| MatterStoreError::Backend(e.to_string()))
            }
        }
    }

    async fn replace_deployment(
        &self,
        expected_revision: u64,
        next: MatterDeploymentRecord,
    ) -> Result<MatterDeploymentRecord, MatterStoreError> {
        let doc = serde_json::to_string(&next)
            .map_err(|e| MatterStoreError::Backend(e.to_string()))?;
        let res = sqlx::query(
            "UPDATE matter_deployments \
             SET revision = ?, agent_id = ?, status = ?, next_run_at_ms = ?, archived_at_ms = ?, \
                 document_json = ?, updated_at_ms = ? \
             WHERE workspace_id = ? AND deployment_id = ? AND revision = ?",
        )
        .bind(next.revision as i64)
        .bind(&next.agent_id)
        .bind(next.status.as_str())
        .bind(next.next_run_at_ms)
        .bind(next.archived_at_ms)
        .bind(&doc)
        .bind(next.updated_at_ms)
        .bind(&next.workspace_id)
        .bind(&next.id)
        .bind(expected_revision as i64)
        .execute(&self.pool)
        .await
        .map_err(map_err)?;
        if res.rows_affected() == 1 {
            return Ok(next);
        }
        let actual = self
            .get_deployment(&next.workspace_id, &next.id)
            .await?
            .map(|r| r.revision)
            .unwrap_or(0);
        Err(MatterStoreError::RevisionConflict {
            expected: expected_revision,
            actual,
        })
    }

    async fn list_deployments(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<MatterDeploymentRecord>, MatterStoreError> {
        let rows = sqlx::query(
            "SELECT document_json FROM matter_deployments \
             WHERE workspace_id = ? \
             ORDER BY created_at_ms DESC, deployment_id DESC",
        )
        .bind(workspace_id)
        .fetch_all(&self.pool)
        .await
        .map_err(map_err)?;
        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let doc: String = r.get("document_json");
            out.push(
                serde_json::from_str(&doc)
                    .map_err(|e| MatterStoreError::Backend(e.to_string()))?,
            );
        }
        Ok(out)
    }

    async fn list_due_deployments(
        &self,
        workspace_id: &str,
        now_ms: i64,
    ) -> Result<Vec<MatterDeploymentRecord>, MatterStoreError> {
        let rows = sqlx::query(
            "SELECT document_json FROM matter_deployments \
             WHERE workspace_id = ? AND status = 'active' AND archived_at_ms IS NULL \
               AND next_run_at_ms IS NOT NULL AND next_run_at_ms <= ? \
             ORDER BY next_run_at_ms ASC, deployment_id ASC",
        )
        .bind(workspace_id)
        .bind(now_ms)
        .fetch_all(&self.pool)
        .await
        .map_err(map_err)?;
        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let doc: String = r.get("document_json");
            out.push(
                serde_json::from_str(&doc)
                    .map_err(|e| MatterStoreError::Backend(e.to_string()))?,
            );
        }
        Ok(out)
    }

    async fn upsert_run(
        &self,
        run: MatterDeploymentRunRecord,
    ) -> Result<MatterDeploymentRunRecord, MatterStoreError> {
        let doc = serde_json::to_string(&run)
            .map_err(|e| MatterStoreError::Backend(e.to_string()))?;
        let has_error: i64 = i64::from(run.error.is_some());
        sqlx::query(
            "INSERT INTO matter_deployment_runs \
             (workspace_id, run_id, deployment_id, trigger_type, has_error, document_json, created_at_ms, updated_at_ms) \
             VALUES (?, ?, ?, ?, ?, ?, ?, ?) \
             ON CONFLICT (workspace_id, run_id) DO UPDATE SET \
               has_error = excluded.has_error, \
               document_json = excluded.document_json, \
               updated_at_ms = excluded.updated_at_ms",
        )
        .bind(&run.workspace_id)
        .bind(&run.id)
        .bind(&run.deployment_id)
        .bind(run.trigger_context.trigger_type())
        .bind(has_error)
        .bind(&doc)
        .bind(run.created_at_ms)
        .bind(run.updated_at_ms)
        .execute(&self.pool)
        .await
        .map_err(map_err)?;
        Ok(run)
    }

    async fn get_run(
        &self,
        workspace_id: &str,
        run_id: &str,
    ) -> Result<Option<MatterDeploymentRunRecord>, MatterStoreError> {
        let row = sqlx::query(
            "SELECT document_json FROM matter_deployment_runs WHERE workspace_id = ? AND run_id = ?",
        )
        .bind(workspace_id)
        .bind(run_id)
        .fetch_optional(&self.pool)
        .await
        .map_err(map_err)?;
        match row {
            None => Ok(None),
            Some(r) => {
                let doc: String = r.get("document_json");
                serde_json::from_str(&doc)
                    .map(Some)
                    .map_err(|e| MatterStoreError::Backend(e.to_string()))
            }
        }
    }

    async fn list_runs(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<MatterDeploymentRunRecord>, MatterStoreError> {
        let rows = sqlx::query(
            "SELECT document_json FROM matter_deployment_runs \
             WHERE workspace_id = ? \
             ORDER BY created_at_ms DESC, run_id DESC",
        )
        .bind(workspace_id)
        .fetch_all(&self.pool)
        .await
        .map_err(map_err)?;
        let mut out = Vec::with_capacity(rows.len());
        for r in rows {
            let doc: String = r.get("document_json");
            out.push(
                serde_json::from_str(&doc)
                    .map_err(|e| MatterStoreError::Backend(e.to_string()))?,
            );
        }
        Ok(out)
    }
}

/// Universal `StoragePort`-backed OpenMatter store (`bonds` table) for PostgreSQL, MySQL, and
/// InMemory deployments that do not mount a separate SQLite Matter database.
#[derive(Clone)]
pub struct BondsTableMatterStore {
    storage: std::sync::Arc<dyn StoragePort>,
}

impl BondsTableMatterStore {
    pub fn new(storage: std::sync::Arc<dyn StoragePort>) -> Self {
        Self { storage }
    }

    fn channel_bond_id(platform: &str, external_thread_id: &str) -> String {
        format!("mcb:{platform}:{external_thread_id}")
    }
}

#[async_trait]
impl MatterChannelStore for BondsTableMatterStore {
    async fn get_binding(
        &self,
        workspace_id: &str,
        platform: &str,
        external_thread_id: &str,
    ) -> Result<Option<MatterChannelBinding>, MatterStoreError> {
        let bid = Self::channel_bond_id(platform, external_thread_id);
        let b = self
            .storage
            .get_bond(workspace_id, &bid)
            .await
            .map_err(|e| MatterStoreError::Backend(e.to_string()))?;
        match b {
            Some(rec) if rec.kind == MATTER_CHANNEL_BOND_KIND => {
                serde_json::from_value(rec.config)
                    .map(Some)
                    .map_err(|e| MatterStoreError::Backend(e.to_string()))
            }
            _ => Ok(None),
        }
    }

    async fn get_or_create_binding(
        &self,
        binding: MatterChannelBinding,
    ) -> Result<MatterChannelBinding, MatterStoreError> {
        if let Some(existing) = self
            .get_binding(&binding.workspace_id, &binding.platform, &binding.external_thread_id)
            .await?
        {
            return Ok(existing);
        }
        let bond = BondRecord {
            workspace_id: binding.workspace_id.clone(),
            bond_id: Self::channel_bond_id(&binding.platform, &binding.external_thread_id),
            kind: MATTER_CHANNEL_BOND_KIND.to_string(),
            endpoint: binding.platform.clone(),
            config: serde_json::to_value(&binding)
                .map_err(|e| MatterStoreError::Backend(e.to_string()))?,
            status: "active".to_string(),
            created_at_ms: binding.created_at_ms,
            updated_at_ms: binding.updated_at_ms,
        };
        self.storage
            .upsert_bond(bond)
            .await
            .map_err(|e| MatterStoreError::Backend(e.to_string()))?;
        Ok(binding)
    }

    async fn find_by_session_thread(
        &self,
        workspace_id: &str,
        session_id: &str,
        thread_id: &str,
    ) -> Result<Option<MatterChannelBinding>, MatterStoreError> {
        let mut all = self.list_bindings(workspace_id).await?;
        all.retain(|b| b.session_id == session_id && b.thread_id == thread_id);
        all.sort_by(|a, b| {
            a.created_at_ms
                .cmp(&b.created_at_ms)
                .then_with(|| a.platform.cmp(&b.platform))
                .then_with(|| a.external_thread_id.cmp(&b.external_thread_id))
        });
        Ok(all.into_iter().next())
    }

    async fn list_bindings(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<MatterChannelBinding>, MatterStoreError> {
        let bonds = self
            .storage
            .list_bonds(workspace_id)
            .await
            .map_err(|e| MatterStoreError::Backend(e.to_string()))?;
        let mut out = Vec::new();
        for b in bonds {
            if b.kind == MATTER_CHANNEL_BOND_KIND
                && let Ok(parsed) = serde_json::from_value::<MatterChannelBinding>(b.config)
            {
                out.push(parsed);
            }
        }
        Ok(out)
    }
}

#[async_trait]
impl MatterDeploymentStore for BondsTableMatterStore {
    async fn insert_deployment(
        &self,
        record: MatterDeploymentRecord,
    ) -> Result<MatterDeploymentRecord, MatterStoreError> {
        let bond = BondRecord {
            workspace_id: record.workspace_id.clone(),
            bond_id: record.id.clone(),
            kind: MATTER_DEPLOYMENT_BOND_KIND.to_string(),
            endpoint: record.agent_id.clone(),
            config: serde_json::to_value(&record)
                .map_err(|e| MatterStoreError::Backend(e.to_string()))?,
            status: if record.archived_at_ms.is_some() {
                "archived".to_string()
            } else {
                record.status.as_str().to_string()
            },
            created_at_ms: record.created_at_ms,
            updated_at_ms: record.updated_at_ms,
        };
        self.storage
            .upsert_bond(bond)
            .await
            .map_err(|e| MatterStoreError::Backend(e.to_string()))?;
        Ok(record)
    }

    async fn get_deployment(
        &self,
        workspace_id: &str,
        deployment_id: &str,
    ) -> Result<Option<MatterDeploymentRecord>, MatterStoreError> {
        let b = self
            .storage
            .get_bond(workspace_id, deployment_id)
            .await
            .map_err(|e| MatterStoreError::Backend(e.to_string()))?;
        match b {
            Some(rec) if rec.kind == MATTER_DEPLOYMENT_BOND_KIND => {
                serde_json::from_value(rec.config)
                    .map(Some)
                    .map_err(|e| MatterStoreError::Backend(e.to_string()))
            }
            _ => Ok(None),
        }
    }

    async fn replace_deployment(
        &self,
        expected_revision: u64,
        next: MatterDeploymentRecord,
    ) -> Result<MatterDeploymentRecord, MatterStoreError> {
        let cur = self
            .get_deployment(&next.workspace_id, &next.id)
            .await?
            .ok_or(MatterStoreError::RevisionConflict {
                expected: expected_revision,
                actual: 0,
            })?;
        if cur.revision != expected_revision {
            return Err(MatterStoreError::RevisionConflict {
                expected: expected_revision,
                actual: cur.revision,
            });
        }
        self.insert_deployment(next).await
    }

    async fn list_deployments(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<MatterDeploymentRecord>, MatterStoreError> {
        let bonds = self
            .storage
            .list_bonds(workspace_id)
            .await
            .map_err(|e| MatterStoreError::Backend(e.to_string()))?;
        let mut out: Vec<MatterDeploymentRecord> = bonds
            .into_iter()
            .filter(|b| b.kind == MATTER_DEPLOYMENT_BOND_KIND)
            .filter_map(|b| serde_json::from_value(b.config).ok())
            .collect();
        out.sort_by(|a, b| {
            b.created_at_ms
                .cmp(&a.created_at_ms)
                .then_with(|| b.id.cmp(&a.id))
        });
        Ok(out)
    }

    async fn list_due_deployments(
        &self,
        workspace_id: &str,
        now_ms: i64,
    ) -> Result<Vec<MatterDeploymentRecord>, MatterStoreError> {
        let mut all = self.list_deployments(workspace_id).await?;
        all.retain(|d| {
            d.archived_at_ms.is_none()
                && d.status == crate::contract::MatterDeploymentStatus::Active
                && d.next_run_at_ms.is_some_and(|t| t <= now_ms)
        });
        all.sort_by(|a, b| {
            a.next_run_at_ms
                .cmp(&b.next_run_at_ms)
                .then_with(|| a.id.cmp(&b.id))
        });
        Ok(all)
    }

    async fn upsert_run(
        &self,
        run: MatterDeploymentRunRecord,
    ) -> Result<MatterDeploymentRunRecord, MatterStoreError> {
        let bond = BondRecord {
            workspace_id: run.workspace_id.clone(),
            bond_id: run.id.clone(),
            kind: MATTER_DEPLOYMENT_RUN_BOND_KIND.to_string(),
            endpoint: run.deployment_id.clone(),
            config: serde_json::to_value(&run)
                .map_err(|e| MatterStoreError::Backend(e.to_string()))?,
            status: run.status.clone(),
            created_at_ms: run.created_at_ms,
            updated_at_ms: run.updated_at_ms,
        };
        self.storage
            .upsert_bond(bond)
            .await
            .map_err(|e| MatterStoreError::Backend(e.to_string()))?;
        Ok(run)
    }

    async fn get_run(
        &self,
        workspace_id: &str,
        run_id: &str,
    ) -> Result<Option<MatterDeploymentRunRecord>, MatterStoreError> {
        let b = self
            .storage
            .get_bond(workspace_id, run_id)
            .await
            .map_err(|e| MatterStoreError::Backend(e.to_string()))?;
        match b {
            Some(rec) if rec.kind == MATTER_DEPLOYMENT_RUN_BOND_KIND => {
                serde_json::from_value(rec.config)
                    .map(Some)
                    .map_err(|e| MatterStoreError::Backend(e.to_string()))
            }
            _ => Ok(None),
        }
    }

    async fn list_runs(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<MatterDeploymentRunRecord>, MatterStoreError> {
        let bonds = self
            .storage
            .list_bonds(workspace_id)
            .await
            .map_err(|e| MatterStoreError::Backend(e.to_string()))?;
        let mut out: Vec<MatterDeploymentRunRecord> = bonds
            .into_iter()
            .filter(|b| b.kind == MATTER_DEPLOYMENT_RUN_BOND_KIND)
            .filter_map(|b| serde_json::from_value(b.config).ok())
            .collect();
        out.sort_by(|a, b| {
            b.created_at_ms
                .cmp(&a.created_at_ms)
                .then_with(|| b.id.cmp(&a.id))
        });
        Ok(out)
    }
}
