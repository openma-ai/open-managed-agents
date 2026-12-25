//! Cloudflare D1 atomic `db.batch()` Control Plane Adapter (`wasm32-unknown-unknown`-clean).
//!
//! Emits exact atomic D1 batch payloads covering all 6 lock-free SQL CAS primitives without
//! any `changes()` overflow hacks, foreign keys, or SQLx/Tokio runtime dependencies.

use openma_core::pomdp::SpeculativePrefetchKey;
use openma_core::schema::{SqlDialect, render_v2_kernel_ddl};
use openma_storage::d1::{
    D1Statement, build_acquire_lease_batch, build_append_user_events_batch,
    build_commit_archive_watermark_batch, build_commit_compaction_cutover_batch,
    build_commit_runner_events_batch, build_gc_archived_events_batch,
    build_park_thread_for_calls_batch, build_settle_thread_batch,
};
use openma_storage::prefetch::{
    build_d1_prefetch_claim_pending, build_d1_prefetch_evict_stale, build_d1_prefetch_lookup,
    build_d1_prefetch_mark_ready, render_prefetch_staging_ddl,
};
use openma_storage::{NewEventInput, ThreadHeadPatch, ThreadKey};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct D1BatchPayload {
    pub operation: &'static str,
    pub statements: Vec<D1Statement>,
}

/// Stateless D1 batch compiler for Cloudflare Workers & SessionDO SQLite.
#[derive(Debug, Clone, Default)]
pub struct D1ControlPlaneAdapter;

impl D1ControlPlaneAdapter {
    pub const fn new() -> Self {
        Self
    }

    pub fn kernel_migration_statements(&self) -> Vec<D1Statement> {
        render_v2_kernel_ddl(SqlDialect::D1)
            .into_iter()
            .map(|sql| D1Statement {
                sql,
                params: Vec::new(),
            })
            .collect()
    }

    /// Renders ONLY the 3 high-frequency per-session hot EventLog tables
    /// (`session_events`, `session_threads`, `session_thread_leases` + indexes)
    /// directly from Ring 1 `render_v2_kernel_ddl(D1)` for ADR 0019 `SessionDO` SQLite sharding
    /// (`1 Session = 1 Independent 10GB SQLite Shard`). Zero hand-typed DDL drift.
    pub fn session_do_shard_migration_statements(&self) -> Vec<D1Statement> {
        render_v2_kernel_ddl(SqlDialect::D1)
            .into_iter()
            .filter(|sql| {
                sql.contains("CREATE TABLE IF NOT EXISTS session_events ")
                    || sql.contains("CREATE TABLE IF NOT EXISTS session_threads ")
                    || sql.contains("CREATE TABLE IF NOT EXISTS session_thread_leases ")
                    || sql.contains(" ON session_events ")
                    || sql.contains(" ON session_threads ")
            })
            .map(|sql| D1Statement {
                sql,
                params: Vec::new(),
            })
            .collect()
    }

    pub fn prefetch_staging_migration_statements(&self) -> Vec<D1Statement> {
        render_prefetch_staging_ddl(SqlDialect::D1)
            .into_iter()
            .map(|sql| D1Statement {
                sql,
                params: Vec::new(),
            })
            .collect()
    }

    pub fn prefetch_claim_pending_batch(
        &self,
        key: &SpeculativePrefetchKey,
        attempt_id: &str,
        now_ms: i64,
        ttl_ms: i64,
    ) -> D1BatchPayload {
        D1BatchPayload {
            operation: "prefetch_claim_pending",
            statements: vec![build_d1_prefetch_claim_pending(
                key, attempt_id, now_ms, ttl_ms,
            )],
        }
    }

    pub fn prefetch_mark_ready_batch(
        &self,
        key: &SpeculativePrefetchKey,
        attempt_id: &str,
        result_json: &serde_json::Value,
        now_ms: i64,
    ) -> D1BatchPayload {
        D1BatchPayload {
            operation: "prefetch_mark_ready",
            statements: vec![build_d1_prefetch_mark_ready(
                key,
                attempt_id,
                result_json,
                now_ms,
            )],
        }
    }

    pub fn prefetch_lookup_statement(
        &self,
        key: &SpeculativePrefetchKey,
        now_ms: i64,
    ) -> D1Statement {
        build_d1_prefetch_lookup(key, now_ms)
    }

    pub fn prefetch_evict_stale_batch(
        &self,
        workspace_id: &str,
        session_id: &str,
        min_valid_epoch: u64,
        now_ms: i64,
    ) -> D1BatchPayload {
        D1BatchPayload {
            operation: "prefetch_evict_stale",
            statements: vec![build_d1_prefetch_evict_stale(
                workspace_id,
                session_id,
                min_valid_epoch,
                now_ms,
            )],
        }
    }

    pub fn acquire_lease_batch(
        &self,
        key: &ThreadKey,
        expected_epoch: u64,
        owner_id: &str,
        now_ms: i64,
        ttl_ms: i64,
    ) -> D1BatchPayload {
        D1BatchPayload {
            operation: "cas_acquire_lease",
            statements: build_acquire_lease_batch(key, expected_epoch, owner_id, now_ms, ttl_ms),
        }
    }

    pub fn append_user_events_batch(
        &self,
        key: &ThreadKey,
        expected_applied_seq: u64,
        events: &[NewEventInput],
        now_ms: i64,
    ) -> D1BatchPayload {
        D1BatchPayload {
            operation: "cas_append_user_events",
            statements: build_append_user_events_batch(key, expected_applied_seq, events, now_ms),
        }
    }

    pub fn commit_runner_events_batch(
        &self,
        key: &ThreadKey,
        owner_id: &str,
        epoch: u64,
        events: &[NewEventInput],
        patch: &ThreadHeadPatch,
    ) -> D1BatchPayload {
        D1BatchPayload {
            operation: "cas_commit_runner_events",
            statements: build_commit_runner_events_batch(key, owner_id, epoch, events, patch),
        }
    }

    pub fn settle_thread_batch(
        &self,
        key: &ThreadKey,
        owner_id: &str,
        epoch: u64,
        expected_applied_seq: u64,
        consumed_input_seq: u64,
        now_ms: i64,
    ) -> D1BatchPayload {
        D1BatchPayload {
            operation: "cas_settle_thread",
            statements: build_settle_thread_batch(
                key,
                owner_id,
                epoch,
                expected_applied_seq,
                consumed_input_seq,
                now_ms,
            ),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn park_thread_for_calls_batch(
        &self,
        key: &ThreadKey,
        owner_id: &str,
        epoch: u64,
        expected_applied_seq: u64,
        consumed_input_seq: u64,
        open_calls_count: u64,
        now_ms: i64,
    ) -> D1BatchPayload {
        D1BatchPayload {
            operation: "cas_park_thread_for_calls",
            statements: build_park_thread_for_calls_batch(
                key,
                owner_id,
                epoch,
                expected_applied_seq,
                consumed_input_seq,
                open_calls_count,
                now_ms,
            ),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn commit_compaction_cutover_batch(
        &self,
        key: &ThreadKey,
        owner_id: &str,
        epoch: u64,
        expected_applied_seq: u64,
        expected_base_seq: u64,
        next_base_seq: u64,
        compaction_event: &NewEventInput,
        now_ms: i64,
    ) -> D1BatchPayload {
        D1BatchPayload {
            operation: "cas_commit_compaction_cutover",
            statements: build_commit_compaction_cutover_batch(
                key,
                owner_id,
                epoch,
                expected_applied_seq,
                expected_base_seq,
                next_base_seq,
                compaction_event,
                now_ms,
            ),
        }
    }

    #[allow(clippy::too_many_arguments)]
    pub fn commit_archive_watermark_batch(
        &self,
        key: &ThreadKey,
        expected_archived_seq: u64,
        next_archived_seq: u64,
        manifest_key: &str,
        allow_dormant_freeze: bool,
        now_ms: i64,
    ) -> D1BatchPayload {
        D1BatchPayload {
            operation: "cas_commit_archive_watermark",
            statements: build_commit_archive_watermark_batch(
                key,
                expected_archived_seq,
                next_archived_seq,
                manifest_key,
                allow_dormant_freeze,
                now_ms,
            ),
        }
    }

    pub fn gc_archived_events_batch(&self, key: &ThreadKey) -> D1BatchPayload {
        D1BatchPayload {
            operation: "cas_gc_archived_events",
            statements: build_gc_archived_events_batch(key),
        }
    }
}
