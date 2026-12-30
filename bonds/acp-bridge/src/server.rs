//! Bidirectional JSON-RPC 2.0 NDJSON stdio server implementing Agent Client Protocol (ACP v1).
//!
//! Formally driven by `spec/protocols/bonds/acp_session_bridge.ilvm` (`INV-S28` / `INV-L28`) via
//! `crate::generated::acp_session_bridge_v1_tokio::drive_tokio`:
//! - Strict `Uninitialized -> Initialized -> SessionBound -> Closed` protocol ordering.
//! - Single active `session/prompt` per session (`active_prompts <= 1`) preventing cancel/watermark clobber.
//! - Sticky `watch::Sender<bool>` cancellation latch + synchronous RAII `PendingOutboundGuard` eliminating
//!   lost `session/cancel` notifications and `pending_outbound` / `terminal/*` leaks across `tokio::select!`.
//! - Permission-gated at-most-once client `fs/*` / `terminal/*` execution + receipt-only `WakeNeedsRetry`
//!   loop reusing a stable per-call `idempotency-key` so transient wake errors never re-prompt or re-run tools.

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use openma_core::protocol::{SessionEventRecord, SessionWatermarkVector};
use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Mutex, RwLock, mpsc, oneshot, watch};

use crate::client::{AppendEventsOut, ClientError, OpenMaHttpClient, SseWireItem, UsageTotals};
use crate::generated::acp_session_bridge_v1::{
    self as asb, AcpSessionBridge, BridgePhase, Effect, EffectOutcome, Input, OnViolation,
    OpaqueTypes, PermissionVerdict,
};
use crate::generated::acp_session_bridge_v1_tokio::{AcpSessionBridgeAsyncPort, drive_tokio};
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
struct AcpOpaques;

#[derive(Debug, Clone, PartialEq, Eq)]
struct PromptReceiptData {
    prompt_seq: u64,
    turn_seq: u64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ToolOutcomeData {
    call_id: String,
    event_type: &'static str,
    output: Value,
}

impl OpaqueTypes for AcpOpaques {
    type PromptReceipt = PromptReceiptData;
    type ToolOutcome = ToolOutcomeData;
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

struct SessionSlot {
    fsm: Mutex<asb::Machine<AcpOpaques>>,
    meta: Mutex<SessionMeta>,
    cancel_tx: watch::Sender<bool>,
}

impl SessionSlot {
    fn new(meta: SessionMeta) -> Self {
        let (cancel_tx, _) = watch::channel(false);
        Self {
            fsm: Mutex::new(asb::Machine::with_opaques()),
            meta: Mutex::new(meta),
            cancel_tx,
        }
    }

    fn trigger_cancel(&self) {
        self.cancel_tx.send_replace(true);
    }
}

type PendingOutboundMap = Arc<StdMutex<BTreeMap<String, oneshot::Sender<Result<Value, Value>>>>>;
type NewSessionBindResult = Result<(String, String, String), ClientError>;
type LoadSessionBindResult =
    Result<(String, SessionWatermarkVector, Vec<SessionEventRecord>), ClientError>;

/// Cancel-safe synchronous RAII guard ensuring aborted outbound Agent->Client requests
/// (`session/request_permission`, `fs/*`, `terminal/*`) never leak entries in `pending_outbound`.
struct PendingOutboundGuard {
    pending: PendingOutboundMap,
    id_key: String,
    armed: bool,
}

impl PendingOutboundGuard {
    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PendingOutboundGuard {
    fn drop(&mut self) {
        if self.armed
            && let Ok(mut map) = self.pending.lock() {
                map.remove(&self.id_key);
            }
    }
}

/// Cancel-safe RAII guard that best-effort releases a client terminal if a prompt is
/// cancelled mid-`terminal/wait_for_exit` or mid-`terminal/output`.
struct TerminalReleaseGuard {
    state: Arc<BridgeState>,
    session_id: String,
    term_id: String,
    released: bool,
}

impl TerminalReleaseGuard {
    fn mark_released(&mut self) {
        self.released = true;
    }
}

impl Drop for TerminalReleaseGuard {
    fn drop(&mut self) {
        if !self.released {
            let state = Arc::clone(&self.state);
            let session_id = self.session_id.clone();
            let term_id = self.term_id.clone();
            tokio::spawn(async move {
                let _ = state
                    .send_client_request(
                        "terminal/release",
                        json!({
                            "sessionId": session_id,
                            "terminalId": term_id,
                        }),
                        Duration::from_secs(5),
                    )
                    .await;
            });
        }
    }
}

struct BridgeState {
    config: AcpBridgeConfig,
    conn_fsm: Mutex<asb::Machine<AcpOpaques>>,
    client: RwLock<OpenMaHttpClient>,
    client_caps: RwLock<ClientCapabilitiesState>,
    default_provider: RwLock<String>,
    default_model: RwLock<String>,
    available_models: RwLock<Vec<(String, String)>>,
    sessions: Mutex<BTreeMap<String, Arc<SessionSlot>>>,
    out_tx: mpsc::UnboundedSender<Value>,
    pending_outbound: PendingOutboundMap,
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
            conn_fsm: Mutex::new(asb::Machine::with_opaques()),
            client: RwLock::new(client),
            client_caps: RwLock::new(ClientCapabilitiesState::default()),
            default_provider: RwLock::new(init_provider),
            default_model: RwLock::new(init_model),
            available_models: RwLock::new(Vec::new()),
            sessions: Mutex::new(BTreeMap::new()),
            out_tx,
            pending_outbound: Arc::new(StdMutex::new(BTreeMap::new())),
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

    async fn require_initialized(&self) -> Result<(), &'static str> {
        let conn = self.conn_fsm.lock().await;
        if conn.state.phase == BridgePhase::Closed {
            return Err("ACP bridge is closed");
        }
        if !conn.state.initialized {
            return Err("ACP bridge not initialized; call `initialize` first");
        }
        Ok(())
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
            let mut pending = self
                .pending_outbound
                .lock()
                .expect("pending_outbound mutex poisoned");
            pending.insert(id_key.clone(), tx);
        }
        let mut guard = PendingOutboundGuard {
            pending: Arc::clone(&self.pending_outbound),
            id_key: id_key.clone(),
            armed: true,
        };
        self.send_frame(jsonrpc_request(json!(id_key.clone()), method, params));
        let res = match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(Ok(result))) => {
                guard.disarm();
                Ok(result)
            }
            Ok(Ok(Err(err))) => {
                guard.disarm();
                Err(err
                    .get("message")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| err.to_string()))
            }
            Ok(Err(_)) => {
                guard.disarm();
                Err(format!("client disconnected before answering `{method}`"))
            }
            Err(_) => Err(format!("client request `{method}` timed out")),
        };
        drop(guard);
        res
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

    async fn default_session_meta(&self) -> SessionMeta {
        SessionMeta {
            cwd: self.config.default_cwd.clone(),
            provider: self.default_provider.read().await.clone(),
            model: self.default_model.read().await.clone(),
            wm: SessionWatermarkVector::default(),
            tool_rules: BTreeMap::new(),
        }
    }

    /// Ensures a `SessionSlot` exists and has transitioned through `Uninitialized -> Initialized -> SessionBound`.
    async fn get_or_bind_session_slot(&self, session_id: &str) -> Result<Arc<SessionSlot>, &'static str> {
        self.require_initialized().await?;
        {
            let sessions = self.sessions.lock().await;
            if let Some(existing) = sessions.get(session_id) {
                return Ok(Arc::clone(existing));
            }
        }
        let meta = self.default_session_meta().await;
        let slot = Arc::new(SessionSlot::new(meta));
        {
            let mut fsm = slot.fsm.lock().await;
            let noop = NoopInitBindPort;
            let _ = drive_tokio(
                &mut fsm,
                Input::StartInitializeBridge,
                &noop,
                4,
                OnViolation::FailFast,
            )
            .await?;
            let _ = drive_tokio(
                &mut fsm,
                Input::StartBindSessionSlot,
                &noop,
                4,
                OnViolation::FailFast,
            )
            .await?;
        }
        let mut sessions = self.sessions.lock().await;
        Ok(Arc::clone(
            sessions
                .entry(session_id.to_string())
                .or_insert_with(|| slot),
        ))
    }
}

/// Thin ILVM port for connection `initialize` handshake.
struct InitHandshakePort<'a> {
    state: &'a BridgeState,
    caps: ClientCapabilitiesState,
}

impl AcpSessionBridgeAsyncPort<AcpOpaques> for InitHandshakePort<'_> {
    async fn execute<'a>(
        &'a self,
        effect: Effect<AcpOpaques>,
        _state: &'a AcpSessionBridge<AcpOpaques>,
    ) -> EffectOutcome<AcpOpaques> {
        match effect {
            Effect::InitHandshake => {
                *self.state.client_caps.write().await = self.caps.clone();
                self.state.discover_backend_defaults().await;
                EffectOutcome::InitHandshakeOk(true)
            }
            _ => EffectOutcome::Rejected,
        }
    }
}

/// Thin ILVM port for already-initialized session slots binding without extra I/O.
struct NoopInitBindPort;

impl AcpSessionBridgeAsyncPort<AcpOpaques> for NoopInitBindPort {
    async fn execute<'a>(
        &'a self,
        effect: Effect<AcpOpaques>,
        _state: &'a AcpSessionBridge<AcpOpaques>,
    ) -> EffectOutcome<AcpOpaques> {
        match effect {
            Effect::InitHandshake => EffectOutcome::InitHandshakeOk(true),
            Effect::BindSession => EffectOutcome::BindSessionOk(true),
            _ => EffectOutcome::Rejected,
        }
    }
}

/// Thin ILVM port for `session/new` (`BindSession` creates the kernel session).
struct NewSessionBindPort<'a> {
    state: &'a BridgeState,
    cwd: String,
    mcp_servers: Vec<Value>,
    result: Mutex<Option<NewSessionBindResult>>,
}

impl AcpSessionBridgeAsyncPort<AcpOpaques> for NewSessionBindPort<'_> {
    async fn execute<'a>(
        &'a self,
        effect: Effect<AcpOpaques>,
        _state: &'a AcpSessionBridge<AcpOpaques>,
    ) -> EffectOutcome<AcpOpaques> {
        match effect {
            Effect::InitHandshake => EffectOutcome::InitHandshakeOk(true),
            Effect::BindSession => {
                let (agent_id, provider, model) =
                    match self.state.resolve_or_create_agent(None, None).await {
                        Ok(v) => v,
                        Err(err) => {
                            *self.result.lock().await = Some(Err(err));
                            return EffectOutcome::Rejected;
                        }
                    };
                let mut cfg = serde_json::Map::new();
                cfg.insert("cwd".to_string(), json!(self.cwd.clone()));
                if !self.mcp_servers.is_empty() {
                    cfg.insert(
                        "mcp_servers".to_string(),
                        Value::Array(self.mcp_servers.clone()),
                    );
                }
                let client = self.state.http_client().await;
                match client.create_session(&agent_id, Value::Object(cfg)).await {
                    Ok(session) => {
                        *self.result.lock().await = Some(Ok((session.session_id, provider, model)));
                        EffectOutcome::BindSessionOk(true)
                    }
                    Err(err) => {
                        *self.result.lock().await = Some(Err(err));
                        EffectOutcome::Rejected
                    }
                }
            }
            _ => EffectOutcome::Rejected,
        }
    }
}

/// Thin ILVM port for `session/load` and `session/resume`.
struct LoadSessionBindPort<'a> {
    state: &'a BridgeState,
    session_id: String,
    cwd_override: Option<String>,
    result: Mutex<Option<LoadSessionBindResult>>,
}

impl AcpSessionBridgeAsyncPort<AcpOpaques> for LoadSessionBindPort<'_> {
    async fn execute<'a>(
        &'a self,
        effect: Effect<AcpOpaques>,
        _state: &'a AcpSessionBridge<AcpOpaques>,
    ) -> EffectOutcome<AcpOpaques> {
        match effect {
            Effect::InitHandshake => EffectOutcome::InitHandshakeOk(true),
            Effect::BindSession => {
                let client = self.state.http_client().await;
                let rec = match client.get_session(&self.session_id).await {
                    Ok(r) => r,
                    Err(err) => {
                        *self.result.lock().await = Some(Err(err));
                        return EffectOutcome::Rejected;
                    }
                };
                let cwd = self
                    .cwd_override
                    .as_deref()
                    .or_else(|| rec.config.get("cwd").and_then(Value::as_str))
                    .unwrap_or(&self.state.config.default_cwd)
                    .to_string();

                let mut wm = SessionWatermarkVector::default();
                let mut page_token: Option<String> = None;
                let mut seen_events: Vec<SessionEventRecord> = Vec::new();
                for _ in 0..100 {
                    let page = match client
                        .list_events_page(&self.session_id, page_token.as_deref(), 500)
                        .await
                    {
                        Ok(p) => p,
                        Err(err) => {
                            *self.result.lock().await = Some(Err(err));
                            return EffectOutcome::Rejected;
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
                *self.result.lock().await = Some(Ok((cwd, wm, seen_events)));
                EffectOutcome::BindSessionOk(true)
            }
            _ => EffectOutcome::Rejected,
        }
    }
}

/// Thin ILVM port driving an active `session/prompt` turn's side effects:
/// - `SubmitPromptEvent`: opens SSE before posting `user.message` with an idempotency key.
/// - `RequestClientPermission`: races sticky cancel against `session/request_permission` (or cached rules).
/// - `ExecuteClientTool`: races sticky cancel against client `fs/*` / `terminal/*` AT MOST ONCE.
/// - `AppendToolResultWake`: posts `user.{custom,mcp}_tool_result` with a FIXED per-call `wake_idem_key`.
/// - `AppendCancelInterrupt`: posts `user.interrupt` with a deterministic per-turn `cancel_idem_key`.
struct AcpTurnPort {
    state: Arc<BridgeState>,
    slot: Arc<SessionSlot>,
    client: OpenMaHttpClient,
    session_id: String,
    prompt_text: String,
    turn_seq: u64,
    pre_page: String,
    cancel_rx: Mutex<watch::Receiver<bool>>,
    // Outputs captured for caller orchestration
    opened_sse: Mutex<Option<mpsc::Receiver<SseWireItem>>>,
    last_client_error: Mutex<Option<ClientError>>,
    // Current hibernated tool context (fixed across WakeNeedsRetry)
    active_call: Mutex<Option<OpenToolCall>>,
    active_wake_idem: Mutex<Option<String>>,
    last_wake_output: Mutex<Option<AppendEventsOut>>,
}

impl AcpTurnPort {
    async fn set_hibernated_call(&self, call: OpenToolCall, wake_idem: String) {
        *self.active_call.lock().await = Some(call);
        *self.active_wake_idem.lock().await = Some(wake_idem);
        *self.last_wake_output.lock().await = None;
    }

    async fn is_cancelled(&self) -> bool {
        *self.cancel_rx.lock().await.borrow()
    }
}

async fn wait_cancelled(rx: &mut watch::Receiver<bool>) {
    if *rx.borrow() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
}

impl AcpSessionBridgeAsyncPort<AcpOpaques> for AcpTurnPort {
    async fn execute<'a>(
        &'a self,
        effect: Effect<AcpOpaques>,
        _state: &'a AcpSessionBridge<AcpOpaques>,
    ) -> EffectOutcome<AcpOpaques> {
        match effect {
            Effect::SubmitPromptEvent => {
                // Open SSE stream BEFORE posting user.message on long-lived hosts so zero live events are missed.
                let sse_rx = self
                    .client
                    .open_events_sse(&self.session_id, Some(&self.pre_page), true)
                    .await
                    .ok();
                *self.opened_sse.lock().await = sse_rx;

                let idem_key = format!("acp-{}-{}", self.session_id, self.turn_seq);
                match self
                    .client
                    .append_events(
                        &self.session_id,
                        "main",
                        vec![json!({
                            "type": "user.message",
                            "payload": { "text": self.prompt_text }
                        })],
                        Some(&idem_key),
                    )
                    .await
                {
                    Ok(appended) => {
                        let prompt_seq = appended
                            .events
                            .iter()
                            .map(|e| e.thread_seq)
                            .max()
                            .unwrap_or(appended.head.applied_seq);
                        EffectOutcome::SubmitPromptEventOk(PromptReceiptData {
                            prompt_seq,
                            turn_seq: self.turn_seq,
                        })
                    }
                    Err(err) => {
                        *self.last_client_error.lock().await = Some(err);
                        EffectOutcome::Rejected
                    }
                }
            }
            Effect::RequestClientPermission => {
                let Some(call) = self.active_call.lock().await.clone() else {
                    return EffectOutcome::Rejected;
                };
                if self.is_cancelled().await {
                    return EffectOutcome::RequestClientPermissionOk(PermissionVerdict::Cancelled);
                }
                if self.state.config.auto_approve {
                    return EffectOutcome::RequestClientPermissionOk(PermissionVerdict::Allow);
                }
                let cached = self
                    .slot
                    .meta
                    .lock()
                    .await
                    .tool_rules
                    .get(&call.tool_name)
                    .copied();
                match cached {
                    Some(CachedToolRule::AllowAlways) => {
                        return EffectOutcome::RequestClientPermissionOk(PermissionVerdict::Allow);
                    }
                    Some(CachedToolRule::RejectAlways) => {
                        return EffectOutcome::RequestClientPermissionOk(PermissionVerdict::Deny);
                    }
                    None => {}
                }

                let req_params = build_permission_request_params(
                    &self.session_id,
                    &call.call_id,
                    &call.tool_name,
                    &call.raw_input,
                );
                let mut rx = self.cancel_rx.lock().await.clone();
                let verdict_res = tokio::select! {
                    biased;
                    _ = wait_cancelled(&mut rx) => None,
                    res = self.state.send_client_request(
                        "session/request_permission",
                        req_params,
                        Duration::from_secs(300),
                    ) => Some(res),
                };
                match verdict_res {
                    None => EffectOutcome::RequestClientPermissionOk(PermissionVerdict::Cancelled),
                    Some(Ok(resp)) => {
                        let decision = PermissionDecision::from_response(&resp);
                        match decision {
                            PermissionDecision::AllowAlways => {
                                self.slot
                                    .meta
                                    .lock()
                                    .await
                                    .tool_rules
                                    .insert(call.tool_name.clone(), CachedToolRule::AllowAlways);
                            }
                            PermissionDecision::RejectAlways => {
                                self.slot
                                    .meta
                                    .lock()
                                    .await
                                    .tool_rules
                                    .insert(call.tool_name.clone(), CachedToolRule::RejectAlways);
                            }
                            _ => {}
                        }
                        if decision.is_allowed() {
                            EffectOutcome::RequestClientPermissionOk(PermissionVerdict::Allow)
                        } else {
                            EffectOutcome::RequestClientPermissionOk(PermissionVerdict::Deny)
                        }
                    }
                    Some(Err(_)) => EffectOutcome::Rejected,
                }
            }
            Effect::ExecuteClientTool => {
                let Some(call) = self.active_call.lock().await.clone() else {
                    return EffectOutcome::Rejected;
                };
                let mut rx = self.cancel_rx.lock().await.clone();
                let exec_res = tokio::select! {
                    biased;
                    _ = wait_cancelled(&mut rx) => None,
                    out = execute_approved_client_tool(&self.state, &self.slot, &self.session_id, &call) => Some(out),
                };
                match exec_res {
                    None => EffectOutcome::Ambiguous,
                    Some(Ok(outcome)) => EffectOutcome::ExecuteClientToolOk(outcome),
                    Some(Err(_)) => EffectOutcome::Ambiguous,
                }
            }
            Effect::AppendToolResultWake {
                outcome,
                is_ambiguous,
            } => {
                let Some(call) = self.active_call.lock().await.clone() else {
                    return EffectOutcome::Rejected;
                };
                let wake_idem = self
                    .active_wake_idem
                    .lock()
                    .await
                    .clone()
                    .unwrap_or_else(|| format!("acp-wake-{}-{}-{}", self.session_id, self.turn_seq, call.call_id));
                let event_type = if call.is_mcp {
                    "user.mcp_tool_result"
                } else {
                    "user.custom_tool_result"
                };
                let event_val = match outcome {
                    Some(out) => json!({
                        "type": out.event_type,
                        "payload": {
                            "call_id": out.call_id,
                            "output": out.output,
                        }
                    }),
                    None if is_ambiguous => json!({
                        "type": event_type,
                        "payload": {
                            "call_id": call.call_id,
                            "status": "ambiguous",
                            "output": {
                                "error": "client_tool_execution_ambiguous",
                                "ambiguous": true,
                            }
                        }
                    }),
                    None => json!({
                        "type": event_type,
                        "payload": {
                            "call_id": call.call_id,
                            "output": {
                                "error": "permission_denied",
                                "denied_by_user": true,
                            }
                        }
                    }),
                };

                let mut rx = self.cancel_rx.lock().await.clone();
                let res = tokio::select! {
                    biased;
                    _ = wait_cancelled(&mut rx) => None,
                    out = self.client.append_events(
                        &self.session_id,
                        "main",
                        vec![event_val],
                        Some(&wake_idem),
                    ) => Some(out),
                };
                match res {
                    None => EffectOutcome::Ambiguous,
                    Some(Ok(wake_out)) => {
                        *self.last_wake_output.lock().await = Some(wake_out);
                        EffectOutcome::AppendToolResultWakeOk(true)
                    }
                    Some(Err(ClientError::Transport(_))) => EffectOutcome::Ambiguous,
                    Some(Err(_)) => EffectOutcome::Rejected,
                }
            }
            Effect::AppendCancelInterrupt => {
                let cancel_idem = format!("acp-cancel-{}-{}", self.session_id, self.turn_seq);
                match self
                    .client
                    .append_events(
                        &self.session_id,
                        "main",
                        vec![json!({
                            "type": "user.interrupt",
                            "payload": { "reason": "acp_session_cancel" }
                        })],
                        Some(&cancel_idem),
                    )
                    .await
                {
                    Ok(_) => EffectOutcome::AppendCancelInterruptOk(true),
                    Err(ClientError::Transport(_)) => EffectOutcome::Ambiguous,
                    Err(_) => EffectOutcome::Rejected,
                }
            }
            _ => EffectOutcome::Rejected,
        }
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
                let waiter = state
                    .pending_outbound
                    .lock()
                    .expect("pending_outbound mutex poisoned")
                    .remove(&key);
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

    // Absorbing close (`INV_ACP_CLOSED_ABSORBING`): trigger sticky cancel on every active session
    // and transition `conn_fsm` cleanly to `Closed` (`closed_rank = 1`).
    {
        let sessions: Vec<Arc<SessionSlot>> = state.sessions.lock().await.values().cloned().collect();
        for slot in sessions {
            slot.trigger_cancel();
            if let Ok(mut fsm) = slot.fsm.try_lock()
                && fsm.state.phase != BridgePhase::Closed
            {
                let _ = drive_tokio(
                    &mut fsm,
                    Input::StartCloseBridge,
                    &NoopInitBindPort,
                    2,
                    OnViolation::FailFast,
                )
                .await;
            }
        }
        let mut conn = state.conn_fsm.lock().await;
        if conn.state.phase != BridgePhase::Closed {
            let _ = drive_tokio(
                &mut conn,
                Input::StartCloseBridge,
                &NoopInitBindPort,
                2,
                OnViolation::FailFast,
            )
            .await;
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
                let maybe_slot = state.sessions.lock().await.get(sid).cloned();
                if let Some(slot) = maybe_slot {
                    // Non-blocking sticky cancel latch: never stalls the reader task and never drops!
                    slot.trigger_cancel();
                }
            }
        }
        "$/cancel_request" => {
            let slots: Vec<Arc<SessionSlot>> = state.sessions.lock().await.values().cloned().collect();
            for slot in slots {
                slot.trigger_cancel();
            }
        }
        _ => {}
    }
}

async fn handle_request(state: Arc<BridgeState>, id: Value, method: &str, params: Value) {
    match method {
        "initialize" => handle_initialize(state, id, params).await,
        "authenticate" => {
            {
                let conn = state.conn_fsm.lock().await;
                if conn.state.phase == BridgePhase::Closed {
                    state.send_frame(jsonrpc_error(
                        id,
                        ERR_INVALID_REQUEST,
                        "ACP bridge is closed",
                        None,
                    ));
                    return;
                }
            }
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

async fn handle_initialize(state: Arc<BridgeState>, id: Value, params: Value) {
    let caps = ClientCapabilitiesState::from_initialize_params(&params);
    let mut conn = state.conn_fsm.lock().await;
    if conn.state.phase == BridgePhase::Closed {
        state.send_frame(jsonrpc_error(
            id,
            ERR_INVALID_REQUEST,
            "ACP bridge is closed",
            None,
        ));
        return;
    }
    if conn.state.initialized {
        state.send_frame(jsonrpc_error(
            id,
            ERR_INVALID_REQUEST,
            "ACP bridge is already initialized",
            None,
        ));
        return;
    }
    let port = InitHandshakePort {
        state: &state,
        caps,
    };
    match drive_tokio(
        &mut conn,
        Input::StartInitializeBridge,
        &port,
        4,
        OnViolation::FailFast,
    )
    .await
    {
        Ok(out) if matches!(out.finished, Some(Ok(()))) => {
            drop(conn);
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
        Ok(out) => {
            let reason = match out.finished {
                Some(Err(e)) => e,
                _ => "initialize did not settle",
            };
            state.send_frame(jsonrpc_error(id, ERR_INTERNAL, reason, None));
        }
        Err(err) => {
            state.send_frame(jsonrpc_error(id, ERR_INVALID_REQUEST, err, None));
        }
    }
}

async fn handle_session_new(state: Arc<BridgeState>, id: Value, params: Value) {
    if let Err(msg) = state.require_initialized().await {
        state.send_frame(jsonrpc_error(id, ERR_INVALID_REQUEST, msg, None));
        return;
    }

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

    let bind_port = NewSessionBindPort {
        state: &state,
        cwd: cwd.clone(),
        mcp_servers,
        result: Mutex::new(None),
    };
    let mut slot_fsm = asb::Machine::<AcpOpaques>::with_opaques();
    if let Err(err) = drive_tokio(
        &mut slot_fsm,
        Input::StartInitializeBridge,
        &bind_port,
        4,
        OnViolation::FailFast,
    )
    .await
    {
        state.send_frame(jsonrpc_error(id, ERR_INTERNAL, err, None));
        return;
    }
    let bind_drive = drive_tokio(
        &mut slot_fsm,
        Input::StartBindSessionSlot,
        &bind_port,
        4,
        OnViolation::FailFast,
    )
    .await;
    let outcome = bind_port.result.lock().await.take();
    let (session_id, provider, model) = match (bind_drive, outcome) {
        (Ok(out), Some(Ok(triple))) if matches!(out.finished, Some(Ok(()))) => triple,
        (_, Some(Err(err))) => {
            state.send_frame(map_client_err(id, err));
            return;
        }
        (Err(err), _) => {
            state.send_frame(jsonrpc_error(id, ERR_INTERNAL, err, None));
            return;
        }
        _ => {
            state.send_frame(jsonrpc_error(
                id,
                ERR_INTERNAL,
                "session/new failed to bind session slot",
                None,
            ));
            return;
        }
    };

    let (cancel_tx, _) = watch::channel(false);
    let slot = Arc::new(SessionSlot {
        fsm: Mutex::new(slot_fsm),
        meta: Mutex::new(SessionMeta {
            cwd,
            provider: provider.clone(),
            model: model.clone(),
            wm: SessionWatermarkVector::default(),
            tool_rules: BTreeMap::new(),
        }),
        cancel_tx,
    });
    state
        .sessions
        .lock()
        .await
        .insert(session_id.clone(), slot);

    let config_options = state.config_options_for(&provider, &model).await;
    state.send_frame(jsonrpc_result(
        id,
        json!({
            "sessionId": session_id,
            "configOptions": config_options,
        }),
    ));
}

async fn handle_session_list(state: Arc<BridgeState>, id: Value, params: Value) {
    if let Err(msg) = state.require_initialized().await {
        state.send_frame(jsonrpc_error(id, ERR_INVALID_REQUEST, msg, None));
        return;
    }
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
    if let Err(msg) = state.require_initialized().await {
        state.send_frame(jsonrpc_error(id, ERR_INVALID_REQUEST, msg, None));
        return;
    }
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

    let cwd_override = params
        .get("cwd")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string);

    let existing_slot = state.sessions.lock().await.get(session_id).cloned();
    let bind_port = LoadSessionBindPort {
        state: &state,
        session_id: session_id.to_string(),
        cwd_override,
        result: Mutex::new(None),
    };

    let new_slot_fsm = if let Some(ref slot) = existing_slot {
        let Ok(mut fsm) = slot.fsm.try_lock() else {
            state.send_frame(jsonrpc_error(
                id,
                ERR_INVALID_REQUEST,
                "cannot load session while a prompt is active",
                None,
            ));
            return;
        };
        if fsm.state.active_prompts != 0 || fsm.state.phase == BridgePhase::Closed {
            state.send_frame(jsonrpc_error(
                id,
                ERR_INVALID_REQUEST,
                "cannot load session while a prompt is active or bridge is closed",
                None,
            ));
            return;
        }
        let res = drive_tokio(
            &mut fsm,
            Input::StartBindSessionSlot,
            &bind_port,
            4,
            OnViolation::FailFast,
        )
        .await;
        if let Err(err) = res {
            state.send_frame(jsonrpc_error(id, ERR_INVALID_REQUEST, err, None));
            return;
        }
        None
    } else {
        let mut slot_fsm = asb::Machine::<AcpOpaques>::with_opaques();
        if let Err(err) = drive_tokio(
            &mut slot_fsm,
            Input::StartInitializeBridge,
            &bind_port,
            4,
            OnViolation::FailFast,
        )
        .await
        {
            state.send_frame(jsonrpc_error(id, ERR_INTERNAL, err, None));
            return;
        }
        if let Err(err) = drive_tokio(
            &mut slot_fsm,
            Input::StartBindSessionSlot,
            &bind_port,
            4,
            OnViolation::FailFast,
        )
        .await
        {
            state.send_frame(jsonrpc_error(id, ERR_INTERNAL, err, None));
            return;
        }
        Some(slot_fsm)
    };

    let (cwd, wm, seen_events) = match bind_port.result.lock().await.take() {
        Some(Ok(v)) => v,
        Some(Err(err)) => {
            state.send_frame(map_client_err(id, err));
            return;
        }
        None => {
            state.send_frame(jsonrpc_error(
                id,
                ERR_INTERNAL,
                "session/load failed to bind session",
                None,
            ));
            return;
        }
    };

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
    if let Some(slot) = existing_slot {
        let mut meta = slot.meta.lock().await;
        meta.cwd = cwd;
        meta.provider = provider.clone();
        meta.model = model.clone();
        meta.wm = wm;
        meta.tool_rules.clear();
    } else if let Some(slot_fsm) = new_slot_fsm {
        let (cancel_tx, _) = watch::channel(false);
        let slot = Arc::new(SessionSlot {
            fsm: Mutex::new(slot_fsm),
            meta: Mutex::new(SessionMeta {
                cwd,
                provider: provider.clone(),
                model: model.clone(),
                wm,
                tool_rules: BTreeMap::new(),
            }),
            cancel_tx,
        });
        state
            .sessions
            .lock()
            .await
            .insert(session_id.to_string(), slot);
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
    if let Err(msg) = state.require_initialized().await {
        state.send_frame(jsonrpc_error(id, ERR_INVALID_REQUEST, msg, None));
        return;
    }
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
        let maybe_slot = state.sessions.lock().await.get(session_id).cloned();
        if let Some(slot) = maybe_slot {
            let mut meta = slot.meta.lock().await;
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

    let maybe_slot = state.sessions.lock().await.get(session_id).cloned();
    let (provider, model) = if let Some(slot) = maybe_slot {
        let meta = slot.meta.lock().await;
        (meta.provider.clone(), meta.model.clone())
    } else {
        (
            state.default_provider.read().await.clone(),
            state.default_model.read().await.clone(),
        )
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

    let slot = match state.get_or_bind_session_slot(&session_id).await {
        Ok(s) => s,
        Err(msg) => {
            state.send_frame(jsonrpc_error(id, ERR_INVALID_REQUEST, msg, None));
            return;
        }
    };

    let prompt_blocks = params
        .get("prompt")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let prompt_text = extract_acp_prompt_text(&prompt_blocks);
    if prompt_text.trim().is_empty() {
        // Still respect single-active-prompt exclusion before answering empty prompt.
        let Ok(fsm) = slot.fsm.try_lock() else {
            state.send_frame(jsonrpc_error(
                id,
                ERR_INVALID_REQUEST,
                "session already has an active prompt",
                None,
            ));
            return;
        };
        if fsm.state.phase != BridgePhase::SessionBound || fsm.state.active_prompts != 0 {
            state.send_frame(jsonrpc_error(
                id,
                ERR_INVALID_REQUEST,
                "session already has an active prompt",
                None,
            ));
            return;
        }
        state.send_frame(jsonrpc_result(id, json!({ "stopReason": "end_turn" })));
        return;
    }

    match drive_prompt_turn(&state, &slot, &session_id, &prompt_text).await {
        Ok(resp) => state.send_frame(jsonrpc_result(id, resp)),
        Err(PromptTurnError::InvalidRequest(msg)) => {
            state.send_frame(jsonrpc_error(id, ERR_INVALID_REQUEST, msg, None))
        }
        Err(PromptTurnError::Client(err)) => state.send_frame(map_client_err(id, err)),
    }
}

enum PromptTurnError {
    InvalidRequest(&'static str),
    Client(ClientError),
}

async fn cancel_via_ilvm(fsm: &mut asb::Machine<AcpOpaques>, port: &AcpTurnPort) {
    if fsm.state.phase == BridgePhase::Closed || fsm.state.active_prompts == 0 {
        return;
    }
    if !fsm.state.cancel_requested {
        let _ = drive_tokio(
            fsm,
            Input::StartRequestCancel,
            port,
            4,
            OnViolation::FailFast,
        )
        .await;
    }
    if fsm.state.cancel_requested && fsm.state.active_prompts == 1 {
        let _ = drive_tokio(
            fsm,
            Input::StartExecuteCancel,
            port,
            4,
            OnViolation::FailFast,
        )
        .await;
    }
}

async fn drive_prompt_turn(
    state: &Arc<BridgeState>,
    slot: &Arc<SessionSlot>,
    session_id: &str,
    prompt_text: &str,
) -> Result<Value, PromptTurnError> {
    let client = state.http_client().await;
    let usage_before = client
        .get_session_usage(session_id)
        .await
        .unwrap_or_default();

    // 1. Atomic single-active-prompt gate (`INV_ACP_SINGLE_ACTIVE_PROMPT`):
    //    `try_lock` fails immediately if another prompt is inside a blocking FSM step (e.g. permission wait);
    //    checking `phase == SessionBound && active_prompts == 0` fails immediately if another prompt is tailing SSE.
    let mut wm = {
        let mut meta = slot.meta.lock().await;
        if meta.wm.seq_for("main") == 0
            && let Ok(head) = client.read_thread_head(session_id, "main").await
            && head.applied_seq > 0
        {
            let _ = meta.wm.advance("main", head.applied_seq);
        }
        meta.wm.clone()
    };

    let turn_seq = state.next_idem_seq.fetch_add(1, Ordering::Relaxed);
    let pre_page = wm.encode_opaque_page();

    let (prompt_seq, mut sse_rx, port, mut cancel_rx) = {
        let Ok(mut fsm) = slot.fsm.try_lock() else {
            return Err(PromptTurnError::InvalidRequest(
                "session already has an active prompt",
            ));
        };
        if fsm.state.phase == BridgePhase::Closed {
            return Err(PromptTurnError::InvalidRequest("ACP bridge is closed"));
        }
        if fsm.state.phase != BridgePhase::SessionBound || fsm.state.active_prompts != 0 {
            return Err(PromptTurnError::InvalidRequest(
                "session already has an active prompt",
            ));
        }

        // Reset sticky cancel latch strictly inside the single-prompt critical section before StartStartPrompt.
        // MUST use `send_replace` (not `send`) so reset takes effect even when 0 receivers are attached between turns!
        slot.cancel_tx.send_replace(false);
        let cancel_rx = slot.cancel_tx.subscribe();
        let port = AcpTurnPort {
            state: Arc::clone(state),
            slot: Arc::clone(slot),
            client: client.clone(),
            session_id: session_id.to_string(),
            prompt_text: prompt_text.to_string(),
            turn_seq,
            pre_page,
            cancel_rx: Mutex::new(cancel_rx.clone()),
            opened_sse: Mutex::new(None),
            last_client_error: Mutex::new(None),
            active_call: Mutex::new(None),
            active_wake_idem: Mutex::new(None),
            last_wake_output: Mutex::new(None),
        };

        let start_res = drive_tokio(
            &mut fsm,
            Input::StartStartPrompt,
            &port,
            4,
            OnViolation::FailFast,
        )
        .await;
        match start_res {
            Ok(out) if matches!(out.finished, Some(Ok(()))) => {
                let prompt_seq = fsm
                    .state
                    .prompt_receipt
                    .as_ref()
                    .map(|r| r.prompt_seq)
                    .unwrap_or(0);
                let sse_rx = port.opened_sse.lock().await.take();
                (prompt_seq, sse_rx, port, cancel_rx)
            }
            _ => {
                if let Some(err) = port.last_client_error.lock().await.take() {
                    return Err(PromptTurnError::Client(err));
                }
                return Err(PromptTurnError::InvalidRequest(
                    "failed to start ACP prompt turn",
                ));
            }
        }
    };

    let _ = wm.advance("main", prompt_seq);

    let mut open_calls: BTreeMap<String, OpenToolCall> = BTreeMap::new();
    let mut completed_calls: BTreeSet<String> = BTreeSet::new();
    let mut preview_tracker = CmaPreviewTracker::default();
    let mut backoff_ms: u64 = 150;

    let stop_reason: &'static str = 'turn: loop {
        // 0. Check sticky cancel latch at top of every iteration (never lost across async gaps!)
        if *cancel_rx.borrow() {
            let mut fsm = slot.fsm.lock().await;
            cancel_via_ilvm(&mut fsm, &port).await;
            break 'turn "cancelled";
        }

        // 1. Drain any available live SSE events (or await next frame / sticky cancel)
        if let Some(rx) = sse_rx.as_mut() {
            let recv_outcome = tokio::select! {
                biased;
                _ = wait_cancelled(&mut cancel_rx) => {
                    let mut fsm = slot.fsm.lock().await;
                    cancel_via_ilvm(&mut fsm, &port).await;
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
                        let mut fsm = slot.fsm.lock().await;
                        if *cancel_rx.borrow() || reason == "cancelled" {
                            cancel_via_ilvm(&mut fsm, &port).await;
                            break 'turn "cancelled";
                        }
                        let _ = drive_tokio(
                            &mut fsm,
                            Input::StartCompletePromptTurn,
                            &port,
                            4,
                            OnViolation::FailFast,
                        )
                        .await;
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

        if *cancel_rx.borrow() {
            let mut fsm = slot.fsm.lock().await;
            cancel_via_ilvm(&mut fsm, &port).await;
            break 'turn "cancelled";
        }

        // 2. Check authoritative thread head (handles Serverless EOF AND Cold Hibernation!)
        if let Ok(head) = client.read_thread_head(session_id, "main").await {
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
                        let mut fsm = slot.fsm.lock().await;
                        if *cancel_rx.borrow() || reason == "cancelled" {
                            cancel_via_ilvm(&mut fsm, &port).await;
                            break 'turn "cancelled";
                        }
                        let _ = drive_tokio(
                            &mut fsm,
                            Input::StartCompletePromptTurn,
                            &port,
                            4,
                            OnViolation::FailFast,
                        )
                        .await;
                        break 'turn reason;
                    }
                }
            }

            // Cold Hibernation (`requires_action`): drive per-call ILVM permission -> exec -> wake cycle!
            if head.phase == "requires_action" && !open_calls.is_empty() {
                let pending_calls: Vec<OpenToolCall> = open_calls.values().cloned().collect();
                for call in pending_calls {
                    let wake_idem = format!("acp-wake-{session_id}-{turn_seq}-{}", call.call_id);
                    port.set_hibernated_call(call.clone(), wake_idem).await;

                    let mut fsm = slot.fsm.lock().await;
                    if *cancel_rx.borrow() {
                        cancel_via_ilvm(&mut fsm, &port).await;
                        break 'turn "cancelled";
                    }

                    // Step A: Request permission (`PromptActive -> AwaitingPermission -> ExecutingClientTool | WakingSession | Cancelling`)
                    let _ = drive_tokio(
                        &mut fsm,
                        Input::StartRequestPermission,
                        &port,
                        4,
                        OnViolation::FailFast,
                    )
                    .await;

                    if fsm.state.phase == BridgePhase::Cancelling || *cancel_rx.borrow() {
                        cancel_via_ilvm(&mut fsm, &port).await;
                        break 'turn "cancelled";
                    }

                    // Step B: Execute approved client tool AT MOST ONCE (`ExecutingClientTool -> WakingSession`)
                    if fsm.state.phase == BridgePhase::ExecutingClientTool {
                        let _ = drive_tokio(
                            &mut fsm,
                            Input::StartExecuteApprovedTool,
                            &port,
                            4,
                            OnViolation::FailFast,
                        )
                        .await;
                    }

                    if *cancel_rx.borrow() {
                        cancel_via_ilvm(&mut fsm, &port).await;
                        break 'turn "cancelled";
                    }

                    // Step C: Append `user.{custom,mcp}_tool_result` wake; retry ONLY the idempotent wake append
                    // on transient error (`WakeNeedsRetry`), NEVER re-prompting or re-executing the client tool!
                    let mut wake_retry_ms = 50u64;
                    let mut wake_attempts = 0usize;
                    while matches!(
                        fsm.state.phase,
                        BridgePhase::WakingSession | BridgePhase::WakeNeedsRetry
                    ) {
                        if *cancel_rx.borrow() {
                            cancel_via_ilvm(&mut fsm, &port).await;
                            break 'turn "cancelled";
                        }
                        let _ = drive_tokio(
                            &mut fsm,
                            Input::StartWakeHibernatedSession,
                            &port,
                            4,
                            OnViolation::FailFast,
                        )
                        .await;

                        if fsm.state.phase == BridgePhase::PromptActive {
                            if let Some(wake_out) = port.last_wake_output.lock().await.take() {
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
                            open_calls.remove(&call.call_id);
                            break;
                        }

                        wake_attempts += 1;
                        if wake_attempts >= 8 {
                            // Exhausted wake retries: abort turn cleanly via ILVM cancel so session never wedges.
                            cancel_via_ilvm(&mut fsm, &port).await;
                            break 'turn "cancelled";
                        }
                        let cancelled_during_backoff = tokio::select! {
                            biased;
                            _ = wait_cancelled(&mut cancel_rx) => true,
                            _ = tokio::time::sleep(Duration::from_millis(wake_retry_ms)) => false,
                        };
                        if cancelled_during_backoff {
                            cancel_via_ilvm(&mut fsm, &port).await;
                            break 'turn "cancelled";
                        }
                        wake_retry_ms = (wake_retry_ms * 2).min(400);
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
                let mut fsm = slot.fsm.lock().await;
                if *cancel_rx.borrow() {
                    cancel_via_ilvm(&mut fsm, &port).await;
                    break 'turn "cancelled";
                }
                let _ = drive_tokio(
                    &mut fsm,
                    Input::StartCompletePromptTurn,
                    &port,
                    4,
                    OnViolation::FailFast,
                )
                .await;
                break 'turn "end_turn";
            }
        }

        // 3. If SSE stream closed, sleep briefly (cancellable) then reconnect SSE from watermark
        if sse_rx.is_none() {
            let cancelled = tokio::select! {
                biased;
                _ = wait_cancelled(&mut cancel_rx) => true,
                _ = tokio::time::sleep(Duration::from_millis(backoff_ms)) => false,
            };
            if cancelled {
                let mut fsm = slot.fsm.lock().await;
                cancel_via_ilvm(&mut fsm, &port).await;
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
    {
        slot.meta.lock().await.wm = wm;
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

/// Dispatches an ALREADY permission-approved client tool (`fs/*`, `terminal/*`).
/// Only reachable from ILVM `Effect::ExecuteClientTool` (`INV_ACP_EXEC_NEEDS_PERMISSION`).
async fn execute_approved_client_tool(
    state: &Arc<BridgeState>,
    slot: &Arc<SessionSlot>,
    session_id: &str,
    call: &OpenToolCall,
) -> Result<ToolOutcomeData, String> {
    let event_type = if call.is_mcp {
        "user.mcp_tool_result"
    } else {
        "user.custom_tool_result"
    };

    let caps = state.client_caps.read().await.clone();
    let cwd = slot.meta.lock().await.cwd.clone();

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
                Err(err) => return Err(err),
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
            run_client_terminal(state, session_id, &cwd, &cmd_str).await?
        }
        other => json!({
            "error": format!(
                "tool `{other}` requires external actuator execution or ACP client capability (fs/terminal)"
            ),
            "approved": true,
        }),
    };

    Ok(ToolOutcomeData {
        call_id: call.call_id.clone(),
        event_type,
        output,
    })
}

async fn run_client_terminal(
    state: &Arc<BridgeState>,
    session_id: &str,
    cwd: &str,
    command: &str,
) -> Result<Value, String> {
    let created = state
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
        .await?;

    let Some(term_id) = created
        .get("terminalId")
        .or_else(|| created.get("terminal_id"))
        .and_then(Value::as_str)
        .map(str::to_string)
    else {
        return Ok(json!({ "error": "client terminal/create did not return terminalId" }));
    };

    let mut release_guard = TerminalReleaseGuard {
        state: Arc::clone(state),
        session_id: session_id.to_string(),
        term_id: term_id.clone(),
        released: false,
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
    release_guard.mark_released();

    let exit_code = exit_res
        .ok()
        .and_then(|v| v.get("exitCode").or_else(|| v.get("exit_code")).and_then(Value::as_i64))
        .unwrap_or(0);
    let stdout = out_res
        .ok()
        .and_then(|v| v.get("output").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_default();

    Ok(json!({
        "exit_code": exit_code,
        "stdout": stdout,
    }))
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::AtomicUsize;

    struct ScriptedAcpPort {
        perm_verdict: PermissionVerdict,
        tool_exec_count: AtomicUsize,
        wake_attempts: AtomicUsize,
        fail_first_wake: bool,
    }

    impl AcpSessionBridgeAsyncPort<AcpOpaques> for ScriptedAcpPort {
        async fn execute<'a>(
            &'a self,
            effect: Effect<AcpOpaques>,
            _state: &'a AcpSessionBridge<AcpOpaques>,
        ) -> EffectOutcome<AcpOpaques> {
            match effect {
                Effect::InitHandshake => EffectOutcome::InitHandshakeOk(true),
                Effect::BindSession => EffectOutcome::BindSessionOk(true),
                Effect::SubmitPromptEvent => {
                    EffectOutcome::SubmitPromptEventOk(PromptReceiptData {
                        prompt_seq: 1,
                        turn_seq: 1,
                    })
                }
                Effect::RequestClientPermission => {
                    EffectOutcome::RequestClientPermissionOk(self.perm_verdict)
                }
                Effect::ExecuteClientTool => {
                    self.tool_exec_count.fetch_add(1, Ordering::SeqCst);
                    EffectOutcome::ExecuteClientToolOk(ToolOutcomeData {
                        call_id: "c1".into(),
                        event_type: "user.custom_tool_result",
                        output: json!({ "ok": true }),
                    })
                }
                Effect::AppendToolResultWake { .. } => {
                    let n = self.wake_attempts.fetch_add(1, Ordering::SeqCst);
                    if self.fail_first_wake && n == 0 {
                        EffectOutcome::Ambiguous
                    } else {
                        EffectOutcome::AppendToolResultWakeOk(true)
                    }
                }
                Effect::AppendCancelInterrupt => EffectOutcome::AppendCancelInterruptOk(true),
            }
        }
    }

    #[tokio::test]
    async fn acp_session_bridge_fsm_anti_vacuity_permission_wake_retry_and_absorbing_close() {
        let port = ScriptedAcpPort {
            perm_verdict: PermissionVerdict::Allow,
            tool_exec_count: AtomicUsize::new(0),
            wake_attempts: AtomicUsize::new(0),
            fail_first_wake: true,
        };
        let mut m = asb::Machine::<AcpOpaques>::with_opaques();

        // Reject bind before initialize (`INV_ACP_INIT_ORDER`)
        assert!(
            drive_tokio(&mut m, Input::StartBindSessionSlot, &port, 4, OnViolation::FailFast)
                .await
                .is_err()
        );

        // Initialize -> Bind -> StartPrompt
        drive_tokio(&mut m, Input::StartInitializeBridge, &port, 4, OnViolation::FailFast)
            .await
            .unwrap();
        drive_tokio(&mut m, Input::StartBindSessionSlot, &port, 4, OnViolation::FailFast)
            .await
            .unwrap();
        drive_tokio(&mut m, Input::StartStartPrompt, &port, 4, OnViolation::FailFast)
            .await
            .unwrap();
        assert_eq!(m.state.phase, BridgePhase::PromptActive);
        assert_eq!(m.state.active_prompts, 1);

        // Second concurrent prompt MUST be rejected (`INV_ACP_SINGLE_ACTIVE_PROMPT`)
        assert!(
            drive_tokio(&mut m, Input::StartStartPrompt, &port, 4, OnViolation::FailFast)
                .await
                .is_err()
        );

        // Permission Allow -> ExecuteClientTool (once) -> Wake ambiguous -> WakeNeedsRetry -> Retry wake ONLY
        drive_tokio(&mut m, Input::StartRequestPermission, &port, 4, OnViolation::FailFast)
            .await
            .unwrap();
        assert_eq!(m.state.phase, BridgePhase::ExecutingClientTool);
        drive_tokio(&mut m, Input::StartExecuteApprovedTool, &port, 4, OnViolation::FailFast)
            .await
            .unwrap();
        assert_eq!(m.state.phase, BridgePhase::WakingSession);
        assert_eq!(port.tool_exec_count.load(Ordering::SeqCst), 1);

        // First wake returns Ambiguous -> lands in WakeNeedsRetry holding pending_tool_outcome
        let first_wake = drive_tokio(&mut m, Input::StartWakeHibernatedSession, &port, 4, OnViolation::FailFast)
            .await
            .unwrap();
        assert!(matches!(first_wake.finished, Some(Err(_))));
        assert_eq!(m.state.phase, BridgePhase::WakeNeedsRetry);
        assert!(m.state.tool_executed);
        assert!(m.state.pending_tool_outcome.is_some());

        // Cannot re-execute tool from WakeNeedsRetry!
        assert!(
            drive_tokio(&mut m, Input::StartExecuteApprovedTool, &port, 4, OnViolation::FailFast)
                .await
                .is_err()
        );

        // Second wake succeeds -> back to PromptActive with tool_exec_count STILL == 1!
        let second_wake = drive_tokio(&mut m, Input::StartWakeHibernatedSession, &port, 4, OnViolation::FailFast)
            .await
            .unwrap();
        assert!(matches!(second_wake.finished, Some(Ok(()))));
        assert_eq!(m.state.phase, BridgePhase::PromptActive);
        assert_eq!(port.tool_exec_count.load(Ordering::SeqCst), 1);
        assert_eq!(port.wake_attempts.load(Ordering::SeqCst), 2);

        // Close is absorbing (`INV_ACP_CLOSED_ABSORBING`)
        drive_tokio(&mut m, Input::StartCloseBridge, &port, 4, OnViolation::FailFast)
            .await
            .unwrap();
        assert_eq!(m.state.phase, BridgePhase::Closed);
        assert_eq!(m.state.closed_rank, 1);
        assert!(
            drive_tokio(&mut m, Input::StartStartPrompt, &port, 4, OnViolation::FailFast)
                .await
                .is_err()
        );
        assert!(
            drive_tokio(&mut m, Input::StartCloseBridge, &port, 4, OnViolation::FailFast)
                .await
                .is_err()
        );
    }
}
