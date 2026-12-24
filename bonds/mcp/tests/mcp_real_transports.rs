use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode, header};
use axum::response::IntoResponse;
use axum::response::sse::{Event as AxumSseEvent, KeepAlive, Sse};
use axum::routing::{get, post};
use axum::{Json, Router};
use futures_util::stream;
use openma_bond_mcp::{
    CompositeMcpTransport, McpBondStore, McpBondWorker, McpCallOutcome, McpDiscoveryState,
    McpListOutcome, McpTransport, McpTransportPolicy, McpWorkerConfig, SqlxSqliteMcpBondStore,
    StaticHeaderCredentialProvider, StdioMcpTransport, validate_mcp_url_static,
};
use openma_storage::sqlx_store::SqlxSqliteStorage;
use openma_storage::{NewEventInput, StoragePort, ThreadKey};
use tokio::net::TcpListener;
use tokio::sync::{Mutex, Notify, mpsc};

#[tokio::test]
async fn mcp_http_ssrf_and_policy_guard_blocks_internal_and_unlisted_hosts() {
    let prod_policy = McpTransportPolicy::default();
    for bad in [
        "http://169.254.169.254/latest/meta-data",
        "http://127.0.0.1:8080/mcp",
        "http://[::1]:8080/mcp",
        "http://localhost:9000/mcp",
        "http://metadata.google.internal/computeMetadata/v1/",
        "http://10.0.0.5/mcp",
        "http://192.168.1.1/mcp",
        "http://user:pass@mcp.example.com/mcp",
        "file:///etc/passwd",
        "ftp://mcp.example.com/mcp",
    ] {
        let err = validate_mcp_url_static(bad, &prod_policy)
            .expect_err(&format!("SSRF guard MUST block `{bad}`"));
        assert!(
            !err.is_empty(),
            "expected descriptive rejection for `{bad}`"
        );
    }

    // Host allowlist enforcement
    let allowlist_policy = McpTransportPolicy {
        allowed_hosts: vec!["*.trusted.example".to_string()],
        ..McpTransportPolicy::default()
    };
    assert!(validate_mcp_url_static("https://mcp.trusted.example/rpc", &allowlist_policy).is_ok());
    assert!(validate_mcp_url_static("https://evil.example/rpc", &allowlist_policy).is_err());

    // Cloud pool can disable local stdio subprocesses cleanly
    let no_stdio = StdioMcpTransport::new(McpTransportPolicy {
        allow_stdio: false,
        ..McpTransportPolicy::default()
    });
    match no_stdio
        .list_tools(
            "local-fs",
            &serde_json::json!({ "type": "stdio", "command": "node", "args": ["-v"] }),
        )
        .await
    {
        McpListOutcome::AuthFailed { code, .. } => assert_eq!(code, "stdio_policy_denied"),
        other => panic!("expected stdio_policy_denied, got {other:?}"),
    }
}

#[tokio::test]
async fn real_streamable_http_mcp_server_pagination_sse_auth_ambiguous_and_oversized_spill() {
    #[derive(Default)]
    struct MockHttpMcpState {
        slow_write_calls: AtomicUsize,
        auth_fail_calls: AtomicUsize,
    }

    let server_state = Arc::new(MockHttpMcpState::default());
    let app = Router::new()
        .route(
            "/mcp",
            post(
                |State(st): State<Arc<MockHttpMcpState>>,
                 headers: HeaderMap,
                 Json(body): Json<serde_json::Value>| async move {
                    let auth = headers
                        .get(header::AUTHORIZATION)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("");
                    if auth != "Bearer secret_tok_123" {
                        st.auth_fail_calls.fetch_add(1, Ordering::SeqCst);
                        return (
                            StatusCode::UNAUTHORIZED,
                            Json(serde_json::json!({ "error": "invalid_token" })),
                        )
                            .into_response();
                    }

                    let method = body["method"].as_str().unwrap_or("");
                    let id = body["id"].clone();
                    match method {
                        "initialize" => (
                            StatusCode::OK,
                            [("mcp-session-id", "mcp_sess_http_1")],
                            Json(serde_json::json!({
                                "jsonrpc": "2.0",
                                "id": id,
                                "result": {
                                    "protocolVersion": "2025-03-26",
                                    "capabilities": { "tools": {} },
                                    "serverInfo": { "name": "real-http-mcp", "version": "1.0.0" }
                                }
                            })),
                        )
                            .into_response(),
                        "notifications/initialized" => StatusCode::ACCEPTED.into_response(),
                        "tools/list" => {
                            let cursor = body["params"]["cursor"].as_str();
                            if cursor.is_none() {
                                Json(serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": {
                                        "tools": [
                                            {
                                                "name": "search_docs",
                                                "description": "Search indexed docs",
                                                "inputSchema": {
                                                    "type": "object",
                                                    "properties": { "q": { "type": "string" } },
                                                    "required": ["q"]
                                                },
                                                "annotations": { "readOnlyHint": true, "idempotentHint": true }
                                            }
                                        ],
                                        "nextCursor": "page_2"
                                    }
                                }))
                                .into_response()
                            } else {
                                Json(serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": {
                                        "tools": [
                                            {
                                                "name": "sse_echo",
                                                "description": "Echo payload over Streamable HTTP SSE",
                                                "inputSchema": { "type": "object" },
                                                "annotations": { "readOnlyHint": true }
                                            },
                                            {
                                                "name": "fetch_blob",
                                                "description": "Returns oversized 32KB JSON blob",
                                                "inputSchema": { "type": "object" },
                                                "annotations": { "readOnlyHint": true }
                                            },
                                            {
                                                "name": "slow_write",
                                                "description": "Mutating endpoint that stalls past timeout",
                                                "inputSchema": { "type": "object" },
                                                "annotations": { "readOnlyHint": false, "destructiveHint": true }
                                            }
                                        ]
                                    }
                                }))
                                .into_response()
                            }
                        }
                        "tools/call" => {
                            let name = body["params"]["name"].as_str().unwrap_or("");
                            match name {
                                "search_docs" => Json(serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "result": {
                                        "content": [{ "type": "text", "text": format!("found:{}", body["params"]["arguments"]["q"].as_str().unwrap_or("")) }]
                                    }
                                }))
                                .into_response(),
                                "sse_echo" => {
                                    let resp_json = serde_json::json!({
                                        "jsonrpc": "2.0",
                                        "id": id,
                                        "result": {
                                            "content": [{ "type": "text", "text": "from_streamable_sse" }]
                                        }
                                    });
                                    let sse = format!(
                                        "event: message\ndata: {resp_json}\n\n"
                                    );
                                    ([(header::CONTENT_TYPE, "text/event-stream")], sse)
                                        .into_response()
                                }
                                "fetch_blob" => {
                                    let big = "X".repeat(32 * 1024);
                                    Json(serde_json::json!({
                                        "jsonrpc": "2.0",
                                        "id": id,
                                        "result": {
                                            "content": [{ "type": "text", "text": big }]
                                        }
                                    }))
                                    .into_response()
                                }
                                "slow_write" => {
                                    st.slow_write_calls.fetch_add(1, Ordering::SeqCst);
                                    tokio::time::sleep(Duration::from_millis(400)).await;
                                    Json(serde_json::json!({
                                        "jsonrpc": "2.0",
                                        "id": id,
                                        "result": { "content": [{ "type": "text", "text": "late" }] }
                                    }))
                                    .into_response()
                                }
                                _ => Json(serde_json::json!({
                                    "jsonrpc": "2.0",
                                    "id": id,
                                    "error": { "code": -32601, "message": "method not found" }
                                }))
                                .into_response(),
                            }
                        }
                        _ => StatusCode::BAD_REQUEST.into_response(),
                    }
                },
            ),
        )
        .with_state(server_state.clone());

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
    let key = ThreadKey::new("ws_real", "sess_http_1", "main");
    storage.ensure_thread(&key, 1000).await.unwrap();

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let spill_dir = std::env::temp_dir().join(format!("openma-mcp-spill-{stamp}"));

    // Inject auth header ONLY in memory via CredentialProvider (never persisted into transport_json!)
    let mut per_server = BTreeMap::new();
    let mut srv_headers = BTreeMap::new();
    srv_headers.insert(
        "Authorization".to_string(),
        "Bearer secret_tok_123".to_string(),
    );
    per_server.insert("real-http".to_string(), srv_headers);

    let transport = Arc::new(CompositeMcpTransport::new(
        McpTransportPolicy {
            allow_loopback_for_testing: true,
            ..McpTransportPolicy::default()
        },
        Arc::new(StaticHeaderCredentialProvider::new(per_server)),
    ));

    let worker = McpBondWorker::new(
        storage.clone(),
        mcp_store.clone(),
        transport.clone(),
        Arc::new(Notify::new()),
        Arc::new(Notify::new()),
        Arc::new(Notify::new()),
        None,
        McpWorkerConfig {
            retry_backoff: Duration::from_millis(5),
            max_inline_result_bytes: 2048,
            spill_dir: Some(spill_dir.clone()),
            ..McpWorkerConfig::default()
        },
    );

    let endpoint = format!("http://{addr}/mcp");
    mcp_store
        .register_server_pending(
            &key,
            "cloud",
            "real-http",
            &serde_json::json!({
                "type": "streamable_http",
                "url": endpoint,
                "timeout_ms": 150
            }),
            1000,
        )
        .await
        .unwrap();

    // 1. Discovery merges BOTH pages (4 tools total) and caches annotations!
    assert_eq!(worker.tick_once().await, 1);
    let states = mcp_store.list_thread_mcp_states(&key).await.unwrap();
    assert_eq!(states[0].status, McpDiscoveryState::Ready);
    let frozen_sha = states[0].frozen_schema_sha256.as_ref().unwrap();
    let schema = mcp_store
        .get_tool_schema("ws_real", frozen_sha)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(schema.tool_count, 4, "must merge both cursor pages (1 + 3 = 4 tools)");

    // 2. Dispatch 4 EventLog calls: normal JSON, Streamable SSE response, 32KB oversized spill, and timeout Ambiguous!
    let head = storage.read_head(&key).await.unwrap();
    storage
        .append_user_events(
            &key,
            head.applied_seq,
            &[
                NewEventInput {
                    event_id: "ev_c1".into(),
                    event_type: "agent.mcp_tool_use".into(),
                    dedupe_key: None,
                    payload: serde_json::json!({
                        "call_id": "call_json",
                        "server_name": "real-http",
                        "tool_name": "search_docs",
                        "arguments": { "q": "ilvm" }
                    }),
                    is_user_input: false,
                    created_at_ms: 1100,
                },
                NewEventInput {
                    event_id: "ev_c2".into(),
                    event_type: "agent.mcp_tool_use".into(),
                    dedupe_key: None,
                    payload: serde_json::json!({
                        "call_id": "call_sse",
                        "server_name": "real-http",
                        "tool_name": "sse_echo",
                        "arguments": {}
                    }),
                    is_user_input: false,
                    created_at_ms: 1101,
                },
                NewEventInput {
                    event_id: "ev_c3".into(),
                    event_type: "agent.mcp_tool_use".into(),
                    dedupe_key: None,
                    payload: serde_json::json!({
                        "call_id": "call_blob",
                        "server_name": "real-http",
                        "tool_name": "fetch_blob",
                        "arguments": {}
                    }),
                    is_user_input: false,
                    created_at_ms: 1102,
                },
                NewEventInput {
                    event_id: "ev_c4".into(),
                    event_type: "agent.mcp_tool_use".into(),
                    dedupe_key: None,
                    payload: serde_json::json!({
                        "call_id": "call_slow",
                        "server_name": "real-http",
                        "tool_name": "slow_write",
                        "arguments": {}
                    }),
                    is_user_input: false,
                    created_at_ms: 1103,
                },
            ],
            1105,
        )
        .await
        .unwrap();
    mcp_store
        .bump_call_demand("ws_real", "sess_http_1", "cloud", 1105)
        .await
        .unwrap();

    assert_eq!(worker.tick_once().await, 1);

    // Second tick MUST NOT replay `slow_write` even though it timed out Ambiguous!
    mcp_store
        .bump_call_demand("ws_real", "sess_http_1", "cloud", 1500)
        .await
        .unwrap();
    assert_eq!(worker.tick_once().await, 1);
    assert_eq!(
        server_state.slow_write_calls.load(Ordering::SeqCst),
        1,
        "mutating tools/call timeout MUST settle Ambiguous and NEVER replay"
    );

    let events = storage.list_thread_events(&key, 0).await.unwrap();
    let res_by_id: BTreeMap<String, serde_json::Value> = events
        .iter()
        .filter(|e| e.event_type == "user.mcp_tool_result")
        .map(|e| (e.payload["call_id"].as_str().unwrap().to_string(), e.payload.clone()))
        .collect();

    assert_eq!(res_by_id["call_json"]["status"], "ok");
    assert_eq!(res_by_id["call_json"]["truncated"], false);
    assert_eq!(
        res_by_id["call_json"]["output"]["content"][0]["text"],
        "found:ilvm"
    );

    assert_eq!(res_by_id["call_sse"]["status"], "ok");
    assert_eq!(
        res_by_id["call_sse"]["output"]["content"][0]["text"],
        "from_streamable_sse"
    );

    // Oversized 32KB output MUST be truncated inline + spilled to disk!
    assert_eq!(res_by_id["call_blob"]["status"], "ok");
    assert_eq!(res_by_id["call_blob"]["truncated"], true);
    let spill_path = res_by_id["call_blob"]["spill_path"]
        .as_str()
        .expect("oversized MCP output must record spill_path");
    assert!(
        std::fs::metadata(spill_path).unwrap().len() > 32 * 1024,
        "spilled file must preserve full 32KB raw MCP output"
    );

    // Slow mutating write MUST settle Ambiguous
    assert_eq!(res_by_id["call_slow"]["status"], "ambiguous");

    // 3. Unauthorized server fast-fails 401 with ZERO retry and ZERO cooldown
    let unauth_key = ThreadKey::new("ws_real", "sess_unauth", "main");
    storage.ensure_thread(&unauth_key, 2000).await.unwrap();
    mcp_store
        .register_server_pending(
            &unauth_key,
            "cloud",
            "unauth-server",
            &serde_json::json!({ "type": "streamable_http", "url": endpoint }),
            2000,
        )
        .await
        .unwrap();
    assert_eq!(worker.tick_once().await, 1);
    assert_eq!(
        server_state.auth_fail_calls.load(Ordering::SeqCst),
        1,
        "HTTP 401 must fast-fail with ZERO retries"
    );
    let unauth_st = mcp_store.list_thread_mcp_states(&unauth_key).await.unwrap();
    assert_eq!(unauth_st[0].status, McpDiscoveryState::AuthFailed);
    assert_eq!(unauth_st[0].cooldown_until_ms, None);

    let _ = std::fs::remove_dir_all(&spill_dir);
    srv.abort();
}

#[tokio::test]
async fn real_legacy_sse_mcp_server_discovery_and_call_e2e() {
    type SseTx = mpsc::UnboundedSender<Result<AxumSseEvent, std::convert::Infallible>>;
    let sse_slot: Arc<Mutex<Option<SseTx>>> = Arc::new(Mutex::new(None));

    let app = Router::new()
        .route(
            "/sse",
            get(|State(slot): State<Arc<Mutex<Option<SseTx>>>>| async move {
                let (tx, rx) = mpsc::unbounded_channel();
                let _ = tx.send(Ok(AxumSseEvent::default()
                    .event("endpoint")
                    .data("/message?session=legacy_1")));
                *slot.lock().await = Some(tx);
                let s = stream::unfold(rx, |mut rx| async move {
                    rx.recv().await.map(|item| (item, rx))
                });
                Sse::new(s).keep_alive(KeepAlive::default())
            }),
        )
        .route(
            "/message",
            post(
                |State(slot): State<Arc<Mutex<Option<SseTx>>>>,
                 Json(body): Json<serde_json::Value>| async move {
                    let method = body["method"].as_str().unwrap_or("");
                    let id = body["id"].clone();
                    let resp = match method {
                        "initialize" => Some(serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": { "protocolVersion": "2024-11-05", "capabilities": { "tools": {} } }
                        })),
                        "tools/list" => Some(serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "tools": [{
                                    "name": "legacy_ping",
                                    "description": "Ping over Legacy SSE MCP",
                                    "inputSchema": { "type": "object", "properties": { "msg": { "type": "string" } } },
                                    "annotations": { "readOnlyHint": true }
                                }]
                            }
                        })),
                        "tools/call" => Some(serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": id,
                            "result": {
                                "content": [{ "type": "text", "text": format!("pong:{}", body["params"]["arguments"]["msg"].as_str().unwrap_or("")) }]
                            }
                        })),
                        _ => None,
                    };
                    if let Some(msg) = resp
                        && let Some(tx) = slot.lock().await.as_ref()
                    {
                        let _ = tx.send(Ok(AxumSseEvent::default()
                            .event("message")
                            .data(msg.to_string())));
                    }
                    StatusCode::ACCEPTED
                },
            ),
        )
        .with_state(sse_slot);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let srv = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });

    let transport = CompositeMcpTransport::new(
        McpTransportPolicy {
            allow_loopback_for_testing: true,
            ..McpTransportPolicy::default()
        },
        Arc::new(openma_bond_mcp::EnvAndConfigCredentialProvider::new()),
    );
    let cfg = serde_json::json!({
        "type": "sse",
        "url": format!("http://{addr}/sse")
    });

    let tools = match transport.list_tools("legacy", &cfg).await {
        McpListOutcome::Ok(t) => t,
        other => panic!("expected Legacy SSE list_tools Ok, got {other:?}"),
    };
    assert_eq!(tools.len(), 1);
    assert_eq!(tools[0].name, "legacy_ping");
    assert!(tools[0].read_only);

    let out = match transport
        .call_tool(
            "legacy",
            &cfg,
            "legacy_ping",
            &serde_json::json!({ "msg": "hello_sse" }),
        )
        .await
    {
        McpCallOutcome::Ok { output } => output,
        other => panic!("expected Legacy SSE call_tool Ok, got {other:?}"),
    };
    assert_eq!(out["content"][0]["text"], "pong:hello_sse");

    srv.abort();
}

#[tokio::test]
async fn real_local_stdio_mcp_subprocess_discovery_call_and_timeout_ambiguous_e2e() {
    let script = r#"
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }) + '\n');
  } else if (req.method === 'tools/list') {
    if (!req.params || !req.params.cursor) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'stdio_add', description: 'Add two numbers locally', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } }, annotations: { readOnlyHint: true } }], nextCursor: 'p2' } }) + '\n');
    } else {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { tools: [{ name: 'stdio_hang', description: 'Hang forever to test timeout', inputSchema: { type: 'object' } }] } }) + '\n');
    }
  } else if (req.method === 'tools/call') {
    if (req.params.name === 'stdio_add') {
      const sum = (req.params.arguments.a || 0) + (req.params.arguments.b || 0);
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text: String(sum) }] } }) + '\n');
    } else if (req.params.name === 'stdio_hang') {
      // intentionally never respond -> parent must timeout Ambiguous and kill child!
    }
  }
});
"#;

    let transport = CompositeMcpTransport::new(
        McpTransportPolicy {
            allow_stdio: true,
            ..McpTransportPolicy::default()
        },
        Arc::new(openma_bond_mcp::EnvAndConfigCredentialProvider::new()),
    );
    let cfg = serde_json::json!({
        "type": "stdio",
        "command": "node",
        "args": ["-e", script],
        "timeout_ms": 2000
    });

    // 1. Paginated stdio discovery
    let tools = match transport.list_tools("local-calc", &cfg).await {
        McpListOutcome::Ok(t) => t,
        other => panic!("expected stdio list_tools Ok, got {other:?}"),
    };
    assert_eq!(tools.len(), 2);
    assert_eq!(tools[0].name, "stdio_add");
    assert!(tools[0].read_only);
    assert_eq!(tools[1].name, "stdio_hang");

    // 2. Real stdio tool call
    let out = match transport
        .call_tool(
            "local-calc",
            &cfg,
            "stdio_add",
            &serde_json::json!({ "a": 19, "b": 23 }),
        )
        .await
    {
        McpCallOutcome::Ok { output } => output,
        other => panic!("expected stdio call_tool Ok, got {other:?}"),
    };
    assert_eq!(out["content"][0]["text"], "42");

    // 3. Hung stdio tool call MUST timeout Ambiguous (and drop kills child cleanly)
    let hang_cfg = serde_json::json!({
        "type": "stdio",
        "command": "node",
        "args": ["-e", script],
        "timeout_ms": 150
    });
    match transport
        .call_tool("local-calc", &hang_cfg, "stdio_hang", &serde_json::json!({}))
        .await
    {
        McpCallOutcome::Ambiguous { reason } => {
            assert!(reason.contains("timed out"), "unexpected reason: {reason}");
        }
        other => panic!("expected Ambiguous on stdio hang, got {other:?}"),
    }
}
