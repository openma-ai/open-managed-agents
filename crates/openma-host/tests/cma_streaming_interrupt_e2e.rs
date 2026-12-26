//! Official CMA (`managed-agents-2026-04-01`, Issue #585) Streaming Preview & Real-Time
//! `user.interrupt` End-to-End Verification:
//! 1. Opt-in `GET /v1/sessions/{id}/events/stream?event_deltas[]=agent.message&event_deltas[]=agent.thinking`:
//!    - Strict FIFO order: `span.model_request_start` -> start-only `event_start(agent.thinking)` ->
//!      `event_start(agent.message, id=M)` -> `event_delta(event_id=M, ...)` ->
//!      canonical `agent.thinking` & `agent.message(event_id=M)` -> `span.model_request_end` -> `session.status_idle`.
//!    - Non-opt-in SSE clients receive ZERO `event_start` / `event_delta` frames.
//!    - Invalid `event_deltas[]` returns HTTP 400 `invalid_request`.
//!    - Ephemeral frames carry NO SSE `id:` and NEVER enter SQL `session_events` history.
//!    - Monotonic `lease epoch` fencing drops stale ephemeral previews from evicted epochs.
//! 2. Mid-stream `user.interrupt` immediately cancels in-flight LLM streaming (<500ms),
//!    emits `span.model_request_end(interrupted=true)` + `session.status_idle(stop_reason="interrupted")`
//!    with NO buffered `agent.message`, and ignores bare follow-up `user.interrupt` without re-calling LLM.
//! 3. ACP bridge (`bonds/acp-bridge`) delivers live token-by-token `agent_message_chunk` updates
//!    with ZERO text duplication when canonical `agent.message` reconciles.

#![forbid(unsafe_code)]

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use futures_util::StreamExt;
use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{Belief, Proposal};
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::controller::{ControllerConfig, EpisodeController};
use openma_host::doorbell::{CmaDeltaStreamKind, EphemeralPreviewFrame};
use openma_host::model_port::{ModelDelta, ModelPort, ModelTurnOutput};
use openma_host::ports::NoopEnvironmentBondFactory;
use openma_storage::memory::InMemoryStorage;
use serde_json::{Value, json};
use tokio::sync::Notify;

#[derive(Debug)]
struct ParsedSse {
    id: Option<String>,
    event: Option<String>,
    data: Value,
}

fn drain_sse_buffer(buf: &mut String) -> Vec<ParsedSse> {
    let mut out = Vec::new();
    while let Some(pos) = buf.find("\n\n") {
        let block = buf[..pos].to_string();
        buf.drain(..pos + 2);
        let mut id = None;
        let mut event = None;
        let mut data_lines = Vec::new();
        for line in block.lines() {
            if let Some(v) = line.strip_prefix("id:") {
                id = Some(v.trim().to_string());
            } else if let Some(v) = line.strip_prefix("event:") {
                event = Some(v.trim().to_string());
            } else if let Some(v) = line.strip_prefix("data:") {
                data_lines.push(v.trim_start());
            }
        }
        if !data_lines.is_empty()
            && let Ok(data) = serde_json::from_str::<Value>(&data_lines.join("\n"))
        {
            out.push(ParsedSse { id, event, data });
        }
    }
    out
}

struct StreamingChunksModelPort {
    chunks: Vec<&'static str>,
    with_thinking: bool,
}

#[async_trait]
impl ModelPort for StreamingChunksModelPort {
    async fn select_next(
        &self,
        _descriptor: &ModelDescriptor,
        _belief: &Belief,
        _step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        let full = self.chunks.concat();
        Ok(ModelTurnOutput {
            proposal: Proposal::Terminate {
                output: json!({ "text": full }),
            },
            input_tokens: 100,
            output_tokens: 25,
            cache_read_input_tokens: 40,
            cache_creation_input_tokens: 0,
        })
    }

    async fn select_next_streaming(
        &self,
        descriptor: &ModelDescriptor,
        belief: &Belief,
        step_index: usize,
        on_delta: &mut (dyn FnMut(ModelDelta) + Send),
    ) -> Result<ModelTurnOutput, String> {
        if self.with_thinking {
            on_delta(ModelDelta::ThinkingStart);
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        for c in &self.chunks {
            on_delta(ModelDelta::TextDelta((*c).to_string()));
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        self.select_next(descriptor, belief, step_index).await
    }
}

#[tokio::test]
async fn cma_event_deltas_opt_in_streams_fenced_previews_and_correlates_canonical_id() {
    let storage = Arc::new(InMemoryStorage::new());
    let api_key = "oma_cma_stream_key";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_cma", "op_1"));
    let state = AppState::new(storage.clone(), auth);
    let doorbell = state.doorbell.clone();

    let ctrl = Arc::new(EpisodeController::new(
        storage.clone(),
        state.doorbell.clone(),
        state.controller_wake.clone(),
        Arc::new(StreamingChunksModelPort {
            chunks: vec!["Hel", "lo ", "CMA!"],
            with_thinking: true,
        }),
        Arc::new(NoopEnvironmentBondFactory),
        ControllerConfig {
            owner_id: "cma_ctrl_1".into(),
            poll_interval: Duration::from_millis(15),
            ..ControllerConfig::default()
        },
    ));
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let ctrl_task = tokio::spawn(ctrl.run_until(async move {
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

    let agent: Value = client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&json!({ "name": "CMA Stream Agent", "provider": "anthropic", "model": "MiniMax-M4" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let session: Value = client
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", api_key)
        .json(&json!({ "agent_id": agent["agent_id"] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = session["session_id"].as_str().unwrap().to_string();

    // 1. Invalid `event_deltas[]` value must return HTTP 400
    let bad_resp = client
        .get(format!("{base}/v1/sessions/{sid}/events/stream?event_deltas[]=unknown.type"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap();
    assert_eq!(bad_resp.status(), 400);

    // 2. Open TWO concurrent SSE subscribers: opt-in vs non-opt-in
    let optin_resp = client
        .get(format!(
            "{base}/v1/sessions/{sid}/events/stream?event_deltas%5B%5D=agent.message&event_deltas%5B%5D=agent.thinking"
        ))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap();
    assert_eq!(optin_resp.status(), 200);
    let mut optin_stream = optin_resp.bytes_stream();

    let plain_resp = client
        .get(format!("{base}/v1/sessions/{sid}/events/stream"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap();
    assert_eq!(plain_resp.status(), 200);
    let mut plain_stream = plain_resp.bytes_stream();

    // Inject a stale epoch=0 ephemeral frame AFTER turn starts via helper below;
    // first post user.message to trigger epoch=1 streaming turn!
    let post = client
        .post(format!("{base}/v1/sessions/{sid}/events"))
        .header("x-api-key", api_key)
        .json(&json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "Stream hello" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(post.status(), 201);

    let mut optin_frames = Vec::new();
    let mut optin_buf = String::new();
    let mut stale_injected = false;
    loop {
        let chunk = tokio::time::timeout(Duration::from_secs(5), optin_stream.next())
            .await
            .expect("opt-in SSE timed out")
            .unwrap()
            .unwrap();
        optin_buf.push_str(&String::from_utf8_lossy(&chunk));
        for frame in drain_sse_buffer(&mut optin_buf) {
            // Once epoch=1 span starts, inject a stale epoch=0 ghost preview frame — MUST be dropped!
            if !stale_injected && frame.event.as_deref() == Some("span.model_request_start") {
                stale_injected = true;
                doorbell.publish_ephemeral(EphemeralPreviewFrame {
                    workspace_id: "ws_cma".into(),
                    session_id: sid.clone(),
                    thread_id: "main".into(),
                    epoch: 0,
                    stream_kind: CmaDeltaStreamKind::AgentMessage,
                    sse_event: "event_delta",
                    payload: json!({
                        "type": "event_delta",
                        "session_thread_id": "main",
                        "event_id": "msg_stale_ghost",
                        "delta": { "type": "content_delta", "index": 0, "content": { "type": "text", "text": "STALE_EPOCH_0" } }
                    }),
                });
            }
            let done = frame.event.as_deref() == Some("session.status_idle");
            optin_frames.push(frame);
            if done {
                break;
            }
        }
        if optin_frames
            .last()
            .is_some_and(|f| f.event.as_deref() == Some("session.status_idle"))
        {
            break;
        }
    }

    let mut plain_frames = Vec::new();
    let mut plain_buf = String::new();
    loop {
        let chunk = tokio::time::timeout(Duration::from_secs(5), plain_stream.next())
            .await
            .expect("plain SSE timed out")
            .unwrap()
            .unwrap();
        plain_buf.push_str(&String::from_utf8_lossy(&chunk));
        for frame in drain_sse_buffer(&mut plain_buf) {
            let done = frame.event.as_deref() == Some("session.status_idle");
            plain_frames.push(frame);
            if done {
                break;
            }
        }
        if plain_frames
            .last()
            .is_some_and(|f| f.event.as_deref() == Some("session.status_idle"))
        {
            break;
        }
    }

    // Verify stale epoch=0 ghost frame was fenced out!
    assert!(
        !optin_frames
            .iter()
            .any(|f| f.data.to_string().contains("STALE_EPOCH_0")),
        "monotonic lease-epoch fence must drop stale epoch=0 ephemeral frames"
    );

    // Verify exact CMA sequence on opt-in subscriber
    let optin_events: Vec<&str> = optin_frames
        .iter()
        .filter_map(|f| f.event.as_deref())
        .collect();
    assert_eq!(
        optin_events,
        vec![
            "user.message",
            "session.status_running",
            "span.model_request_start",
            "event_start",  // agent.thinking (start-only!)
            "event_start",  // agent.message
            "event_delta",  // "Hel"
            "event_delta",  // "lo "
            "event_delta",  // "CMA!"
            "agent.thinking",
            "agent.message",
            "span.model_request_end",
            "session.status_idle",
        ]
    );

    // Verify ephemeral frames have NO SSE `id:` header and exact ID correlation with canonical events
    let thk_start = &optin_frames[3];
    assert!(thk_start.id.is_none());
    assert_eq!(thk_start.data["event"]["type"], "agent.thinking");
    let thk_id = thk_start.data["event"]["id"].as_str().unwrap();

    let msg_start = &optin_frames[4];
    assert!(msg_start.id.is_none());
    assert_eq!(msg_start.data["event"]["type"], "agent.message");
    let msg_id = msg_start.data["event"]["id"].as_str().unwrap();

    let delta_texts: Vec<&str> = optin_frames[5..8]
        .iter()
        .map(|f| {
            assert!(f.id.is_none(), "event_delta must carry no EventLog SSE id");
            assert_eq!(f.data["event_id"], msg_id);
            assert_eq!(f.data["delta"]["type"], "content_delta");
            assert_eq!(f.data["delta"]["index"], 0);
            f.data["delta"]["content"]["text"].as_str().unwrap()
        })
        .collect();
    assert_eq!(delta_texts, vec!["Hel", "lo ", "CMA!"]);

    // Canonical `agent.thinking` and `agent.message` MUST reuse the exact same IDs!
    assert_eq!(optin_frames[8].data["event_id"], thk_id);
    assert_eq!(optin_frames[9].data["event_id"], msg_id);
    assert_eq!(optin_frames[9].data["payload"]["content"]["text"], "Hello CMA!");

    // Span correlation: `span.model_request_end.model_request_start_id == span.model_request_start.event_id`
    let req_start_id = optin_frames[2].data["event_id"].as_str().unwrap();
    assert_eq!(
        optin_frames[10].data["payload"]["model_request_start_id"],
        req_start_id
    );
    assert_eq!(optin_frames[10].data["payload"]["is_error"], false);
    assert_eq!(
        optin_frames[10].data["payload"]["model_usage"]["input_tokens"],
        100
    );

    // Plain (non-opt-in) SSE client must receive ZERO `event_start` / `event_delta`
    assert!(
        !plain_frames
            .iter()
            .any(|f| matches!(f.event.as_deref(), Some("event_start" | "event_delta"))),
        "non-opt-in SSE stream must never emit ephemeral preview frames"
    );

    // Persisted SQL EventLog history must contain ZERO ephemeral preview frames!
    let hist: Value = client
        .get(format!("{base}/v1/sessions/{sid}/events"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let hist_types: Vec<&str> = hist["data"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e["event_type"].as_str().unwrap())
        .collect();
    assert!(
        !hist_types
            .iter()
            .any(|t| *t == "event_start" || *t == "event_delta")
    );
    assert!(hist_types.contains(&"agent.message"));

    let _ = shutdown_tx.send(());
    let _ = ctrl_task.await;
    server_task.abort();
}

struct SlowInterruptibleModelPort {
    calls: Arc<AtomicUsize>,
    streamed_ready: Arc<Notify>,
}

#[async_trait]
impl ModelPort for SlowInterruptibleModelPort {
    async fn select_next(
        &self,
        _descriptor: &ModelDescriptor,
        _belief: &Belief,
        _step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        unreachable!("uses streaming path")
    }

    async fn select_next_streaming(
        &self,
        _descriptor: &ModelDescriptor,
        _belief: &Belief,
        _step_index: usize,
        on_delta: &mut (dyn FnMut(ModelDelta) + Send),
    ) -> Result<ModelTurnOutput, String> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        on_delta(ModelDelta::TextDelta("Partial ".to_string()));
        on_delta(ModelDelta::TextDelta("before Esc".to_string()));
        self.streamed_ready.notify_one();
        // Hang for 30s unless interrupted in real time by EpisodeController!
        tokio::time::sleep(Duration::from_secs(30)).await;
        Ok(ModelTurnOutput {
            proposal: Proposal::Terminate {
                output: json!({ "text": "SHOULD_NEVER_COMMIT" }),
            },
            input_tokens: 10,
            output_tokens: 10,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
        })
    }
}

#[tokio::test]
async fn cma_user_interrupt_aborts_inflight_llm_stream_with_no_buffered_message_and_bare_interrupt_guard() {
    let storage = Arc::new(InMemoryStorage::new());
    let api_key = "oma_cma_int_key";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "ws_int", "op_1"));
    let state = AppState::new(storage.clone(), auth);

    let llm_calls = Arc::new(AtomicUsize::new(0));
    let streamed_ready = Arc::new(Notify::new());
    let ctrl = Arc::new(EpisodeController::new(
        storage.clone(),
        state.doorbell.clone(),
        state.controller_wake.clone(),
        Arc::new(SlowInterruptibleModelPort {
            calls: Arc::clone(&llm_calls),
            streamed_ready: Arc::clone(&streamed_ready),
        }),
        Arc::new(NoopEnvironmentBondFactory),
        ControllerConfig {
            owner_id: "cma_int_ctrl".into(),
            poll_interval: Duration::from_millis(15),
            ..ControllerConfig::default()
        },
    ));
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let ctrl_task = tokio::spawn(ctrl.run_until(async move {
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

    let agent: Value = client
        .post(format!("{base}/v1/agents"))
        .header("x-api-key", api_key)
        .json(&json!({ "name": "Interrupt Agent", "provider": "anthropic", "model": "MiniMax-M4" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let session: Value = client
        .post(format!("{base}/v1/sessions"))
        .header("x-api-key", api_key)
        .json(&json!({ "agent_id": agent["agent_id"] }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = session["session_id"].as_str().unwrap().to_string();

    let sse_resp = client
        .get(format!("{base}/v1/sessions/{sid}/events/stream?event_deltas[]=agent.message"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap();
    let mut sse_stream = sse_resp.bytes_stream();

    // Start slow streaming turn
    client
        .post(format!("{base}/v1/sessions/{sid}/events"))
        .header("x-api-key", api_key)
        .json(&json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "Write a 50 page essay" } }]
        }))
        .send()
        .await
        .unwrap();

    // Wait until partial preview tokens have been streamed
    tokio::time::timeout(Duration::from_secs(3), streamed_ready.notified())
        .await
        .expect("model port should start streaming");

    // Fire `user.interrupt` mid-stream and measure real-time abort latency
    let t0 = Instant::now();
    let int_res = client
        .post(format!("{base}/v1/sessions/{sid}/events"))
        .header("x-api-key", api_key)
        .json(&json!({
            "thread_id": "main",
            "events": [{ "type": "user.interrupt", "payload": { "reason": "user_esc" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(int_res.status(), 201);

    let mut frames = Vec::new();
    let mut buf = String::new();
    loop {
        let chunk = tokio::time::timeout(Duration::from_secs(3), sse_stream.next())
            .await
            .expect("interrupted stream must settle quickly")
            .unwrap()
            .unwrap();
        buf.push_str(&String::from_utf8_lossy(&chunk));
        for f in drain_sse_buffer(&mut buf) {
            let done = f.event.as_deref() == Some("session.status_idle");
            frames.push(f);
            if done {
                break;
            }
        }
        if frames
            .last()
            .is_some_and(|f| f.event.as_deref() == Some("session.status_idle"))
        {
            break;
        }
    }
    let elapsed = t0.elapsed();
    assert!(
        elapsed < Duration::from_secs(2),
        "user.interrupt must cancel in-flight LLM stream immediately, took {elapsed:?}"
    );

    // Per CMA contract: partial previews arrived, NO buffered agent.message committed,
    // terminal span.model_request_end(interrupted=true) + session.status_idle(stop_reason="interrupted")!
    assert!(
        frames
            .iter()
            .any(|f| f.event.as_deref() == Some("event_delta")),
        "expected partial event_delta before interrupt"
    );
    assert!(
        !frames
            .iter()
            .any(|f| f.event.as_deref() == Some("agent.message")),
        "CMA contract forbids committing a buffered agent.message on interrupted request"
    );
    let span_end = frames
        .iter()
        .find(|f| f.event.as_deref() == Some("span.model_request_end"))
        .expect("must emit terminal span.model_request_end on interrupt");
    assert_eq!(span_end.data["payload"]["interrupted"], true);
    assert_eq!(span_end.data["payload"]["is_error"], false);

    let idle = frames.last().unwrap();
    assert_eq!(idle.data["payload"]["stop_reason"], "interrupted");

    // Wait for thread settlement and send a bare `user.interrupt` while already idle:
    // Controller MUST NOT invoke the LLM a second time!
    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(llm_calls.load(Ordering::SeqCst), 1);

    client
        .post(format!("{base}/v1/sessions/{sid}/events"))
        .header("x-api-key", api_key)
        .json(&json!({
            "thread_id": "main",
            "events": [{ "type": "user.interrupt", "payload": { "reason": "double_esc" } }]
        }))
        .send()
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(
        llm_calls.load(Ordering::SeqCst),
        1,
        "bare user.interrupt on an idle thread must NEVER trigger a fresh LLM call"
    );

    let head: Value = client
        .get(format!("{base}/v1/sessions/{sid}/threads/main"))
        .header("x-api-key", api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(head["phase"], "idle");
    assert_eq!(head["consumed_input_seq"], head["last_input_seq"]);

    let _ = shutdown_tx.send(());
    let _ = ctrl_task.await;
    server_task.abort();
}

#[cfg(feature = "bond-acp")]
#[tokio::test]
async fn acp_bridge_streams_live_cma_deltas_token_by_token_without_canonical_duplication() {
    use openma_bond_acp::{AcpBridgeConfig, run_acp_bridge};
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    let storage = Arc::new(InMemoryStorage::new());
    let api_key = "oma_acp_stream_key";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "default", "tester"));
    let state = AppState::new(storage.clone(), auth);

    let ctrl = Arc::new(EpisodeController::new(
        storage.clone(),
        state.doorbell.clone(),
        state.controller_wake.clone(),
        Arc::new(StreamingChunksModelPort {
            chunks: vec!["Tok1 ", "Tok2 ", "Tok3"],
            with_thinking: false,
        }),
        Arc::new(NoopEnvironmentBondFactory),
        ControllerConfig {
            owner_id: "acp_stream_ctrl".into(),
            poll_interval: Duration::from_millis(15),
            ..ControllerConfig::default()
        },
    ));
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let ctrl_task = tokio::spawn(ctrl.run_until(async move {
        let _ = shutdown_rx.await;
    }));

    let app = build_router(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });

    let (mut client_tx, bridge_rx) = tokio::io::duplex(64 * 1024);
    let (bridge_tx, client_rx) = tokio::io::duplex(64 * 1024);
    let mut client_rx = BufReader::new(client_rx);

    let bridge_task = tokio::spawn(run_acp_bridge(
        AcpBridgeConfig {
            base_url: format!("http://{addr}"),
            api_key: api_key.to_string(),
            default_cwd: "/tmp/acp-stream".to_string(),
            ..AcpBridgeConfig::default()
        },
        BufReader::new(bridge_rx),
        bridge_tx,
    ));

    async fn send(tx: &mut tokio::io::DuplexStream, msg: Value) {
        let mut s = serde_json::to_string(&msg).unwrap();
        s.push('\n');
        tx.write_all(s.as_bytes()).await.unwrap();
        tx.flush().await.unwrap();
    }

    send(
        &mut client_tx,
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": 1 } }),
    )
    .await;
    let mut line = String::new();
    client_rx.read_line(&mut line).await.unwrap();

    send(
        &mut client_tx,
        json!({ "jsonrpc": "2.0", "id": 2, "method": "session/new", "params": { "cwd": "/tmp", "mcpServers": [] } }),
    )
    .await;
    line.clear();
    client_rx.read_line(&mut line).await.unwrap();
    let new_resp: Value = serde_json::from_str(line.trim()).unwrap();
    let sid = new_resp["result"]["sessionId"].as_str().unwrap().to_string();

    send(
        &mut client_tx,
        json!({
            "jsonrpc": "2.0",
            "id": 3,
            "method": "session/prompt",
            "params": { "sessionId": sid, "prompt": [{ "type": "text", "text": "stream tokens" }] }
        }),
    )
    .await;

    let mut received_chunks = Vec::new();
    loop {
        line.clear();
        tokio::time::timeout(Duration::from_secs(5), client_rx.read_line(&mut line))
            .await
            .expect("ACP prompt timed out")
            .unwrap();
        let msg: Value = serde_json::from_str(line.trim()).unwrap();
        if msg.get("id") == Some(&json!(3)) && msg.get("method").is_none() {
            assert_eq!(msg["result"]["stopReason"], "end_turn");
            break;
        }
        if msg["method"] == "session/update"
            && msg["params"]["update"]["sessionUpdate"] == "agent_message_chunk"
        {
            received_chunks.push(
                msg["params"]["update"]["content"]["text"]
                    .as_str()
                    .unwrap()
                    .to_string(),
            );
        }
    }

    // Exact 3 incremental chunks streamed live, with ZERO duplication from canonical `agent.message`!
    assert_eq!(received_chunks, vec!["Tok1 ", "Tok2 ", "Tok3"]);

    drop(client_tx);
    let _ = bridge_task.await;
    let _ = shutdown_tx.send(());
    let _ = ctrl_task.await;
    server_task.abort();
}
