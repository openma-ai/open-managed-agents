//! Storage Port, 6 Standard SQL CAS Primitives (PG / MySQL / SQLite / D1),
//! real `sqlx` SQLite/PostgreSQL/MySQL backends, D1 `db.batch()` statement builder,
//! deterministic In-Memory Differential Oracle, and unified Storage Conformance TCK.

#![forbid(unsafe_code)]

pub mod blob;
pub mod cas_sql;
pub mod d1;
pub mod memory;
pub mod prefetch;
#[cfg(feature = "sqlx-backend")]
pub mod sqlx_store;
pub mod tck;
pub mod tiering;

pub use blob::{BlobMeta, BlobStorePort, InMemoryBlobStore, slice_blob_range, validate_blob_key};
#[cfg(not(target_arch = "wasm32"))]
pub use blob::LocalFsBlobStore;
pub use tiering::{
    EventLogTieringService, HydratedInferenceWindow, ImmutableManifestCache, OffloadOutcome,
    TieredReadOutcome,
};

/// Returns `true` iff inline Zstd compression (`zst1:<base64>`) is enabled for
/// `session_events.payload_json` TEXT cells (default `true`; `OPENMA_INLINE_PAYLOAD_ZSTD=0` disables).
pub fn inline_payload_zstd_enabled() -> bool {
    match std::env::var("OPENMA_INLINE_PAYLOAD_ZSTD") {
        Ok(raw) => {
            let norm = raw.trim().to_ascii_lowercase();
            !matches!(norm.as_str(), "0" | "false" | "no" | "off" | "disabled")
        }
        Err(_) => true,
    }
}

use async_trait::async_trait;
use openma_core::protocol::{
    AgentRecord, AgentVersionRecord, BondRecord, CredentialRecord, FileRecord, MemoryRecord,
    MemoryStoreRecord, MemoryVersionRecord, SessionEventRecord, SessionRecord, SessionThreadHead,
    SessionThreadLease, SessionWatermarkVector, SkillRecord, SkillVersionRecord, UsageEventRecord,
    VaultRecord,
};
use thiserror::Error;

#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum StorageError {
    #[error("CAS conflict on {entity}: {detail}")]
    CasConflict { entity: &'static str, detail: String },
    #[error("lease fence rejected (expected epoch {expected_epoch})")]
    LeaseFenceRejected { expected_epoch: u64 },
    #[error("not found: {0}")]
    NotFound(String),
    #[error("duplicate key: {0}")]
    Duplicate(String),
    #[error("storage backend error: {0}")]
    Backend(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadKey {
    pub workspace_id: String,
    pub session_id: String,
    pub thread_id: String,
}

impl ThreadKey {
    pub fn new(
        workspace_id: impl Into<String>,
        session_id: impl Into<String>,
        thread_id: impl Into<String>,
    ) -> Self {
        Self {
            workspace_id: workspace_id.into(),
            session_id: session_id.into(),
            thread_id: thread_id.into(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewEventInput {
    pub event_id: String,
    pub event_type: String,
    pub dedupe_key: Option<String>,
    pub payload: serde_json::Value,
    pub is_user_input: bool,
    pub created_at_ms: i64,
}

impl NewEventInput {
    /// Returns `true` for isomorphic external call result/confirmation events that close
    /// an open external call (`mcp_call`, `custom_tool`, `server_tool`, `tool_confirmation`,
    /// or durable `code_mode` yielded step).
    pub fn closes_open_call(&self) -> bool {
        matches!(
            self.event_type.as_str(),
            "user.mcp_tool_result"
                | "user.env_tool_result"
                | "user.custom_tool_result"
                | "user.tool_confirmation"
                | "user.server_tool_result"
                | "user.code_step_result"
        )
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ThreadHeadPatch {
    pub expected_applied_seq: u64,
    pub next_settled_seq: Option<u64>,
    pub next_calls_settled_seq: Option<u64>,
    pub next_consumed_input_seq: Option<u64>,
    pub next_phase: String,
    pub next_ready_kind: String,
    pub next_wake_at_ms: Option<i64>,
    pub next_open_calls_count: u64,
    pub next_active_turn_id: Option<String>,
    pub now_ms: i64,
}

/// Unified Storage Port — ZERO optional `?` methods; every backend (PostgreSQL, MySQL,
/// SQLite, Cloudflare D1 / SessionDO SQLite, and InMemory oracle) implements identical
/// 6-CAS lock-free semantics and `(created_at_ms, id)` resource ordering (never physical `pk`).
#[async_trait]
pub trait StoragePort: Send + Sync {
    async fn ensure_thread(
        &self,
        key: &ThreadKey,
        now_ms: i64,
    ) -> Result<SessionThreadHead, StorageError>;

    /// CAS #1: Atomic lease acquisition bumping monotonic `epoch`.
    async fn acquire_lease(
        &self,
        key: &ThreadKey,
        expected_epoch: u64,
        owner_id: &str,
        now_ms: i64,
        ttl_ms: i64,
    ) -> Result<SessionThreadLease, StorageError>;

    /// CAS #2: Atomic lease heartbeat renewal gated on `(owner_id, epoch)`.
    async fn renew_lease(
        &self,
        key: &ThreadKey,
        epoch: u64,
        owner_id: &str,
        now_ms: i64,
        ttl_ms: i64,
    ) -> Result<SessionThreadLease, StorageError>;

    /// Pre-commit fenced lease release gated strictly on `(owner_id, epoch)` (preserves monotonic `epoch`).
    async fn release_lease(
        &self,
        key: &ThreadKey,
        epoch: u64,
        owner_id: &str,
        now_ms: i64,
    ) -> Result<bool, StorageError>;

    /// CAS #3: User event append + atomic `applied_seq` / `last_input_seq` / wakeup update.
    async fn append_user_events(
        &self,
        key: &ThreadKey,
        expected_applied_seq: u64,
        events: &[NewEventInput],
        now_ms: i64,
    ) -> Result<(SessionThreadHead, Vec<SessionEventRecord>), StorageError>;

    /// CAS #4: Epoch-fenced runner event commit + atomic thread head advance.
    async fn commit_runner_events(
        &self,
        key: &ThreadKey,
        owner_id: &str,
        epoch: u64,
        events: &[NewEventInput],
        patch: &ThreadHeadPatch,
    ) -> Result<(SessionThreadHead, Vec<SessionEventRecord>), StorageError>;

    /// CAS #5: Epoch-fenced turn settle preserving immediate wakeup if `last_input_seq > consumed_input_seq`.
    async fn settle_thread(
        &self,
        key: &ThreadKey,
        owner_id: &str,
        epoch: u64,
        expected_applied_seq: u64,
        consumed_input_seq: u64,
        now_ms: i64,
    ) -> Result<SessionThreadHead, StorageError>;

    /// CAS #6: Epoch-fenced cold hibernation (`RequiresAction`) releasing lease & RAM while
    /// awaiting isomorphic external tool results (`mcp_call` / `custom_tool` / `server_tool` /
    /// durable `code_mode` step). Fails with `CasConflict` if an event arrived concurrently.
    #[allow(clippy::too_many_arguments)]
    async fn park_thread_for_calls(
        &self,
        key: &ThreadKey,
        owner_id: &str,
        epoch: u64,
        expected_applied_seq: u64,
        consumed_input_seq: u64,
        open_calls_count: u64,
        now_ms: i64,
    ) -> Result<SessionThreadHead, StorageError>;

    /// Gap-free single-thread event read (`thread_seq > after_seq`).
    async fn list_thread_events(
        &self,
        key: &ThreadKey,
        after_seq: u64,
    ) -> Result<Vec<SessionEventRecord>, StorageError>;

    /// Cross-thread delta read using per-thread watermark vector (never physical `pk`).
    async fn list_session_delta(
        &self,
        workspace_id: &str,
        session_id: &str,
        watermarks: &SessionWatermarkVector,
    ) -> Result<Vec<SessionEventRecord>, StorageError>;

    /// Read scalar watermark head for `session_threads`.
    async fn read_head(&self, key: &ThreadKey) -> Result<SessionThreadHead, StorageError>;

    /// List all `session_threads` head rows belonging to a session ordered deterministically by `thread_id`.
    async fn list_session_threads(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<Vec<SessionThreadHead>, StorageError>;

    /// Soft-archives a settled child thread (`phase = 'archived'`, `INV-S15`).
    /// Idempotent if already archived; returns `CasConflict` if `phase == 'running'` or `open_calls_count > 0`.
    async fn archive_thread(
        &self,
        key: &ThreadKey,
        now_ms: i64,
    ) -> Result<SessionThreadHead, StorageError>;

    /// Poll quiescent idle threads eligible for Dormant Full Cold Freeze
    /// (`phase = 'idle' AND open_calls_count = 0 AND applied_seq > archived_seq AND settled_seq = applied_seq AND updated_at_ms <= idle_before_ms`).
    async fn list_dormant_freeze_candidates(
        &self,
        idle_before_ms: i64,
        limit: usize,
    ) -> Result<Vec<(ThreadKey, SessionThreadHead)>, StorageError>;

    /// Poll candidate ready threads (`ready_kind != 'none' AND wake_at_ms <= now_ms`)
    /// paired with their current lease `epoch` for lock-free CAS #1 acquisition.
    async fn list_ready_threads(
        &self,
        now_ms: i64,
        limit: usize,
    ) -> Result<Vec<(ThreadKey, SessionThreadHead, u64)>, StorageError>;

    // --- Pure Kernel Core Resource CRUD (ordered by `(created_at_ms, id)`, NEVER `pk`) ---

    async fn create_agent(&self, agent: AgentRecord) -> Result<AgentRecord, StorageError>;
    async fn get_agent(
        &self,
        workspace_id: &str,
        agent_id: &str,
    ) -> Result<Option<AgentRecord>, StorageError>;
    async fn list_agents(&self, workspace_id: &str) -> Result<Vec<AgentRecord>, StorageError>;
    #[allow(clippy::too_many_arguments)]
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
    ) -> Result<Option<AgentRecord>, StorageError>;
    async fn list_agent_versions(
        &self,
        workspace_id: &str,
        agent_id: &str,
    ) -> Result<Vec<AgentVersionRecord>, StorageError>;
    async fn archive_agent(
        &self,
        workspace_id: &str,
        agent_id: &str,
        now_ms: i64,
    ) -> Result<Option<AgentRecord>, StorageError>;

    async fn create_session(&self, session: SessionRecord) -> Result<SessionRecord, StorageError>;
    async fn get_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<Option<SessionRecord>, StorageError>;
    async fn list_sessions(&self, workspace_id: &str) -> Result<Vec<SessionRecord>, StorageError>;
    async fn update_session(
        &self,
        workspace_id: &str,
        session_id: &str,
        config: serde_json::Value,
        now_ms: i64,
    ) -> Result<Option<SessionRecord>, StorageError>;
    async fn archive_session(
        &self,
        workspace_id: &str,
        session_id: &str,
        now_ms: i64,
    ) -> Result<Option<SessionRecord>, StorageError>;
    async fn delete_session(
        &self,
        workspace_id: &str,
        session_id: &str,
    ) -> Result<bool, StorageError>;

    async fn upsert_bond(&self, bond: BondRecord) -> Result<BondRecord, StorageError>;
    async fn get_bond(
        &self,
        workspace_id: &str,
        bond_id: &str,
    ) -> Result<Option<BondRecord>, StorageError>;
    async fn list_bonds(&self, workspace_id: &str) -> Result<Vec<BondRecord>, StorageError>;
    async fn delete_bond(
        &self,
        workspace_id: &str,
        bond_id: &str,
    ) -> Result<bool, StorageError>;

    /// Atomic epoch-fenced compaction cutover (`INV-S11`): appends `session.compaction` and
    /// monotonically advances `base_seq` iff `base_seq == expected_base_seq`, `open_calls_count == 0`,
    /// and `next_base_seq <= min(settled_seq, calls_settled_seq)`.
    #[allow(clippy::too_many_arguments)]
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
    ) -> Result<(SessionThreadHead, SessionEventRecord), StorageError>;

    /// Atomic cold-tiering watermark CAS (`INV-S14`): monotonically advances
    /// `(archived_seq, archive_manifest_key)` after durable object upload.
    /// When `allow_dormant_freeze == false` (active session), enforces `next_archived_seq <= base_seq`.
    /// When `allow_dormant_freeze == true` (quiescent idle session), permits `next_archived_seq == applied_seq`.
    #[allow(clippy::too_many_arguments)]
    async fn commit_archive_watermark(
        &self,
        key: &ThreadKey,
        expected_archived_seq: u64,
        next_archived_seq: u64,
        manifest_key: &str,
        allow_dormant_freeze: bool,
        now_ms: i64,
    ) -> Result<SessionThreadHead, StorageError>;

    /// Physical hot-table GC (`INV_ELT_NEVER_DELETE_UNARCHIVED`): deletes ONLY `session_events`
    /// rows strictly `<= session_threads.archived_seq`, returning the number of deleted rows.
    async fn gc_archived_events(&self, key: &ThreadKey) -> Result<u64, StorageError>;

    /// Generic TTL key-value storage on kernel table #15 (`kv_entries`) — used by
    /// `CompactionMode::HybridAsync` to persist epoch-pinned `CompactionDraft`s with zero new tables.
    async fn put_kv(
        &self,
        namespace: &str,
        entry_key: &str,
        value: &serde_json::Value,
        expires_at_ms: i64,
    ) -> Result<(), StorageError>;

    async fn get_kv(
        &self,
        namespace: &str,
        entry_key: &str,
        now_ms: i64,
    ) -> Result<Option<serde_json::Value>, StorageError>;

    async fn delete_kv(&self, namespace: &str, entry_key: &str) -> Result<(), StorageError>;

    // --- Pure Kernel Tables #7 & #8 (`vaults` & `credentials`, ciphertext-only at rest) ---

    async fn create_vault(&self, vault: VaultRecord) -> Result<VaultRecord, StorageError>;
    async fn get_vault(
        &self,
        workspace_id: &str,
        vault_id: &str,
    ) -> Result<Option<VaultRecord>, StorageError>;
    async fn list_vaults(&self, workspace_id: &str) -> Result<Vec<VaultRecord>, StorageError>;
    async fn update_vault(
        &self,
        workspace_id: &str,
        vault_id: &str,
        name: &str,
        now_ms: i64,
    ) -> Result<Option<VaultRecord>, StorageError>;
    async fn delete_vault(
        &self,
        workspace_id: &str,
        vault_id: &str,
    ) -> Result<bool, StorageError>;

    async fn upsert_credential(
        &self,
        credential: CredentialRecord,
    ) -> Result<CredentialRecord, StorageError>;
    async fn get_credential(
        &self,
        workspace_id: &str,
        vault_id: &str,
        credential_id: &str,
    ) -> Result<Option<CredentialRecord>, StorageError>;
    async fn list_credentials(
        &self,
        workspace_id: &str,
        vault_id: &str,
    ) -> Result<Vec<CredentialRecord>, StorageError>;
    async fn delete_credential(
        &self,
        workspace_id: &str,
        vault_id: &str,
        credential_id: &str,
    ) -> Result<bool, StorageError>;

    // --- Pure Kernel Tables #9-#10 (`skills`, `skill_versions`) ---

    #[allow(clippy::too_many_arguments)]
    async fn upsert_skill_version(
        &self,
        workspace_id: &str,
        skill_id: &str,
        name: &str,
        blob_key: &str,
        sha256: &str,
        now_ms: i64,
    ) -> Result<(SkillRecord, SkillVersionRecord), StorageError>;
    async fn get_skill(
        &self,
        workspace_id: &str,
        skill_id: &str,
    ) -> Result<Option<SkillRecord>, StorageError>;
    async fn list_skills(&self, workspace_id: &str) -> Result<Vec<SkillRecord>, StorageError>;
    async fn delete_skill(
        &self,
        workspace_id: &str,
        skill_id: &str,
    ) -> Result<bool, StorageError>;
    async fn list_skill_versions(
        &self,
        workspace_id: &str,
        skill_id: &str,
    ) -> Result<Vec<SkillVersionRecord>, StorageError>;
    async fn get_skill_version(
        &self,
        workspace_id: &str,
        skill_id: &str,
        version: u64,
    ) -> Result<Option<SkillVersionRecord>, StorageError>;
    async fn delete_skill_version(
        &self,
        workspace_id: &str,
        skill_id: &str,
        version: u64,
    ) -> Result<bool, StorageError>;

    // --- Pure Kernel Table #11 (`files`) ---

    async fn create_file(&self, file: FileRecord) -> Result<FileRecord, StorageError>;
    async fn get_file(
        &self,
        workspace_id: &str,
        file_id: &str,
    ) -> Result<Option<FileRecord>, StorageError>;
    async fn list_files(&self, workspace_id: &str) -> Result<Vec<FileRecord>, StorageError>;
    async fn delete_file(
        &self,
        workspace_id: &str,
        file_id: &str,
    ) -> Result<bool, StorageError>;

    // --- Pure Kernel Tables #12-#14 (`memory_stores`, `memories`, `memory_versions`, INV-S12) ---

    async fn create_memory_store(
        &self,
        store: MemoryStoreRecord,
    ) -> Result<MemoryStoreRecord, StorageError>;
    async fn get_memory_store(
        &self,
        workspace_id: &str,
        store_id: &str,
    ) -> Result<Option<MemoryStoreRecord>, StorageError>;
    async fn list_memory_stores(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<MemoryStoreRecord>, StorageError>;
    async fn update_memory_store(
        &self,
        workspace_id: &str,
        store_id: &str,
        name: Option<&str>,
        description: Option<Option<&str>>,
        now_ms: i64,
    ) -> Result<Option<MemoryStoreRecord>, StorageError>;
    async fn delete_memory_store(
        &self,
        workspace_id: &str,
        store_id: &str,
    ) -> Result<bool, StorageError>;

    #[allow(clippy::too_many_arguments)]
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
    ) -> Result<(MemoryRecord, MemoryVersionRecord), StorageError>;

    async fn get_memory_by_path(
        &self,
        workspace_id: &str,
        store_id: &str,
        path: &str,
    ) -> Result<Option<(MemoryRecord, Option<MemoryVersionRecord>)>, StorageError>;

    async fn get_memory_by_id(
        &self,
        workspace_id: &str,
        store_id: &str,
        memory_id: &str,
    ) -> Result<Option<(MemoryRecord, Option<MemoryVersionRecord>)>, StorageError>;

    async fn delete_memory(
        &self,
        workspace_id: &str,
        store_id: &str,
        memory_id: &str,
    ) -> Result<bool, StorageError>;

    async fn list_memories(
        &self,
        workspace_id: &str,
        store_id: &str,
    ) -> Result<Vec<MemoryRecord>, StorageError>;

    async fn list_memory_versions(
        &self,
        workspace_id: &str,
        store_id: &str,
        memory_id: &str,
    ) -> Result<Vec<MemoryVersionRecord>, StorageError>;

    /// Strictly absorbing GDPR/compliance audit redaction (`INV-S12`): nulls `inline_content`
    /// & `content_sha256` and stamps `redacted_at_ms` once (idempotent if already redacted).
    async fn redact_memory_version(
        &self,
        workspace_id: &str,
        store_id: &str,
        version_id: &str,
        now_ms: i64,
    ) -> Result<Option<MemoryVersionRecord>, StorageError>;

    // --- Pure Kernel Table #16 (`usage_events`) ---

    async fn record_usage_event(
        &self,
        event: UsageEventRecord,
    ) -> Result<UsageEventRecord, StorageError>;
    async fn list_usage_events(
        &self,
        workspace_id: &str,
        session_id: Option<&str>,
    ) -> Result<Vec<UsageEventRecord>, StorageError>;
}
