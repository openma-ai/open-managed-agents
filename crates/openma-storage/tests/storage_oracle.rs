use openma_core::protocol::SessionWatermarkVector;
use openma_core::schema::SqlDialect;
use openma_storage::cas_sql::{CasStatementKind, render_cas_sql};
use openma_storage::memory::InMemoryStorage;
use openma_storage::{NewEventInput, StorageError, ThreadHeadPatch, ThreadKey, ThreadStoragePort};

#[test]
fn in_memory_oracle_enforces_epoch_fence_and_concurrent_steering_liveness() {
    let mut store = InMemoryStorage::new();
    let key = ThreadKey::new("ws_1", "sess_1", "main");
    store.ensure_thread(&key, 1000).unwrap();

    // User sends input #1
    let (head1, ev1) = store
        .append_user_events(
            &key,
            0,
            &[NewEventInput {
                event_id: "sevt_1".to_string(),
                event_type: "user.message".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({"text": "hello"}),
                is_user_input: true,
                created_at_ms: 1001,
            }],
            1001,
        )
        .unwrap();
    assert_eq!(head1.applied_seq, 1);
    assert_eq!(head1.last_input_seq, 1);
    assert_eq!(head1.ready_kind, "immediate");
    assert_eq!(ev1[0].thread_seq, 1);

    // Runner A acquires epoch 1
    let lease_a = store.acquire_lease(&key, 0, "brain_a", 1005, 5000).unwrap();
    assert_eq!(lease_a.epoch, 1);

    // Runner B cannot steal unexpired lease
    assert!(matches!(
        store.acquire_lease(&key, 1, "brain_b", 2000, 5000),
        Err(StorageError::CasConflict { .. })
    ));

    // User sends steering input #2 while Runner A is active
    let (head2, _) = store
        .append_user_events(
            &key,
            1,
            &[NewEventInput {
                event_id: "sevt_2".to_string(),
                event_type: "user.message".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({"text": "steer"}),
                is_user_input: true,
                created_at_ms: 1100,
            }],
            1100,
        )
        .unwrap();
    assert_eq!(head2.applied_seq, 2);
    assert_eq!(head2.last_input_seq, 2);

    // Runner A settles having only consumed input #1 -> MUST stay armed (`immediate`)!
    let settled = store.settle_thread(&key, "brain_a", 1, 2, 1, 1200).unwrap();
    assert_eq!(settled.phase, "idle");
    assert_eq!(settled.consumed_input_seq, 1);
    assert_eq!(settled.last_input_seq, 2);
    assert_eq!(settled.ready_kind, "immediate");
    assert_eq!(settled.wake_at_ms, Some(1200));

    // Runner B acquires epoch 2 after settle; stale Runner A write with epoch 1 MUST fail
    let lease_b = store.acquire_lease(&key, 1, "brain_b", 1201, 5000).unwrap();
    assert_eq!(lease_b.epoch, 2);

    let stale_err = store.commit_runner_events(
        &key,
        "brain_a",
        1,
        &[NewEventInput {
            event_id: "sevt_stale".to_string(),
            event_type: "agent.message".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({"text": "zombie"}),
            is_user_input: false,
            created_at_ms: 1205,
        }],
        &ThreadHeadPatch {
            expected_applied_seq: 2,
            next_settled_seq: None,
            next_calls_settled_seq: None,
            next_consumed_input_seq: None,
            next_phase: "running".to_string(),
            next_ready_kind: "none".to_string(),
            next_wake_at_ms: None,
            next_open_calls_count: 0,
            next_active_turn_id: Some("turn_a".to_string()),
            now_ms: 1205,
        },
    );
    assert!(matches!(
        stale_err,
        Err(StorageError::LeaseFenceRejected { expected_epoch: 1 })
    ));
}

#[test]
fn cross_thread_watermark_vector_never_skips_out_of_order_commits() {
    let mut store = InMemoryStorage::new();
    let main_k = ThreadKey::new("ws_1", "sess_1", "main");
    let sub_k = ThreadKey::new("ws_1", "sess_1", "sub_1");
    store.ensure_thread(&main_k, 1000).unwrap();
    store.ensure_thread(&sub_k, 1000).unwrap();

    // Thread sub_1 commits first at t=2000
    store
        .append_user_events(
            &sub_k,
            0,
            &[NewEventInput {
                event_id: "sevt_sub_1".to_string(),
                event_type: "agent.message".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({"from": "sub"}),
                is_user_input: false,
                created_at_ms: 2000,
            }],
            2000,
        )
        .unwrap();

    // Client polls delta -> sees sub_1@1; records watermark vector { sub_1: 1 }
    let mut wm = SessionWatermarkVector::default();
    let delta1 = store.list_session_delta("ws_1", "sess_1", &wm).unwrap();
    assert_eq!(delta1.len(), 1);
    wm.advance(&delta1[0].thread_id, delta1[0].thread_seq)
        .unwrap();

    // Thread main commits later with an EARLIER timestamp t=1500 (simulating out-of-order commit!)
    store
        .append_user_events(
            &main_k,
            0,
            &[NewEventInput {
                event_id: "sevt_main_1".to_string(),
                event_type: "user.message".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({"from": "main"}),
                is_user_input: true,
                created_at_ms: 1500,
            }],
            1500,
        )
        .unwrap();

    // Next delta poll using watermark vector { sub_1: 1 } MUST still deliver main@1!
    let delta2 = store.list_session_delta("ws_1", "sess_1", &wm).unwrap();
    assert_eq!(delta2.len(), 1);
    assert_eq!(delta2[0].event_id, "sevt_main_1");
}

#[test]
fn cas_sql_templates_have_no_for_update_and_no_pk_logic() {
    let kinds = [
        CasStatementKind::AcquireLease,
        CasStatementKind::RenewLease,
        CasStatementKind::InsertSessionEvent,
        CasStatementKind::AdvanceHeadOnUserAppend,
        CasStatementKind::EpochGuardCheck,
        CasStatementKind::SettleThreadHead,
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
