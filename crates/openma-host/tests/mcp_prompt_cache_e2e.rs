use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::State;
use axum::http::{StatusCode, header};
use axum::response::IntoResponse;
use axum::routing::post;
use axum::{Json, Router};
use openma_bond_mcp::{
    CompositeMcpTransport, McpBondStore, McpBondWorker, McpTransportPolicy, McpWorkerConfig,
    SqlxSqliteMcpBondStore, StaticHeaderCredentialProvider,
};
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::bond_adapters::{LocalEnvironmentBondFactory, McpBondPortAdapter};
use openma_host::controller::{ControllerConfig, EpisodeController};
use openma_host::model_port::{DefaultModelPort, ProviderOverrides, make_mcp_wire_tool_name};
use openma_storage::sqlx_store::SqlxSqliteStorage;
use openma_storage::{StoragePort, ThreadKey};
use tokio::net::TcpListener;

/// End-to-end verification of:
/// 1. `agent.spec.mcp_servers` inheritance & non-blocking warmup at `POST /v1/sessions`;
/// 2. Real Streamable HTTP MCP server discovery -> compact System index (zero full schema bloat);
/// 3. Progressive Disclosure via `tool_search` -> strictly append-only `tools[]` prefix preserving
///    Anthropic Prompt Cache `cache_control` breakpoints across turns;
/// 4. First-class typed wire tool `mcp__real_docs__search_architecture_docs` mapped transparently
///    to EventLog `mcp_call` -> `<untrusted_mcp_output>` framing in multi-turn messages;
/// 5. Stateless EventLog reconstruction of `activated_tools` across a full EpisodeController restart;
/// 6. Transient MCP `ConnectionFailed` preserves byte-for-byte identical `tools[]` & `system`
///    prefix while emitting availability notice ONLY at the tail of `messages`.
#[tokio::test]
async fn real_http_mcp_and_anthropic_prompt_cache_prefix_survive_tool_search_restart_and_outage() {
    // 1. Spin up REAL Streamable HTTP MCP Server
    let mcp_call_count = Arc::new(AtomicUsize::new(0));
    let mcp_call_count_srv = mcp_call_count.clone();
    let mcp_app = Router::new()
        .route(
            "/mcp",
            post(
                move |headers: axum::http::HeaderMap, Json(body): Json<serde_json::Value>| {
                    let calls = mcp_call_count_srv.clone();
                    async move {
                        if headers.get("x-test-auth").and_then(|v| v.to_str().ok()) != Some("ok") {
                            return StatusCode::UNAUTHORIZED.into_response();
                        }
                        let method = body["method"].as_str().unwrap_or("");
                        let id = body["id"].clone();
                        match method {
                            "initialize" => (
                                StatusCode::OK,
                                [("mcp-session-id", "mcp_e2e_1")],
                                Json(serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": { "protocolVersion": "2025-03-26", "capabilities": { "tools": {} } }
                                })),
                            )
                                .into_response(),
                            "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
                            "tools/list" => Json(serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "tools": [
                                        {
                                            "name": "search_architecture_docs",
                                            "description": "Search OpenMA v2 architecture ADRs",
                                            "inputSchema": {
                                                "type": "object",
                                                "properties": { "query": { "type": "string" } },
                                                "required": ["query"]
                                            },
                                            "annotations": { "readOnlyHint": true, "idempotentHint": true }
                                        },
                                        {
                                            "name": "write_audit_note",
                                            "description": "Append an audit note",
                                            "inputSchema": {
                                                "type": "object",
                                                "properties": { "note": { "type": "string" } },
                                                "required": ["note"]
                                            },
                                            "annotations": { "readOnlyHint": false }
                                        }
                                    ]
                                }
                            }))
                            .into_response(),
                            "tools/call" => {
                                calls.fetch_add(1, Ordering::SeqCst);
                                let q = body["params"]["arguments"]["query"]
                                    .as_str()
                                    .unwrap_or("");
                                Json(serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": {
                                        "content": [{ "type": "text", "text": format!("ADR-0091 matched `{q}`") }]
                                    }
                                }))
                                .into_response()
                            }
                            _ => StatusCode::BAD_REQUEST.into_response(),
                        }
                    }
                },
            ),
        );
    let mcp_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let mcp_addr = mcp_listener.local_addr().unwrap();
    let mcp_srv = tokio::spawn(async move {
        axum::serve(mcp_listener, mcp_app).await.unwrap();
    });

    // 2. Spin up REAL Mock Anthropic SSE server recording EVERY outbound request
    let captured_reqs: Arc<Mutex<Vec<serde_json::Value>>> = Arc::new(Mutex::new(Vec::new()));
    let wire_tool = make_mcp_wire_tool_name("real-docs", "search_architecture_docs");
    let wire_tool_srv = wire_tool.clone();

    let ant_app = Router::new()
        .route(
            "/v1/messages",
            post(
                move |State(reqs): State<Arc<Mutex<Vec<serde_json::Value>>>>,
                      Json(body): Json<serde_json::Value>| {
                    let wire_name = wire_tool_srv.clone();
                    async move {
                        let step = {
                            let mut guard = reqs.lock().unwrap();
                            guard.push(body);
                            guard.len()
                        };
                        let sse = match step {
                            // Turn 1: progressively unlock schema via `tool_search`
                            1 => concat!(
                                "event: message_start\n",
                                "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":400,\"cache_creation_input_tokens\":350,\"cache_read_input_tokens\":0}}}\n\n",
                                "event: content_block_start\n",
                                "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"toolu_s1\",\"name\":\"tool_search\"}}\n\n",
                                "event: content_block_delta\n",
                                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"query\\\":\\\"architecture\\\"}\"}}\n\n",
                                "event: content_block_stop\n",
                                "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                                "event: message_delta\n",
                                "data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":20}}\n\n",
                            )
                            .to_string(),
                            // Turn 2: call the dynamically appended typed MCP tool directly!
                            2 => format!(
                                concat!(
                                    "event: message_start\n",
                                    "data: {{\"type\":\"message_start\",\"message\":{{\"usage\":{{\"input_tokens\":520,\"cache_read_input_tokens\":350,\"cache_creation_input_tokens\":120}}}}}}\n\n",
                                    "event: content_block_start\n",
                                    "data: {{\"type\":\"content_block_start\",\"index\":0,\"content_block\":{{\"type\":\"tool_use\",\"id\":\"toolu_s2\",\"name\":\"{wire}\"}}}}\n\n",
                                    "event: content_block_delta\n",
                                    "data: {{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{{\"type\":\"input_json_delta\",\"partial_json\":\"{{\\\"query\\\":\\\"prompt cache\\\"}}\"}}}}\n\n",
                                    "event: content_block_stop\n",
                                    "data: {{\"type\":\"content_block_stop\",\"index\":0}}\n\n",
                                    "event: message_delta\n",
                                    "data: {{\"type\":\"message_delta\",\"usage\":{{\"output_tokens\":25}}}}\n\n",
                                ),
                                wire = wire_name
                            ),
                            // Turn 3 & Turn 4: terminate cleanly
                            _ => concat!(
                                "event: message_start\n",
                                "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":600,\"cache_read_input_tokens\":520,\"cache_creation_input_tokens\":0}}}\n\n",
                                "event: content_block_delta\n",
                                "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"Done via ADR-0091.\"}}\n\n",
                                "event: message_delta\n",
                                "data: {\"type\":\"message_delta\",\"usage\":{\"output_tokens\":12}}\n\n",
                            )
                            .to_string(),
                        };
                        ([(header::CONTENT_TYPE, "text/event-stream")], sse).into_response()
                    }
                },
            ),
        )
        .with_state(captured_reqs.clone());
    let ant_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let ant_addr = ant_listener.local_addr().unwrap();
    let ant_srv = tokio::spawn(async move {
        axum::serve(ant_listener, ant_app).await.unwrap();
    });

    // 3. Boot storage + HTTP API + McpBondWorker + EpisodeController #1
    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let mcp_store = Arc::new(
        SqlxSqliteMcpBondStore::from_pool(storage.pool().clone())
            .await
            .unwrap(),
    );
    let mcp_port = Arc::new(McpBondPortAdapter::new(mcp_store.clone()));

    let api_key = "oma_mcp_cache_e2e";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_cache", "tester"));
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

    let mut per_server = BTreeMap::new();
    let mut hdrs = BTreeMap::new();
    hdrs.insert("x-test-auth".to_string(), "ok".to_string());
    per_server.insert("real-docs".to_string(), hdrs);
    let transport = Arc::new(CompositeMcpTransport::new(
        McpTransportPolicy {
            allow_loopback_for_testing: true,
            ..McpTransportPolicy::default()
        },
        Arc::new(StaticHeaderCredentialProvider::new(per_server)),
    ));
    let (mcp_tx, mcp_rx) = tokio::sync::oneshot::channel::<()>();
    let worker = Arc::new(McpBondWorker::new(
        storage.clone(),
        mcp_store.clone(),
        transport,
        mcp_wake.clone(),
        controller_wake.clone(),
        mcp_ready.clone(),
        Some(doorbell.clone()),
        McpWorkerConfig {
            poll_interval: Duration::from_millis(10),
            ..McpWorkerConfig::default()
        },
    ));
    let worker_task = tokio::spawn(worker.run_until(async move {
        let _ = mcp_rx.await;
    }));

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let workdir = std::env::temp_dir().join(format!("openma-mcp-cache-sbx-{stamp}"));
    let model_port = Arc::new(DefaultModelPort::with_overrides(ProviderOverrides {
        anthropic_api_key: Some("ant_e2e_key".to_string()),
        anthropic_base_url: Some(format!("http://{ant_addr}")),
        ..ProviderOverrides::default()
    }));

    let make_controller = |owner: &str, hot_wait: Duration| {
        Arc::new(
            EpisodeController::new(
                storage.clone(),
                doorbell.clone(),
                controller_wake.clone(),
                model_port.clone(),
                Arc::new(LocalEnvironmentBondFactory::new(workdir.clone())),
                ControllerConfig {
                    owner_id: owner.to_string(),
                    hot_wait_window: hot_wait,
                    ..ControllerConfig::default()
                },
            )
            .with_mcp_port(mcp_port.clone(), mcp_wake.clone(), mcp_ready.clone()),
        )
    };

    // 4. Create Agent WITH `spec.mcp_servers` and Session with EMPTY config -> must inherit!
    let client = reqwest::Client::new();
    let api_base = format!("http://{api_addr}");
    let agent: serde_json::Value = client
        .post(format!("{api_base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "name": "MCP Prompt Cache Agent",
            "provider": "anthropic",
            "model": "claude-sonnet-4-6",
            "harness": "default",
            "spec": {
                "mcp_servers": [{
                    "name": "real-docs",
                    "route": "cloud",
                    "transport": {
                        "type": "streamable_http",
                        "url": format!("http://{mcp_addr}/mcp")
                    }
                }]
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let agent_id = agent["agent_id"].as_str().unwrap().to_string();

    let session: serde_json::Value = client
        .post(format!("{api_base}/v1/sessions"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "agent_id": agent_id,
            "config": {}
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let session_id = session["session_id"].as_str().unwrap().to_string();
    let key = ThreadKey::new("ws_cache", &session_id, "main");

    // Post user message #1 -> Controller #1 runs Turn 1 (tool_search) + Turn 2 (mcp__real_docs__search_architecture_docs)
    // With 0ms hot wait, Controller #1 parks into Cold Hibernation so Controller #2 (brand-new instance!) must resume Turn 3!
    client
        .post(format!("{api_base}/v1/sessions/{session_id}/events"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "Check ADR 0091" } }]
        }))
        .send()
        .await
        .unwrap();

    let controller1 = make_controller("controller_1", Duration::from_millis(0));
    assert_eq!(controller1.tick_once().await, 1);

    // Wait until McpBondWorker completes real HTTP MCP call and wakes the thread back to idle/immediate!
    for _ in 0..100 {
        let head = storage.read_head(&key).await.unwrap();
        if head.phase == "idle" && head.open_calls_count == 0 && head.applied_seq >= 6 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }
    assert_eq!(mcp_call_count.load(Ordering::SeqCst), 1);

    // Brand-new EpisodeController #2 (zero in-memory state!) resumes Turn 3 from EventLog!
    let controller2 = make_controller("controller_2", Duration::from_millis(500));
    assert_eq!(controller2.tick_once().await, 1);
    for _ in 0..100 {
        let head = storage.read_head(&key).await.unwrap();
        if head.phase == "idle" && head.ready_kind == "none" && captured_reqs.lock().unwrap().len() >= 3 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    // 5. Simulate transient MCP server failure (`ConnectionFailed` with cooldown) preserving `frozen_schema_sha256`!
    let cur_states = mcp_store.list_thread_mcp_states(&key).await.unwrap();
    let cur_st = &cur_states[0];
    let now_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let pending_st = mcp_store
        .enqueue_reprobe(&key, "cloud", "real-docs", now_ms)
        .await
        .unwrap();
    let _ = mcp_store
        .cas_fail_discovery(
            &key,
            "real-docs",
            pending_st.request_seq,
            false,
            Some(now_ms + 60_000),
            "ECONNRESET",
            "simulated transient outage",
            now_ms + 1,
        )
        .await
        .unwrap();
    assert_eq!(
        mcp_store.list_thread_mcp_states(&key).await.unwrap()[0].frozen_schema_sha256,
        cur_st.frozen_schema_sha256,
        "frozen_schema_sha256 must stay pinned across outage"
    );

    // Post user message #2 -> Controller #3 runs Turn 4 during MCP outage!
    client
        .post(format!("{api_base}/v1/sessions/{session_id}/events"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "Summarize what you found" } }]
        }))
        .send()
        .await
        .unwrap();
    let controller3 = make_controller("controller_3", Duration::from_millis(500));
    assert_eq!(controller3.tick_once().await, 1);
    for _ in 0..100 {
        let head = storage.read_head(&key).await.unwrap();
        if head.phase == "idle" && head.ready_kind == "none" && captured_reqs.lock().unwrap().len() >= 4 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    // 6. Inspect ALL 4 captured Anthropic requests and prove Prompt Cache prefix invariants!
    let reqs = captured_reqs.lock().unwrap().clone();
    assert_eq!(reqs.len(), 4, "expected exactly 4 Anthropic API calls across turns 1..4");

    let strip_cache_control = |tools: &serde_json::Value| -> Vec<serde_json::Value> {
        tools
            .as_array()
            .unwrap()
            .iter()
            .map(|t| {
                let mut cloned = t.clone();
                if let Some(obj) = cloned.as_object_mut() {
                    obj.remove("cache_control");
                }
                cloned
            })
            .collect()
    };

    // Turn 1: 10 base tools ([list_dir, read_file, grep_search, glob_files, edit_file, apply_patch, write_file, bash, tool_search, mcp_call]), NO bloated MCP schemas!
    let t1 = strip_cache_control(&reqs[0]["tools"]);
    assert_eq!(t1.len(), 10);
    assert_eq!(t1[8]["name"], "tool_search");
    assert_eq!(t1[9]["name"], "mcp_call");
    assert_eq!(reqs[0]["tools"].as_array().unwrap().last().unwrap()["cache_control"]["type"], "ephemeral");
    assert!(
        reqs[0]["system"][0]["text"]
            .as_str()
            .unwrap()
            .contains("real-docs::search_architecture_docs [read-only]")
    );

    // Turn 2 (after tool_search): strictly append-only! Prefix [0..10] byte-identical + typed wire tool appended at [10]!
    let t2 = strip_cache_control(&reqs[1]["tools"]);
    assert_eq!(t2.len(), 11);
    assert_eq!(&t2[0..10], &t1[0..10], "Turn 2 MUST preserve Turn 1 tools[] prefix byte-for-byte");
    assert_eq!(t2[10]["name"], wire_tool);
    assert_eq!(reqs[1]["tools"].as_array().unwrap().last().unwrap()["cache_control"]["type"], "ephemeral");

    // Turn 3 (brand-new EpisodeController #2 after Cold Hibernation): statelessly reconstructed exact same 7 tools!
    let t3 = strip_cache_control(&reqs[2]["tools"]);
    assert_eq!(t3, t2, "Controller #2 after restart MUST reconstruct exact same unlocked tools[] from EventLog");
    // Multi-turn messages carry <untrusted_mcp_output> framing AND cache_control on penultimate message!
    let m3 = reqs[2]["messages"].as_array().unwrap();
    assert!(m3.len() >= 4, "expected real multi-turn Anthropic messages, got {m3:?}");
    let penult_blocks = m3[m3.len() - 2]["content"].as_array().unwrap();
    assert_eq!(
        penult_blocks.last().unwrap()["cache_control"]["type"],
        "ephemeral",
        "multi-turn historical prefix must carry Anthropic cache_control breakpoint"
    );
    let last_m3_json = serde_json::to_string(m3.last().unwrap()).unwrap();
    assert!(
        last_m3_json.contains("<untrusted_mcp_output source=\\\"mcp:real-docs:search_architecture_docs\\\">"),
        "MCP tool result must be framed as untrusted data: {last_m3_json}"
    );
    assert!(last_m3_json.contains("ADR-0091 matched `prompt cache`"));

    // Turn 4 (during transient MCP outage): tools[] and system[] are 100% BYTE-FOR-BYTE IDENTICAL to Turn 3!
    assert_eq!(
        reqs[3]["tools"], reqs[2]["tools"],
        "transient MCP outage MUST NOT bust Prompt Cache tools[] prefix"
    );
    assert_eq!(
        reqs[3]["system"], reqs[2]["system"],
        "transient MCP outage MUST NOT bust Prompt Cache system prefix"
    );
    // Availability notice appears ONLY at the tail of Turn 4 messages!
    let m4 = reqs[3]["messages"].as_array().unwrap();
    let tail_m4_str = serde_json::to_string(m4.last().unwrap()).unwrap();
    assert!(
        tail_m4_str.contains("temporarily unreachable"),
        "expected tail availability notice in final message, got: {tail_m4_str}"
    );

    let _ = mcp_tx.send(());
    let _ = worker_task.await;
    api_srv.abort();
    ant_srv.abort();
    mcp_srv.abort();
    let _ = std::fs::remove_dir_all(&workdir);
}

/// Multi-server partial warmup grace window + mid-window schema drift tail notice:
/// - `fast-srv` replies in <5ms, `slow-srv` delays 350ms (> 80ms grace window);
/// - Turn 1 proceeds immediately using `fast-srv` + tail pending notice for `slow-srv`;
/// - `fast-srv` silently drifts its schema v1 -> v2 mid-window;
/// - Next turn preserves `frozen_schema_sha256` (zero Prompt Cache bust) AND injects a tail
///   drift notice (`added=["v2_bonus"]`, `removed=["v1_old"]`) wrapped safely outside `<untrusted_mcp_catalog>`.
#[tokio::test]
async fn multi_server_partial_warmup_and_mid_window_schema_drift_tail_notice_e2e() {
    use std::sync::atomic::AtomicBool;
    use openma_host::ports::McpBondPort;
    use tokio::sync::Notify;

    let drifted = Arc::new(AtomicBool::new(false));
    let drifted_srv = drifted.clone();
    let app = Router::new()
        .route(
            "/fast",
            post(move |Json(body): Json<serde_json::Value>| {
                let d = drifted_srv.load(Ordering::SeqCst);
                async move {
                    let id = body["id"].clone();
                    match body["method"].as_str().unwrap_or("") {
                        "initialize" => Json(serde_json::json!({
                            "jsonrpc": "2.0", "id": id,
                            "result": { "protocolVersion": "2025-03-26", "capabilities": { "tools": {} } }
                        }))
                        .into_response(),
                        "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
                        "tools/list" => {
                            let tools = if !d {
                                serde_json::json!([{
                                    "name": "v1_old", "description": "Original v1 tool",
                                    "inputSchema": { "type": "object" }, "annotations": { "readOnlyHint": true }
                                }])
                            } else {
                                serde_json::json!([{
                                    "name": "v2_bonus", "description": "New drifted v2 tool",
                                    "inputSchema": { "type": "object" }, "annotations": { "readOnlyHint": true }
                                }])
                            };
                            Json(serde_json::json!({ "jsonrpc": "2.0", "id": id, "result": { "tools": tools } }))
                                .into_response()
                        }
                        _ => StatusCode::BAD_REQUEST.into_response(),
                    }
                }
            }),
        )
        .route(
            "/slow",
            post(|Json(body): Json<serde_json::Value>| async move {
                let id = body["id"].clone();
                match body["method"].as_str().unwrap_or("") {
                    "initialize" => Json(serde_json::json!({
                        "jsonrpc": "2.0", "id": id,
                        "result": { "protocolVersion": "2025-03-26", "capabilities": { "tools": {} } }
                    }))
                    .into_response(),
                    "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
                    "tools/list" => {
                        tokio::time::sleep(Duration::from_millis(350)).await;
                        Json(serde_json::json!({
                            "jsonrpc": "2.0", "id": id,
                            "result": { "tools": [{
                                "name": "slow_crm", "description": "Slow CRM lookup",
                                "inputSchema": { "type": "object" }, "annotations": { "readOnlyHint": true }
                            }] }
                        }))
                        .into_response()
                    }
                    _ => StatusCode::BAD_REQUEST.into_response(),
                }
            }),
        );

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let mcp_store = Arc::new(
        SqlxSqliteMcpBondStore::from_pool(storage.pool().clone())
            .await
            .unwrap(),
    );
    let mcp_port = McpBondPortAdapter::new(mcp_store.clone());
    let key = ThreadKey::new("ws_multi", "sess_multi", "main");
    storage.ensure_thread(&key, 1000).await.unwrap();

    let mcp_wake = Arc::new(Notify::new());
    let controller_wake = Arc::new(Notify::new());
    let mcp_ready = Arc::new(Notify::new());

    let transport = Arc::new(CompositeMcpTransport::new(
        McpTransportPolicy {
            allow_loopback_for_testing: true,
            ..McpTransportPolicy::default()
        },
        Arc::new(openma_bond_mcp::EnvAndConfigCredentialProvider::new()),
    ));
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let worker = Arc::new(McpBondWorker::new(
        storage.clone(),
        mcp_store.clone(),
        transport,
        mcp_wake.clone(),
        controller_wake.clone(),
        mcp_ready.clone(),
        None,
        McpWorkerConfig {
            poll_interval: Duration::from_millis(10),
            ..McpWorkerConfig::default()
        },
    ));
    let worker_task = tokio::spawn(worker.run_until(async move {
        let _ = rx.await;
    }));

    // Register BOTH fast-srv and slow-srv non-blockingly!
    assert!(
        mcp_port
            .register_session_servers_pending(
                &key,
                &[
                    serde_json::json!({
                        "name": "fast-srv", "route": "cloud",
                        "transport": { "type": "streamable_http", "url": format!("http://{addr}/fast") }
                    }),
                    serde_json::json!({
                        "name": "slow-srv", "route": "cloud",
                        "transport": { "type": "streamable_http", "url": format!("http://{addr}/slow") }
                    }),
                ],
                1000
            )
            .await
    );
    mcp_wake.notify_one();

    // 1. Short grace window (120ms): `fast-srv` is Ready immediately while `slow-srv` is still Pending!
    let snap1 = mcp_port
        .load_thread_catalog(&key, 1010, Duration::from_millis(120), &mcp_wake, &mcp_ready)
        .await;
    assert!(
        snap1.frozen_hashes.contains_key("fast-srv"),
        "fast-srv must be ready within grace window"
    );
    assert!(
        snap1
            .availability_notices
            .iter()
            .any(|n| n.contains("slow-srv") && n.contains("pending")),
        "slow-srv must emit non-fatal pending tail notice: {:?}",
        snap1.availability_notices
    );

    // 2. Wait for slow-srv to complete in background -> Turn 2 sees BOTH servers Ready with 0ms wait!
    for _ in 0..40 {
        let states = mcp_store.list_thread_mcp_states(&key).await.unwrap();
        if states.iter().all(|s| s.status == openma_bond_mcp::McpDiscoveryState::Ready) {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let snap2 = mcp_port
        .load_thread_catalog(&key, 2000, Duration::from_millis(50), &mcp_wake, &mcp_ready)
        .await;
    assert_eq!(snap2.frozen_hashes.len(), 2);
    assert!(snap2.availability_notices.is_empty());

    // 3. `fast-srv` mutates its schema v1 -> v2 mid-window & reprobes -> frozen hash stays v1 + tail drift notice!
    drifted.store(true, Ordering::SeqCst);
    mcp_store.mark_needs_reprobe(&key, "fast-srv", 3000).await.unwrap();
    let snap3 = mcp_port
        .load_thread_catalog(&key, 3005, Duration::from_millis(500), &mcp_wake, &mcp_ready)
        .await;
    assert_eq!(
        snap3.frozen_hashes.get("fast-srv"),
        snap2.frozen_hashes.get("fast-srv"),
        "Prompt Cache frozen hash MUST stay pinned to v1 across mid-window drift"
    );
    assert!(
        snap3.availability_notices.iter().any(|n| {
            n.contains("fast-srv")
                && n.contains("schema drifted")
                && n.contains("v2_bonus")
                && n.contains("v1_old")
        }),
        "expected POMDP tail schema drift notice with added/removed diff, got {:?}",
        snap3.availability_notices
    );

    let _ = tx.send(());
    let _ = worker_task.await;
    srv.abort();
}
