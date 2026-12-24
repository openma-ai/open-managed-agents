//! Unified Storage Differential Conformance TCK (Slot 5).
//!
//! Runs the exact same adversarial concurrency, epoch-fence, atomic rollback,
//! concurrent steering liveness, cross-thread watermark vector, and same-second
//! millisecond pagination tests against ANY `StoragePort` implementation.

use openma_core::protocol::{
    AgentRecord, BondRecord, CredentialRecord, SessionRecord, SessionWatermarkVector, VaultRecord,
};

use crate::{NewEventInput, StorageError, StoragePort, ThreadHeadPatch, ThreadKey};

pub async fn run_storage_conformance_tck<S: StoragePort>(store: &S, ns: &str) {
    let ws = format!("ws_{ns}");
    let sess = format!("sess_{ns}");
    let main_key = ThreadKey::new(&ws, &sess, "main");
    let sub_key = ThreadKey::new(&ws, &sess, "sub_1");

    // 1. ensure_thread idempotency & initial watermarks
    let h0 = store.ensure_thread(&main_key, 1000).await.unwrap();
    let h0_again = store.ensure_thread(&main_key, 1005).await.unwrap();
    assert_eq!(h0.applied_seq, 0);
    assert_eq!(h0_again.applied_seq, 0);
    assert_eq!(h0.phase, "idle");

    // 2. CAS #3 append user input #1 + stale expected_applied_seq conflict
    let (h1, ev1) = store
        .append_user_events(
            &main_key,
            0,
            &[NewEventInput {
                event_id: format!("sevt_{ns}_1"),
                event_type: "user.message".to_string(),
                dedupe_key: Some(format!("dk_{ns}_1")),
                payload: serde_json::json!({"text": "hello"}),
                is_user_input: true,
                created_at_ms: 1010,
            }],
            1010,
        )
        .await
        .unwrap();
    assert_eq!(h1.applied_seq, 1);
    assert_eq!(h1.last_input_seq, 1);
    assert_eq!(h1.ready_kind, "immediate");
    assert_eq!(ev1[0].thread_seq, 1);

    // Ready thread poller MUST see our thread with epoch=0 before lease acquisition
    let ready = store.list_ready_threads(1015, 8).await.unwrap();
    assert!(
        ready
            .iter()
            .any(|(k, _, ep)| k == &main_key && *ep == 0),
        "ready thread poll missed armed thread"
    );

    // Stale expected_applied_seq=0 MUST conflict and leave applied_seq=1 unchanged
    let stale_append = store
        .append_user_events(
            &main_key,
            0,
            &[NewEventInput {
                event_id: format!("sevt_{ns}_stale"),
                event_type: "user.message".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({"text": "stale"}),
                is_user_input: true,
                created_at_ms: 1011,
            }],
            1011,
        )
        .await;
    assert!(matches!(stale_append, Err(StorageError::CasConflict { .. })));

    // Duplicate dedupe_key MUST rollback atomically without advancing applied_seq
    let dup = store
        .append_user_events(
            &main_key,
            1,
            &[NewEventInput {
                event_id: format!("sevt_{ns}_dup"),
                event_type: "user.message".to_string(),
                dedupe_key: Some(format!("dk_{ns}_1")),
                payload: serde_json::json!({"text": "dup"}),
                is_user_input: true,
                created_at_ms: 1012,
            }],
            1012,
        )
        .await;
    assert!(matches!(dup, Err(StorageError::Duplicate(_))));
    assert_eq!(store.read_head(&main_key).await.unwrap().applied_seq, 1);

    // 3. CAS #1 acquire_lease & contention guard + CAS #2 renew_lease
    let lease_a = store
        .acquire_lease(&main_key, 0, "brain_a", 1020, 5000)
        .await
        .unwrap();
    assert_eq!(lease_a.epoch, 1);
    assert!(matches!(
        store.acquire_lease(&main_key, 1, "brain_b", 2000, 5000).await,
        Err(StorageError::CasConflict { .. })
    ));

    let renewed = store
        .renew_lease(&main_key, 1, "brain_a", 2000, 5000)
        .await
        .unwrap();
    assert_eq!(renewed.lease_expires_at_ms, 7000);
    assert!(matches!(
        store.renew_lease(&main_key, 1, "brain_b", 2100, 5000).await,
        Err(StorageError::LeaseFenceRejected { expected_epoch: 1 })
    ));

    // 4. Concurrent steering input #2 while brain_a holds epoch 1
    let (h2, _) = store
        .append_user_events(
            &main_key,
            1,
            &[NewEventInput {
                event_id: format!("sevt_{ns}_2"),
                event_type: "user.message".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({"text": "steer"}),
                is_user_input: true,
                created_at_ms: 2100,
            }],
            2100,
        )
        .await
        .unwrap();
    assert_eq!(h2.applied_seq, 2);
    assert_eq!(h2.last_input_seq, 2);

    // 5. CAS #4 commit_runner_events succeeds with valid epoch 1, fails with stale epoch 0
    let (h3, _) = store
        .commit_runner_events(
            &main_key,
            "brain_a",
            1,
            &[NewEventInput {
                event_id: format!("sevt_{ns}_3"),
                event_type: "agent.message".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({"text": "reply 1"}),
                is_user_input: false,
                created_at_ms: 2200,
            }],
            &ThreadHeadPatch {
                expected_applied_seq: 2,
                next_settled_seq: None,
                next_calls_settled_seq: None,
                next_consumed_input_seq: Some(1),
                next_phase: "running".to_string(),
                next_ready_kind: "none".to_string(),
                next_wake_at_ms: None,
                next_open_calls_count: 0,
                next_active_turn_id: Some("turn_1".to_string()),
                now_ms: 2200,
            },
        )
        .await
        .unwrap();
    assert_eq!(h3.applied_seq, 3);
    assert_eq!(h3.consumed_input_seq, 1);

    // 6. CAS #5 settle_thread consumes #1, MUST keep ready_kind="immediate" because last_input_seq=2 > 1
    let settled = store
        .settle_thread(&main_key, "brain_a", 1, 3, 1, 2300)
        .await
        .unwrap();
    assert_eq!(settled.phase, "idle");
    assert_eq!(settled.settled_seq, 3);
    assert_eq!(settled.calls_settled_seq, 3);
    assert_eq!(settled.ready_kind, "immediate");
    assert_eq!(settled.wake_at_ms, Some(2300));

    // 7. Runner B acquires epoch 2; stale Runner A epoch 1 write MUST be rejected atomically
    let lease_b = store
        .acquire_lease(&main_key, 1, "brain_b", 2301, 5000)
        .await
        .unwrap();
    assert_eq!(lease_b.epoch, 2);

    let zombie_write = store
        .commit_runner_events(
            &main_key,
            "brain_a",
            1,
            &[NewEventInput {
                event_id: format!("sevt_{ns}_zombie"),
                event_type: "agent.message".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({"text": "zombie"}),
                is_user_input: false,
                created_at_ms: 2305,
            }],
            &ThreadHeadPatch {
                expected_applied_seq: 3,
                next_settled_seq: None,
                next_calls_settled_seq: None,
                next_consumed_input_seq: None,
                next_phase: "running".to_string(),
                next_ready_kind: "none".to_string(),
                next_wake_at_ms: None,
                next_open_calls_count: 0,
                next_active_turn_id: None,
                now_ms: 2305,
            },
        )
        .await;
    assert!(matches!(
        zombie_write,
        Err(StorageError::LeaseFenceRejected { expected_epoch: 1 })
    ));
    // Verify atomic rollback: zero zombie event persisted!
    let evs = store.list_thread_events(&main_key, 0).await.unwrap();
    assert_eq!(evs.len(), 3);

    // 8. Cross-thread watermark vector immunity to out-of-order lower-timestamp commits
    store.ensure_thread(&sub_key, 1000).await.unwrap();
    let mut wm = SessionWatermarkVector::default();
    for ev in &evs {
        wm.advance(&ev.thread_id, ev.thread_seq).unwrap();
    }
    store
        .append_user_events(
            &sub_key,
            0,
            &[NewEventInput {
                event_id: format!("sevt_{ns}_sub_early"),
                event_type: "agent.message".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({"from": "sub"}),
                is_user_input: false,
                created_at_ms: 1005, // Earlier timestamp than main's 2200!
            }],
            1005,
        )
        .await
        .unwrap();
    let delta = store.list_session_delta(&ws, &sess, &wm).await.unwrap();
    assert_eq!(delta.len(), 1);
    assert_eq!(delta[0].event_id, format!("sevt_{ns}_sub_early"));

    // 9. Core Resource CRUD with same-second millisecond + id tie-breaking (NO pk ordering!)
    store
        .create_agent(AgentRecord {
            workspace_id: ws.clone(),
            agent_id: "agt_b".to_string(),
            name: "Agent B".to_string(),
            version: 1,
            provider: "anthropic".to_string(),
            model: "claude-sonnet-4".to_string(),
            harness: "default".to_string(),
            spec: serde_json::json!({}),
            created_at_ms: 5000,
            updated_at_ms: 5000,
        })
        .await
        .unwrap();
    store
        .create_agent(AgentRecord {
            workspace_id: ws.clone(),
            agent_id: "agt_a".to_string(),
            name: "Agent A".to_string(),
            version: 1,
            provider: "openai".to_string(),
            model: "gpt-5".to_string(),
            harness: "default".to_string(),
            spec: serde_json::json!({}),
            created_at_ms: 5000, // Exact same ms as agt_b -> id tie-break puts agt_a first!
            updated_at_ms: 5000,
        })
        .await
        .unwrap();
    store
        .create_agent(AgentRecord {
            workspace_id: ws.clone(),
            agent_id: "agt_earlier_ms".to_string(),
            name: "Agent Earlier".to_string(),
            version: 1,
            provider: "google".to_string(),
            model: "gemini-2.5-pro".to_string(),
            harness: "default".to_string(),
            spec: serde_json::json!({}),
            created_at_ms: 4999, // Same Unix second? No, earlier ms -> must come first!
            updated_at_ms: 4999,
        })
        .await
        .unwrap();
    let agents = store.list_agents(&ws).await.unwrap();
    let ids: Vec<&str> = agents.iter().map(|a| a.agent_id.as_str()).collect();
    assert_eq!(ids, vec!["agt_earlier_ms", "agt_a", "agt_b"]);

    store
        .create_session(SessionRecord {
            workspace_id: ws.clone(),
            session_id: sess.clone(),
            agent_id: "agt_a".to_string(),
            agent_version: 1,
            config: serde_json::json!({"mode": "v2"}),
            status: "idle".to_string(),
            created_at_ms: 6000,
            updated_at_ms: 6000,
        })
        .await
        .unwrap();
    assert!(store.get_session(&ws, &sess).await.unwrap().is_some());

    store
        .upsert_bond(BondRecord {
            workspace_id: ws.clone(),
            bond_id: "bond_matter_1".to_string(),
            kind: "channel".to_string(),
            endpoint: "http://127.0.0.1:9001".to_string(),
            config: serde_json::json!({"platform": "feishu"}),
            status: "active".to_string(),
            created_at_ms: 7000,
            updated_at_ms: 7000,
        })
        .await
        .unwrap();
    assert_eq!(store.list_bonds(&ws).await.unwrap().len(), 1);

    // 10. Cold Hibernation (`RequiresAction`) + atomic wakeup on isomorphic `user.*_tool_result`
    let park_key = ThreadKey::new(&ws, &sess, "park_thread");
    store.ensure_thread(&park_key, 8000).await.unwrap();
    let p_lease = store
        .acquire_lease(&park_key, 0, "brain_park", 8001, 5000)
        .await
        .unwrap();
    let (p_use, _) = store
        .commit_runner_events(
            &park_key,
            "brain_park",
            p_lease.epoch,
            &[NewEventInput {
                event_id: format!("sevt_{ns}_park_use"),
                event_type: "agent.mcp_tool_use".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({ "call_id": "call_p1" }),
                is_user_input: false,
                created_at_ms: 8002,
            }],
            &ThreadHeadPatch {
                expected_applied_seq: 0,
                next_settled_seq: None,
                next_calls_settled_seq: None,
                next_consumed_input_seq: Some(0),
                next_phase: "waiting_tools".to_string(),
                next_ready_kind: "none".to_string(),
                next_wake_at_ms: None,
                next_open_calls_count: 1,
                next_active_turn_id: Some("turn_park".to_string()),
                now_ms: 8002,
            },
        )
        .await
        .unwrap();
    let parked = store
        .park_thread_for_calls(&park_key, "brain_park", p_lease.epoch, p_use.applied_seq, 0, 1, 8010)
        .await
        .unwrap();
    assert_eq!(parked.phase, "requires_action");
    assert_eq!(parked.ready_kind, "none");
    assert_eq!(parked.open_calls_count, 1);

    // Arriving `user.mcp_tool_result` decrements `open_calls_count` to 0 & atomically wakes thread!
    let (woke, _) = store
        .append_user_events(
            &park_key,
            parked.applied_seq,
            &[NewEventInput {
                event_id: format!("sevt_{ns}_park_res"),
                event_type: "user.mcp_tool_result".to_string(),
                dedupe_key: Some(format!("mcp_result:{ns}:call_p1")),
                payload: serde_json::json!({ "call_id": "call_p1", "status": "ok" }),
                is_user_input: true,
                created_at_ms: 8500,
            }],
            8500,
        )
        .await
        .unwrap();
    assert_eq!(woke.phase, "idle");
    assert_eq!(woke.open_calls_count, 0);
    assert_eq!(woke.ready_kind, "immediate");
    assert_eq!(woke.wake_at_ms, Some(8500));

    // 7. Kernel `kv_entries` TTL + atomic Compaction cutover CAS (`INV-S11`) across all 4 dialects!
    let kv_ns = format!("compaction_draft_{ns}");
    let kv_k = format!("ws_{ns}:sess_{ns}:main");
    store
        .put_kv(&kv_ns, &kv_k, &serde_json::json!({ "from_base_seq": 0, "through_seq": 2 }), 9_500)
        .await
        .expect("put_kv");
    assert_eq!(
        store.get_kv(&kv_ns, &kv_k, 9_000).await.unwrap(),
        Some(serde_json::json!({ "from_base_seq": 0, "through_seq": 2 }))
    );
    // Expired TTL returns None
    assert_eq!(store.get_kv(&kv_ns, &kv_k, 9_500).await.unwrap(), None);
    store.delete_kv(&kv_ns, &kv_k).await.expect("delete_kv");
    assert_eq!(store.get_kv(&kv_ns, &kv_k, 8_000).await.unwrap(), None);

    // Compaction cutover on settled thread `main_key` (`applied_seq == settled_seq == calls_settled_seq`)
    let cur_head = store.read_head(&main_key).await.unwrap();
    let cmp_lease = store
        .acquire_lease(&main_key, 2, "runner_cmp", 20_000, 10_000)
        .await
        .expect("acquire lease for compaction");
    let cmp_ev = NewEventInput {
        event_id: format!("sevt_{ns}_cmp_1"),
        event_type: "session.compaction".to_string(),
        dedupe_key: Some(format!("cmp:{ns}:0:{}", cur_head.settled_seq)),
        payload: serde_json::json!({
            "from_base_seq": 0,
            "compacted_through_seq": cur_head.settled_seq,
            "summary": "compacted summary"
        }),
        is_user_input: false,
        created_at_ms: 20_001,
    };
    // Stale expected_base_seq=1 MUST fail CAS!
    let stale_cmp = store
        .commit_compaction_cutover(
            &main_key,
            "runner_cmp",
            cmp_lease.epoch,
            cur_head.applied_seq,
            1,
            cur_head.settled_seq,
            &cmp_ev,
            20_001,
        )
        .await;
    assert!(matches!(stale_cmp, Err(StorageError::CasConflict { .. })));

    // Valid compaction cutover succeeds atomically and advances `base_seq` + `applied_seq`!
    let (cmp_head, cmp_rec) = store
        .commit_compaction_cutover(
            &main_key,
            "runner_cmp",
            cmp_lease.epoch,
            cur_head.applied_seq,
            0,
            cur_head.settled_seq,
            &cmp_ev,
            20_002,
        )
        .await
        .expect("commit_compaction_cutover");
    assert_eq!(cmp_head.base_seq, cur_head.settled_seq);
    assert_eq!(cmp_head.applied_seq, cur_head.applied_seq + 1);
    assert_eq!(cmp_rec.event_type, "session.compaction");

    // Monotonicity: trying to move `base_seq` backward MUST fail CAS!
    let back_ev = NewEventInput {
        event_id: format!("sevt_{ns}_cmp_back"),
        event_type: "session.compaction".to_string(),
        dedupe_key: None,
        payload: serde_json::json!({}),
        is_user_input: false,
        created_at_ms: 20_003,
    };
    assert!(matches!(
        store
            .commit_compaction_cutover(
                &main_key,
                "runner_cmp",
                cmp_lease.epoch,
                cmp_head.applied_seq,
                cmp_head.base_seq,
                cmp_head.base_seq,
                &back_ev,
                20_003,
            )
            .await,
        Err(StorageError::CasConflict { .. })
    ));

    // 8. Pure Kernel Tables #7 & #8 (`vaults` & `credentials`) CRUD, rotation upsert & tenant isolation!
    let vault = VaultRecord {
        workspace_id: ws.clone(),
        vault_id: format!("vlt_{ns}_1"),
        name: "Production MCP Secrets".to_string(),
        created_at_ms: 30_000,
        updated_at_ms: 30_000,
    };
    let created_v = store.create_vault(vault.clone()).await.expect("create_vault");
    assert_eq!(created_v.vault_id, vault.vault_id);
    assert!(matches!(
        store.create_vault(vault.clone()).await,
        Err(StorageError::Duplicate(_))
    ));
    assert_eq!(store.list_vaults(&ws).await.unwrap().len(), 1);
    assert!(store.get_vault("ws_other_tenant", &vault.vault_id).await.unwrap().is_none());

    let cred_v1 = CredentialRecord {
        workspace_id: ws.clone(),
        vault_id: vault.vault_id.clone(),
        credential_id: format!("cred_{ns}_gh"),
        kind: "bearer".to_string(),
        display_name: "GitHub MCP Token".to_string(),
        ciphertext: "{\"v\":1,\"ciphertext\":\"sealed_v1\"}".to_string(),
        created_at_ms: 30_010,
        updated_at_ms: 30_010,
    };
    let saved1 = store.upsert_credential(cred_v1.clone()).await.expect("upsert cred v1");
    assert_eq!(saved1.ciphertext, cred_v1.ciphertext);

    // Rotation upsert updates ciphertext & updated_at_ms while preserving original created_at_ms
    let cred_v2 = CredentialRecord {
        ciphertext: "{\"v\":1,\"ciphertext\":\"sealed_v2\"}".to_string(),
        updated_at_ms: 30_500,
        created_at_ms: 30_500,
        ..cred_v1.clone()
    };
    let saved2 = store.upsert_credential(cred_v2).await.expect("rotate cred v2");
    assert_eq!(saved2.ciphertext, "{\"v\":1,\"ciphertext\":\"sealed_v2\"}");
    assert_eq!(saved2.created_at_ms, 30_010);
    assert_eq!(saved2.updated_at_ms, 30_500);

    // Cross-tenant isolation on credential lookup
    assert!(
        store
            .get_credential("ws_other_tenant", &vault.vault_id, &cred_v1.credential_id)
            .await
            .unwrap()
            .is_none()
    );
    assert_eq!(
        store.list_credentials(&ws, &vault.vault_id).await.unwrap().len(),
        1
    );
    assert!(
        store
            .delete_credential(&ws, &vault.vault_id, &cred_v1.credential_id)
            .await
            .unwrap()
    );
    assert!(
        !store
            .delete_credential(&ws, &vault.vault_id, &cred_v1.credential_id)
            .await
            .unwrap()
    );
    assert!(
        store
            .get_credential(&ws, &vault.vault_id, &cred_v1.credential_id)
            .await
            .unwrap()
            .is_none()
    );
}
