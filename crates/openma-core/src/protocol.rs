//! External CMA v2 wire DTOs and gap-free cursor codecs.
//!
//! Cursor iron rules:
//! - Physical surrogate `pk` NEVER appears in any wire cursor or ordering rule.
//! - Single-thread cursor uses contiguous `thread_seq`.
//! - Cross-thread session delta cursor uses per-thread watermark vector `{ [thread_id]: thread_seq }`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Per-thread watermark vector `{ thread_id -> last_seen_thread_seq }` immune to
/// PostgreSQL/MySQL non-transactional auto-increment out-of-order commit visibility holes.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionWatermarkVector {
    pub threads: BTreeMap<String, u64>,
}

impl SessionWatermarkVector {
    pub fn advance(&mut self, thread_id: impl Into<String>, thread_seq: u64) -> Result<(), &'static str> {
        let key = thread_id.into();
        if let Some(&prev) = self.threads.get(&key)
            && thread_seq < prev
        {
            return Err("watermark regression rejected");
        }
        self.threads.insert(key, thread_seq);
        Ok(())
    }

    pub fn seq_for(&self, thread_id: &str) -> u64 {
        self.threads.get(thread_id).copied().unwrap_or(0)
    }
}

/// External event envelope stored in `session_events` and streamed over SSE.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionEventRecord {
    pub workspace_id: String,
    pub session_id: String,
    pub thread_id: String,
    pub thread_seq: u64,
    pub event_id: String,
    pub event_type: String,
    pub dedupe_key: Option<String>,
    pub payload: serde_json::Value,
    pub created_at_ms: i64,
}

/// Zero-JSON fixed-width scalar watermark head row for `session_threads`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionThreadHead {
    pub workspace_id: String,
    pub session_id: String,
    pub thread_id: String,
    pub applied_seq: u64,
    pub base_seq: u64,
    pub settled_seq: u64,
    pub calls_settled_seq: u64,
    pub last_input_seq: u64,
    pub consumed_input_seq: u64,
    pub outcome_seq: u64,
    pub outcome_iteration: u64,
    pub interrupt_seq: u64,
    pub active_turn_id: Option<String>,
    pub phase: String,
    pub ready_kind: String,
    pub wake_at_ms: Option<i64>,
    pub open_calls_count: u64,
    pub updated_at_ms: i64,
}

impl SessionThreadHead {
    pub fn initial(
        workspace_id: impl Into<String>,
        session_id: impl Into<String>,
        thread_id: impl Into<String>,
        now_ms: i64,
    ) -> Self {
        Self {
            workspace_id: workspace_id.into(),
            session_id: session_id.into(),
            thread_id: thread_id.into(),
            applied_seq: 0,
            base_seq: 0,
            settled_seq: 0,
            calls_settled_seq: 0,
            last_input_seq: 0,
            consumed_input_seq: 0,
            outcome_seq: 0,
            outcome_iteration: 0,
            interrupt_seq: 0,
            active_turn_id: None,
            phase: "idle".to_string(),
            ready_kind: "none".to_string(),
            wake_at_ms: None,
            open_calls_count: 0,
            updated_at_ms: now_ms,
        }
    }

    pub fn has_unconsumed_input(&self) -> bool {
        self.last_input_seq > self.consumed_input_seq
    }
}

/// 1:1 thread lease row in `session_thread_leases`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionThreadLease {
    pub workspace_id: String,
    pub session_id: String,
    pub thread_id: String,
    pub epoch: u64,
    pub owner_id: Option<String>,
    pub lease_expires_at_ms: i64,
    pub last_heartbeat_ms: i64,
}
