//! Direct ILVM `episode_step_v1_tokio::drive_tokio_interruptible` execution driver for
//! Rust Host `EpisodeController` (`INV-S17`, `INV-L15`).
//!
//! Replaces the previous sidecar RV `StepMonitor` with direct execution of the Z3-proved
//! `episode_step.ilvm` Tokio driver so Rust Host, Cloudflare Workers, and Vercel Serverless
//! execute the exact same single state machine with zero sidecar drift:
//! - Every phase transition (`AcquiringLease -> LoadingWindow -> ProposingLlm ->
//!   EvaluatingShield -> ExecutingInlineTools | CommittingTurn -> Finalizing -> Settled |
//!   ParkedForCalls | SuspendedForAuth | Interrupted | NeedsReconcile`) is actually executed
//!   through `EpisodeStepAsyncPort` under `OnViolation::FailFast`.
//! - Mid-LLM `user.interrupt` is routed through `drive_tokio_interruptible` at
//!   `CheckpointFrame::V1_ProposeLlm`, dropping the streaming future and invoking
//!   `StartReleaseAbortedLease -> ReleaseFencedLease` cleanly (`INV_ES_PRECOMMIT_ABORT_RELEASES_LEASE`).

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};

use openma_core::bonds::ModelDescriptor;
use openma_core::generated::episode_step_v1::{
    AcquireErr, BeliefWindow, CommitBundle, Effect, EffectOutcome, EpisodeStep, Input, LlmTurn,
    Machine, OnViolation, ShieldRoute, ShieldVerdict, StepOutcome, StepPhase, StepReceipt,
    ThreadContext, ToolResults, UnitOpaques,
};
use openma_core::metering::AdmissionDecision;
use openma_core::pomdp::{
    ActionEffectClass, Belief, Budget, CompactionPolicy, DelegationConfig, Episode, History,
    Observation, Priors, ShieldLevel, SpeculativePrefetchKey, StatelessTransition,
    extract_latest_compaction_checkpoint, infer_action_scope, reconstruct_episode,
    reconstruct_episode_with_checkpoint, reduce_stateless_step, slice_events_for_active_window,
};
use openma_core::protocol::{SessionEventRecord, UsageEventRecord};
use openma_storage::prefetch::DEFAULT_PREFETCH_TTL_MS;
use openma_storage::{NewEventInput, ThreadHeadPatch, ThreadKey};
use tokio::sync::{Mutex, broadcast, mpsc, watch};

use super::EpisodeController;
use super::dispatch::{
    ExternalFinalizeResult, InlineExecResult, PendingExternalWait, PreparedInlineCommit,
    StepDispatchCtx,
};
use super::helpers::{
    AbortOnDrop, build_turn_history, now_ms_raw, project_belief, wait_for_user_interrupt,
    wait_lease_lost,
};
use crate::doorbell::{CmaDeltaStreamKind, DoorbellFrame, EphemeralPreviewFrame};
use crate::generated::episode_step_v1_tokio::{
    EpisodeStepAsyncPort, InterruptSignal, drive_tokio, drive_tokio_interruptible,
};
use crate::model_port::{ModelDelta, ModelTurnOutput};
use crate::ports::{EnvironmentSession, McpCatalogSnapshot};

/// Maps a Ring 1 pure `StatelessTransition` onto the Z3-proved ILVM `ShieldRoute`.
pub(super) fn classify_transition_route(transition: &StatelessTransition) -> ShieldRoute {
    match transition {
        StatelessTransition::Complete { .. } | StatelessTransition::ActivateOption { .. } => {
            ShieldRoute::Complete
        }
        StatelessTransition::Halt { .. } => ShieldRoute::Halt,
        StatelessTransition::Suspend { .. } => ShieldRoute::Suspend,
        StatelessTransition::DispatchAction { action, .. } => {
            if matches!(action.kind.as_str(), "mcp_call" | "ask_user") {
                ShieldRoute::DispatchActions
            } else {
                ShieldRoute::DispatchInlineTools
            }
        }
        StatelessTransition::DispatchBundle { actions, .. } => {
            if !actions.is_empty() && actions.iter().all(|a| a.kind == "mcp_call") {
                ShieldRoute::DispatchActions
            } else {
                ShieldRoute::DispatchInlineTools
            }
        }
    }
}

/// Control decision returned by one ILVM-driven `episode_step_v1` turn step.
pub(super) enum HostStepResult {
    /// Continue `'step_loop` (inline tools or hot-resumed external tools committed cleanly).
    Continue,
    /// `Complete` settled cleanly — run Goal-Conditioned Outcome Evaluation Gate (`INV-S16`) then break.
    CompleteForOutcomeCheck { next_budget: Budget },
    /// Exit `'step_loop` cleanly into `finalize_episode_settle` (budget exhausted, ambiguous obs, Suspend, ActivateOption).
    BreakToSettle,
    /// `user.interrupt` preempted the step — exit `'step_loop` into `finalize_episode_settle` with `Some(int_seq)`.
    Interrupted(u64),
    /// Terminal exit already handled (parked cold, halted by shield, admission denied, model error, lease lost).
    EarlyReturn,
}

/// Immutable per-episode context borrowed by `HostEpisodeStepPort`.
pub(super) struct HostStepEnv<'a> {
    pub controller: &'a EpisodeController,
    pub key: &'a ThreadKey,
    pub epoch: u64,
    pub turn_id: &'a str,
    pub base_seq: u64,
    pub parent_depth: u64,
    pub parent_shield: ShieldLevel,
    pub max_session_steps: Option<u64>,
    pub max_cost_picodollars: u64,
    pub initial_budget: Budget,
    pub descriptor: &'a ModelDescriptor,
    pub delegation_cfg: &'a DelegationConfig,
    pub delegation_tool_schemas: &'a [serde_json::Value],
    pub env_bond: &'a Arc<dyn EnvironmentSession>,
    pub effective_compaction: &'a CompactionPolicy,
    pub session_memory_store_id: Option<&'a str>,
    pub enable_ask_user: bool,
    pub turn_interrupt_floor: u64,
}

/// Mutable per-episode state mutated sequentially across ILVM effects during one step.
pub(super) struct HostStepState<'a> {
    pub mcp_ctx: &'a mut McpCatalogSnapshot,
    pub applied_seq: &'a mut u64,
    pub consumed_input_seq: &'a mut u64,
    pub cached_events: &'a mut Vec<SessionEventRecord>,
    pub interrupt_rx: &'a mut broadcast::Receiver<DoorbellFrame>,
    pub lease_lost_rx: &'a mut watch::Receiver<bool>,
}

struct LoadedWindow {
    history: History,
    episode: Episode,
    belief: Belief,
    step_index: usize,
}

struct ProposedTurn {
    turn_out: ModelTurnOutput,
    request_start_id: String,
    preview_msg_id: String,
    preview_thinking_id: String,
    thinking_preview_started: bool,
    model_usage_json: serde_json::Value,
}

enum AbortReason {
    None,
    BudgetExhausted,
    AdmissionDenied(String),
    ModelError {
        request_start_id: String,
        err: String,
    },
    InlineInterrupted(u64),
    EarlyReturn,
}

/// Cancel-safe guard that aborts spawned speculative prefetch tasks if `ProposeLlmTurn` is dropped
/// mid-stream by `drive_tokio_interruptible` on `InterruptSignal::UserInterrupt`.
struct PrefetchHandlesGuard {
    handles: Vec<tokio::task::JoinHandle<()>>,
    armed: bool,
}

impl PrefetchHandlesGuard {
    fn new() -> Self {
        Self {
            handles: Vec::new(),
            armed: true,
        }
    }

    fn push(&mut self, handle: tokio::task::JoinHandle<()>) {
        self.handles.push(handle);
    }

    fn disarm(&mut self) {
        self.armed = false;
    }
}

impl Drop for PrefetchHandlesGuard {
    fn drop(&mut self) {
        if self.armed {
            for h in self.handles.drain(..) {
                h.abort();
            }
        }
    }
}

struct HostStepScratch<'a> {
    state: HostStepState<'a>,
    loaded: Option<LoadedWindow>,
    active_request_start_id: Option<String>,
    active_attempt_id: Option<String>,
    proposed: Option<ProposedTurn>,
    transition: Option<StatelessTransition>,
    prepared_inline: Option<PreparedInlineCommit>,
    pending_external: Option<PendingExternalWait>,
    abort_reason: AbortReason,
    flow: HostStepResult,
}

struct HostEpisodeStepPort<'a> {
    env: &'a HostStepEnv<'a>,
    observed_interrupt_seq: Arc<AtomicU64>,
    lease_lost_watch: watch::Receiver<bool>,
    mu: Mutex<HostStepScratch<'a>>,
}

impl<'a> HostEpisodeStepPort<'a> {
    async fn close_non_terminal_model_span(&self, sc: &mut HostStepScratch<'a>) -> Result<(), ()> {
        let Some(ref prop) = sc.proposed else {
            return Ok(());
        };
        let t_span = self.env.controller.now_ms();
        let mut span_batch = Vec::new();
        if prop.thinking_preview_started {
            span_batch.push(NewEventInput {
                event_id: prop.preview_thinking_id.clone(),
                event_type: "agent.thinking".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "model_request_start_id": prop.request_start_id,
                    "epoch": self.env.epoch,
                }),
                is_user_input: false,
                created_at_ms: t_span,
            });
        }
        span_batch.push(NewEventInput {
            event_id: self.env.controller.next_ev_id("mreq_end"),
            event_type: "span.model_request_end".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({
                "model_request_start_id": prop.request_start_id,
                "is_error": false,
                "model_usage": prop.model_usage_json,
                "epoch": self.env.epoch,
            }),
            is_user_input: false,
            created_at_ms: t_span,
        });
        let batch_len = span_batch.len() as u64;
        let consumed = *sc.state.consumed_input_seq;
        let st = &mut sc.state;
        self.env
            .controller
            .commit_with_steering_refresh(
                self.env.key,
                self.env.epoch,
                st.applied_seq,
                st.cached_events,
                &span_batch,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(seq + batch_len),
                    next_consumed_input_seq: Some(consumed),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(self.env.turn_id.to_string()),
                    now_ms: t_span,
                },
            )
            .await
            .map_err(|_| ())
    }
}

impl EpisodeStepAsyncPort<UnitOpaques> for HostEpisodeStepPort<'_> {
    async fn execute<'b>(
        &'b self,
        effect: Effect<UnitOpaques>,
        fsm_state: &'b EpisodeStep<UnitOpaques>,
    ) -> EffectOutcome<UnitOpaques> {
        match effect {
            Effect::AcquireFencedLease => {
                let mut sc = self.mu.lock().await;
                if *sc.state.lease_lost_rx.borrow() {
                    sc.flow = HostStepResult::BreakToSettle;
                    return EffectOutcome::AcquireFencedLeaseRejected(AcquireErr::LeaseBusy);
                }
                if let Some(int_seq) = self
                    .env
                    .controller
                    .find_pending_interrupt_seq(
                        self.env.key,
                        *sc.state.applied_seq,
                        self.env.turn_interrupt_floor,
                    )
                    .await
                {
                    *sc.state.consumed_input_seq = (*sc.state.consumed_input_seq).max(int_seq);
                    sc.flow = HostStepResult::Interrupted(int_seq);
                    return EffectOutcome::AcquireFencedLeaseRejected(AcquireErr::Quiescent);
                }
                EffectOutcome::AcquireFencedLeaseOk(ThreadContext)
            }
            Effect::LoadBeliefWindow { .. } => {
                let mut sc = self.mu.lock().await;
                let latest_checkpoint =
                    extract_latest_compaction_checkpoint(sc.state.cached_events);
                let (_, active_window_events) =
                    slice_events_for_active_window(sc.state.cached_events, self.env.base_seq);
                let history = build_turn_history(&self.env.key.thread_id, &active_window_events);
                let turn_episode = reconstruct_episode(
                    self.env.turn_id.to_string(),
                    self.env.epoch,
                    self.env.parent_shield,
                    Budget::new(
                        self.env.controller.config.max_steps_per_turn,
                        self.env.max_cost_picodollars,
                    ),
                    &history,
                );
                let episode = if self.env.max_session_steps.is_some() {
                    reconstruct_episode_with_checkpoint(
                        self.env.turn_id.to_string(),
                        self.env.epoch,
                        self.env.parent_shield,
                        self.env.initial_budget,
                        latest_checkpoint.as_ref(),
                        &history,
                    )
                } else {
                    turn_episode.clone()
                };
                let step_index = turn_episode.budget.spent_steps as usize;
                if episode.terminal
                    || episode.budget.is_exhausted()
                    || step_index >= self.env.controller.config.max_steps_per_turn as usize
                {
                    sc.abort_reason = AbortReason::BudgetExhausted;
                    return EffectOutcome::Rejected;
                }

                // Governance / Billing Admission Hook check right before every LLM inference step
                if let AdmissionDecision::Deny { code, reason, .. } = self
                    .env
                    .controller
                    .admission
                    .check_admission(&crate::ports::AdmissionCheckContext {
                        workspace_id: self.env.key.workspace_id.clone(),
                        session_id: Some(self.env.key.session_id.clone()),
                        action: crate::ports::AdmissionAction::ModelInferenceStep,
                        projected_cost_picodollars: 0,
                    })
                    .await
                {
                    sc.abort_reason = AbortReason::AdmissionDenied(format!("{code}: {reason}"));
                    return EffectOutcome::Rejected;
                }

                let mut belief = project_belief(
                    &self.env.key.thread_id,
                    self.env.base_seq,
                    sc.state.cached_events,
                    self.env.effective_compaction,
                    &episode,
                    sc.state.mcp_ctx,
                    self.env.session_memory_store_id,
                    self.env.delegation_tool_schemas,
                );
                if self.env.enable_ask_user {
                    belief.projected_context["enable_ask_user"] = serde_json::Value::Bool(true);
                }
                sc.loaded = Some(LoadedWindow {
                    history,
                    episode,
                    belief,
                    step_index,
                });
                EffectOutcome::LoadBeliefWindowOk(BeliefWindow)
            }
            Effect::ProposeLlmTurn { .. } => {
                // Phase 1: commit `span.model_request_start` and record active IDs under lock,
                // then DROP lock before awaiting streaming inference so `drive_tokio_interruptible`
                // can cancel cleanly at `V1_ProposeLlm` with zero lock held across `.await`!
                let (belief, step_index, request_start_id, preview_msg_id, preview_thinking_id, attempt_id) = {
                    let mut sc_guard = self.mu.lock().await;
                    let sc = &mut *sc_guard;
                    let Some(ref loaded) = sc.loaded else {
                        sc.abort_reason = AbortReason::EarlyReturn;
                        return EffectOutcome::Rejected;
                    };
                    let belief = loaded.belief.clone();
                    let step_index = loaded.step_index;
                    let request_start_id = self.env.controller.next_ev_id("mreq");
                    let preview_msg_id = self.env.controller.next_ev_id("msg");
                    let preview_thinking_id = self.env.controller.next_ev_id("thk");
                    let attempt_id = format!("{}_step_{step_index}", self.env.turn_id);
                    let t_req_start = self.env.controller.now_ms();
                    let span_start_ev = NewEventInput {
                        event_id: request_start_id.clone(),
                        event_type: "span.model_request_start".to_string(),
                        dedupe_key: None,
                        payload: serde_json::json!({
                            "model_request_start_id": request_start_id,
                            "provider": self.env.descriptor.provider,
                            "model": self.env.descriptor.model,
                            "step_index": step_index,
                            "turn_id": self.env.turn_id,
                            "epoch": self.env.epoch,
                        }),
                        is_user_input: false,
                        created_at_ms: t_req_start,
                    };
                    let consumed = *sc.state.consumed_input_seq;
                    if self
                        .env
                        .controller
                        .commit_with_steering_refresh(
                            self.env.key,
                            self.env.epoch,
                            sc.state.applied_seq,
                            sc.state.cached_events,
                            &[span_start_ev],
                            |seq| ThreadHeadPatch {
                                expected_applied_seq: seq,
                                next_settled_seq: None,
                                next_calls_settled_seq: Some(seq + 1),
                                next_consumed_input_seq: Some(consumed),
                                next_phase: "running".to_string(),
                                next_ready_kind: "none".to_string(),
                                next_wake_at_ms: None,
                                next_open_calls_count: 0,
                                next_active_turn_id: Some(self.env.turn_id.to_string()),
                                now_ms: t_req_start,
                            },
                        )
                        .await
                        .is_err()
                    {
                        sc.abort_reason = AbortReason::EarlyReturn;
                        return EffectOutcome::Rejected;
                    }
                    sc.active_request_start_id = Some(request_start_id.clone());
                    sc.active_attempt_id = Some(attempt_id.clone());
                    (
                        belief,
                        step_index,
                        request_start_id,
                        preview_msg_id,
                        preview_thinking_id,
                        attempt_id,
                    )
                };

                // Phase 2: Stream model response (cancel-safe: if `drive_tokio_interruptible` fires
                // `InterruptSignal::UserInterrupt`, `prefetch_guard` aborts all spawned tasks on drop!).
                let pinned_epoch = self
                    .env
                    .controller
                    .prefetch
                    .current_write_epoch(&self.env.key.workspace_id, &self.env.key.session_id)
                    .await;
                let mut saw_non_epistemic = false;
                let mut msg_preview_started = false;
                let mut thinking_preview_started = false;
                let mut prefetch_guard = PrefetchHandlesGuard::new();
                let mut lease_rx = self.lease_lost_watch.clone();

                let turn_out = {
                    let prefetch_store = Arc::clone(&self.env.controller.prefetch);
                    let env_for_pf = Arc::clone(self.env.env_bond);
                    let doorbell_for_delta = Arc::clone(&self.env.controller.doorbell);
                    let ws_id = self.env.key.workspace_id.clone();
                    let sess_id = self.env.key.session_id.clone();
                    let tid_for_delta = self.env.key.thread_id.clone();
                    let req_id_for_delta = request_start_id.clone();
                    let msg_id_for_delta = preview_msg_id.clone();
                    let thk_id_for_delta = preview_thinking_id.clone();
                    let attempt_clone = attempt_id.clone();
                    let cmd_timeout = self.env.controller.config.command_timeout;
                    let enable_pf = self.env.controller.config.enable_speculative_prefetch;
                    let epoch = self.env.epoch;

                    let mut on_delta = |delta: ModelDelta| match delta {
                        ModelDelta::ThinkingStart => {
                            if !thinking_preview_started {
                                thinking_preview_started = true;
                                doorbell_for_delta.publish_ephemeral(EphemeralPreviewFrame {
                                    workspace_id: ws_id.clone(),
                                    session_id: sess_id.clone(),
                                    thread_id: tid_for_delta.clone(),
                                    epoch,
                                    stream_kind: CmaDeltaStreamKind::AgentThinking,
                                    sse_event: "event_start",
                                    payload: serde_json::json!({
                                        "type": "event_start",
                                        "session_thread_id": tid_for_delta,
                                        "model_request_start_id": req_id_for_delta,
                                        "event": {
                                            "id": thk_id_for_delta,
                                            "type": "agent.thinking",
                                        }
                                    }),
                                });
                            }
                        }
                        ModelDelta::TextDelta(chunk) => {
                            if chunk.is_empty() {
                                return;
                            }
                            if !msg_preview_started {
                                msg_preview_started = true;
                                doorbell_for_delta.publish_ephemeral(EphemeralPreviewFrame {
                                    workspace_id: ws_id.clone(),
                                    session_id: sess_id.clone(),
                                    thread_id: tid_for_delta.clone(),
                                    epoch,
                                    stream_kind: CmaDeltaStreamKind::AgentMessage,
                                    sse_event: "event_start",
                                    payload: serde_json::json!({
                                        "type": "event_start",
                                        "session_thread_id": tid_for_delta,
                                        "model_request_start_id": req_id_for_delta,
                                        "event": {
                                            "id": msg_id_for_delta,
                                            "type": "agent.message",
                                        }
                                    }),
                                });
                            }
                            doorbell_for_delta.publish_ephemeral(EphemeralPreviewFrame {
                                workspace_id: ws_id.clone(),
                                session_id: sess_id.clone(),
                                thread_id: tid_for_delta.clone(),
                                epoch,
                                stream_kind: CmaDeltaStreamKind::AgentMessage,
                                sse_event: "event_delta",
                                payload: serde_json::json!({
                                    "type": "event_delta",
                                    "session_thread_id": tid_for_delta,
                                    "event_id": msg_id_for_delta,
                                    "delta": {
                                        "type": "content_delta",
                                        "index": 0,
                                        "content": {
                                            "type": "text",
                                            "text": chunk,
                                        }
                                    }
                                }),
                            });
                        }
                        ModelDelta::ToolInputDelta { .. } => {}
                        ModelDelta::ToolCallReady(action) => {
                            if !enable_pf || saw_non_epistemic {
                                saw_non_epistemic = true;
                                return;
                            }
                            let scope = infer_action_scope(&action);
                            let is_pure_env_read = action.effect_class
                                == ActionEffectClass::Epistemic
                                && !scope.is_mutating()
                                && matches!(
                                    action.kind.as_str(),
                                    "read_file" | "list_dir" | "grep_search" | "glob_files" | "bash"
                                );
                            if !is_pure_env_read {
                                saw_non_epistemic = true;
                                return;
                            }
                            let pf = Arc::clone(&prefetch_store);
                            let env_s = Arc::clone(&env_for_pf);
                            let ws = ws_id.clone();
                            let ss = sess_id.clone();
                            let att = attempt_clone.clone();
                            prefetch_guard.push(tokio::spawn(async move {
                                let pf_key = SpeculativePrefetchKey::new(
                                    &ws,
                                    &ss,
                                    pinned_epoch,
                                    "env",
                                    &action.kind,
                                    &action.params,
                                );
                                let now = now_ms_raw();
                                if !pf
                                    .try_claim_pending(&pf_key, &att, now, DEFAULT_PREFETCH_TTL_MS)
                                    .await
                                {
                                    return;
                                }
                                let obs = env_s.step_async(&action, cmd_timeout).await;
                                match &obs {
                                    Observation::Deterministic { .. }
                                    | Observation::Noisy { .. } => {
                                        if let Ok(v) = serde_json::to_value(&obs) {
                                            pf.mark_ready(&pf_key, &att, v, now_ms_raw()).await;
                                        } else {
                                            pf.mark_failed(&pf_key, &att, now_ms_raw()).await;
                                        }
                                    }
                                    _ => {
                                        pf.mark_failed(&pf_key, &att, now_ms_raw()).await;
                                    }
                                }
                            }));
                        }
                    };

                    tokio::select! {
                        biased;
                        _ = wait_lease_lost(&mut lease_rx) => {
                            drop(prefetch_guard);
                            self.env.controller.prefetch.abort_attempt(&attempt_id).await;
                            let mut sc = self.mu.lock().await;
                            sc.abort_reason = AbortReason::EarlyReturn;
                            return EffectOutcome::Rejected;
                        }
                        res = self.env.controller.model_port.select_next_streaming(
                            self.env.descriptor,
                            &belief,
                            step_index,
                            &mut on_delta,
                        ) => match res {
                            Ok(out) => {
                                prefetch_guard.disarm();
                                out
                            }
                            Err(err) => {
                                drop(prefetch_guard);
                                self.env.controller.prefetch.abort_attempt(&attempt_id).await;
                                let mut sc = self.mu.lock().await;
                                sc.abort_reason = AbortReason::ModelError {
                                    request_start_id,
                                    err,
                                };
                                return EffectOutcome::Rejected;
                            }
                        }
                    }
                };

                // Record immutable fixed-point token & picodollar metering ledger (`usage_events`)
                if turn_out.input_tokens > 0 || turn_out.output_tokens > 0 {
                    let pricing = crate::admission::load_workspace_pricing(
                        self.env.controller.storage.as_ref(),
                        &self.env.key.workspace_id,
                    )
                    .await;
                    let cost_picodollars = pricing.estimate_turn_cost_picodollars(
                        &self.env.descriptor.provider,
                        &self.env.descriptor.model,
                        turn_out.input_tokens,
                        turn_out.output_tokens,
                        turn_out.cache_read_input_tokens,
                        turn_out.cache_creation_input_tokens,
                    );
                    let usage_ev = UsageEventRecord {
                        workspace_id: self.env.key.workspace_id.clone(),
                        usage_event_id: self.env.controller.next_ev_id("usage"),
                        session_id: self.env.key.session_id.clone(),
                        thread_id: self.env.key.thread_id.clone(),
                        provider: self.env.descriptor.provider.clone(),
                        model: self.env.descriptor.model.clone(),
                        input_tokens: turn_out.input_tokens,
                        output_tokens: turn_out.output_tokens,
                        cost_picodollars,
                        created_at_ms: self.env.controller.now_ms(),
                    };
                    let _ = self.env.controller.storage.record_usage_event(usage_ev).await;
                }

                let model_usage_json = serde_json::json!({
                    "input_tokens": turn_out.input_tokens,
                    "output_tokens": turn_out.output_tokens,
                    "cache_read_input_tokens": turn_out.cache_read_input_tokens,
                    "cache_creation_input_tokens": turn_out.cache_creation_input_tokens,
                });

                let mut sc = self.mu.lock().await;
                sc.proposed = Some(ProposedTurn {
                    turn_out,
                    request_start_id,
                    preview_msg_id,
                    preview_thinking_id,
                    thinking_preview_started,
                    model_usage_json,
                });
                EffectOutcome::ProposeLlmTurnOk(LlmTurn)
            }
            Effect::EvaluateShield { .. } => {
                let mut sc = self.mu.lock().await;
                let (history, proposal) = match (sc.loaded.as_ref(), sc.proposed.as_ref()) {
                    (Some(l), Some(p)) => (&l.history, p.turn_out.proposal.clone()),
                    _ => {
                        sc.abort_reason = AbortReason::EarlyReturn;
                        return EffectOutcome::Rejected;
                    }
                };
                let priors = Priors::default();
                let transition = reduce_stateless_step(
                    self.env.turn_id.to_string(),
                    self.env.epoch,
                    self.env.parent_shield,
                    self.env.initial_budget,
                    history,
                    &priors,
                    proposal,
                );
                sc.transition = Some(transition);
                EffectOutcome::EvaluateShieldOk(ShieldVerdict)
            }
            Effect::ClassifyShieldRoute { .. } => {
                let sc = self.mu.lock().await;
                let route = sc
                    .transition
                    .as_ref()
                    .map(classify_transition_route)
                    .unwrap_or(ShieldRoute::Unrouted);
                EffectOutcome::ClassifyShieldRouteOk(route)
            }
            Effect::ExecuteInlineTools { .. } => {
                let mut sc_guard = self.mu.lock().await;
                let sc = &mut *sc_guard;
                if self.close_non_terminal_model_span(sc).await.is_err() {
                    sc.abort_reason = AbortReason::EarlyReturn;
                    return EffectOutcome::Rejected;
                }
                let Some(transition) = sc.transition.clone() else {
                    sc.abort_reason = AbortReason::EarlyReturn;
                    return EffectOutcome::Rejected;
                };
                let episode_budget = sc
                    .loaded
                    .as_ref()
                    .map(|l| l.episode.budget)
                    .unwrap_or(self.env.initial_budget);
                let exec_res = {
                    let st = &mut sc.state;
                    let mut dctx = StepDispatchCtx {
                        key: self.env.key,
                        epoch: self.env.epoch,
                        turn_id: self.env.turn_id,
                        parent_depth: self.env.parent_depth,
                        parent_shield: self.env.parent_shield,
                        episode_budget,
                        descriptor: self.env.descriptor,
                        delegation_cfg: self.env.delegation_cfg,
                        env_bond: self.env.env_bond,
                        effective_compaction: self.env.effective_compaction,
                        session_memory_store_id: self.env.session_memory_store_id,
                        mcp_ctx: st.mcp_ctx,
                        applied_seq: st.applied_seq,
                        consumed_input_seq: st.consumed_input_seq,
                        cached_events: st.cached_events,
                        interrupt_rx: st.interrupt_rx,
                        turn_interrupt_floor: self.env.turn_interrupt_floor,
                        lease_lost_rx: st.lease_lost_rx,
                    };
                    self.env
                        .controller
                        .execute_inline_transition(&mut dctx, &transition)
                        .await
                };
                match exec_res {
                    InlineExecResult::Prepared(prepared) => {
                        sc.prepared_inline = Some(prepared);
                        EffectOutcome::ExecuteInlineToolsOk(ToolResults)
                    }
                    InlineExecResult::Interrupted {
                        int_seq,
                        is_ambiguous,
                    } => {
                        sc.abort_reason = AbortReason::InlineInterrupted(int_seq);
                        if is_ambiguous {
                            EffectOutcome::Ambiguous
                        } else {
                            EffectOutcome::Rejected
                        }
                    }
                    InlineExecResult::LeaseLost | InlineExecResult::WalCommitFailed => {
                        sc.abort_reason = AbortReason::EarlyReturn;
                        EffectOutcome::Rejected
                    }
                }
            }
            Effect::CommitInlineToolTurn { .. } => {
                let mut sc_guard = self.mu.lock().await;
                let sc = &mut *sc_guard;
                let Some(prepared) = sc.prepared_inline.take() else {
                    sc.abort_reason = AbortReason::EarlyReturn;
                    return EffectOutcome::Rejected;
                };
                let batch_len = prepared.events.len() as u64;
                if batch_len > 0 {
                    let t_now = self.env.controller.now_ms();
                    let consumed = *sc.state.consumed_input_seq;
                    if self
                        .env
                        .controller
                        .commit_with_steering_refresh(
                            self.env.key,
                            self.env.epoch,
                            sc.state.applied_seq,
                            sc.state.cached_events,
                            &prepared.events,
                            |seq| ThreadHeadPatch {
                                expected_applied_seq: seq,
                                next_settled_seq: None,
                                next_calls_settled_seq: Some(seq + batch_len),
                                next_consumed_input_seq: Some(consumed),
                                next_phase: "running".to_string(),
                                next_ready_kind: "none".to_string(),
                                next_wake_at_ms: None,
                                next_open_calls_count: 0,
                                next_active_turn_id: Some(self.env.turn_id.to_string()),
                                now_ms: t_now + 1,
                            },
                        )
                        .await
                        .is_err()
                    {
                        sc.abort_reason = AbortReason::EarlyReturn;
                        return EffectOutcome::Rejected;
                    }
                }
                sc.flow = if prepared.is_ambiguous {
                    HostStepResult::BreakToSettle
                } else {
                    HostStepResult::Continue
                };
                EffectOutcome::CommitInlineToolTurnOk(CommitBundle)
            }
            Effect::CommitRunnerTurn { route, .. } => {
                let mut sc_guard = self.mu.lock().await;
                let sc = &mut *sc_guard;
                let Some(transition) = sc.transition.clone() else {
                    sc.abort_reason = AbortReason::EarlyReturn;
                    return EffectOutcome::Rejected;
                };
                match route {
                    ShieldRoute::Complete => match transition {
                        StatelessTransition::Complete {
                            output,
                            next_episode,
                            ..
                        } => {
                            let Some(ref prop) = sc.proposed else {
                                sc.abort_reason = AbortReason::EarlyReturn;
                                return EffectOutcome::Rejected;
                            };
                            let t_now = self.env.controller.now_ms();
                            let mut final_batch = Vec::with_capacity(3);
                            if prop.thinking_preview_started {
                                final_batch.push(NewEventInput {
                                    event_id: prop.preview_thinking_id.clone(),
                                    event_type: "agent.thinking".to_string(),
                                    dedupe_key: None,
                                    payload: serde_json::json!({
                                        "model_request_start_id": prop.request_start_id,
                                        "epoch": self.env.epoch,
                                    }),
                                    is_user_input: false,
                                    created_at_ms: t_now,
                                });
                            }
                            final_batch.push(NewEventInput {
                                event_id: prop.preview_msg_id.clone(),
                                event_type: "agent.message".to_string(),
                                dedupe_key: None,
                                payload: serde_json::json!({
                                    "content": output,
                                    "model_request_start_id": prop.request_start_id,
                                    "sandbox_root": self.env.env_bond.root_display(),
                                    "env_lease_epoch": self.env.env_bond.lease_epoch(),
                                    "budget_spent_steps": next_episode.budget.spent_steps,
                                    "resumed_epoch": self.env.epoch,
                                    "epoch": self.env.epoch,
                                    "owner_id": self.env.controller.config.owner_id
                                }),
                                is_user_input: false,
                                created_at_ms: t_now,
                            });
                            final_batch.push(NewEventInput {
                                event_id: self.env.controller.next_ev_id("mreq_end"),
                                event_type: "span.model_request_end".to_string(),
                                dedupe_key: None,
                                payload: serde_json::json!({
                                    "model_request_start_id": prop.request_start_id,
                                    "is_error": false,
                                    "model_usage": prop.model_usage_json,
                                    "epoch": self.env.epoch,
                                }),
                                is_user_input: false,
                                created_at_ms: t_now,
                            });
                            let batch_len = final_batch.len() as u64;
                            let consumed = *sc.state.consumed_input_seq;
                            if self
                                .env
                                .controller
                                .commit_with_steering_refresh(
                                    self.env.key,
                                    self.env.epoch,
                                    sc.state.applied_seq,
                                    sc.state.cached_events,
                                    &final_batch,
                                    |seq| ThreadHeadPatch {
                                        expected_applied_seq: seq,
                                        next_settled_seq: None,
                                        next_calls_settled_seq: Some(seq + batch_len),
                                        next_consumed_input_seq: Some(consumed),
                                        next_phase: "running".to_string(),
                                        next_ready_kind: "none".to_string(),
                                        next_wake_at_ms: None,
                                        next_open_calls_count: 0,
                                        next_active_turn_id: Some(self.env.turn_id.to_string()),
                                        now_ms: t_now,
                                    },
                                )
                                .await
                                .is_err()
                            {
                                sc.abort_reason = AbortReason::EarlyReturn;
                                return EffectOutcome::Rejected;
                            }
                            sc.flow = HostStepResult::CompleteForOutcomeCheck {
                                next_budget: next_episode.budget,
                            };
                            EffectOutcome::CommitRunnerTurnOk(CommitBundle)
                        }
                        StatelessTransition::ActivateOption { .. } => {
                            if self.close_non_terminal_model_span(sc).await.is_err() {
                                sc.abort_reason = AbortReason::EarlyReturn;
                                return EffectOutcome::Rejected;
                            }
                            sc.flow = HostStepResult::BreakToSettle;
                            EffectOutcome::CommitRunnerTurnOk(CommitBundle)
                        }
                        _ => {
                            sc.abort_reason = AbortReason::EarlyReturn;
                            EffectOutcome::Rejected
                        }
                    },
                    ShieldRoute::Halt => {
                        let req_id = sc.proposed.as_ref().map(|p| p.request_start_id.clone());
                        let msg = match transition {
                            StatelessTransition::Halt { violation, .. } => violation.to_string(),
                            _ => "halted_by_shield".to_string(),
                        };
                        let _ = self.env.env_bond.release_and_tombstone();
                        let consumed = *sc.state.consumed_input_seq;
                        self.env
                            .controller
                            .emit_terminal_error_with_span(
                                self.env.key,
                                sc.state.applied_seq,
                                consumed,
                                self.env.epoch,
                                req_id.as_deref(),
                                &msg,
                            )
                            .await;
                        sc.flow = HostStepResult::EarlyReturn;
                        EffectOutcome::CommitRunnerTurnOk(CommitBundle)
                    }
                    ShieldRoute::Suspend => {
                        if self.close_non_terminal_model_span(sc).await.is_err() {
                            sc.abort_reason = AbortReason::EarlyReturn;
                            return EffectOutcome::Rejected;
                        }
                        sc.flow = HostStepResult::BreakToSettle;
                        EffectOutcome::CommitRunnerTurnOk(CommitBundle)
                    }
                    ShieldRoute::DispatchActions => {
                        if self.close_non_terminal_model_span(sc).await.is_err() {
                            sc.abort_reason = AbortReason::EarlyReturn;
                            return EffectOutcome::Rejected;
                        }
                        let episode_budget = sc
                            .loaded
                            .as_ref()
                            .map(|l| l.episode.budget)
                            .unwrap_or(self.env.initial_budget);
                        let committed = {
                            let st = &mut sc.state;
                            let mut dctx = StepDispatchCtx {
                                key: self.env.key,
                                epoch: self.env.epoch,
                                turn_id: self.env.turn_id,
                                parent_depth: self.env.parent_depth,
                                parent_shield: self.env.parent_shield,
                                episode_budget,
                                descriptor: self.env.descriptor,
                                delegation_cfg: self.env.delegation_cfg,
                                env_bond: self.env.env_bond,
                                effective_compaction: self.env.effective_compaction,
                                session_memory_store_id: self.env.session_memory_store_id,
                                mcp_ctx: st.mcp_ctx,
                                applied_seq: st.applied_seq,
                                consumed_input_seq: st.consumed_input_seq,
                                cached_events: st.cached_events,
                                interrupt_rx: st.interrupt_rx,
                                turn_interrupt_floor: self.env.turn_interrupt_floor,
                                lease_lost_rx: st.lease_lost_rx,
                            };
                            self.env
                                .controller
                                .commit_external_transition(&mut dctx, &transition)
                                .await
                        };
                        match committed {
                            Ok(pending) => {
                                sc.pending_external = Some(pending);
                                EffectOutcome::CommitRunnerTurnOk(CommitBundle)
                            }
                            Err(()) => {
                                sc.abort_reason = AbortReason::EarlyReturn;
                                EffectOutcome::Rejected
                            }
                        }
                    }
                    ShieldRoute::DispatchInlineTools | ShieldRoute::Unrouted => {
                        sc.abort_reason = AbortReason::EarlyReturn;
                        EffectOutcome::Rejected
                    }
                }
            }
            Effect::FinalizeSettle { .. } => {
                // Events are durably committed; `episode.rs` owns the outer multi-step loop & CAS #5 idle settle.
                EffectOutcome::FinalizeSettleOk(StepReceipt)
            }
            Effect::FinalizePark { .. } => {
                let mut sc_guard = self.mu.lock().await;
                let sc = &mut *sc_guard;
                if fsm_state.route == ShieldRoute::Suspend {
                    sc.flow = HostStepResult::BreakToSettle;
                    return EffectOutcome::FinalizeParkOk(StepReceipt);
                }
                let Some(pending) = sc.pending_external.take() else {
                    let _ = self.env.env_bond.release_and_tombstone();
                    sc.flow = HostStepResult::EarlyReturn;
                    return EffectOutcome::Rejected;
                };
                let episode_budget = sc
                    .loaded
                    .as_ref()
                    .map(|l| l.episode.budget)
                    .unwrap_or(self.env.initial_budget);
                let res = {
                    let st = &mut sc.state;
                    let mut dctx = StepDispatchCtx {
                        key: self.env.key,
                        epoch: self.env.epoch,
                        turn_id: self.env.turn_id,
                        parent_depth: self.env.parent_depth,
                        parent_shield: self.env.parent_shield,
                        episode_budget,
                        descriptor: self.env.descriptor,
                        delegation_cfg: self.env.delegation_cfg,
                        env_bond: self.env.env_bond,
                        effective_compaction: self.env.effective_compaction,
                        session_memory_store_id: self.env.session_memory_store_id,
                        mcp_ctx: st.mcp_ctx,
                        applied_seq: st.applied_seq,
                        consumed_input_seq: st.consumed_input_seq,
                        cached_events: st.cached_events,
                        interrupt_rx: st.interrupt_rx,
                        turn_interrupt_floor: self.env.turn_interrupt_floor,
                        lease_lost_rx: st.lease_lost_rx,
                    };
                    self.env
                        .controller
                        .finalize_external_wait(&mut dctx, pending)
                        .await
                };
                match res {
                    ExternalFinalizeResult::ParkedCold => {
                        let _ = self.env.env_bond.release_and_tombstone();
                        sc.flow = HostStepResult::EarlyReturn;
                        EffectOutcome::FinalizeParkOk(StepReceipt)
                    }
                    ExternalFinalizeResult::ResumedHot { is_ambiguous } => {
                        sc.flow = if is_ambiguous {
                            HostStepResult::BreakToSettle
                        } else {
                            HostStepResult::Continue
                        };
                        EffectOutcome::FinalizeParkOk(StepReceipt)
                    }
                    ExternalFinalizeResult::Failed => {
                        let _ = self.env.env_bond.release_and_tombstone();
                        sc.flow = HostStepResult::EarlyReturn;
                        EffectOutcome::Rejected
                    }
                }
            }
            Effect::ReleaseFencedLease { .. } => {
                // Mandatory ILVM pre-commit abort / interrupt cleanup (`INV_ES_PRECOMMIT_ABORT_RELEASES_LEASE`).
                let mut sc_guard = self.mu.lock().await;
                let sc = &mut *sc_guard;
                if fsm_state.interrupt_pending {
                    if let Some(att) = sc.active_attempt_id.take() {
                        self.env.controller.prefetch.abort_attempt(&att).await;
                    }
                    let int_seq = self.observed_interrupt_seq.load(Ordering::SeqCst);
                    let final_int_seq = if int_seq > 0 {
                        int_seq
                    } else {
                        self.env
                            .controller
                            .find_pending_interrupt_seq(
                                self.env.key,
                                *sc.state.applied_seq,
                                self.env.turn_interrupt_floor,
                            )
                            .await
                            .unwrap_or(*sc.state.consumed_input_seq)
                    };
                    *sc.state.consumed_input_seq = (*sc.state.consumed_input_seq).max(final_int_seq);
                    if let Some(req_id) = sc.active_request_start_id.take() {
                        let t_int = self.env.controller.now_ms();
                        let span_end_ev = NewEventInput {
                            event_id: self.env.controller.next_ev_id("mreq_end"),
                            event_type: "span.model_request_end".to_string(),
                            dedupe_key: None,
                            payload: serde_json::json!({
                                "model_request_start_id": req_id,
                                "is_error": false,
                                "interrupted": true,
                                "model_usage": {
                                    "input_tokens": 0,
                                    "output_tokens": 0,
                                    "cache_read_input_tokens": 0,
                                    "cache_creation_input_tokens": 0,
                                },
                                "epoch": self.env.epoch,
                            }),
                            is_user_input: false,
                            created_at_ms: t_int,
                        };
                        let consumed = *sc.state.consumed_input_seq;
                        let _ = self
                            .env
                            .controller
                            .commit_with_steering_refresh(
                                self.env.key,
                                self.env.epoch,
                                sc.state.applied_seq,
                                sc.state.cached_events,
                                &[span_end_ev],
                                |seq| ThreadHeadPatch {
                                    expected_applied_seq: seq,
                                    next_settled_seq: None,
                                    next_calls_settled_seq: Some(seq + 1),
                                    next_consumed_input_seq: Some(consumed),
                                    next_phase: "running".to_string(),
                                    next_ready_kind: "none".to_string(),
                                    next_wake_at_ms: None,
                                    next_open_calls_count: 0,
                                    next_active_turn_id: Some(self.env.turn_id.to_string()),
                                    now_ms: t_int,
                                },
                            )
                            .await;
                    }
                    sc.flow = HostStepResult::Interrupted(final_int_seq);
                    return EffectOutcome::ReleaseFencedLeaseOk(true);
                }

                let reason = std::mem::replace(&mut sc.abort_reason, AbortReason::None);
                match reason {
                    AbortReason::BudgetExhausted => {
                        sc.flow = HostStepResult::BreakToSettle;
                    }
                    AbortReason::AdmissionDenied(msg) => {
                        let _ = self.env.env_bond.release_and_tombstone();
                        let consumed = *sc.state.consumed_input_seq;
                        self.env
                            .controller
                            .emit_terminal_error(
                                self.env.key,
                                sc.state.applied_seq,
                                consumed,
                                self.env.epoch,
                                &msg,
                            )
                            .await;
                        sc.flow = HostStepResult::EarlyReturn;
                    }
                    AbortReason::ModelError {
                        request_start_id,
                        err,
                    } => {
                        let _ = self.env.env_bond.release_and_tombstone();
                        let consumed = *sc.state.consumed_input_seq;
                        self.env
                            .controller
                            .emit_terminal_error_with_span(
                                self.env.key,
                                sc.state.applied_seq,
                                consumed,
                                self.env.epoch,
                                Some(&request_start_id),
                                &err,
                            )
                            .await;
                        sc.flow = HostStepResult::EarlyReturn;
                    }
                    AbortReason::InlineInterrupted(int_seq) => {
                        sc.flow = HostStepResult::Interrupted(int_seq);
                    }
                    AbortReason::EarlyReturn | AbortReason::None => {
                        let _ = self.env.env_bond.release_and_tombstone();
                        sc.flow = HostStepResult::EarlyReturn;
                    }
                }
                EffectOutcome::ReleaseFencedLeaseOk(true)
            }
        }
    }
}

/// Executes ONE complete POMDP episode step strictly driven by the Z3 `PROVED_UNBOUNDED`
/// `episode_step_v1_tokio::drive_tokio_interruptible` + `StartReleaseAbortedLease` driver.
pub(super) async fn drive_host_episode_step<'a>(
    env: &'a HostStepEnv<'a>,
    state: HostStepState<'a>,
) -> HostStepResult {
    // Dedicated RAII interrupt watcher feeding `InterruptSignal::UserInterrupt` into
    // `drive_tokio_interruptible` (polled strictly while parked at `V1_ProposeLlm`).
    let (sig_tx, mut sig_rx) = mpsc::channel::<InterruptSignal>(4);
    let observed_interrupt_seq = Arc::new(AtomicU64::new(0));
    let mut watcher_doorbell = env
        .controller
        .doorbell
        .subscribe(&env.key.workspace_id, &env.key.session_id)
        .await;
    let watcher_storage = Arc::clone(&env.controller.storage);
    let watcher_key = env.key.clone();
    let watcher_floor = env.turn_interrupt_floor;
    let watcher_seq = Arc::clone(&observed_interrupt_seq);
    let _watcher_guard = AbortOnDrop(tokio::spawn(async move {
        let int_seq = wait_for_user_interrupt(
            &watcher_storage,
            &watcher_key,
            &mut watcher_doorbell,
            watcher_floor,
        )
        .await;
        watcher_seq.store(int_seq, Ordering::SeqCst);
        let _ = sig_tx.send(InterruptSignal::UserInterrupt).await;
    }));

    let lease_lost_watch = state.lease_lost_rx.clone();
    let port = HostEpisodeStepPort {
        env,
        observed_interrupt_seq,
        lease_lost_watch,
        mu: Mutex::new(HostStepScratch {
            state,
            loaded: None,
            active_request_start_id: None,
            active_attempt_id: None,
            proposed: None,
            transition: None,
            prepared_inline: None,
            pending_external: None,
            abort_reason: AbortReason::None,
            flow: HostStepResult::EarlyReturn,
        }),
    };

    let mut machine = Machine::<UnitOpaques>::new();
    let drive_res = drive_tokio_interruptible(
        &mut machine,
        Input::StartExecuteStep,
        &port,
        &mut sig_rx,
        |_, _| async { Ok(()) },
        16,
        OnViolation::FailFast,
    )
    .await;

    // Mandatory ILVM cleanup phase whenever a pre-commit abort or mid-LLM interrupt occurred.
    if machine.state.phase == StepPhase::ReleasingLease {
        let _ = drive_tokio(
            &mut machine,
            Input::StartReleaseAbortedLease,
            &port,
            4,
            OnViolation::FailFast,
        )
        .await;
    }

    debug_assert_eq!(
        machine.state.lease,
        openma_core::generated::episode_step_v1::LeaseStatus::Free,
        "INV_ES_TERMINAL_RELEASES_LEASE violated after drive_tokio_interruptible"
    );
    debug_assert_ne!(
        machine.state.outcome,
        StepOutcome::Pending,
        "INV_ES_OUTCOME_PHASE_BIJECTION: step must always reach a concrete terminal outcome"
    );

    if drive_res.is_err() && machine.state.phase == StepPhase::Idle {
        let _ = env.env_bond.release_and_tombstone();
        return HostStepResult::EarlyReturn;
    }

    let mut sc = port.mu.lock().await;
    std::mem::replace(&mut sc.flow, HostStepResult::EarlyReturn)
}

#[cfg(test)]
mod tests {
    use super::*;
    use openma_core::generated::episode_step_v1::LeaseStatus;
    use std::sync::atomic::AtomicUsize;

    struct ScriptedStepPort {
        route: ShieldRoute,
        fail_load: bool,
        block_propose_for_interrupt: bool,
        ambiguous_inline: bool,
        release_calls: AtomicUsize,
    }

    impl EpisodeStepAsyncPort<UnitOpaques> for ScriptedStepPort {
        async fn execute<'a>(
            &'a self,
            effect: Effect<UnitOpaques>,
            _state: &'a EpisodeStep<UnitOpaques>,
        ) -> EffectOutcome<UnitOpaques> {
            match effect {
                Effect::AcquireFencedLease => EffectOutcome::AcquireFencedLeaseOk(ThreadContext),
                Effect::LoadBeliefWindow { .. } => {
                    if self.fail_load {
                        EffectOutcome::Rejected
                    } else {
                        EffectOutcome::LoadBeliefWindowOk(BeliefWindow)
                    }
                }
                Effect::ProposeLlmTurn { .. } => {
                    if self.block_propose_for_interrupt {
                        tokio::time::sleep(std::time::Duration::from_secs(10)).await;
                    }
                    EffectOutcome::ProposeLlmTurnOk(LlmTurn)
                }
                Effect::EvaluateShield { .. } => EffectOutcome::EvaluateShieldOk(ShieldVerdict),
                Effect::ClassifyShieldRoute { .. } => {
                    EffectOutcome::ClassifyShieldRouteOk(self.route)
                }
                Effect::ExecuteInlineTools { .. } => {
                    if self.ambiguous_inline {
                        EffectOutcome::Ambiguous
                    } else {
                        EffectOutcome::ExecuteInlineToolsOk(ToolResults)
                    }
                }
                Effect::CommitInlineToolTurn { .. } => {
                    EffectOutcome::CommitInlineToolTurnOk(CommitBundle)
                }
                Effect::CommitRunnerTurn { .. } => EffectOutcome::CommitRunnerTurnOk(CommitBundle),
                Effect::FinalizeSettle { .. } => EffectOutcome::FinalizeSettleOk(StepReceipt),
                Effect::FinalizePark { .. } => EffectOutcome::FinalizeParkOk(StepReceipt),
                Effect::ReleaseFencedLease { .. } => {
                    self.release_calls.fetch_add(1, Ordering::SeqCst);
                    EffectOutcome::ReleaseFencedLeaseOk(true)
                }
            }
        }
    }

    #[tokio::test]
    async fn direct_episode_step_tokio_driver_verifies_all_routes_interrupt_and_mandatory_release() {
        // 1. All 5 committed routes settle directly through drive_tokio_interruptible
        for (route, exp_phase, exp_outcome) in [
            (ShieldRoute::Complete, StepPhase::Settled, StepOutcome::SettledIdle),
            (
                ShieldRoute::DispatchInlineTools,
                StepPhase::Settled,
                StepOutcome::SettledInlineTools,
            ),
            (
                ShieldRoute::DispatchActions,
                StepPhase::ParkedForCalls,
                StepOutcome::ParkedTools,
            ),
            (
                ShieldRoute::Suspend,
                StepPhase::SuspendedForAuth,
                StepOutcome::SuspendedAuth,
            ),
            (
                ShieldRoute::Halt,
                StepPhase::Settled,
                StepOutcome::HaltedByShield,
            ),
        ] {
            let port = ScriptedStepPort {
                route,
                fail_load: false,
                block_propose_for_interrupt: false,
                ambiguous_inline: false,
                release_calls: AtomicUsize::new(0),
            };
            let (_tx, mut rx) = mpsc::channel(2);
            let mut m = Machine::<UnitOpaques>::new();
            drive_tokio_interruptible(
                &mut m,
                Input::StartExecuteStep,
                &port,
                &mut rx,
                |_, _| async { Ok(()) },
                16,
                OnViolation::FailFast,
            )
            .await
            .unwrap();
            assert_eq!(m.state.phase, exp_phase);
            assert_eq!(m.state.outcome, exp_outcome);
            assert_eq!(m.state.lease, LeaseStatus::Free);
        }

        // 2. Pre-commit LoadBeliefWindow rejection MUST enter ReleasingLease and invoke ReleaseFencedLease
        let port = ScriptedStepPort {
            route: ShieldRoute::Complete,
            fail_load: true,
            block_propose_for_interrupt: false,
            ambiguous_inline: false,
            release_calls: AtomicUsize::new(0),
        };
        let (_tx, mut rx) = mpsc::channel(2);
        let mut m = Machine::<UnitOpaques>::new();
        drive_tokio_interruptible(
            &mut m,
            Input::StartExecuteStep,
            &port,
            &mut rx,
            |_, _| async { Ok(()) },
            16,
            OnViolation::FailFast,
        )
        .await
        .unwrap();
        assert_eq!(m.state.phase, StepPhase::ReleasingLease);
        drive_tokio(
            &mut m,
            Input::StartReleaseAbortedLease,
            &port,
            4,
            OnViolation::FailFast,
        )
        .await
        .unwrap();
        assert_eq!(m.state.phase, StepPhase::NeedsReconcile);
        assert_eq!(m.state.lease, LeaseStatus::Free);
        assert_eq!(port.release_calls.load(Ordering::SeqCst), 1);

        // 3. InterruptSignal::UserInterrupt preempts V1_ProposeLlm and drives ReleaseFencedLease -> Interrupted
        let port = ScriptedStepPort {
            route: ShieldRoute::Complete,
            fail_load: false,
            block_propose_for_interrupt: true,
            ambiguous_inline: false,
            release_calls: AtomicUsize::new(0),
        };
        let (tx, mut rx) = mpsc::channel(2);
        tokio::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            let _ = tx.send(InterruptSignal::UserInterrupt).await;
        });
        let mut m = Machine::<UnitOpaques>::new();
        drive_tokio_interruptible(
            &mut m,
            Input::StartExecuteStep,
            &port,
            &mut rx,
            |_, _| async { Ok(()) },
            16,
            OnViolation::FailFast,
        )
        .await
        .unwrap();
        assert_eq!(m.state.phase, StepPhase::ReleasingLease);
        assert!(m.state.interrupt_pending);
        drive_tokio(
            &mut m,
            Input::StartReleaseAbortedLease,
            &port,
            4,
            OnViolation::FailFast,
        )
        .await
        .unwrap();
        assert_eq!(m.state.phase, StepPhase::Interrupted);
        assert_eq!(m.state.outcome, StepOutcome::InterruptedByUser);
        assert_eq!(m.state.lease, LeaseStatus::Free);
        assert_eq!(port.release_calls.load(Ordering::SeqCst), 1);

        // 4. Ambiguous inline tool outcome drops lease via ReleasingLease -> NeedsReconcile
        let port = ScriptedStepPort {
            route: ShieldRoute::DispatchInlineTools,
            fail_load: false,
            block_propose_for_interrupt: false,
            ambiguous_inline: true,
            release_calls: AtomicUsize::new(0),
        };
        let (_tx, mut rx) = mpsc::channel(2);
        let mut m = Machine::<UnitOpaques>::new();
        drive_tokio_interruptible(
            &mut m,
            Input::StartExecuteStep,
            &port,
            &mut rx,
            |_, _| async { Ok(()) },
            16,
            OnViolation::FailFast,
        )
        .await
        .unwrap();
        assert_eq!(m.state.phase, StepPhase::ReleasingLease);
        drive_tokio(
            &mut m,
            Input::StartReleaseAbortedLease,
            &port,
            4,
            OnViolation::FailFast,
        )
        .await
        .unwrap();
        assert_eq!(m.state.phase, StepPhase::NeedsReconcile);
        assert!(m.state.ambiguous_pending);
        assert_eq!(m.state.lease, LeaseStatus::Free);
        assert_eq!(port.release_calls.load(Ordering::SeqCst), 1);
    }
}
