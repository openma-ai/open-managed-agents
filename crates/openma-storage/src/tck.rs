//! Unified Storage Differential Conformance TCK (Slot 5).
//!
//! Runs the exact same adversarial concurrency, epoch-fence, atomic rollback,
//! concurrent steering liveness, cross-thread watermark vector, and same-second
//! millisecond pagination tests against ANY `StoragePort` implementation.

use openma_core::protocol::{
    AgentRecord, BondRecord, CredentialRecord, FileRecord, MemoryStoreRecord, SessionRecord,
    SessionWatermarkVector, UsageEventRecord, VaultRecord,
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
        .acquire_lease(&main_key, 0, "controller_a", 1020, 5000)
        .await
        .unwrap();
    assert_eq!(lease_a.epoch, 1);
    assert!(matches!(
        store.acquire_lease(&main_key, 1, "controller_b", 2000, 5000).await,
        Err(StorageError::CasConflict { .. })
    ));

    let renewed = store
        .renew_lease(&main_key, 1, "controller_a", 2000, 5000)
        .await
        .unwrap();
    assert_eq!(renewed.lease_expires_at_ms, 7000);
    assert!(matches!(
        store.renew_lease(&main_key, 1, "controller_b", 2100, 5000).await,
        Err(StorageError::LeaseFenceRejected { expected_epoch: 1 })
    ));

    // 4. Concurrent steering input #2 while controller_a holds epoch 1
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
            "controller_a",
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
        .settle_thread(&main_key, "controller_a", 1, 3, 1, 2300)
        .await
        .unwrap();
    assert_eq!(settled.phase, "idle");
    assert_eq!(settled.settled_seq, 3);
    assert_eq!(settled.calls_settled_seq, 3);
    assert_eq!(settled.ready_kind, "immediate");
    assert_eq!(settled.wake_at_ms, Some(2300));

    // 7. Runner B acquires epoch 2; stale Runner A epoch 1 write MUST be rejected atomically
    let lease_b = store
        .acquire_lease(&main_key, 1, "controller_b", 2301, 5000)
        .await
        .unwrap();
    assert_eq!(lease_b.epoch, 2);

    let zombie_write = store
        .commit_runner_events(
            &main_key,
            "controller_a",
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
            archived_at_ms: None,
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
            archived_at_ms: None,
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
            archived_at_ms: None,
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
        .acquire_lease(&park_key, 0, "controller_park", 8001, 5000)
        .await
        .unwrap();
    let (p_use, _) = store
        .commit_runner_events(
            &park_key,
            "controller_park",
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
        .park_thread_for_calls(&park_key, "controller_park", p_lease.epoch, p_use.applied_seq, 0, 1, 8010)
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

    // 9. Remaining Pure Kernel Tables (#9-#14 & #16): Skills, Files, Strong-Consistent Memory Audit, Usage Metering!
    let (sk1, sv1) = store
        .upsert_skill_version(
            &ws,
            &format!("sk_{ns}_1"),
            "Rust FVDD Skill",
            "blob://sk/v1",
            "sha_sk_v1",
            40_000,
        )
        .await
        .expect("upsert skill v1");
    assert_eq!(sk1.latest_version, 1);
    assert_eq!(sv1.version, 1);
    let (sk2, sv2) = store
        .upsert_skill_version(
            &ws,
            &sk1.skill_id,
            "Rust FVDD Skill v2",
            "blob://sk/v2",
            "sha_sk_v2",
            40_010,
        )
        .await
        .expect("upsert skill v2");
    assert_eq!(sk2.latest_version, 2);
    assert_eq!(sv2.version, 2);
    assert_eq!(store.list_skills(&ws).await.unwrap().len(), 1);
    assert_eq!(store.list_skill_versions(&ws, &sk1.skill_id).await.unwrap().len(), 2);

    let file = FileRecord {
        workspace_id: ws.clone(),
        file_id: format!("file_{ns}_1"),
        filename: "spec.md".to_string(),
        mime_type: "text/markdown".to_string(),
        size_bytes: 128,
        blob_key: "blob://files/spec".to_string(),
        sha256: "sha_file_1".to_string(),
        created_at_ms: 40_100,
    };
    store.create_file(file.clone()).await.expect("create_file");
    assert_eq!(store.get_file(&ws, &file.file_id).await.unwrap(), Some(file.clone()));
    assert_eq!(store.list_files(&ws).await.unwrap().len(), 1);

    let ms = MemoryStoreRecord {
        workspace_id: ws.clone(),
        store_id: format!("ms_{ns}_1"),
        name: "Agent Architecture Memory".to_string(),
        description: Some("Strong-consistent versioned notes".to_string()),
        created_at_ms: 40_200,
        updated_at_ms: 40_200,
    };
    store.create_memory_store(ms.clone()).await.expect("create_memory_store");
    assert_eq!(store.list_memory_stores(&ws).await.unwrap().len(), 1);

    // CAS v0 -> v1 create
    let (m1, mv1) = store
        .write_memory_cas(
            &ws,
            &ms.store_id,
            &format!("mem_{ns}_1"),
            "/notes/arch.md",
            None,
            &format!("mver_{ns}_1"),
            "v1 body",
            "sha_m1",
            40_210,
        )
        .await
        .expect("write_memory_cas v1");
    assert_eq!(m1.version, 1);
    assert_eq!(mv1.version, 1);

    // Stale expected_version=0 MUST conflict (`INV-S12`)!
    assert!(matches!(
        store
            .write_memory_cas(
                &ws,
                &ms.store_id,
                &format!("mem_{ns}_dup"),
                "/notes/arch.md",
                Some(0),
                &format!("mver_{ns}_stale"),
                "stale overwrite",
                "sha_stale",
                40_215,
            )
            .await,
        Err(StorageError::CasConflict { .. })
    ));

    // Exact expected_version=1 -> v2 succeeds and appends immutable audit version 2!
    let (m2, mv2) = store
        .write_memory_cas(
            &ws,
            &ms.store_id,
            &m1.memory_id,
            "/notes/arch.md",
            Some(1),
            &format!("mver_{ns}_2"),
            "v2 body updated",
            "sha_m2",
            40_220,
        )
        .await
        .expect("write_memory_cas v2");
    assert_eq!(m2.version, 2);
    assert_eq!(m2.memory_id, m1.memory_id);
    assert_eq!(mv2.version, 2);
    assert_eq!(
        store.list_memory_versions(&ws, &ms.store_id, &m1.memory_id).await.unwrap().len(),
        2
    );

    // Absorbing audit redaction of v1 nulls inline_content & content_sha256 permanently!
    let red1 = store
        .redact_memory_version(&ws, &ms.store_id, &mv1.version_id, 40_300)
        .await
        .unwrap()
        .expect("redacted v1");
    assert_eq!(red1.inline_content, None);
    assert_eq!(red1.content_sha256, None);
    assert_eq!(red1.redacted_at_ms, Some(40_300));
    // Re-redacting is idempotent & preserves original redacted_at_ms
    let red1_again = store
        .redact_memory_version(&ws, &ms.store_id, &mv1.version_id, 40_999)
        .await
        .unwrap()
        .expect("redacted v1 idempotent");
    assert_eq!(red1_again.redacted_at_ms, Some(40_300));

    // Usage metering ledger (#16)
    let ue = UsageEventRecord {
        workspace_id: ws.clone(),
        usage_event_id: format!("ue_{ns}_1"),
        session_id: sess.clone(),
        thread_id: "main".to_string(),
        provider: "anthropic".to_string(),
        model: "claude-sonnet-4-6".to_string(),
        input_tokens: 1200,
        output_tokens: 300,
        cost_picodollars: 8_100_000_000,
        created_at_ms: 40_400,
    };
    store.record_usage_event(ue.clone()).await.expect("record_usage_event");
    assert_eq!(store.list_usage_events(&ws, Some(&sess)).await.unwrap(), vec![ue]);
    assert_eq!(store.list_usage_events(&ws, Some("sess_other")).await.unwrap().len(), 0);

    // 10. Cold-tiering archive watermark CAS & physical GC (`INV-S14`) across all 4 dialects!
    // At this point `main_key` has `applied_seq == 4`, `base_seq == 3`, `settled_seq == 4`,
    // `phase == "idle"`, `open_calls_count == 0`, `archived_seq == 0`.
    let pre_arc = store.read_head(&main_key).await.unwrap();
    assert_eq!(pre_arc.archived_seq, 0);
    assert_eq!(pre_arc.archive_manifest_key, None);

    // (a) Active mode MUST reject crossing `base_seq` (`applied_seq=4 > base_seq=3`)!
    assert!(matches!(
        store
            .commit_archive_watermark(
                &main_key,
                0,
                pre_arc.applied_seq,
                "events/bad/manifest.json",
                false,
                50_000,
            )
            .await,
        Err(StorageError::CasConflict { .. })
    ));

    // (b) Active mode accepts advancing `archived_seq = base_seq` (`0 -> 3`) and GC deletes ONLY `<= 3`!
    let arc1 = store
        .commit_archive_watermark(
            &main_key,
            0,
            pre_arc.base_seq,
            &format!("events/{ws}/{sess}/main/manifest-3.json"),
            false,
            50_010,
        )
        .await
        .expect("active commit_archive_watermark");
    assert_eq!(arc1.archived_seq, pre_arc.base_seq);
    assert_eq!(
        arc1.archive_manifest_key.as_deref(),
        Some(format!("events/{ws}/{sess}/main/manifest-3.json").as_str())
    );

    // Stale expected_archived_seq=0 MUST conflict!
    assert!(matches!(
        store
            .commit_archive_watermark(
                &main_key,
                0,
                pre_arc.applied_seq,
                "events/stale/manifest.json",
                true,
                50_015,
            )
            .await,
        Err(StorageError::CasConflict { .. })
    ));

    let deleted1 = store.gc_archived_events(&main_key).await.expect("gc_archived_events active");
    assert_eq!(deleted1, pre_arc.base_seq);
    let hot_after_active = store.list_thread_events(&main_key, 0).await.unwrap();
    assert_eq!(
        hot_after_active.len(),
        1,
        "only seq 4 (session.compaction > base_seq) must remain in hot SQL"
    );
    assert_eq!(hot_after_active[0].thread_seq, pre_arc.applied_seq);

    // (c) Dormant full freeze candidate discovery & full freeze to 0 hot rows!
    let sess_threads = store.list_session_threads(&ws, &sess).await.unwrap();
    assert!(sess_threads.iter().any(|h| h.thread_id == "main"));
    let freeze_candidates = store
        .list_dormant_freeze_candidates(50_015, 32)
        .await
        .unwrap();
    assert!(
        freeze_candidates.iter().any(|(k, _)| k == &main_key),
        "idle main thread with applied_seq > archived_seq must appear in dormant freeze candidates"
    );

    let arc2 = store
        .commit_archive_watermark(
            &main_key,
            pre_arc.base_seq,
            pre_arc.applied_seq,
            &format!("events/{ws}/{sess}/main/manifest-4.json"),
            true,
            50_020,
        )
        .await
        .expect("dormant freeze commit_archive_watermark");
    assert_eq!(arc2.archived_seq, pre_arc.applied_seq);
    assert_eq!(
        arc2.phase, "frozen",
        "dormant full freeze must transition phase -> 'frozen' to keep idx_st_phase_updated clean"
    );
    // Once frozen, main_key MUST no longer appear in dormant freeze candidates!
    let post_freeze_candidates = store
        .list_dormant_freeze_candidates(99_999, 32)
        .await
        .unwrap();
    assert!(!post_freeze_candidates.iter().any(|(k, _)| k == &main_key));
    let deleted2 = store.gc_archived_events(&main_key).await.expect("gc_archived_events freeze");
    assert_eq!(deleted2, 1);
    assert!(
        store.list_thread_events(&main_key, 0).await.unwrap().is_empty(),
        "dormant full freeze + GC must leave 0 hot SQL event rows"
    );
    // Idempotent second GC deletes 0 rows
    assert_eq!(store.gc_archived_events(&main_key).await.unwrap(), 0);

    // (d) Appending a new user event to a 'frozen' thread atomically wakes phase 'frozen' -> 'idle' + ready_kind='immediate'
    let (woke_frozen, _) = store
        .append_user_events(
            &main_key,
            arc2.applied_seq,
            &[NewEventInput {
                event_id: format!("ev_wake_frozen_{ws}"),
                event_type: "user.message".into(),
                dedupe_key: Some("shared_call_dedupe".into()),
                payload: serde_json::json!({ "text": "wake from frozen" }),
                is_user_input: true,
                created_at_ms: 50_030,
            }],
            50_030,
        )
        .await
        .expect("append_user_events must wake frozen thread");
    assert_eq!(woke_frozen.phase, "idle");
    assert_eq!(woke_frozen.ready_kind, "immediate");

    // (e) Thread-scoped `uk_se_dedupe_key`: a sibling child thread MAY reuse the same `dedupe_key`
    //     without colliding across threads!
    let sub_dedupe_key = ThreadKey::new(&ws, &sess, "sub_dedupe");
    store.ensure_thread(&sub_dedupe_key, 50_031).await.unwrap();
    let (sub_head, sub_evs) = store
        .append_user_events(
            &sub_dedupe_key,
            0,
            &[NewEventInput {
                event_id: format!("ev_sub_dedupe_{ws}"),
                event_type: "user.message".into(),
                dedupe_key: Some("shared_call_dedupe".into()),
                payload: serde_json::json!({ "text": "isolated thread dedupe" }),
                is_user_input: true,
                created_at_ms: 50_032,
            }],
            50_032,
        )
        .await
        .expect("same dedupe_key on distinct thread must succeed");
    assert_eq!(sub_head.applied_seq, 1);
    assert_eq!(sub_evs.len(), 1);

    // 13. Full CMA v1 Lifecycle CRUD parity across InMemory + SQLite + PostgreSQL + MySQL
    let upd_agt = store
        .update_agent(
            &ws,
            "agt_a",
            Some("Agent A v2"),
            None,
            Some("gpt-5.4"),
            None,
            Some(serde_json::json!({"updated": true})),
            60_000,
        )
        .await
        .unwrap()
        .expect("update_agent ok");
    assert_eq!(upd_agt.version, 2);
    assert_eq!(upd_agt.name, "Agent A v2");
    assert_eq!(upd_agt.model, "gpt-5.4");
    let agt_vers = store.list_agent_versions(&ws, "agt_a").await.unwrap();
    assert_eq!(agt_vers.len(), 2);
    assert_eq!(agt_vers[0].version, 1);
    assert_eq!(agt_vers[1].version, 2);
    let arch_agt = store
        .archive_agent(&ws, "agt_a", 60_001)
        .await
        .unwrap()
        .expect("archive_agent ok");
    assert_eq!(arch_agt.archived_at_ms, Some(60_001));

    let upd_sess = store
        .update_session(&ws, &sess, serde_json::json!({"title": "Updated", "resources": []}), 60_002)
        .await
        .unwrap()
        .expect("update_session ok");
    assert_eq!(upd_sess.config["title"], "Updated");
    let arch_sess = store
        .archive_session(&ws, &sess, 60_003)
        .await
        .unwrap()
        .expect("archive_session ok");
    assert_eq!(arch_sess.status, "archived");
    assert!(store.delete_session(&ws, &sess).await.unwrap());
    assert!(store.get_session(&ws, &sess).await.unwrap().is_none());

    // Bonds get & delete (powers /v1/environments)
    let env_bond = BondRecord {
        workspace_id: ws.clone(),
        bond_id: "env_tck_1".into(),
        kind: "environment_template".into(),
        endpoint: "local".into(),
        config: serde_json::json!({"name": "Default", "prep_strategy": "build_kit_first"}),
        status: "active".into(),
        created_at_ms: 60_010,
        updated_at_ms: 60_010,
    };
    store.upsert_bond(env_bond).await.unwrap();
    assert!(store.get_bond(&ws, "env_tck_1").await.unwrap().is_some());
    assert!(store.delete_bond(&ws, "env_tck_1").await.unwrap());
    assert!(store.get_bond(&ws, "env_tck_1").await.unwrap().is_none());

    // Vault update + cascading delete
    store
        .create_vault(VaultRecord {
            workspace_id: ws.clone(),
            vault_id: "vlt_del".into(),
            name: "V1".into(),
            created_at_ms: 60_020,
            updated_at_ms: 60_020,
        })
        .await
        .unwrap();
    let v_upd = store
        .update_vault(&ws, "vlt_del", "V2", 60_021)
        .await
        .unwrap()
        .expect("update_vault ok");
    assert_eq!(v_upd.name, "V2");
    assert!(store.delete_vault(&ws, "vlt_del").await.unwrap());
    assert!(store.get_vault(&ws, "vlt_del").await.unwrap().is_none());

    // Skill get / get_version / delete_version / delete
    let (_sk, skv1) = store
        .upsert_skill_version(&ws, "sk_del", "Sk1", "k1", "sha1", 60_030)
        .await
        .unwrap();
    let (_sk2, _skv2) = store
        .upsert_skill_version(&ws, "sk_del", "Sk1", "k2", "sha2", 60_031)
        .await
        .unwrap();
    assert!(store.get_skill(&ws, "sk_del").await.unwrap().is_some());
    assert_eq!(
        store.get_skill_version(&ws, "sk_del", skv1.version).await.unwrap().unwrap().sha256,
        "sha1"
    );
    assert!(store.delete_skill_version(&ws, "sk_del", 1).await.unwrap());
    assert!(store.get_skill_version(&ws, "sk_del", 1).await.unwrap().is_none());
    assert!(store.delete_skill(&ws, "sk_del").await.unwrap());
    assert!(store.get_skill(&ws, "sk_del").await.unwrap().is_none());

    // File delete
    store
        .create_file(FileRecord {
            workspace_id: ws.clone(),
            file_id: "file_del".into(),
            filename: "tmp.txt".into(),
            mime_type: "text/plain".into(),
            size_bytes: 3,
            blob_key: "b".into(),
            sha256: "s".into(),
            created_at_ms: 60_040,
        })
        .await
        .unwrap();
    assert!(store.delete_file(&ws, "file_del").await.unwrap());
    assert!(store.get_file(&ws, "file_del").await.unwrap().is_none());

    // Memory Store update + Memory get_by_id + delete + Store cascading delete
    store
        .create_memory_store(MemoryStoreRecord {
            workspace_id: ws.clone(),
            store_id: "ms_del".into(),
            name: "MS1".into(),
            description: None,
            created_at_ms: 60_050,
            updated_at_ms: 60_050,
        })
        .await
        .unwrap();
    let ms_upd = store
        .update_memory_store(&ws, "ms_del", Some("MS2"), Some(Some("Desc")), 60_051)
        .await
        .unwrap()
        .expect("update_memory_store ok");
    assert_eq!(ms_upd.name, "MS2");
    assert_eq!(ms_upd.description.as_deref(), Some("Desc"));
    let (mem_del, _) = store
        .write_memory_cas(&ws, "ms_del", "mem_del_1", "notes/a.md", None, "mv_1", "hi", "sha", 60_052)
        .await
        .unwrap();
    assert!(store.get_memory_by_id(&ws, "ms_del", &mem_del.memory_id).await.unwrap().is_some());
    assert!(store.delete_memory(&ws, "ms_del", &mem_del.memory_id).await.unwrap());
    assert!(store.get_memory_by_id(&ws, "ms_del", &mem_del.memory_id).await.unwrap().is_none());
    assert!(store.delete_memory_store(&ws, "ms_del").await.unwrap());
    assert!(store.get_memory_store(&ws, "ms_del").await.unwrap().is_none());
}
