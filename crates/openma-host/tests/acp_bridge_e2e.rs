//! End-to-end ACP 2.0 stdio bridge tests against a live OpenMA v2 HTTP/SSE host + EpisodeController.
//!
//! Exercises the exact JSON-RPC 2.0 NDJSON wire protocol used by Martty, Zed, T3 Code, and
//! `@agentclientprotocol/sdk` over in-memory bidirectional duplex pipes (`tokio::io::duplex`):
//! 1. Full lifecycle: `initialize` -> `session/new` -> `session/list` -> `session/prompt` (live SSE
//!    streaming `tool_call`, `tool_call_update`, `agent_message_chunk`) -> `session/load` history
//!    replay -> `session/set_config_option`.
//! 2. Cold Hibernation (`phase=requires_action`): outbound `session/request_permission` ->
//!    `allow_once` -> outbound `fs/read_text_file` -> `user.custom_tool_result` wake -> `end_turn`
//!    (plus `reject_once` denial path verifying `fs/read_text_file` is never called).
//! 3. Concurrent `session/cancel` notification interrupting an in-flight prompt without deadlock.

#![cfg(feature = "bond-acp")]
#![forbid(unsafe_code)]

use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use openma_bond_acp::{AcpBridgeConfig, run_acp_bridge};
use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{Action, ActionEffectClass, Belief, Proposal};
use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::controller::{ControllerConfig, EpisodeController};
use openma_host::model_port::{DefaultModelPort, ModelPort, ModelTurnOutput};
use openma_host::ports::NoopEnvironmentBondFactory;
use openma_storage::memory::InMemoryStorage;
use openma_storage::{NewEventInput, StoragePort, ThreadHeadPatch, ThreadKey};
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

struct TestAcpHarness {
    client_tx: tokio::io::DuplexStream,
    client_rx: BufReader<tokio::io::DuplexStream>,
    bridge_task: tokio::task::JoinHandle<std::io::Result<()>>,
    server_task: tokio::task::JoinHandle<()>,
    controller_task: Option<tokio::task::JoinHandle<()>>,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
    storage: Arc<InMemoryStorage>,
}

impl TestAcpHarness {
    async fn start(with_controller: bool, model_port: Option<Arc<dyn ModelPort>>) -> Self {
        let storage = Arc::new(InMemoryStorage::new());
        let api_key = "oma_acp_test_key";
        let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "default", "tester"));
        let state = AppState::new(storage.clone(), auth);

        let (shutdown_tx, controller_task) = if with_controller {
            let cfg = ControllerConfig {
                owner_id: "acp_test_ctrl".to_string(),
                poll_interval: Duration::from_millis(15),
                hot_wait_window: Duration::from_millis(50),
                ..ControllerConfig::default()
            };
            let port = model_port.unwrap_or_else(|| Arc::new(DefaultModelPort::new()));
            let env_factory = Arc::new(NoopEnvironmentBondFactory);
            let ctrl = Arc::new(EpisodeController::new(
                storage.clone(),
                state.doorbell.clone(),
                state.controller_wake.clone(),
                port,
                env_factory,
                cfg,
            ));
            let (tx, rx) = tokio::sync::oneshot::channel::<()>();
            let task = tokio::spawn(ctrl.run_until(async move {
                let _ = rx.await;
            }));
            (Some(tx), Some(task))
        } else {
            (None, None)
        };

        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let (client_tx, bridge_rx) = tokio::io::duplex(64 * 1024);
        let (bridge_tx, client_rx) = tokio::io::duplex(64 * 1024);

        let acp_cfg = AcpBridgeConfig {
            base_url: format!("http://{addr}"),
            api_key: api_key.to_string(),
            default_cwd: "/tmp/openma-acp-ws".to_string(),
            ..AcpBridgeConfig::default()
        };
        let bridge_task = tokio::spawn(async move {
            run_acp_bridge(acp_cfg, BufReader::new(bridge_rx), bridge_tx).await
        });

        Self {
            client_tx,
            client_rx: BufReader::new(client_rx),
            bridge_task,
            server_task,
            controller_task,
            shutdown_tx,
            storage,
        }
    }

    async fn send(&mut self, msg: Value) {
        let mut line = serde_json::to_string(&msg).unwrap();
        line.push('\n');
        self.client_tx.write_all(line.as_bytes()).await.unwrap();
        self.client_tx.flush().await.unwrap();
    }

    async fn recv(&mut self) -> Value {
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(10), self.client_rx.read_line(&mut line))
            .await
            .expect("ACP response timed out")
            .expect("read_line failed");
        assert!(n > 0, "unexpected EOF from ACP bridge");
        serde_json::from_str(line.trim()).expect("valid JSON-RPC line")
    }

    async fn recv_until_id(&mut self, target_id: Value) -> (Value, Vec<Value>) {
        let mut notifications = Vec::new();
        loop {
            let msg = self.recv().await;
            if msg.get("id") == Some(&target_id) && msg.get("method").is_none() {
                return (msg, notifications);
            }
            notifications.push(msg);
        }
    }

    async fn shutdown(mut self) {
        drop(self.client_tx);
        let _ = tokio::time::timeout(Duration::from_secs(5), self.bridge_task).await;
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        if let Some(task) = self.controller_task.take() {
            let _ = tokio::time::timeout(Duration::from_secs(5), task).await;
        }
        self.server_task.abort();
    }
}

struct EchoModelPort;

#[async_trait]
impl ModelPort for EchoModelPort {
    async fn select_next(
        &self,
        _descriptor: &ModelDescriptor,
        belief: &Belief,
        _step_index: usize,
    ) -> Result<ModelTurnOutput, String> {
        let last_user = belief
            .projected_context
            .get("last_user_prompt")
            .and_then(Value::as_str)
            .unwrap_or("empty");
        Ok(ModelTurnOutput {
            proposal: Proposal::Terminate {
                output: json!({ "text": format!("ACP reply to: {last_user}") }),
            },
            input_tokens: 42,
            output_tokens: 18,
            cache_read_input_tokens: 0,
            cache_creation_input_tokens: 0,
        })
    }
}

#[tokio::test]
async fn acp_full_lifecycle_initialize_new_list_prompt_load_and_config() {
    let mut h = TestAcpHarness::start(true, Some(Arc::new(EchoModelPort))).await;

    // 1. initialize (Martty clientCapabilities shape)
    h.send(json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientInfo": { "name": "martty", "version": "0.3.4" },
            "clientCapabilities": {
                "fs": { "readTextFile": true, "writeTextFile": true },
                "terminal": true
            }
        }
    }))
    .await;
    let (init_resp, _) = h.recv_until_id(json!(1)).await;
    assert_eq!(init_resp["result"]["protocolVersion"], 1);
    assert_eq!(init_resp["result"]["agentInfo"]["name"], "openma-v2");
    assert_eq!(init_resp["result"]["agentCapabilities"]["loadSession"], true);
    assert!(init_resp["result"]["agentCapabilities"]["sessionCapabilities"]["list"].is_object());

    // 2. session/new
    h.send(json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "session/new",
        "params": {
            "cwd": "/tmp/martty-workspace",
            "mcpServers": []
        }
    }))
    .await;
    let (new_resp, _) = h.recv_until_id(json!(2)).await;
    let sid = new_resp["result"]["sessionId"]
        .as_str()
        .expect("sessionId")
        .to_string();
    assert!(sid.starts_with("sess_"));
    assert_eq!(new_resp["result"]["configOptions"][0]["id"], "model");

    // 3. session/list
    h.send(json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "session/list",
        "params": { "cwd": "/tmp/martty-workspace" }
    }))
    .await;
    let (list_resp, _) = h.recv_until_id(json!(3)).await;
    let listed = list_resp["result"]["sessions"].as_array().unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["sessionId"], sid);
    assert_eq!(listed[0]["cwd"], "/tmp/martty-workspace");
    assert!(listed[0]["updatedAt"].as_str().unwrap().ends_with('Z'));

    // 4. session/prompt
    h.send(json!({
        "jsonrpc": "2.0",
        "id": 4,
        "method": "session/prompt",
        "params": {
            "sessionId": sid,
            "prompt": [{ "type": "text", "text": "hello martty" }]
        }
    }))
    .await;
    let (prompt_resp, notes) = h.recv_until_id(json!(4)).await;
    assert_eq!(prompt_resp["result"]["stopReason"], "end_turn");
    assert_eq!(prompt_resp["result"]["usage"]["inputTokens"], 42);
    assert_eq!(prompt_resp["result"]["usage"]["outputTokens"], 18);
    assert_eq!(prompt_resp["result"]["usage"]["totalTokens"], 60);
    assert!(notes.iter().any(|n| {
        n["method"] == "session/update"
            && n["params"]["update"]["sessionUpdate"] == "agent_message_chunk"
            && n["params"]["update"]["content"]["text"] == "ACP reply to: hello martty"
    }));

    // 5. session/load replays both user_message_chunk and agent_message_chunk
    h.send(json!({
        "jsonrpc": "2.0",
        "id": 5,
        "method": "session/load",
        "params": {
            "sessionId": sid,
            "cwd": "/tmp/martty-workspace",
            "mcpServers": []
        }
    }))
    .await;
    let (load_resp, replay_notes) = h.recv_until_id(json!(5)).await;
    assert!(load_resp["result"]["configOptions"].is_array());
    assert!(replay_notes.iter().any(|n| {
        n["params"]["update"]["sessionUpdate"] == "user_message_chunk"
            && n["params"]["update"]["content"]["text"] == "hello martty"
    }));
    assert!(replay_notes.iter().any(|n| {
        n["params"]["update"]["sessionUpdate"] == "agent_message_chunk"
            && n["params"]["update"]["content"]["text"] == "ACP reply to: hello martty"
    }));

    // 6. session/set_config_option switches model cleanly
    h.send(json!({
        "jsonrpc": "2.0",
        "id": 6,
        "method": "session/set_config_option",
        "params": {
            "sessionId": sid,
            "configId": "model",
            "value": "anthropic/MiniMax-M4"
        }
    }))
    .await;
    let (cfg_resp, _) = h.recv_until_id(json!(6)).await;
    assert_eq!(
        cfg_resp["result"]["configOptions"][0]["currentValue"],
        "anthropic/MiniMax-M4"
    );

    h.shutdown().await;
}

/// Simulates a Cloud / Serverless Controller that parks into Cold Hibernation (`requires_action`)
/// when emitting a `read_file` tool call, and resumes once `user.custom_tool_result` arrives.
#[tokio::test]
async fn acp_cold_hibernation_permission_and_client_fs_execution() {
    let mut h = TestAcpHarness::start(false, None).await;

    h.send(json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientCapabilities": {
                "fs": { "readTextFile": true, "writeTextFile": true },
                "terminal": true
            }
        }
    }))
    .await;
    let _ = h.recv_until_id(json!(1)).await;

    h.send(json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "session/new",
        "params": { "cwd": "/repo", "mcpServers": [] }
    }))
    .await;
    let (new_resp, _) = h.recv_until_id(json!(2)).await;
    let sid = new_resp["result"]["sessionId"].as_str().unwrap().to_string();

    // Background simulated cloud controller:
    // 1. Waits for user.message -> emits agent.tool_use(read_file) and parks into requires_action!
    // 2. Waits for user.custom_tool_result -> emits final agent.message + session.status_idle!
    let storage = Arc::clone(&h.storage);
    let sid_bg = sid.clone();
    let cloud_ctrl = tokio::spawn(async move {
        let key = ThreadKey::new("default", &sid_bg, "main");
        // Wait for user.message
        let prompt_seq = loop {
            if let Ok(head) = storage.read_head(&key).await
                && head.last_input_seq > 0
            {
                break head.last_input_seq;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        };
        let lease = storage
            .acquire_lease(&key, 0, "cloud_ctrl", 1000, 30_000)
            .await
            .unwrap();
        let (head_after_tu, _) = storage
            .commit_runner_events(
                &key,
                "cloud_ctrl",
                lease.epoch,
                &[NewEventInput {
                    event_id: "ev_tu_1".into(),
                    event_type: "agent.tool_use".into(),
                    dedupe_key: None,
                    payload: json!({
                        "call_id": "call_remote_read",
                        "name": "read_file",
                        "input": { "path": "Cargo.toml" }
                    }),
                    is_user_input: false,
                    created_at_ms: 1001,
                }],
                &ThreadHeadPatch {
                    expected_applied_seq: prompt_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(prompt_seq),
                    next_phase: "running".into(),
                    next_ready_kind: "none".into(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 1,
                    next_active_turn_id: Some("turn_cloud_1".into()),
                    now_ms: 1001,
                },
            )
            .await
            .unwrap();
        // Park into Cold Hibernation (CAS #6)
        storage
            .park_thread_for_calls(
                &key,
                "cloud_ctrl",
                lease.epoch,
                head_after_tu.applied_seq,
                prompt_seq,
                1,
                1002,
            )
            .await
            .unwrap();

        // Wait for ACP client to wake us with user.custom_tool_result
        let tool_content = loop {
            let evs = storage
                .list_thread_events(&key, head_after_tu.applied_seq)
                .await
                .unwrap();
            if let Some(res_ev) = evs
                .iter()
                .find(|e| e.event_type == "user.custom_tool_result")
            {
                break res_ev.payload["output"]["content"]
                    .as_str()
                    .unwrap_or("")
                    .to_string();
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        };

        let head_woke = storage.read_head(&key).await.unwrap();
        let lease2 = storage
            .acquire_lease(&key, lease.epoch, "cloud_ctrl", 2000, 30_000)
            .await
            .unwrap();
        let (head_final, _) = storage
            .commit_runner_events(
                &key,
                "cloud_ctrl",
                lease2.epoch,
                &[
                    NewEventInput {
                        event_id: "ev_msg_final".into(),
                        event_type: "agent.message".into(),
                        dedupe_key: None,
                        payload: json!({
                            "content": { "text": format!("Read succeeded: {tool_content}") }
                        }),
                        is_user_input: false,
                        created_at_ms: 2001,
                    },
                    NewEventInput {
                        event_id: "ev_idle_final".into(),
                        event_type: "session.status_idle".into(),
                        dedupe_key: None,
                        payload: json!({}),
                        is_user_input: false,
                        created_at_ms: 2002,
                    },
                ],
                &ThreadHeadPatch {
                    expected_applied_seq: head_woke.applied_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(head_woke.applied_seq + 2),
                    next_consumed_input_seq: Some(head_woke.last_input_seq),
                    next_phase: "running".into(),
                    next_ready_kind: "none".into(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some("turn_cloud_1".into()),
                    now_ms: 2002,
                },
            )
            .await
            .unwrap();
        let _ = storage
            .settle_thread(
                &key,
                "cloud_ctrl",
                lease2.epoch,
                head_final.applied_seq,
                head_woke.last_input_seq,
                2003,
            )
            .await;
    });

    // Send prompt and interactively answer outbound `session/request_permission` + `fs/read_text_file`
    h.send(json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "session/prompt",
        "params": {
            "sessionId": sid,
            "prompt": [{ "type": "text", "text": "Read Cargo.toml" }]
        }
    }))
    .await;

    let mut saw_perm_request = false;
    let mut saw_fs_read = false;
    let mut saw_final_chunk = false;

    loop {
        let msg = h.recv().await;
        if msg.get("id") == Some(&json!(3)) && msg.get("method").is_none() {
            assert_eq!(msg["result"]["stopReason"], "end_turn");
            break;
        }
        match msg.get("method").and_then(Value::as_str) {
            Some("session/request_permission") => {
                saw_perm_request = true;
                assert_eq!(msg["params"]["toolCall"]["toolCallId"], "call_remote_read");
                assert_eq!(msg["params"]["toolCall"]["name"], "read_file");
                h.send(json!({
                    "jsonrpc": "2.0",
                    "id": msg["id"],
                    "result": {
                        "outcome": { "outcome": "selected", "optionId": "allow_once" }
                    }
                }))
                .await;
            }
            Some("fs/read_text_file") => {
                saw_fs_read = true;
                assert_eq!(msg["params"]["path"], "/repo/Cargo.toml");
                h.send(json!({
                    "jsonrpc": "2.0",
                    "id": msg["id"],
                    "result": {
                        "content": "[workspace]\nresolver = \"2\""
                    }
                }))
                .await;
            }
            Some("session/update")
                if msg["params"]["update"]["sessionUpdate"] == "agent_message_chunk"
                    && msg["params"]["update"]["content"]["text"]
                        .as_str()
                        .unwrap_or("")
                        .contains("[workspace]")
                => {
                    saw_final_chunk = true;
                }
            _ => {}
        }
    }

    assert!(saw_perm_request, "must request permission via ACP");
    assert!(saw_fs_read, "must execute read_file via ACP client fs/read_text_file");
    assert!(saw_final_chunk, "must stream resumed assistant reply");
    cloud_ctrl.await.unwrap();
    h.shutdown().await;
}

/// Verifies `session/cancel` interrupts an active prompt turn immediately without deadlocking
/// and records `user.interrupt` in the authoritative EventLog.
#[tokio::test]
async fn acp_session_cancel_interrupts_inflight_prompt() {
    let mut h = TestAcpHarness::start(false, None).await;

    h.send(json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": { "protocolVersion": 1 }
    }))
    .await;
    let _ = h.recv_until_id(json!(1)).await;

    h.send(json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "session/new",
        "params": { "cwd": "/tmp", "mcpServers": [] }
    }))
    .await;
    let (new_resp, _) = h.recv_until_id(json!(2)).await;
    let sid = new_resp["result"]["sessionId"].as_str().unwrap().to_string();

    // Send prompt with no controller running (so turn stays in flight)
    h.send(json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "session/prompt",
        "params": {
            "sessionId": sid,
            "prompt": [{ "type": "text", "text": "long running task" }]
        }
    }))
    .await;
    tokio::time::sleep(Duration::from_millis(80)).await;

    // Send concurrent session/cancel notification
    h.send(json!({
        "jsonrpc": "2.0",
        "method": "session/cancel",
        "params": { "sessionId": sid }
    }))
    .await;

    let (cancel_resp, _) = h.recv_until_id(json!(3)).await;
    assert_eq!(cancel_resp["result"]["stopReason"], "cancelled");

    // Verify `user.interrupt` was appended to EventLog
    let evs = h
        .storage
        .list_thread_events(&ThreadKey::new("default", &sid, "main"), 0)
        .await
        .unwrap();
    assert!(
        evs.iter().any(|e| e.event_type == "user.interrupt"),
        "expected user.interrupt in EventLog, got: {evs:?}"
    );

    h.shutdown().await;
}

/// Verifies `reject_once` skips `fs/read_text_file`, posts `permission_denied` back to OpenMA v2,
/// and lets the controller wake cleanly without hanging.
#[tokio::test]
async fn acp_cold_hibernation_permission_denied_skips_fs_and_wakes_controller() {
    let mut h = TestAcpHarness::start(false, None).await;

    h.send(json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": 1,
            "clientCapabilities": {
                "fs": { "readTextFile": true },
                "terminal": true
            }
        }
    }))
    .await;
    let _ = h.recv_until_id(json!(1)).await;

    h.send(json!({
        "jsonrpc": "2.0",
        "id": 2,
        "method": "session/new",
        "params": { "cwd": "/repo", "mcpServers": [] }
    }))
    .await;
    let (new_resp, _) = h.recv_until_id(json!(2)).await;
    let sid = new_resp["result"]["sessionId"].as_str().unwrap().to_string();

    let storage = Arc::clone(&h.storage);
    let sid_bg = sid.clone();
    let cloud_ctrl = tokio::spawn(async move {
        let key = ThreadKey::new("default", &sid_bg, "main");
        let prompt_seq = loop {
            if let Ok(head) = storage.read_head(&key).await
                && head.last_input_seq > 0
            {
                break head.last_input_seq;
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        };
        let lease = storage
            .acquire_lease(&key, 0, "cloud_ctrl", 1000, 30_000)
            .await
            .unwrap();
        let (head_tu, _) = storage
            .commit_runner_events(
                &key,
                "cloud_ctrl",
                lease.epoch,
                &[NewEventInput {
                    event_id: "ev_tu_deny".into(),
                    event_type: "agent.tool_use".into(),
                    dedupe_key: None,
                    payload: json!({
                        "call_id": "call_deny_1",
                        "name": "read_file",
                        "input": { "path": "/etc/secret" }
                    }),
                    is_user_input: false,
                    created_at_ms: 1001,
                }],
                &ThreadHeadPatch {
                    expected_applied_seq: prompt_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(prompt_seq),
                    next_phase: "running".into(),
                    next_ready_kind: "none".into(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 1,
                    next_active_turn_id: Some("turn_deny".into()),
                    now_ms: 1001,
                },
            )
            .await
            .unwrap();
        storage
            .park_thread_for_calls(
                &key,
                "cloud_ctrl",
                lease.epoch,
                head_tu.applied_seq,
                prompt_seq,
                1,
                1002,
            )
            .await
            .unwrap();

        let denied_flag = loop {
            let evs = storage
                .list_thread_events(&key, head_tu.applied_seq)
                .await
                .unwrap();
            if let Some(res_ev) = evs
                .iter()
                .find(|e| e.event_type == "user.custom_tool_result")
            {
                break res_ev.payload["output"]["denied_by_user"]
                    .as_bool()
                    .unwrap_or(false);
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        };
        assert!(denied_flag, "expected denied_by_user=true in custom_tool_result");

        let head_woke = storage.read_head(&key).await.unwrap();
        let lease2 = storage
            .acquire_lease(&key, lease.epoch, "cloud_ctrl", 2000, 30_000)
            .await
            .unwrap();
        let (head_final, _) = storage
            .commit_runner_events(
                &key,
                "cloud_ctrl",
                lease2.epoch,
                &[
                    NewEventInput {
                        event_id: "ev_msg_denied".into(),
                        event_type: "agent.message".into(),
                        dedupe_key: None,
                        payload: json!({ "content": { "text": "Understood, skipping file read." } }),
                        is_user_input: false,
                        created_at_ms: 2001,
                    },
                    NewEventInput {
                        event_id: "ev_idle_denied".into(),
                        event_type: "session.status_idle".into(),
                        dedupe_key: None,
                        payload: json!({}),
                        is_user_input: false,
                        created_at_ms: 2002,
                    },
                ],
                &ThreadHeadPatch {
                    expected_applied_seq: head_woke.applied_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(head_woke.applied_seq + 2),
                    next_consumed_input_seq: Some(head_woke.last_input_seq),
                    next_phase: "running".into(),
                    next_ready_kind: "none".into(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some("turn_deny".into()),
                    now_ms: 2002,
                },
            )
            .await
            .unwrap();
        let _ = storage
            .settle_thread(
                &key,
                "cloud_ctrl",
                lease2.epoch,
                head_final.applied_seq,
                head_woke.last_input_seq,
                2003,
            )
            .await;
    });

    h.send(json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "session/prompt",
        "params": {
            "sessionId": sid,
            "prompt": [{ "type": "text", "text": "Read /etc/secret" }]
        }
    }))
    .await;

    let mut saw_fs_read = false;
    loop {
        let msg = h.recv().await;
        if msg.get("id") == Some(&json!(3)) && msg.get("method").is_none() {
            assert_eq!(msg["result"]["stopReason"], "end_turn");
            break;
        }
        match msg.get("method").and_then(Value::as_str) {
            Some("session/request_permission") => {
                h.send(json!({
                    "jsonrpc": "2.0",
                    "id": msg["id"],
                    "result": {
                        "outcome": { "outcome": "selected", "optionId": "reject_once" }
                    }
                }))
                .await;
            }
            Some("fs/read_text_file") => {
                saw_fs_read = true;
            }
            _ => {}
        }
    }

    assert!(!saw_fs_read, "must NEVER call fs/read_text_file after user rejected permission");
    cloud_ctrl.await.unwrap();
    h.shutdown().await;
}

/// Anti-vacuity E2E test for `acp_session_bridge.ilvm` (`INV-S28` / `INV-L28`):
/// 1. Rejects `session/new` before `initialize` (`INV_ACP_INIT_ORDER`).
/// 2. Rejects concurrent overlapping `session/prompt` on the same session (`INV_ACP_SINGLE_ACTIVE_PROMPT`).
/// 3. Resolves `session/cancel` vs in-flight `session/request_permission` race cleanly: even if a stale
///    late `allow_once` response arrives after `session/cancel`, `fs/read_text_file` is NEVER invoked,
///    `user.interrupt` is durably committed, and the session returns to `SessionBound` for follow-up prompts.
/// 4. On transient HTTP 503 during Cold Hibernation `user.custom_tool_result` wake, `WakeNeedsRetry`
///    retries ONLY the idempotent `POST /v1/sessions/:id/events` with the EXACT SAME `idempotency-key`
///    header — never re-prompting `session/request_permission` and never re-running `fs/read_text_file`.
#[tokio::test]
async fn acp_bridge_ilvm_enforces_init_order_single_prompt_cancel_vs_permission_race_and_wake_retry() {
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use axum::middleware::{self, Next};
    use axum::response::Response;
    use std::sync::Mutex as StdMutex;
    use std::sync::atomic::{AtomicUsize, Ordering};

    let storage = Arc::new(InMemoryStorage::new());
    let api_key = "oma_acp_ilvm_key";
    let auth = Arc::new(ApiKeyAuthShell::new().with_key(api_key, "default", "tester"));
    let state = AppState::new(storage.clone(), auth);

    // Fault-injecting middleware: fails the FIRST `user.custom_tool_result` wake append with HTTP 503
    // and captures all `idempotency-key` headers seen on wake attempts to prove receipt-only retry.
    let wake_post_count = Arc::new(AtomicUsize::new(0));
    let wake_idem_keys: Arc<StdMutex<Vec<String>>> = Arc::new(StdMutex::new(Vec::new()));
    let fault_wake_enabled = Arc::new(std::sync::atomic::AtomicBool::new(false));

    let proxy_app = {
        let wake_post_count = Arc::clone(&wake_post_count);
        let wake_idem_keys = Arc::clone(&wake_idem_keys);
        let fault_wake_enabled = Arc::clone(&fault_wake_enabled);
        build_router(state).layer(middleware::from_fn(move |req: Request<Body>, next: Next| {
            let wake_post_count = Arc::clone(&wake_post_count);
            let wake_idem_keys = Arc::clone(&wake_idem_keys);
            let fault_wake_enabled = Arc::clone(&fault_wake_enabled);
            async move {
                let is_events_post = req.method() == axum::http::Method::POST
                    && req.uri().path().ends_with("/events");
                if !is_events_post {
                    return next.run(req).await;
                }
                let (parts, body) = req.into_parts();
                let bytes = axum::body::to_bytes(body, 1024 * 1024).await.unwrap();
                let body_str = String::from_utf8_lossy(&bytes);
                if fault_wake_enabled.load(Ordering::SeqCst)
                    && body_str.contains("user.custom_tool_result")
                {
                    if let Some(ik) = parts
                        .headers
                        .get("idempotency-key")
                        .and_then(|v| v.to_str().ok())
                    {
                        wake_idem_keys.lock().unwrap().push(ik.to_string());
                    }
                    let attempt = wake_post_count.fetch_add(1, Ordering::SeqCst);
                    if attempt == 0 {
                        return Response::builder()
                            .status(StatusCode::SERVICE_UNAVAILABLE)
                            .body(Body::from("injected transient 503 on first wake"))
                            .unwrap();
                    }
                }
                let rebuilt = Request::from_parts(parts, Body::from(bytes));
                next.run(rebuilt).await
            }
        }))
    };

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server_task = tokio::spawn(async move {
        let _ = axum::serve(listener, proxy_app).await;
    });

    let (mut client_tx, bridge_rx) = tokio::io::duplex(64 * 1024);
    let (bridge_tx, client_rx) = tokio::io::duplex(64 * 1024);
    let mut client_rx = BufReader::new(client_rx);

    let acp_cfg = AcpBridgeConfig {
        base_url: format!("http://{addr}"),
        api_key: api_key.to_string(),
        default_cwd: "/repo".to_string(),
        ..AcpBridgeConfig::default()
    };
    let bridge_task = tokio::spawn(async move {
        run_acp_bridge(acp_cfg, BufReader::new(bridge_rx), bridge_tx).await
    });

    async fn send_msg(tx: &mut tokio::io::DuplexStream, msg: Value) {
        let mut s = serde_json::to_string(&msg).unwrap();
        s.push('\n');
        tx.write_all(s.as_bytes()).await.unwrap();
        tx.flush().await.unwrap();
    }

    async fn recv_msg(rx: &mut BufReader<tokio::io::DuplexStream>) -> Value {
        let mut line = String::new();
        let n = tokio::time::timeout(Duration::from_secs(10), rx.read_line(&mut line))
            .await
            .expect("ACP message timed out")
            .unwrap();
        assert!(n > 0, "unexpected EOF");
        serde_json::from_str(line.trim()).unwrap()
    }

    // 1. `session/new` BEFORE `initialize` MUST fail (`INV_ACP_INIT_ORDER`)
    send_msg(
        &mut client_tx,
        json!({
            "jsonrpc": "2.0",
            "id": 100,
            "method": "session/new",
            "params": { "cwd": "/repo", "mcpServers": [] }
        }),
    )
    .await;
    let pre_init_err = recv_msg(&mut client_rx).await;
    assert_eq!(pre_init_err["id"], 100);
    assert_eq!(pre_init_err["error"]["code"], -32600);

    // Now initialize properly
    send_msg(
        &mut client_tx,
        json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": 1,
                "clientCapabilities": { "fs": { "readTextFile": true }, "terminal": true }
            }
        }),
    )
    .await;
    let init_ok = recv_msg(&mut client_rx).await;
    assert_eq!(init_ok["id"], 1);
    assert_eq!(init_ok["result"]["protocolVersion"], 1);

    // Bind session
    send_msg(
        &mut client_tx,
        json!({
            "jsonrpc": "2.0",
            "id": 2,
            "method": "session/new",
            "params": { "cwd": "/repo", "mcpServers": [] }
        }),
    )
    .await;
    let new_resp = recv_msg(&mut client_rx).await;
    let sid = new_resp["result"]["sessionId"].as_str().unwrap().to_string();

    // 2 & 3. Park turn 1 into Cold Hibernation (`requires_action`), send concurrent prompt #2
    //        (must be rejected with -32600), then race `session/cancel` against `session/request_permission`
    //        and send a stale late `allow_once` reply (must NEVER trigger `fs/read_text_file`).
    let storage_bg = Arc::clone(&storage);
    let sid_bg = sid.clone();
    let ctrl_turn1 = tokio::spawn(async move {
        let key = ThreadKey::new("default", &sid_bg, "main");
        let prompt_seq = loop {
            if let Ok(head) = storage_bg.read_head(&key).await
                && head.last_input_seq > 0
            {
                break head.last_input_seq;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        let lease = storage_bg
            .acquire_lease(&key, 0, "ctrl_race", 1000, 30_000)
            .await
            .unwrap();
        let (head_tu, _) = storage_bg
            .commit_runner_events(
                &key,
                "ctrl_race",
                lease.epoch,
                &[NewEventInput {
                    event_id: "ev_tu_race".into(),
                    event_type: "agent.tool_use".into(),
                    dedupe_key: None,
                    payload: json!({
                        "call_id": "call_race_perm",
                        "name": "read_file",
                        "input": { "path": "secret.txt" }
                    }),
                    is_user_input: false,
                    created_at_ms: 1001,
                }],
                &ThreadHeadPatch {
                    expected_applied_seq: prompt_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(prompt_seq),
                    next_phase: "running".into(),
                    next_ready_kind: "none".into(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 1,
                    next_active_turn_id: Some("turn_race".into()),
                    now_ms: 1001,
                },
            )
            .await
            .unwrap();
        storage_bg
            .park_thread_for_calls(
                &key,
                "ctrl_race",
                lease.epoch,
                head_tu.applied_seq,
                prompt_seq,
                1,
                1002,
            )
            .await
            .unwrap();
        (lease.epoch, head_tu.applied_seq)
    });

    send_msg(
        &mut client_tx,
        json!({
            "jsonrpc": "2.0",
            "id": 10,
            "method": "session/prompt",
            "params": { "sessionId": sid, "prompt": [{ "type": "text", "text": "race turn" }] }
        }),
    )
    .await;

    // Wait until outbound `session/request_permission` arrives
    let perm_id = loop {
        let msg = recv_msg(&mut client_rx).await;
        if msg.get("method").and_then(Value::as_str) == Some("session/request_permission") {
            break msg["id"].clone();
        }
    };
    let (epoch1, _seq1) = ctrl_turn1.await.unwrap();

    // Concurrent overlapping `session/prompt` #2 while prompt #1 is awaiting permission -> MUST fail immediately with -32600!
    send_msg(
        &mut client_tx,
        json!({
            "jsonrpc": "2.0",
            "id": 11,
            "method": "session/prompt",
            "params": { "sessionId": sid, "prompt": [{ "type": "text", "text": "overlapping prompt" }] }
        }),
    )
    .await;
    let overlap_err = loop {
        let msg = recv_msg(&mut client_rx).await;
        if msg.get("id") == Some(&json!(11)) {
            break msg;
        }
    };
    assert_eq!(overlap_err["error"]["code"], -32600);

    // Send `session/cancel` FIRST, then a stale late `allow_once` reply for `perm_id`
    send_msg(
        &mut client_tx,
        json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": { "sessionId": sid }
        }),
    )
    .await;
    send_msg(
        &mut client_tx,
        json!({
            "jsonrpc": "2.0",
            "id": perm_id,
            "result": { "outcome": { "outcome": "selected", "optionId": "allow_once" } }
        }),
    )
    .await;

    let mut saw_fs_after_cancel = false;
    loop {
        let msg = recv_msg(&mut client_rx).await;
        if msg.get("method").and_then(Value::as_str) == Some("fs/read_text_file") {
            saw_fs_after_cancel = true;
        }
        if msg.get("id") == Some(&json!(10)) && msg.get("method").is_none() {
            assert_eq!(msg["result"]["stopReason"], "cancelled");
            break;
        }
    }
    assert!(
        !saw_fs_after_cancel,
        "fs/read_text_file MUST NEVER run after session/cancel"
    );

    // Settle the cancelled turn on the backend storage so turn 2 can run cleanly
    let epoch_after_cancel = {
        let key = ThreadKey::new("default", &sid, "main");
        let evs = storage.list_thread_events(&key, 0).await.unwrap();
        assert!(evs.iter().any(|e| e.event_type == "user.interrupt"));
        let head = storage.read_head(&key).await.unwrap();
        let lease = storage
            .acquire_lease(&key, epoch1, "ctrl_settle_cancel", 2000, 30_000)
            .await
            .unwrap();
        let _ = storage
            .settle_thread(
                &key,
                "ctrl_settle_cancel",
                lease.epoch,
                head.applied_seq,
                head.last_input_seq,
                2001,
            )
            .await
            .unwrap();
        lease.epoch
    };

    // 4. Turn 2 on SAME session with injected transient HTTP 503 on first Cold Hibernation wake append!
    fault_wake_enabled.store(true, Ordering::SeqCst);
    let storage_bg2 = Arc::clone(&storage);
    let sid_bg2 = sid.clone();
    let ctrl_turn2 = tokio::spawn(async move {
        let key = ThreadKey::new("default", &sid_bg2, "main");
        let initial_input_seq = storage_bg2.read_head(&key).await.unwrap().last_input_seq;
        let prompt_seq = loop {
            let head = storage_bg2.read_head(&key).await.unwrap();
            if head.last_input_seq > initial_input_seq {
                break head.last_input_seq;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        let head_now = storage_bg2.read_head(&key).await.unwrap();
        let lease = storage_bg2
            .acquire_lease(&key, epoch_after_cancel, "ctrl_retry", 3000, 30_000)
            .await
            .unwrap();
        let (head_tu, _) = storage_bg2
            .commit_runner_events(
                &key,
                "ctrl_retry",
                lease.epoch,
                &[NewEventInput {
                    event_id: "ev_tu_retry".into(),
                    event_type: "agent.tool_use".into(),
                    dedupe_key: None,
                    payload: json!({
                        "call_id": "call_wake_retry_1",
                        "name": "read_file",
                        "input": { "path": "README.md" }
                    }),
                    is_user_input: false,
                    created_at_ms: 3001,
                }],
                &ThreadHeadPatch {
                    expected_applied_seq: head_now.applied_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(prompt_seq),
                    next_phase: "running".into(),
                    next_ready_kind: "none".into(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 1,
                    next_active_turn_id: Some("turn_retry".into()),
                    now_ms: 3001,
                },
            )
            .await
            .unwrap();
        storage_bg2
            .park_thread_for_calls(
                &key,
                "ctrl_retry",
                lease.epoch,
                head_tu.applied_seq,
                prompt_seq,
                1,
                3002,
            )
            .await
            .unwrap();

        let content = loop {
            let evs = storage_bg2
                .list_thread_events(&key, head_tu.applied_seq)
                .await
                .unwrap();
            if let Some(ev) = evs
                .iter()
                .find(|e| e.event_type == "user.custom_tool_result")
            {
                break ev.payload["output"]["content"]
                    .as_str()
                    .unwrap_or("")
                    .to_string();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        };
        let head_woke = storage_bg2.read_head(&key).await.unwrap();
        let lease2 = storage_bg2
            .acquire_lease(&key, lease.epoch, "ctrl_retry", 4000, 30_000)
            .await
            .unwrap();
        let (head_final, _) = storage_bg2
            .commit_runner_events(
                &key,
                "ctrl_retry",
                lease2.epoch,
                &[
                    NewEventInput {
                        event_id: "ev_msg_retry_ok".into(),
                        event_type: "agent.message".into(),
                        dedupe_key: None,
                        payload: json!({ "content": { "text": format!("Wake retry ok: {content}") } }),
                        is_user_input: false,
                        created_at_ms: 4001,
                    },
                    NewEventInput {
                        event_id: "ev_idle_retry_ok".into(),
                        event_type: "session.status_idle".into(),
                        dedupe_key: None,
                        payload: json!({}),
                        is_user_input: false,
                        created_at_ms: 4002,
                    },
                ],
                &ThreadHeadPatch {
                    expected_applied_seq: head_woke.applied_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(head_woke.applied_seq + 2),
                    next_consumed_input_seq: Some(head_woke.last_input_seq),
                    next_phase: "running".into(),
                    next_ready_kind: "none".into(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some("turn_retry".into()),
                    now_ms: 4002,
                },
            )
            .await
            .unwrap();
        let _ = storage_bg2
            .settle_thread(
                &key,
                "ctrl_retry",
                lease2.epoch,
                head_final.applied_seq,
                head_woke.last_input_seq,
                4003,
            )
            .await;
    });

    send_msg(
        &mut client_tx,
        json!({
            "jsonrpc": "2.0",
            "id": 20,
            "method": "session/prompt",
            "params": { "sessionId": sid, "prompt": [{ "type": "text", "text": "read README" }] }
        }),
    )
    .await;

    let mut perm_requests = 0usize;
    let mut fs_reads = 0usize;
    loop {
        let msg = recv_msg(&mut client_rx).await;
        if msg.get("id") == Some(&json!(20)) && msg.get("method").is_none() {
            let evs = storage
                .list_thread_events(&ThreadKey::new("default", &sid, "main"), 0)
                .await
                .unwrap();
            let ev_types: Vec<&str> = evs.iter().map(|e| e.event_type.as_str()).collect();
            assert_eq!(
                msg["result"]["stopReason"],
                "end_turn",
                "unexpected stopReason! perm_requests={perm_requests}, fs_reads={fs_reads}, wake_post_count={}, keys={:?}, ev_types={ev_types:?}, ctrl_finished={}",
                wake_post_count.load(Ordering::SeqCst),
                wake_idem_keys.lock().unwrap(),
                ctrl_turn2.is_finished()
            );
            break;
        }
        match msg.get("method").and_then(Value::as_str) {
            Some("session/request_permission") => {
                perm_requests += 1;
                send_msg(
                    &mut client_tx,
                    json!({
                        "jsonrpc": "2.0",
                        "id": msg["id"],
                        "result": { "outcome": { "outcome": "selected", "optionId": "allow_once" } }
                    }),
                )
                .await;
            }
            Some("fs/read_text_file") => {
                fs_reads += 1;
                send_msg(
                    &mut client_tx,
                    json!({
                        "jsonrpc": "2.0",
                        "id": msg["id"],
                        "result": { "content": "# OpenMA v2" }
                    }),
                )
                .await;
            }
            _ => {}
        }
    }

    assert_eq!(
        perm_requests, 1,
        "WakeNeedsRetry MUST NEVER re-prompt permission"
    );
    assert_eq!(
        fs_reads, 1,
        "WakeNeedsRetry MUST NEVER re-execute client fs/read_text_file"
    );
    assert_eq!(
        wake_post_count.load(Ordering::SeqCst),
        2,
        "expected exactly 1 injected 503 + 1 successful wake retry"
    );
    let keys = wake_idem_keys.lock().unwrap().clone();
    assert_eq!(keys.len(), 2);
    assert_eq!(
        keys[0], keys[1],
        "WakeNeedsRetry MUST reuse the exact same idempotency-key across retries"
    );

    ctrl_turn2.await.unwrap();
    drop(client_tx);
    let _ = tokio::time::timeout(Duration::from_secs(5), bridge_task).await;
    server_task.abort();
}

/// Ensures compile-time sanity for `Action`/`ActionEffectClass` imports remain clean if needed.
#[allow(dead_code)]
fn _assert_types(_: Action, _: ActionEffectClass) {}
