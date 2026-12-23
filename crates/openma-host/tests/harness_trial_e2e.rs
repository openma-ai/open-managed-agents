use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use axum::http::StatusCode;
use futures_util::StreamExt;
use openma_bond_mcp::{
    DemoMcpTransport, McpBondWorker, McpCallOutcome, McpListOutcome, McpTransport, McpWorkerConfig,
    SqlxSqliteMcpBondStore,
};
use openma_core::pomdp::{Action, ActionEffectClass, Observation};
use openma_core::protocol::SessionEventRecord;
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::brain::{BrainConfig, BrainRunner};
use openma_host::doorbell::SessionDoorbell;
use openma_host::env_bond_local::LocalEnvironmentBond;
use openma_host::idempotency::{HttpIdempotencyStore, IdemLookup};
use openma_host::model_port::DefaultModelPort;
use openma_storage::sqlx_store::SqlxSqliteStorage;

#[tokio::test]
async fn live_local_harness_runs_full_pomdp_episode_with_real_sandbox_tools_and_sse() {
    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let api_key = "oma_harness_trial_key";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_trial", "op_1"));
    let state = AppState::new(storage.clone(), auth);

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let workdir = std::env::temp_dir().join(format!("openma-v2-trial-test-{stamp}"));

    let brain = Arc::new(BrainRunner::new(
        storage,
        state.doorbell.clone(),
        state.brain_wake.clone(),
        Arc::new(DefaultModelPort::new()),
        BrainConfig {
            owner_id: "brain_test_1".to_string(),
            workdir_root: workdir.clone(),
            ..BrainConfig::default()
        },
    ));
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let brain_task = tokio::spawn(brain.run_until(async move {
        let _ = shutdown_rx.await;
    }));

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    let agent: serde_json::Value = client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "name": "Local Trial Agent",
            "provider": "local-demo",
            "model": "local-demo-v2",
            "harness": "default"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let agent_id = agent["agent_id"].as_str().unwrap();

    let session: serde_json::Value = client
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({ "agent_id": agent_id }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let session_id = session["session_id"].as_str().unwrap().to_string();

    // Open SSE stream first
    let sse_resp = client
        .get(format!("{base}/v1/sessions/{session_id}/stream"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status(), 200);
    let mut stream = sse_resp.bytes_stream();

    // Trigger user prompt
    let res = client
        .post(format!("{base}/v1/sessions/{session_id}/events"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "verify local v2 harness" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 201);

    // Collect live SSE events until session.status_idle
    let mut seen_types = Vec::new();
    let mut buf = String::new();
    let mut finished = false;
    while !finished {
        let chunk = tokio::time::timeout(Duration::from_secs(10), stream.next())
            .await
            .expect("SSE timeout")
            .expect("stream chunk")
            .expect("bytes");
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(pos) = buf.find("\n\n") {
            let block = buf[..pos].to_string();
            buf = buf[pos + 2..].to_string();
            for line in block.lines() {
                if let Some(data) = line.strip_prefix("data:") {
                    let ev: serde_json::Value = serde_json::from_str(data.trim()).unwrap();
                    let et = ev["event_type"].as_str().unwrap().to_string();
                    if et == "session.status_idle" {
                        assert_eq!(ev["payload"]["env_state"], "Tombstoned");
                        finished = true;
                    }
                    seen_types.push(et);
                }
            }
        }
    }

    assert!(seen_types.contains(&"user.message".to_string()));
    assert!(seen_types.contains(&"session.status_running".to_string()));
    assert!(seen_types.contains(&"agent.tool_use".to_string()));
    assert!(seen_types.contains(&"agent.tool_result".to_string()));
    assert!(seen_types.contains(&"agent.message".to_string()));
    assert!(seen_types.contains(&"session.status_idle".to_string()));

    // Verify real file created on disk by write_file inside isolated sandbox
    let report = workdir
        .join(format!("{session_id}_main"))
        .join("harness_trial_report.txt");
    let content = std::fs::read_to_string(&report).expect("harness_trial_report.txt written");
    assert!(content.contains("verify local v2 harness"));

    // Wait briefly for CAS #5 settle_thread to finish after idle publish
    tokio::time::sleep(Duration::from_millis(50)).await;
    let head: serde_json::Value = client
        .get(format!("{base}/v1/sessions/{session_id}/threads/main"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(head["phase"], "idle");
    assert_eq!(head["ready_kind"], "none");
    assert_eq!(head["consumed_input_seq"], head["last_input_seq"]);
    assert_eq!(head["settled_seq"], head["applied_seq"]);
    assert_eq!(head["calls_settled_seq"], head["applied_seq"]);

    let _ = shutdown_tx.send(());
    let _ = brain_task.await;
    server_task.abort();
    let _ = std::fs::remove_dir_all(&workdir);
}

#[tokio::test]
async fn concurrent_8_sessions_on_file_wal_sqlite_complete_without_busy() {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let root = std::env::temp_dir().join(format!("openma-v2-wal-test-{stamp}"));
    std::fs::create_dir_all(&root).unwrap();
    let db_path = root.join("openma_wal.db");
    let db_url = format!("sqlite://{}", db_path.display());

    let storage = Arc::new(SqlxSqliteStorage::connect(&db_url).await.unwrap());
    let api_key = "oma_wal_concurrent_key";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_wal", "op_wal"));
    let state = AppState::new(storage.clone(), auth);

    let workdir = root.join("sandboxes");
    let brain = Arc::new(BrainRunner::new(
        storage,
        state.doorbell.clone(),
        state.brain_wake.clone(),
        Arc::new(DefaultModelPort::new()),
        BrainConfig {
            owner_id: "brain_wal_1".to_string(),
            workdir_root: workdir.clone(),
            max_concurrent_episodes: 8,
            ..BrainConfig::default()
        },
    ));
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let brain_task = tokio::spawn(brain.run_until(async move {
        let _ = shutdown_rx.await;
    }));

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    let agent: serde_json::Value = client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "name": "Concurrent WAL Agent",
            "provider": "local-demo",
            "model": "local-demo-v2",
            "harness": "default"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let agent_id = agent["agent_id"].as_str().unwrap().to_string();

    // Launch 8 independent sessions concurrently over file-backed WAL SQLite
    let mut handles = Vec::new();
    for idx in 0..8usize {
        let client = client.clone();
        let base = base.clone();
        let agent_id = agent_id.clone();
        handles.push(tokio::spawn(async move {
            let sess: serde_json::Value = client
                .post(format!("{base}/v1/sessions"))
                .header("x-api-key", api_key)
                .json(&serde_json::json!({ "agent_id": agent_id }))
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let sid = sess["session_id"].as_str().unwrap().to_string();
            let post = client
                .post(format!("{base}/v1/sessions/{sid}/events"))
                .header("x-api-key", api_key)
                .json(&serde_json::json!({
                    "thread_id": "main",
                    "events": [{
                        "type": "user.message",
                        "payload": { "text": format!("parallel session #{idx}") }
                    }]
                }))
                .send()
                .await
                .unwrap();
            assert_eq!(post.status(), 201);
            (idx, sid)
        }));
    }

    let mut sessions = Vec::new();
    for h in handles {
        sessions.push(h.await.unwrap());
    }

    // Wait for all 8 sessions to finish and settle cleanly
    let deadline = Instant::now() + Duration::from_secs(15);
    loop {
        let mut settled_count = 0usize;
        for (_, sid) in &sessions {
            let head: serde_json::Value = client
                .get(format!("{base}/v1/sessions/{sid}/threads/main"))
                .header("x-api-key", api_key)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            if head["phase"] == "idle"
                && head["ready_kind"] == "none"
                && head["applied_seq"].as_u64().unwrap_or(0) >= 6
                && head["settled_seq"] == head["applied_seq"]
                && head["consumed_input_seq"] == head["last_input_seq"]
            {
                settled_count += 1;
            }
        }
        if settled_count == sessions.len() {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "only {settled_count}/8 concurrent sessions settled before timeout"
        );
        tokio::time::sleep(Duration::from_millis(50)).await;
    }

    for (idx, sid) in &sessions {
        let report = workdir
            .join(format!("{sid}_main"))
            .join("harness_trial_report.txt");
        let text = std::fs::read_to_string(&report)
            .unwrap_or_else(|e| panic!("missing report for session {sid}: {e}"));
        assert!(text.contains(&format!("parallel session #{idx}")));
    }

    let _ = shutdown_tx.send(());
    let _ = brain_task.await;
    server_task.abort();
    let _ = std::fs::remove_dir_all(&root);
}

#[tokio::test]
async fn sse_lagged_slow_consumer_recovers_all_320_events_gap_free() {
    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let api_key = "oma_sse_lag_key";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_lag", "op_lag"));
    let state = AppState::new(storage, auth);

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    let agent: serde_json::Value = client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "name": "SSE Lag Agent",
            "provider": "local-demo",
            "model": "local-demo-v2",
            "harness": "default"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let session: serde_json::Value = client
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({ "agent_id": agent["agent_id"] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = session["session_id"].as_str().unwrap().to_string();

    // Open SSE stream BEFORE publishing burst, and intentionally do NOT read yet
    // so the 256-slot broadcast buffer overflows (triggering `RecvError::Lagged`).
    let sse_resp = client
        .get(format!("{base}/v1/sessions/{sid}/stream"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status(), 200);
    let mut stream = sse_resp.bytes_stream();

    // Publish 16 batches * 20 events = 320 events (> 256 doorbell ring capacity)
    let total_events = 320usize;
    for batch_idx in 0..16usize {
        let mut events = Vec::with_capacity(20);
        for offset in 0..20usize {
            let n = batch_idx * 20 + offset + 1;
            events.push(serde_json::json!({
                "type": "agent.delta",
                "payload": { "index": n }
            }));
        }
        let resp = client
            .post(format!("{base}/v1/sessions/{sid}/events"))
            .header("x-api-key", api_key)
            .json(&serde_json::json!({
                "thread_id": "main",
                "events": events
            }))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 201);
    }

    // Drain SSE stream and assert all 320 sequence numbers arrive gap-free and strictly ordered
    let mut seen_seqs = Vec::with_capacity(total_events);
    let mut buf = String::new();
    while seen_seqs.len() < total_events {
        let chunk = tokio::time::timeout(Duration::from_secs(10), stream.next())
            .await
            .expect("SSE lag recovery timeout")
            .expect("stream frame")
            .expect("bytes");
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(pos) = buf.find("\n\n") {
            let block = buf[..pos].to_string();
            buf = buf[pos + 2..].to_string();
            for line in block.lines() {
                if let Some(data) = line.strip_prefix("data:") {
                    let ev: serde_json::Value = serde_json::from_str(data.trim()).unwrap();
                    seen_seqs.push(ev["thread_seq"].as_u64().unwrap());
                }
            }
        }
    }

    let expected: Vec<u64> = (1..=(total_events as u64)).collect();
    assert_eq!(seen_seqs, expected, "SSE missed or duplicated events on Lagged resync");

    server_task.abort();
}

#[tokio::test]
async fn async_bash_timeout_returns_ambiguous_without_blocking_runtime() {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let dir = std::env::temp_dir().join(format!("openma-v2-timeout-test-{stamp}"));
    let mut bond = LocalEnvironmentBond::provision_and_claim(dir.clone()).unwrap();

    let started = Instant::now();
    let ticker = tokio::spawn(async {
        tokio::time::sleep(Duration::from_millis(30)).await;
        42usize
    });

    let action = Action {
        id: "act_timeout_1".to_string(),
        kind: "bash".to_string(),
        effect_class: ActionEffectClass::ExternalMutating,
        estimated_cost_picodollars: 0,
        params: serde_json::json!({
            "command": "sleep 5",
            "timeout_ms": 120
        }),
    };
    let obs = bond.step_async(&action, Duration::from_secs(10)).await;
    let elapsed = started.elapsed();

    assert_eq!(ticker.await.unwrap(), 42);
    assert!(
        elapsed < Duration::from_secs(2),
        "timed-out bash should kill subprocess promptly, elapsed={elapsed:?}"
    );
    match obs {
        Observation::Ambiguous { action_id, reason } => {
            assert_eq!(action_id, "act_timeout_1");
            assert!(reason.contains("timed out"), "unexpected reason: {reason}");
        }
        other => panic!("expected Observation::Ambiguous on timeout, got {other:?}"),
    }

    let _ = bond.release_and_tombstone();
    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn doorbell_prunes_idle_channels_and_idempotency_enforces_capacity_bound() {
    let doorbell = SessionDoorbell::new();
    let rx = doorbell.subscribe("ws_1", "sess_idle").await;
    assert_eq!(doorbell.active_channel_count().await, 1);
    drop(rx);

    doorbell
        .publish(&[SessionEventRecord {
            workspace_id: "ws_1".to_string(),
            session_id: "sess_idle".to_string(),
            thread_id: "main".to_string(),
            thread_seq: 1,
            event_id: "ev_1".to_string(),
            event_type: "user.message".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({}),
            created_at_ms: 1,
        }])
        .await;
    assert_eq!(doorbell.active_channel_count().await, 0);

    let idem = HttpIdempotencyStore::with_limits(60_000, 3);
    for i in 0..5 {
        idem.store(
            "ws_1",
            "POST",
            "/v1/sessions/s1/events",
            &format!("k_{i}"),
            format!("hash_{i}"),
            StatusCode::CREATED,
            serde_json::json!({ "i": i }),
        )
        .await;
    }
    assert_eq!(idem.len().await, 3);
    assert!(matches!(
        idem.lookup("ws_1", "POST", "/v1/sessions/s1/events", "k_0", "hash_0")
            .await,
        IdemLookup::Miss
    ));
    assert!(matches!(
        idem.lookup("ws_1", "POST", "/v1/sessions/s1/events", "k_4", "hash_4")
            .await,
        IdemLookup::Replay(_)
    ));
}

#[tokio::test]
async fn colocated_brain_and_mcp_bond_worker_complete_full_eventlog_mcp_loop() {
    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let mcp_store = Arc::new(
        SqlxSqliteMcpBondStore::from_pool(storage.pool().clone())
            .await
            .unwrap(),
    );

    let api_key = "oma_mcp_colocated_key";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_mcp", "op_mcp"));
    let state = AppState::new(storage.clone(), auth).with_mcp_store(mcp_store.clone());

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let workdir = std::env::temp_dir().join(format!("openma-v2-mcp-e2e-{stamp}"));

    // 1. Spawn BrainRunner (ZERO direct MCP transport / worker references!)
    let brain = Arc::new(
        BrainRunner::new(
            storage.clone(),
            state.doorbell.clone(),
            state.brain_wake.clone(),
            Arc::new(DefaultModelPort::new()),
            BrainConfig {
                owner_id: "brain_mcp_1".to_string(),
                workdir_root: workdir.clone(),
                ..BrainConfig::default()
            },
        )
        .with_mcp_bond(
            mcp_store.clone(),
            state.mcp_wake.clone(),
            state.mcp_ready_notify.clone(),
        ),
    );
    let (brain_stop_tx, brain_stop_rx) = tokio::sync::oneshot::channel::<()>();
    let brain_task = tokio::spawn(brain.run_until(async move {
        let _ = brain_stop_rx.await;
    }));

    // 2. Spawn independent McpBondWorker co-located in the same process, communicating ONLY via EventLog + MCP store
    let mcp_worker = Arc::new(McpBondWorker::new(
        storage,
        mcp_store,
        Arc::new(DemoMcpTransport::new()),
        state.mcp_wake.clone(),
        state.brain_wake.clone(),
        state.mcp_ready_notify.clone(),
        Some(state.doorbell.clone()),
        McpWorkerConfig::default(),
    ));
    let (mcp_stop_tx, mcp_stop_rx) = tokio::sync::oneshot::channel::<()>();
    let mcp_task = tokio::spawn(mcp_worker.run_until(async move {
        let _ = mcp_stop_rx.await;
    }));

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    let agent: serde_json::Value = client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "name": "MCP Trial Agent",
            "provider": "local-demo",
            "model": "local-demo-v2",
            "harness": "default"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    // Create session with MCP server configured -> triggers non-blocking warmup in background!
    let session: serde_json::Value = client
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "agent_id": agent["agent_id"],
            "config": { "mcp_servers": ["openma-docs"] }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = session["session_id"].as_str().unwrap().to_string();

    let sse_resp = client
        .get(format!("{base}/v1/sessions/{sid}/stream"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status(), 200);
    let mut stream = sse_resp.bytes_stream();

    let post = client
        .post(format!("{base}/v1/sessions/{sid}/events"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "find v2 onion architecture ADR" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(post.status(), 201);

    // Collect full live SSE sequence until `session.status_idle`
    let mut seen_types = Vec::new();
    let mut buf = String::new();
    let mut finished = false;
    while !finished {
        let chunk = tokio::time::timeout(Duration::from_secs(10), stream.next())
            .await
            .expect("MCP SSE timeout")
            .expect("chunk")
            .expect("bytes");
        buf.push_str(&String::from_utf8_lossy(&chunk));
        while let Some(pos) = buf.find("\n\n") {
            let block = buf[..pos].to_string();
            buf = buf[pos + 2..].to_string();
            for line in block.lines() {
                if let Some(data) = line.strip_prefix("data:") {
                    let ev: serde_json::Value = serde_json::from_str(data.trim()).unwrap();
                    let et = ev["event_type"].as_str().unwrap().to_string();
                    if et == "session.status_idle" {
                        finished = true;
                    }
                    seen_types.push(et);
                }
            }
        }
    }

    assert_eq!(
        seen_types,
        vec![
            "user.message",
            "session.status_running",
            "agent.tool_use",        // Epistemic tool_search progressive disclosure
            "agent.tool_result",     // Full schema returned for matched tool
            "agent.mcp_tool_use",    // Brain emits EventLog MCP call
            "session.mcp_delivered", // Independent McpBondWorker marks delivery
            "user.mcp_tool_result",  // Independent McpBondWorker writes result to EventLog
            "agent.mcp_tool_result", // Brain consumes EventLog result
            "agent.message",         // Final answer with verified MCP observation
            "session.status_idle",
        ]
    );

    tokio::time::sleep(Duration::from_millis(50)).await;
    let head: serde_json::Value = client
        .get(format!("{base}/v1/sessions/{sid}/threads/main"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(head["phase"], "idle");
    assert_eq!(head["ready_kind"], "none");
    assert_eq!(head["open_calls_count"], 0);
    assert_eq!(head["settled_seq"], head["applied_seq"]);
    assert_eq!(head["calls_settled_seq"], head["applied_seq"]);
    assert_eq!(head["consumed_input_seq"], head["last_input_seq"]);

    let _ = brain_stop_tx.send(());
    let _ = mcp_stop_tx.send(());
    let _ = brain_task.await;
    let _ = mcp_task.await;
    server_task.abort();
    let _ = std::fs::remove_dir_all(&workdir);
}

struct SlowDemoMcpTransport {
    delay: Duration,
}

#[async_trait]
impl McpTransport for SlowDemoMcpTransport {
    async fn list_tools(
        &self,
        server_name: &str,
        transport_config: &serde_json::Value,
    ) -> McpListOutcome {
        DemoMcpTransport::new()
            .list_tools(server_name, transport_config)
            .await
    }

    async fn call_tool(
        &self,
        server_name: &str,
        transport_config: &serde_json::Value,
        tool_name: &str,
        arguments: &serde_json::Value,
    ) -> McpCallOutcome {
        tokio::time::sleep(self.delay).await;
        DemoMcpTransport::new()
            .call_tool(server_name, transport_config, tool_name, arguments)
            .await
    }
}

#[tokio::test]
async fn slow_mcp_parks_brain_1_into_cold_hibernation_and_resumes_statelessly_on_brain_2_epoch_2() {
    let storage = Arc::new(SqlxSqliteStorage::connect("sqlite::memory:").await.unwrap());
    let mcp_store = Arc::new(
        SqlxSqliteMcpBondStore::from_pool(storage.pool().clone())
            .await
            .unwrap(),
    );

    let api_key = "oma_cold_park_key";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_cold", "op_cold"));
    let state = AppState::new(storage.clone(), auth).with_mcp_store(mcp_store.clone());

    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_nanos();
    let workdir = std::env::temp_dir().join(format!("openma-v2-cold-park-{stamp}"));

    // 1. Start independent slow MCP Worker (250ms tool execution)
    let mcp_worker = Arc::new(McpBondWorker::new(
        storage.clone(),
        mcp_store.clone(),
        Arc::new(SlowDemoMcpTransport {
            delay: Duration::from_millis(250),
        }),
        state.mcp_wake.clone(),
        state.brain_wake.clone(),
        state.mcp_ready_notify.clone(),
        Some(state.doorbell.clone()),
        McpWorkerConfig::default(),
    ));
    let (mcp_stop_tx, mcp_stop_rx) = tokio::sync::oneshot::channel::<()>();
    let mcp_task = tokio::spawn(mcp_worker.run_until(async move {
        let _ = mcp_stop_rx.await;
    }));

    // 2. Start Brain #1 with short 40ms hot-wait window -> MUST park cleanly into `requires_action`!
    let brain1 = Arc::new(
        BrainRunner::new(
            storage.clone(),
            state.doorbell.clone(),
            state.brain_wake.clone(),
            Arc::new(DefaultModelPort::new()),
            BrainConfig {
                owner_id: "brain_hot_park_1".to_string(),
                workdir_root: workdir.clone(),
                hot_wait_window: Duration::from_millis(40),
                ..BrainConfig::default()
            },
        )
        .with_mcp_bond(
            mcp_store.clone(),
            state.mcp_wake.clone(),
            state.mcp_ready_notify.clone(),
        ),
    );
    let (b1_stop_tx, b1_stop_rx) = tokio::sync::oneshot::channel::<()>();
    let b1_task = tokio::spawn(brain1.run_until(async move {
        let _ = b1_stop_rx.await;
    }));

    let app = build_router(state.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let base = format!("http://{addr}");
    let client = reqwest::Client::new();

    let agent: serde_json::Value = client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "name": "Cold Hibernation Agent",
            "provider": "local-demo",
            "model": "local-demo-v2",
            "harness": "default"
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();

    let session: serde_json::Value = client
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "agent_id": agent["agent_id"],
            "config": { "mcp_servers": ["openma-docs"] }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = session["session_id"].as_str().unwrap().to_string();

    let post = client
        .post(format!("{base}/v1/sessions/{sid}/events"))
        .header("x-api-key", api_key)
        .json(&serde_json::json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "test cold hibernation resume" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(post.status(), 201);

    // 3. Wait until Brain #1 parks thread into Cold Hibernation (`phase == "requires_action"`), then kill Brain #1!
    let park_deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let head: serde_json::Value = client
            .get(format!("{base}/v1/sessions/{sid}/threads/main"))
            .header("x-api-key", api_key)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if head["phase"] == "requires_action" && head["open_calls_count"] == 1 {
            assert_eq!(head["ready_kind"], "none");
            break;
        }
        assert!(
            Instant::now() < park_deadline,
            "Brain #1 never entered cold hibernation requires_action: last head={head}"
        );
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    // Completely shut down Brain #1 so ONLY a brand-new Brain #2 can resume!
    let _ = b1_stop_tx.send(());
    let _ = b1_task.await;

    // 4. Wait until slow MCP Worker completes & atomically wakes thread (`requires_action -> idle + immediate`)
    let wake_deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let head: serde_json::Value = client
            .get(format!("{base}/v1/sessions/{sid}/threads/main"))
            .header("x-api-key", api_key)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if head["phase"] == "idle" && head["ready_kind"] == "immediate" {
            assert_eq!(head["open_calls_count"], 0);
            break;
        }
        assert!(
            Instant::now() < wake_deadline,
            "MCP result never woke parked thread: last head={head}"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    // 5. Launch a brand-new Brain #2 (zero shared memory with Brain #1!) -> MUST resume statelessly on epoch=2!
    let brain2 = Arc::new(
        BrainRunner::new(
            storage,
            state.doorbell.clone(),
            state.brain_wake.clone(),
            Arc::new(DefaultModelPort::new()),
            BrainConfig {
                owner_id: "brain_cold_resume_2".to_string(),
                workdir_root: workdir.clone(),
                ..BrainConfig::default()
            },
        )
        .with_mcp_bond(
            mcp_store,
            state.mcp_wake.clone(),
            state.mcp_ready_notify.clone(),
        ),
    );
    let (b2_stop_tx, b2_stop_rx) = tokio::sync::oneshot::channel::<()>();
    let b2_task = tokio::spawn(brain2.run_until(async move {
        let _ = b2_stop_rx.await;
    }));

    let settle_deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let head: serde_json::Value = client
            .get(format!("{base}/v1/sessions/{sid}/threads/main"))
            .header("x-api-key", api_key)
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();
        if head["phase"] == "idle"
            && head["ready_kind"] == "none"
            && head["settled_seq"] == head["applied_seq"]
            && head["applied_seq"].as_u64().unwrap_or(0) >= 10
        {
            assert_eq!(head["consumed_input_seq"], head["last_input_seq"]);
            break;
        }
        assert!(
            Instant::now() < settle_deadline,
            "Brain #2 failed to resume & settle: last head={head}"
        );
        tokio::time::sleep(Duration::from_millis(15)).await;
    }

    // 6. Verify exact EventLog handoff: epoch=1 (brain_hot_park_1) -> park -> epoch=2 (brain_cold_resume_2) -> agent.message
    let evs_resp: serde_json::Value = client
        .get(format!("{base}/v1/sessions/{sid}/events?thread_id=main&after_seq=0"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let events = evs_resp["data"].as_array().unwrap();
    let types: Vec<&str> = events
        .iter()
        .map(|e| e["event_type"].as_str().unwrap())
        .collect();
    assert_eq!(
        types,
        vec![
            "user.message",
            "session.status_running", // epoch=1 brain_hot_park_1
            "agent.tool_use",         // tool_search
            "agent.tool_result",
            "agent.mcp_tool_use",     // Brain #1 parks into requires_action & exits
            "session.mcp_delivered",  // Independent slow McpBondWorker
            "user.mcp_tool_result",   // Atomically wakes requires_action -> idle + immediate
            "session.status_running", // epoch=2 brain_cold_resume_2 resumes statelessly!
            "agent.mcp_tool_result",  // Brain #2 reconciles EventLog result
            "agent.message",          // Brain #2 completes turn cleanly
            "session.status_idle",
        ]
    );
    let final_msg = events
        .iter()
        .find(|e| e["event_type"] == "agent.message")
        .unwrap();
    assert_eq!(final_msg["payload"]["resumed_epoch"], 2);
    assert_eq!(final_msg["payload"]["owner_id"], "brain_cold_resume_2");
    assert_eq!(final_msg["payload"]["budget_spent_steps"], 2);

    let _ = b2_stop_tx.send(());
    let _ = mcp_stop_tx.send(());
    let _ = b2_task.await;
    let _ = mcp_task.await;
    server_task.abort();
    let _ = std::fs::remove_dir_all(&workdir);
}
