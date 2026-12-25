use openma_core::pomdp::{
    Action, ActionEffectClass, Budget, History, Observation, Priors, Proposal, ShieldLevel,
};
use openma_core::protocol::SessionThreadHead;
use openma_storage::{NewEventInput, ThreadKey};
use openma_worker_cf::{
    CfQueueComputeOffload, D1ControlPlaneAdapter, DoFreezeDecision, QueueOffloadEnvelope,
    QueueOffloadOutcome, SessionDoCoordinator,
};

#[test]
fn cf_pareto_loop_do_burst_queue_offload_cold_hibernation_and_alarm_recovery() {
    let mut coordinator = SessionDoCoordinator::new("ws_cf", "sess_cf_1");

    // 1. Sub-ms DO ingress burst: produces atomic D1 batch + Queue(max_batch_size=1) + DO Alarm (zero WebSocket)
    let user_msg = NewEventInput {
        event_id: "ev_u1".to_string(),
        event_type: "user.message".to_string(),
        dedupe_key: Some("cf_msg_1".to_string()),
        payload: serde_json::json!({ "text": "deploy staging" }),
        is_user_input: true,
        created_at_ms: 1_000,
    };
    let burst = coordinator.on_user_events_ingress("main", 0, 0, &[user_msg], 1_000);
    let append_batch = burst.d1_batch.expect("append D1 batch");
    assert_eq!(append_batch.operation, "cas_append_user_events");
    assert_eq!(append_batch.statements.len(), 2); // INSERT + AdvanceHeadOnUserAppend

    let trigger = burst.queue_trigger.expect("queue offload trigger");
    assert_eq!(trigger.max_batch_size, 1);
    assert_eq!(trigger.thread_id, "main");
    assert_eq!(burst.next_alarm_at_ms, Some(6_000));

    // 2. Stateless CF Queue Consumer runs Ring 1 POMDP step -> parks Cold (`requires_action`) with ZERO DO lock-in
    let offload = CfQueueComputeOffload::new();
    let key = ThreadKey::new("ws_cf", "sess_cf_1", "main");
    let mut history = History::new("main");
    history.push(
        None,
        Observation::ExternalInput {
            seq: 1,
            payload: serde_json::json!({ "text": "deploy staging" }),
        },
    );
    let outcome = offload.execute_single(&QueueOffloadEnvelope {
        key: key.clone(),
        episode_id: "ep_cf_1".to_string(),
        owner_id: "cf-queue-worker-1".to_string(),
        epoch: 1,
        expected_applied_seq: 1,
        consumed_input_seq: 1,
        shield_level: ShieldLevel::Standard,
        initial_budget: Budget::new(8, 1_000_000),
        history: history.clone(),
        priors: Priors::default(),
        proposal: Proposal::InvokeAction(Action {
            id: "call_mcp_deploy".to_string(),
            kind: "mcp_tool".to_string(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 100,
            params: serde_json::json!({ "env": "staging" }),
        }),
        now_ms: 1_100,
    });

    match outcome {
        QueueOffloadOutcome::ParkedForExternalCall {
            action_id,
            commit_batch,
            park_batch,
        } => {
            assert_eq!(action_id, "call_mcp_deploy");
            assert_eq!(commit_batch.statements.len(), 3); // EpochGuard + Insert + AdvanceHead
            assert_eq!(park_batch.operation, "cas_park_thread_for_calls");
            assert_eq!(park_batch.statements.len(), 3); // EpochGuard + ParkThreadForCalls + ReleaseLease
            assert!(
                park_batch.statements[1]
                    .sql
                    .contains("phase = 'requires_action'")
            );
        }
        other => panic!("expected ParkedForExternalCall, got {other:?}"),
    }

    // 3. While parked in Cold Hibernation (`requires_action`), DO Alarm disarms completely (0 background DO cost!)
    let mut parked_head = SessionThreadHead::initial("ws_cf", "sess_cf_1", "main", 1_000);
    parked_head.phase = "requires_action".to_string();
    parked_head.open_calls_count = 1;
    let alarm_parked = coordinator.on_alarm_tick(&parked_head, 1, 1_100, 10_000);
    assert!(alarm_parked.queue_trigger.is_none());
    assert_eq!(alarm_parked.next_alarm_at_ms, None);

    // 4. Once external call completes and thread returns to idle with unconsumed input, DO Alarm recovers liveness!
    let mut ready_head = SessionThreadHead::initial("ws_cf", "sess_cf_1", "main", 1_000);
    ready_head.applied_seq = 3;
    ready_head.last_input_seq = 3;
    ready_head.consumed_input_seq = 1;
    ready_head.phase = "idle".to_string();
    ready_head.ready_kind = "immediate".to_string();
    let alarm_wake = coordinator.on_alarm_tick(&ready_head, 1, 1_100, 12_000);
    let rec = alarm_wake.queue_trigger.expect("DO alarm liveness recovery");
    assert_eq!(rec.reason, "do_alarm_liveness_recovery");

    // 5. D1 kernel migrations contain zero FKs and all 16+2 kernel tables
    let d1 = D1ControlPlaneAdapter::new();
    let migs = d1.kernel_migration_statements();
    assert!(migs.len() >= 18);
    for stmt in &migs {
        assert!(!stmt.sql.to_ascii_uppercase().contains("FOREIGN KEY"));
    }
}

#[test]
fn cf_queue_offload_enforces_shield_fail_closed_after_ambiguous() {
    let offload = CfQueueComputeOffload::new();
    let key = ThreadKey::new("ws_cf", "sess_cf_amb", "main");
    let mut history = History::new("main");
    let failed_act = Action {
        id: "call_charge".to_string(),
        kind: "mcp_tool".to_string(),
        effect_class: ActionEffectClass::ExternalMutating,
        estimated_cost_picodollars: 50,
        params: serde_json::json!({ "amount": 100 }),
    };
    history.push(
        Some(failed_act.clone()),
        Observation::Ambiguous {
            action_id: "call_charge".to_string(),
            reason: "network drop mid-flight".to_string(),
        },
    );

    let outcome = offload.execute_single(&QueueOffloadEnvelope {
        key,
        episode_id: "ep_cf_amb".to_string(),
        owner_id: "cf-queue-worker-2".to_string(),
        epoch: 2,
        expected_applied_seq: 2,
        consumed_input_seq: 1,
        shield_level: ShieldLevel::Standard,
        initial_budget: Budget::new(8, 1_000_000),
        history,
        priors: Priors::default(),
        proposal: Proposal::InvokeAction(failed_act),
        now_ms: 2_000,
    });

    match outcome {
        QueueOffloadOutcome::HaltedOrSuspended {
            reason,
            settle_batch,
            ..
        } => {
            assert!(reason.contains("Ambiguous"));
            assert_eq!(settle_batch.operation, "cas_settle_thread");
        }
        other => panic!("expected HaltedOrSuspended, got {other:?}"),
    }
}

#[test]
fn cf_queue_offload_scoreboard_bundle_and_prefetch_staging_parity() {
    use openma_core::pomdp::SpeculativePrefetchKey;
    use openma_core::schema::SqlDialect;
    use openma_storage::prefetch::render_prefetch_staging_ddl;

    let offload = CfQueueComputeOffload::new();
    let key = ThreadKey::new("ws_cf", "sess_cf_bundle", "main");
    let mut history = History::new("main");
    history.push(
        None,
        Observation::ExternalInput {
            seq: 1,
            payload: serde_json::json!({ "text": "read two files and edit first" }),
        },
    );

    let bundle = Proposal::InvokeBundle(vec![
        Action {
            id: "c_r1".into(),
            kind: "read_file".into(),
            effect_class: ActionEffectClass::Epistemic,
            estimated_cost_picodollars: 10,
            params: serde_json::json!({ "path": "a.rs" }),
        },
        Action {
            id: "c_r2".into(),
            kind: "read_file".into(),
            effect_class: ActionEffectClass::Epistemic,
            estimated_cost_picodollars: 10,
            params: serde_json::json!({ "path": "b.rs" }),
        },
        Action {
            id: "c_e1".into(),
            kind: "edit_file".into(),
            effect_class: ActionEffectClass::Pragmatic,
            estimated_cost_picodollars: 10,
            params: serde_json::json!({ "path": "a.rs" }),
        },
    ]);

    let outcome = offload.execute_single(&QueueOffloadEnvelope {
        key,
        episode_id: "ep_cf_bundle".into(),
        owner_id: "cf-queue-worker-bundle".into(),
        epoch: 1,
        expected_applied_seq: 1,
        consumed_input_seq: 1,
        shield_level: ShieldLevel::Standard,
        initial_budget: Budget::new(8, 1_000_000),
        history,
        priors: Priors::default(),
        proposal: bundle,
        now_ms: 3_000,
    });

    match outcome {
        QueueOffloadOutcome::ParkedForExternalBundle {
            action_ids,
            commit_batch,
            park_batch,
        } => {
            assert_eq!(action_ids, vec!["c_r1", "c_r2", "c_e1"]);
            // EpochGuard + 3 INSERTs + AdvanceHeadOnRunnerCommit = 5 statements in 1 atomic D1 batch
            assert_eq!(commit_batch.statements.len(), 5);
            assert_eq!(park_batch.operation, "cas_park_thread_for_calls");
            assert_eq!(park_batch.statements.len(), 3);
        }
        other => panic!("expected ParkedForExternalBundle, got {other:?}"),
    }

    // Local/Cloud parity: verify outer-ring `speculative_prefetch` DDL across all 4 SQL dialects
    for dialect in [
        SqlDialect::Postgres,
        SqlDialect::Mysql,
        SqlDialect::Sqlite,
        SqlDialect::D1,
    ] {
        let ddl = render_prefetch_staging_ddl(dialect);
        assert!(!ddl.is_empty());
        let joined = ddl.join("\n");
        assert!(joined.contains("speculative_prefetch"));
        assert!(!joined.to_ascii_uppercase().contains("FOREIGN KEY"));
        assert!(!joined.to_ascii_uppercase().contains("REFERENCES"));
    }

    let d1 = D1ControlPlaneAdapter::new();
    let pf_migs = d1.prefetch_staging_migration_statements();
    assert!(!pf_migs.is_empty());
    let pf_key = SpeculativePrefetchKey::new(
        "ws_cf",
        "sess_cf_bundle",
        1,
        "env",
        "read_file",
        &serde_json::json!({ "path": "a.rs" }),
    );
    let claim = d1.prefetch_claim_pending_batch(&pf_key, "att_1", 3_000, 60_000);
    assert_eq!(claim.operation, "prefetch_claim_pending");
    let ready = d1.prefetch_mark_ready_batch(
        &pf_key,
        "att_1",
        &serde_json::json!({ "content": "ok" }),
        3_050,
    );
    assert_eq!(ready.operation, "prefetch_mark_ready");
    let lookup = d1.prefetch_lookup_statement(&pf_key, 3_060);
    assert!(lookup.sql.contains("env_write_epoch = ?"));
    let evict = d1.prefetch_evict_stale_batch("ws_cf", "sess_cf_bundle", 2, 3_100);
    assert_eq!(evict.operation, "prefetch_evict_stale");
}

#[test]
fn cf_session_do_sqlite_shard_ddl_and_dormant_freeze_alarm_scheduling() {
    let d1 = D1ControlPlaneAdapter::new();
    let shard_stmts = d1.session_do_shard_migration_statements();
    let joined: String = shard_stmts
        .iter()
        .map(|s| s.sql.as_str())
        .collect::<Vec<_>>()
        .join("\n");

    // ADR 0019 shard owns ONLY the 3 hot EventLog tables (plus their indexes), never D1 control-plane tables!
    assert!(joined.contains("CREATE TABLE IF NOT EXISTS session_events "));
    assert!(joined.contains("CREATE TABLE IF NOT EXISTS session_threads "));
    assert!(joined.contains("CREATE TABLE IF NOT EXISTS session_thread_leases "));
    assert!(joined.contains("archived_seq"));
    assert!(joined.contains("archive_manifest_key"));
    assert!(!joined.contains("CREATE TABLE IF NOT EXISTS agents "));
    assert!(!joined.contains("CREATE TABLE IF NOT EXISTS sessions "));
    assert!(!joined.to_ascii_uppercase().contains("FOREIGN KEY"));

    let key = ThreadKey::new("ws_cf", "sess_shard", "main");
    let arc = d1.commit_archive_watermark_batch(
        &key,
        0,
        5,
        "events/ws_cf/sess_shard/main/manifest-5.json",
        true,
        50_000,
    );
    assert_eq!(arc.operation, "cas_commit_archive_watermark");
    let gc = d1.gc_archived_events_batch(&key);
    assert_eq!(gc.operation, "cas_gc_archived_events");

    let coordinator = SessionDoCoordinator::new("ws_cf", "sess_shard");
    let mut head = SessionThreadHead::initial("ws_cf", "sess_shard", "main", 10_000);
    head.applied_seq = 5;
    head.settled_seq = 5;
    head.calls_settled_seq = 5;
    head.last_input_seq = 4;
    head.consumed_input_seq = 4;
    head.updated_at_ms = 10_000;

    // Before idle_after_ms=60_000 -> schedules one future alarm at 70_000 (zero busy-polling!)
    assert_eq!(
        coordinator.on_dormant_freeze_check(&head, 60_000, 20_000),
        DoFreezeDecision::ScheduleAlarmAt(70_000)
    );
    // At/after 70_000 -> FreezeNow!
    assert_eq!(
        coordinator.on_dormant_freeze_check(&head, 60_000, 70_000),
        DoFreezeDecision::FreezeNow {
            expected_archived_seq: 0,
            target_archived_seq: 5,
        }
    );
    // Once frozen (`archived_seq == applied_seq`), NotEligible -> disarms alarm ($0 idle cost!)
    head.archived_seq = 5;
    assert_eq!(
        coordinator.on_dormant_freeze_check(&head, 60_000, 80_000),
        DoFreezeDecision::NotEligible
    );
}
