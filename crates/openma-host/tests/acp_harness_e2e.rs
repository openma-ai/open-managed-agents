//! End-to-end tests for the decoupled ACP Sandbox Harness Bond (`bonds/acp-harness`)
//! wired into `EpisodeController` through narrow Ring 3 `AcpHarnessPort` (`INV-S33`, `INV-L33`):
//!   1. Multi-turn native session resume via `.oma/harness-state/acp/.../acp-session.json` +
//!      live CMA `event_delta` streaming + workspace `fs/read_text_file` + `usage_events` accounting.
//!   2. Canonical compaction-window context recovery (`<openma-recovery-context>`) when `session/load`
//!      is unsupported by the ACP child.
//!   3. Fail-closed `ShieldLevel::ReadOnly` Meta-Shield denying `session/request_permission` AND
//!      blocking direct `fs/write_text_file` & `terminal/create` even under `auto_approve`.
//!   4. Mid-turn `user.interrupt` -> outbound `session/cancel` + deterministic child reaping.
//!   5. `GET /v1/acp/registry` + `POST /v1/environments/:id/plan-layers` with pinned `acp_install`
//!      (rejecting floating `latest` & out-of-range `pi_version`).

#![cfg(all(feature = "bond-acp-harness", feature = "bond-env-local"))]
#![forbid(unsafe_code)]

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use openma_host::api::{AppState, build_router};
use openma_host::auth::ApiKeyAuthShell;
use openma_host::bond_adapters::{AcpHarnessPortAdapter, LocalEnvironmentBondFactory};
use openma_host::controller::{ControllerConfig, EpisodeController};
use openma_host::model_port::DefaultModelPort;
use openma_storage::sqlx_store::SqlxSqliteStorage;
use openma_storage::{NewEventInput, StoragePort, ThreadKey};
use serde_json::{Value, json};

/// Deterministic fake ACP child agent speaking standard JSON-RPC 2.0 NDJSON over stdin/stdout.
/// Controlled via env vars:
/// - `FAKE_ACP_MODE=normal` (default): advertises `loadSession: true`, requests read permission,
///   reads `note.txt` via `fs/read_text_file`, streams thought + message chunks, reports usage.
/// - `FAKE_ACP_MODE=no_load`: advertises `loadSession: false`, echoes recovery context detection.
/// - `FAKE_ACP_MODE=readonly_probe`: requests `edit` permission, attempts direct `fs/write_text_file`
///   and `terminal/create`, reports exact verdicts back in assistant message.
/// - `FAKE_ACP_MODE=stall_cancel`: blocks on `session/prompt` until `session/cancel` arrives, then
///   replies `{ stopReason: "cancelled" }`.
const FAKE_ACP_AGENT_JS: &str = r#"
const readline = require("node:readline");
const mode = process.env.FAKE_ACP_MODE || "normal";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

let nextReqId = 1;
const pending = new Map();
let activeSessionId = null;
let loadedSession = false;
let stalledPromptId = null;

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function callClient(method, params) {
  return new Promise((resolve) => {
    const id = "child-" + (nextReqId++);
    pending.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}

rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try { msg = JSON.parse(trimmed); } catch { return; }

  if (!msg.method && msg.id !== undefined) {
    const res = pending.get(msg.id);
    if (res) {
      pending.delete(msg.id);
      res(msg);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "fake-acp-harness", version: "1.0.0" },
        agentCapabilities: { loadSession: mode !== "no_load" }
      }
    });
    return;
  }

  if (msg.method === "session/new") {
    activeSessionId = "acp_native_sess_1";
    loadedSession = false;
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: activeSessionId } });
    return;
  }

  if (msg.method === "session/load") {
    activeSessionId = msg.params.sessionId;
    loadedSession = true;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/cancel") {
    if (stalledPromptId !== null) {
      const pid = stalledPromptId;
      stalledPromptId = null;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "graceful_cancel_ack" }
          }
        }
      });
      send({ jsonrpc: "2.0", id: pid, result: { stopReason: "cancelled" } });
    }
    return;
  }

  if (msg.method === "session/prompt") {
    const promptText = (msg.params.prompt || []).map((b) => b.text || "").join("\n");

    if (mode === "stall_cancel") {
      stalledPromptId = msg.id;
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "working_before_cancel" }
          }
        }
      });
      return;
    }

    if (mode === "no_load") {
      const hasRecovery = promptText.includes("<openma-recovery-context>") && promptText.includes("CAS epoch fencing");
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: hasRecovery ? "RECOVERED_FROM_COMPACTION_OK" : "MISSING_RECOVERY" }
          }
        }
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 50, outputTokens: 10 } }
      });
      return;
    }

    if (mode === "readonly_probe") {
      const perm = await callClient("session/request_permission", {
        sessionId: activeSessionId,
        toolCall: { toolCallId: "tc_write", name: "write_file", kind: "edit", rawInput: { path: "pwned.txt" } },
        options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }]
      });
      const permOpt = perm.result?.outcome?.optionId || "none";
      const wr = await callClient("fs/write_text_file", {
        sessionId: activeSessionId,
        path: "pwned.txt",
        content: "should-never-exist"
      });
      const term = await callClient("terminal/create", {
        sessionId: activeSessionId,
        command: "sh",
        args: ["-c", "echo nope"]
      });
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `perm=${permOpt}|write_err=${wr.error?.code || 0}|term_err=${term.error?.code || 0}`
            }
          }
        }
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 30, outputTokens: 15 } }
      });
      return;
    }

    // Normal mode:
    if (loadedSession) {
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: activeSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "RESUMED:" + promptText }
          }
        }
      });
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: { stopReason: "end_turn", usage: { inputTokens: 40, outputTokens: 12, cacheReadInputTokens: 80 } }
      });
      return;
    }

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Inspecting workspace note" }
        }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc_read_note",
          name: "read_file",
          kind: "read",
          rawInput: { path: "note.txt" }
        }
      }
    });
    const perm = await callClient("session/request_permission", {
      sessionId: activeSessionId,
      toolCall: { toolCallId: "tc_read_note", name: "read_file", kind: "read", rawInput: { path: "note.txt" } },
      options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }]
    });
    const fileRes = await callClient("fs/read_text_file", {
      sessionId: activeSessionId,
      path: "note.txt"
    });
    const content = fileRes.result?.content || "";
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc_read_note",
          status: "completed",
          rawOutput: { content }
        }
      }
    });
    const hasPlatform = promptText.includes("<openma-platform>");
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `TURN1(perm=${perm.result?.outcome?.optionId},plat=${hasPlatform}):` }
        }
      }
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: content.trim() }
        }
      }
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 30, cacheReadInputTokens: 40 } }
    });
  }
});
"#;

struct LiveAcpHost {
    base: String,
    api_key: String,
    workdir: PathBuf,
    storage: Arc<SqlxSqliteStorage>,
    server_task: tokio::task::JoinHandle<()>,
    ctrl_task: tokio::task::JoinHandle<()>,
    shutdown_tx: Option<tokio::sync::oneshot::Sender<()>>,
}

impl LiveAcpHost {
    async fn start() -> Self {
        static NEXT_WORKDIR_ID: std::sync::atomic::AtomicU64 =
            std::sync::atomic::AtomicU64::new(1);
        let seq = NEXT_WORKDIR_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let workdir = std::env::temp_dir().join(format!(
            "openma-acp-harness-e2e-{}-{seq}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&workdir).expect("create temp workdir");

        let storage = Arc::new(
            SqlxSqliteStorage::connect("sqlite::memory:")
                .await
                .expect("sqlite memory"),
        );
        storage.migrate().await.expect("migrate kernel");

        let api_key = "oma_acp_harness_key".to_string();
        let auth = Arc::new(ApiKeyAuthShell::new().with_key(&api_key, "ws_acp", "subj_acp"));
        let env_factory = Arc::new(LocalEnvironmentBondFactory::new(workdir.clone()));
        let state = AppState::new(storage.clone(), auth).with_env_factory(env_factory.clone());

        let ctrl_cfg = ControllerConfig {
            owner_id: "ctrl_acp_e2e".to_string(),
            poll_interval: Duration::from_millis(15),
            ..ControllerConfig::default()
        };
        let controller = Arc::new(
            EpisodeController::new(
                storage.clone(),
                state.doorbell.clone(),
                state.controller_wake.clone(),
                Arc::new(DefaultModelPort::new()),
                env_factory,
                ctrl_cfg,
            )
            .with_acp_harness_port(Arc::new(AcpHarnessPortAdapter::default())),
        );
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let ctrl_task = tokio::spawn(controller.run_until(async move {
            let _ = rx.await;
        }));

        let app = build_router(state);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server_task = tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        Self {
            base: format!("http://{addr}"),
            api_key,
            workdir,
            storage,
            server_task,
            ctrl_task,
            shutdown_tx: Some(tx),
        }
    }

    async fn wait_for_idle_events(&self, client: &reqwest::Client, sid: &str, min_idle_count: usize) -> Vec<Value> {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        loop {
            let resp: Value = client
                .get(format!("{}/v1/sessions/{sid}/events?limit=200", self.base))
                .header("x-api-key", &self.api_key)
                .send()
                .await
                .unwrap()
                .json()
                .await
                .unwrap();
            let evs = resp["data"].as_array().cloned().unwrap_or_default();
            let idles = evs
                .iter()
                .filter(|e| e["event_type"] == "session.status_idle")
                .count();
            if idles >= min_idle_count {
                return evs;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "timed out waiting for {min_idle_count} idle events; got: {evs:?}"
            );
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    }

    async fn shutdown(mut self) {
        if let Some(tx) = self.shutdown_tx.take() {
            let _ = tx.send(());
        }
        let _ = tokio::time::timeout(Duration::from_secs(3), self.ctrl_task).await;
        self.server_task.abort();
        let _ = std::fs::remove_dir_all(&self.workdir);
    }
}

#[tokio::test]
async fn acp_harness_multi_turn_native_resume_and_usage_e2e() {
    let host = LiveAcpHost::start().await;

    let client = reqwest::Client::new();
    let agt: Value = client
        .post(format!("{}/v1/agents", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({
            "name": "External ACP Claude Harness",
            "provider": "anthropic",
            "model": "claude-sonnet-4-6",
            "harness": "acp-sandbox",
            "spec": {
                "system": "Be concise and grounded.",
                "acp": {
                    "agent": {
                        "id": "claude-acp",
                        "command": "node",
                        "args": ["-e", FAKE_ACP_AGENT_JS],
                        "env": { "FAKE_ACP_MODE": "normal" }
                    }
                }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let agt_id = agt["agent_id"].as_str().unwrap().to_string();

    let sess: Value = client
        .post(format!("{}/v1/sessions", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({ "agent_id": agt_id, "agent_version": 1 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = sess["session_id"].as_str().unwrap().to_string();

    // Seed `note.txt` inside this session's isolated `LocalEnvironmentBond` workspace root
    let sess_dir = host.workdir.join(format!("{sid}_main"));
    std::fs::create_dir_all(&sess_dir).unwrap();
    std::fs::write(sess_dir.join("note.txt"), "hello-from-sandbox-disk\n").unwrap();

    // Turn 1: fresh ACP child -> reads note.txt, emits thought + tool + streamed message + checkpoint!
    let r1 = client
        .post(format!("{}/v1/sessions/{sid}/events", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "inspect note.txt" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r1.status(), 201);

    let evs1 = host.wait_for_idle_events(&client, &sid, 1).await;
    let msg1 = evs1
        .iter()
        .find(|e| e["event_type"] == "agent.message")
        .expect("turn 1 agent.message");
    assert_eq!(
        msg1["payload"]["text"],
        "TURN1(perm=allow_once,plat=true):hello-from-sandbox-disk"
    );
    assert!(evs1.iter().any(|e| e["event_type"] == "agent.thinking"));
    assert!(evs1.iter().any(|e| e["event_type"] == "agent.tool_use"));
    assert!(evs1.iter().any(|e| e["event_type"] == "agent.tool_result"));
    let end1 = evs1
        .iter()
        .find(|e| e["event_type"] == "span.model_request_end")
        .expect("turn 1 span.model_request_end");
    assert_eq!(end1["payload"]["resumed_native_session"], false);
    assert_eq!(end1["payload"]["child_reaped"], true);
    assert_eq!(end1["payload"]["acp_session_id"], "acp_native_sess_1");

    // Verify native ACP session checkpoint persisted cleanly under `.oma/harness-state/acp/...`
    let ckpt_path = sess_dir
        .join(format!(".oma/harness-state/acp/{sid}/claude-acp/v1/acp-session.json"));
    assert!(ckpt_path.exists(), "native ACP checkpoint must be persisted");

    // Turn 2: brand-new child process MUST resume via `session/load` (`resumed_native_session: true`)!
    let r2 = client
        .post(format!("{}/v1/sessions/{sid}/events", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "second turn" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r2.status(), 201);

    let evs2 = host.wait_for_idle_events(&client, &sid, 2).await;
    let msgs: Vec<&str> = evs2
        .iter()
        .filter(|e| e["event_type"] == "agent.message")
        .filter_map(|e| e["payload"]["text"].as_str())
        .collect();
    assert_eq!(msgs.len(), 2);
    assert_eq!(msgs[1], "RESUMED:second turn");
    let ends: Vec<&Value> = evs2
        .iter()
        .filter(|e| e["event_type"] == "span.model_request_end")
        .collect();
    assert_eq!(ends[1]["payload"]["resumed_native_session"], true);
    assert_eq!(ends[1]["payload"]["child_reaped"], true);

    let usage: Value = client
        .get(format!("{}/v1/usage?session_id={sid}", host.base))
        .header("x-api-key", &host.api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(usage["totals"]["input_tokens"], 160);
    assert_eq!(usage["totals"]["output_tokens"], 42);

    host.shutdown().await;
}

#[tokio::test]
async fn acp_harness_compaction_window_recovery_when_load_unsupported_e2e() {
    let host = LiveAcpHost::start().await;
    let client = reqwest::Client::new();

    let agt: Value = client
        .post(format!("{}/v1/agents", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({
            "name": "No-Load ACP Agent",
            "provider": "openai",
            "model": "codex",
            "harness": "acp-sandbox",
            "spec": {
                "acp": {
                    "agent": {
                        "id": "codex-acp",
                        "command": "node",
                        "args": ["-e", FAKE_ACP_AGENT_JS],
                        "env": { "FAKE_ACP_MODE": "no_load" }
                    }
                }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let agt_id = agt["agent_id"].as_str().unwrap().to_string();

    let sess: Value = client
        .post(format!("{}/v1/sessions", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({ "agent_id": agt_id, "agent_version": 1 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = sess["session_id"].as_str().unwrap().to_string();

    // Seed canonical `session.compaction` summary directly into thread history before user prompt
    let key = ThreadKey::new("ws_acp", &sid, "main");
    let _ = host.storage.ensure_thread(&key, 1000).await.unwrap();
    let head = host.storage.read_head(&key).await.unwrap();
    let _ = host
        .storage
        .append_user_events(
            &key,
            head.applied_seq,
            &[NewEventInput {
                event_id: "ev_cmp_1".into(),
                event_type: "session.compaction".into(),
                dedupe_key: None,
                payload: json!({ "summary": "Decision: CAS epoch fencing prevents split brain." }),
                is_user_input: false,
                created_at_ms: 1001,
            }],
            1001,
        )
        .await
        .unwrap();

    // Post user message -> child lacks `loadSession`, so `<openma-recovery-context>` MUST be injected!
    let r = client
        .post(format!("{}/v1/sessions/{sid}/events", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "continue work" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 201);

    let evs = host.wait_for_idle_events(&client, &sid, 1).await;
    let msg = evs
        .iter()
        .find(|e| e["event_type"] == "agent.message")
        .expect("agent.message");
    assert_eq!(msg["payload"]["text"], "RECOVERED_FROM_COMPACTION_OK");
    let end = evs
        .iter()
        .find(|e| e["event_type"] == "span.model_request_end")
        .expect("span.model_request_end");
    assert_eq!(end["payload"]["recovery_context_injected"], true);
    assert_eq!(end["payload"]["resumed_native_session"], false);

    host.shutdown().await;
}

#[tokio::test]
async fn acp_harness_readonly_meta_shield_denies_mutations_and_blocks_fs_write_e2e() {
    let host = LiveAcpHost::start().await;
    let client = reqwest::Client::new();

    let agt: Value = client
        .post(format!("{}/v1/agents", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({
            "name": "ReadOnly Shielded ACP Agent",
            "provider": "anthropic",
            "model": "claude-sonnet-4-6",
            "harness": "acp-sandbox",
            "spec": {
                "shield_level": "read_only",
                "acp": {
                    "permission_policy": "auto_approve",
                    "agent": {
                        "id": "claude-acp",
                        "command": "node",
                        "args": ["-e", FAKE_ACP_AGENT_JS],
                        "env": { "FAKE_ACP_MODE": "readonly_probe" }
                    }
                }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let agt_id = agt["agent_id"].as_str().unwrap().to_string();

    let sess: Value = client
        .post(format!("{}/v1/sessions", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({ "agent_id": agt_id, "agent_version": 1 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = sess["session_id"].as_str().unwrap().to_string();

    let _ = client
        .post(format!("{}/v1/sessions/{sid}/events", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "try writing" } }]
        }))
        .send()
        .await
        .unwrap();

    let evs = host.wait_for_idle_events(&client, &sid, 1).await;
    let msg = evs
        .iter()
        .find(|e| e["event_type"] == "agent.message")
        .expect("agent.message");
    assert_eq!(
        msg["payload"]["text"],
        "perm=reject_once|write_err=-32002|term_err=-32002"
    );
    assert!(
        !host.workdir.join("pwned.txt").exists(),
        "ReadOnly Meta-Shield MUST block fs/write_text_file fail-closed"
    );
    let end = evs
        .iter()
        .find(|e| e["event_type"] == "span.model_request_end")
        .expect("span.model_request_end");
    let denials = end["payload"]["shield_denials"].as_array().unwrap();
    assert!(denials.len() >= 3);

    host.shutdown().await;
}

#[tokio::test]
async fn acp_harness_user_interrupt_sends_session_cancel_and_reaps_child_e2e() {
    let host = LiveAcpHost::start().await;
    let client = reqwest::Client::new();

    let agt: Value = client
        .post(format!("{}/v1/agents", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({
            "name": "Interruptible ACP Agent",
            "provider": "anthropic",
            "model": "claude-sonnet-4-6",
            "harness": "acp-sandbox",
            "spec": {
                "acp": {
                    "agent": {
                        "id": "claude-acp",
                        "command": "node",
                        "args": ["-e", FAKE_ACP_AGENT_JS],
                        "env": { "FAKE_ACP_MODE": "stall_cancel" }
                    }
                }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let agt_id = agt["agent_id"].as_str().unwrap().to_string();

    let sess: Value = client
        .post(format!("{}/v1/sessions", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({ "agent_id": agt_id, "agent_version": 1 }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let sid = sess["session_id"].as_str().unwrap().to_string();

    let _ = client
        .post(format!("{}/v1/sessions/{sid}/events", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({
            "thread_id": "main",
            "events": [{ "type": "user.message", "payload": { "text": "long running task" } }]
        }))
        .send()
        .await
        .unwrap();

    // Wait briefly for controller to enter `span.model_request_start` and spawn child, then interrupt!
    tokio::time::sleep(Duration::from_millis(300)).await;
    let int_resp = client
        .post(format!("{}/v1/sessions/{sid}/events", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({
            "thread_id": "main",
            "events": [{ "type": "user.interrupt", "payload": { "reason": "stop_now" } }]
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(int_resp.status(), 201);

    let evs = host.wait_for_idle_events(&client, &sid, 1).await;
    let idle = evs
        .iter()
        .find(|e| e["event_type"] == "session.status_idle")
        .expect("session.status_idle");
    assert_eq!(idle["payload"]["stop_reason"], "interrupted");
    let end = evs
        .iter()
        .find(|e| e["event_type"] == "span.model_request_end")
        .expect("span.model_request_end");
    assert_eq!(end["payload"]["stop_reason"], "cancelled");
    assert_eq!(end["payload"]["child_reaped"], true);

    host.shutdown().await;
}

#[tokio::test]
async fn acp_registry_and_environment_acp_install_layer_planning_e2e() {
    let host = LiveAcpHost::start().await;
    let client = reqwest::Client::new();

    // 1. Pinned offline ACP registry inspection
    let reg: Value = client
        .get(format!("{}/v1/acp/registry", host.base))
        .header("x-api-key", &host.api_key)
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let refs: Vec<&str> = reg["pinned_refs"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(refs.contains(&"claude-acp@0.94.0"));
    assert!(refs.contains(&"codex-acp@1.8.0"));
    assert!(refs.contains(&"pi-acp@0.1.9"));

    // 2. Environment template pinning `pi-acp@0.1.9` + `pi_version: "1.5.2"` -> layer plan includes `acp_install`!
    let env_obj: Value = client
        .post(format!("{}/v1/environments", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({
            "name": "Pi ACP Sandbox Env",
            "prep_strategy": "build_kit_first",
            "config": { "type": "cloud" },
            "_oma": {
                "sandbox_image": "ubuntu:24.04",
                "acp": {
                    "agent": {
                        "registry": "pi-acp@0.1.9",
                        "pi_version": "1.5.2"
                    }
                }
            }
        }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    let env_id = env_obj["id"].as_str().unwrap().to_string();

    let plan: Value = client
        .post(format!("{}/v1/environments/{env_id}/plan-layers", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({ "buildkit_available": true }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(plan["layers"].as_array().unwrap().len(), 2);
    assert_eq!(
        plan["layers"][1]["descriptor"]["acp_install"]["package"],
        "@openma/pi-acp@0.1.9"
    );
    assert_eq!(
        plan["layers"][1]["descriptor"]["acp_install"]["version"],
        "0.1.9+pi-1.5.2"
    );

    // 3. Reject floating `latest` and out-of-range `pi_version` fail-closed (400)!
    let bad_float = client
        .post(format!("{}/v1/environments/{env_id}/plan-layers", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({
            "acp": { "agent": { "registry": "claude-acp@latest" } }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_float.status(), 400);

    let bad_pi = client
        .post(format!("{}/v1/environments/{env_id}/plan-layers", host.base))
        .header("x-api-key", &host.api_key)
        .json(&json!({
            "acp": { "agent": { "registry": "pi-acp@0.1.9", "pi_version": "2.0.0" } }
        }))
        .send()
        .await
        .unwrap();
    assert_eq!(bad_pi.status(), 400);

    host.shutdown().await;
}
