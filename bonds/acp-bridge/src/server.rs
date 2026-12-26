//! Bidirectional JSON-RPC 2.0 NDJSON stdio server implementing Agent Client Protocol (ACP v1).
//!
//! Deadlock-free architecture:
//! - A dedicated outbound writer task flushes newline-delimited JSON frames atomically.
//! - The inbound reader loop demultiplexes client requests, client notifications (`session/cancel`),
//!   and client responses to our outbound requests (`session/request_permission`, `fs/*`, `terminal/*`).
//! - `session/prompt` runs concurrently per session so `session/cancel` and permission/tool callbacks
//!   never stall the stdio transport.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use openma_core::protocol::{SessionEventRecord, SessionWatermarkVector};
use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Mutex, Notify, RwLock, mpsc, oneshot};

use crate::client::{ClientError, OpenMaHttpClient, SseWireItem, UsageTotals};
use crate::protocol::{
    ClientCapabilitiesState, ERR_AUTH_REQUIRED, ERR_INTERNAL, ERR_INVALID_PARAMS,
    ERR_INVALID_REQUEST, ERR_METHOD_NOT_FOUND, ERR_PARSE, PermissionDecision,
    build_initialize_result, build_model_config_options, build_permission_request_params,
    convert_acp_mcp_servers, extract_acp_prompt_text, extract_agent_text,
    extract_tool_use_details, jsonrpc_error, jsonrpc_notification, jsonrpc_request,
    jsonrpc_result, openma_event_to_acp_updates, parse_provider_model_value,
    session_record_to_acp_info,
};

#[derive(Debug, Clone)]
pub struct AcpBridgeConfig {
    pub base_url: String,
    pub api_key: String,
    pub agent_id: Option<String>,
    pub provider: Option<String>,
    pub model: Option<String>,
    pub default_cwd: String,
    pub auto_approve: bool,
    pub agent_name: String,
    pub agent_title: String,
    pub agent_version: String,
}

impl Default for AcpBridgeConfig {
    fn default() -> Self {
        let default_cwd = std::env::current_dir()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|_| ".".to_string());
        Self {
            base_url: "http://127.0.0.1:8787".to_string(),
            api_key: "oma_dev_local".to_string(),
            agent_id: None,
            provider: None,
            model: None,
            default_cwd,
            auto_approve: false,
            agent_name: "openma-v2".to_string(),
            agent_title: "Open Managed Agents v2".to_string(),
            agent_version: env!("CARGO_PKG_VERSION").to_string(),
        }
    }
}

#[derive(Debug, Clone)]
struct OpenToolCall {
    call_id: String,
    tool_name: String,
    is_mcp: bool,
    raw_input: Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CachedToolRule {
    AllowAlways,
    RejectAlways,
}

#[derive(Debug, Clone)]
struct SessionMeta {
    cwd: String,
    provider: String,
    model: String,
    wm: SessionWatermarkVector,
    tool_rules: BTreeMap<String, CachedToolRule>,
}

struct BridgeState {
    config: AcpBridgeConfig,
    client: RwLock<OpenMaHttpClient>,
    client_caps: RwLock<ClientCapabilitiesState>,
    default_provider: RwLock<String>,
    default_model: RwLock<String>,
    available_models: RwLock<Vec<(String, String)>>,
    sessions: Mutex<BTreeMap<String, SessionMeta>>,
    active_cancels: Mutex<BTreeMap<String, Arc<Notify>>>,
    out_tx: mpsc::UnboundedSender<Value>,
    pending_outbound: Mutex<BTreeMap<String, oneshot::Sender<Result<Value, Value>>>>,
    next_outbound_id: AtomicU64,
    next_idem_seq: AtomicU64,
}

impl BridgeState {
    fn new(config: AcpBridgeConfig, out_tx: mpsc::UnboundedSender<Value>) -> Self {
        let client = OpenMaHttpClient::new(&config.base_url, &config.api_key);
        let init_provider = config
            .provider
            .clone()
            .unwrap_or_else(|| "local-demo".to_string());
        let init_model = config
            .model
            .clone()
            .unwrap_or_else(|| default_model_for_provider(&init_provider).to_string());
        Self {
            config,
            client: RwLock::new(client),
            client_caps: RwLock::new(ClientCapabilitiesState::default()),
            default_provider: RwLock::new(init_provider),
            default_model: RwLock::new(init_model),
            available_models: RwLock::new(Vec::new()),
            sessions: Mutex::new(BTreeMap::new()),
            active_cancels: Mutex::new(BTreeMap::new()),
            out_tx,
            pending_outbound: Mutex::new(BTreeMap::new()),
            next_outbound_id: AtomicU64::new(1),
            next_idem_seq: AtomicU64::new(1),
        }
    }

    async fn http_client(&self) -> OpenMaHttpClient {
        self.client.read().await.clone()
    }

    fn send_frame(&self, frame: Value) {
        let _ = self.out_tx.send(frame);
    }

    fn send_notification(&self, method: &str, params: Value) {
        self.send_frame(jsonrpc_notification(method, params));
    }

    async fn send_client_request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, String> {
        let id_num = self.next_outbound_id.fetch_add(1, Ordering::Relaxed);
        let id_key = format!("srv-{id_num}");
        let (tx, rx) = oneshot::channel();
        {
            let mut pending = self.pending_outbound.lock().await;
            pending.insert(id_key.clone(), tx);
        }
        self.send_frame(jsonrpc_request(json!(id_key.clone()), method, params));
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(Ok(result))) => Ok(result),
            Ok(Ok(Err(err))) => Err(err
                .get("message")
                .and_then(Value::as_str)
                .map(str::to_string)
                .unwrap_or_else(|| err.to_string())),
            Ok(Err(_)) => Err(format!("client disconnected before answering `{method}`")),
            Err(_) => {
                self.pending_outbound.lock().await.remove(&id_key);
                Err(format!("client request `{method}` timed out"))
            }
        }
    }

    async fn discover_backend_defaults(&self) {
        let client = self.http_client().await;
        let mut models = Vec::new();
        if let Ok(health) = client.healthz().await {
            if self.config.provider.is_none()
                && let Some(p) = health.default_provider
            {
                *self.default_provider.write().await = p;
            }
            if self.config.model.is_none()
                && let Some(m) = health.default_model
            {
                *self.default_model.write().await = m;
            }
            for prov in health.llm_providers {
                models.push((prov.clone(), default_model_for_provider(&prov).to_string()));
            }
        }
        if let Ok(agents) = client.list_agents().await {
            for agt in agents {
                if !agt.provider.is_empty() && !agt.model.is_empty() {
                    models.push((agt.provider, agt.model));
                }
            }
        }
        let mut avail = self.available_models.write().await;
        *avail = models;
    }

    async fn resolve_or_create_agent(
        &self,
        provider_override: Option<&str>,
        model_override: Option<&str>,
    ) -> Result<(String, String, String), ClientError> {
        let client = self.http_client().await;
        let target_provider = match provider_override {
            Some(p) => p.to_string(),
            None => self.default_provider.read().await.clone(),
        };
        let target_model = match model_override {
            Some(m) => m.to_string(),
            None => self.default_model.read().await.clone(),
        };

        if provider_override.is_none()
            && model_override.is_none()
            && let Some(explicit_id) = self.config.agent_id.as_deref()
        {
            return Ok((explicit_id.to_string(), target_provider, target_model));
        }

        if let Ok(agents) = client.list_agents().await
            && let Some(found) = agents
                .into_iter()
                .find(|a| a.provider == target_provider && a.model == target_model)
        {
            return Ok((found.agent_id, found.provider, found.model));
        }

        let created = client
            .create_agent(
                &format!("ACP Agent ({target_provider}/{target_model})"),
                Some(&target_provider),
                Some(&target_model),
            )
            .await?;
        Ok((created.agent_id, created.provider, created.model))
    }

    async fn config_options_for(&self, provider: &str, model: &str) -> Value {
        let avail = self.available_models.read().await;
        build_model_config_options(provider, model, &avail)
    }
}

fn default_model_for_provider(provider: &str) -> &'static str {
    match provider.to_ascii_lowercase().as_str() {
        "anthropic" => "claude-sonnet-4-6",
        "openai" | "openai-compat" => "gpt-4o",
        "openai-responses" => "gpt-5",
        "gemini" | "google" => "gemini-2.5-pro",
        _ => "local-demo-v2",
    }
}

fn map_client_err(id: Value, err: ClientError) -> Value {
    match err {
        ClientError::HttpStatus { status: 401 | 403, body } => {
            jsonrpc_error(id, ERR_AUTH_REQUIRED, format!("authentication required: {body}"), None)
        }
        other => jsonrpc_error(id, ERR_INTERNAL, other.to_string(), None),
    }
}

/// Runs the ACP 2.0 stdio bridge over process `stdin`/`stdout`.
pub async fn run_stdio_acp_bridge(config: AcpBridgeConfig) -> std::io::Result<()> {
    let stdin = tokio::io::BufReader::new(tokio::io::stdin());
    let stdout = tokio::io::stdout();
    run_acp_bridge(config, stdin, stdout).await
}

/// Runs the ACP 2.0 JSON-RPC NDJSON bridge over arbitrary async streams (testable in-memory).
pub async fn run_acp_bridge<R, W>(
    config: AcpBridgeConfig,
    mut reader: R,
    mut writer: W,
) -> std::io::Result<()>
where
    R: AsyncBufRead + Unpin,
    W: AsyncWrite + Unpin + Send + 'static,
{
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
    let writer_task = tokio::spawn(async move {
        while let Some(frame) = out_rx.recv().await {
            if let Ok(mut line) = serde_json::to_string(&frame) {
                line.push('\n');
                if writer.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                if writer.flush().await.is_err() {
                    break;
                }
            }
        }
    });

    let state = Arc::new(BridgeState::new(config, out_tx));
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line).await?;
        if n == 0 {
            break; // stdin EOF -> clean shutdown
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(trimmed) {
            Ok(v) => v,
            Err(err) => {
                state.send_frame(jsonrpc_error(
                    Value::Null,
                    ERR_PARSE,
                    format!("invalid JSON-RPC frame: {err}"),
                    None,
                ));
                continue;
            }
        };

        let method = msg.get("method").and_then(Value::as_str);
        let id = msg.get("id").cloned();

        match (method, id) {
            // Inbound response to one of our outbound Agent->Client requests
            (None, Some(resp_id)) => {
                let key = id_map_key(&resp_id);
                let waiter = state.pending_outbound.lock().await.remove(&key);
                if let Some(tx) = waiter {
                    if let Some(err) = msg.get("error") {
                        let _ = tx.send(Err(err.clone()));
                    } else {
                        let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                    }
                }
            }
            // Inbound notification (no id)
            (Some(method_name), None) => {
                let params = msg.get("params").cloned().unwrap_or(Value::Null);
                handle_notification(Arc::clone(&state), method_name, params).await;
            }
            // Inbound request (method + id)
            (Some(method_name), Some(req_id)) => {
                let params = msg.get("params").cloned().unwrap_or(Value::Null);
                let method_owned = method_name.to_string();
                let st = Arc::clone(&state);
                tokio::spawn(async move {
                    handle_request(st, req_id, &method_owned, params).await;
                });
            }
            (None, None) => {
                state.send_frame(jsonrpc_error(
                    Value::Null,
                    ERR_INVALID_REQUEST,
                    "JSON-RPC message must contain `method` or `id`",
                    None,
                ));
            }
        }
    }

    // Cancel any active turns cleanly before closing outbound channel
    {
        let cancels = state.active_cancels.lock().await;
        for notify in cancels.values() {
            notify.notify_waiters();
        }
    }
    drop(state);
    let _ = writer_task.await;
    Ok(())
}

fn id_map_key(id: &Value) -> String {
    match id {
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

async fn handle_notification(state: Arc<BridgeState>, method: &str, params: Value) {
    match method {
        "session/cancel" => {
            if let Some(sid) = params
                .get("sessionId")
                .or_else(|| params.get("session_id"))
                .and_then(Value::as_str)
            {
                let maybe_notify = state.active_cancels.lock().await.get(sid).cloned();
                if let Some(n) = maybe_notify {
                    n.notify_waiters();
                }
            }
        }
        "$/cancel_request" => {
            // Best-effort: cancel all active turns if no sessionId is attached
            let cancels = state.active_cancels.lock().await;
            for n in cancels.values() {
                n.notify_waiters();
            }
        }
        _ => {}
    }
}

async fn handle_request(state: Arc<BridgeState>, id: Value, method: &str, params: Value) {
    match method {
        "initialize" => {
            let caps = ClientCapabilitiesState::from_initialize_params(&params);
            *state.client_caps.write().await = caps;
            state.discover_backend_defaults().await;
            let requested = params
                .get("protocolVersion")
                .or_else(|| params.get("protocol_version"))
                .and_then(Value::as_u64);
            let res = build_initialize_result(
                &state.config.agent_name,
                &state.config.agent_title,
                &state.config.agent_version,
                requested,
            );
            state.send_frame(jsonrpc_result(id, res));
        }
        "authenticate" => {
            if let Some(key) = params
                .pointer("/_meta/apiKey")
                .or_else(|| params.pointer("/_meta/api_key"))
                .and_then(Value::as_str)
                .filter(|s| !s.trim().is_empty())
            {
                let mut guard = state.client.write().await;
                *guard = guard.with_api_key(key);
            }
            state.send_frame(jsonrpc_result(id, json!({})));
        }
        "session/new" => handle_session_new(state, id, params).await,
        "session/list" => handle_session_list(state, id, params).await,
        "session/load" => handle_session_load(state, id, params, true).await,
        "session/resume" => handle_session_load(state, id, params, false).await,
        "session/set_config_option" => handle_set_config_option(state, id, params).await,
        "session/prompt" => handle_session_prompt(state, id, params).await,
        other => {
            state.send_frame(jsonrpc_error(
                id,
                ERR_METHOD_NOT_FOUND,
                format!("Method not found: {other}"),
                None,
            ));
        }
    }
}

async fn handle_session_new(state: Arc<BridgeState>, id: Value, params: Value) {
    let cwd = params
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.config.default_cwd.clone());
    let mcp_servers = params
        .get("mcpServers")
        .or_else(|| params.get("mcp_servers"))
        .and_then(Value::as_array)
        .map(|arr| convert_acp_mcp_servers(arr))
        .unwrap_or_default();

    let (agent_id, provider, model) = match state.resolve_or_create_agent(None, None).await {
        Ok(v) => v,
        Err(err) => {
            state.send_frame(map_client_err(id, err));
            return;
        }
    };

    let mut cfg = serde_json::Map::new();
    cfg.insert("cwd".to_string(), json!(cwd.clone()));
    if !mcp_servers.is_empty() {
        cfg.insert("mcp_servers".to_string(), Value::Array(mcp_servers));
    }

    let client = state.http_client().await;
    let session = match client.create_session(&agent_id, Value::Object(cfg)).await {
        Ok(s) => s,
        Err(err) => {
            state.send_frame(map_client_err(id, err));
            return;
        }
    };

    {
        let mut sessions = state.sessions.lock().await;
        sessions.insert(
            session.session_id.clone(),
            SessionMeta {
                cwd,
                provider: provider.clone(),
                model: model.clone(),
                wm: SessionWatermarkVector::default(),
                tool_rules: BTreeMap::new(),
            },
        );
    }

    let config_options = state.config_options_for(&provider, &model).await;
    state.send_frame(jsonrpc_result(
        id,
        json!({
            "sessionId": session.session_id,
            "configOptions": config_options,
        }),
    ));
}

async fn handle_session_list(state: Arc<BridgeState>, id: Value, params: Value) {
    let cwd_filter = params
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty());
    let client = state.http_client().await;
    match client.list_sessions().await {
        Ok(items) => {
            let sessions: Vec<Value> = items
                .iter()
                .map(|rec| session_record_to_acp_info(rec, &state.config.default_cwd))
                .filter(|info| match cwd_filter {
                    Some(target) => info.get("cwd").and_then(Value::as_str) == Some(target),
                    None => true,
                })
                .collect();
            state.send_frame(jsonrpc_result(id, json!({ "sessions": sessions })));
        }
        Err(err) => {
            state.send_frame(map_client_err(id, err));
        }
    }
}

async fn handle_session_load(
    state: Arc<BridgeState>,
    id: Value,
    params: Value,
    replay_history: bool,
) {
    let Some(session_id) = params
        .get("sessionId")
        .or_else(|| params.get("session_id"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
    else {
        state.send_frame(jsonrpc_error(
            id,
            ERR_INVALID_PARAMS,
            "sessionId is required",
            None,
        ));
        return;
    };

    let client = state.http_client().await;
    let rec = match client.get_session(session_id).await {
        Ok(r) => r,
        Err(err) => {
            state.send_frame(map_client_err(id, err));
            return;
        }
    };

    let cwd = params
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .or_else(|| rec.config.get("cwd").and_then(Value::as_str))
        .unwrap_or(&state.config.default_cwd)
        .to_string();

    // Drain full authoritative event log via CMA opaque `page` / `next_page`
    let mut wm = SessionWatermarkVector::default();
    let mut page_token: Option<String> = None;
    let mut seen_events: Vec<SessionEventRecord> = Vec::new();
    for _ in 0..100 {
        let page = match client
            .list_events_page(session_id, page_token.as_deref(), 500)
            .await
        {
            Ok(p) => p,
            Err(err) => {
                state.send_frame(map_client_err(id, err));
                return;
            }
        };
        for ev in page.data {
            let _ = wm.advance(&ev.thread_id, ev.thread_seq);
            seen_events.push(ev);
        }
        if page.has_more {
            page_token = page.next_page.or(page.cursor);
            if page_token.is_none() {
                break;
            }
        } else {
            break;
        }
    }

    if replay_history {
        let mut completed_calls = BTreeSet::new();
        for ev in &seen_events {
            if matches!(
                ev.event_type.as_str(),
                "agent.tool_result"
                    | "agent.mcp_tool_result"
                    | "user.custom_tool_result"
                    | "user.mcp_tool_result"
            ) {
                let cid = ev
                    .payload
                    .get("call_id")
                    .and_then(Value::as_str)
                    .unwrap_or(&ev.event_id)
                    .to_string();
                if !completed_calls.insert(cid) {
                    continue;
                }
            }
            for update_params in openma_event_to_acp_updates(ev, true) {
                state.send_notification("session/update", update_params);
            }
        }
    }

    let provider = state.default_provider.read().await.clone();
    let model = state.default_model.read().await.clone();
    {
        let mut sessions = state.sessions.lock().await;
        sessions.insert(
            session_id.to_string(),
            SessionMeta {
                cwd,
                provider: provider.clone(),
                model: model.clone(),
                wm,
                tool_rules: BTreeMap::new(),
            },
        );
    }

    let config_options = state.config_options_for(&provider, &model).await;
    state.send_frame(jsonrpc_result(
        id,
        json!({
            "configOptions": config_options,
        }),
    ));
}

async fn handle_set_config_option(state: Arc<BridgeState>, id: Value, params: Value) {
    let session_id = params
        .get("sessionId")
        .or_else(|| params.get("session_id"))
        .and_then(Value::as_str)
        .unwrap_or("");
    let config_id = params
        .get("configId")
        .or_else(|| params.get("config_id"))
        .and_then(Value::as_str)
        .unwrap_or("");
    if session_id.is_empty() || config_id.is_empty() {
        state.send_frame(jsonrpc_error(
            id,
            ERR_INVALID_PARAMS,
            "sessionId and configId are required",
            None,
        ));
        return;
    }

    if config_id == "model" {
        let Some(val) = params.get("value").and_then(Value::as_str) else {
            state.send_frame(jsonrpc_error(
                id,
                ERR_INVALID_PARAMS,
                "model value must be a string",
                None,
            ));
            return;
        };
        let fallback_provider = state.default_provider.read().await.clone();
        let (provider, model) = parse_provider_model_value(val, &fallback_provider);
        *state.default_provider.write().await = provider.clone();
        *state.default_model.write().await = model.clone();
        if let Some(meta) = state.sessions.lock().await.get_mut(session_id) {
            meta.provider = provider.clone();
            meta.model = model.clone();
        }
        let config_options = state.config_options_for(&provider, &model).await;
        state.send_frame(jsonrpc_result(
            id,
            json!({ "configOptions": config_options }),
        ));
        return;
    }

    let (provider, model) = {
        let sessions = state.sessions.lock().await;
        if let Some(meta) = sessions.get(session_id) {
            (meta.provider.clone(), meta.model.clone())
        } else {
            (
                state.default_provider.read().await.clone(),
                state.default_model.read().await.clone(),
            )
        }
    };
    let config_options = state.config_options_for(&provider, &model).await;
    state.send_frame(jsonrpc_result(
        id,
        json!({ "configOptions": config_options }),
    ));
}

async fn handle_session_prompt(state: Arc<BridgeState>, id: Value, params: Value) {
    let Some(session_id) = params
        .get("sessionId")
        .or_else(|| params.get("session_id"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
    else {
        state.send_frame(jsonrpc_error(
            id,
            ERR_INVALID_PARAMS,
            "sessionId is required",
            None,
        ));
        return;
    };

    let prompt_blocks = params
        .get("prompt")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let prompt_text = extract_acp_prompt_text(&prompt_blocks);
    if prompt_text.trim().is_empty() {
        state.send_frame(jsonrpc_result(id, json!({ "stopReason": "end_turn" })));
        return;
    }

    let cancel = Arc::new(Notify::new());
    {
        state
            .active_cancels
            .lock()
            .await
            .insert(session_id.clone(), Arc::clone(&cancel));
    }

    let result = drive_prompt_turn(&state, &session_id, &prompt_text, Arc::clone(&cancel)).await;

    {
        state.active_cancels.lock().await.remove(&session_id);
    }

    match result {
        Ok(resp) => state.send_frame(jsonrpc_result(id, resp)),
        Err(err) => state.send_frame(map_client_err(id, err)),
    }
}

async fn drive_prompt_turn(
    state: &Arc<BridgeState>,
    session_id: &str,
    prompt_text: &str,
    cancel: Arc<Notify>,
) -> Result<Value, ClientError> {
    let client = state.http_client().await;
    let usage_before = client
        .get_session_usage(session_id)
        .await
        .unwrap_or_default();

    // Ensure watermark starts at or beyond the latest already-committed seq before this turn.
    let mut wm = {
        let mut sessions = state.sessions.lock().await;
        sessions
            .entry(session_id.to_string())
            .or_insert_with(|| SessionMeta {
                cwd: state.config.default_cwd.clone(),
                provider: state
                    .config
                    .provider
                    .clone()
                    .unwrap_or_else(|| "local-demo".to_string()),
                model: state
                    .config
                    .model
                    .clone()
                    .unwrap_or_else(|| "local-demo-v2".to_string()),
                wm: SessionWatermarkVector::default(),
                tool_rules: BTreeMap::new(),
            })
            .wm
            .clone()
    };

    if wm.seq_for("main") == 0
        && let Ok(head) = client.read_thread_head(session_id, "main").await
        && head.applied_seq > 0
    {
        let _ = wm.advance("main", head.applied_seq);
    }

    // Open SSE stream BEFORE posting user.message on long-lived hosts so zero live events are missed.
    let pre_page = wm.encode_opaque_page();
    let mut sse_rx = client
        .open_events_sse(session_id, Some(&pre_page), true)
        .await
        .ok();

    let idem_num = state.next_idem_seq.fetch_add(1, Ordering::Relaxed);
    let idem_key = format!("acp-{session_id}-{idem_num}");
    let appended = client
        .append_events(
            session_id,
            "main",
            vec![json!({
                "type": "user.message",
                "payload": { "text": prompt_text }
            })],
            Some(&idem_key),
        )
        .await?;

    let prompt_seq = appended
        .events
        .iter()
        .map(|e| e.thread_seq)
        .max()
        .unwrap_or(appended.head.applied_seq);
    let _ = wm.advance("main", prompt_seq);

    let mut open_calls: BTreeMap<String, OpenToolCall> = BTreeMap::new();
    let mut completed_calls: BTreeSet<String> = BTreeSet::new();
    let mut preview_tracker = CmaPreviewTracker::default();
    let mut backoff_ms: u64 = 150;

    let stop_reason: &'static str = 'turn: loop {
        // 1. Drain any available live SSE events (or await next frame / cancellation)
        if let Some(rx) = sse_rx.as_mut() {
            let recv_outcome = tokio::select! {
                biased;
                _ = cancel.notified() => {
                    let _ = send_cancel_interrupt(&client, session_id).await;
                    break 'turn "cancelled";
                }
                maybe_ev = tokio::time::timeout(Duration::from_millis(500), rx.recv()) => {
                    maybe_ev
                }
            };

            match recv_outcome {
                Ok(Some(SseWireItem::Ephemeral(frame))) => {
                    backoff_ms = 150;
                    process_ephemeral_preview(state, session_id, &frame, &mut preview_tracker);
                    continue;
                }
                Ok(Some(SseWireItem::Canonical(ev))) => {
                    backoff_ms = 150;
                    if let Some(reason) = process_turn_event(
                        state,
                        &ev,
                        prompt_seq,
                        &mut wm,
                        &mut open_calls,
                        &mut completed_calls,
                        &mut preview_tracker,
                    ) {
                        break 'turn reason;
                    }
                    continue;
                }
                Ok(None) => {
                    // SSE closed (normal on Cloudflare Workers / Vercel after finite drain)
                    sse_rx = None;
                }
                Err(_) => {
                    // 500ms tick with no new SSE event -> inspect authoritative thread head
                    // to detect Cold Hibernation (`phase == "requires_action"`) promptly!
                }
            }
        }

        // 2. Check authoritative thread head (handles Serverless EOF AND Cold Hibernation!)
        if let Ok(head) = client.read_thread_head(session_id, "main").await {
            // Pull any missed events from authoritative page endpoint
            if head.applied_seq > wm.seq_for("main") {
                let page_tok = wm.encode_opaque_page();
                if let Ok(page) = client
                    .list_events_page(session_id, Some(&page_tok), 200)
                    .await
                {
                    let mut settled_reason = None;
                    for ev in page.data {
                        if let Some(reason) = process_turn_event(
                            state,
                            &ev,
                            prompt_seq,
                            &mut wm,
                            &mut open_calls,
                            &mut completed_calls,
                            &mut preview_tracker,
                        ) {
                            settled_reason = Some(reason);
                        }
                    }
                    if let Some(reason) = settled_reason {
                        break 'turn reason;
                    }
                }
            }

            // Cold Hibernation (`requires_action`): ask client permission & execute client tool!
            if head.phase == "requires_action" && !open_calls.is_empty() {
                let pending_calls: Vec<OpenToolCall> = open_calls.values().cloned().collect();
                let mut results_events = Vec::new();
                for call in pending_calls {
                    let cancelled_mid_tool = tokio::select! {
                        biased;
                        _ = cancel.notified() => true,
                        ev = execute_hibernated_tool_via_client(state, session_id, &call) => {
                            results_events.push(ev);
                            false
                        }
                    };
                    if cancelled_mid_tool {
                        let _ = send_cancel_interrupt(&client, session_id).await;
                        break 'turn "cancelled";
                    }
                }
                if !results_events.is_empty() {
                    let wake_idem = format!(
                        "acp-tool-{session_id}-{}",
                        state.next_idem_seq.fetch_add(1, Ordering::Relaxed)
                    );
                    if let Ok(wake_out) = client
                        .append_events(session_id, "main", results_events, Some(&wake_idem))
                        .await
                    {
                        for ev in &wake_out.events {
                            let _ = process_turn_event(
                                state,
                                ev,
                                prompt_seq,
                                &mut wm,
                                &mut open_calls,
                                &mut completed_calls,
                                &mut preview_tracker,
                            );
                        }
                    }
                    // Re-open SSE stream from updated watermark to tail resumed controller
                    let next_page = wm.encode_opaque_page();
                    sse_rx = client
                        .open_events_sse(session_id, Some(&next_page), true)
                        .await
                        .ok();
                    backoff_ms = 150;
                    continue;
                }
            }

            // Turn settled while SSE was disconnected (e.g. serverless completed synchronously)
            if head.phase == "idle"
                && head.consumed_input_seq >= prompt_seq
                && head.settled_seq >= head.applied_seq
            {
                let page_tok = wm.encode_opaque_page();
                if let Ok(page) = client
                    .list_events_page(session_id, Some(&page_tok), 200)
                    .await
                {
                    for ev in page.data {
                        let _ = process_turn_event(
                            state,
                            &ev,
                            prompt_seq,
                            &mut wm,
                            &mut open_calls,
                            &mut completed_calls,
                            &mut preview_tracker,
                        );
                    }
                }
                break 'turn "end_turn";
            }
        }

        // 3. If SSE stream closed, sleep briefly (cancellable) then reconnect SSE from watermark
        if sse_rx.is_none() {
            let cancelled = tokio::select! {
                biased;
                _ = cancel.notified() => true,
                _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => false,
            };
            if cancelled {
                let _ = send_cancel_interrupt(&client, session_id).await;
                break 'turn "cancelled";
            }
            backoff_ms = (backoff_ms + 100).min(500);
            let next_page = wm.encode_opaque_page();
            sse_rx = client
                .open_events_sse(session_id, Some(&next_page), true)
                .await
                .ok();
        }
    };

    // Persist updated session watermark
    if let Some(meta) = state.sessions.lock().await.get_mut(session_id) {
        meta.wm = wm;
    }

    let usage_after = client
        .get_session_usage(session_id)
        .await
        .unwrap_or_default();
    let usage_delta = compute_usage_delta(&usage_before, &usage_after);

    let mut resp = json!({ "stopReason": stop_reason });
    if let Some(usage_json) = usage_delta {
        resp["usage"] = usage_json;
    }
    Ok(resp)
}

/// Tracks in-flight CMA `event_start` / `event_delta` previews so ACP clients receive
/// live token-by-token `agent_message_chunk` updates without duplicating text when the
/// authoritative `agent.message` commits with the same `event_id` (#585).
#[derive(Debug, Default)]
struct CmaPreviewTracker {
    /// Open `agent.message` previews keyed by `event_id` -> `(model_request_start_id, streamed_text)`.
    open_messages: BTreeMap<String, (Option<String>, String)>,
    /// Closed / canonicalized event IDs — late deltas or duplicate starts can never resurrect them.
    closed_ids: BTreeSet<String>,
}

fn process_ephemeral_preview(
    state: &BridgeState,
    session_id: &str,
    frame: &Value,
    tracker: &mut CmaPreviewTracker,
) {
    match frame.get("type").and_then(Value::as_str) {
        Some("event_start") => {
            let Some(ev) = frame.get("event") else { return };
            let Some(id) = ev.get("id").and_then(Value::as_str) else { return };
            let kind = ev.get("type").and_then(Value::as_str).unwrap_or("");
            if kind == "agent.message"
                && !tracker.closed_ids.contains(id)
                && !tracker.open_messages.contains_key(id)
            {
                let req_id = frame
                    .get("model_request_start_id")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                tracker
                    .open_messages
                    .insert(id.to_string(), (req_id, String::new()));
            }
        }
        Some("event_delta") => {
            let Some(id) = frame.get("event_id").and_then(Value::as_str) else { return };
            if tracker.closed_ids.contains(id) {
                return;
            }
            let Some((_, streamed)) = tracker.open_messages.get_mut(id) else { return };
            let Some(delta) = frame.get("delta") else { return };
            if delta.get("type").and_then(Value::as_str) != Some("content_delta") {
                return;
            }
            let Some(text) = delta
                .pointer("/content/text")
                .and_then(Value::as_str)
                .filter(|s| !s.is_empty())
            else {
                return;
            };
            streamed.push_str(text);
            state.send_notification(
                "session/update",
                json!({
                    "sessionId": session_id,
                    "update": {
                        "sessionUpdate": "agent_message_chunk",
                        "content": { "type": "text", "text": text },
                    }
                }),
            );
        }
        _ => {}
    }
}

fn process_turn_event(
    state: &BridgeState,
    ev: &SessionEventRecord,
    prompt_seq: u64,
    wm: &mut SessionWatermarkVector,
    open_calls: &mut BTreeMap<String, OpenToolCall>,
    completed_calls: &mut BTreeSet<String>,
    tracker: &mut CmaPreviewTracker,
) -> Option<&'static str> {
    if ev.thread_seq <= wm.seq_for(&ev.thread_id) {
        return None;
    }
    let _ = wm.advance(&ev.thread_id, ev.thread_seq);

    if ev.thread_seq <= prompt_seq {
        return None;
    }

    if ev.event_type == "span.model_request_end" {
        let req_id = ev
            .payload
            .get("model_request_start_id")
            .and_then(Value::as_str);
        let to_close: Vec<String> = tracker
            .open_messages
            .iter()
            .filter(|(_, (bound_req, _))| match (req_id, bound_req.as_deref()) {
                (Some(target), Some(bound)) => target == bound,
                (None, _) => true,
                (Some(_), None) => true,
            })
            .map(|(k, _)| k.clone())
            .collect();
        for id in to_close {
            tracker.open_messages.remove(&id);
            tracker.closed_ids.insert(id);
        }
        return None;
    }

    if ev.event_type == "agent.message" {
        tracker.closed_ids.insert(ev.event_id.clone());
        if let Some((_, streamed)) = tracker.open_messages.remove(&ev.event_id) {
            if let Some(canonical_text) = extract_agent_text(&ev.payload) {
                if let Some(suffix) = canonical_text.strip_prefix(&streamed) {
                    if !suffix.is_empty() {
                        state.send_notification(
                            "session/update",
                            json!({
                                "sessionId": ev.session_id,
                                "update": {
                                    "sessionUpdate": "agent_message_chunk",
                                    "content": { "type": "text", "text": suffix },
                                }
                            }),
                        );
                    }
                } else if streamed.is_empty() && !canonical_text.is_empty() {
                    state.send_notification(
                        "session/update",
                        json!({
                            "sessionId": ev.session_id,
                            "update": {
                                "sessionUpdate": "agent_message_chunk",
                                "content": { "type": "text", "text": canonical_text },
                            }
                        }),
                    );
                }
            }
            return None;
        }
    }

    if let Some((call_id, tool_name, raw_input)) = extract_tool_use_details(ev) {
        open_calls.insert(
            call_id.clone(),
            OpenToolCall {
                call_id,
                tool_name,
                is_mcp: ev.event_type == "agent.mcp_tool_use",
                raw_input,
            },
        );
    }

    if matches!(
        ev.event_type.as_str(),
        "agent.tool_result"
            | "agent.mcp_tool_result"
            | "user.custom_tool_result"
            | "user.mcp_tool_result"
    ) {
        let cid = ev
            .payload
            .get("call_id")
            .and_then(Value::as_str)
            .unwrap_or(&ev.event_id)
            .to_string();
        open_calls.remove(&cid);
        if !completed_calls.insert(cid) {
            return None;
        }
    }

    for update_params in openma_event_to_acp_updates(ev, false) {
        state.send_notification("session/update", update_params);
    }

    match ev.event_type.as_str() {
        "session.status_idle" => {
            if ev.payload.get("stop_reason").and_then(Value::as_str) == Some("interrupted") {
                Some("cancelled")
            } else {
                Some("end_turn")
            }
        }
        "session.error" => Some("end_turn"),
        _ => None,
    }
}

async fn send_cancel_interrupt(client: &OpenMaHttpClient, session_id: &str) -> Result<(), ClientError> {
    let _ = client
        .append_events(
            session_id,
            "main",
            vec![json!({
                "type": "user.interrupt",
                "payload": { "reason": "acp_session_cancel" }
            })],
            None,
        )
        .await?;
    Ok(())
}

fn compute_usage_delta(before: &UsageTotals, after: &UsageTotals) -> Option<Value> {
    let input = after.input_tokens.saturating_sub(before.input_tokens);
    let output = after.output_tokens.saturating_sub(before.output_tokens);
    let total = input.saturating_add(output);
    if total == 0 {
        return None;
    }
    Some(json!({
        "totalTokens": total,
        "inputTokens": input,
        "outputTokens": output,
    }))
}

async fn execute_hibernated_tool_via_client(
    state: &BridgeState,
    session_id: &str,
    call: &OpenToolCall,
) -> Value {
    let event_type = if call.is_mcp {
        "user.mcp_tool_result"
    } else {
        "user.custom_tool_result"
    };

    // 1. Check session permission cache or ask ACP client via `session/request_permission`
    let allowed = if state.config.auto_approve {
        true
    } else {
        let cached = state
            .sessions
            .lock()
            .await
            .get(session_id)
            .and_then(|m| m.tool_rules.get(&call.tool_name).copied());
        match cached {
            Some(CachedToolRule::AllowAlways) => true,
            Some(CachedToolRule::RejectAlways) => false,
            None => {
                let req_params = build_permission_request_params(
                    session_id,
                    &call.call_id,
                    &call.tool_name,
                    &call.raw_input,
                );
                match state
                    .send_client_request(
                        "session/request_permission",
                        req_params,
                        Duration::from_secs(300),
                    )
                    .await
                {
                    Ok(resp) => {
                        let decision = PermissionDecision::from_response(&resp);
                        match decision {
                            PermissionDecision::AllowAlways => {
                                if let Some(meta) = state.sessions.lock().await.get_mut(session_id)
                                {
                                    meta.tool_rules
                                        .insert(call.tool_name.clone(), CachedToolRule::AllowAlways);
                                }
                            }
                            PermissionDecision::RejectAlways => {
                                if let Some(meta) = state.sessions.lock().await.get_mut(session_id)
                                {
                                    meta.tool_rules.insert(
                                        call.tool_name.clone(),
                                        CachedToolRule::RejectAlways,
                                    );
                                }
                            }
                            _ => {}
                        }
                        decision.is_allowed()
                    }
                    Err(_) => false,
                }
            }
        }
    };

    if !allowed {
        return json!({
            "type": event_type,
            "payload": {
                "call_id": call.call_id,
                "output": {
                    "error": "permission_denied",
                    "denied_by_user": true,
                }
            }
        });
    }

    // 2. Dispatch tool via ACP Client capabilities (`fs/read_text_file`, `fs/write_text_file`, `terminal/*`)
    let caps = state.client_caps.read().await.clone();
    let cwd = state
        .sessions
        .lock()
        .await
        .get(session_id)
        .map(|m| m.cwd.clone())
        .unwrap_or_else(|| state.config.default_cwd.clone());

    let output = match call.tool_name.as_str() {
        "read_file" if caps.fs_read_text_file => {
            let raw_path = call
                .raw_input
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("");
            let resolved = resolve_path_against_cwd(&cwd, raw_path);
            let mut req = json!({
                "sessionId": session_id,
                "path": resolved.to_string_lossy(),
            });
            if let Some(line) = call.raw_input.get("line").and_then(Value::as_u64) {
                req["line"] = json!(line);
            }
            if let Some(limit) = call.raw_input.get("limit").and_then(Value::as_u64) {
                req["limit"] = json!(limit);
            }
            match state
                .send_client_request("fs/read_text_file", req, Duration::from_secs(30))
                .await
            {
                Ok(res) => json!({
                    "path": raw_path,
                    "content": res.get("content").and_then(Value::as_str).unwrap_or(""),
                }),
                Err(err) => json!({ "error": err }),
            }
        }
        "write_file" if caps.fs_write_text_file => {
            let raw_path = call
                .raw_input
                .get("path")
                .and_then(Value::as_str)
                .unwrap_or("");
            let content = call
                .raw_input
                .get("content")
                .and_then(Value::as_str)
                .unwrap_or("");
            let resolved = resolve_path_against_cwd(&cwd, raw_path);
            match state
                .send_client_request(
                    "fs/write_text_file",
                    json!({
                        "sessionId": session_id,
                        "path": resolved.to_string_lossy(),
                        "content": content,
                    }),
                    Duration::from_secs(60),
                )
                .await
            {
                Ok(_) => json!({ "path": raw_path, "written_bytes": content.len() }),
                Err(err) => json!({ "error": err }),
            }
        }
        "bash" | "shell" | "list_dir" if caps.terminal => {
            let cmd_str = if call.tool_name == "list_dir" {
                let p = call
                    .raw_input
                    .get("path")
                    .and_then(Value::as_str)
                    .unwrap_or(".");
                format!("ls -la {}", shell_escape_posix(p))
            } else {
                call.raw_input
                    .get("command")
                    .or_else(|| call.raw_input.get("cmd"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string()
            };
            run_client_terminal(state, session_id, &cwd, &cmd_str).await
        }
        other => json!({
            "error": format!(
                "tool `{other}` requires external actuator execution or ACP client capability (fs/terminal)"
            ),
            "approved": true,
        }),
    };

    json!({
        "type": event_type,
        "payload": {
            "call_id": call.call_id,
            "output": output,
        }
    })
}

async fn run_client_terminal(
    state: &BridgeState,
    session_id: &str,
    cwd: &str,
    command: &str,
) -> Value {
    let created = match state
        .send_client_request(
            "terminal/create",
            json!({
                "sessionId": session_id,
                "command": "sh",
                "args": ["-lc", command],
                "cwd": cwd,
            }),
            Duration::from_secs(60),
        )
        .await
    {
        Ok(v) => v,
        Err(err) => return json!({ "error": err }),
    };

    let Some(term_id) = created
        .get("terminalId")
        .or_else(|| created.get("terminal_id"))
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        return json!({ "error": "client terminal/create did not return terminalId" });
    };

    let exit_res = state
        .send_client_request(
            "terminal/wait_for_exit",
            json!({
                "sessionId": session_id,
                "terminalId": term_id,
            }),
            Duration::from_secs(120),
        )
        .await;

    let out_res = state
        .send_client_request(
            "terminal/output",
            json!({
                "sessionId": session_id,
                "terminalId": term_id,
            }),
            Duration::from_secs(15),
        )
        .await;

    let _ = state
        .send_client_request(
            "terminal/release",
            json!({
                "sessionId": session_id,
                "terminalId": term_id,
            }),
            Duration::from_secs(10),
        )
        .await;

    let exit_code = exit_res
        .ok()
        .and_then(|v| v.get("exitCode").or_else(|| v.get("exit_code")).and_then(Value::as_i64))
        .unwrap_or(0);
    let stdout = out_res
        .ok()
        .and_then(|v| v.get("output").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_default();

    json!({
        "exit_code": exit_code,
        "stdout": stdout,
    })
}

fn resolve_path_against_cwd(cwd: &str, raw_path: &str) -> PathBuf {
    let p = Path::new(raw_path);
    if p.is_absolute() {
        p.to_path_buf()
    } else {
        Path::new(cwd).join(p)
    }
}

fn shell_escape_posix(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}
