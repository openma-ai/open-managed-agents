//! Cloudflare D1 atomic `db.batch()` Control Plane Adapter (`wasm32-unknown-unknown`-clean).
//!
//! Emits exact atomic D1 batch payloads covering all 6 lock-free SQL CAS primitives without
//! any `changes()` overflow hacks, foreign keys, or SQLx/Tokio runtime dependencies.

use openma_core::schema::{SqlDialect, render_v2_kernel_ddl};
use openma_storage::d1::{
    D1Statement, build_acquire_lease_batch, build_append_user_events_batch,
    build_commit_runner_events_batch, build_park_thread_for_calls_batch, build_settle_thread_batch,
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
}
