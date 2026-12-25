use std::sync::Arc;

use openma_core::pomdp::{
    Budget, CompactionCheckpoint, History, ShieldLevel, TieringOperation,
    reconstruct_episode_with_checkpoint,
};
use openma_storage::memory::InMemoryStorage;
use openma_storage::sqlx_store::SqlxSqliteStorage;
use openma_storage::{
    BlobStorePort, EventLogTieringService, InMemoryBlobStore, LocalFsBlobStore, NewEventInput,
    StoragePort, ThreadKey,
};

async fn run_cold_tiering_e2e(
    storage: Arc<dyn StoragePort>,
    blobs: Arc<dyn BlobStorePort>,
    ns: &str,
) {
    let tiering = EventLogTieringService::new(storage.clone(), blobs.clone());
    let key = ThreadKey::new(format!("ws_{ns}"), format!("sess_{ns}"), "main");
    storage.ensure_thread(&key, 1_000).await.unwrap();

    // 1. Turn 1: append user message + tool_use + tool_result + assistant reply, then settle
    let (h1, _) = storage
        .append_user_events(
            &key,
            0,
            &[
                NewEventInput {
                    event_id: format!("ev_{ns}_1"),
                    event_type: "user.message".into(),
                    dedupe_key: None,
                    payload: serde_json::json!({ "text": "Inspect Cargo.toml" }),
                    is_user_input: true,
                    created_at_ms: 1_010,
                },
                NewEventInput {
                    event_id: format!("ev_{ns}_2"),
                    event_type: "agent.tool_use".into(),
                    dedupe_key: None,
                    payload: serde_json::json!({ "call_id": "c1", "name": "read_file" }),
                    is_user_input: false,
                    created_at_ms: 1_020,
                },
                NewEventInput {
                    event_id: format!("ev_{ns}_3"),
                    event_type: "agent.tool_result".into(),
                    dedupe_key: None,
                    payload: serde_json::json!({ "call_id": "c1", "name": "read_file", "ok": true }),
                    is_user_input: false,
                    created_at_ms: 1_030,
                },
                NewEventInput {
                    event_id: format!("ev_{ns}_4"),
                    event_type: "agent.message".into(),
                    dedupe_key: None,
                    payload: serde_json::json!({ "text": "Cargo.toml inspected." }),
                    is_user_input: false,
                    created_at_ms: 1_040,
                },
            ],
            1_040,
        )
        .await
        .unwrap();
    let lease1 = storage
        .acquire_lease(&key, 0, "ctrl_1", 1_050, 10_000)
        .await
        .unwrap();
    let settled1 = storage
        .settle_thread(&key, "ctrl_1", lease1.epoch, h1.applied_seq, 1, 1_060)
        .await
        .unwrap();
    assert_eq!(settled1.applied_seq, 4);
    assert_eq!(settled1.settled_seq, 4);

    // 2. Run compaction #1 with deterministic CompactionCheckpoint (base_seq = 4, compaction event at seq = 5)
    let cp1 = CompactionCheckpoint {
        cumulative_spent_steps: 7,
        cumulative_spent_cost_picodollars: 4_200_000_000,
        mcp_window_gen: 2,
        active_options: vec!["skill_rust".into()],
    };
    let lease2 = storage
        .acquire_lease(&key, lease1.epoch, "ctrl_1", 1_070, 10_000)
        .await
        .unwrap();
    let (cmp1_head, _) = storage
        .commit_compaction_cutover(
            &key,
            "ctrl_1",
            lease2.epoch,
            4,
            0,
            4,
            &NewEventInput {
                event_id: format!("ev_{ns}_5_cmp"),
                event_type: "session.compaction".into(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "from_base_seq": 0,
                    "compacted_through_seq": 4,
                    "summary": "Summary #1: inspected Cargo.toml",
                    "checkpoint": cp1,
                }),
                is_user_input: false,
                created_at_ms: 1_075,
            },
            1_075,
        )
        .await
        .unwrap();
    assert_eq!(cmp1_head.base_seq, 4);
    assert_eq!(cmp1_head.applied_seq, 5);
    storage
        .settle_thread(&key, "ctrl_1", lease2.epoch, 5, 1, 1_080)
        .await
        .unwrap();

    // 3. Active Partial Offload #1: uploads [1..=4] to BlobStore, advances archived_seq=4, GCs 4 hot rows!
    let off1 = tiering
        .offload_active_prefix(&key, 1_090)
        .await
        .unwrap()
        .expect("active offload #1 must run");
    assert_eq!(off1.operation, TieringOperation::ActivePrefixOffload);
    assert_eq!(off1.archived_from_seq, 1);
    assert_eq!(off1.archived_to_seq, 4);
    assert_eq!(off1.gc_deleted_rows, 4);
    assert_eq!(off1.head.archived_seq, 4);
    assert!(off1.head.archive_manifest_key.is_some());

    // Hot SQL MUST still hold seq=5 (`session.compaction`) so active inference does ZERO cold reads!
    let hot_win1 = tiering.hydrate_window_for_inference(&key).await.unwrap();
    assert_eq!(
        hot_win1.cold_segments_fetched, 0,
        "ActiveHot inference window must perform ZERO cold object reads"
    );
    assert_eq!(
        hot_win1.summary.as_deref(),
        Some("Summary #1: inspected Cargo.toml")
    );
    assert_eq!(hot_win1.checkpoint, Some(cp1.clone()));
    let ep1 = reconstruct_episode_with_checkpoint(
        "ep_hot",
        1,
        ShieldLevel::Standard,
        Budget::new(20, 10_000_000_000),
        hot_win1.checkpoint.as_ref(),
        &History::new("main"),
    );
    assert_eq!(ep1.budget.spent_steps, 7);
    assert_eq!(ep1.budget.spent_cost_picodollars, 4_200_000_000);

    // 4. Turn 2 (no tool events, only user + assistant messages) -> Compaction #2 -> Active Offload #2
    //    Creates Segment 2 (`[5..=7]`) WITHOUT `agent.tool_result` to verify Parquet-style Zone Map pruning!
    storage
        .append_user_events(
            &key,
            5,
            &[
                NewEventInput {
                    event_id: format!("ev_{ns}_6"),
                    event_type: "user.message".into(),
                    dedupe_key: None,
                    payload: serde_json::json!({ "text": "Summarize findings" }),
                    is_user_input: true,
                    created_at_ms: 2_010,
                },
                NewEventInput {
                    event_id: format!("ev_{ns}_7"),
                    event_type: "agent.message".into(),
                    dedupe_key: None,
                    payload: serde_json::json!({ "text": "All pure Rust crates." }),
                    is_user_input: false,
                    created_at_ms: 2_020,
                },
            ],
            2_020,
        )
        .await
        .unwrap();
    let lease3 = storage
        .acquire_lease(&key, lease2.epoch, "ctrl_2", 2_030, 10_000)
        .await
        .unwrap();
    storage
        .settle_thread(&key, "ctrl_2", lease3.epoch, 7, 6, 2_040)
        .await
        .unwrap();

    let cp2 = CompactionCheckpoint {
        cumulative_spent_steps: 9,
        cumulative_spent_cost_picodollars: 5_100_000_000,
        mcp_window_gen: 3,
        active_options: vec!["skill_rust".into(), "skill_fvdd".into()],
    };
    let lease4 = storage
        .acquire_lease(&key, lease3.epoch, "ctrl_2", 2_050, 10_000)
        .await
        .unwrap();
    storage
        .commit_compaction_cutover(
            &key,
            "ctrl_2",
            lease4.epoch,
            7,
            4,
            7,
            &NewEventInput {
                event_id: format!("ev_{ns}_8_cmp"),
                event_type: "session.compaction".into(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "from_base_seq": 4,
                    "compacted_through_seq": 7,
                    "summary": "Summary #2: all pure Rust crates",
                    "checkpoint": cp2,
                }),
                is_user_input: false,
                created_at_ms: 2_055,
            },
            2_055,
        )
        .await
        .unwrap();
    storage
        .settle_thread(&key, "ctrl_2", lease4.epoch, 8, 6, 2_060)
        .await
        .unwrap();

    let off2 = tiering
        .offload_active_prefix(&key, 2_070)
        .await
        .unwrap()
        .expect("active offload #2 must run");
    assert_eq!(off2.archived_from_seq, 5);
    assert_eq!(off2.archived_to_seq, 7);
    assert_eq!(off2.gc_deleted_rows, 3);

    // 5. Zone-Map predicate pushdown: filtering for `agent.tool_result` fetches ONLY Segment 1 & skips Segment 2!
    let tool_filter = vec!["agent.tool_result".to_string()];
    let filtered = tiering
        .read_thread_events_tiered(&key, 0, Some(&tool_filter))
        .await
        .unwrap();
    assert_eq!(filtered.cold_segments_fetched, 1);
    assert_eq!(filtered.skipped_segments_by_zone_map, 1);
    assert_eq!(filtered.events.len(), 1);
    assert_eq!(filtered.events[0].thread_seq, 3);

    // Full history read stitches Segments 1 + 2 + hot SQL row 8 into gap-free [1..=8]!
    let full = tiering.read_thread_events_tiered(&key, 0, None).await.unwrap();
    assert_eq!(full.cold_segments_fetched, 2);
    assert_eq!(full.hot_events_read, 1);
    let seqs: Vec<u64> = full.events.iter().map(|e| e.thread_seq).collect();
    assert_eq!(seqs, vec![1, 2, 3, 4, 5, 6, 7, 8]);

    // 6. Dormant Full Cold Freeze: archives remaining row 8 -> GC leaves literally 0 hot SQL rows!
    let frozen = tiering
        .freeze_dormant_thread(&key, 9_000)
        .await
        .unwrap()
        .expect("dormant freeze must succeed on quiescent idle thread");
    assert_eq!(frozen.operation, TieringOperation::DormantFullFreeze);
    assert_eq!(frozen.archived_from_seq, 8);
    assert_eq!(frozen.archived_to_seq, 8);
    assert_eq!(frozen.gc_deleted_rows, 1);
    assert_eq!(frozen.head.archived_seq, 8);
    assert!(frozen.head.needs_lazy_hydration());
    assert!(
        storage.list_thread_events(&key, 0).await.unwrap().is_empty(),
        "frozen thread MUST hold 0 hot SQL event rows"
    );

    // 7. Zero-blocking wake-on-write weeks later -> appends seq=9 directly to hot SQL -> lazy hydration!
    let (woke_head, _) = storage
        .append_user_events(
            &key,
            8,
            &[NewEventInput {
                event_id: format!("ev_{ns}_9_wake"),
                event_type: "user.message".into(),
                dedupe_key: None,
                payload: serde_json::json!({ "text": "Back after 30 days!" }),
                is_user_input: true,
                created_at_ms: 99_000,
            }],
            99_000,
        )
        .await
        .unwrap();
    assert_eq!(woke_head.applied_seq, 9);
    assert_eq!(woke_head.ready_kind, "immediate");
    assert!(woke_head.needs_lazy_hydration());

    // Lazy hydration fetches ONLY Segment 3 (seq 8: session.compaction) + hot SQL seq 9!
    // Segments 1 & 2 (seqs 1..=7 <= base_seq=7) are skipped completely by the Range Zone Map!
    let hydrated = tiering.hydrate_window_for_inference(&key).await.unwrap();
    assert_eq!(
        hydrated.cold_segments_fetched, 1,
        "lazy hydration must fetch ONLY segment covering (base_seq=7, archived_seq=8], skipping older segments"
    );
    assert_eq!(
        hydrated.summary.as_deref(),
        Some("Summary #2: all pure Rust crates")
    );
    assert_eq!(hydrated.checkpoint, Some(cp2));
    assert_eq!(hydrated.active_events.len(), 1);
    assert_eq!(hydrated.active_events[0].thread_seq, 9);
    assert_eq!(
        hydrated.active_events[0].payload["text"],
        "Back after 30 days!"
    );

    // 8. Fail-closed integrity check: tampering with an archived segment MUST be rejected!
    blobs
        .put_blob(&off1.segment_blob_key, b"{\"tampered\":true}\n".to_vec(), "bad")
        .await
        .unwrap();
    let tampered = tiering.read_thread_events_tiered(&key, 0, None).await;
    assert!(
        tampered.is_err(),
        "corrupted cold segment must fail closed on FNV-128 digest verification"
    );
}

#[tokio::test]
async fn event_log_cold_tiering_active_offload_zone_map_freeze_and_lazy_hydrate_in_memory() {
    let storage: Arc<dyn StoragePort> = Arc::new(InMemoryStorage::new());
    let blobs: Arc<dyn BlobStorePort> = Arc::new(InMemoryBlobStore::new());
    run_cold_tiering_e2e(storage, blobs, "mem_tier").await;
}

#[tokio::test]
async fn event_log_cold_tiering_active_offload_zone_map_freeze_and_lazy_hydrate_sqlite_and_local_fs() {
    let dir = std::env::temp_dir().join(format!(
        "openma-v2-tiering-e2e-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    let storage: Arc<dyn StoragePort> = Arc::new(
        SqlxSqliteStorage::connect("sqlite::memory:")
            .await
            .expect("sqlite memory"),
    );
    let blobs: Arc<dyn BlobStorePort> = Arc::new(LocalFsBlobStore::new(&dir).expect("local fs blobs"));
    run_cold_tiering_e2e(storage, blobs, "sqlite_fs").await;
    let _ = std::fs::remove_dir_all(&dir);
}
