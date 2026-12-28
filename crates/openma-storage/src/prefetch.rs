//! Out-of-Band `speculative_prefetch` Staging Port, 4-Dialect Private DDL
//! (PostgreSQL / MySQL / SQLite / Cloudflare D1), D1 Batch Builders, and
//! Zero-Syscall Local `InMemoryPrefetchStore` with Live In-Flight Coalescing.
//!
//! Architectural guarantees (Local/Cloud Parity + Local Max Performance):
//! 1. Strictly lives OUTSIDE the 16+2 Pure Kernel DDL (`render_v2_kernel_ddl`) and NEVER
//!    writes to Canonical `session_events` (`thread_seq`) before stream closure.
//! 2. Zero `FOREIGN KEY` / `REFERENCES`, zero physical `pk` leakage into domain logic.
//! 3. Epoch-pinned (`env_write_epoch`): any mutating commit bumps `env_write_epoch`,
//!    making all earlier speculative entries unpromotable (`INV-S9`).
//! 4. Local host uses `InMemoryPrefetchStore` (sub-millisecond RAM hit + instant `Notify`
//!    wakeup for in-flight drafts), while Cloud workers use the identical key/status
//!    contract over SQL/D1 (`build_prefetch_*`).

use std::collections::BTreeMap;
use std::sync::RwLock;
use std::time::Duration;

use async_trait::async_trait;
use openma_core::pomdp::SpeculativePrefetchKey;
use openma_core::schema::SqlDialect;
use serde::{Deserialize, Serialize};

use crate::d1::{D1Param, D1Statement};

pub const DEFAULT_PREFETCH_TTL_MS: i64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrefetchSlotStatus {
    Pending,
    Ready,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PrefetchEntry {
    pub key: SpeculativePrefetchKey,
    pub status: PrefetchSlotStatus,
    pub attempt_id: String,
    pub result_json: Option<serde_json::Value>,
    pub expires_at_ms: i64,
    pub updated_at_ms: i64,
}

/// Outcome returned when an Actuator checks `PrefetchStagingPort` for a canonical `agent.tool_use`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PrefetchLookup {
    /// Speculative draft already finished at matching `env_write_epoch` — 0ms hit!
    Ready(serde_json::Value),
    /// Speculative draft is currently running at matching `env_write_epoch`.
    Pending { attempt_id: String },
    /// No valid matching-epoch entry exists (missed, expired, failed, or invalidated by write).
    Miss,
}

/// Unified Local/Cloud Speculative Prefetch Staging Port.
#[async_trait]
pub trait PrefetchStagingPort: Send + Sync {
    /// Returns the current monotonic `env_write_epoch` for `(workspace_id, session_id)` (starts at 1).
    async fn current_write_epoch(&self, workspace_id: &str, session_id: &str) -> u64;

    /// Atomically bumps `env_write_epoch` after a mutating action commits, invalidating
    /// prior-epoch speculative reads (`INV-S9`).
    async fn bump_write_epoch(&self, workspace_id: &str, session_id: &str) -> u64;

    /// Claims a `Pending` prefetch slot if no unexpired entry exists for `key`.
    /// Returns `true` iff this caller won the slot and should execute the read draft.
    async fn try_claim_pending(
        &self,
        key: &SpeculativePrefetchKey,
        attempt_id: &str,
        now_ms: i64,
        ttl_ms: i64,
    ) -> bool;

    /// Marks an in-flight prefetch slot `Ready` with its pure epistemic observation payload.
    async fn mark_ready(
        &self,
        key: &SpeculativePrefetchKey,
        attempt_id: &str,
        result_json: serde_json::Value,
        now_ms: i64,
    );

    /// Marks an in-flight prefetch slot `Failed` (discarded on retry/disconnect).
    async fn mark_failed(&self, key: &SpeculativePrefetchKey, attempt_id: &str, now_ms: i64);

    /// Non-blocking epoch-pinned lookup: strictly requires `key.env_write_epoch == current_write_epoch`
    /// and `now_ms < expires_at_ms`.
    async fn lookup(&self, key: &SpeculativePrefetchKey, now_ms: i64) -> PrefetchLookup;

    /// Waits briefly for a `Pending` in-flight draft to reach `Ready` (zero-polling `Notify`
    /// on Local `InMemoryPrefetchStore`) so canonical execution never duplicates an in-flight read!
    async fn wait_for_ready(
        &self,
        key: &SpeculativePrefetchKey,
        now_ms: i64,
        max_wait: Duration,
    ) -> Option<serde_json::Value>;

    /// Drops all staging entries owned by an aborted/disconnected `attempt_id`.
    async fn abort_attempt(&self, attempt_id: &str);
}

#[derive(Default)]
struct InMemoryState {
    /// `(workspace_id, session_id) -> monotonic env_write_epoch` (initial 1)
    epochs: BTreeMap<(String, String), u64>,
    entries: BTreeMap<SpeculativePrefetchKey, PrefetchEntry>,
    #[cfg(feature = "sqlx-backend")]
    waiters: BTreeMap<SpeculativePrefetchKey, std::sync::Arc<tokio::sync::Notify>>,
}

/// Zero-syscall, sub-millisecond Local Host `PrefetchStagingPort` with live in-flight
/// future coalescing (`tokio::sync::Notify`) and zero SQLite write amplification on hot path.
#[derive(Default)]
pub struct InMemoryPrefetchStore {
    inner: RwLock<InMemoryState>,
}

impl InMemoryPrefetchStore {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn entry_count(&self) -> usize {
        self.inner
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .entries
            .len()
    }
}

#[async_trait]
impl PrefetchStagingPort for InMemoryPrefetchStore {
    async fn current_write_epoch(&self, workspace_id: &str, session_id: &str) -> u64 {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        guard
            .epochs
            .get(&(workspace_id.to_string(), session_id.to_string()))
            .copied()
            .unwrap_or(1)
    }

    async fn bump_write_epoch(&self, workspace_id: &str, session_id: &str) -> u64 {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let entry = guard
            .epochs
            .entry((workspace_id.to_string(), session_id.to_string()))
            .or_insert(1);
        *entry = entry.saturating_add(1);
        let next = *entry;
        // Evict stale prior-epoch entries for this session to keep RAM strictly bounded.
        guard.entries.retain(|k, _| {
            !(k.workspace_id == workspace_id
                && k.session_id == session_id
                && k.env_write_epoch < next)
        });
        #[cfg(feature = "sqlx-backend")]
        let to_wake: Vec<std::sync::Arc<tokio::sync::Notify>> = {
            let stale_keys: Vec<SpeculativePrefetchKey> = guard
                .waiters
                .keys()
                .filter(|k| {
                    k.workspace_id == workspace_id
                        && k.session_id == session_id
                        && k.env_write_epoch < next
                })
                .cloned()
                .collect();
            stale_keys
                .into_iter()
                .filter_map(|sk| guard.waiters.remove(&sk))
                .collect()
        };
        drop(guard);
        #[cfg(feature = "sqlx-backend")]
        for n in to_wake {
            n.notify_waiters();
        }
        next
    }

    async fn try_claim_pending(
        &self,
        key: &SpeculativePrefetchKey,
        attempt_id: &str,
        now_ms: i64,
        ttl_ms: i64,
    ) -> bool {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let cur_epoch = guard
            .epochs
            .get(&(key.workspace_id.clone(), key.session_id.clone()))
            .copied()
            .unwrap_or(1);
        if key.env_write_epoch != cur_epoch {
            return false;
        }
        if let Some(existing) = guard.entries.get(key)
            && existing.expires_at_ms > now_ms
            && existing.status != PrefetchSlotStatus::Failed
        {
            return false;
        }
        guard.entries.insert(
            key.clone(),
            PrefetchEntry {
                key: key.clone(),
                status: PrefetchSlotStatus::Pending,
                attempt_id: attempt_id.to_string(),
                result_json: None,
                expires_at_ms: now_ms.saturating_add(ttl_ms.max(1)),
                updated_at_ms: now_ms,
            },
        );
        #[cfg(feature = "sqlx-backend")]
        guard
            .waiters
            .entry(key.clone())
            .or_insert_with(|| std::sync::Arc::new(tokio::sync::Notify::new()));
        true
    }

    async fn mark_ready(
        &self,
        key: &SpeculativePrefetchKey,
        attempt_id: &str,
        result_json: serde_json::Value,
        now_ms: i64,
    ) {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let cur_epoch = guard
            .epochs
            .get(&(key.workspace_id.clone(), key.session_id.clone()))
            .copied()
            .unwrap_or(1);
        if key.env_write_epoch != cur_epoch {
            // Mutated while in-flight: drop stale observation immediately (`INV-S9`).
            guard.entries.remove(key);
        } else if let Some(entry) = guard.entries.get_mut(key)
            && entry.attempt_id == attempt_id
        {
            entry.status = PrefetchSlotStatus::Ready;
            entry.result_json = Some(result_json);
            entry.updated_at_ms = now_ms;
        }
        #[cfg(feature = "sqlx-backend")]
        let waiter = guard.waiters.remove(key);
        drop(guard);
        #[cfg(feature = "sqlx-backend")]
        if let Some(n) = waiter {
            n.notify_waiters();
        }
    }

    async fn mark_failed(&self, key: &SpeculativePrefetchKey, attempt_id: &str, now_ms: i64) {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        if let Some(entry) = guard.entries.get_mut(key)
            && entry.attempt_id == attempt_id
        {
            entry.status = PrefetchSlotStatus::Failed;
            entry.updated_at_ms = now_ms;
        }
        #[cfg(feature = "sqlx-backend")]
        let waiter = guard.waiters.remove(key);
        drop(guard);
        #[cfg(feature = "sqlx-backend")]
        if let Some(n) = waiter {
            n.notify_waiters();
        }
    }

    async fn lookup(&self, key: &SpeculativePrefetchKey, now_ms: i64) -> PrefetchLookup {
        let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
        let cur_epoch = guard
            .epochs
            .get(&(key.workspace_id.clone(), key.session_id.clone()))
            .copied()
            .unwrap_or(1);
        if key.env_write_epoch != cur_epoch {
            return PrefetchLookup::Miss;
        }
        let Some(entry) = guard.entries.get(key) else {
            return PrefetchLookup::Miss;
        };
        if entry.expires_at_ms <= now_ms {
            return PrefetchLookup::Miss;
        }
        match entry.status {
            PrefetchSlotStatus::Ready => match &entry.result_json {
                Some(v) => PrefetchLookup::Ready(v.clone()),
                None => PrefetchLookup::Miss,
            },
            PrefetchSlotStatus::Pending => PrefetchLookup::Pending {
                attempt_id: entry.attempt_id.clone(),
            },
            PrefetchSlotStatus::Failed => PrefetchLookup::Miss,
        }
    }

    async fn wait_for_ready(
        &self,
        key: &SpeculativePrefetchKey,
        now_ms: i64,
        max_wait: Duration,
    ) -> Option<serde_json::Value> {
        match self.lookup(key, now_ms).await {
            PrefetchLookup::Ready(v) => return Some(v),
            PrefetchLookup::Miss => return None,
            PrefetchLookup::Pending { .. } => {}
        }

        #[cfg(feature = "sqlx-backend")]
        {
            let waiter = {
                let guard = self.inner.read().unwrap_or_else(|e| e.into_inner());
                guard.waiters.get(key).cloned()
            };
            if let Some(notify) = waiter {
                let _ = tokio::time::timeout(max_wait, notify.notified()).await;
            }
            match self.lookup(key, now_ms.saturating_add(max_wait.as_millis() as i64)).await {
                PrefetchLookup::Ready(v) => Some(v),
                _ => None,
            }
        }
        #[cfg(not(feature = "sqlx-backend"))]
        {
            let _ = max_wait;
            None
        }
    }

    async fn abort_attempt(&self, attempt_id: &str) {
        let mut guard = self.inner.write().unwrap_or_else(|e| e.into_inner());
        let aborted_keys: Vec<SpeculativePrefetchKey> = guard
            .entries
            .iter()
            .filter(|(_, v)| v.attempt_id == attempt_id && v.status == PrefetchSlotStatus::Pending)
            .map(|(k, _)| k.clone())
            .collect();
        #[cfg(feature = "sqlx-backend")]
        let mut to_wake = Vec::new();
        for k in aborted_keys {
            guard.entries.remove(&k);
            #[cfg(feature = "sqlx-backend")]
            if let Some(n) = guard.waiters.remove(&k) {
                to_wake.push(n);
            }
        }
        drop(guard);
        #[cfg(feature = "sqlx-backend")]
        for n in to_wake {
            n.notify_waiters();
        }
    }
}

/// Renders the outer-ring `speculative_prefetch` staging DDL across PostgreSQL, MySQL,
/// SQLite, and Cloudflare D1 (zero FKs, zero `pk` in domain logic/indexes, TTL indexed).
/// Strictly kept outside `render_v2_kernel_ddl` (16+2 Pure Kernel).
pub fn render_prefetch_staging_ddl(dialect: SqlDialect) -> Vec<String> {
    let pk = dialect.pk_col();
    let k = dialect.key_str();
    let mt = dialect.medium_text_col();
    let s = dialect.table_suffix();

    if dialect == SqlDialect::Mysql {
        return vec![format!(
            "CREATE TABLE IF NOT EXISTS speculative_prefetch (\n  {pk},\n  workspace_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  env_write_epoch BIGINT NOT NULL,\n  route {k} NOT NULL,\n  tool_name {k} NOT NULL,\n  args_fingerprint {k} NOT NULL,\n  status {k} NOT NULL,\n  attempt_id {k} NOT NULL,\n  result_json {mt},\n  expires_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, session_id, env_write_epoch, route, tool_name, args_fingerprint),\n  INDEX idx_sp_route_status (route, status, expires_at_ms),\n  INDEX idx_sp_expires (expires_at_ms)\n){s}"
        )];
    }

    vec![
        format!(
            "CREATE TABLE IF NOT EXISTS speculative_prefetch (\n  {pk},\n  workspace_id {k} NOT NULL,\n  session_id {k} NOT NULL,\n  env_write_epoch BIGINT NOT NULL,\n  route {k} NOT NULL,\n  tool_name {k} NOT NULL,\n  args_fingerprint {k} NOT NULL,\n  status {k} NOT NULL,\n  attempt_id {k} NOT NULL,\n  result_json {mt},\n  expires_at_ms BIGINT NOT NULL,\n  updated_at_ms BIGINT NOT NULL,\n  UNIQUE (workspace_id, session_id, env_write_epoch, route, tool_name, args_fingerprint)\n){s}"
        ),
        "CREATE INDEX IF NOT EXISTS idx_sp_route_status ON speculative_prefetch (route, status, expires_at_ms);".to_string(),
        "CREATE INDEX IF NOT EXISTS idx_sp_expires ON speculative_prefetch (expires_at_ms);".to_string(),
    ]
}

/// Cloud D1 / SQLite atomic statement claiming a `Pending` prefetch staging entry.
pub fn build_d1_prefetch_claim_pending(
    key: &SpeculativePrefetchKey,
    attempt_id: &str,
    now_ms: i64,
    ttl_ms: i64,
) -> D1Statement {
    D1Statement {
        sql: "INSERT INTO speculative_prefetch \
              (workspace_id, session_id, env_write_epoch, route, tool_name, args_fingerprint, status, attempt_id, result_json, expires_at_ms, updated_at_ms) \
              VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, NULL, ?, ?) \
              ON CONFLICT (workspace_id, session_id, env_write_epoch, route, tool_name, args_fingerprint) \
              DO NOTHING"
            .to_string(),
        params: vec![
            D1Param::Text(key.workspace_id.clone()),
            D1Param::Text(key.session_id.clone()),
            D1Param::Int(key.env_write_epoch as i64),
            D1Param::Text(key.route.clone()),
            D1Param::Text(key.tool_name.clone()),
            D1Param::Text(key.args_fingerprint.clone()),
            D1Param::Text(attempt_id.to_string()),
            D1Param::Int(now_ms.saturating_add(ttl_ms.max(1))),
            D1Param::Int(now_ms),
        ],
    }
}

/// Cloud D1 / SQLite atomic statement marking a `Pending` prefetch entry `Ready`.
pub fn build_d1_prefetch_mark_ready(
    key: &SpeculativePrefetchKey,
    attempt_id: &str,
    result_json: &serde_json::Value,
    now_ms: i64,
) -> D1Statement {
    D1Statement {
        sql: "UPDATE speculative_prefetch \
              SET status = 'ready', result_json = ?, updated_at_ms = ? \
              WHERE workspace_id = ? AND session_id = ? AND env_write_epoch = ? \
                AND route = ? AND tool_name = ? AND args_fingerprint = ? \
                AND attempt_id = ? AND status = 'pending'"
            .to_string(),
        params: vec![
            D1Param::Text(result_json.to_string()),
            D1Param::Int(now_ms),
            D1Param::Text(key.workspace_id.clone()),
            D1Param::Text(key.session_id.clone()),
            D1Param::Int(key.env_write_epoch as i64),
            D1Param::Text(key.route.clone()),
            D1Param::Text(key.tool_name.clone()),
            D1Param::Text(key.args_fingerprint.clone()),
            D1Param::Text(attempt_id.to_string()),
        ],
    }
}

/// Cloud D1 / SQLite atomic lookup pinned to exact `env_write_epoch` and unexpired `expires_at_ms`.
pub fn build_d1_prefetch_lookup(key: &SpeculativePrefetchKey, now_ms: i64) -> D1Statement {
    D1Statement {
        sql: "SELECT status, attempt_id, result_json, expires_at_ms \
              FROM speculative_prefetch \
              WHERE workspace_id = ? AND session_id = ? AND env_write_epoch = ? \
                AND route = ? AND tool_name = ? AND args_fingerprint = ? \
                AND expires_at_ms > ?"
            .to_string(),
        params: vec![
            D1Param::Text(key.workspace_id.clone()),
            D1Param::Text(key.session_id.clone()),
            D1Param::Int(key.env_write_epoch as i64),
            D1Param::Text(key.route.clone()),
            D1Param::Text(key.tool_name.clone()),
            D1Param::Text(key.args_fingerprint.clone()),
            D1Param::Int(now_ms),
        ],
    }
}

/// Cloud D1 / SQLite TTL + stale-epoch cleanup statement.
pub fn build_d1_prefetch_evict_stale(
    workspace_id: &str,
    session_id: &str,
    min_valid_epoch: u64,
    now_ms: i64,
) -> D1Statement {
    D1Statement {
        sql: "DELETE FROM speculative_prefetch \
              WHERE (workspace_id = ? AND session_id = ? AND env_write_epoch < ?) \
                 OR expires_at_ms <= ?"
            .to_string(),
        params: vec![
            D1Param::Text(workspace_id.to_string()),
            D1Param::Text(session_id.to_string()),
            D1Param::Int(min_valid_epoch as i64),
            D1Param::Int(now_ms),
        ],
    }
}
