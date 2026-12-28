//! Cloudflare D1 `db.batch()` & SessionDO SQLite atomic batch statement builders.
//!
//! Emits exact `(sql, params)` statement arrays that execute atomically in a single
//! `env.d1("DB")?.batch(stmts).await?` round-trip. Any `UNIQUE` or `NOT NULL` epoch-guard
//! failure automatically rolls back the entire D1 batch — zero `changes()` overflow hacks.

use openma_core::pomdp::encode_stored_event_payload;
use openma_core::schema::SqlDialect;

use crate::cas_sql::{CasStatementKind, render_cas_sql};
use crate::{NewEventInput, ThreadHeadPatch, ThreadKey};

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum D1Param {
    Null,
    Int(i64),
    Text(String),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct D1Statement {
    pub sql: String,
    pub params: Vec<D1Param>,
}

pub fn build_acquire_lease_batch(
    key: &ThreadKey,
    expected_epoch: u64,
    owner_id: &str,
    now_ms: i64,
    ttl_ms: i64,
) -> Vec<D1Statement> {
    vec![D1Statement {
        sql: render_cas_sql(SqlDialect::D1, CasStatementKind::AcquireLease),
        params: vec![
            D1Param::Text(owner_id.to_string()),
            D1Param::Int(now_ms + ttl_ms),
            D1Param::Int(now_ms),
            D1Param::Text(key.workspace_id.clone()),
            D1Param::Text(key.session_id.clone()),
            D1Param::Text(key.thread_id.clone()),
            D1Param::Int(expected_epoch as i64),
            D1Param::Int(now_ms),
        ],
    }]
}

pub fn build_append_user_events_batch(
    key: &ThreadKey,
    expected_applied_seq: u64,
    events: &[NewEventInput],
    now_ms: i64,
) -> Vec<D1Statement> {
    let mut stmts = Vec::with_capacity(events.len() + 1);
    let insert_sql = render_cas_sql(SqlDialect::D1, CasStatementKind::InsertSessionEvent);
    let mut next_input_seq: i64 = 0;
    let mut closed_calls: i64 = 0;

    for (idx, ev) in events.iter().enumerate() {
        let seq = (expected_applied_seq + (idx as u64) + 1) as i64;
        if ev.is_user_input {
            next_input_seq = seq;
        }
        if ev.closes_open_call() {
            closed_calls += 1;
        }
        stmts.push(D1Statement {
            sql: insert_sql.clone(),
            params: vec![
                D1Param::Text(key.workspace_id.clone()),
                D1Param::Text(key.session_id.clone()),
                D1Param::Text(key.thread_id.clone()),
                D1Param::Int(seq),
                D1Param::Text(ev.event_id.clone()),
                D1Param::Text(ev.event_type.clone()),
                ev.dedupe_key
                    .as_ref()
                    .map_or(D1Param::Null, |k| D1Param::Text(k.clone())),
                D1Param::Text(encode_stored_event_payload(
                    &ev.payload,
                    crate::inline_payload_zstd_enabled(),
                )),
                D1Param::Int(ev.created_at_ms),
            ],
        });
    }

    let next_applied = (expected_applied_seq + (events.len() as u64)) as i64;
    stmts.push(D1Statement {
        sql: render_cas_sql(SqlDialect::D1, CasStatementKind::AdvanceHeadOnUserAppend),
        params: vec![
            D1Param::Int(next_applied),
            D1Param::Int(closed_calls),
            D1Param::Int(closed_calls),
            D1Param::Int(next_input_seq),
            D1Param::Int(next_input_seq),
            D1Param::Int(closed_calls),
            D1Param::Int(closed_calls),
            D1Param::Int(next_input_seq),
            D1Param::Int(next_input_seq),
            D1Param::Int(now_ms),
            D1Param::Int(closed_calls),
            D1Param::Int(closed_calls),
            D1Param::Int(closed_calls),
            D1Param::Int(closed_calls),
            D1Param::Int(closed_calls),
            D1Param::Int(closed_calls),
            D1Param::Int(next_input_seq),
            D1Param::Int(next_input_seq),
            D1Param::Int(now_ms),
            D1Param::Text(key.workspace_id.clone()),
            D1Param::Text(key.session_id.clone()),
            D1Param::Text(key.thread_id.clone()),
            D1Param::Int(expected_applied_seq as i64),
        ],
    });
    stmts
}

pub fn build_commit_runner_events_batch(
    key: &ThreadKey,
    owner_id: &str,
    epoch: u64,
    events: &[NewEventInput],
    patch: &ThreadHeadPatch,
) -> Vec<D1Statement> {
    let mut stmts = Vec::with_capacity(events.len() + 2);
    // Statement 0: NOT NULL subquery epoch fence (rolls back whole batch on stale epoch!)
    stmts.push(D1Statement {
        sql: render_cas_sql(SqlDialect::D1, CasStatementKind::EpochGuardCheck),
        params: vec![
            D1Param::Int(epoch as i64),
            D1Param::Text(owner_id.to_string()),
            D1Param::Int(patch.now_ms),
            D1Param::Text(key.workspace_id.clone()),
            D1Param::Text(key.session_id.clone()),
            D1Param::Text(key.thread_id.clone()),
        ],
    });

    let insert_sql = render_cas_sql(SqlDialect::D1, CasStatementKind::InsertSessionEvent);
    for (idx, ev) in events.iter().enumerate() {
        let seq = (patch.expected_applied_seq + (idx as u64) + 1) as i64;
        stmts.push(D1Statement {
            sql: insert_sql.clone(),
            params: vec![
                D1Param::Text(key.workspace_id.clone()),
                D1Param::Text(key.session_id.clone()),
                D1Param::Text(key.thread_id.clone()),
                D1Param::Int(seq),
                D1Param::Text(ev.event_id.clone()),
                D1Param::Text(ev.event_type.clone()),
                ev.dedupe_key
                    .as_ref()
                    .map_or(D1Param::Null, |k| D1Param::Text(k.clone())),
                D1Param::Text(encode_stored_event_payload(
                    &ev.payload,
                    crate::inline_payload_zstd_enabled(),
                )),
                D1Param::Int(ev.created_at_ms),
            ],
        });
    }

    let next_applied = (patch.expected_applied_seq + (events.len() as u64)) as i64;
    stmts.push(D1Statement {
        sql: render_cas_sql(SqlDialect::D1, CasStatementKind::AdvanceHeadOnRunnerCommit),
        params: vec![
            D1Param::Int(next_applied),
            patch
                .next_settled_seq
                .map_or(D1Param::Null, |v| D1Param::Int(v as i64)),
            patch
                .next_calls_settled_seq
                .map_or(D1Param::Null, |v| D1Param::Int(v as i64)),
            patch
                .next_consumed_input_seq
                .map_or(D1Param::Null, |v| D1Param::Int(v as i64)),
            D1Param::Text(patch.next_phase.clone()),
            D1Param::Text(patch.next_ready_kind.clone()),
            patch.next_wake_at_ms.map_or(D1Param::Null, D1Param::Int),
            D1Param::Int(patch.next_open_calls_count as i64),
            patch
                .next_active_turn_id
                .as_ref()
                .map_or(D1Param::Null, |t| D1Param::Text(t.clone())),
            D1Param::Int(patch.now_ms),
            D1Param::Text(key.workspace_id.clone()),
            D1Param::Text(key.session_id.clone()),
            D1Param::Text(key.thread_id.clone()),
            D1Param::Int(patch.expected_applied_seq as i64),
        ],
    });
    stmts
}

pub fn build_settle_thread_batch(
    key: &ThreadKey,
    owner_id: &str,
    epoch: u64,
    expected_applied_seq: u64,
    consumed_input_seq: u64,
    now_ms: i64,
) -> Vec<D1Statement> {
    let ci = consumed_input_seq as i64;
    vec![
        D1Statement {
            sql: render_cas_sql(SqlDialect::D1, CasStatementKind::EpochGuardCheck),
            params: vec![
                D1Param::Int(epoch as i64),
                D1Param::Text(owner_id.to_string()),
                D1Param::Int(now_ms),
                D1Param::Text(key.workspace_id.clone()),
                D1Param::Text(key.session_id.clone()),
                D1Param::Text(key.thread_id.clone()),
            ],
        },
        D1Statement {
            sql: render_cas_sql(SqlDialect::D1, CasStatementKind::SettleThreadHead),
            params: vec![
                D1Param::Int(ci),
                D1Param::Int(ci),
                D1Param::Int(ci),
                D1Param::Int(ci),
                D1Param::Int(ci),
                D1Param::Int(ci),
                D1Param::Int(now_ms),
                D1Param::Int(now_ms),
                D1Param::Text(key.workspace_id.clone()),
                D1Param::Text(key.session_id.clone()),
                D1Param::Text(key.thread_id.clone()),
                D1Param::Int(expected_applied_seq as i64),
            ],
        },
        D1Statement {
            sql: render_cas_sql(SqlDialect::D1, CasStatementKind::ReleaseLeaseOnSettle),
            params: vec![
                D1Param::Int(now_ms),
                D1Param::Int(now_ms),
                D1Param::Text(key.workspace_id.clone()),
                D1Param::Text(key.session_id.clone()),
                D1Param::Text(key.thread_id.clone()),
                D1Param::Int(epoch as i64),
                D1Param::Text(owner_id.to_string()),
            ],
        },
    ]
}

/// CAS #6: Atomic D1 `db.batch()` statement array for epoch-fenced Cold Hibernation
/// (`RequiresAction`, lease released, zero RAM held) awaiting isomorphic external calls.
pub fn build_park_thread_for_calls_batch(
    key: &ThreadKey,
    owner_id: &str,
    epoch: u64,
    expected_applied_seq: u64,
    consumed_input_seq: u64,
    open_calls_count: u64,
    now_ms: i64,
) -> Vec<D1Statement> {
    let ci = consumed_input_seq as i64;
    let calls = open_calls_count.max(1) as i64;
    vec![
        D1Statement {
            sql: render_cas_sql(SqlDialect::D1, CasStatementKind::EpochGuardCheck),
            params: vec![
                D1Param::Int(epoch as i64),
                D1Param::Text(owner_id.to_string()),
                D1Param::Int(now_ms),
                D1Param::Text(key.workspace_id.clone()),
                D1Param::Text(key.session_id.clone()),
                D1Param::Text(key.thread_id.clone()),
            ],
        },
        D1Statement {
            sql: render_cas_sql(SqlDialect::D1, CasStatementKind::ParkThreadForCalls),
            params: vec![
                D1Param::Int(ci),
                D1Param::Int(ci),
                D1Param::Int(calls),
                D1Param::Int(now_ms),
                D1Param::Text(key.workspace_id.clone()),
                D1Param::Text(key.session_id.clone()),
                D1Param::Text(key.thread_id.clone()),
                D1Param::Int(expected_applied_seq as i64),
            ],
        },
        D1Statement {
            sql: render_cas_sql(SqlDialect::D1, CasStatementKind::ReleaseLeaseOnSettle),
            params: vec![
                D1Param::Int(now_ms),
                D1Param::Int(now_ms),
                D1Param::Text(key.workspace_id.clone()),
                D1Param::Text(key.session_id.clone()),
                D1Param::Text(key.thread_id.clone()),
                D1Param::Int(epoch as i64),
                D1Param::Text(owner_id.to_string()),
            ],
        },
    ]
}

/// Atomic D1 `db.batch()` for epoch-fenced Compaction cutover (`INV-S11`):
/// verifies lease epoch, appends `session.compaction`, and advances `base_seq` iff
/// `open_calls_count = 0`, `base_seq = expected_base_seq`, and `next_base_seq <= min(settled_seq, calls_settled_seq)`.
#[allow(clippy::too_many_arguments)]
pub fn build_commit_compaction_cutover_batch(
    key: &ThreadKey,
    owner_id: &str,
    epoch: u64,
    expected_applied_seq: u64,
    expected_base_seq: u64,
    next_base_seq: u64,
    compaction_event: &NewEventInput,
    now_ms: i64,
) -> Vec<D1Statement> {
    let next_applied = (expected_applied_seq + 1) as i64;
    let exp_applied = expected_applied_seq as i64;
    let nb = next_base_seq as i64;
    vec![
        D1Statement {
            sql: render_cas_sql(SqlDialect::D1, CasStatementKind::EpochGuardCheck),
            params: vec![
                D1Param::Int(epoch as i64),
                D1Param::Text(owner_id.to_string()),
                D1Param::Int(now_ms),
                D1Param::Text(key.workspace_id.clone()),
                D1Param::Text(key.session_id.clone()),
                D1Param::Text(key.thread_id.clone()),
            ],
        },
        D1Statement {
            sql: render_cas_sql(SqlDialect::D1, CasStatementKind::InsertSessionEvent),
            params: vec![
                D1Param::Text(key.workspace_id.clone()),
                D1Param::Text(key.session_id.clone()),
                D1Param::Text(key.thread_id.clone()),
                D1Param::Int(next_applied),
                D1Param::Text(compaction_event.event_id.clone()),
                D1Param::Text(compaction_event.event_type.clone()),
                compaction_event
                    .dedupe_key
                    .as_ref()
                    .map_or(D1Param::Null, |k| D1Param::Text(k.clone())),
                D1Param::Text(encode_stored_event_payload(
                    &compaction_event.payload,
                    crate::inline_payload_zstd_enabled(),
                )),
                D1Param::Int(compaction_event.created_at_ms),
            ],
        },
        D1Statement {
            sql: render_cas_sql(SqlDialect::D1, CasStatementKind::CommitCompactionBase),
            params: vec![
                D1Param::Int(next_applied),
                D1Param::Int(nb),
                D1Param::Int(exp_applied),
                D1Param::Int(next_applied),
                D1Param::Int(exp_applied),
                D1Param::Int(next_applied),
                D1Param::Int(now_ms),
                D1Param::Text(key.workspace_id.clone()),
                D1Param::Text(key.session_id.clone()),
                D1Param::Text(key.thread_id.clone()),
                D1Param::Int(exp_applied),
                D1Param::Int(expected_base_seq as i64),
                D1Param::Int(nb),
                D1Param::Int(nb),
                D1Param::Int(nb),
            ],
        },
    ]
}

/// D1 `kv_entries` upsert for precomputed `CompactionDraft` storage (`HybridAsync`).
pub fn build_put_kv_batch(
    namespace: &str,
    entry_key: &str,
    value: &serde_json::Value,
    expires_at_ms: i64,
) -> Vec<D1Statement> {
    vec![D1Statement {
        sql: "INSERT INTO kv_entries (namespace, entry_key, value_json, expires_at_ms) \
              VALUES (?, ?, ?, ?) \
              ON CONFLICT (namespace, entry_key) DO UPDATE SET \
                value_json = excluded.value_json, expires_at_ms = excluded.expires_at_ms"
            .to_string(),
        params: vec![
            D1Param::Text(namespace.to_string()),
            D1Param::Text(entry_key.to_string()),
            D1Param::Text(value.to_string()),
            D1Param::Int(expires_at_ms),
        ],
    }]
}

/// D1 `credentials` atomic upsert for encrypted DEK envelope creation/rotation (`INV-SEC3`).
pub fn build_upsert_credential_batch(
    cred: &openma_core::protocol::CredentialRecord,
) -> Vec<D1Statement> {
    vec![D1Statement {
        sql: "INSERT INTO credentials \
              (workspace_id, vault_id, credential_id, kind, display_name, ciphertext, created_at_ms, updated_at_ms) \
              VALUES (?, ?, ?, ?, ?, ?, ?, ?) \
              ON CONFLICT (workspace_id, vault_id, credential_id) DO UPDATE SET \
                kind = excluded.kind, display_name = excluded.display_name, \
                ciphertext = excluded.ciphertext, updated_at_ms = excluded.updated_at_ms"
            .to_string(),
        params: vec![
            D1Param::Text(cred.workspace_id.clone()),
            D1Param::Text(cred.vault_id.clone()),
            D1Param::Text(cred.credential_id.clone()),
            D1Param::Text(cred.kind.clone()),
            D1Param::Text(cred.display_name.clone()),
            D1Param::Text(cred.ciphertext.clone()),
            D1Param::Int(cred.created_at_ms),
            D1Param::Int(cred.updated_at_ms),
        ],
    }]
}

/// D1 `usage_events` append-only metering insert (`usage_events`, table #16).
pub fn build_record_usage_event_batch(
    ev: &openma_core::protocol::UsageEventRecord,
) -> Vec<D1Statement> {
    vec![D1Statement {
        sql: "INSERT INTO usage_events \
              (workspace_id, usage_event_id, session_id, thread_id, provider, model, input_tokens, output_tokens, cost_picodollars, created_at_ms) \
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            .to_string(),
        params: vec![
            D1Param::Text(ev.workspace_id.clone()),
            D1Param::Text(ev.usage_event_id.clone()),
            D1Param::Text(ev.session_id.clone()),
            D1Param::Text(ev.thread_id.clone()),
            D1Param::Text(ev.provider.clone()),
            D1Param::Text(ev.model.clone()),
            D1Param::Int(ev.input_tokens as i64),
            D1Param::Int(ev.output_tokens as i64),
            D1Param::Int(ev.cost_picodollars as i64),
            D1Param::Int(ev.created_at_ms),
        ],
    }]
}

/// D1 atomic CAS advancing `session_threads.(archived_seq, archive_manifest_key)` (`INV-S14`).
#[allow(clippy::too_many_arguments)]
pub fn build_commit_archive_watermark_batch(
    key: &ThreadKey,
    expected_archived_seq: u64,
    next_archived_seq: u64,
    manifest_key: &str,
    allow_dormant_freeze: bool,
    now_ms: i64,
) -> Vec<D1Statement> {
    let next = next_archived_seq as i64;
    let freeze_flag: i64 = if allow_dormant_freeze { 1 } else { 0 };
    vec![D1Statement {
        sql: render_cas_sql(SqlDialect::D1, CasStatementKind::CommitArchiveWatermark),
        params: vec![
            D1Param::Int(next),
            D1Param::Text(manifest_key.to_string()),
            D1Param::Int(now_ms),
            D1Param::Int(freeze_flag),
            D1Param::Text(key.workspace_id.clone()),
            D1Param::Text(key.session_id.clone()),
            D1Param::Text(key.thread_id.clone()),
            D1Param::Int(expected_archived_seq as i64),
            D1Param::Int(next),
            D1Param::Int(next),
            D1Param::Int(next),
            D1Param::Int(next),
            D1Param::Int(freeze_flag),
            D1Param::Int(next),
            D1Param::Int(freeze_flag),
            D1Param::Int(next),
        ],
    }]
}

/// D1 physical GC deleting hot `session_events` strictly `<= session_threads.archived_seq`.
pub fn build_gc_archived_events_batch(key: &ThreadKey) -> Vec<D1Statement> {
    vec![D1Statement {
        sql: render_cas_sql(SqlDialect::D1, CasStatementKind::GcArchivedEvents),
        params: vec![
            D1Param::Text(key.workspace_id.clone()),
            D1Param::Text(key.session_id.clone()),
            D1Param::Text(key.thread_id.clone()),
            D1Param::Text(key.workspace_id.clone()),
            D1Param::Text(key.session_id.clone()),
            D1Param::Text(key.thread_id.clone()),
        ],
    }]
}
