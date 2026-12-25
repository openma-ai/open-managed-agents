use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use axum::http::StatusCode;
use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{Action, ActionEffectClass, Belief, Proposal};
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::bond_adapters::LocalEnvironmentBondFactory;
use openma_host::controller::{ControllerConfig, EpisodeController};
use openma_host::model_port::{ModelPort, ModelTurnOutput};
use openma_storage::sqlx_store::SqlxSqliteStorage;
use openma_storage::{StoragePort, ThreadKey};
use tokio::net::TcpListener;

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// Scripted POMDP ModelPort driving native `memory_read` -> `memory_write` (CAS v2 -> v3)
/// -> `memory_list` -> `Terminate` while reporting real token & cache counts for `usage_events`.
struct MemoryToolModelPort {
    step_calls: Arc<AtomicUsize>,
}

#[async_trait]
impl ModelPort for MemoryToolModelPort {
    async fn select_next(
        &self,
        _descriptor: &ModelDescriptor,
        belief: &Belief,
        step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        self.step_calls.fetch_add(1, Ordering::SeqCst);
        assert_eq!(
            belief.projected_context["memory_store_id"].as_str(),
            Some("ms_e2e"),
            "Belief MUST expose bound memory_store_id"
        );
        let proposal = match step_index {
            0 => Proposal::InvokeAction(Action {
                id: "call_mem_read".to_string(),
                kind: "memory_read".to_string(),
                effect_class: ActionEffectClass::Epistemic,
                estimated_cost_picodollars: 0,
                params: serde_json::json!({ "path": "/notes/arch.md" }),
            }),
            1 => Proposal::InvokeAction(Action {
                id: "call_mem_write".to_string(),
                kind: "memory_write".to_string(),
                effect_class: ActionEffectClass::Pragmatic,
                estimated_cost_picodollars: 0,
                params: serde_json::json!({
                    "path": "/notes/arch.md",
                    "content": "v3 updated by EpisodeController agent",
                    "expected_version": 2
                }),
            }),
            2 => Proposal::InvokeAction(Action {
                id: "call_mem_list".to_string(),
                kind: "memory_list".to_string(),
                effect_class: ActionEffectClass::Epistemic,
                estimated_cost_picodollars: 0,
                params: serde_json::json!({}),
            }),
            _ => Proposal::Terminate {
                output: serde_json::json!({ "text": "Memory updated to v3 and verified." }),
            },
        };
        Ok(ModelTurnOutput {
            proposal,
            input_tokens: 1_000,
            output_tokens: 200,
            cache_read_input_tokens: 500,
            cache_creation_input_tokens: 0,
        })
    }
}

/// Proves end-to-end across SQLite + HTTP API + EpisodeController (`INV-S12`, `INV-L10`, Table #16):
/// 1. Strong-consistent versioned Memory Stores: CAS create v1, stale CAS conflict 409, exact CAS v2,
///    path traversal rejection 400, contiguous audit versions, and absorbing redaction;
/// 2. Live EpisodeController episode invoking `memory_read`, `memory_write` (v2 -> v3), and `memory_list`;
/// 3. Automatic immutable token & fixed-point picodollar metering in `usage_events` (`GET /v1/usage`).
#[tokio::test]
async fn memory_stores_cas_versions_absorbing_redaction_and_agent_tools_e2e() {
    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let api_key = "oma_kernel_e2e";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_kern", "operator"));
    let state = AppState::new(storage.clone(), auth);
    let doorbell = state.doorbell.clone();
    let controller_wake = state.controller_wake.clone();

    let api_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let api_addr = api_listener.local_addr().unwrap();
    let api_srv = tokio::spawn(async move {
        axum::serve(api_listener, build_router(state)).await.unwrap();
    });

    let step_calls = Arc::new(AtomicUsize::new(0));
    let model_port = Arc::new(MemoryToolModelPort {
        step_calls: step_calls.clone(),
    });
    let workdir = std::env::temp_dir().join(format!("openma_kern_mem_{}", now_ms()));
    let controller = Arc::new(EpisodeController::new(
        storage.clone(),
        doorbell,
        controller_wake,
        model_port,
        Arc::new(LocalEnvironmentBondFactory::new(workdir.clone())),
        ControllerConfig {
            owner_id: "controller_kern".to_string(),
            poll_interval: Duration::from_millis(15),
            ..ControllerConfig::default()
        },
    ));
    let (stop_tx, stop_rx) = tokio::sync::oneshot::channel::<()>();
    let controller_task = tokio::spawn(controller.run_until(async move {
        let _ = stop_rx.await;
    }));

    let http = reqwest::Client::new();
    let base = format!("http://{api_addr}");

    // 1. Create Memory Store
    let ms_resp = http
        .post(format!("{base}/v1/memory-stores"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "store_id": "ms_e2e",
            "name": "Architecture Notes",
            "description": "Strong-consistent audit store"
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(ms_resp.status(), StatusCode::CREATED);

    // Reject path traversal
    let bad_path = http
        .post(format!("{base}/v1/memory-stores/ms_e2e/memories"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({ "path": "../escape", "content": "nope" }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_path.status(), StatusCode::BAD_REQUEST);

    // Write v1 via CAS
    let w1_resp = http
        .post(format!("{base}/v1/memory-stores/ms_e2e/memories"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({ "path": "notes/arch.md", "content": "v1 secret draft" }))
        .send()
        .await
        .unwrap();
    assert_eq!(w1_resp.status(), StatusCode::CREATED);
    let w1: serde_json::Value = w1_resp.json().await.unwrap();
    assert_eq!(w1["memory"]["path"], "/notes/arch.md");
    assert_eq!(w1["memory"]["version"], 1);
    let mem_id = w1["memory"]["memory_id"].as_str().unwrap().to_string();
    let v1_id = w1["version"]["version_id"].as_str().unwrap().to_string();

    // Stale CAS expected_version=0 MUST return 409 Conflict!
    let stale_resp = http
        .post(format!("{base}/v1/memory-stores/ms_e2e/memories"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "path": "/notes/arch.md",
            "content": "stale write",
            "expected_version": 0
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(stale_resp.status(), StatusCode::CONFLICT);

    // Exact CAS expected_version=1 -> v2 succeeds!
    let w2_resp = http
        .post(format!("{base}/v1/memory-stores/ms_e2e/memories"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "path": "/notes/arch.md",
            "content": "v2 clean architecture",
            "expected_version": 1
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(w2_resp.status(), StatusCode::OK);
    let w2: serde_json::Value = w2_resp.json().await.unwrap();
    assert_eq!(w2["memory"]["version"], 2);

    // Absorbing audit redaction of v1 permanently removes inline_content & content_sha256!
    let red1: serde_json::Value = http
        .post(format!("{base}/v1/memory-stores/ms_e2e/versions/{v1_id}/redact"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert!(red1["inline_content"].is_null());
    assert!(red1["content_sha256"].is_null());
    let first_redacted_ts = red1["redacted_at_ms"].as_i64().unwrap();
    tokio::time::sleep(Duration::from_millis(5)).await;
    let red1_again: serde_json::Value = http
        .post(format!("{base}/v1/memory-stores/ms_e2e/versions/{v1_id}/redact"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(
        red1_again["redacted_at_ms"].as_i64().unwrap(),
        first_redacted_ts,
        "Redaction MUST be strictly absorbing & idempotent"
    );

    // 2. Run live EpisodeController episode bound to `ms_e2e` -> updates memory v2 -> v3 + records usage!
    let agt: serde_json::Value = http
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "name": "Memory Agent",
            "provider": "anthropic",
            "model": "claude-sonnet-4-6"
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
        .json(&serde_json::json!({
            "agent_id": agt["agent_id"],
            "config": { "memory_store_id": "ms_e2e" }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let session_id = sess["session_id"].as_str().unwrap().to_string();
    let key = ThreadKey::new("ws_kern", &session_id, "main");

    http.post(format!("{base}/v1/sessions/{session_id}/events"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "update arch note" } }]
        }))
        .send()
        .await
        .unwrap();

    for _ in 0..160 {
        let evs = storage.list_thread_events(&key, 0).await.unwrap();
        let head = storage.read_head(&key).await.unwrap();
        if evs.iter().any(|e| e.event_type == "session.status_idle") && head.phase == "idle" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }

    // Verify agent updated memory to v3 and audit chain now has 3 contiguous rows!
    let head_mem: serde_json::Value = http
        .get(format!("{base}/v1/memory-stores/ms_e2e/memories?path=/notes/arch.md"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(head_mem["memory"]["version"], 3);
    assert_eq!(
        head_mem["head_version"]["inline_content"],
        "v3 updated by EpisodeController agent"
    );

    let versions: serde_json::Value = http
        .get(format!(
            "{base}/v1/memory-stores/ms_e2e/memories/{mem_id}/versions"
        ))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let ver_arr = versions["data"].as_array().unwrap();
    assert_eq!(ver_arr.len(), 3);
    assert!(ver_arr[0]["inline_content"].is_null()); // v1 redacted!
    assert_eq!(ver_arr[1]["inline_content"], "v2 clean architecture");
    assert_eq!(ver_arr[2]["inline_content"], "v3 updated by EpisodeController agent");

    // 3. Verify immutable `usage_events` metering ledger recorded all 4 LLM steps with fixed-point picodollars!
    let usage: serde_json::Value = http
        .get(format!("{base}/v1/usage?session_id={session_id}"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(step_calls.load(Ordering::SeqCst), 4);
    assert_eq!(usage["totals"]["events_count"], 4);
    assert_eq!(usage["totals"]["input_tokens"], 4_000);
    assert_eq!(usage["totals"]["output_tokens"], 800);
    // Anthropic Sonnet rate (`input_tokens` is exclusive of `cache_read_input_tokens`):
    // (1000 non-cached * 3M + 500 cache-read * 300k + 200 out * 15M) * 4 = 6_150_000_000 * 4 = 24_600_000_000
    assert_eq!(usage["totals"]["cost_picodollars"], 24_600_000_000u64);

    let _ = stop_tx.send(());
    let _ = controller_task.await;
    api_srv.abort();
    let _ = std::fs::remove_dir_all(&workdir);
}

/// Proves Skills versioning (#9-#10), content-addressed Files (#11), and multi-tenant isolation.
#[tokio::test]
async fn skills_versioning_files_content_addressing_and_tenant_isolation_e2e() {
    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let auth = Arc::new(
        ApiKeyAuthShell::new()
            .with_key("k_ws1", "ws_1", "u1")
            .with_key("k_ws2", "ws_2", "u2"),
    );
    let state = AppState::new(storage, auth);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        axum::serve(listener, build_router(state)).await.unwrap();
    });

    let http = reqwest::Client::new();
    let base = format!("http://{addr}");

    // Skills v1 -> v2
    let sk1: serde_json::Value = http
        .post(format!("{base}/v1/skills"))
        .header("x-api-key", "k_ws1")
        .json(&serde_json::json!({
            "skill_id": "sk_ilvm",
            "name": "ILVM Formal Verification",
            "content": "# SKILL v1\nVerify invariants."
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sk1["skill"]["latest_version"], 1);

    let sk2: serde_json::Value = http
        .post(format!("{base}/v1/skills"))
        .header("x-api-key", "k_ws1")
        .json(&serde_json::json!({
            "skill_id": "sk_ilvm",
            "name": "ILVM Formal Verification v2",
            "content": "# SKILL v2\nVerify invariants + Z3 k-induction."
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sk2["skill"]["latest_version"], 2);
    assert_ne!(sk1["version"]["sha256"], sk2["version"]["sha256"]);

    let sk_vers: serde_json::Value = http
        .get(format!("{base}/v1/skills/sk_ilvm/versions"))
        .header("x-api-key", "k_ws1")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(sk_vers["data"].as_array().unwrap().len(), 2);

    // Workspace 2 MUST NOT see Workspace 1's skills
    let ws2_skills: serde_json::Value = http
        .get(format!("{base}/v1/skills"))
        .header("x-api-key", "k_ws2")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(ws2_skills["data"].as_array().unwrap().len(), 0);

    // Content-addressed File upload & retrieval with `?include_content=true`
    let f_created: serde_json::Value = http
        .post(format!("{base}/v1/files"))
        .header("x-api-key", "k_ws1")
        .json(&serde_json::json!({
            "file_id": "file_plan",
            "filename": "architecture.md",
            "mime_type": "text/markdown",
            "content": "# Five-Ring Onion\nPure Rust core."
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(f_created["file_id"], "file_plan");

    let f_with_body: serde_json::Value = http
        .get(format!("{base}/v1/files/file_plan?include_content=true"))
        .header("x-api-key", "k_ws1")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(f_with_body["content"], "# Five-Ring Onion\nPure Rust core.");

    // Cross-tenant file access returns 404
    let f_ws2 = http
        .get(format!("{base}/v1/files/file_plan"))
        .header("x-api-key", "k_ws2")
        .send()
        .await
        .unwrap();
    assert_eq!(f_ws2.status(), StatusCode::NOT_FOUND);

    srv.abort();
}

/// Proves CMA opaque `page` / `next_page` pagination (hiding multi-thread watermarks),
/// `/v1/sessions/{id}/events/stream` backlog drain, and Ring 3 runtime `hot_wait_window` defaults.
#[tokio::test]
async fn cma_opaque_page_pagination_sse_drain_and_runtime_hot_wait_config() {
    assert_eq!(
        ControllerConfig::default().hot_wait_window,
        std::time::Duration::from_secs(30)
    );

    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let auth = Arc::new(ApiKeyAuthShell::new().with_key("k_cma", "ws_cma", "u1"));
    let state = AppState::new(storage, auth);
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        axum::serve(listener, build_router(state)).await.unwrap();
    });

    let http = reqwest::Client::new();
    let base = format!("http://{addr}");

    let _agt: serde_json::Value = http
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", "k_cma")
        .json(&serde_json::json!({
            "agent_id": "agt_cma",
            "name": "CMA Cursor Agent",
            "provider": "local-demo",
            "model": "local-demo-v2"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let _sess: serde_json::Value = http
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", "k_cma")
        .json(&serde_json::json!({
            "session_id": "sess_cma",
            "agent_id": "agt_cma"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // Append 3 events across main + sub_1 threads
    let r1 = http
        .post(format!("{base}/v1/sessions/sess_cma/events"))
        .header("x-api-key", "k_cma")
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [
                { "type": "user.message", "payload": { "text": "m1" } },
                { "type": "user.message", "payload": { "text": "m2" } }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status(), StatusCode::CREATED);
    let r2 = http
        .post(format!("{base}/v1/sessions/sess_cma/events"))
        .header("x-api-key", "k_cma")
        .json(&serde_json::json!({
            "thread_id": "sub_1",
            "events": [
                { "type": "user.message", "payload": { "text": "s1" } }
            ]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status(), StatusCode::CREATED);

    // Page 1 (`limit=2`): returns 2 events, `has_more=true`, opaque `next_page`
    let p1: serde_json::Value = http
        .get(format!("{base}/v1/sessions/sess_cma/events?limit=2"))
        .header("x-api-key", "k_cma")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(p1["data"].as_array().unwrap().len(), 2);
    assert_eq!(p1["has_more"], true);
    let next_page = p1["next_page"].as_str().expect("opaque next_page");
    assert!(next_page.starts_with("oma_p1_"));

    // Page 2 (`page=next_page`): returns remaining 1 event, `has_more=false`, omits `next_page`
    let p2: serde_json::Value = http
        .get(format!(
            "{base}/v1/sessions/sess_cma/events?limit=2&page={next_page}"
        ))
        .header("x-api-key", "k_cma")
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(p2["data"].as_array().unwrap().len(), 1);
    assert_eq!(p2["has_more"], false);
    assert!(p2.get("next_page").is_none());

    // CMA `/v1/sessions/{id}/events/stream?page=...` drains remaining delta over SSE cleanly
    let mut sse = http
        .get(format!(
            "{base}/v1/sessions/sess_cma/events/stream?page={next_page}"
        ))
        .header("x-api-key", "k_cma")
        .send()
        .await
        .unwrap();
    assert_eq!(sse.status(), StatusCode::OK);
    let chunk = tokio::time::timeout(std::time::Duration::from_secs(3), sse.chunk())
        .await
        .expect("sse drain chunk timeout")
        .unwrap()
        .expect("non-empty sse chunk");
    let text = String::from_utf8_lossy(&chunk);
    assert!(text.contains("event: user.message"));
    assert!(text.contains("\"text\":\"s1\""));

    // Malformed opaque cursor returns 400
    let bad = http
        .get(format!("{base}/v1/sessions/sess_cma/events?page=not_a_cursor"))
        .header("x-api-key", "k_cma")
        .send()
        .await
        .unwrap();
    assert_eq!(bad.status(), StatusCode::BAD_REQUEST);

    srv.abort();
}
