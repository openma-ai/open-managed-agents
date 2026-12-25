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
