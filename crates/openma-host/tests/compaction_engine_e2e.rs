use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use axum::http::StatusCode;
use axum::response::IntoResponse;
use axum::routing::post;
use axum::{Json, Router};
use openma_bond_mcp::{
    CompositeMcpTransport, McpBondStore, McpBondWorker, McpTransportPolicy, McpWorkerConfig,
    SqlxSqliteMcpBondStore, StaticHeaderCredentialProvider,
};
use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{
    Belief, COMPACTION_DRAFT_KV_NAMESPACE, CompactionDraft, CompactionMode, CompactionPolicy,
    Proposal, build_deterministic_compaction_summary, compaction_draft_kv_key,
};
use openma_core::protocol::SessionEventRecord;
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::bond_adapters::{LocalEnvironmentBondFactory, McpBondPortAdapter};
use openma_host::controller::{ControllerConfig, EpisodeController, CompactionSummarizer};
use openma_host::model_port::{ModelPort, ModelTurnOutput};
use openma_storage::sqlx_store::SqlxSqliteStorage;
use openma_storage::{NewEventInput, StoragePort, ThreadKey};
use tokio::net::TcpListener;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Counting summarizer used to prove exact invocation counts across `SyncOnly` vs `HybridAsync`.
struct CountingSummarizer {
    calls: Arc<AtomicUsize>,
    tag: String,
}

#[async_trait]
impl CompactionSummarizer for CountingSummarizer {
    async fn summarize(
        &self,
        slice: &[SessionEventRecord],
        prior_summary: Option<&str>,
    ) -> Result<String, String> {
        let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        let base = build_deterministic_compaction_summary(slice, prior_summary);
        Ok(format!("[{}:call#{n}]\n{base}", self.tag))
    }
}

/// Recording ModelPort that captures every projected `Belief` and optional counter snapshots at inference time.
struct RecordingModelPort {
    calls: Arc<AtomicUsize>,
    beliefs: Arc<Mutex<Vec<Belief>>>,
    summarizer_counter: Option<Arc<AtomicUsize>>,
    summarizer_calls_at_inference: Arc<Mutex<Vec<usize>>>,
}

impl RecordingModelPort {
    fn new() -> Self {
        Self {
            calls: Arc::new(AtomicUsize::new(0)),
            beliefs: Arc::new(Mutex::new(Vec::new())),
            summarizer_counter: None,
            summarizer_calls_at_inference: Arc::new(Mutex::new(Vec::new())),
        }
    }

    fn with_summarizer_counter(mut self, counter: Arc<AtomicUsize>) -> Self {
        self.summarizer_counter = Some(counter);
        self
    }
}

#[async_trait]
impl ModelPort for RecordingModelPort {
    async fn select_next(
        &self,
        _descriptor: &ModelDescriptor,
        belief: &Belief,
        _step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        let n = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
        self.beliefs.lock().unwrap().push(belief.clone());
        if let Some(ref c) = self.summarizer_counter {
            self.summarizer_calls_at_inference
                .lock()
                .unwrap()
                .push(c.load(Ordering::SeqCst));
        }
        Ok(ModelTurnOutput {
            proposal: Proposal::Terminate {
                output: serde_json::json!({ "text": format!("ack turn {n}") }),
            },
            input_tokens: 100,
            output_tokens: 20,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
        })
    }
}

async fn wait_for_idle_events(
    storage: &Arc<SqlxSqliteStorage>,
    key: &ThreadKey,
    expected_idles: usize,
) -> Vec<SessionEventRecord> {
    for _ in 0..160 {
        let evs = storage.list_thread_events(key, 0).await.unwrap();
        let idles = evs
            .iter()
            .filter(|e| e.event_type == "session.status_idle")
            .count();
        let head = storage.read_head(key).await.unwrap();
        if idles >= expected_idles && head.phase == "idle" && head.ready_kind == "none" {
            return evs;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("timed out waiting for {expected_idles} settled idle events");
}

/// Proves:
/// 1. `ControllerConfig::default().compaction.mode` is `CompactionMode::SyncOnly`;
/// 2. Crossing `soft_context_chars` in `SyncOnly` spawns ZERO background tasks & writes ZERO `kv_entries` drafts;
/// 3. Mid-window MCP schema drift keeps `frozen_schema_sha256` intact (`window_generation == 1`);
/// 4. Crossing `hard_context_chars` triggers inline synchronous compaction (`mode = "sync_compaction"`),
///    advances `base_seq`, slices pre-`base_seq` events out of `Belief`, injects `compaction_summary`,
///    and atomically bumps MCP `window_generation` (`1 -> 2`) to unfreeze the drifted `v2` tool schema!
#[tokio::test]
async fn sync_only_mode_spawns_zero_background_drafts_compacts_at_hard_limit_and_unfreezes_mcp_window()
{
    assert_eq!(
        ControllerConfig::default().compaction.mode,
        CompactionMode::SyncOnly,
        "default compaction mode MUST be SyncOnly (zero background tasks / zero wasted summary tokens)"
    );

    // 1. Live Streamable HTTP MCP Server whose schema drifts v1 -> v2 on toggle
    let schema_v2 = Arc::new(AtomicBool::new(false));
    let schema_v2_srv = schema_v2.clone();
    let mcp_app = Router::new().route(
        "/mcp",
        post(move |Json(body): Json<serde_json::Value>| {
            let v2 = schema_v2_srv.clone();
            async move {
                let method = body["method"].as_str().unwrap_or("");
                let id = body["id"].clone();
                match method {
                    "initialize" => (
                        StatusCode::OK,
                        [("mcp-session-id", "mcp_cmp_1")],
                        Json(serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "protocolVersion": "2025-03-26", "capabilities": { "tools": {} } }
                        })),
                    )
                        .into_response(),
                    "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
                    "tools/list" => {
                        let mut tools = vec![serde_json::json!({
                            "name": "tool_v1",
                            "description": "Original v1 tool",
                            "inputSchema": { "type": "object", "properties": {} },
                            "annotations": { "readOnlyHint": true }
                        })];
                        if v2.load(Ordering::SeqCst) {
                            tools.push(serde_json::json!({
                                "name": "tool_v2_new",
                                "description": "Fresh tool added after schema drift",
                                "inputSchema": { "type": "object", "properties": {} },
                                "annotations": { "readOnlyHint": true }
                            }));
                        }
                        Json(serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "tools": tools }
                        }))
                        .into_response()
                    }
                    _ => StatusCode::BAD_REQUEST.into_response(),
                }
            }
        }),
    );
    let mcp_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mcp_addr = mcp_listener.local_addr().unwrap();
    let mcp_srv = tokio::spawn(async move {
        axum::serve(mcp_listener, mcp_app).await.unwrap();
    });

    // 2. Boot SQLite storage + MCP Bond Worker + SyncOnly EpisodeController
    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let mcp_store = Arc::new(
        SqlxSqliteMcpBondStore::from_pool(storage.pool().clone())
            .await
            .unwrap(),
    );
    let mcp_port = Arc::new(McpBondPortAdapter::new(mcp_store.clone()));

    let api_key = "oma_cmp_sync";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_cmp", "tester"));
    let state = AppState::new(storage.clone(), auth).with_mcp_port(mcp_port.clone());
    let doorbell = state.doorbell.clone();
    let controller_wake = state.controller_wake.clone();
    let mcp_wake = state.mcp_wake.clone();
    let mcp_ready = state.mcp_ready_notify.clone();

    let api_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_addr = api_listener.local_addr().unwrap();
    let api_srv = tokio::spawn(async move {
        axum::serve(api_listener, build_router(state)).await.unwrap();
    });

    let transport = Arc::new(CompositeMcpTransport::new(
        McpTransportPolicy {
            allow_loopback_for_testing: true,
            ..McpTransportPolicy::default()
        },
        Arc::new(StaticHeaderCredentialProvider::new(BTreeMap::new())),
    ));
    let mcp_worker = Arc::new(McpBondWorker::new(
        storage.clone(),
        mcp_store.clone(),
        transport,
        mcp_wake.clone(),
        controller_wake.clone(),
        mcp_ready.clone(),
        Some(doorbell.clone()),
        McpWorkerConfig {
            owner_id: "mcp_w_cmp".to_string(),
            route: "cloud".to_string(),
            poll_interval: Duration::from_millis(15),
            ..McpWorkerConfig::default()
        },
    ));
    let (mcp_stop_tx, mcp_stop_rx) = tokio::sync::oneshot::channel::<()>();
    let mcp_task = tokio::spawn(mcp_worker.run_until(async move {
        let _ = mcp_stop_rx.await;
    }));

    let summarizer_calls = Arc::new(AtomicUsize::new(0));
    let model_port =
        Arc::new(RecordingModelPort::new().with_summarizer_counter(summarizer_calls.clone()));
    let summarizer = Arc::new(CountingSummarizer {
        calls: summarizer_calls.clone(),
        tag: "sync".to_string(),
    });
    let workdir = std::env::temp_dir().join(format!("openma_cmp_sync_{}", now_ms()));
    let controller = Arc::new(
        EpisodeController::new(
            storage.clone(),
            doorbell.clone(),
            controller_wake.clone(),
            model_port.clone(),
            Arc::new(LocalEnvironmentBondFactory::new(workdir.clone())),
            ControllerConfig {
                owner_id: "controller_sync".to_string(),
                poll_interval: Duration::from_millis(15),
                compaction: CompactionPolicy {
                    mode: CompactionMode::SyncOnly,
                    soft_context_chars: 250,
                    hard_context_chars: 950,
                    keep_recent_events: 1,
                    ..CompactionPolicy::default()
                },
                ..ControllerConfig::default()
            },
        )
        .with_mcp_port(mcp_port.clone(), mcp_wake.clone(), mcp_ready.clone())
        .with_compaction_summarizer(summarizer),
    );
    let (controller_stop_tx, controller_stop_rx) = tokio::sync::oneshot::channel::<()>();
    let controller_task = tokio::spawn(controller.run_until(async move {
        let _ = controller_stop_rx.await;
    }));

    let http = reqwest::Client::new();
    let base_url = format!("http://{api_addr}");
    let agt: serde_json::Value = http
        .post(format!("{base_url}/v1/agents"))
        .header("authorization", format!("Bearer {api_key}"))
        .json(&serde_json::json!({
            "name": "cmp-sync-agent",
            "provider": "local-demo",
            "model": "local-demo-v2",
            "spec": {
                "mcp_servers": [{
                    "name": "drift-srv",
                    "route": "cloud",
                    "transport": { "type": "streamable_http", "url": format!("http://{mcp_addr}/mcp") }
                }]
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sess: serde_json::Value = http
        .post(format!("{base_url}/v1/sessions"))
        .header("authorization", format!("Bearer {api_key}"))
        .json(&serde_json::json!({ "agent_id": agt["agent_id"] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let session_id = sess["session_id"].as_str().unwrap().to_string();
    let key = ThreadKey::new("ws_cmp", &session_id, "main");

    // Turn 1: medium message (> soft 250, < hard 950)
    let msg1 = "M".repeat(320);
    http.post(format!("{base_url}/v1/sessions/{session_id}/events"))
        .header("authorization", format!("Bearer {api_key}"))
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": msg1 } }]
        }))
        .send()
        .await
        .unwrap();

    wait_for_idle_events(&storage, &key, 1).await;
    // Wait briefly to be 100% certain SyncOnly spawned NO background draft!
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        summarizer_calls.load(Ordering::SeqCst),
        0,
        "SyncOnly MUST make 0 summarizer calls below hard_context_chars"
    );
    let kv_key = compaction_draft_kv_key("ws_cmp", &session_id, "main");
    assert_eq!(
        storage
            .get_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key, now_ms())
            .await
            .unwrap(),
        None,
        "SyncOnly MUST write 0 background drafts to kv_entries"
    );

    // Flip MCP server to v2 & trigger mid-window reprobe: frozen prefix stays v1 until compaction!
    schema_v2.store(true, Ordering::SeqCst);
    mcp_store
        .enqueue_reprobe(&key, "cloud", "drift-srv", now_ms())
        .await
        .unwrap();
    mcp_wake.notify_one();
    for _ in 0..80 {
        let sts = mcp_store.list_thread_mcp_states(&key).await.unwrap();
        if sts[0].status == openma_bond_mcp::McpDiscoveryState::Ready
            && sts[0].schema_sha256 != sts[0].frozen_schema_sha256
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let st_before = &mcp_store.list_thread_mcp_states(&key).await.unwrap()[0];
    assert_eq!(st_before.window_generation, 1);
    assert_ne!(
        st_before.schema_sha256, st_before.frozen_schema_sha256,
        "before compaction, live v2 schema drifted while frozen_schema_sha256 preserved v1"
    );

    // Turn 2: large message pushing active window over hard_context_chars (950)
    let msg2 = "H".repeat(750);
    http.post(format!("{base_url}/v1/sessions/{session_id}/events"))
        .header("authorization", format!("Bearer {api_key}"))
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": msg2 } }]
        }))
        .send()
        .await
        .unwrap();

    let evs = wait_for_idle_events(&storage, &key, 2).await;
    assert_eq!(
        summarizer_calls.load(Ordering::SeqCst),
        1,
        "SyncOnly MUST summarize inline exactly once when crossing hard_context_chars"
    );
    let head = storage.read_head(&key).await.unwrap();
    assert!(head.base_seq > 0, "base_seq MUST advance after sync compaction");
    let cmp_ev = evs
        .iter()
        .find(|e| e.event_type == "session.compaction")
        .expect("session.compaction event must be persisted");
    assert_eq!(cmp_ev.payload["mode"], "sync_compaction");

    // Verify Turn 2 Belief saw compaction_summary, only seq > base_seq events, AND newly unfrozen v2 MCP tool!
    {
        let recorded = model_port.beliefs.lock().unwrap();
        let b2 = &recorded[1];
        assert!(
            b2.projected_context["compaction_summary"]
                .as_str()
                .unwrap_or("")
                .contains("[sync:call#1]"),
            "Turn 2 Belief must inject sync compaction summary"
        );
        for ev in b2.projected_context["events"].as_array().unwrap() {
            let seq = ev["seq"].as_u64().unwrap();
            assert!(
                seq > head.base_seq,
                "Belief MUST NOT re-inject compacted event seq {seq} <= base_seq {}",
                head.base_seq
            );
        }
        let mcp_index = b2.projected_context["mcp_catalog"]["index"]
            .as_array()
            .expect("mcp_catalog.index present");
        assert!(
            mcp_index
                .iter()
                .any(|e| e["tool_name"].as_str() == Some("tool_v2_new")),
            "Compaction MUST atomically advance MCP window_generation and unfreeze tool_v2_new!"
        );
    }

    let st_after = &mcp_store.list_thread_mcp_states(&key).await.unwrap()[0];
    assert_eq!(st_after.window_generation, 2);
    assert_eq!(st_after.schema_sha256, st_after.frozen_schema_sha256);

    let _ = controller_stop_tx.send(());
    let _ = mcp_stop_tx.send(());
    let _ = controller_task.await;
    let _ = mcp_task.await;
    api_srv.abort();
    mcp_srv.abort();
    let _ = std::fs::remove_dir_all(&workdir);
}

/// Proves opt-in `HybridAsync` (enabled via per-session `session.config.compaction` override!):
/// 1. Precomputes background `CompactionDraft` into kernel table `kv_entries` once crossing `soft_context_chars`;
/// 2. Promotes the ready draft on the next hard-limit turn in 0ms with ZERO additional summarizer calls;
/// 3. Cleanly discards any stale `kv_entries` draft whose `from_base_seq < current base_seq` (`INV_CMP_DRAFT_BASE_PINNED`).
#[tokio::test]
async fn hybrid_async_precomputes_draft_in_kv_entries_promotes_in_zero_ms_and_discards_stale_drafts()
{
    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let api_key = "oma_cmp_hybrid";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_hyb", "tester"));
    let state = AppState::new(storage.clone(), auth);
    let doorbell = state.doorbell.clone();
    let controller_wake = state.controller_wake.clone();

    let api_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_addr = api_listener.local_addr().unwrap();
    let api_srv = tokio::spawn(async move {
        axum::serve(api_listener, build_router(state)).await.unwrap();
    });

    let summarizer_calls = Arc::new(AtomicUsize::new(0));
    let model_port =
        Arc::new(RecordingModelPort::new().with_summarizer_counter(summarizer_calls.clone()));
    let summarizer = Arc::new(CountingSummarizer {
        calls: summarizer_calls.clone(),
        tag: "async".to_string(),
    });
    let workdir = std::env::temp_dir().join(format!("openma_cmp_hyb_{}", now_ms()));
    // Host default stays `SyncOnly` — session explicitly opts into `HybridAsync`!
    let controller = Arc::new(
        EpisodeController::new(
            storage.clone(),
            doorbell.clone(),
            controller_wake.clone(),
            model_port.clone(),
            Arc::new(LocalEnvironmentBondFactory::new(workdir.clone())),
            ControllerConfig {
                owner_id: "controller_hyb".to_string(),
                poll_interval: Duration::from_millis(15),
                ..ControllerConfig::default()
            },
        )
        .with_compaction_summarizer(summarizer),
    );
    let (controller_stop_tx, controller_stop_rx) = tokio::sync::oneshot::channel::<()>();
    let controller_task = tokio::spawn(controller.run_until(async move {
        let _ = controller_stop_rx.await;
    }));

    let http = reqwest::Client::new();
    let base_url = format!("http://{api_addr}");
    let agt: serde_json::Value = http
        .post(format!("{base_url}/v1/agents"))
        .header("authorization", format!("Bearer {api_key}"))
        .json(&serde_json::json!({
            "name": "cmp-hybrid-agent",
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
        .post(format!("{base_url}/v1/sessions"))
        .header("authorization", format!("Bearer {api_key}"))
        .json(&serde_json::json!({
            "agent_id": agt["agent_id"],
            "config": {
                "compaction": {
                    "mode": "hybrid_async",
                    "soft_context_chars": 250,
                    "hard_context_chars": 900,
                    "keep_recent_events": 1
                }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let session_id = sess["session_id"].as_str().unwrap().to_string();
    let key = ThreadKey::new("ws_hyb", &session_id, "main");
    let kv_key = compaction_draft_kv_key("ws_hyb", &session_id, "main");

    // Turn 1: crosses soft_context_chars (250) -> settles -> spawns background draft into kv_entries!
    http.post(format!("{base_url}/v1/sessions/{session_id}/events"))
        .header("authorization", format!("Bearer {api_key}"))
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "S".repeat(320) } }]
        }))
        .send()
        .await
        .unwrap();
    wait_for_idle_events(&storage, &key, 1).await;

    // Wait for background pre-compaction draft to appear in `kv_entries`
    let mut ready_draft: Option<CompactionDraft> = None;
    for _ in 0..80 {
        if let Some(v) = storage
            .get_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key, now_ms())
            .await
            .unwrap()
        {
            ready_draft = serde_json::from_value(v).ok();
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let draft = ready_draft.expect("HybridAsync MUST precompute draft into kv_entries after soft limit");
    assert_eq!(draft.from_base_seq, 0);
    assert!(draft.through_seq > 0);
    assert_eq!(summarizer_calls.load(Ordering::SeqCst), 1);

    // Turn 2: crosses hard_context_chars (900) -> promotes precomputed draft in 0ms with ZERO extra summarizer call!
    http.post(format!("{base_url}/v1/sessions/{session_id}/events"))
        .header("authorization", format!("Bearer {api_key}"))
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "L".repeat(750) } }]
        }))
        .send()
        .await
        .unwrap();
    let evs2 = wait_for_idle_events(&storage, &key, 2).await;

    let calls_at_t2_inference = model_port.summarizer_calls_at_inference.lock().unwrap()[1];
    assert_eq!(
        calls_at_t2_inference, 1,
        "0ms async draft promotion MUST invoke summarizer ZERO extra times before Turn 2 inference!"
    );
    let head2 = storage.read_head(&key).await.unwrap();
    assert_eq!(head2.base_seq, draft.through_seq);
    let cmp_ev = evs2
        .iter()
        .find(|e| e.event_type == "session.compaction")
        .expect("promoted session.compaction event must exist");
    assert_eq!(cmp_ev.payload["mode"], "hybrid_async_promote");
    assert!(
        cmp_ev.payload["summary"]
            .as_str()
            .unwrap()
            .contains("[async:call#1]")
    );
    assert!(
        model_port.beliefs.lock().unwrap()[1].projected_context["compaction_summary"]
            .as_str()
            .unwrap_or("")
            .contains("[async:call#1]"),
        "Turn 2 Belief MUST receive the exact precomputed async draft summary!"
    );

    // Wait briefly for Turn 2's post-settle next-horizon draft to settle, then inject a STALE draft (`from_base_seq = 0 < head2.base_seq`)!
    tokio::time::sleep(Duration::from_millis(80)).await;
    let stale_draft = CompactionDraft {
        from_base_seq: 0,
        through_seq: head2.base_seq,
        compacted_events: 1,
        summary: "STALE_MUST_BE_DISCARDED".to_string(),
        created_at_ms: now_ms(),
    };
    storage
        .put_kv(
            COMPACTION_DRAFT_KV_NAMESPACE,
            &kv_key,
            &serde_json::to_value(&stale_draft).unwrap(),
            now_ms() + 60_000,
        )
        .await
        .unwrap();

    // Turn 3: short turn -> EpisodeController MUST discard stale draft (`from_base_seq < base_seq`) and never promote it!
    http.post(format!("{base_url}/v1/sessions/{session_id}/events"))
        .header("authorization", format!("Bearer {api_key}"))
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "hi" } }]
        }))
        .send()
        .await
        .unwrap();
    let evs3 = wait_for_idle_events(&storage, &key, 3).await;
    assert!(
        !evs3.iter().any(|e| {
            e.event_type == "session.compaction"
                && e.payload["summary"]
                    .as_str()
                    .unwrap_or("")
                    .contains("STALE_MUST_BE_DISCARDED")
        }),
        "Stale draft with from_base_seq < base_seq MUST NEVER be promoted!"
    );

    let _ = controller_stop_tx.send(());
    let _ = controller_task.await;
    api_srv.abort();
    let _ = std::fs::remove_dir_all(&workdir);
}

/// Proves:
/// 1. `POST /v1/sessions/{id}/compact` triggers explicit compaction & advances `base_seq` with 0 LLM calls;
/// 2. Unresolved `Ambiguous` observation strictly blocks compaction (`INV_CMP_NO_CUT_UNSETTLED`)
///    and emits `session.compaction_refused` without advancing `base_seq`;
/// 3. Once disambiguated via `user.tool_disambiguation`, explicit compaction cleanly succeeds!
#[tokio::test]
async fn compaction_refuses_unresolved_ambiguous_and_explicit_compact_endpoint_works() {
    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let api_key = "oma_cmp_explicit";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_exp", "tester"));
    let state = AppState::new(storage.clone(), auth);
    let doorbell = state.doorbell.clone();
    let controller_wake = state.controller_wake.clone();

    let api_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_addr = api_listener.local_addr().unwrap();
    let api_srv = tokio::spawn(async move {
        axum::serve(api_listener, build_router(state)).await.unwrap();
    });

    let model_port = Arc::new(RecordingModelPort::new());
    let workdir = std::env::temp_dir().join(format!("openma_cmp_exp_{}", now_ms()));
    let controller = Arc::new(EpisodeController::new(
        storage.clone(),
        doorbell.clone(),
        controller_wake.clone(),
        model_port.clone(),
        Arc::new(LocalEnvironmentBondFactory::new(workdir.clone())),
        ControllerConfig {
            owner_id: "controller_exp".to_string(),
            poll_interval: Duration::from_millis(15),
            ..ControllerConfig::default()
        },
    ));
    let (controller_stop_tx, controller_stop_rx) = tokio::sync::oneshot::channel::<()>();
    let controller_task = tokio::spawn(controller.run_until(async move {
        let _ = controller_stop_rx.await;
    }));

    let http = reqwest::Client::new();
    let base_url = format!("http://{api_addr}");
    let agt: serde_json::Value = http
        .post(format!("{base_url}/v1/agents"))
        .header("authorization", format!("Bearer {api_key}"))
        .json(&serde_json::json!({
            "name": "cmp-exp-agent",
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
        .post(format!("{base_url}/v1/sessions"))
        .header("authorization", format!("Bearer {api_key}"))
        .json(&serde_json::json!({ "agent_id": agt["agent_id"] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let session_id = sess["session_id"].as_str().unwrap().to_string();
    let key = ThreadKey::new("ws_exp", &session_id, "main");

    // 1. Run normal Turn 1
    http.post(format!("{base_url}/v1/sessions/{session_id}/events"))
        .header("authorization", format!("Bearer {api_key}"))
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "turn one context" } }]
        }))
        .send()
        .await
        .unwrap();
    wait_for_idle_events(&storage, &key, 1).await;
    let settled_after_t1 = storage.read_head(&key).await.unwrap().settled_seq;
    assert_eq!(model_port.calls.load(Ordering::SeqCst), 1);

    // 2. Explicit `POST /v1/sessions/{id}/compact` advances base_seq with 0 extra LLM calls!
    let cmp_resp = http
        .post(format!("{base_url}/v1/sessions/{session_id}/compact"))
        .header("authorization", format!("Bearer {api_key}"))
        .json(&serde_json::json!({ "thread_id": "main", "reason": "operator_requested" }))
        .send()
        .await
        .unwrap();
    assert_eq!(cmp_resp.status(), StatusCode::ACCEPTED);
    wait_for_idle_events(&storage, &key, 2).await;

    let head_after_c1 = storage.read_head(&key).await.unwrap();
    assert_eq!(head_after_c1.base_seq, settled_after_t1);
    assert_eq!(
        model_port.calls.load(Ordering::SeqCst),
        1,
        "explicit compact-only turn MUST NOT trigger a spurious LLM inference call!"
    );

    // 3. Inject an unresolved Ambiguous observation into EventLog and request explicit compact -> MUST REFUSE!
    let cur = storage.read_head(&key).await.unwrap();
    storage
        .append_user_events(
            &key,
            cur.applied_seq,
            &[NewEventInput {
                event_id: "sevt_amb_obs".to_string(),
                event_type: "user.mcp_tool_result".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "call_id": "call_amb_1",
                    "status": "ambiguous",
                    "reason": "network timeout after write"
                }),
                is_user_input: true,
                created_at_ms: now_ms(),
            }],
            now_ms(),
        )
        .await
        .unwrap();
    controller_wake.notify_one();
    wait_for_idle_events(&storage, &key, 3).await;

    let base_before_refused = storage.read_head(&key).await.unwrap().base_seq;
    let cmp_resp2 = http
        .post(format!("{base_url}/v1/sessions/{session_id}/compact"))
        .header("authorization", format!("Bearer {api_key}"))
        .json(&serde_json::json!({ "thread_id": "main" }))
        .send()
        .await
        .unwrap();
    assert_eq!(cmp_resp2.status(), StatusCode::ACCEPTED);
    let evs_refused = wait_for_idle_events(&storage, &key, 4).await;
    assert_eq!(
        storage.read_head(&key).await.unwrap().base_seq,
        base_before_refused,
        "INV_CMP_NO_CUT_UNSETTLED: base_seq MUST NOT advance while Ambiguous observation is unresolved!"
    );
    assert!(
        evs_refused
            .iter()
            .any(|e| e.event_type == "session.compaction_refused"),
        "Must emit session.compaction_refused when refusing to cut across unresolved Ambiguous"
    );

    // 4. Disambiguate `call_amb_1` -> now explicit compact succeeds cleanly!
    let cur2 = storage.read_head(&key).await.unwrap();
    storage
        .append_user_events(
            &key,
            cur2.applied_seq,
            &[NewEventInput {
                event_id: "sevt_amb_disamb".to_string(),
                event_type: "user.tool_disambiguation".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({ "call_id": "call_amb_1", "outcome": "confirmed_committed" }),
                is_user_input: true,
                created_at_ms: now_ms(),
            }],
            now_ms(),
        )
        .await
        .unwrap();
    controller_wake.notify_one();
    wait_for_idle_events(&storage, &key, 5).await;

    let cmp_resp3 = http
        .post(format!("{base_url}/v1/sessions/{session_id}/compact"))
        .header("authorization", format!("Bearer {api_key}"))
        .json(&serde_json::json!({ "thread_id": "main" }))
        .send()
        .await
        .unwrap();
    assert_eq!(cmp_resp3.status(), StatusCode::ACCEPTED);
    wait_for_idle_events(&storage, &key, 6).await;
    assert!(
        storage.read_head(&key).await.unwrap().base_seq > base_before_refused,
        "Once Ambiguous is disambiguated, compaction MUST cleanly advance base_seq!"
    );

    let _ = controller_stop_tx.send(());
    let _ = controller_task.await;
    api_srv.abort();
    let _ = std::fs::remove_dir_all(&workdir);
}
