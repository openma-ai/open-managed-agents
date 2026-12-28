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

#[tokio::test]
async fn full_stack_s3_sigv4_auto_offload_dormant_freeze_and_lazy_hydrate_controller_e2e() {
    use std::collections::BTreeMap;
    use std::sync::{Mutex, RwLock};
    use std::time::Duration;

    use async_trait::async_trait;
    use axum::Router;
    use axum::body::Bytes;
    use axum::extract::{Path as AxumPath, State};
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::get;
    use openma_core::bonds::ModelDescriptor;
    use openma_core::pomdp::{Belief, Proposal};
    use openma_host::api::{AppState, build_router};
    use openma_host::auth::ApiKeyAuthShell;
    use openma_host::blob_s3::{S3BlobStoreConfig, S3CompatibleBlobStore};
    use openma_host::bond_adapters::LocalEnvironmentBondFactory;
    use openma_host::controller::{ControllerConfig, EpisodeController};
    use openma_host::model_port::{ModelPort, ModelTurnOutput};

    #[derive(Default)]
    struct MockS3State {
        objects: RwLock<BTreeMap<String, Vec<u8>>>,
        sigv4_requests: RwLock<usize>,
    }

    let s3_state = Arc::new(MockS3State::default());
    let s3_app = Router::new()
        .route(
            "/{bucket}/{*key}",
            get(
                |State(st): State<Arc<MockS3State>>,
                 AxumPath((bucket, key)): AxumPath<(String, String)>,
                 headers: HeaderMap| async move {
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if !auth.starts_with("AWS4-HMAC-SHA256 ") {
                        return (StatusCode::FORBIDDEN, Vec::new());
                    }
                    *st.sigv4_requests.write().unwrap() += 1;
                    match st.objects.read().unwrap().get(&format!("{bucket}/{key}")) {
                        Some(bytes) => {
                            if let Some(range) = headers
                                .get("range")
                                .and_then(|v| v.to_str().ok())
                                .and_then(|s| s.strip_prefix("bytes="))
                                && let Some((a, b)) = range.split_once('-')
                                && let (Ok(start), Ok(end)) =
                                    (a.parse::<usize>(), b.parse::<usize>())
                                && end < bytes.len()
                                && start <= end
                            {
                                return (StatusCode::PARTIAL_CONTENT, bytes[start..=end].to_vec());
                            }
                            (StatusCode::OK, bytes.clone())
                        }
                        None => (StatusCode::NOT_FOUND, Vec::new()),
                    }
                },
            )
            .put(
                |State(st): State<Arc<MockS3State>>,
                 AxumPath((bucket, key)): AxumPath<(String, String)>,
                 headers: HeaderMap,
                 body: Bytes| async move {
                    let auth = headers
                        .get("authorization")
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if !auth.starts_with("AWS4-HMAC-SHA256 ") {
                        return StatusCode::FORBIDDEN;
                    }
                    *st.sigv4_requests.write().unwrap() += 1;
                    st.objects
                        .write()
                        .unwrap()
                        .insert(format!("{bucket}/{key}"), body.to_vec());
                    StatusCode::OK
                },
            ),
        )
        .with_state(s3_state.clone());

    let s3_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let s3_addr = s3_listener.local_addr().unwrap();
    let s3_srv = tokio::spawn(async move {
        let _ = axum::serve(s3_listener, s3_app).await;
    });

    struct RecordingModelPort {
        beliefs: Mutex<Vec<Belief>>,
    }

    #[async_trait]
    impl ModelPort for RecordingModelPort {
        async fn select_next(
            &self,
            _descriptor: &ModelDescriptor,
            belief: &Belief,
            _step_index: usize,
        ) -> Result<ModelTurnOutput, String> {
            self.beliefs.lock().unwrap().push(belief.clone());
            let prompt = belief
                .projected_context
                .get("last_user_prompt")
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let has_summary = belief
                .projected_context
                .get("compaction_summary")
                .and_then(|v| v.as_str())
                .is_some();
            Ok(ModelTurnOutput {
                proposal: Proposal::Terminate {
                    output: serde_json::json!({
                        "text": format!("reply({prompt}) summary={has_summary}"),
                    }),
                },
                input_tokens: 100,
                output_tokens: 20,
                cache_read_input_tokens: 0,
                cache_creation_input_tokens: 0,
            })
        }
    }

    let storage: Arc<dyn StoragePort> = Arc::new(
        SqlxSqliteStorage::connect("sqlite::memory:")
            .await
            .expect("sqlite memory"),
    );
    let s3_blobs: Arc<dyn BlobStorePort> = Arc::new(
        S3CompatibleBlobStore::new(S3BlobStoreConfig {
            endpoint: format!("http://{s3_addr}"),
            bucket: "openma-r2-e2e".to_string(),
            region: "auto".to_string(),
            access_key_id: "AKIA_E2E".to_string(),
            secret_access_key: "SECRET_E2E".to_string(),
            session_token: None,
            key_prefix: Some("v2".to_string()),
            path_style: true,
            request_timeout: Duration::from_secs(5),
            max_attempts: 2,
        })
        .unwrap(),
    );

    let api_key = "oma_s3_e2e";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_s3", "op"));
    let state = AppState::new(storage.clone(), auth).with_blob_store(s3_blobs.clone());
    let model_port = Arc::new(RecordingModelPort {
        beliefs: Mutex::new(Vec::new()),
    });
    let workdir = std::env::temp_dir().join(format!("openma-s3-e2e-wd-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&workdir);

    let mut cfg = ControllerConfig::default();
    cfg.owner_id = "ctrl_s3_e2e".to_string();
    cfg.poll_interval = Duration::from_millis(15);
    cfg.auto_offload_on_compaction = true;

    let controller = Arc::new(
        EpisodeController::new(
            storage.clone(),
            state.doorbell.clone(),
            state.controller_wake.clone(),
            model_port.clone(),
            Arc::new(LocalEnvironmentBondFactory::new(workdir.clone())),
            cfg,
        )
        .with_blob_store(s3_blobs.clone()),
    );
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let ctrl_task = tokio::spawn(controller.run_until(async move {
        let _ = shutdown_rx.await;
    }));

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base = format!("http://{addr}");
    let http = reqwest::Client::new();

    // 1. Create Agent + Session + Run Turn 1
    let agt: serde_json::Value = http
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "name": "S3 Tiered Agent",
            "provider": "local-demo",
            "model": "local-demo-v2"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sess: serde_json::Value = http
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({ "agent_id": agt["agent_id"] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let session_id = sess["session_id"].as_str().unwrap().to_string();
    let key = ThreadKey::new("ws_s3", &session_id, "main");

    http.post(format!("{base}/v1/sessions/{session_id}/events"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "turn one" } }]
        }))
        .send()
        .await
        .unwrap();

    // Wait for Turn 1 to settle
    for _ in 0..80 {
        let h = storage.read_head(&key).await.unwrap();
        if h.phase == "idle" && h.consumed_input_seq >= 1 && h.settled_seq == h.applied_seq {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    // 2. Explicit `/compact` -> auto-offloads compacted prefix to S3 via SigV4!
    let cmp_resp = http
        .post(format!("{base}/v1/sessions/{session_id}/compact"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({ "thread_id": "main" }))
        .send()
        .await
        .unwrap();
    assert_eq!(cmp_resp.status(), 202);

    let mut head_after_cmp = storage.read_head(&key).await.unwrap();
    for _ in 0..80 {
        head_after_cmp = storage.read_head(&key).await.unwrap();
        if head_after_cmp.base_seq > 0
            && head_after_cmp.archived_seq == head_after_cmp.base_seq
            && head_after_cmp.phase == "idle"
            && head_after_cmp.settled_seq == head_after_cmp.applied_seq
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert!(head_after_cmp.base_seq > 0, "compaction must advance base_seq");
    assert_eq!(
        head_after_cmp.archived_seq, head_after_cmp.base_seq,
        "auto_offload_on_compaction MUST automatically offload [1..=base_seq] to S3!"
    );
    assert!(
        *s3_state.sigv4_requests.read().unwrap() >= 2,
        "mock S3 server must have received SigV4 PUTs for segment + manifest"
    );

    // 3. Sweep dormant threads via `/v1/internal/tiering/sweep` -> freezes down to 0 hot SQL rows!
    let sweep_res: serde_json::Value = http
        .post(format!("{base}/v1/internal/tiering/sweep"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({ "idle_after_ms": 0, "limit": 16 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sweep_res["frozen_count"], 1);
    assert!(
        storage.list_thread_events(&key, 0).await.unwrap().is_empty(),
        "frozen session MUST consume 0 hot SQL rows!"
    );

    // 4. `GET /v1/sessions/:id/events` transparently stitches cold S3 segments back into gap-free stream!
    let full_page: serde_json::Value = http
        .get(format!("{base}/v1/sessions/{session_id}/events"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let seqs: Vec<u64> = full_page["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["thread_seq"].as_u64().unwrap())
        .collect();
    let head_frozen = storage.read_head(&key).await.unwrap();
    let expected_seqs: Vec<u64> = (1..=head_frozen.applied_seq).collect();
    assert_eq!(
        seqs, expected_seqs,
        "HTTP API must transparently stitch 100% of archived S3 events with zero gaps"
    );

    // Filtered read (`?types=agent.message`) uses Zone-Map predicate pushdown over S3!
    let filtered_page: serde_json::Value = http
        .get(format!(
            "{base}/v1/sessions/{session_id}/events?types=agent.message"
        ))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let agent_msgs = filtered_page["data"].as_array().unwrap();
    assert_eq!(agent_msgs.len(), 1);
    assert_eq!(agent_msgs[0]["event_type"], "agent.message");

    // 5. Wake-on-write on 0-hot-row frozen session -> Controller transparently lazy-hydrates from S3!
    let wake_resp = http
        .post(format!("{base}/v1/sessions/{session_id}/events"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "turn two after freeze" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(wake_resp.status(), 201);

    for _ in 0..80 {
        let beliefs = model_port.beliefs.lock().unwrap();
        if beliefs.len() >= 2 {
            break;
        }
        drop(beliefs);
        tokio::time::sleep(Duration::from_millis(25)).await;
    }

    let beliefs = model_port.beliefs.lock().unwrap().clone();
    assert!(beliefs.len() >= 2, "Turn 2 must run after waking frozen thread");
    let turn2_belief = &beliefs[1];
    assert_eq!(
        turn2_belief.projected_context["last_user_prompt"],
        "turn two after freeze"
    );
    assert!(
        turn2_belief.projected_context["compaction_summary"]
            .as_str()
            .is_some_and(|s| !s.is_empty()),
        "EpisodeController MUST transparently lazy-hydrate compaction_summary from S3 upon wake-on-write!"
    );

    let _ = shutdown_tx.send(());
    let _ = ctrl_task.await;
    srv_task.abort();
    s3_srv.abort();
    let _ = std::fs::remove_dir_all(&workdir);
}

#[tokio::test]
async fn seekable_zstd_multi_frame_range_pruning_on_local_fs_fetches_strictly_matching_frame() {
    use openma_core::pomdp::{ColdSegmentEncoding, parse_seekable_zstd_footer};

    let dir = std::env::temp_dir().join(format!(
        "openma-v2-zstd-range-e2e-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    let storage: Arc<dyn StoragePort> = Arc::new(
        SqlxSqliteStorage::connect("sqlite::memory:")
            .await
            .expect("sqlite memory"),
    );
    let blobs: Arc<dyn BlobStorePort> =
        Arc::new(LocalFsBlobStore::new(&dir).expect("local fs blobs"));
    // Force 4 events per independent Seekable Zstd frame so 12 events pack into 3 frames.
    let tiering = EventLogTieringService::new(storage.clone(), blobs.clone())
        .with_seekable_frame_policy(1024 * 1024, 4);

    let key = ThreadKey::new("ws_zstd", "sess_zstd", "main");
    storage.ensure_thread(&key, 1_000).await.unwrap();

    let mut inputs = Vec::new();
    for seq in 1..=12u64 {
        let etype = match seq {
            1..=4 => "user.message",
            5..=8 => "agent.tool_result",
            _ => "agent.message",
        };
        inputs.push(NewEventInput {
            event_id: format!("ev_z_{seq}"),
            event_type: etype.to_string(),
            dedupe_key: None,
            payload: serde_json::json!({
                "seq": seq,
                "text": "structured repetitive tool observation payload ".repeat(12),
            }),
            is_user_input: seq == 1,
            created_at_ms: 1_000 + (seq as i64) * 10,
        });
    }
    storage
        .append_user_events(&key, 0, &inputs, 2_000)
        .await
        .unwrap();
    let lease = storage
        .acquire_lease(&key, 0, "ctrl_z", 2_010, 10_000)
        .await
        .unwrap();
    storage
        .settle_thread(&key, "ctrl_z", lease.epoch, 12, 1, 2_020)
        .await
        .unwrap();

    // Freeze dormant thread into a single 3-frame `.jsonl.zst` Seekable Zstd object
    let frozen = tiering
        .freeze_dormant_thread(&key, 3_000)
        .await
        .unwrap()
        .expect("freeze must produce seekable zstd archive");
    assert_eq!(frozen.encoding, ColdSegmentEncoding::SeekableZstd);
    assert!(frozen.segment_blob_key.ends_with(".jsonl.zst"));
    assert_eq!(frozen.frame_count, 3);
    assert!(
        frozen.compressed_size_bytes * 3 < frozen.uncompressed_size_bytes,
        "expected >3x compression ratio (compressed={}, uncompressed={})",
        frozen.compressed_size_bytes,
        frozen.uncompressed_size_bytes
    );

    // Raw blob on LocalFs carries a standard RFC 8878 Zstd Seekable Format footer (`0x8F92EAB1`)
    let raw_archive = blobs
        .get_blob(&frozen.segment_blob_key)
        .await
        .unwrap()
        .expect("archive exists");
    let seek_table = parse_seekable_zstd_footer(&raw_archive).unwrap();
    assert_eq!(seek_table.len(), 3);

    // Filtered read for `agent.tool_result` reads ONLY Frame 1 via LocalFs `get_blob_range`,
    // skipping Frames 0 & 2 completely and fetching strictly fewer bytes than the whole object!
    let filter = vec!["agent.tool_result".to_string()];
    let filtered = tiering
        .read_thread_events_tiered(&key, 0, Some(&filter))
        .await
        .unwrap();
    assert_eq!(filtered.cold_segments_fetched, 1);
    assert_eq!(filtered.cold_frames_fetched, 1);
    assert_eq!(filtered.skipped_frames_by_zone_map, 2);
    assert!(filtered.cold_bytes_fetched > 0);
    assert!(
        filtered.cold_bytes_fetched < frozen.compressed_size_bytes,
        "Range read must transfer strictly fewer bytes than whole segment ({} < {})",
        filtered.cold_bytes_fetched,
        frozen.compressed_size_bytes
    );
    let seqs: Vec<u64> = filtered.events.iter().map(|e| e.thread_seq).collect();
    assert_eq!(seqs, vec![5, 6, 7, 8]);

    // Tail read (`after_seq = 8`) skips Frames 0 & 1 and fetches ONLY Frame 2!
    let tail = tiering
        .read_thread_events_tiered(&key, 8, None)
        .await
        .unwrap();
    assert_eq!(tail.cold_frames_fetched, 1);
    assert_eq!(tail.skipped_frames_by_zone_map, 2);
    assert_eq!(
        tail.events.iter().map(|e| e.thread_seq).collect::<Vec<_>>(),
        vec![9, 10, 11, 12]
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn northbound_oss_first_claim_check_keeps_southbound_db_compact_and_optional_when_disabled() {
    use openma_core::pomdp::extract_blob_ref;
    use openma_host::api::{AppState, build_router};
    use openma_host::auth::ApiKeyAuthShell;

    // 1. With optional BlobStore attached (OSS-First ON): oversized payload goes straight to OSS
    //    (Zstd Claim-Check), Southbound SQL stores ONLY the compact envelope + control metadata,
    //    while Northbound API transparently hydrates lossless full payload by default!
    let storage: Arc<dyn StoragePort> = Arc::new(
        SqlxSqliteStorage::connect("sqlite::memory:")
            .await
            .expect("sqlite memory"),
    );
    let blobs: Arc<dyn BlobStorePort> = Arc::new(InMemoryBlobStore::new());
    let api_key = "oma_oss_first";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_of", "op"));
    let state = AppState::new(storage.clone(), auth)
        .with_blob_store(blobs.clone())
        .with_claim_check_threshold(Some(1024));
    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base = format!("http://{addr}");
    let http = reqwest::Client::new();
    let agt: serde_json::Value = http
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "name": "OSS First Agent",
            "provider": "local-demo",
            "model": "local-demo-v2"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sess: serde_json::Value = http
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({ "agent_id": agt["agent_id"] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = sess["session_id"].as_str().unwrap().to_string();
    let huge_text = "Northbound OSS-First lossless document payload ".repeat(400);
    assert!(huge_text.len() > 15_000);

    let post_res = http
        .post(format!("{base}/v1/sessions/{sid}/events"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{
                "type": "user.custom_tool_result",
                "payload": {
                    "call_id": "call_big_1",
                    "tool_name": "read_file",
                    "output": huge_text
                }
            }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(post_res.status(), 201);

    // Direct Southbound DB check: SQLite row MUST be compact (< 1.5 KiB) with `blob_ref` + `call_id`!
    let key = ThreadKey::new("ws_of", &sid, "main");
    let raw_sql_events = storage.list_thread_events(&key, 0).await.unwrap();
    assert_eq!(raw_sql_events.len(), 1);
    let sql_payload_bytes = serde_json::to_vec(&raw_sql_events[0].payload).unwrap();
    assert!(
        sql_payload_bytes.len() < 1500,
        "Southbound SQL must hold only compact Claim-Check envelope, got {} bytes",
        sql_payload_bytes.len()
    );
    assert_eq!(raw_sql_events[0].payload["externalized"], true);
    assert_eq!(raw_sql_events[0].payload["call_id"], "call_big_1");
    let br = extract_blob_ref(&raw_sql_events[0].payload).expect("blob_ref present in SQL");
    assert!(br.key.ends_with(".json.zst"));
    assert!(br.size_bytes * 5 < br.uncompressed_size_bytes);

    // Southbound `hydrate_window_for_inference` keeps the window compact (does NOT pull raw 18 KiB blob)!
    let tiering = EventLogTieringService::new(storage.clone(), blobs.clone());
    let win = tiering.hydrate_window_for_inference(&key).await.unwrap();
    assert_eq!(win.active_events.len(), 1);
    assert_eq!(win.active_events[0].payload["externalized"], true);

    // Northbound default GET (`hydrate_blobs=true`): 100% lossless restoration from OSS!
    let full_get: serde_json::Value = http
        .get(format!("{base}/v1/sessions/{sid}/events"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(full_get["data"][0]["payload"]["call_id"], "call_big_1");
    assert_eq!(full_get["data"][0]["payload"]["output"], huge_text);

    // Northbound lightweight GET (`?hydrate_blobs=false`): compact preview + blob_ref without blob fetch!
    let compact_get: serde_json::Value = http
        .get(format!("{base}/v1/sessions/{sid}/events?hydrate_blobs=false"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(compact_get["data"][0]["payload"]["externalized"], true);
    assert!(compact_get["data"][0]["payload"]["blob_ref"]["preview"].is_string());

    srv.abort();

    // 2. Optional OSS OFF (`AppState::new` without `with_blob_store`): 100% graceful DB-First fallback!
    let storage2: Arc<dyn StoragePort> = Arc::new(
        SqlxSqliteStorage::connect("sqlite::memory:")
            .await
            .expect("sqlite memory"),
    );
    let auth2 = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_db", "op"));
    let state2 = AppState::new(storage2.clone(), auth2);
    assert!(state2.claim_check_threshold_bytes.is_none());
    let app2 = build_router(state2);
    let listener2 = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr2 = listener2.local_addr().unwrap();
    let srv2 = tokio::spawn(async move {
        let _ = axum::serve(listener2, app2).await;
    });
    let base2 = format!("http://{addr2}");
    let agt2: serde_json::Value = http
        .post(format!("{base2}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "name": "DB Only Agent",
            "provider": "local-demo",
            "model": "local-demo-v2"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sess2: serde_json::Value = http
        .post(format!("{base2}/v1/sessions"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({ "agent_id": agt2["agent_id"] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid2 = sess2["session_id"].as_str().unwrap().to_string();
    let post2 = http
        .post(format!("{base2}/v1/sessions/{sid2}/events"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": huge_text } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(post2.status(), 201);
    let raw_sql2 = storage2
        .list_thread_events(&ThreadKey::new("ws_db", &sid2, "main"), 0)
        .await
        .unwrap();
    assert_eq!(raw_sql2[0].payload["text"], huge_text);
    assert!(extract_blob_ref(&raw_sql2[0].payload).is_none());

    srv2.abort();
}

#[tokio::test]
async fn inline_zst1_sqlite_storage_and_immutable_manifest_cache_cut_bytes_and_rtts() {
    use openma_storage::ImmutableManifestCache;

    // 1. Verify transparent inline zst1: roundtrip in real SQLite + ImmutableManifestCache hit!
    let sqlite = SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap();
    let key = ThreadKey::new("ws_z1", "sess_z1", "main");
    sqlite.ensure_thread(&key, 1_000).await.unwrap();
    let medium_text = "inline zstd event payload in sqlite without OSS ".repeat(60);
    let orig_payload = serde_json::json!({ "text": medium_text, "tag": "inline_zst1" });

    sqlite
        .append_user_events(
            &key,
            0,
            &[NewEventInput {
                event_id: "ev_z1_1".into(),
                event_type: "user.message".into(),
                dedupe_key: None,
                payload: orig_payload.clone(),
                is_user_input: true,
                created_at_ms: 1_010,
            }],
            1_010,
        )
        .await
        .unwrap();

    let read_back = sqlite.list_thread_events(&key, 0).await.unwrap();
    assert_eq!(read_back[0].payload, orig_payload);

    // 2. Verify ImmutableManifestCache serves cold reads with 0 manifest GETs after offload!
    let lease = sqlite
        .acquire_lease(&key, 0, "ctrl_z1", 1_020, 10_000)
        .await
        .unwrap();
    sqlite
        .settle_thread(&key, "ctrl_z1", lease.epoch, 1, 1, 1_030)
        .await
        .unwrap();

    let storage: Arc<dyn StoragePort> = Arc::new(sqlite);
    let blobs: Arc<dyn BlobStorePort> = Arc::new(InMemoryBlobStore::new());
    let cache = Arc::new(ImmutableManifestCache::new(64));
    let tiering = EventLogTieringService::new(storage, blobs).with_manifest_cache(cache.clone());
    tiering.freeze_dormant_thread(&key, 2_000).await.unwrap();

    // Cold read immediately hits warm manifest cache populated by concurrent offload PUT!
    let r1 = tiering.read_thread_events_tiered(&key, 0, None).await.unwrap();
    assert_eq!(r1.events[0].payload, orig_payload);
    assert_eq!(cache.hits(), 1);
    assert_eq!(cache.misses(), 0);
}
