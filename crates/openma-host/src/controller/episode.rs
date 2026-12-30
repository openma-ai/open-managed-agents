//! Primary leased episode execution loop (`EpisodeController::execute_claimed_episode`):
//! drives belief projection, streaming LLM inference with speculative prefix prefetch,
//! online ILVM `episode_step_v1::Machine` RV monitoring (`StepMonitor`), delegated action/bundle
//! dispatch (`dispatch.rs`), independent outcome grading (`outcome.rs`), environment provisioning
//! (`egress_env.rs`), and dual-mode compaction & settlement (`settle.rs`).

use std::sync::Arc;
use std::time::Duration;

use openma_core::bonds::ModelDescriptor;
use openma_core::metering::AdmissionDecision;
use openma_core::pomdp::{
    ActionEffectClass, Budget, CompactionPolicy, DelegationConfig, Observation, Priors,
    ShieldLevel, SpeculativePrefetchKey, StatelessTransition, extract_active_outcome_from_events,
    extract_latest_compaction_checkpoint, infer_action_scope, parse_shield_level,
    reconstruct_episode, reconstruct_episode_with_checkpoint, reduce_stateless_step,
    slice_events_for_active_window,
};
use openma_core::protocol::UsageEventRecord;
use openma_storage::prefetch::DEFAULT_PREFETCH_TTL_MS;
use openma_storage::{NewEventInput, StorageError, ThreadHeadPatch, ThreadKey};
use tokio::sync::watch;

use super::EpisodeController;
use super::dispatch::{StepDispatchCtx, StepDispatchOutcome};
use super::helpers::{
    AbortOnDrop, build_turn_history, is_external_result_event, now_ms_raw, project_belief,
    wait_for_user_interrupt, wait_lease_lost,
};
use super::outcome::OutcomeEvalFlow;
use super::step_monitor::{StepMonitor, classify_transition_route};
use crate::doorbell::{CmaDeltaStreamKind, EphemeralPreviewFrame};
use crate::model_port::ModelDelta;
use crate::ports::EnvironmentSession;

impl EpisodeController {
    pub(super) async fn execute_claimed_episode(
        &self,
        key: &ThreadKey,
        mut base_seq: u64,
        mut applied_seq: u64,
        mut consumed_input_seq: u64,
        epoch: u64,
    ) {
        let turn_id = format!("turn_{epoch}_{}", self.now_ms());

        // Start background `renew_lease` heartbeat task guarded by RAII `AbortOnDrop`.
        let (lease_lost_tx, mut lease_lost_rx) = watch::channel(false);
        let heartbeat_storage = self.storage.clone();
        let heartbeat_key = key.clone();
        let heartbeat_owner = self.config.owner_id.clone();
        let heartbeat_ttl = self.config.lease_ttl_ms;
        let heartbeat_interval =
            Duration::from_millis(((heartbeat_ttl / 3).clamp(100, 10_000)) as u64);
        let _heartbeat_guard = AbortOnDrop(tokio::spawn(async move {
            loop {
                tokio::time::sleep(heartbeat_interval).await;
                let now = now_ms_raw();
                match heartbeat_storage
                    .renew_lease(&heartbeat_key, epoch, &heartbeat_owner, now, heartbeat_ttl)
                    .await
                {
                    Ok(_) => {}
                    Err(StorageError::LeaseFenceRejected { .. }) => {
                        let _ = lease_lost_tx.send(true);
                        break;
                    }
                    Err(_) => {}
                }
            }
        }));

        // Resolve Session, per-session CompactionPolicy, & Agent `(provider, model)` descriptor
        let (descriptor, agent_spec, session_config) = match self
            .storage
            .get_session(&key.workspace_id, &key.session_id)
            .await
            .ok()
            .flatten()
        {
            Some(sess) => {
                let (desc, spec) = match self
                    .storage
                    .get_agent(&key.workspace_id, &sess.agent_id)
                    .await
                    .ok()
                    .flatten()
                {
                    Some(agent) => (
                        ModelDescriptor {
                            provider: agent.provider,
                            model: agent.model,
                            provider_config_id: None,
                        },
                        agent.spec,
                    ),
                    None => (
                        ModelDescriptor {
                            provider: "local-demo".to_string(),
                            model: "local-demo-v2".to_string(),
                            provider_config_id: None,
                        },
                        serde_json::json!({}),
                    ),
                };
                (desc, spec, sess.config)
            }
            None => return,
        };
        let parent_depth: u64 =
            if key.thread_id.starts_with("sthr_") || key.thread_id.starts_with("eval_") {
                1
            } else {
                0
            };
        let parent_shield = agent_spec
            .get("shield_level")
            .and_then(|v| v.as_str())
            .and_then(parse_shield_level)
            .unwrap_or(ShieldLevel::Standard);
        let delegation_cfg = if parent_depth == 0 {
            DelegationConfig::from_agent_spec(&agent_spec)
        } else {
            DelegationConfig::default()
        };
        let delegation_tool_schemas = delegation_cfg.tool_schemas();
        let effective_compaction =
            CompactionPolicy::resolve_for_session(&session_config, &self.config.compaction);
        let session_memory_store_id = session_config
            .get("memory_store_id")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let enable_ask_user = agent_spec
            .get("enable_ask_user")
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
            || session_config
                .get("enable_ask_user")
                .and_then(|v| v.as_bool())
                .unwrap_or(false);

        // Refresh head under our newly acquired lease
        if let Ok(fresh) = self.storage.read_head(key).await {
            base_seq = fresh.base_seq;
            applied_seq = fresh.applied_seq;
            consumed_input_seq = consumed_input_seq.max(fresh.last_input_seq);
        }

        // Load thread event window ONCE from `base_seq` (hot SQL only when ActiveHot;
        // lazy-hydrates cold segments transparently when ColdFrozen).
        let mut cached_events = if let Some(tiering) = self.tiering_service() {
            tiering
                .read_thread_events_tiered(key, base_seq, None)
                .await
                .map(|r| r.events)
                .unwrap_or_default()
        } else {
            self.storage
                .list_thread_events(key, base_seq)
                .await
                .unwrap_or_default()
        };

        // 1. Emit `session.status_running` via epoch-fenced CAS #4
        let now = self.now_ms();
        let running_ev = NewEventInput {
            event_id: self.next_ev_id("run"),
            event_type: "session.status_running".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({
                "turn_id": turn_id,
                "epoch": epoch,
                "owner_id": self.config.owner_id,
                "provider": descriptor.provider,
                "model": descriptor.model
            }),
            is_user_input: false,
            created_at_ms: now,
        };
        if self
            .commit_with_steering_refresh(
                key,
                epoch,
                &mut applied_seq,
                &mut cached_events,
                &[running_ev],
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(turn_id.clone()),
                    now_ms: now,
                },
            )
            .await
            .is_err()
        {
            return;
        }

        // 2. Reconcile external tool results & orphaned Pragmatic WAL tool uses (`INV-S2`)
        let resumed_ext_ambiguous = match self
            .reconcile_pending_external_results(
                key,
                epoch,
                &turn_id,
                &mut applied_seq,
                &mut consumed_input_seq,
                &mut cached_events,
            )
            .await
        {
            Ok(amb) => amb,
            Err(_) => return,
        };
        let resumed_wal_ambiguous = match self
            .reconcile_orphaned_pragmatic_tool_uses(
                key,
                epoch,
                &turn_id,
                &mut applied_seq,
                &mut consumed_input_seq,
                &mut cached_events,
            )
            .await
        {
            Ok(amb) => amb,
            Err(_) => return,
        };
        let resumed_ambiguous = resumed_ext_ambiguous || resumed_wal_ambiguous;

        let mut mcp_ctx = self.load_mcp_context(key).await;

        let last_compaction_seq = cached_events
            .iter()
            .rev()
            .find(|e| e.event_type == "session.compaction")
            .map_or(0, |e| e.thread_seq);
        let explicit_compact_requested = cached_events.iter().any(|e| {
            e.event_type == "user.compact"
                && e.thread_seq > base_seq
                && e.thread_seq > last_compaction_seq
        });
        let last_idle_seq = cached_events
            .iter()
            .rev()
            .find(|e| e.event_type == "session.status_idle")
            .map_or(0, |e| e.thread_seq);
        let last_interrupt_seq = cached_events
            .iter()
            .rev()
            .find(|e| e.event_type == "user.interrupt")
            .map_or(0, |e| e.thread_seq);
        let has_new_user_message = cached_events.iter().any(|e| {
            (e.event_type == "user.message" || e.event_type == "user.define_outcome")
                && e.thread_seq > last_idle_seq
        });
        let has_new_input_after_interrupt = cached_events.iter().any(|e| {
            (e.event_type == "user.message"
                || e.event_type == "user.define_outcome"
                || is_external_result_event(&e.event_type))
                && e.thread_seq > last_idle_seq.max(last_interrupt_seq)
        });
        let is_compact_only_turn = explicit_compact_requested && !has_new_user_message;
        let is_interrupt_only_turn = last_interrupt_seq > last_idle_seq
            && !has_new_input_after_interrupt
            && !is_compact_only_turn;
        let mut interrupt_rx = self
            .doorbell
            .subscribe(&key.workspace_id, &key.session_id)
            .await;
        let turn_interrupt_floor = last_interrupt_seq;

        // 2b. Formally Verified Pre-Inference Compaction Cutover (`INV-S11`)
        self.run_pre_inference_compaction(
            key,
            epoch,
            &turn_id,
            &effective_compaction,
            explicit_compact_requested,
            resumed_ambiguous,
            &mut base_seq,
            &mut applied_seq,
            consumed_input_seq,
            &mut cached_events,
            &mut mcp_ctx,
        )
        .await;

        // 3. Provision & Claim Environment Bond session + Host Egress Proxy (`INV-SEC4`)
        let env_bond: Arc<dyn EnvironmentSession> = match self
            .provision_session_environment(key, &session_config)
            .await
        {
            Ok(b) => b,
            Err(err) => {
                self.emit_terminal_error(key, &mut applied_seq, consumed_input_seq, epoch, &err)
                    .await;
                return;
            }
        };

        // 4. Drive 100% Stateless POMDP Loop governed online by ILVM `episode_step_v1::Machine` RV
        let max_session_steps = session_config
            .get("max_session_steps")
            .and_then(|v| v.as_u64());
        let max_cost_picodollars = session_config
            .get("max_cost_picodollars")
            .and_then(|v| v.as_u64())
            .unwrap_or(1_000_000_000);
        let initial_budget = Budget::new(
            max_session_steps.unwrap_or(self.config.max_steps_per_turn),
            max_cost_picodollars,
        );
        let priors = Priors::default();
        let mut interrupted_by_seq: Option<u64> = if is_interrupt_only_turn {
            Some(last_interrupt_seq)
        } else {
            None
        };

        if !resumed_ambiguous && !is_compact_only_turn && !is_interrupt_only_turn {
            'step_loop: loop {
                if *lease_lost_rx.borrow() {
                    break;
                }
                if let Some(int_seq) = self
                    .find_pending_interrupt_seq(key, applied_seq, turn_interrupt_floor)
                    .await
                {
                    consumed_input_seq = consumed_input_seq.max(int_seq);
                    interrupted_by_seq = Some(int_seq);
                    break;
                }

                // Online ILVM `episode_step_v1::Machine` RV monitor for this step
                let Ok(mut step_monitor) = StepMonitor::begin_leased_step() else {
                    let _ = env_bond.release_and_tombstone();
                    return;
                };

                let latest_checkpoint = extract_latest_compaction_checkpoint(&cached_events);
                let (_, active_window_events) =
                    slice_events_for_active_window(&cached_events, base_seq);
                let history = build_turn_history(&key.thread_id, &active_window_events);
                let turn_episode = reconstruct_episode(
                    turn_id.clone(),
                    epoch,
                    parent_shield,
                    Budget::new(self.config.max_steps_per_turn, max_cost_picodollars),
                    &history,
                );
                let episode = if max_session_steps.is_some() {
                    reconstruct_episode_with_checkpoint(
                        turn_id.clone(),
                        epoch,
                        parent_shield,
                        initial_budget,
                        latest_checkpoint.as_ref(),
                        &history,
                    )
                } else {
                    turn_episode.clone()
                };
                let step_index = turn_episode.budget.spent_steps as usize;
                if episode.terminal
                    || episode.budget.is_exhausted()
                    || step_index >= self.config.max_steps_per_turn as usize
                {
                    break;
                }

                // Governance / Billing Admission Hook check right before every LLM inference step
                if let AdmissionDecision::Deny { code, reason, .. } = self
                    .admission
                    .check_admission(&crate::ports::AdmissionCheckContext {
                        workspace_id: key.workspace_id.clone(),
                        session_id: Some(key.session_id.clone()),
                        action: crate::ports::AdmissionAction::ModelInferenceStep,
                        projected_cost_picodollars: 0,
                    })
                    .await
                {
                    let _ = env_bond.release_and_tombstone();
                    self.emit_terminal_error(
                        key,
                        &mut applied_seq,
                        consumed_input_seq,
                        epoch,
                        &format!("{code}: {reason}"),
                    )
                    .await;
                    return;
                }

                let mut belief = project_belief(
                    &key.thread_id,
                    base_seq,
                    &cached_events,
                    &effective_compaction,
                    &episode,
                    &mcp_ctx,
                    session_memory_store_id.as_deref(),
                    &delegation_tool_schemas,
                );
                if enable_ask_user {
                    belief.projected_context["enable_ask_user"] = serde_json::Value::Bool(true);
                }
                if step_monitor.on_window_loaded().is_err() {
                    let _ = env_bond.release_and_tombstone();
                    return;
                }

                let request_start_id = self.next_ev_id("mreq");
                let preview_msg_id = self.next_ev_id("msg");
                let preview_thinking_id = self.next_ev_id("thk");
                let t_req_start = self.now_ms();
                let span_start_ev = NewEventInput {
                    event_id: request_start_id.clone(),
                    event_type: "span.model_request_start".to_string(),
                    dedupe_key: None,
                    payload: serde_json::json!({
                        "model_request_start_id": request_start_id,
                        "provider": descriptor.provider,
                        "model": descriptor.model,
                        "step_index": step_index,
                        "turn_id": turn_id,
                        "epoch": epoch,
                    }),
                    is_user_input: false,
                    created_at_ms: t_req_start,
                };
                if self
                    .commit_with_steering_refresh(
                        key,
                        epoch,
                        &mut applied_seq,
                        &mut cached_events,
                        &[span_start_ev],
                        |seq| ThreadHeadPatch {
                            expected_applied_seq: seq,
                            next_settled_seq: None,
                            next_calls_settled_seq: Some(seq + 1),
                            next_consumed_input_seq: Some(consumed_input_seq),
                            next_phase: "running".to_string(),
                            next_ready_kind: "none".to_string(),
                            next_wake_at_ms: None,
                            next_open_calls_count: 0,
                            next_active_turn_id: Some(turn_id.clone()),
                            now_ms: t_req_start,
                        },
                    )
                    .await
                    .is_err()
                {
                    let _ = step_monitor.on_llm_failed();
                    let _ = env_bond.release_and_tombstone();
                    return;
                }

                // Stream model response with ephemeral Doorbell previews, speculative prefetch (`INV-S9`),
                // and interrupt / lease-loss cancellation.
                let attempt_id = format!("{turn_id}_step_{step_index}");
                let pinned_epoch = self
                    .prefetch
                    .current_write_epoch(&key.workspace_id, &key.session_id)
                    .await;
                let mut saw_non_epistemic = false;
                let mut msg_preview_started = false;
                let mut thinking_preview_started = false;
                let mut prefetch_handles: Vec<tokio::task::JoinHandle<()>> = Vec::new();

                let turn_out = {
                    let prefetch_store = Arc::clone(&self.prefetch);
                    let env_for_pf = Arc::clone(&env_bond);
                    let doorbell_for_delta = Arc::clone(&self.doorbell);
                    let ws_id = key.workspace_id.clone();
                    let sess_id = key.session_id.clone();
                    let tid_for_delta = key.thread_id.clone();
                    let req_id_for_delta = request_start_id.clone();
                    let msg_id_for_delta = preview_msg_id.clone();
                    let thk_id_for_delta = preview_thinking_id.clone();
                    let attempt_clone = attempt_id.clone();
                    let cmd_timeout = self.config.command_timeout;
                    let enable_pf = self.config.enable_speculative_prefetch;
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
                            prefetch_handles.push(tokio::spawn(async move {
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
                        int_seq = wait_for_user_interrupt(
                            &self.storage,
                            key,
                            &mut interrupt_rx,
                            turn_interrupt_floor,
                        ) => {
                            for h in prefetch_handles {
                                h.abort();
                            }
                            self.prefetch.abort_attempt(&attempt_id).await;
                            let _ = step_monitor.on_user_interrupt();
                            consumed_input_seq = consumed_input_seq.max(int_seq);
                            let t_int = self.now_ms();
                            let span_end_ev = NewEventInput {
                                event_id: self.next_ev_id("mreq_end"),
                                event_type: "span.model_request_end".to_string(),
                                dedupe_key: None,
                                payload: serde_json::json!({
                                    "model_request_start_id": request_start_id,
                                    "is_error": false,
                                    "interrupted": true,
                                    "model_usage": {
                                        "input_tokens": 0,
                                        "output_tokens": 0,
                                        "cache_read_input_tokens": 0,
                                        "cache_creation_input_tokens": 0,
                                    },
                                    "epoch": epoch,
                                }),
                                is_user_input: false,
                                created_at_ms: t_int,
                            };
                            let _ = self
                                .commit_with_steering_refresh(
                                    key,
                                    epoch,
                                    &mut applied_seq,
                                    &mut cached_events,
                                    &[span_end_ev],
                                    |seq| ThreadHeadPatch {
                                        expected_applied_seq: seq,
                                        next_settled_seq: None,
                                        next_calls_settled_seq: Some(seq + 1),
                                        next_consumed_input_seq: Some(consumed_input_seq),
                                        next_phase: "running".to_string(),
                                        next_ready_kind: "none".to_string(),
                                        next_wake_at_ms: None,
                                        next_open_calls_count: 0,
                                        next_active_turn_id: Some(turn_id.clone()),
                                        now_ms: t_int,
                                    },
                                )
                                .await;
                            interrupted_by_seq = Some(int_seq);
                            break 'step_loop;
                        }
                        _ = wait_lease_lost(&mut lease_lost_rx) => {
                            for h in prefetch_handles {
                                h.abort();
                            }
                            self.prefetch.abort_attempt(&attempt_id).await;
                            let _ = step_monitor.on_llm_failed();
                            let _ = env_bond.release_and_tombstone();
                            return;
                        }
                        res = self.model_port.select_next_streaming(&descriptor, &belief, step_index, &mut on_delta) => match res {
                            Ok(out) => out,
                            Err(err) => {
                                for h in prefetch_handles {
                                    h.abort();
                                }
                                self.prefetch.abort_attempt(&attempt_id).await;
                                let _ = step_monitor.on_llm_failed();
                                let _ = env_bond.release_and_tombstone();
                                self.emit_terminal_error_with_span(
                                    key,
                                    &mut applied_seq,
                                    consumed_input_seq,
                                    epoch,
                                    Some(&request_start_id),
                                    &err,
                                )
                                .await;
                                return;
                            }
                        },
                    }
                };

                // Record immutable fixed-point token & picodollar metering ledger (`usage_events`)
                if turn_out.input_tokens > 0 || turn_out.output_tokens > 0 {
                    let pricing = crate::admission::load_workspace_pricing(
                        self.storage.as_ref(),
                        &key.workspace_id,
                    )
                    .await;
                    let cost_picodollars = pricing.estimate_turn_cost_picodollars(
                        &descriptor.provider,
                        &descriptor.model,
                        turn_out.input_tokens,
                        turn_out.output_tokens,
                        turn_out.cache_read_input_tokens,
                        turn_out.cache_creation_input_tokens,
                    );
                    let usage_ev = UsageEventRecord {
                        workspace_id: key.workspace_id.clone(),
                        usage_event_id: self.next_ev_id("usage"),
                        session_id: key.session_id.clone(),
                        thread_id: key.thread_id.clone(),
                        provider: descriptor.provider.clone(),
                        model: descriptor.model.clone(),
                        input_tokens: turn_out.input_tokens,
                        output_tokens: turn_out.output_tokens,
                        cost_picodollars,
                        created_at_ms: self.now_ms(),
                    };
                    let _ = self.storage.record_usage_event(usage_ev).await;
                }

                let model_usage_json = serde_json::json!({
                    "input_tokens": turn_out.input_tokens,
                    "output_tokens": turn_out.output_tokens,
                    "cache_read_input_tokens": turn_out.cache_read_input_tokens,
                    "cache_creation_input_tokens": turn_out.cache_creation_input_tokens,
                });

                let transition = reduce_stateless_step(
                    turn_id.clone(),
                    epoch,
                    parent_shield,
                    initial_budget,
                    &history,
                    &priors,
                    turn_out.proposal,
                );

                // Advance online ILVM RV monitor through `EvaluatingShield -> ClassifyShieldRoute`
                let route = classify_transition_route(&transition);
                if step_monitor.on_llm_proposed_and_routed(route).is_err() {
                    let _ = env_bond.release_and_tombstone();
                    return;
                }

                // Close model request span before tool dispatch / suspend transitions
                if !matches!(
                    transition,
                    StatelessTransition::Complete { .. } | StatelessTransition::Halt { .. }
                ) {
                    let t_span = self.now_ms();
                    let mut span_batch = Vec::new();
                    if thinking_preview_started {
                        span_batch.push(NewEventInput {
                            event_id: preview_thinking_id.clone(),
                            event_type: "agent.thinking".to_string(),
                            dedupe_key: None,
                            payload: serde_json::json!({
                                "model_request_start_id": request_start_id,
                                "epoch": epoch,
                            }),
                            is_user_input: false,
                            created_at_ms: t_span,
                        });
                    }
                    span_batch.push(NewEventInput {
                        event_id: self.next_ev_id("mreq_end"),
                        event_type: "span.model_request_end".to_string(),
                        dedupe_key: None,
                        payload: serde_json::json!({
                            "model_request_start_id": request_start_id,
                            "is_error": false,
                            "model_usage": model_usage_json,
                            "epoch": epoch,
                        }),
                        is_user_input: false,
                        created_at_ms: t_span,
                    });
                    let batch_len = span_batch.len() as u64;
                    if self
                        .commit_with_steering_refresh(
                            key,
                            epoch,
                            &mut applied_seq,
                            &mut cached_events,
                            &span_batch,
                            |seq| ThreadHeadPatch {
                                expected_applied_seq: seq,
                                next_settled_seq: None,
                                next_calls_settled_seq: Some(seq + batch_len),
                                next_consumed_input_seq: Some(consumed_input_seq),
                                next_phase: "running".to_string(),
                                next_ready_kind: "none".to_string(),
                                next_wake_at_ms: None,
                                next_open_calls_count: 0,
                                next_active_turn_id: Some(turn_id.clone()),
                                now_ms: t_span,
                            },
                        )
                        .await
                        .is_err()
                    {
                        let _ = env_bond.release_and_tombstone();
                        return;
                    }
                }

                match transition {
                    StatelessTransition::DispatchAction { action, .. } => {
                        let mut ctx = StepDispatchCtx {
                            key,
                            epoch,
                            turn_id: &turn_id,
                            parent_depth,
                            parent_shield,
                            episode_budget: episode.budget,
                            descriptor: &descriptor,
                            delegation_cfg: &delegation_cfg,
                            env_bond: &env_bond,
                            effective_compaction: &effective_compaction,
                            session_memory_store_id: session_memory_store_id.as_deref(),
                            mcp_ctx: &mut mcp_ctx,
                            applied_seq: &mut applied_seq,
                            consumed_input_seq: &mut consumed_input_seq,
                            cached_events: &mut cached_events,
                            interrupt_rx: &mut interrupt_rx,
                            turn_interrupt_floor,
                            lease_lost_rx: &mut lease_lost_rx,
                            step_monitor: &mut step_monitor,
                        };
                        match self.dispatch_single_action(&mut ctx, action).await {
                            StepDispatchOutcome::Continue => {}
                            StepDispatchOutcome::BreakLoop => break 'step_loop,
                            StepDispatchOutcome::Interrupted(int_seq) => {
                                consumed_input_seq = consumed_input_seq.max(int_seq);
                                interrupted_by_seq = Some(int_seq);
                                break 'step_loop;
                            }
                            StepDispatchOutcome::EarlyReturn => return,
                        }
                    }
                    StatelessTransition::DispatchBundle { actions, dag, .. } => {
                        let mut ctx = StepDispatchCtx {
                            key,
                            epoch,
                            turn_id: &turn_id,
                            parent_depth,
                            parent_shield,
                            episode_budget: episode.budget,
                            descriptor: &descriptor,
                            delegation_cfg: &delegation_cfg,
                            env_bond: &env_bond,
                            effective_compaction: &effective_compaction,
                            session_memory_store_id: session_memory_store_id.as_deref(),
                            mcp_ctx: &mut mcp_ctx,
                            applied_seq: &mut applied_seq,
                            consumed_input_seq: &mut consumed_input_seq,
                            cached_events: &mut cached_events,
                            interrupt_rx: &mut interrupt_rx,
                            turn_interrupt_floor,
                            lease_lost_rx: &mut lease_lost_rx,
                            step_monitor: &mut step_monitor,
                        };
                        match self.dispatch_action_bundle(&mut ctx, actions, dag).await {
                            StepDispatchOutcome::Continue => {}
                            StepDispatchOutcome::BreakLoop => break 'step_loop,
                            StepDispatchOutcome::Interrupted(int_seq) => {
                                consumed_input_seq = consumed_input_seq.max(int_seq);
                                interrupted_by_seq = Some(int_seq);
                                break 'step_loop;
                            }
                            StepDispatchOutcome::EarlyReturn => return,
                        }
                    }
                    StatelessTransition::Complete {
                        output,
                        next_episode,
                        ..
                    } => {
                        let t_now = self.now_ms();
                        let mut final_batch = Vec::with_capacity(3);
                        if thinking_preview_started {
                            final_batch.push(NewEventInput {
                                event_id: preview_thinking_id.clone(),
                                event_type: "agent.thinking".to_string(),
                                dedupe_key: None,
                                payload: serde_json::json!({
                                    "model_request_start_id": request_start_id,
                                    "epoch": epoch,
                                }),
                                is_user_input: false,
                                created_at_ms: t_now,
                            });
                        }
                        final_batch.push(NewEventInput {
                            event_id: preview_msg_id.clone(),
                            event_type: "agent.message".to_string(),
                            dedupe_key: None,
                            payload: serde_json::json!({
                                "content": output,
                                "model_request_start_id": request_start_id,
                                "sandbox_root": env_bond.root_display(),
                                "env_lease_epoch": env_bond.lease_epoch(),
                                "budget_spent_steps": next_episode.budget.spent_steps,
                                "resumed_epoch": epoch,
                                "epoch": epoch,
                                "owner_id": self.config.owner_id
                            }),
                            is_user_input: false,
                            created_at_ms: t_now,
                        });
                        final_batch.push(NewEventInput {
                            event_id: self.next_ev_id("mreq_end"),
                            event_type: "span.model_request_end".to_string(),
                            dedupe_key: None,
                            payload: serde_json::json!({
                                "model_request_start_id": request_start_id,
                                "is_error": false,
                                "model_usage": model_usage_json,
                                "epoch": epoch,
                            }),
                            is_user_input: false,
                            created_at_ms: t_now,
                        });
                        let batch_len = final_batch.len() as u64;
                        if self
                            .commit_with_steering_refresh(
                                key,
                                epoch,
                                &mut applied_seq,
                                &mut cached_events,
                                &final_batch,
                                |seq| ThreadHeadPatch {
                                    expected_applied_seq: seq,
                                    next_settled_seq: None,
                                    next_calls_settled_seq: Some(seq + batch_len),
                                    next_consumed_input_seq: Some(consumed_input_seq),
                                    next_phase: "running".to_string(),
                                    next_ready_kind: "none".to_string(),
                                    next_wake_at_ms: None,
                                    next_open_calls_count: 0,
                                    next_active_turn_id: Some(turn_id.clone()),
                                    now_ms: t_now,
                                },
                            )
                            .await
                            .is_err()
                        {
                            let _ = step_monitor.on_commit_failed(false);
                            let _ = env_bond.release_and_tombstone();
                            return;
                        }
                        if step_monitor.on_runner_turn_committed().is_err()
                            || step_monitor.on_finalized_settle().is_err()
                        {
                            let _ = env_bond.release_and_tombstone();
                            return;
                        }

                        // Goal-Conditioned Outcome Evaluation Gate (`INV-S16` / `INV-L14`)
                        if parent_depth == 0
                            && let Some(active_outcome) =
                                extract_active_outcome_from_events(&cached_events)
                        {
                            match self
                                .evaluate_active_outcome(
                                    key,
                                    epoch,
                                    &turn_id,
                                    &active_outcome,
                                    &descriptor,
                                    &agent_spec,
                                    &env_bond,
                                    &effective_compaction,
                                    session_memory_store_id.as_deref(),
                                    next_episode.budget,
                                    &mut applied_seq,
                                    &mut consumed_input_seq,
                                    &mut cached_events,
                                    &mut interrupt_rx,
                                    turn_interrupt_floor,
                                    &mut lease_lost_rx,
                                )
                                .await
                            {
                                OutcomeEvalFlow::ContinueRevision => {
                                    continue 'step_loop;
                                }
                                OutcomeEvalFlow::Settled => {
                                    break 'step_loop;
                                }
                                OutcomeEvalFlow::Interrupted(int_seq) => {
                                    consumed_input_seq = consumed_input_seq.max(int_seq);
                                    interrupted_by_seq = Some(int_seq);
                                    break 'step_loop;
                                }
                                OutcomeEvalFlow::LeaseLost => {
                                    let _ = env_bond.release_and_tombstone();
                                    return;
                                }
                            }
                        }
                        break;
                    }
                    StatelessTransition::Halt { violation, .. } => {
                        let _ = step_monitor.on_runner_turn_committed();
                        let _ = step_monitor.on_finalized_settle();
                        let _ = env_bond.release_and_tombstone();
                        self.emit_terminal_error_with_span(
                            key,
                            &mut applied_seq,
                            consumed_input_seq,
                            epoch,
                            Some(&request_start_id),
                            &violation.to_string(),
                        )
                        .await;
                        return;
                    }
                    StatelessTransition::Suspend { .. } => {
                        let _ = step_monitor.on_runner_turn_committed();
                        let _ = step_monitor.on_finalized_park();
                        break;
                    }
                    StatelessTransition::ActivateOption { .. } => {
                        let _ = step_monitor.on_runner_turn_committed();
                        let _ = step_monitor.on_finalized_settle();
                        break;
                    }
                }
            }
        }

        if *lease_lost_rx.borrow() {
            let _ = env_bond.release_and_tombstone();
            return;
        }

        // 5. Release & Tombstone Environment Bond, emit idle, settle via CAS #5, & optional HybridAsync draft
        self.finalize_episode_settle(
            key,
            epoch,
            &turn_id,
            &env_bond,
            &effective_compaction,
            interrupted_by_seq,
            &mut applied_seq,
            &mut consumed_input_seq,
            &mut cached_events,
        )
        .await;
    }
}
