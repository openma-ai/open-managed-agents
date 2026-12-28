use openma_core::schema::SqlDialect;
use openma_storage::cas_sql::{CasStatementKind, render_cas_sql};
use openma_storage::d1::{
    D1Param, D1Statement, build_acquire_lease_batch, build_append_user_events_batch,
    build_commit_archive_watermark_batch, build_commit_compaction_cutover_batch,
    build_commit_runner_events_batch, build_gc_archived_events_batch, build_put_kv_batch,
    build_settle_thread_batch,
};
use openma_storage::memory::InMemoryStorage;
use openma_storage::sqlx_store::{SqlxMysqlStorage, SqlxPostgresStorage, SqlxSqliteStorage};
use openma_storage::tck::run_storage_conformance_tck;
use openma_storage::{NewEventInput, StoragePort, ThreadHeadPatch, ThreadKey};

#[tokio::test]
async fn differential_tck_passes_on_in_memory_oracle() {
    let store = InMemoryStorage::new();
    run_storage_conformance_tck(&store, "mem").await;
}

#[tokio::test]
async fn differential_tck_passes_on_real_sqlx_sqlite() {
    let store = SqlxSqliteStorage::connect("sqlite::memory:")
        .await
        .expect("connect sqlite::memory:");
    store.migrate().await.expect("idempotent sqlite migrate");
    run_storage_conformance_tck(&store, "sqlite").await;
}

#[tokio::test]
async fn differential_tck_passes_on_real_sqlx_postgres() {
    let require = std::env::var("OPENMA_REQUIRE_PG_MYSQL").as_deref() == Ok("1");
    let Ok(url) = std::env::var("OPENMA_TEST_POSTGRES_URL") else {
        assert!(
            !require,
            "OPENMA_REQUIRE_PG_MYSQL=1 requires OPENMA_TEST_POSTGRES_URL to be set"
        );
        return;
    };
    let store = SqlxPostgresStorage::connect(&url)
        .await
        .expect("connect real PostgreSQL");
    // Re-running migrate proves idempotency on real PostgreSQL 16.
    store.migrate().await.expect("idempotent postgres migrate");
    let ns = format!(
        "pg_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    run_storage_conformance_tck(&store, &ns).await;
}

#[tokio::test]
async fn differential_tck_passes_on_real_sqlx_mysql() {
    let require = std::env::var("OPENMA_REQUIRE_PG_MYSQL").as_deref() == Ok("1");
    let Ok(url) = std::env::var("OPENMA_TEST_MYSQL_URL") else {
        assert!(
            !require,
            "OPENMA_REQUIRE_PG_MYSQL=1 requires OPENMA_TEST_MYSQL_URL to be set"
        );
        return;
    };
    let store = SqlxMysqlStorage::connect(&url)
        .await
        .expect("connect real MySQL");
    // Re-running migrate proves idempotency on real MySQL 8.0 (inline INDEX inside CREATE TABLE).
    store.migrate().await.expect("idempotent mysql migrate");
    let ns = format!(
        "my_{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    );
    run_storage_conformance_tck(&store, &ns).await;
}

async fn exec_d1_batch_on_sqlite(
    store: &SqlxSqliteStorage,
    batch: &[D1Statement],
) -> Result<Vec<u64>, sqlx::Error> {
    let mut tx = store.pool().begin().await?;
    let mut rows = Vec::with_capacity(batch.len());
    for stmt in batch {
        let mut q = sqlx::query(&stmt.sql);
        for param in &stmt.params {
            q = match param {
                D1Param::Null => q.bind(Option::<String>::None),
                D1Param::Int(v) => q.bind(*v),
                D1Param::Text(s) => q.bind(s),
            };
        }
        let r = q.execute(&mut *tx).await?;
        rows.push(r.rows_affected());
    }
    tx.commit().await?;
    Ok(rows)
}

#[tokio::test]
async fn d1_batch_statements_execute_atomically_and_enforce_not_null_epoch_guard_on_real_sqlite() {
    let store = SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap();
    let key = ThreadKey::new("ws_d1", "sess_d1", "main");
    store.ensure_thread(&key, 1000).await.unwrap();

    // 1. Append user input via exact D1 batch
    let b1 = build_append_user_events_batch(
        &key,
        0,
        &[NewEventInput {
            event_id: "sevt_d1_1".to_string(),
            event_type: "user.message".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({"text": "from d1"}),
            is_user_input: true,
            created_at_ms: 1001,
        }],
        1001,
    );
    exec_d1_batch_on_sqlite(&store, &b1).await.unwrap();
    assert_eq!(store.read_head(&key).await.unwrap().applied_seq, 1);

    // 2. Acquire lease epoch 1 via D1 batch
    let b2 = build_acquire_lease_batch(&key, 0, "do_runner_1", 1010, 5000);
    let r2 = exec_d1_batch_on_sqlite(&store, &b2).await.unwrap();
    assert_eq!(r2, vec![1]);

    // 3. Stale runner epoch 0 batch MUST trip NOT NULL subquery guard and roll back event insert!
    let stale_batch = build_commit_runner_events_batch(
        &key,
        "stale_runner",
        0,
        &[NewEventInput {
            event_id: "sevt_d1_zombie".to_string(),
            event_type: "agent.message".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({"text": "should rollback"}),
            is_user_input: false,
            created_at_ms: 1015,
        }],
        &ThreadHeadPatch {
            expected_applied_seq: 1,
            next_settled_seq: None,
            next_calls_settled_seq: None,
            next_consumed_input_seq: Some(1),
            next_phase: "running".to_string(),
            next_ready_kind: "none".to_string(),
            next_wake_at_ms: None,
            next_open_calls_count: 0,
            next_active_turn_id: None,
            now_ms: 1015,
        },
    );
    assert!(exec_d1_batch_on_sqlite(&store, &stale_batch).await.is_err());
    assert_eq!(store.list_thread_events(&key, 0).await.unwrap().len(), 1);

    // 4. Valid epoch 1 settle via D1 batch succeeds cleanly
    let settle_batch = build_settle_thread_batch(&key, "do_runner_1", 1, 1, 1, 1020);
    exec_d1_batch_on_sqlite(&store, &settle_batch).await.unwrap();
    let head = store.read_head(&key).await.unwrap();
    assert_eq!(head.settled_seq, 1);
    assert_eq!(head.ready_kind, "none");

    // 5. Re-acquire lease epoch 2 + D1 kv_entries draft + atomic D1 compaction cutover (INV-S11)
    let b_acq2 = build_acquire_lease_batch(&key, 1, "do_runner_2", 1030, 5000);
    assert_eq!(exec_d1_batch_on_sqlite(&store, &b_acq2).await.unwrap(), vec![1]);

    let kv_batch = build_put_kv_batch(
        "compaction_draft",
        "ws_d1:sess_d1:main",
        &serde_json::json!({ "from_base_seq": 0, "through_seq": 1, "summary": "d1 summary" }),
        5000,
    );
    exec_d1_batch_on_sqlite(&store, &kv_batch).await.unwrap();
    assert!(
        store
            .get_kv("compaction_draft", "ws_d1:sess_d1:main", 1031)
            .await
            .unwrap()
            .is_some()
    );

    let cmp_ev = NewEventInput {
        event_id: "sevt_d1_cmp_1".to_string(),
        event_type: "session.compaction".to_string(),
        dedupe_key: None,
        payload: serde_json::json!({ "from_base_seq": 0, "through_seq": 1, "summary": "d1 summary" }),
        is_user_input: false,
        created_at_ms: 1032,
    };
    let cmp_batch = build_commit_compaction_cutover_batch(
        &key,
        "do_runner_2",
        2,
        1,
        0,
        1,
        &cmp_ev,
        1032,
    );
    let cmp_rows = exec_d1_batch_on_sqlite(&store, &cmp_batch).await.unwrap();
    assert_eq!(cmp_rows[2], 1, "CommitCompactionBase must advance base_seq on valid epoch");
    let head2 = store.read_head(&key).await.unwrap();
    assert_eq!(head2.base_seq, 1);
    assert_eq!(head2.applied_seq, 2);
    assert_eq!(head2.settled_seq, 2);

    // 6. D1 atomic archive watermark CAS + physical hot-row GC (`INV-S14`)
    let arc_batch = build_commit_archive_watermark_batch(
        &key,
        0,
        1,
        "events/ws_d1/sess_d1/main/manifest-1.json",
        false,
        1040,
    );
    assert_eq!(exec_d1_batch_on_sqlite(&store, &arc_batch).await.unwrap(), vec![1]);
    let gc_batch = build_gc_archived_events_batch(&key);
    assert_eq!(exec_d1_batch_on_sqlite(&store, &gc_batch).await.unwrap(), vec![1]);
    let rem = store.list_thread_events(&key, 0).await.unwrap();
    assert_eq!(rem.len(), 1);
    assert_eq!(rem[0].thread_seq, 2);
}

#[test]
fn cas_sql_templates_have_no_for_update_and_no_pk_logic() {
    let kinds = [
        CasStatementKind::AcquireLease,
        CasStatementKind::RenewLease,
        CasStatementKind::InsertSessionEvent,
        CasStatementKind::AdvanceHeadOnUserAppend,
        CasStatementKind::EpochGuardCheck,
        CasStatementKind::AdvanceHeadOnRunnerCommit,
        CasStatementKind::SettleThreadHead,
        CasStatementKind::ReleaseLeaseOnSettle,
        CasStatementKind::ParkThreadForCalls,
        CasStatementKind::CommitCompactionBase,
        CasStatementKind::CommitArchiveWatermark,
        CasStatementKind::GcArchivedEvents,
    ];
    for dialect in [
        SqlDialect::Postgres,
        SqlDialect::Mysql,
        SqlDialect::Sqlite,
        SqlDialect::D1,
    ] {
        for kind in kinds {
            let sql = render_cas_sql(dialect, kind);
            let upper = sql.to_uppercase();
            assert!(!upper.contains("FOR UPDATE"), "FOR UPDATE forbidden: {sql}");
            assert!(!upper.contains(" PK "), "pk logic forbidden: {sql}");
            if dialect == SqlDialect::Postgres {
                assert!(sql.contains("$1"));
            } else {
                assert!(sql.contains('?'));
            }
        }
    }
}

#[tokio::test]
async fn hot_queries_use_indexes_with_zero_full_table_scans_explain_query_plan() {
    use sqlx::Row;

    let store = SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap();
    store.migrate().await.unwrap();
    let pool = store.pool();

    let explain = |sql: String| {
        let pool = pool.clone();
        async move {
            let rows = sqlx::query(&format!("EXPLAIN QUERY PLAN {sql}"))
                .fetch_all(&pool)
                .await
                .unwrap();
            rows.into_iter()
                .map(|r| r.get::<String, _>("detail"))
                .collect::<Vec<_>>()
                .join(" | ")
        }
    };

    // 1. Single-thread event range read -> uk_se_thread_seq, zero temp B-tree sort
    let p_events = explain(
        "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms \
         FROM session_events \
         WHERE workspace_id = 'w' AND session_id = 's' AND thread_id = 'main' AND thread_seq > 0 \
         ORDER BY thread_seq ASC"
            .to_string(),
    )
    .await;
    assert!(
        p_events.contains("SEARCH session_events USING INDEX")
            && !p_events.contains("SCAN session_events")
            && !p_events.contains("USE TEMP B-TREE"),
        "expected pure index range scan on session_events, got: {p_events}"
    );

    // 2. Cold-tiering physical GC DELETE -> uk_se_thread_seq
    let p_gc = explain(
        "DELETE FROM session_events \
         WHERE workspace_id = 'w' AND session_id = 's' AND thread_id = 'main' \
           AND thread_seq <= COALESCE((SELECT archived_seq FROM session_threads WHERE workspace_id = 'w' AND session_id = 's' AND thread_id = 'main'), 0)"
            .to_string(),
    )
    .await;
    assert!(
        (p_gc.contains("SEARCH session_events USING INDEX")
            || p_gc.contains("SEARCH session_events USING COVERING INDEX"))
            && !p_gc.contains("SCAN session_events"),
        "expected pure index delete on session_events, got: {p_gc}"
    );

    // 3. Session threads list -> UNIQUE(workspace_id, session_id, thread_id), zero sort
    let p_threads = explain(
        "SELECT thread_id, applied_seq FROM session_threads WHERE workspace_id = 'w' AND session_id = 's' ORDER BY thread_id ASC"
            .to_string(),
    )
    .await;
    assert!(
        p_threads.contains("SEARCH session_threads USING")
            && !p_threads.contains("SCAN session_threads")
            && !p_threads.contains("USE TEMP B-TREE"),
        "expected index scan on session_threads(ws, sess, thread), got: {p_threads}"
    );

    // 4. Ready thread scheduler -> idx_st_ready_wake
    let p_ready = explain(
        "SELECT t.workspace_id, t.session_id, t.thread_id \
         FROM session_threads t \
         JOIN session_thread_leases l \
           ON l.workspace_id = t.workspace_id AND l.session_id = t.session_id AND l.thread_id = t.thread_id \
         WHERE t.ready_kind IN ('immediate', 'delayed') AND t.wake_at_ms <= 999999 AND l.lease_expires_at_ms <= 999999 \
         ORDER BY t.wake_at_ms ASC, t.thread_id ASC LIMIT 32"
            .to_string(),
    )
    .await;
    assert!(
        p_ready.contains("idx_st_ready_wake") && !p_ready.contains("SCAN session_threads"),
        "expected idx_st_ready_wake on list_ready_threads, got: {p_ready}"
    );

    // 5. Dormant freeze candidate sweep -> idx_st_phase_updated (ZERO full table scan!)
    let p_freeze = explain(
        "SELECT workspace_id, session_id, thread_id \
         FROM session_threads \
         WHERE phase = 'idle' AND open_calls_count = 0 AND applied_seq > archived_seq \
           AND settled_seq = applied_seq AND calls_settled_seq = applied_seq AND updated_at_ms <= 999999 \
         ORDER BY updated_at_ms ASC LIMIT 32"
            .to_string(),
    )
    .await;
    assert!(
        p_freeze.contains("idx_st_phase_updated")
            && !p_freeze.contains("SCAN session_threads")
            && !p_freeze.contains("USE TEMP B-TREE"),
        "expected idx_st_phase_updated with zero temp sort on list_dormant_freeze_candidates, got: {p_freeze}"
    );

    // 6. Usage events queries (per-session & workspace-wide) -> idx_ue_ws_session_time & idx_ue_ws_time, zero temp sort!
    let p_usage_sess = explain(
        "SELECT usage_event_id FROM usage_events \
         WHERE workspace_id = 'w' AND session_id = 's' \
         ORDER BY created_at_ms DESC, usage_event_id DESC LIMIT 100"
            .to_string(),
    )
    .await;
    assert!(
        p_usage_sess.contains("idx_ue_ws_session_time")
            && !p_usage_sess.contains("SCAN usage_events")
            && !p_usage_sess.contains("USE TEMP B-TREE"),
        "expected idx_ue_ws_session_time with zero temp sort, got: {p_usage_sess}"
    );

    let p_usage_ws = explain(
        "SELECT usage_event_id FROM usage_events \
         WHERE workspace_id = 'w' \
         ORDER BY created_at_ms DESC, usage_event_id DESC LIMIT 100"
            .to_string(),
    )
    .await;
    assert!(
        p_usage_ws.contains("idx_ue_ws_time")
            && !p_usage_ws.contains("SCAN usage_events")
            && !p_usage_ws.contains("USE TEMP B-TREE"),
        "expected idx_ue_ws_time with zero temp sort, got: {p_usage_ws}"
    );
}

#[cfg(feature = "cold-zstd")]
#[tokio::test]
async fn sqlx_sqlite_persists_inline_zst1_compressed_payload_cells_transparently() {
    use openma_core::pomdp::INLINE_ZSTD_PAYLOAD_PREFIX;

    let sqlite = SqlxSqliteStorage::connect("sqlite::memory:")
        .await
        .expect("connect sqlite");
    let key = ThreadKey::new("ws_inline", "sess_inline", "main");
    sqlite.ensure_thread(&key, 1_000).await.unwrap();

    let payload = serde_json::json!({
        "tool_name": "read_file",
        "text": "inline zst1 sqlite compression verification row ".repeat(60),
    });
    let raw_len = payload.to_string().len();
    sqlite
        .append_user_events(
            &key,
            0,
            &[NewEventInput {
                event_id: "ev_inline_1".into(),
                event_type: "user.message".into(),
                dedupe_key: None,
                payload: payload.clone(),
                is_user_input: true,
                created_at_ms: 1_010,
            }],
            1_010,
        )
        .await
        .unwrap();

    let raw_cell: String = sqlx::query_scalar(
        "SELECT payload_json FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq = 1",
    )
    .bind("ws_inline")
    .bind("sess_inline")
    .bind("main")
    .fetch_one(sqlite.pool())
    .await
    .unwrap();
    assert!(
        raw_cell.starts_with(INLINE_ZSTD_PAYLOAD_PREFIX),
        "expected zst1: prefix in raw SQLite cell"
    );
    assert!(
        raw_cell.len() * 4 < raw_len,
        "expected >4x inline zst1 reduction in SQLite cell ({} vs raw {})",
        raw_cell.len(),
        raw_len
    );

    let decoded = sqlite.list_thread_events(&key, 0).await.unwrap();
    assert_eq!(decoded[0].payload, payload);
}
