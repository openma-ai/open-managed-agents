//! Formally verified ACP Client / Sandbox Harness Engine (`INV-S33`, `INV-L33`).
//!
//! Drives external ACP agents (`claude-acp`, `codex-acp`, `pi-acp`, custom commands) directly
//! through `acp_harness_runner_v1_tokio::drive_tokio` with `OnViolation::FailFast`, cleanly
//! decoupled from process spawning (`AcpProcessSpawner`), workspace FS/terminals (`AcpWorkspacePort`),
//! and Ring 3 `EpisodeController`.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use openma_core::acp_harness::{
    AcpChildUpdateEvent, AcpHarnessLaunchMode, AcpHarnessSpec, AcpHarnessStringOpaques,
    AcpPermissionPolicy, acp_installed_launcher_path, acp_mcp_receipt_rel_path,
    acp_native_checkpoint_rel_path, compose_acp_child_prompt, decode_acp_child_update,
    evaluate_acp_permission_under_shield, extract_reported_pi_version,
    validate_no_secret_keys_in_launcher_env,
};
use openma_core::generated::acp_harness_runner_v1::{
    self as ahr, AcpHarnessRunner, Effect, EffectOutcome, Input, OnViolation, RunnerPhase,
};
use openma_core::pomdp::ShieldLevel;
use serde_json::{Value, json};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{Mutex, mpsc, watch};

use crate::generated::acp_harness_runner_v1_tokio::{AcpHarnessRunnerAsyncPort, drive_tokio};
use crate::spawner::{AcpChildReaper, AcpProcessSpawner, AcpSpawnRequest, LocalProcessSpawner};
use crate::workspace::{AcpWorkspacePort, LocalWorkspacePort};

const ACP_PROTOCOL_VERSION: u64 = 1;

#[derive(Debug, Clone)]
pub struct AcpHarnessTurnRequest {
    pub session_id: String,
    pub spec: AcpHarnessSpec,
    pub shield_level: ShieldLevel,
    pub prompt_text: String,
    pub recovery_context: Option<String>,
    pub mcp_servers: Vec<Value>,
    pub mcp_receipt: Option<Value>,
    /// Runtime-only environment variables (e.g. `HTTP_PROXY`/`HTTPS_PROXY` from `HostEgressProxy`).
    /// Never baked into launcher scripts or image layers.
    pub runtime_env: BTreeMap<String, String>,
    pub turn_timeout: Duration,
}

#[derive(Debug, Clone)]
pub enum AcpHarnessStreamEvent {
    AgentMessageDelta(String),
    AgentThoughtDelta(String),
    ToolCall {
        call_id: String,
        name: String,
        kind: String,
        raw_input: Value,
    },
    ToolCallUpdate {
        call_id: String,
        status: String,
        raw_output: Value,
        text: Option<String>,
    },
    ShieldDecision {
        call_id: String,
        tool_name: String,
        allowed: bool,
        reason: String,
    },
}

#[derive(Debug, Clone, Default)]
pub struct AcpTurnUsage {
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_input_tokens: u64,
    pub cache_creation_input_tokens: u64,
}

#[derive(Debug, Clone)]
pub struct AcpRecordedToolCall {
    pub call_id: String,
    pub name: String,
    pub kind: String,
    pub raw_input: Value,
    pub status: Option<String>,
    pub raw_output: Option<Value>,
    pub output_text: Option<String>,
}

#[derive(Debug, Clone)]
pub struct AcpShieldDenial {
    pub call_id: String,
    pub tool_name: String,
    pub reason: String,
}

#[derive(Debug, Clone)]
pub struct AcpHarnessTurnOutput {
    pub assistant_text: String,
    pub thinking_text: String,
    pub tool_calls: Vec<AcpRecordedToolCall>,
    pub shield_denials: Vec<AcpShieldDenial>,
    pub stop_reason: String,
    pub acp_session_id: Option<String>,
    pub resumed_native_session: bool,
    pub recovery_context_injected: bool,
    pub usage: AcpTurnUsage,
    pub child_reaped: bool,
}

/// Stateless orchestrator service combining a pluggable `AcpProcessSpawner` with `AcpWorkspacePort`.
pub struct AcpHarnessRunnerService {
    spawner: Arc<dyn AcpProcessSpawner>,
}

impl Default for AcpHarnessRunnerService {
    fn default() -> Self {
        Self::new(Arc::new(LocalProcessSpawner))
    }
}

impl AcpHarnessRunnerService {
    pub fn new(spawner: Arc<dyn AcpProcessSpawner>) -> Self {
        Self { spawner }
    }

    /// Runs a single leased ACP harness turn over `LocalWorkspacePort` rooted at `workspace_root`.
    pub async fn run_turn_in_dir(
        &self,
        workspace_root: std::path::PathBuf,
        req: AcpHarnessTurnRequest,
        cancel_rx: watch::Receiver<bool>,
        stream_tx: Option<mpsc::UnboundedSender<AcpHarnessStreamEvent>>,
    ) -> Result<AcpHarnessTurnOutput, String> {
        let workspace: Arc<dyn AcpWorkspacePort> = Arc::new(LocalWorkspacePort::new(workspace_root));
        self.run_turn(workspace, req, cancel_rx, stream_tx).await
    }

    /// Runs a single leased ACP harness turn over any decoupled `AcpWorkspacePort`, strictly driven
    /// by the formally verified `acp_harness_runner_v1` ILVM state machine (`INV-S33`, `INV-L33`).
    pub async fn run_turn(
        &self,
        workspace: Arc<dyn AcpWorkspacePort>,
        req: AcpHarnessTurnRequest,
        mut cancel_rx: watch::Receiver<bool>,
        stream_tx: Option<mpsc::UnboundedSender<AcpHarnessStreamEvent>>,
    ) -> Result<AcpHarnessTurnOutput, String> {
        let runtime = Arc::new(TurnRuntime::new(
            Arc::clone(&self.spawner),
            Arc::clone(&workspace),
            req,
            stream_tx,
        ));
        let mut machine = ahr::Machine::<AcpHarnessStringOpaques>::with_opaques();

        // 1. Boot & Bind (`Idle -> PreparingLauncher -> SpawningChild -> InitializingAcp -> BindingSession -> ReadyForPrompt`)
        let require_recovery = runtime.req.recovery_context.is_some();
        let boot = drive_tokio(
            &mut machine,
            Input::StartBootAndBind { require_recovery },
            runtime.as_ref(),
            8,
            OnViolation::FailFast,
        )
        .await;

        if !matches!(boot, Ok(out) if matches!(out.finished, Some(Ok(())))) {
            // If child was spawned before init/bind failed, deterministically reap via ILVM!
            if machine.state.phase == RunnerPhase::ReapingChild {
                let _ = drive_tokio(
                    &mut machine,
                    Input::StartReapChild,
                    runtime.as_ref(),
                    4,
                    OnViolation::FailFast,
                )
                .await;
            }
            workspace.cleanup_all_terminals().await;
            let err_msg = runtime
                .last_error
                .lock()
                .await
                .clone()
                .unwrap_or_else(|| "ACP harness failed during boot/bind".to_string());
            return Err(err_msg);
        }

        // 2. Inject compaction-window recovery context before first prompt when required (`INV_AHR_RECOVERY_BEFORE_FIRST_PROMPT`)
        if machine.state.needs_context_recovery && !machine.state.recovery_injected {
            let rec = drive_tokio(
                &mut machine,
                Input::StartInjectRecoveryContext,
                runtime.as_ref(),
                4,
                OnViolation::FailFast,
            )
            .await;
            if !matches!(rec, Ok(out) if matches!(out.finished, Some(Ok(())))) {
                let _ = drive_tokio(
                    &mut machine,
                    Input::StartReapChild,
                    runtime.as_ref(),
                    4,
                    OnViolation::FailFast,
                )
                .await;
                workspace.cleanup_all_terminals().await;
                return Err("failed preparing compaction-window recovery context".to_string());
            }
        }

        // 3. Send `session/prompt` (`ReadyForPrompt -> PromptInFlight`)
        let started = drive_tokio(
            &mut machine,
            Input::StartStartPromptTurn,
            runtime.as_ref(),
            4,
            OnViolation::FailFast,
        )
        .await;
        if !matches!(started, Ok(out) if matches!(out.finished, Some(Ok(())))) {
            let _ = drive_tokio(
                &mut machine,
                Input::StartReapChild,
                runtime.as_ref(),
                4,
                OnViolation::FailFast,
            )
            .await;
            workspace.cleanup_all_terminals().await;
            let err_msg = runtime
                .last_error
                .lock()
                .await
                .clone()
                .unwrap_or_else(|| "failed sending session/prompt to ACP child".to_string());
            return Err(err_msg);
        }

        // 4. Bidirectional JSON-RPC event loop while `PromptInFlight`
        let deadline = tokio::time::Instant::now() + runtime.req.turn_timeout;
        let prompt_id = runtime.prompt_req_id.load(Ordering::SeqCst);
        let mut assistant_text = String::new();
        let mut thinking_text = String::new();
        let mut tool_calls: BTreeMap<String, AcpRecordedToolCall> = BTreeMap::new();
        let mut tool_order: Vec<String> = Vec::new();
        let mut shield_denials: Vec<AcpShieldDenial> = Vec::new();
        let mut stop_reason = "end_turn".to_string();
        let mut usage = AcpTurnUsage::default();

        'pump: loop {
            if *cancel_rx.borrow() {
                stop_reason = "cancelled".to_string();
                cancel_running_prompt(&mut machine, runtime.as_ref()).await;
                break 'pump;
            }

            let next_line = {
                let mut stdout_guard = runtime.stdout.lock().await;
                let Some(ref mut reader) = *stdout_guard else {
                    stop_reason = "error".to_string();
                    break 'pump;
                };
                tokio::select! {
                    biased;
                    _ = wait_cancelled(&mut cancel_rx) => PumpRead::Cancelled,
                    _ = tokio::time::sleep_until(deadline) => PumpRead::TimedOut,
                    res = read_jsonrpc_line(reader.as_mut()) => PumpRead::Line(res),
                }
            };

            match next_line {
                PumpRead::Cancelled => {
                    stop_reason = "cancelled".to_string();
                    cancel_running_prompt(&mut machine, runtime.as_ref()).await;
                    // Drain briefly for child's graceful cancelled prompt reply (non-blocking)
                    let drain_deadline =
                        tokio::time::Instant::now() + Duration::from_millis(500);
                    let mut stdout_guard = runtime.stdout.lock().await;
                    if let Some(ref mut reader) = *stdout_guard {
                        while tokio::time::Instant::now() < drain_deadline {
                            match tokio::time::timeout(
                                Duration::from_millis(150),
                                read_jsonrpc_line(reader.as_mut()),
                            )
                            .await
                            {
                                Ok(Ok(Some(msg))) => {
                                    if msg.get("id").and_then(Value::as_u64) == Some(prompt_id) {
                                        break;
                                    }
                                }
                                _ => break,
                            }
                        }
                    }
                    break 'pump;
                }
                PumpRead::TimedOut => {
                    stop_reason = "cancelled".to_string();
                    cancel_running_prompt(&mut machine, runtime.as_ref()).await;
                    break 'pump;
                }
                PumpRead::Line(Err(err)) => {
                    *runtime.last_error.lock().await = Some(err);
                    stop_reason = "error".to_string();
                    let _ = drive_tokio(
                        &mut machine,
                        Input::StartRequestCancel,
                        runtime.as_ref(),
                        2,
                        OnViolation::FailFast,
                    )
                    .await;
                    let _ = drive_tokio(
                        &mut machine,
                        Input::StartExecuteCancel,
                        runtime.as_ref(),
                        4,
                        OnViolation::FailFast,
                    )
                    .await;
                    break 'pump;
                }
                PumpRead::Line(Ok(None)) => {
                    // Child EOF before replying to `session/prompt`
                    stop_reason = "error".to_string();
                    *runtime.last_error.lock().await =
                        Some("ACP child exited unexpectedly before completing session/prompt".into());
                    cancel_running_prompt(&mut machine, runtime.as_ref()).await;
                    break 'pump;
                }
                PumpRead::Line(Ok(Some(msg))) => {
                    let method = msg.get("method").and_then(Value::as_str);
                    let id = msg.get("id").cloned();

                    // Case A: Final response to our `session/prompt` request
                    if method.is_none() && id.as_ref().and_then(Value::as_u64) == Some(prompt_id) {
                        if let Some(err) = msg.get("error") {
                            let err_msg = err
                                .get("message")
                                .and_then(Value::as_str)
                                .unwrap_or("ACP prompt error")
                                .to_string();
                            *runtime.last_error.lock().await = Some(err_msg);
                            stop_reason = "error".to_string();
                        } else if let Some(res) = msg.get("result") {
                            stop_reason = res
                                .get("stopReason")
                                .or_else(|| res.get("stop_reason"))
                                .and_then(Value::as_str)
                                .unwrap_or("end_turn")
                                .to_string();
                            if let Some(u) = res.get("usage") {
                                usage.input_tokens = u
                                    .get("inputTokens")
                                    .or_else(|| u.get("input_tokens"))
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0);
                                usage.output_tokens = u
                                    .get("outputTokens")
                                    .or_else(|| u.get("output_tokens"))
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0);
                                usage.cache_read_input_tokens = u
                                    .get("cacheReadInputTokens")
                                    .or_else(|| u.get("cache_read_input_tokens"))
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0);
                                usage.cache_creation_input_tokens = u
                                    .get("cacheCreationInputTokens")
                                    .or_else(|| u.get("cache_creation_input_tokens"))
                                    .and_then(Value::as_u64)
                                    .unwrap_or(0);
                            }
                        }
                        let _ = drive_tokio(
                            &mut machine,
                            Input::StartCompletePromptTurn,
                            runtime.as_ref(),
                            4,
                            OnViolation::FailFast,
                        )
                        .await;
                        break 'pump;
                    }

                    // Case B: Child `session/update` notification
                    if method == Some("session/update") {
                        let params = msg.get("params").unwrap_or(&Value::Null);
                        match decode_acp_child_update(params) {
                            AcpChildUpdateEvent::AgentMessageChunk(text) => {
                                assistant_text.push_str(&text);
                                runtime.emit_stream(AcpHarnessStreamEvent::AgentMessageDelta(text));
                            }
                            AcpChildUpdateEvent::AgentThoughtChunk(text) => {
                                thinking_text.push_str(&text);
                                runtime.emit_stream(AcpHarnessStreamEvent::AgentThoughtDelta(text));
                            }
                            AcpChildUpdateEvent::ToolCall {
                                call_id,
                                name,
                                kind,
                                raw_input,
                            } => {
                                if !tool_calls.contains_key(&call_id) {
                                    tool_order.push(call_id.clone());
                                }
                                tool_calls.insert(
                                    call_id.clone(),
                                    AcpRecordedToolCall {
                                        call_id: call_id.clone(),
                                        name: name.clone(),
                                        kind: kind.clone(),
                                        raw_input: raw_input.clone(),
                                        status: Some("in_progress".to_string()),
                                        raw_output: None,
                                        output_text: None,
                                    },
                                );
                                runtime.emit_stream(AcpHarnessStreamEvent::ToolCall {
                                    call_id,
                                    name,
                                    kind,
                                    raw_input,
                                });
                            }
                            AcpChildUpdateEvent::ToolCallUpdate {
                                call_id,
                                status,
                                raw_output,
                                text,
                            } => {
                                if let Some(entry) = tool_calls.get_mut(&call_id) {
                                    entry.status = Some(status.clone());
                                    entry.raw_output = Some(raw_output.clone());
                                    entry.output_text = text.clone();
                                }
                                runtime.emit_stream(AcpHarnessStreamEvent::ToolCallUpdate {
                                    call_id,
                                    status,
                                    raw_output,
                                    text,
                                });
                            }
                            AcpChildUpdateEvent::Plan(_) | AcpChildUpdateEvent::Ignored => {}
                        }
                        continue;
                    }

                    // Case C: Child-initiated bidirectional request (`session/request_permission`, `fs/*`, `terminal/*`)
                    if let (Some(req_method), Some(req_id)) = (method, id) {
                        let params = msg.get("params").cloned().unwrap_or(Value::Null);
                        match req_method {
                            "session/request_permission" => {
                                let tool_call = params.get("toolCall").unwrap_or(&Value::Null);
                                let call_id = tool_call
                                    .get("toolCallId")
                                    .or_else(|| tool_call.get("tool_call_id"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("perm_call")
                                    .to_string();
                                let tool_name = tool_call
                                    .get("name")
                                    .or_else(|| tool_call.get("title"))
                                    .and_then(Value::as_str)
                                    .unwrap_or("tool")
                                    .to_string();
                                let tool_kind = tool_call
                                    .get("kind")
                                    .and_then(Value::as_str)
                                    .map(str::to_string);

                                *runtime.pending_permission.lock().await = Some(PendingPermission {
                                    req_id,
                                    tool_name: tool_name.clone(),
                                    tool_kind,
                                    last_reason: None,
                                });

                                let med = drive_tokio(
                                    &mut machine,
                                    Input::StartMediatePermission,
                                    runtime.as_ref(),
                                    6,
                                    OnViolation::FailFast,
                                )
                                .await;

                                if let Some(done_perm) = runtime.pending_permission.lock().await.take()
                                    && let Some((allowed, reason)) = done_perm.last_reason
                                {
                                    runtime.emit_stream(AcpHarnessStreamEvent::ShieldDecision {
                                        call_id: call_id.clone(),
                                        tool_name: tool_name.clone(),
                                        allowed,
                                        reason: reason.to_string(),
                                    });
                                    if !allowed {
                                        shield_denials.push(AcpShieldDenial {
                                            call_id,
                                            tool_name,
                                            reason: reason.to_string(),
                                        });
                                    }
                                }

                                if med.is_err()
                                    || machine.state.phase == RunnerPhase::ReapingChild
                                {
                                    stop_reason = "error".to_string();
                                    break 'pump;
                                }
                            }
                            other => {
                                handle_child_workspace_request(
                                    runtime.as_ref(),
                                    req_id,
                                    other,
                                    &params,
                                    &mut shield_denials,
                                )
                                .await;
                            }
                        }
                    }
                }
            }
        }

        // 5. Deterministically Reap Child & Terminals (`INV_AHR_NO_ZOMBIE_CHILD`)
        if machine.state.phase == RunnerPhase::PromptInFlight {
            let _ = drive_tokio(
                &mut machine,
                Input::StartCompletePromptTurn,
                runtime.as_ref(),
                4,
                OnViolation::FailFast,
            )
            .await;
        }
        if matches!(
            machine.state.phase,
            RunnerPhase::ReapingChild | RunnerPhase::ReadyForPrompt
        ) {
            let _ = drive_tokio(
                &mut machine,
                Input::StartReapChild,
                runtime.as_ref(),
                4,
                OnViolation::FailFast,
            )
            .await;
        }
        workspace.cleanup_all_terminals().await;

        let child_reaped = !machine.state.child_alive && machine.state.reaped_rank == 1;
        let ordered_tools = tool_order
            .into_iter()
            .filter_map(|id| tool_calls.remove(&id))
            .collect();

        if stop_reason == "error"
            && assistant_text.is_empty()
            && let Some(err) = runtime.last_error.lock().await.clone()
        {
            return Err(err);
        }

        Ok(AcpHarnessTurnOutput {
            assistant_text,
            thinking_text,
            tool_calls: ordered_tools,
            shield_denials,
            stop_reason,
            acp_session_id: runtime.acp_session_id.lock().await.clone(),
            resumed_native_session: runtime.resumed_native.load(Ordering::SeqCst),
            recovery_context_injected: runtime.recovery_injected_payload.load(Ordering::SeqCst),
            usage,
            child_reaped,
        })
    }
}

enum PumpRead {
    Cancelled,
    TimedOut,
    Line(Result<Option<Value>, String>),
}

struct PendingPermission {
    req_id: Value,
    tool_name: String,
    tool_kind: Option<String>,
    last_reason: Option<(bool, &'static str)>,
}

struct TurnRuntime {
    spawner: Arc<dyn AcpProcessSpawner>,
    workspace: Arc<dyn AcpWorkspacePort>,
    req: AcpHarnessTurnRequest,
    stream_tx: Option<mpsc::UnboundedSender<AcpHarnessStreamEvent>>,
    stdin: Mutex<Option<Box<dyn AsyncWrite + Unpin + Send>>>,
    stdout: Mutex<Option<Box<dyn AsyncBufRead + Unpin + Send>>>,
    reaper: Mutex<Option<Box<dyn AcpChildReaper>>>,
    next_rpc_id: AtomicU64,
    prompt_req_id: AtomicU64,
    agent_supports_load: AtomicBool,
    resumed_native: AtomicBool,
    recovery_injected_payload: AtomicBool,
    acp_session_id: Mutex<Option<String>>,
    effective_prompt: Mutex<String>,
    pending_permission: Mutex<Option<PendingPermission>>,
    last_error: Mutex<Option<String>>,
}

impl TurnRuntime {
    fn new(
        spawner: Arc<dyn AcpProcessSpawner>,
        workspace: Arc<dyn AcpWorkspacePort>,
        req: AcpHarnessTurnRequest,
        stream_tx: Option<mpsc::UnboundedSender<AcpHarnessStreamEvent>>,
    ) -> Self {
        let initial_prompt = req.prompt_text.clone();
        Self {
            spawner,
            workspace,
            req,
            stream_tx,
            stdin: Mutex::new(None),
            stdout: Mutex::new(None),
            reaper: Mutex::new(None),
            next_rpc_id: AtomicU64::new(1),
            prompt_req_id: AtomicU64::new(0),
            agent_supports_load: AtomicBool::new(false),
            resumed_native: AtomicBool::new(false),
            recovery_injected_payload: AtomicBool::new(false),
            acp_session_id: Mutex::new(None),
            effective_prompt: Mutex::new(initial_prompt),
            pending_permission: Mutex::new(None),
            last_error: Mutex::new(None),
        }
    }

    fn emit_stream(&self, ev: AcpHarnessStreamEvent) {
        if let Some(ref tx) = self.stream_tx {
            let _ = tx.send(ev);
        }
    }

    async fn send_jsonrpc(&self, frame: &Value) -> Result<(), String> {
        let mut guard = self.stdin.lock().await;
        let Some(ref mut writer) = *guard else {
            return Err("ACP child stdin closed".to_string());
        };
        let mut line = serde_json::to_string(frame)
            .map_err(|e| format!("failed serializing JSON-RPC frame: {e}"))?;
        line.push('\n');
        writer
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("failed writing to ACP child stdin: {e}"))?;
        writer
            .flush()
            .await
            .map_err(|e| format!("failed flushing ACP child stdin: {e}"))
    }

    async fn call_rpc(&self, method: &str, params: Value, timeout: Duration) -> Result<Value, String> {
        let id = self.next_rpc_id.fetch_add(1, Ordering::SeqCst);
        self.send_jsonrpc(&json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        }))
        .await?;

        let deadline = tokio::time::Instant::now() + timeout;
        let mut stdout_guard = self.stdout.lock().await;
        let Some(ref mut reader) = *stdout_guard else {
            return Err("ACP child stdout closed".to_string());
        };
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            if remaining.is_zero() {
                return Err(format!("ACP child timed out waiting for `{method}` response"));
            }
            let maybe_msg = tokio::time::timeout(remaining, read_jsonrpc_line(reader.as_mut()))
                .await
                .map_err(|_| format!("ACP child timed out waiting for `{method}` response"))??;
            let Some(msg) = maybe_msg else {
                return Err(format!("ACP child closed stdout before answering `{method}`"));
            };
            if msg.get("method").is_none() && msg.get("id").and_then(Value::as_u64) == Some(id) {
                if let Some(err) = msg.get("error") {
                    let message = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("ACP error")
                        .to_string();
                    return Err(format!("ACP `{method}` error: {message}"));
                }
                return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
            }
            // Ignore any early notifications during handshake/load replay
        }
    }

    fn resolve_launch_command(&self) -> Result<(String, Vec<String>), String> {
        match &self.req.spec.launch {
            AcpHarnessLaunchMode::ExplicitCommand { command, args, .. } => {
                if command.trim().is_empty() {
                    return Err("explicit ACP harness command cannot be empty".to_string());
                }
                Ok((command.clone(), args.clone()))
            }
            AcpHarnessLaunchMode::PinnedRegistry { resolved, .. } => {
                let home = std::env::var("HOME")
                    .ok()
                    .filter(|s| s.starts_with('/'))
                    .unwrap_or_else(|| "/root".to_string());
                let launcher = acp_installed_launcher_path(&home, &resolved.id, &resolved.install_version)?;
                if std::path::Path::new(&launcher).exists() {
                    Ok((launcher, resolved.args.clone()))
                } else {
                    Err(format!(
                        "pinned ACP harness `{}@{}` launcher not installed at `{launcher}` (materialize environment layer first or provide explicit `acp.agent.command`)",
                        resolved.id, resolved.install_version
                    ))
                }
            }
        }
    }
}

impl AcpHarnessRunnerAsyncPort<AcpHarnessStringOpaques> for TurnRuntime {
    async fn execute<'a>(
        &'a self,
        effect: Effect<AcpHarnessStringOpaques>,
        _state: &'a AcpHarnessRunner<AcpHarnessStringOpaques>,
    ) -> EffectOutcome<AcpHarnessStringOpaques> {
        match effect {
            Effect::VerifyPinnedHarness => {
                if let Err(err) = validate_no_secret_keys_in_launcher_env(&self.req.spec.env) {
                    *self.last_error.lock().await = Some(err);
                    return EffectOutcome::VerifyPinnedHarnessOk(false);
                }
                match self.resolve_launch_command() {
                    Ok(_) => EffectOutcome::VerifyPinnedHarnessOk(true),
                    Err(err) => {
                        *self.last_error.lock().await = Some(err);
                        EffectOutcome::VerifyPinnedHarnessOk(false)
                    }
                }
            }
            Effect::SpawnAcpChild => {
                // Mirror session-scoped read-only MCP receipt file before spawning child (v1 PR #706 parity).
                let mut receipt_path_env: Option<String> = None;
                if let Some(ref receipt) = self.req.mcp_receipt {
                    let rel = acp_mcp_receipt_rel_path(&self.req.session_id);
                    if self.workspace.write_readonly_json(&rel, receipt).await.is_ok() {
                        receipt_path_env = Some(rel);
                    }
                }

                let (command, args) = match self.resolve_launch_command() {
                    Ok(v) => v,
                    Err(err) => {
                        *self.last_error.lock().await = Some(err);
                        return EffectOutcome::Rejected;
                    }
                };
                let cwd = self
                    .req
                    .spec
                    .cwd
                    .clone()
                    .unwrap_or_else(|| self.workspace.root_display());
                let mut env = self.req.spec.env.clone();
                for (k, v) in &self.req.runtime_env {
                    env.insert(k.clone(), v.clone());
                }
                if let Some(ref rel) = receipt_path_env {
                    env.insert("OPENMA_MCP_RECEIPT_PATH".to_string(), rel.clone());
                }

                match self
                    .spawner
                    .spawn(&AcpSpawnRequest {
                        command,
                        args,
                        cwd,
                        env,
                    })
                    .await
                {
                    Ok(spawned) => {
                        let label = spawned.reaper.handle_label();
                        *self.stdin.lock().await = Some(spawned.stdin);
                        *self.stdout.lock().await = Some(spawned.stdout);
                        *self.reaper.lock().await = Some(spawned.reaper);
                        EffectOutcome::SpawnAcpChildOk(label)
                    }
                    Err(err) => {
                        *self.last_error.lock().await = Some(err);
                        EffectOutcome::Rejected
                    }
                }
            }
            Effect::SendAcpInitialize { .. } => {
                let init_params = json!({
                    "protocolVersion": ACP_PROTOCOL_VERSION,
                    "clientCapabilities": {
                        "fs": {
                            "readTextFile": true,
                            "writeTextFile": self.req.shield_level != ShieldLevel::ReadOnly
                                && self.req.spec.permission_policy != AcpPermissionPolicy::DenyAllMutations,
                        },
                        "terminal": self.req.shield_level != ShieldLevel::ReadOnly
                            && self.req.spec.permission_policy != AcpPermissionPolicy::DenyAllMutations,
                    },
                    "clientInfo": {
                        "name": "openma-v2-harness",
                        "title": "Open Managed Agents v2 Shielded Harness",
                        "version": env!("CARGO_PKG_VERSION"),
                    }
                });
                match self
                    .call_rpc("initialize", init_params, Duration::from_secs(20))
                    .await
                {
                    Ok(res) => {
                        let caps = res
                            .get("agentCapabilities")
                            .or_else(|| res.get("agent_capabilities"))
                            .unwrap_or(&Value::Null);
                        let load_supported = caps
                            .get("loadSession")
                            .or_else(|| caps.get("load_session"))
                            .and_then(Value::as_bool)
                            .unwrap_or(false);
                        self.agent_supports_load
                            .store(load_supported, Ordering::SeqCst);

                        // Enforce pinned Pi SDK version check if `pi-acp@0.1.9` is used
                        if let Some(expected_pi) = self.req.spec.launch.expected_pi_version()
                            && let Some(reported) = extract_reported_pi_version(caps)
                            && reported != expected_pi
                        {
                            *self.last_error.lock().await = Some(format!(
                                "pi-acp reported piVersion `{reported}`, expected pinned `{expected_pi}`"
                            ));
                            return EffectOutcome::SendAcpInitializeOk(false);
                        }
                        EffectOutcome::SendAcpInitializeOk(true)
                    }
                    Err(err) => {
                        *self.last_error.lock().await = Some(err);
                        EffectOutcome::Rejected
                    }
                }
            }
            Effect::BindOrResumeAcpSession { .. } => {
                let cwd = self
                    .req
                    .spec
                    .cwd
                    .clone()
                    .unwrap_or_else(|| self.workspace.root_display());
                let adapter_id = self.req.spec.launch.adapter_id();
                let ckpt_path = acp_native_checkpoint_rel_path(&self.req.session_id, adapter_id);

                // Attempt native `session/load` resume when checkpoint exists and agent supports loadSession
                if self.agent_supports_load.load(Ordering::SeqCst)
                    && let Ok(Some(ckpt)) = self.workspace.read_state_json(&ckpt_path).await
                    && let Some(prev_sid) = ckpt
                        .get("acp_session_id")
                        .and_then(Value::as_str)
                        .filter(|s| !s.trim().is_empty())
                {
                    let load_params = json!({
                        "sessionId": prev_sid,
                        "cwd": cwd,
                        "mcpServers": self.req.mcp_servers,
                    });
                    if self
                        .call_rpc("session/load", load_params, Duration::from_secs(20))
                        .await
                        .is_ok()
                    {
                        self.resumed_native.store(true, Ordering::SeqCst);
                        *self.acp_session_id.lock().await = Some(prev_sid.to_string());
                        return EffectOutcome::BindOrResumeAcpSessionOk(prev_sid.to_string());
                    }
                }

                // Fresh ACP session (`session/new`)
                let new_params = json!({
                    "cwd": cwd,
                    "mcpServers": self.req.mcp_servers,
                });
                match self
                    .call_rpc("session/new", new_params, Duration::from_secs(20))
                    .await
                {
                    Ok(res) => {
                        let Some(sid) = res
                            .get("sessionId")
                            .or_else(|| res.get("session_id"))
                            .and_then(Value::as_str)
                            .filter(|s| !s.trim().is_empty())
                            .map(str::to_string)
                        else {
                            *self.last_error.lock().await =
                                Some("ACP child `session/new` returned no sessionId".into());
                            return EffectOutcome::Rejected;
                        };
                        let _ = self
                            .workspace
                            .write_state_json(
                                &ckpt_path,
                                &json!({
                                    "version": 1,
                                    "openma_session_id": self.req.session_id,
                                    "adapter_id": adapter_id,
                                    "acp_session_id": sid,
                                }),
                            )
                            .await;
                        *self.acp_session_id.lock().await = Some(sid.clone());
                        // Fresh ACP session gets `<openma-platform>` system context if present.
                        if self.req.spec.platform_prompt.is_some()
                            && self.req.recovery_context.is_none()
                        {
                            let composed = compose_acp_child_prompt(
                                &self.req.prompt_text,
                                self.req.spec.platform_prompt.as_deref(),
                                None,
                            );
                            *self.effective_prompt.lock().await = composed;
                        }
                        EffectOutcome::BindOrResumeAcpSessionOk(sid)
                    }
                    Err(err) => {
                        *self.last_error.lock().await = Some(err);
                        EffectOutcome::Rejected
                    }
                }
            }
            Effect::PrepareRecoveryContext => {
                // Only prepend `<openma-recovery-context>` when native `session/load` did NOT resume!
                if !self.resumed_native.load(Ordering::SeqCst)
                    && let Some(ref rec) = self.req.recovery_context
                {
                    let composed = compose_acp_child_prompt(
                        &self.req.prompt_text,
                        self.req.spec.platform_prompt.as_deref(),
                        Some(rec),
                    );
                    *self.effective_prompt.lock().await = composed;
                    self.recovery_injected_payload
                        .store(true, Ordering::SeqCst);
                }
                EffectOutcome::PrepareRecoveryContextOk(true)
            }
            Effect::SendAcpPrompt { sess, .. } => {
                let Some(acp_sid) = sess else {
                    return EffectOutcome::Rejected;
                };
                let prompt_text = self.effective_prompt.lock().await.clone();
                let id = self.next_rpc_id.fetch_add(1, Ordering::SeqCst);
                self.prompt_req_id.store(id, Ordering::SeqCst);
                match self
                    .send_jsonrpc(&json!({
                        "jsonrpc": "2.0",
                        "id": id,
                        "method": "session/prompt",
                        "params": {
                            "sessionId": acp_sid,
                            "prompt": [{ "type": "text", "text": prompt_text }],
                        }
                    }))
                    .await
                {
                    Ok(()) => EffectOutcome::SendAcpPromptOk(true),
                    Err(err) => {
                        *self.last_error.lock().await = Some(err);
                        EffectOutcome::Rejected
                    }
                }
            }
            Effect::EvaluateShieldPermission => {
                let mut guard = self.pending_permission.lock().await;
                let Some(ref mut perm) = *guard else {
                    return EffectOutcome::EvaluateShieldPermissionOk(
                        ahr::ShieldPolicyOutcome::DenyAction,
                    );
                };
                let (verdict, reason) = evaluate_acp_permission_under_shield(
                    self.req.shield_level,
                    self.req.spec.permission_policy,
                    &perm.tool_name,
                    perm.tool_kind.as_deref(),
                );
                let allowed = verdict == ahr::ShieldPolicyOutcome::AllowAction;
                perm.last_reason = Some((allowed, reason));
                EffectOutcome::EvaluateShieldPermissionOk(verdict)
            }
            Effect::ReplyPermissionDecision { allow, .. } => {
                let req_id = {
                    let guard = self.pending_permission.lock().await;
                    guard.as_ref().map(|p| p.req_id.clone())
                };
                let Some(req_id) = req_id else {
                    return EffectOutcome::Rejected;
                };
                let option_id = if allow { "allow_once" } else { "reject_once" };
                match self
                    .send_jsonrpc(&json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": {
                            "outcome": {
                                "outcome": "selected",
                                "optionId": option_id,
                            }
                        }
                    }))
                    .await
                {
                    Ok(()) => EffectOutcome::ReplyPermissionDecisionOk(true),
                    Err(err) => {
                        *self.last_error.lock().await = Some(err);
                        EffectOutcome::Rejected
                    }
                }
            }
            Effect::SendAcpCancel { sess, .. } => {
                let Some(acp_sid) = sess else {
                    return EffectOutcome::Rejected;
                };
                match self
                    .send_jsonrpc(&json!({
                        "jsonrpc": "2.0",
                        "method": "session/cancel",
                        "params": { "sessionId": acp_sid }
                    }))
                    .await
                {
                    Ok(()) => EffectOutcome::SendAcpCancelOk(true),
                    Err(_) => EffectOutcome::Ambiguous,
                }
            }
            Effect::ReapAcpChild { .. } => {
                // Close stdin first so well-behaved children exit cleanly on EOF, then reap!
                *self.stdin.lock().await = None;
                *self.stdout.lock().await = None;
                let mut reaper_opt = self.reaper.lock().await.take();
                if let Some(ref mut reaper) = reaper_opt {
                    match reaper.terminate_and_reap().await {
                        Ok(_) => EffectOutcome::ReapAcpChildOk(true),
                        Err(_) => EffectOutcome::Ambiguous,
                    }
                } else {
                    EffectOutcome::ReapAcpChildOk(true)
                }
            }
        }
    }
}

async fn cancel_running_prompt(
    machine: &mut ahr::Machine<AcpHarnessStringOpaques>,
    runtime: &TurnRuntime,
) {
    if machine.state.phase == RunnerPhase::PromptInFlight {
        if !machine.state.cancel_requested {
            let _ = drive_tokio(
                machine,
                Input::StartRequestCancel,
                runtime,
                2,
                OnViolation::FailFast,
            )
            .await;
        }
        if machine.state.cancel_requested {
            let _ = drive_tokio(
                machine,
                Input::StartExecuteCancel,
                runtime,
                4,
                OnViolation::FailFast,
            )
            .await;
        }
    }
}

async fn handle_child_workspace_request(
    runtime: &TurnRuntime,
    req_id: Value,
    method: &str,
    params: &Value,
    shield_denials: &mut Vec<AcpShieldDenial>,
) {
    let deny_mutations = runtime.req.shield_level == ShieldLevel::ReadOnly
        || runtime.req.spec.permission_policy == AcpPermissionPolicy::DenyAllMutations;

    let response = match method {
        "fs/read_text_file" => {
            let path = params.get("path").and_then(Value::as_str).unwrap_or("");
            let line = params.get("line").and_then(Value::as_u64);
            let limit = params.get("limit").and_then(Value::as_u64);
            match runtime.workspace.read_text_file(path, line, limit).await {
                Ok(content) => json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": { "content": content }
                }),
                Err(err) => json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": -32001, "message": err }
                }),
            }
        }
        "fs/write_text_file" => {
            let path = params.get("path").and_then(Value::as_str).unwrap_or("");
            if deny_mutations {
                shield_denials.push(AcpShieldDenial {
                    call_id: format!("fs_write:{path}"),
                    tool_name: "fs/write_text_file".to_string(),
                    reason: "denied_by_readonly_meta_shield".to_string(),
                });
                json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": -32002, "message": "fs/write_text_file blocked by ReadOnly Meta-Shield" }
                })
            } else {
                let content = params.get("content").and_then(Value::as_str).unwrap_or("");
                match runtime.workspace.write_text_file(path, content).await {
                    Ok(_) => json!({ "jsonrpc": "2.0", "id": req_id, "result": {} }),
                    Err(err) => json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": { "code": -32001, "message": err }
                    }),
                }
            }
        }
        "terminal/create" => {
            if deny_mutations {
                shield_denials.push(AcpShieldDenial {
                    call_id: "terminal_create".to_string(),
                    tool_name: "terminal/create".to_string(),
                    reason: "denied_by_readonly_meta_shield".to_string(),
                });
                json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": -32002, "message": "terminal/create blocked by ReadOnly Meta-Shield" }
                })
            } else {
                let cmd = params.get("command").and_then(Value::as_str).unwrap_or("sh");
                let args: Vec<String> = params
                    .get("args")
                    .and_then(Value::as_array)
                    .map(|a| a.iter().filter_map(Value::as_str).map(str::to_string).collect())
                    .unwrap_or_default();
                let cwd = params.get("cwd").and_then(Value::as_str);
                match runtime.workspace.terminal_create(cmd, &args, cwd).await {
                    Ok(term_id) => json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "result": { "terminalId": term_id }
                    }),
                    Err(err) => json!({
                        "jsonrpc": "2.0",
                        "id": req_id,
                        "error": { "code": -32001, "message": err }
                    }),
                }
            }
        }
        "terminal/wait_for_exit" => {
            let tid = params
                .get("terminalId")
                .or_else(|| params.get("terminal_id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            match runtime
                .workspace
                .terminal_wait_for_exit(tid, Duration::from_secs(60))
                .await
            {
                Ok(code) => json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": { "exitCode": code }
                }),
                Err(err) => json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": -32001, "message": err }
                }),
            }
        }
        "terminal/output" => {
            let tid = params
                .get("terminalId")
                .or_else(|| params.get("terminal_id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            match runtime.workspace.terminal_output(tid).await {
                Ok(output) => json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "result": { "output": output, "truncated": false }
                }),
                Err(err) => json!({
                    "jsonrpc": "2.0",
                    "id": req_id,
                    "error": { "code": -32001, "message": err }
                }),
            }
        }
        "terminal/kill" => {
            let tid = params
                .get("terminalId")
                .or_else(|| params.get("terminal_id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let _ = runtime.workspace.terminal_kill(tid).await;
            json!({ "jsonrpc": "2.0", "id": req_id, "result": {} })
        }
        "terminal/release" => {
            let tid = params
                .get("terminalId")
                .or_else(|| params.get("terminal_id"))
                .and_then(Value::as_str)
                .unwrap_or("");
            let _ = runtime.workspace.terminal_release(tid).await;
            json!({ "jsonrpc": "2.0", "id": req_id, "result": {} })
        }
        other => json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "error": { "code": -32601, "message": format!("unsupported ACP client method `{other}`") }
        }),
    };
    let _ = runtime.send_jsonrpc(&response).await;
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

async fn read_jsonrpc_line(
    reader: &mut (dyn AsyncBufRead + Unpin + Send),
) -> Result<Option<Value>, String> {
    let mut line = String::new();
    loop {
        line.clear();
        let n = reader
            .read_line(&mut line)
            .await
            .map_err(|e| format!("failed reading ACP child stdout: {e}"))?;
        if n == 0 {
            return Ok(None);
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        // Tolerate any non-JSON diagnostic line emitted to stdout by noisy child agents
        if !trimmed.starts_with('{') {
            continue;
        }
        if let Ok(val) = serde_json::from_str::<Value>(trimmed) {
            return Ok(Some(val));
        }
    }
}
