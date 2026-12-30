//! Ring 3 `EpisodeController` dispatch for external ACP Sandbox Harnesses (`OpaquePolicy`, `INV-S33`, `INV-L33`).
//!
//! Strictly decoupled from `bonds/acp-harness`: communicates exclusively through Ring 3's narrow
//! `AcpHarnessPort` trait (`crate::ports`) and Ring 1 pure `openma_core::acp_harness` primitives.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use openma_core::acp_harness::{
    AcpHarnessSpec, AcpOpaquePolicy, build_acp_recovery_context,
};
use openma_core::bonds::ModelDescriptor;
use openma_core::metering::{AdmissionDecision, estimate_turn_cost_picodollars};
use openma_core::pomdp::{Budget, OpaquePolicy, ShieldLevel};
use openma_core::protocol::{SessionEventRecord, UsageEventRecord};
use openma_storage::{NewEventInput, ThreadHeadPatch, ThreadKey};
use tokio::sync::{broadcast, mpsc, watch};

use super::EpisodeController;
use super::helpers::AbortOnDrop;
use super::step_driver::HostStepResult;
use crate::doorbell::{CmaDeltaStreamKind, DoorbellFrame, EphemeralPreviewFrame};
use crate::ports::{
    AcpHarnessPortRequest, AcpHarnessPortStreamEvent, AdmissionAction, AdmissionCheckContext,
    EnvironmentSession, McpCatalogSnapshot,
};

pub(super) struct AcpTurnExecArgs<'a> {
    pub key: &'a ThreadKey,
    pub epoch: u64,
    pub turn_id: &'a str,
    pub descriptor: &'a ModelDescriptor,
    pub acp_spec: AcpHarnessSpec,
    pub parent_shield: ShieldLevel,
    pub env_bond: &'a Arc<dyn EnvironmentSession>,
    pub mcp_ctx: &'a McpCatalogSnapshot,
    pub session_config: &'a serde_json::Value,
    pub initial_budget: Budget,
    pub turn_interrupt_floor: u64,
}

impl EpisodeController {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn run_acp_harness_turn(
        &self,
        args: AcpTurnExecArgs<'_>,
        applied_seq: &mut u64,
        consumed_input_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
        interrupt_rx: &mut broadcast::Receiver<DoorbellFrame>,
        lease_lost_rx: &mut watch::Receiver<bool>,
    ) -> HostStepResult {
        let Some(ref harness_port) = self.acp_harness_port else {
            self.emit_terminal_error(
                args.key,
                applied_seq,
                *consumed_input_seq,
                args.epoch,
                "ACP sandbox harness port is not attached (compile with feature `bond-acp-harness`)",
            )
            .await;
            return HostStepResult::EarlyReturn;
        };

        // 1. Instantiate Ring 1 `OpaquePolicy` + run Governance Admission Check
        let opaque_policy = AcpOpaquePolicy::from_spec(&args.acp_spec, args.parent_shield);
        let effective_shield = opaque_policy.declared_shield_bounds();
        if let AdmissionDecision::Deny { code, reason, .. } = self
            .admission
            .check_admission(&AdmissionCheckContext {
                workspace_id: args.key.workspace_id.clone(),
                session_id: Some(args.key.session_id.clone()),
                action: AdmissionAction::ModelInferenceStep,
                projected_cost_picodollars: 0,
            })
            .await
        {
            self.emit_terminal_error(
                args.key,
                applied_seq,
                *consumed_input_seq,
                args.epoch,
                &format!("{code}: {reason}"),
            )
            .await;
            return HostStepResult::EarlyReturn;
        }

        // 2. Locate the triggering user prompt & build canonical compaction-window recovery context
        let (last_user_seq, prompt_text) = extract_latest_user_prompt(cached_events);
        if prompt_text.trim().is_empty() {
            return HostStepResult::BreakToSettle;
        }
        let recovery_context = build_acp_recovery_context(cached_events, last_user_seq, 12_000);

        let mcp_servers = args
            .session_config
            .get("mcp_servers")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let mcp_receipt = if args.mcp_ctx.is_empty() {
            None
        } else {
            Some(serde_json::json!({
                "version": 1,
                "workspace_id": args.key.workspace_id,
                "session_id": args.key.session_id,
                "frozen_hashes": args.mcp_ctx.frozen_hashes,
                "server_routes": args.mcp_ctx.server_routes,
                "index": args.mcp_ctx.index,
            }))
        };

        // 3. Emit `span.model_request_start` via epoch-fenced CAS #4
        let req_start_id = self.next_ev_id("acpreq");
        let msg_ev_id = self.next_ev_id("acpmsg");
        let think_ev_id = self.next_ev_id("acpthk");
        let now_start = self.now_ms();
        let start_ev = NewEventInput {
            event_id: req_start_id.clone(),
            event_type: "span.model_request_start".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({
                "turn_id": args.turn_id,
                "policy_id": opaque_policy.id(),
                "shield_level": format!("{effective_shield:?}"),
                "provider": args.descriptor.provider,
                "model": args.descriptor.model,
                "adapter_id": args.acp_spec.launch.adapter_id(),
            }),
            is_user_input: false,
            created_at_ms: now_start,
        };
        if self
            .commit_with_steering_refresh(
                args.key,
                args.epoch,
                applied_seq,
                cached_events,
                &[start_ev],
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(*consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(args.turn_id.to_string()),
                    now_ms: now_start,
                },
            )
            .await
            .is_err()
        {
            return HostStepResult::EarlyReturn;
        }

        // 4. Bridge live ACP stream deltas -> FIFO SessionDoorbell ephemeral CMA frames
        let (stream_tx, mut stream_rx) = mpsc::unbounded_channel::<AcpHarnessPortStreamEvent>();
        let doorbell = Arc::clone(&self.doorbell);
        let ws_stream = args.key.workspace_id.clone();
        let sid_stream = args.key.session_id.clone();
        let tid_stream = args.key.thread_id.clone();
        let epoch_stream = args.epoch;
        let req_start_stream = req_start_id.clone();
        let msg_ev_stream = msg_ev_id.clone();
        let think_ev_stream = think_ev_id.clone();
        let forward_task = tokio::spawn(async move {
            let mut msg_started = false;
            let mut think_started = false;
            while let Some(item) = stream_rx.recv().await {
                match item {
                    AcpHarnessPortStreamEvent::AgentMessageDelta(text) => {
                        if !msg_started {
                            msg_started = true;
                            doorbell.publish_ephemeral(EphemeralPreviewFrame {
                                workspace_id: ws_stream.clone(),
                                session_id: sid_stream.clone(),
                                thread_id: tid_stream.clone(),
                                epoch: epoch_stream,
                                stream_kind: CmaDeltaStreamKind::AgentMessage,
                                sse_event: "event_start",
                                payload: serde_json::json!({
                                    "type": "event_start",
                                    "model_request_start_id": req_start_stream,
                                    "event": { "id": msg_ev_stream, "type": "agent.message" },
                                }),
                            });
                        }
                        doorbell.publish_ephemeral(EphemeralPreviewFrame {
                            workspace_id: ws_stream.clone(),
                            session_id: sid_stream.clone(),
                            thread_id: tid_stream.clone(),
                            epoch: epoch_stream,
                            stream_kind: CmaDeltaStreamKind::AgentMessage,
                            sse_event: "event_delta",
                            payload: serde_json::json!({
                                "type": "event_delta",
                                "event_id": msg_ev_stream,
                                "delta": {
                                    "type": "content_delta",
                                    "index": 0,
                                    "content": { "type": "text", "text": text }
                                }
                            }),
                        });
                    }
                    AcpHarnessPortStreamEvent::AgentThoughtDelta(text) => {
                        if !think_started {
                            think_started = true;
                            doorbell.publish_ephemeral(EphemeralPreviewFrame {
                                workspace_id: ws_stream.clone(),
                                session_id: sid_stream.clone(),
                                thread_id: tid_stream.clone(),
                                epoch: epoch_stream,
                                stream_kind: CmaDeltaStreamKind::AgentThinking,
                                sse_event: "event_start",
                                payload: serde_json::json!({
                                    "type": "event_start",
                                    "model_request_start_id": req_start_stream,
                                    "event": { "id": think_ev_stream, "type": "agent.thinking" },
                                }),
                            });
                        }
                        doorbell.publish_ephemeral(EphemeralPreviewFrame {
                            workspace_id: ws_stream.clone(),
                            session_id: sid_stream.clone(),
                            thread_id: tid_stream.clone(),
                            epoch: epoch_stream,
                            stream_kind: CmaDeltaStreamKind::AgentThinking,
                            sse_event: "event_delta",
                            payload: serde_json::json!({
                                "type": "event_delta",
                                "event_id": think_ev_stream,
                                "delta": {
                                    "type": "content_delta",
                                    "index": 0,
                                    "content": { "type": "text", "text": text }
                                }
                            }),
                        });
                    }
                    _ => {}
                }
            }
        });

        // 5. Watch `user.interrupt` (doorbell + authoritative EventLog fallback) and `lease_lost_rx` concurrently
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let interrupted_seq = Arc::new(AtomicU64::new(0));
        if let Some(existing_int) = self
            .find_pending_interrupt_seq(args.key, *applied_seq, args.turn_interrupt_floor)
            .await
        {
            interrupted_seq.store(existing_int, Ordering::SeqCst);
            cancel_tx.send_replace(true);
        }
        let mut int_rx = interrupt_rx.resubscribe();
        let mut lease_rx = lease_lost_rx.clone();
        let cancel_tx_watch = cancel_tx.clone();
        let int_seq_watch = Arc::clone(&interrupted_seq);
        let watch_thread_id = args.key.thread_id.clone();
        let watch_floor = args.turn_interrupt_floor;
        let watch_storage = Arc::clone(&self.storage);
        let watch_key = args.key.clone();
        let _cancel_watcher = AbortOnDrop(tokio::spawn(async move {
            let mut poll = tokio::time::interval(Duration::from_millis(100));
            loop {
                tokio::select! {
                    _ = lease_rx.changed() => {
                        if *lease_rx.borrow() {
                            cancel_tx_watch.send_replace(true);
                            break;
                        }
                    }
                    recv = int_rx.recv() => {
                        if let Ok(DoorbellFrame::Canonical(ev)) = recv
                            && ev.thread_id == watch_thread_id
                            && ev.event_type == "user.interrupt"
                            && ev.thread_seq > watch_floor
                        {
                            int_seq_watch.store(ev.thread_seq, Ordering::SeqCst);
                            cancel_tx_watch.send_replace(true);
                            break;
                        }
                    }
                    _ = poll.tick() => {
                        if let Ok(evs) = watch_storage.list_thread_events(&watch_key, watch_floor).await
                            && let Some(ev) = evs.iter().rev().find(|e| {
                                e.event_type == "user.interrupt" && e.thread_seq > watch_floor
                            })
                        {
                            int_seq_watch.store(ev.thread_seq, Ordering::SeqCst);
                            cancel_tx_watch.send_replace(true);
                            break;
                        }
                    }
                }
            }
        }));

        // 6. Execute ACP Sandbox Harness turn via narrow `AcpHarnessPort`
        let turn_timeout = self.config.command_timeout.max(Duration::from_secs(60));
        let port_req = AcpHarnessPortRequest {
            workspace_root: args.env_bond.root_display(),
            session_id: args.key.session_id.clone(),
            spec: args.acp_spec,
            shield_level: effective_shield,
            prompt_text,
            recovery_context,
            mcp_servers,
            mcp_receipt,
            runtime_env: args.env_bond.runtime_egress_env(),
            turn_timeout,
        };
        let run_result = harness_port
            .run_turn(port_req, cancel_rx, Some(stream_tx))
            .await;
        let _ = forward_task.await;

        if *lease_lost_rx.borrow() {
            return HostStepResult::EarlyReturn;
        }

        let out = match run_result {
            Ok(o) => o,
            Err(err) => {
                self.emit_terminal_error(
                    args.key,
                    applied_seq,
                    *consumed_input_seq,
                    args.epoch,
                    &err,
                )
                .await;
                return HostStepResult::EarlyReturn;
            }
        };

        // 7. Commit canonical events (`agent.thinking`, `agent.tool_use`/`tool_result`,
        //    `agent.message`, `span.model_request_end`) + record `usage_events`
        let now_end = self.now_ms();
        let mut commit_events: Vec<NewEventInput> = Vec::new();
        if !out.thinking_text.is_empty() {
            commit_events.push(NewEventInput {
                event_id: think_ev_id,
                event_type: "agent.thinking".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "turn_id": args.turn_id,
                    "text": out.thinking_text,
                    "content": [{ "type": "thinking", "text": out.thinking_text }],
                }),
                is_user_input: false,
                created_at_ms: now_end,
            });
        }
        for tc in &out.tool_calls {
            commit_events.push(NewEventInput {
                event_id: self.next_ev_id("acptu"),
                event_type: "agent.tool_use".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "turn_id": args.turn_id,
                    "call_id": tc.call_id,
                    "name": tc.name,
                    "kind": tc.kind,
                    "input": tc.raw_input,
                }),
                is_user_input: false,
                created_at_ms: now_end,
            });
            if tc.raw_output.is_some() || tc.output_text.is_some() || tc.status.as_deref() != Some("in_progress") {
                commit_events.push(NewEventInput {
                    event_id: self.next_ev_id("acptr"),
                    event_type: "agent.tool_result".to_string(),
                    dedupe_key: None,
                    payload: serde_json::json!({
                        "turn_id": args.turn_id,
                        "call_id": tc.call_id,
                        "name": tc.name,
                        "status": tc.status.as_deref().unwrap_or("completed"),
                        "output": tc.raw_output.clone().unwrap_or_else(|| {
                            serde_json::json!({ "text": tc.output_text.as_deref().unwrap_or("") })
                        }),
                    }),
                    is_user_input: false,
                    created_at_ms: now_end,
                });
            }
        }
        if !out.assistant_text.is_empty() {
            commit_events.push(NewEventInput {
                event_id: msg_ev_id,
                event_type: "agent.message".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "turn_id": args.turn_id,
                    "text": out.assistant_text,
                    "content": [{ "type": "text", "text": out.assistant_text }],
                    "acp_session_id": out.acp_session_id,
                }),
                is_user_input: false,
                created_at_ms: now_end,
            });
        }

        let cost_pico = estimate_turn_cost_picodollars(
            &args.descriptor.provider,
            &args.descriptor.model,
            out.usage.input_tokens,
            out.usage.output_tokens,
            out.usage.cache_read_input_tokens,
            out.usage.cache_creation_input_tokens,
        );
        commit_events.push(NewEventInput {
            event_id: self.next_ev_id("acpend"),
            event_type: "span.model_request_end".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({
                "turn_id": args.turn_id,
                "model_request_start_id": req_start_id,
                "policy_id": opaque_policy.id(),
                "stop_reason": out.stop_reason,
                "acp_session_id": out.acp_session_id,
                "resumed_native_session": out.resumed_native_session,
                "recovery_context_injected": out.recovery_context_injected,
                "child_reaped": out.child_reaped,
                "shield_denials": out.shield_denials.iter().map(|d| serde_json::json!({
                    "call_id": d.call_id,
                    "tool_name": d.tool_name,
                    "reason": d.reason,
                })).collect::<Vec<_>>(),
                "model_usage": {
                    "input_tokens": out.usage.input_tokens,
                    "output_tokens": out.usage.output_tokens,
                    "cache_read_input_tokens": out.usage.cache_read_input_tokens,
                    "cache_creation_input_tokens": out.usage.cache_creation_input_tokens,
                    "cost_picodollars": cost_pico,
                }
            }),
            is_user_input: false,
            created_at_ms: now_end,
        });

        if self
            .commit_with_steering_refresh(
                args.key,
                args.epoch,
                applied_seq,
                cached_events,
                &commit_events,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(*consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(args.turn_id.to_string()),
                    now_ms: now_end,
                },
            )
            .await
            .is_err()
        {
            return HostStepResult::EarlyReturn;
        }

        if out.usage.input_tokens > 0 || out.usage.output_tokens > 0 {
            let _ = self
                .storage
                .record_usage_event(UsageEventRecord {
                    workspace_id: args.key.workspace_id.clone(),
                    usage_event_id: self.next_ev_id("ue"),
                    session_id: args.key.session_id.clone(),
                    thread_id: args.key.thread_id.clone(),
                    provider: args.descriptor.provider.clone(),
                    model: args.descriptor.model.clone(),
                    input_tokens: out.usage.input_tokens,
                    output_tokens: out.usage.output_tokens,
                    cost_picodollars: cost_pico,
                    created_at_ms: now_end,
                })
                .await;
        }

        let int_seq = interrupted_seq.load(Ordering::SeqCst);
        if int_seq > 0 || out.stop_reason == "cancelled" {
            let eff_seq = if int_seq > 0 { int_seq } else { *applied_seq };
            return HostStepResult::Interrupted(eff_seq);
        }

        let mut next_budget = args.initial_budget;
        next_budget.spent_steps = next_budget.spent_steps.saturating_add(1);
        next_budget.spent_cost_picodollars = next_budget
            .spent_cost_picodollars
            .saturating_add(cost_pico);
        HostStepResult::CompleteForOutcomeCheck { next_budget }
    }
}

fn extract_latest_user_prompt(events: &[SessionEventRecord]) -> (u64, String) {
    for ev in events.iter().rev() {
        if ev.event_type == "user.message" {
            if let Some(t) = ev.payload.get("text").and_then(|v| v.as_str()) {
                return (ev.thread_seq, t.to_string());
            }
            if let Some(arr) = ev.payload.get("content").and_then(|v| v.as_array()) {
                let parts: Vec<&str> = arr
                    .iter()
                    .filter_map(|b| b.get("text").and_then(|v| v.as_str()))
                    .collect();
                if !parts.is_empty() {
                    return (ev.thread_seq, parts.join("\n"));
                }
            }
        }
    }
    (0, String::new())
}
