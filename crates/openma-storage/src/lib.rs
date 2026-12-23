//! Storage Port, 6 Standard SQL CAS Primitives (PG / MySQL / SQLite / D1),
//! and deterministic In-Memory Differential Oracle TCK.

#![forbid(unsafe_code)]

pub mod cas_sql;
pub mod memory;

use openma_core::protocol::{
    SessionEventRecord, SessionThreadHead, SessionThreadLease, SessionWatermarkVector,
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

/// Unified Storage Port — ZERO optional `?` methods; every backend (PG, MySQL, SQLite, D1,
/// SessionDO SQLite, and InMemory oracle) implements the exact same 6 CAS semantics.
pub trait ThreadStoragePort {
    fn ensure_thread(&mut self, key: &ThreadKey, now_ms: i64) -> Result<SessionThreadHead, StorageError>;

    /// CAS #1: Atomic lease acquisition bumping monotonic `epoch`.
    fn acquire_lease(
        &mut self,
        key: &ThreadKey,
        expected_epoch: u64,
        owner_id: &str,
        now_ms: i64,
        ttl_ms: i64,
    ) -> Result<SessionThreadLease, StorageError>;

    /// CAS #2: Atomic lease heartbeat renewal gated on `(owner_id, epoch)`.
    fn renew_lease(
        &mut self,
        key: &ThreadKey,
        epoch: u64,
        owner_id: &str,
        now_ms: i64,
        ttl_ms: i64,
    ) -> Result<SessionThreadLease, StorageError>;

    /// CAS #3: User event append + atomic `applied_seq` / `last_input_seq` / wakeup update.
    fn append_user_events(
        &mut self,
        key: &ThreadKey,
        expected_applied_seq: u64,
        events: &[NewEventInput],
        now_ms: i64,
    ) -> Result<(SessionThreadHead, Vec<SessionEventRecord>), StorageError>;

    /// CAS #4: Epoch-fenced runner event commit + atomic thread head advance.
    fn commit_runner_events(
        &mut self,
        key: &ThreadKey,
        owner_id: &str,
        epoch: u64,
        events: &[NewEventInput],
        patch: &ThreadHeadPatch,
    ) -> Result<(SessionThreadHead, Vec<SessionEventRecord>), StorageError>;

    /// CAS #5: Epoch-fenced turn settle preserving immediate wakeup if `last_input_seq > consumed_input_seq`.
    fn settle_thread(
        &mut self,
        key: &ThreadKey,
        owner_id: &str,
        epoch: u64,
        expected_applied_seq: u64,
        consumed_input_seq: u64,
        now_ms: i64,
    ) -> Result<SessionThreadHead, StorageError>;

    /// Gap-free single-thread event read (`thread_seq > after_seq`).
    fn list_thread_events(
        &self,
        key: &ThreadKey,
        after_seq: u64,
    ) -> Result<Vec<SessionEventRecord>, StorageError>;

    /// Cross-thread delta read using per-thread watermark vector (never physical `pk`).
    fn list_session_delta(
        &self,
        workspace_id: &str,
        session_id: &str,
        watermarks: &SessionWatermarkVector,
    ) -> Result<Vec<SessionEventRecord>, StorageError>;

    /// Rebuild `SessionThreadHead` deterministically from `session_events` alone.
    fn read_head(&self, key: &ThreadKey) -> Result<SessionThreadHead, StorageError>;
}
