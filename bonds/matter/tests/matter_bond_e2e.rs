use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use openma_bond_matter::{
    InboundMatterMessage, InboundOutcome, MatterChannelBridge, MatterPlatformClient,
    SqlxSqliteMatterStore, render_matter_bond_ddl,
};
use openma_core::schema::{SqlDialect, render_v2_kernel_ddl};
use openma_storage::sqlx_store::SqlxSqliteStorage;
use openma_storage::{NewEventInput, StoragePort, ThreadHeadPatch, ThreadKey};

#[derive(Default)]
struct RecordingPlatformClient {
    replies: Mutex<Vec<(String, String, String)>>,
    reactions: Mutex<Vec<(String, String, String, String)>>,
}

#[async_trait]
impl MatterPlatformClient for RecordingPlatformClient {
    async fn post_reply(
        &self,
        platform: &str,
        external_thread_id: &str,
        text: &str,
    ) -> Result<String, String> {
        let mut guard = self.replies.lock().expect("lock replies");
        let id = format!("ext_reply_{}", guard.len() + 1);
        guard.push((
            platform.to_string(),
            external_thread_id.to_string(),
            text.to_string(),
        ));
        Ok(id)
    }

    async fn add_reaction(
        &self,
        platform: &str,
        external_thread_id: &str,
        message_id: &str,
        emoji: &str,
    ) -> Result<String, String> {
        let mut guard = self.reactions.lock().expect("lock reactions");
        let id = format!("ext_react_{}", guard.len() + 1);
        guard.push((
            platform.to_string(),
            external_thread_id.to_string(),
            message_id.to_string(),
            emoji.to_string(),
        ));
        Ok(id)
    }
}

#[test]
fn matter_bond_ddl_is_4_dialect_compliant_and_outside_pure_kernel() {
    for dialect in [
        SqlDialect::Postgres,
        SqlDialect::Mysql,
        SqlDialect::Sqlite,
        SqlDialect::D1,
    ] {
        let kernel = render_v2_kernel_ddl(dialect).join("\n").to_ascii_lowercase();
        assert!(
            !kernel.contains("matter_channel_bindings"),
            "Pure kernel must not contain Matter Bond private tables for {dialect:?}"
        );

        let stmts = render_matter_bond_ddl(dialect);
        let joined = stmts.join("\n").to_ascii_uppercase();
        assert!(joined.contains("CREATE TABLE IF NOT EXISTS MATTER_CHANNEL_BINDINGS"));
        assert!(joined.contains("CREATE TABLE IF NOT EXISTS MATTER_DEPLOYMENTS"));
        assert!(joined.contains("CREATE TABLE IF NOT EXISTS MATTER_DEPLOYMENT_RUNS"));
        assert!(
            !kernel.contains("matter_deployments") && !kernel.contains("matter_deployment_runs"),
            "Pure kernel must not contain Matter Deployment tables for {dialect:?}"
        );
        assert!(!joined.contains("FOREIGN KEY"), "zero FKs in {dialect:?}");
        assert!(!joined.contains("REFERENCES"), "zero REFERENCES in {dialect:?}");
        assert!(!joined.contains(" JSON"), "zero native JSON in {dialect:?}");
        for idx in stmts.iter().filter(|s| s.starts_with("CREATE INDEX")) {
            assert!(
                !idx.contains("(pk") && !idx.contains(", pk"),
                "surrogate pk must never enter secondary index: {idx}"
            );
        }
    }
}

#[tokio::test]
async fn matter_bridge_dedups_inbound_webhooks_and_wakes_cold_hibernation_on_reply() {
    let kernel_store = Arc::new(
        SqlxSqliteStorage::connect("sqlite::memory:")
            .await
            .expect("kernel sqlite"),
    );
    let matter_store = Arc::new(
        SqlxSqliteMatterStore::connect_in_memory()
            .await
            .expect("matter sqlite"),
    );
    let client = Arc::new(RecordingPlatformClient::default());
    let bridge = MatterChannelBridge::new(kernel_store.clone(), matter_store, client.clone());

    let inbound = InboundMatterMessage {
        workspace_id: "ws_m".to_string(),
        platform: "feishu".to_string(),
        external_thread_id: "oc_thread_42".to_string(),
        external_msg_id: "om_msg_1001".to_string(),
        sender_id: "ou_alice".to_string(),
        text: "Please check deployment status".to_string(),
        default_agent_id: "agt_ops".to_string(),
        received_at_ms: 1_000,
    };

    // 1. First webhook appends user.message and arms thread wakeup
    let binding = match bridge
        .ingest_inbound_message(&inbound)
        .await
        .expect("first ingest")
    {
        InboundOutcome::Appended {
            binding,
            thread_seq,
            ..
        } => {
            assert_eq!(thread_seq, 1);
            binding
        }
        other => panic!("expected Appended, got {other:?}"),
    };

    // 2. Duplicate webhook retry is absorbed cleanly with zero duplicate events
    match bridge
        .ingest_inbound_message(&inbound)
        .await
        .expect("dup ingest")
    {
        InboundOutcome::Deduplicated { dedupe_key, .. } => {
            assert_eq!(dedupe_key, "matter:feishu:om_msg_1001");
        }
        other => panic!("expected Deduplicated, got {other:?}"),
    }

    let key = ThreadKey::new(&binding.workspace_id, &binding.session_id, &binding.thread_id);
    let head_after_in = kernel_store.read_head(&key).await.expect("head");
    assert_eq!(head_after_in.applied_seq, 1);
    assert_eq!(head_after_in.ready_kind, "immediate");

    // 3. EpisodeController claims lease, emits agent.custom_tool_use(matter_reply), and parks Cold (`requires_action`)
    let lease = kernel_store
        .acquire_lease(&key, 0, "controller-1", 1_500, 30_000)
        .await
        .expect("acquire lease");
    let call_ev = NewEventInput {
        event_id: "ev_call_matter_1".to_string(),
        event_type: "agent.custom_tool_use".to_string(),
        dedupe_key: Some("call_matter_1".to_string()),
        payload: serde_json::json!({
            "call_id": "call_matter_1",
            "tool_name": "matter_reply",
            "arguments": { "text": "Deployment v2 is healthy!" }
        }),
        is_user_input: false,
        created_at_ms: 1_600,
    };
    let patch = ThreadHeadPatch {
        expected_applied_seq: 1,
        next_settled_seq: None,
        next_calls_settled_seq: None,
        next_consumed_input_seq: Some(1),
        next_phase: "waiting_tools".to_string(),
        next_ready_kind: "none".to_string(),
        next_wake_at_ms: None,
        next_open_calls_count: 1,
        next_active_turn_id: Some("turn_1".to_string()),
        now_ms: 1_600,
    };
    let (h2, _) = kernel_store
        .commit_runner_events(&key, "controller-1", lease.epoch, &[call_ev], &patch)
        .await
        .expect("commit call");
    kernel_store
        .park_thread_for_calls(&key, "controller-1", lease.epoch, h2.applied_seq, 1, 1, 1_700)
        .await
        .expect("park cold");

    let parked = kernel_store.read_head(&key).await.expect("parked");
    assert_eq!(parked.phase, "requires_action");
    assert_eq!(parked.open_calls_count, 1);

    // 4. Matter Bridge delivers outbound reply and writes user.custom_tool_result -> atomic wakeup!
    let delivered = bridge
        .dispatch_outbound_custom_tools(&key, 2_000)
        .await
        .expect("dispatch outbound");
    assert_eq!(delivered.len(), 1);
    assert_eq!(delivered[0].call_id, "call_matter_1");
    assert_eq!(delivered[0].external_msg_id, "ext_reply_1");

    // Verify Cold Hibernation woke cleanly (`requires_action -> idle`, `ready_kind = immediate`)
    let woke = kernel_store.read_head(&key).await.expect("woke");
    assert_eq!(woke.phase, "idle");
    assert_eq!(woke.open_calls_count, 0);
    assert_eq!(woke.ready_kind, "immediate");
    assert_eq!(woke.wake_at_ms, Some(2_000));

    // Re-running dispatch is strictly idempotent (zero duplicate posts!)
    let second = bridge
        .dispatch_outbound_custom_tools(&key, 2_100)
        .await
        .expect("idempotent second pass");
    assert!(second.is_empty());
    assert_eq!(client.replies.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn matter_bridge_ilvm_anti_vacuity_and_ambiguous_post_wakes_cold_hibernation_without_duplicate_spam() {
    use openma_bond_matter::generated::matter_channel_bridge_v1 as mcb;
    use std::sync::atomic::{AtomicUsize, Ordering};

    // 1. Anti-vacuity: generated ILVM invariants reject double external posts and receipt without post
    let mut bad_double = mcb::MatterChannelBridge::<mcb::UnitOpaques>::initial();
    bad_double.external_calls = 2;
    assert_eq!(
        mcb::check_state_invariants(&bad_double).unwrap_err().0,
        "INV_MCB_AT_MOST_ONE_EXTERNAL_POST"
    );

    let mut bad_receipt = mcb::MatterChannelBridge::<mcb::UnitOpaques>::initial();
    bad_receipt.direction = mcb::Direction::Outbound;
    bad_receipt.phase = mcb::BridgePhase::WritingOkReceipt;
    bad_receipt.external_calls = 1;
    bad_receipt.external_receipt = None;
    assert_eq!(
        mcb::check_state_invariants(&bad_receipt).unwrap_err().0,
        "INV_MCB_OUTBOUND_RECEIPT_NEEDS_POST"
    );

    // 2. Live E2E: external IM post times out ambiguously -> writes durable `status="ambiguous"`
    //    `user.custom_tool_result`, wakes Cold Hibernation, and NEVER blindly re-posts on sweep!
    struct TimeoutPlatformClient {
        attempts: AtomicUsize,
    }
    #[async_trait]
    impl MatterPlatformClient for TimeoutPlatformClient {
        async fn post_reply(
            &self,
            _platform: &str,
            _external_thread_id: &str,
            _text: &str,
        ) -> Result<String, String> {
            self.attempts.fetch_add(1, Ordering::SeqCst);
            Err("504 gateway timeout after HTTP POST".to_string())
        }
        async fn add_reaction(
            &self,
            _platform: &str,
            _external_thread_id: &str,
            _message_id: &str,
            _emoji: &str,
        ) -> Result<String, String> {
            self.attempts.fetch_add(1, Ordering::SeqCst);
            Err("504 gateway timeout".to_string())
        }
    }

    let kernel_store = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let matter_store = Arc::new(SqlxSqliteMatterStore::connect_in_memory().await.unwrap());
    let client = Arc::new(TimeoutPlatformClient {
        attempts: AtomicUsize::new(0),
    });
    let bridge = MatterChannelBridge::new(kernel_store.clone(), matter_store, client.clone());

    let inbound = InboundMatterMessage {
        workspace_id: "ws_amb".to_string(),
        platform: "slack".to_string(),
        external_thread_id: "C_OPS_99".to_string(),
        external_msg_id: "ts_100".to_string(),
        sender_id: "U_BOB".to_string(),
        text: "Post release note".to_string(),
        default_agent_id: "agt_ops".to_string(),
        received_at_ms: 1_000,
    };
    let binding = match bridge.ingest_inbound_message(&inbound).await.unwrap() {
        InboundOutcome::Appended { binding, .. } => binding,
        other => panic!("expected Appended, got {other:?}"),
    };
    let key = ThreadKey::new(&binding.workspace_id, &binding.session_id, &binding.thread_id);
    let lease = kernel_store
        .acquire_lease(&key, 0, "ctrl-1", 1_100, 30_000)
        .await
        .unwrap();
    let call_ev = NewEventInput {
        event_id: "ev_call_amb".to_string(),
        event_type: "agent.custom_tool_use".to_string(),
        dedupe_key: Some("call_amb_1".to_string()),
        payload: serde_json::json!({
            "call_id": "call_amb_1",
            "tool_name": "matter_reply",
            "arguments": { "text": "Release v2 deployed" }
        }),
        is_user_input: false,
        created_at_ms: 1_200,
    };
    let (h2, _) = kernel_store
        .commit_runner_events(
            &key,
            "ctrl-1",
            lease.epoch,
            &[call_ev],
            &ThreadHeadPatch {
                expected_applied_seq: 1,
                next_settled_seq: None,
                next_calls_settled_seq: None,
                next_consumed_input_seq: Some(1),
                next_phase: "waiting_tools".to_string(),
                next_ready_kind: "none".to_string(),
                next_wake_at_ms: None,
                next_open_calls_count: 1,
                next_active_turn_id: Some("turn_amb".to_string()),
                now_ms: 1_200,
            },
        )
        .await
        .unwrap();
    kernel_store
        .park_thread_for_calls(&key, "ctrl-1", lease.epoch, h2.applied_seq, 1, 1, 1_300)
        .await
        .unwrap();

    // First sweep: external IM call times out -> records fail-closed `status="ambiguous"` receipt & wakes thread!
    let first = bridge.dispatch_outbound_custom_tools(&key, 1_500).await.unwrap();
    assert!(first.is_empty(), "ambiguous delivery must not report confirmed OK delivery");
    assert_eq!(client.attempts.load(Ordering::SeqCst), 1);

    let woke = kernel_store.read_head(&key).await.unwrap();
    assert_eq!(woke.phase, "idle", "Cold Hibernation must wake on ambiguous receipt");
    assert_eq!(woke.open_calls_count, 0);
    assert_eq!(woke.ready_kind, "immediate");

    let evs = kernel_store.list_thread_events(&key, 0).await.unwrap();
    let amb_ev = evs
        .iter()
        .find(|e| e.event_type == "user.custom_tool_result")
        .expect("must persist fail-closed ambiguous user.custom_tool_result");
    assert_eq!(amb_ev.payload["call_id"], "call_amb_1");
    assert_eq!(amb_ev.payload["status"], "ambiguous");

    // Second sweep: MUST NOT blindly re-post duplicate Slack message (`external_calls == 1`)!
    let second = bridge.dispatch_outbound_custom_tools(&key, 1_600).await.unwrap();
    assert!(second.is_empty());
    assert_eq!(
        client.attempts.load(Ordering::SeqCst),
        1,
        "Ambiguous outbound call must never blindly replay external IM post"
    );
}

#[tokio::test]
async fn matter_deployments_ilvm_cron_channel_binding_auto_pause_and_archive_e2e() {
    use openma_bond_matter::generated::matter_deployment_v1 as mdep;
    use openma_bond_matter::{
        AgentRefInput, CreateMatterDeploymentInput, MatterChannelStore,
        MatterDeploymentChannelBinding, MatterDeploymentService, MatterDeploymentStatus,
        MatterDeploymentTriggerContext, ScheduleInput, check_deployment_invariants,
    };
    use openma_core::protocol::AgentRecord;

    // 1. Anti-vacuity on compiled ILVM `matter_deployment_v1`: archived deployment with active run MUST fail!
    let mut bad_state = mdep::MatterDeployment::<mdep::UnitOpaques>::initial();
    bad_state.deploy_status = mdep::DeployStatus::Archived;
    bad_state.archived_rank = 1;
    bad_state.run_phase = mdep::RunPhase::LaunchingSession;
    assert!(bad_state.check_invariants().is_err());

    let kernel = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    kernel.migrate().await.unwrap();
    let matter_store = Arc::new(SqlxSqliteMatterStore::from_pool(kernel.pool().clone()).await.unwrap());

    kernel
        .create_agent(AgentRecord {
            workspace_id: "ws_1".to_string(),
            agent_id: "agt_patrol".to_string(),
            name: "Patrol Agent".to_string(),
            version: 1,
            provider: "local-demo".to_string(),
            model: "local-demo-v2".to_string(),
            harness: "pomdp".to_string(),
            spec: serde_json::json!({}),
            archived_at_ms: None,
            created_at_ms: 1_000,
            updated_at_ms: 1_000,
        })
        .await
        .unwrap();

    let svc = MatterDeploymentService::new(kernel.clone(), matter_store.clone());
    let base_ms = 1_767_225_600_000i64;
    let dep = svc
        .create_deployment(
            "ws_1",
            CreateMatterDeploymentInput {
                deployment_id: None,
                name: "Nightly Cron Patrol".to_string(),
                description: Some("Runs every 15m and binds Slack thread".to_string()),
                agent: AgentRefInput::Id("agt_patrol".to_string()),
                environment_id: "env_1".to_string(),
                initial_events: vec![serde_json::json!({
                    "type": "user.message",
                    "content": [{ "type": "text", "text": "Check nightly status" }]
                })],
                resources: vec![],
                vault_ids: vec![],
                budget: None,
                metadata: None,
                schedule: Some(ScheduleInput {
                    schedule_type: "cron".to_string(),
                    expression: "*/15 * * * *".to_string(),
                    timezone: "UTC".to_string(),
                }),
                channel_binding: Some(MatterDeploymentChannelBinding {
                    platform: "slack".to_string(),
                    external_thread_id: "C_PATROL".to_string(),
                }),
            },
            base_ms,
        )
        .await
        .unwrap();
    check_deployment_invariants(&dep).expect("created deployment obeys INV-S31");
    assert_eq!(dep.next_run_at_ms, Some(base_ms + 15 * 60 * 1000));

    // Tick at +15m -> launches scheduled run + binds channel!
    let tick = svc
        .tick_due_deployments("ws_1", base_ms + 15 * 60 * 1000)
        .await
        .unwrap();
    assert_eq!(tick.triggered_runs.len(), 1);
    let sid = tick.triggered_runs[0]["session_id"].as_str().unwrap();
    let binding = matter_store
        .get_binding("ws_1", "slack", "C_PATROL")
        .await
        .unwrap()
        .expect("channel binding created");
    assert_eq!(binding.session_id, sid);

    // Archive agent -> next manual run auto-pauses deployment with FatalDependencyError!
    kernel.archive_agent("ws_1", "agt_patrol", base_ms + 20 * 60 * 1000).await.unwrap();
    let fail_run = svc
        .trigger_run(
            "ws_1",
            &dep.id,
            MatterDeploymentTriggerContext::Manual,
            base_ms + 21 * 60 * 1000,
        )
        .await
        .unwrap();
    assert_eq!(fail_run.status, "failed");
    assert_eq!(
        fail_run.error.as_ref().unwrap().error_type,
        "agent_archived_error"
    );

    let after = svc.get_deployment("ws_1", &dep.id).await.unwrap();
    assert_eq!(after.status, MatterDeploymentStatus::Paused);
    check_deployment_invariants(&after).expect("auto-paused deployment obeys INV-S31");
}
