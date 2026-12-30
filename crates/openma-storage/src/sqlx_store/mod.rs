//! Real `sqlx` SQLite, PostgreSQL, and MySQL implementations of `StoragePort`.
//!
//! All three relational engines execute the exact same 6 lock-free CAS primitives from
//! `cas_sql.rs` and the exact same 16+2 zero-FK DDL from `openma_core::schema`.
//!
//! Modularized cleanly across focused sub-modules:
//! - `dialects`: `SqlxSqliteStorage` / `SqlxPostgresStorage` / `SqlxMysqlStorage` & dialect helpers
//! - `cas`: 6-CAS lock-free thread/lease mutations, compaction cutover, archive watermark & GC
//! - `threads`: EventLog queries, cross-thread watermark deltas, thread listings & dormant freeze
//! - `catalog`: Agents, Sessions, Bonds, Ephemeral KV, Vaults, Credentials & Usage metering
//! - `resources`: Skills, Content-Addressed Files, Memory Stores & Versioned Memory CAS/Redaction

#![allow(dead_code, unused_imports)]

#[macro_use]
mod cas;
#[macro_use]
mod catalog;
mod dialects;
#[macro_use]
mod resources;
#[macro_use]
mod threads;

#[cfg(feature = "db-mysql")]
pub use dialects::SqlxMysqlStorage;
#[cfg(feature = "db-postgres")]
pub use dialects::SqlxPostgresStorage;
#[cfg(feature = "db-sqlite")]
pub use dialects::SqlxSqliteStorage;

use async_trait::async_trait;
use openma_core::pomdp::{decode_stored_event_payload, encode_stored_event_payload};
use openma_core::protocol::{
    AgentRecord, AgentVersionRecord, BondRecord, CredentialRecord, FileRecord, MemoryRecord,
    MemoryStoreRecord, MemoryVersionRecord, SessionEventRecord, SessionRecord, SessionThreadHead,
    SessionThreadLease, SessionWatermarkVector, SkillRecord, SkillVersionRecord, UsageEventRecord,
    VaultRecord,
};
use openma_core::schema::SqlDialect;
use sqlx::Row;

use crate::cas_sql::{CasStatementKind, render_cas_sql};
use crate::{NewEventInput, StorageError, StoragePort, ThreadHeadPatch, ThreadKey};
use dialects::{
    SqlxDbMarker, ensure_thread_sql, get_opt_text, get_text, map_db_err, p, upsert_bond_sql,
    upsert_credential_sql, upsert_kv_sql,
};

macro_rules! impl_sqlx_storage {
    ($struct_name:ident, $dialect:expr) => {
        impl_sqlx_cas_methods!($struct_name, $dialect);
        impl_sqlx_thread_query_methods!($struct_name, $dialect);
        impl_sqlx_catalog_methods!($struct_name, $dialect);
        impl_sqlx_resource_methods!($struct_name, $dialect);

        #[async_trait]
        impl StoragePort for $struct_name {
            async fn ensure_thread(
                &self,
                key: &ThreadKey,
                now_ms: i64,
            ) -> Result<SessionThreadHead, StorageError> {
                self.cas_ensure_thread(key, now_ms).await
            }

            async fn acquire_lease(
                &self,
                key: &ThreadKey,
                expected_epoch: u64,
                owner_id: &str,
                now_ms: i64,
                ttl_ms: i64,
            ) -> Result<SessionThreadLease, StorageError> {
                self.cas_acquire_lease(key, expected_epoch, owner_id, now_ms, ttl_ms).await
            }

            async fn renew_lease(
                &self,
                key: &ThreadKey,
                epoch: u64,
                owner_id: &str,
                now_ms: i64,
                ttl_ms: i64,
            ) -> Result<SessionThreadLease, StorageError> {
                self.cas_renew_lease(key, epoch, owner_id, now_ms, ttl_ms).await
            }

            async fn release_lease(
                &self,
                key: &ThreadKey,
                epoch: u64,
                owner_id: &str,
                now_ms: i64,
            ) -> Result<bool, StorageError> {
                self.cas_release_lease(key, epoch, owner_id, now_ms).await
            }

            async fn append_user_events(
                &self,
                key: &ThreadKey,
                expected_applied_seq: u64,
                events: &[NewEventInput],
                now_ms: i64,
            ) -> Result<(SessionThreadHead, Vec<SessionEventRecord>), StorageError> {
                self.cas_append_user_events(key, expected_applied_seq, events, now_ms).await
            }

            async fn commit_runner_events(
                &self,
                key: &ThreadKey,
                owner_id: &str,
                epoch: u64,
                events: &[NewEventInput],
                patch: &ThreadHeadPatch,
            ) -> Result<(SessionThreadHead, Vec<SessionEventRecord>), StorageError> {
                self.cas_commit_runner_events(key, owner_id, epoch, events, patch).await
            }

            async fn settle_thread(
                &self,
                key: &ThreadKey,
                owner_id: &str,
                epoch: u64,
                expected_applied_seq: u64,
                consumed_input_seq: u64,
                now_ms: i64,
            ) -> Result<SessionThreadHead, StorageError> {
                self.cas_settle_thread(key, owner_id, epoch, expected_applied_seq, consumed_input_seq, now_ms).await
            }

            async fn park_thread_for_calls(
                &self,
                key: &ThreadKey,
                owner_id: &str,
                epoch: u64,
                expected_applied_seq: u64,
                consumed_input_seq: u64,
                open_calls_count: u64,
                now_ms: i64,
            ) -> Result<SessionThreadHead, StorageError> {
                self.cas_park_thread_for_calls(key, owner_id, epoch, expected_applied_seq, consumed_input_seq, open_calls_count, now_ms).await
            }

            async fn list_thread_events(
                &self,
                key: &ThreadKey,
                after_seq: u64,
            ) -> Result<Vec<SessionEventRecord>, StorageError> {
                self.q_list_thread_events(key, after_seq).await
            }

            async fn list_session_delta(
                &self,
                workspace_id: &str,
                session_id: &str,
                watermarks: &SessionWatermarkVector,
            ) -> Result<Vec<SessionEventRecord>, StorageError> {
                self.q_list_session_delta(workspace_id, session_id, watermarks).await
            }

            async fn read_head(&self, key: &ThreadKey) -> Result<SessionThreadHead, StorageError> {
                self.q_read_head(key).await
            }

            async fn list_session_threads(
                &self,
                workspace_id: &str,
                session_id: &str,
            ) -> Result<Vec<SessionThreadHead>, StorageError> {
                self.q_list_session_threads(workspace_id, session_id).await
            }

            async fn archive_thread(
                &self,
                key: &ThreadKey,
                now_ms: i64,
            ) -> Result<SessionThreadHead, StorageError> {
                self.q_archive_thread(key, now_ms).await
            }

            async fn list_dormant_freeze_candidates(
                &self,
                idle_before_ms: i64,
                limit: usize,
            ) -> Result<Vec<(ThreadKey, SessionThreadHead)>, StorageError> {
                self.q_list_dormant_freeze_candidates(idle_before_ms, limit).await
            }

            async fn list_ready_threads(
                &self,
                now_ms: i64,
                limit: usize,
            ) -> Result<Vec<(ThreadKey, SessionThreadHead, u64)>, StorageError> {
                self.q_list_ready_threads(now_ms, limit).await
            }

            async fn create_agent(&self, agent: AgentRecord) -> Result<AgentRecord, StorageError> {
                self.c_create_agent(agent).await
            }

            async fn get_agent(
                &self,
                workspace_id: &str,
                agent_id: &str,
            ) -> Result<Option<AgentRecord>, StorageError> {
                self.c_get_agent(workspace_id, agent_id).await
            }

            async fn list_agents(
                &self,
                workspace_id: &str,
            ) -> Result<Vec<AgentRecord>, StorageError> {
                self.c_list_agents(workspace_id).await
            }

            async fn update_agent(
                &self,
                workspace_id: &str,
                agent_id: &str,
                name: Option<&str>,
                provider: Option<&str>,
                model: Option<&str>,
                harness: Option<&str>,
                spec: Option<serde_json::Value>,
                now_ms: i64,
            ) -> Result<Option<AgentRecord>, StorageError> {
                self.c_update_agent(workspace_id, agent_id, name, provider, model, harness, spec, now_ms).await
            }

            async fn list_agent_versions(
                &self,
                workspace_id: &str,
                agent_id: &str,
            ) -> Result<Vec<AgentVersionRecord>, StorageError> {
                self.c_list_agent_versions(workspace_id, agent_id).await
            }

            async fn archive_agent(
                &self,
                workspace_id: &str,
                agent_id: &str,
                now_ms: i64,
            ) -> Result<Option<AgentRecord>, StorageError> {
                self.c_archive_agent(workspace_id, agent_id, now_ms).await
            }

            async fn create_session(
                &self,
                session: SessionRecord,
            ) -> Result<SessionRecord, StorageError> {
                self.c_create_session(session).await
            }

            async fn get_session(
                &self,
                workspace_id: &str,
                session_id: &str,
            ) -> Result<Option<SessionRecord>, StorageError> {
                self.c_get_session(workspace_id, session_id).await
            }

            async fn list_sessions(
                &self,
                workspace_id: &str,
            ) -> Result<Vec<SessionRecord>, StorageError> {
                self.c_list_sessions(workspace_id).await
            }

            async fn update_session(
                &self,
                workspace_id: &str,
                session_id: &str,
                config: serde_json::Value,
                now_ms: i64,
            ) -> Result<Option<SessionRecord>, StorageError> {
                self.c_update_session(workspace_id, session_id, config, now_ms).await
            }

            async fn archive_session(
                &self,
                workspace_id: &str,
                session_id: &str,
                now_ms: i64,
            ) -> Result<Option<SessionRecord>, StorageError> {
                self.c_archive_session(workspace_id, session_id, now_ms).await
            }

            async fn delete_session(
                &self,
                workspace_id: &str,
                session_id: &str,
            ) -> Result<bool, StorageError> {
                self.c_delete_session(workspace_id, session_id).await
            }

            async fn upsert_bond(&self, bond: BondRecord) -> Result<BondRecord, StorageError> {
                self.c_upsert_bond(bond).await
            }

            async fn get_bond(
                &self,
                workspace_id: &str,
                bond_id: &str,
            ) -> Result<Option<BondRecord>, StorageError> {
                self.c_get_bond(workspace_id, bond_id).await
            }

            async fn list_bonds(&self, workspace_id: &str) -> Result<Vec<BondRecord>, StorageError> {
                self.c_list_bonds(workspace_id).await
            }

            async fn delete_bond(
                &self,
                workspace_id: &str,
                bond_id: &str,
            ) -> Result<bool, StorageError> {
                self.c_delete_bond(workspace_id, bond_id).await
            }

            async fn commit_compaction_cutover(
                &self,
                key: &ThreadKey,
                owner_id: &str,
                epoch: u64,
                expected_applied_seq: u64,
                expected_base_seq: u64,
                next_base_seq: u64,
                compaction_event: &NewEventInput,
                now_ms: i64,
            ) -> Result<(SessionThreadHead, SessionEventRecord), StorageError> {
                self.cas_commit_compaction_cutover(key, owner_id, epoch, expected_applied_seq, expected_base_seq, next_base_seq, compaction_event, now_ms).await
            }

            async fn commit_archive_watermark(
                &self,
                key: &ThreadKey,
                expected_archived_seq: u64,
                next_archived_seq: u64,
                manifest_key: &str,
                allow_dormant_freeze: bool,
                now_ms: i64,
            ) -> Result<SessionThreadHead, StorageError> {
                self.cas_commit_archive_watermark(key, expected_archived_seq, next_archived_seq, manifest_key, allow_dormant_freeze, now_ms).await
            }

            async fn gc_archived_events(&self, key: &ThreadKey) -> Result<u64, StorageError> {
                self.cas_gc_archived_events(key).await
            }

            async fn put_kv(
                &self,
                namespace: &str,
                entry_key: &str,
                value: &serde_json::Value,
                expires_at_ms: i64,
            ) -> Result<(), StorageError> {
                self.c_put_kv(namespace, entry_key, value, expires_at_ms).await
            }

            async fn get_kv(
                &self,
                namespace: &str,
                entry_key: &str,
                now_ms: i64,
            ) -> Result<Option<serde_json::Value>, StorageError> {
                self.c_get_kv(namespace, entry_key, now_ms).await
            }

            async fn delete_kv(
                &self,
                namespace: &str,
                entry_key: &str,
            ) -> Result<(), StorageError> {
                self.c_delete_kv(namespace, entry_key).await
            }

            async fn create_vault(&self, vault: VaultRecord) -> Result<VaultRecord, StorageError> {
                self.c_create_vault(vault).await
            }

            async fn get_vault(
                &self,
                workspace_id: &str,
                vault_id: &str,
            ) -> Result<Option<VaultRecord>, StorageError> {
                self.c_get_vault(workspace_id, vault_id).await
            }

            async fn list_vaults(&self, workspace_id: &str) -> Result<Vec<VaultRecord>, StorageError> {
                self.c_list_vaults(workspace_id).await
            }

            async fn update_vault(
                &self,
                workspace_id: &str,
                vault_id: &str,
                name: &str,
                now_ms: i64,
            ) -> Result<Option<VaultRecord>, StorageError> {
                self.c_update_vault(workspace_id, vault_id, name, now_ms).await
            }

            async fn delete_vault(
                &self,
                workspace_id: &str,
                vault_id: &str,
            ) -> Result<bool, StorageError> {
                self.c_delete_vault(workspace_id, vault_id).await
            }

            async fn upsert_credential(
                &self,
                credential: CredentialRecord,
            ) -> Result<CredentialRecord, StorageError> {
                self.c_upsert_credential(credential).await
            }

            async fn get_credential(
                &self,
                workspace_id: &str,
                vault_id: &str,
                credential_id: &str,
            ) -> Result<Option<CredentialRecord>, StorageError> {
                self.c_get_credential(workspace_id, vault_id, credential_id).await
            }

            async fn list_credentials(
                &self,
                workspace_id: &str,
                vault_id: &str,
            ) -> Result<Vec<CredentialRecord>, StorageError> {
                self.c_list_credentials(workspace_id, vault_id).await
            }

            async fn delete_credential(
                &self,
                workspace_id: &str,
                vault_id: &str,
                credential_id: &str,
            ) -> Result<bool, StorageError> {
                self.c_delete_credential(workspace_id, vault_id, credential_id).await
            }

            async fn upsert_skill_version(
                &self,
                workspace_id: &str,
                skill_id: &str,
                name: &str,
                blob_key: &str,
                sha256: &str,
                now_ms: i64,
            ) -> Result<(SkillRecord, SkillVersionRecord), StorageError> {
                self.r_upsert_skill_version(workspace_id, skill_id, name, blob_key, sha256, now_ms).await
            }

            async fn get_skill(
                &self,
                workspace_id: &str,
                skill_id: &str,
            ) -> Result<Option<SkillRecord>, StorageError> {
                self.r_get_skill(workspace_id, skill_id).await
            }

            async fn list_skills(&self, workspace_id: &str) -> Result<Vec<SkillRecord>, StorageError> {
                self.r_list_skills(workspace_id).await
            }

            async fn delete_skill(
                &self,
                workspace_id: &str,
                skill_id: &str,
            ) -> Result<bool, StorageError> {
                self.r_delete_skill(workspace_id, skill_id).await
            }

            async fn list_skill_versions(
                &self,
                workspace_id: &str,
                skill_id: &str,
            ) -> Result<Vec<SkillVersionRecord>, StorageError> {
                self.r_list_skill_versions(workspace_id, skill_id).await
            }

            async fn get_skill_version(
                &self,
                workspace_id: &str,
                skill_id: &str,
                version: u64,
            ) -> Result<Option<SkillVersionRecord>, StorageError> {
                self.r_get_skill_version(workspace_id, skill_id, version).await
            }

            async fn delete_skill_version(
                &self,
                workspace_id: &str,
                skill_id: &str,
                version: u64,
            ) -> Result<bool, StorageError> {
                self.r_delete_skill_version(workspace_id, skill_id, version).await
            }

            async fn create_file(&self, file: FileRecord) -> Result<FileRecord, StorageError> {
                self.r_create_file(file).await
            }

            async fn get_file(
                &self,
                workspace_id: &str,
                file_id: &str,
            ) -> Result<Option<FileRecord>, StorageError> {
                self.r_get_file(workspace_id, file_id).await
            }

            async fn list_files(&self, workspace_id: &str) -> Result<Vec<FileRecord>, StorageError> {
                self.r_list_files(workspace_id).await
            }

            async fn delete_file(
                &self,
                workspace_id: &str,
                file_id: &str,
            ) -> Result<bool, StorageError> {
                self.r_delete_file(workspace_id, file_id).await
            }

            async fn create_memory_store(
                &self,
                store: MemoryStoreRecord,
            ) -> Result<MemoryStoreRecord, StorageError> {
                self.r_create_memory_store(store).await
            }

            async fn get_memory_store(
                &self,
                workspace_id: &str,
                store_id: &str,
            ) -> Result<Option<MemoryStoreRecord>, StorageError> {
                self.r_get_memory_store(workspace_id, store_id).await
            }

            async fn list_memory_stores(
                &self,
                workspace_id: &str,
            ) -> Result<Vec<MemoryStoreRecord>, StorageError> {
                self.r_list_memory_stores(workspace_id).await
            }

            async fn update_memory_store(
                &self,
                workspace_id: &str,
                store_id: &str,
                name: Option<&str>,
                description: Option<Option<&str>>,
                now_ms: i64,
            ) -> Result<Option<MemoryStoreRecord>, StorageError> {
                self.r_update_memory_store(workspace_id, store_id, name, description, now_ms).await
            }

            async fn delete_memory_store(
                &self,
                workspace_id: &str,
                store_id: &str,
            ) -> Result<bool, StorageError> {
                self.r_delete_memory_store(workspace_id, store_id).await
            }

            async fn write_memory_cas(
                &self,
                workspace_id: &str,
                store_id: &str,
                memory_id: &str,
                path: &str,
                expected_version: Option<u64>,
                version_id: &str,
                inline_content: &str,
                content_sha256: &str,
                now_ms: i64,
            ) -> Result<(MemoryRecord, MemoryVersionRecord), StorageError> {
                self.r_write_memory_cas(workspace_id, store_id, memory_id, path, expected_version, version_id, inline_content, content_sha256, now_ms).await
            }

            async fn get_memory_by_path(
                &self,
                workspace_id: &str,
                store_id: &str,
                path: &str,
            ) -> Result<Option<(MemoryRecord, Option<MemoryVersionRecord>)>, StorageError> {
                self.r_get_memory_by_path(workspace_id, store_id, path).await
            }

            async fn get_memory_by_id(
                &self,
                workspace_id: &str,
                store_id: &str,
                memory_id: &str,
            ) -> Result<Option<(MemoryRecord, Option<MemoryVersionRecord>)>, StorageError> {
                self.r_get_memory_by_id(workspace_id, store_id, memory_id).await
            }

            async fn delete_memory(
                &self,
                workspace_id: &str,
                store_id: &str,
                memory_id: &str,
            ) -> Result<bool, StorageError> {
                self.r_delete_memory(workspace_id, store_id, memory_id).await
            }

            async fn list_memories(
                &self,
                workspace_id: &str,
                store_id: &str,
            ) -> Result<Vec<MemoryRecord>, StorageError> {
                self.r_list_memories(workspace_id, store_id).await
            }

            async fn list_memory_versions(
                &self,
                workspace_id: &str,
                store_id: &str,
                memory_id: &str,
            ) -> Result<Vec<MemoryVersionRecord>, StorageError> {
                self.r_list_memory_versions(workspace_id, store_id, memory_id).await
            }

            async fn redact_memory_version(
                &self,
                workspace_id: &str,
                store_id: &str,
                version_id: &str,
                now_ms: i64,
            ) -> Result<Option<MemoryVersionRecord>, StorageError> {
                self.r_redact_memory_version(workspace_id, store_id, version_id, now_ms).await
            }

            async fn record_usage_event(
                &self,
                event: UsageEventRecord,
            ) -> Result<UsageEventRecord, StorageError> {
                self.c_record_usage_event(event).await
            }

            async fn list_usage_events(
                &self,
                workspace_id: &str,
                session_id: Option<&str>,
            ) -> Result<Vec<UsageEventRecord>, StorageError> {
                self.c_list_usage_events(workspace_id, session_id).await
            }
        }
    };
}

#[cfg(feature = "db-sqlite")]
impl_sqlx_storage!(SqlxSqliteStorage, SqlDialect::Sqlite);
#[cfg(feature = "db-postgres")]
impl_sqlx_storage!(SqlxPostgresStorage, SqlDialect::Postgres);
#[cfg(feature = "db-mysql")]
impl_sqlx_storage!(SqlxMysqlStorage, SqlDialect::Mysql);

#[cfg(all(test, feature = "db-sqlite"))]
mod tests {
    use super::*;

    #[tokio::test]
    async fn sqlite_connect_auto_creates_missing_parent_directories_and_migrates() {
        let dir = std::env::temp_dir().join(format!(
            "openma_sqlite_autocreate_{}_{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let db_path = dir.join("nested").join(".openma").join("openma.db");
        let url = format!("sqlite://{}", db_path.display());
        let store = SqlxSqliteStorage::connect(&url).await.expect("auto-create sqlite db");
        assert!(db_path.exists(), "expected sqlite file to be created at {}", db_path.display());
        let head = store
            .ensure_thread(&ThreadKey::new("ws_auto", "sess_auto", "main"), 1000)
            .await
            .expect("ensure_thread on newly created db");
        assert_eq!(head.applied_seq, 0);
        drop(store);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
