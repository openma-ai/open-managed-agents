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
