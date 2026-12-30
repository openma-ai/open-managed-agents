//! Action and `ScoreboardDag` bundle dispatch arms extracted from `episode.rs`,
//! governed online by the ILVM `episode_step_v1::Machine` RV `StepMonitor`.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{
    Action, ActionEffectClass, Budget, CompactionPolicy, DelegationConfig, Observation,
    ScoreboardDag, ShieldLevel, is_delegation_action_kind,
};
use openma_core::protocol::SessionEventRecord;
use openma_storage::{NewEventInput, StorageError, ThreadHeadPatch, ThreadKey};
use tokio::sync::{broadcast, watch};

use super::EpisodeController;
use super::delegation::DelegationBatchStatus;
use super::helpers::{
    external_result_to_observation, is_external_result_event, wait_for_user_interrupt,
    wait_lease_lost,
};
use super::step_monitor::StepMonitor;
use crate::doorbell::DoorbellFrame;
use crate::ports::{EnvironmentSession, McpCatalogSnapshot};

pub(super) enum StepDispatchOutcome {
    Continue,
    BreakLoop,
    Interrupted(u64),
    EarlyReturn,
}

pub(super) struct StepDispatchCtx<'a> {
    pub key: &'a ThreadKey,
    pub epoch: u64,
    pub turn_id: &'a str,
    pub parent_depth: u64,
    pub parent_shield: ShieldLevel,
    pub episode_budget: Budget,
    pub descriptor: &'a ModelDescriptor,
    pub delegation_cfg: &'a DelegationConfig,
    pub env_bond: &'a Arc<dyn EnvironmentSession>,
    pub effective_compaction: &'a CompactionPolicy,
    pub session_memory_store_id: Option<&'a str>,
    pub mcp_ctx: &'a mut McpCatalogSnapshot,
    pub applied_seq: &'a mut u64,
    pub consumed_input_seq: &'a mut u64,
    pub cached_events: &'a mut Vec<SessionEventRecord>,
    pub interrupt_rx: &'a mut broadcast::Receiver<DoorbellFrame>,
    pub turn_interrupt_floor: u64,
    pub lease_lost_rx: &'a mut watch::Receiver<bool>,
    pub step_monitor: &'a mut StepMonitor,
}

impl EpisodeController {
    pub(super) async fn dispatch_single_action(
        &self,
        ctx: &mut StepDispatchCtx<'_>,
        action: Action,
    ) -> StepDispatchOutcome {
        if is_delegation_action_kind(&action.kind) {
            return self.dispatch_delegation_actions(ctx, &[action]).await;
        }
        if matches!(
            action.kind.as_str(),
            "memory_list" | "memory_read" | "memory_write"
        ) {
            return self.dispatch_memory_action(ctx, action).await;
        }
        if matches!(action.kind.as_str(), "web_fetch" | "web_search") {
            return self.dispatch_server_tool_action(ctx, action).await;
        }
        if matches!(action.kind.as_str(), "code_mode" | "code_mode_exec") {
            return self.dispatch_code_mode_action(ctx, action).await;
        }
        if action.kind == "tool_search" {
            return self.dispatch_tool_search_action(ctx, action).await;
        }
        if action.kind == "ask_user" {
            return self.dispatch_custom_tool_action(ctx, action).await;
        }
        if action.kind == "mcp_call" {
            return self.dispatch_mcp_single_action(ctx, action).await;
        }
        self.dispatch_env_single_action(ctx, action).await
    }

    pub(super) async fn dispatch_action_bundle(
        &self,
        ctx: &mut StepDispatchCtx<'_>,
        actions: Vec<Action>,
        dag: ScoreboardDag,
    ) -> StepDispatchOutcome {
        let all_delegation =
            !actions.is_empty() && actions.iter().all(|a| is_delegation_action_kind(&a.kind));
        let all_mcp = !actions.is_empty() && actions.iter().all(|a| a.kind == "mcp_call");
        if all_delegation {
            return self.dispatch_delegation_actions(ctx, &actions).await;
        }
        if all_mcp {
            return self.dispatch_mcp_bundle_actions(ctx, actions, dag).await;
        }
        self.dispatch_local_scoreboard_bundle_actions(ctx, actions, dag)
            .await
    }

    async fn dispatch_delegation_actions(
        &self,
        ctx: &mut StepDispatchCtx<'_>,
        actions: &[Action],
    ) -> StepDispatchOutcome {
        let outcome = self
            .execute_delegation_batch(
                ctx.key,
                ctx.epoch,
                ctx.turn_id,
                ctx.parent_depth,
                ctx.parent_shield,
                ctx.episode_budget,
                ctx.descriptor,
                ctx.delegation_cfg,
                ctx.env_bond,
                ctx.effective_compaction,
                ctx.session_memory_store_id,
                actions,
                ctx.applied_seq,
                ctx.consumed_input_seq,
                ctx.cached_events,
                ctx.interrupt_rx,
                ctx.turn_interrupt_floor,
                ctx.lease_lost_rx,
            )
            .await;
        match outcome {
            DelegationBatchStatus::Completed => {
                if ctx.step_monitor.on_inline_tools_executed().is_err()
                    || ctx.step_monitor.on_inline_turn_committed().is_err()
                    || ctx.step_monitor.on_finalized_settle().is_err()
                {
                    let _ = ctx.env_bond.release_and_tombstone();
                    return StepDispatchOutcome::EarlyReturn;
                }
                StepDispatchOutcome::Continue
            }
            DelegationBatchStatus::Interrupted(int_seq) => {
                let _ = ctx.step_monitor.on_inline_tools_failed(false);
                StepDispatchOutcome::Interrupted(int_seq)
            }
            DelegationBatchStatus::LeaseLost => {
                let _ = ctx.step_monitor.on_inline_tools_failed(false);
                let _ = ctx.env_bond.release_and_tombstone();
                StepDispatchOutcome::EarlyReturn
            }
        }
    }

    async fn dispatch_memory_action(
        &self,
        ctx: &mut StepDispatchCtx<'_>,
        action: Action,
    ) -> StepDispatchOutcome {
        let is_mutating = action.effect_class != ActionEffectClass::Epistemic;
        if is_mutating {
            // WAL-first for Pragmatic memory_write (Issue #775 / INV-S2)
            let t_wal = self.now_ms();
            let wal_use = NewEventInput {
                event_id: self.next_ev_id("tu"),
                event_type: "agent.tool_use".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "call_id": action.id,
                    "name": action.kind,
                    "effect_class": action.effect_class,
                    "input": action.params
                }),
                is_user_input: false,
                created_at_ms: t_wal,
            };
            if self
                .commit_with_steering_refresh(
                    ctx.key,
                    ctx.epoch,
                    ctx.applied_seq,
                    ctx.cached_events,
                    &[wal_use],
                    |seq| ThreadHeadPatch {
                        expected_applied_seq: seq,
                        next_settled_seq: None,
                        next_calls_settled_seq: None,
                        next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                        next_phase: "running".to_string(),
                        next_ready_kind: "none".to_string(),
                        next_wake_at_ms: None,
                        next_open_calls_count: 1,
                        next_active_turn_id: Some(ctx.turn_id.to_string()),
                        now_ms: t_wal,
                    },
                )
                .await
                .is_err()
            {
                let _ = ctx.step_monitor.on_inline_tools_failed(false);
                let _ = ctx.env_bond.release_and_tombstone();
                return StepDispatchOutcome::EarlyReturn;
            }
        }

        let obs = self
            .execute_memory_tool_action(ctx.key, ctx.session_memory_store_id, &action)
            .await;
        if ctx.step_monitor.on_inline_tools_executed().is_err() {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
        let t_now = self.now_ms();
        let batch = if is_mutating {
            vec![NewEventInput {
                event_id: self.next_ev_id("tr"),
                event_type: "agent.tool_result".to_string(),
                dedupe_key: Some(format!("res:{}", action.id)),
                payload: serde_json::json!({
                    "call_id": action.id,
                    "name": action.kind,
                    "observation": obs_json
                }),
                is_user_input: false,
                created_at_ms: t_now,
            }]
        } else {
            vec![
                NewEventInput {
                    event_id: self.next_ev_id("tu"),
                    event_type: "agent.tool_use".to_string(),
                    dedupe_key: None,
                    payload: serde_json::json!({
                        "call_id": action.id,
                        "name": action.kind,
                        "effect_class": action.effect_class,
                        "input": action.params
                    }),
                    is_user_input: false,
                    created_at_ms: t_now,
                },
                NewEventInput {
                    event_id: self.next_ev_id("tr"),
                    event_type: "agent.tool_result".to_string(),
                    dedupe_key: Some(format!("res:{}", action.id)),
                    payload: serde_json::json!({
                        "call_id": action.id,
                        "name": action.kind,
                        "observation": obs_json
                    }),
                    is_user_input: false,
                    created_at_ms: t_now,
                },
            ]
        };
        let batch_len = batch.len() as u64;
        if self
            .commit_with_steering_refresh(
                ctx.key,
                ctx.epoch,
                ctx.applied_seq,
                ctx.cached_events,
                &batch,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(seq + batch_len),
                    next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(ctx.turn_id.to_string()),
                    now_ms: t_now + 1,
                },
            )
            .await
            .is_err()
        {
            let _ = ctx.step_monitor.on_commit_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if ctx.step_monitor.on_inline_turn_committed().is_err()
            || ctx.step_monitor.on_finalized_settle().is_err()
        {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        StepDispatchOutcome::Continue
    }

    async fn dispatch_server_tool_action(
        &self,
        ctx: &mut StepDispatchCtx<'_>,
        action: Action,
    ) -> StepDispatchOutcome {
        let mut obs = self.execute_server_tool_action(ctx.key, &action).await;
        // Losslessly offload oversized web_fetch/web_search responses to `.openma/tool-outputs/`.
        if let Observation::Deterministic {
            ref mut payload, ..
        } = obs
            && let Some(raw_text) = payload
                .get("output")
                .and_then(|v| v.as_str())
                .map(str::to_string)
        {
            let decision = openma_core::tools::evaluate_tool_output_spill(
                &raw_text,
                &action.id,
                ".openma/tool-outputs",
                &openma_core::tools::ToolOutputSpillPolicy::default(),
            );
            if let openma_core::tools::ToolOutputSpillDecision::SpillToFile {
                output_file,
                full_content,
                preview,
                total_bytes,
                total_lines,
                ..
            } = decision
            {
                let write_act = Action {
                    id: format!("spill_{}", action.id),
                    kind: "write_file".to_string(),
                    effect_class: ActionEffectClass::Pragmatic,
                    estimated_cost_picodollars: 0,
                    params: serde_json::json!({
                        "path": output_file,
                        "content": full_content,
                    }),
                };
                let write_obs = ctx
                    .env_bond
                    .step_async(&write_act, self.config.command_timeout)
                    .await;
                if matches!(write_obs, Observation::Deterministic { .. }) {
                    payload["output"] = serde_json::Value::String(preview);
                    payload["offloaded_to_file"] = serde_json::Value::Bool(true);
                    payload["output_file"] = serde_json::Value::String(output_file);
                    payload["total_bytes"] = serde_json::json!(total_bytes);
                    payload["total_lines"] = serde_json::json!(total_lines);
                }
            }
        }
        let is_ambiguous = matches!(obs, Observation::Ambiguous { .. });
        if ctx.step_monitor.on_inline_tools_executed().is_err() {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
        let t_now = self.now_ms();
        let batch = vec![
            NewEventInput {
                event_id: self.next_ev_id("tu"),
                event_type: "agent.tool_use".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "call_id": action.id,
                    "name": action.kind,
                    "effect_class": action.effect_class,
                    "input": action.params
                }),
                is_user_input: false,
                created_at_ms: t_now,
            },
            NewEventInput {
                event_id: self.next_ev_id("tr"),
                event_type: "agent.tool_result".to_string(),
                dedupe_key: Some(format!("res:{}", action.id)),
                payload: serde_json::json!({
                    "call_id": action.id,
                    "name": action.kind,
                    "observation": obs_json
                }),
                is_user_input: false,
                created_at_ms: t_now,
            },
        ];
        if self
            .commit_with_steering_refresh(
                ctx.key,
                ctx.epoch,
                ctx.applied_seq,
                ctx.cached_events,
                &batch,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(seq + 2),
                    next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(ctx.turn_id.to_string()),
                    now_ms: t_now + 1,
                },
            )
            .await
            .is_err()
        {
            let _ = ctx.step_monitor.on_commit_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if ctx.step_monitor.on_inline_turn_committed().is_err()
            || ctx.step_monitor.on_finalized_settle().is_err()
        {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if is_ambiguous {
            StepDispatchOutcome::BreakLoop
        } else {
            StepDispatchOutcome::Continue
        }
    }

    async fn dispatch_code_mode_action(
        &self,
        ctx: &mut StepDispatchCtx<'_>,
        action: Action,
    ) -> StepDispatchOutcome {
        let t_wal = self.now_ms();
        let wal_use = NewEventInput {
            event_id: self.next_ev_id("tu"),
            event_type: "agent.tool_use".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({
                "call_id": action.id,
                "name": action.kind,
                "effect_class": action.effect_class,
                "input": action.params
            }),
            is_user_input: false,
            created_at_ms: t_wal,
        };
        if self
            .commit_with_steering_refresh(
                ctx.key,
                ctx.epoch,
                ctx.applied_seq,
                ctx.cached_events,
                &[wal_use],
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 1,
                    next_active_turn_id: Some(ctx.turn_id.to_string()),
                    now_ms: t_wal,
                },
            )
            .await
            .is_err()
        {
            let _ = ctx.step_monitor.on_inline_tools_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        let obs = self
            .execute_code_mode_action(ctx.key, ctx.epoch, &action)
            .await;
        let is_ambiguous = matches!(obs, Observation::Ambiguous { .. });
        if ctx.step_monitor.on_inline_tools_executed().is_err() {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
        let t_now = self.now_ms();
        let res_ev = NewEventInput {
            event_id: self.next_ev_id("tr"),
            event_type: "agent.tool_result".to_string(),
            dedupe_key: Some(format!("res:{}", action.id)),
            payload: serde_json::json!({
                "call_id": action.id,
                "name": action.kind,
                "observation": obs_json
            }),
            is_user_input: false,
            created_at_ms: t_now,
        };
        if self
            .commit_with_steering_refresh(
                ctx.key,
                ctx.epoch,
                ctx.applied_seq,
                ctx.cached_events,
                &[res_ev],
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(seq + 1),
                    next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(ctx.turn_id.to_string()),
                    now_ms: t_now + 1,
                },
            )
            .await
            .is_err()
        {
            let _ = ctx.step_monitor.on_commit_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if ctx.step_monitor.on_inline_turn_committed().is_err()
            || ctx.step_monitor.on_finalized_settle().is_err()
        {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if is_ambiguous {
            StepDispatchOutcome::BreakLoop
        } else {
            StepDispatchOutcome::Continue
        }
    }

    async fn dispatch_tool_search_action(
        &self,
        ctx: &mut StepDispatchCtx<'_>,
        action: Action,
    ) -> StepDispatchOutcome {
        let query = action
            .params
            .get("query")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        let limit = action
            .params
            .get("limit")
            .and_then(|v| v.as_u64())
            .unwrap_or(5) as usize;
        let unlocked = self
            .mcp_port
            .as_ref()
            .map(|p| p.search_tools(ctx.mcp_ctx, query, limit))
            .unwrap_or_default();
        if ctx.step_monitor.on_inline_tools_executed().is_err() {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        let obs = Observation::Deterministic {
            action_id: action.id.clone(),
            payload: serde_json::json!({
                "query": query,
                "matches": unlocked,
                "activated_tools": ctx.mcp_ctx.activated_tools
            }),
            cost_picodollars: 0,
        };
        let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
        let t_now = self.now_ms();
        let batch = vec![
            NewEventInput {
                event_id: self.next_ev_id("tu"),
                event_type: "agent.tool_use".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "call_id": action.id,
                    "name": "tool_search",
                    "effect_class": action.effect_class,
                    "input": action.params
                }),
                is_user_input: false,
                created_at_ms: t_now,
            },
            NewEventInput {
                event_id: self.next_ev_id("tr"),
                event_type: "agent.tool_result".to_string(),
                dedupe_key: Some(format!("res:{}", action.id)),
                payload: serde_json::json!({
                    "call_id": action.id,
                    "name": "tool_search",
                    "observation": obs_json
                }),
                is_user_input: false,
                created_at_ms: t_now,
            },
        ];
        if self
            .commit_with_steering_refresh(
                ctx.key,
                ctx.epoch,
                ctx.applied_seq,
                ctx.cached_events,
                &batch,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(seq + 2),
                    next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(ctx.turn_id.to_string()),
                    now_ms: t_now + 1,
                },
            )
            .await
            .is_err()
        {
            let _ = ctx.step_monitor.on_commit_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if ctx.step_monitor.on_inline_turn_committed().is_err()
            || ctx.step_monitor.on_finalized_settle().is_err()
        {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        StepDispatchOutcome::Continue
    }

    /// Parks interactive opt-in tools (such as `ask_user`) via `agent.custom_tool_use` +
    /// Cold Hibernation (`RequiresAction` / `park_thread_for_calls`), waking cleanly when the
    /// client posts `user.custom_tool_result`.
    async fn dispatch_custom_tool_action(
        &self,
        ctx: &mut StepDispatchCtx<'_>,
        action: Action,
    ) -> StepDispatchOutcome {
        let doorbell_rx = self
            .doorbell
            .subscribe(&ctx.key.workspace_id, &ctx.key.session_id)
            .await;
        let t_call = self.now_ms();
        let use_ev = NewEventInput {
            event_id: self.next_ev_id("ctu"),
            event_type: "agent.custom_tool_use".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({
                "call_id": action.id,
                "name": action.kind,
                "tool_name": action.kind,
                "input": action.params,
                "effect_class": action.effect_class,
            }),
            is_user_input: false,
            created_at_ms: t_call,
        };
        if self
            .commit_with_steering_refresh(
                ctx.key,
                ctx.epoch,
                ctx.applied_seq,
                ctx.cached_events,
                &[use_ev],
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                    next_phase: "waiting_tools".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 1,
                    next_active_turn_id: Some(ctx.turn_id.to_string()),
                    now_ms: t_call,
                },
            )
            .await
            .is_err()
        {
            let _ = ctx.step_monitor.on_commit_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if ctx.step_monitor.on_runner_turn_committed().is_err() {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        let wait_after_seq = *ctx.applied_seq;

        let wait_res = self
            .hot_wait_for_external_result(
                ctx.key,
                &action.id,
                wait_after_seq,
                doorbell_rx,
                ctx.lease_lost_rx,
            )
            .await;
        let Ok(mut opt_result_ev) = wait_res else {
            let _ = ctx.step_monitor.on_finalize_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        };

        if opt_result_ev.is_none() {
            for _ in 0..3 {
                match self
                    .storage
                    .park_thread_for_calls(
                        ctx.key,
                        &self.config.owner_id,
                        ctx.epoch,
                        *ctx.applied_seq,
                        *ctx.consumed_input_seq,
                        1,
                        self.now_ms(),
                    )
                    .await
                {
                    Ok(_) => {
                        let _ = ctx.step_monitor.on_finalized_park();
                        let _ = ctx.env_bond.release_and_tombstone();
                        return StepDispatchOutcome::EarlyReturn;
                    }
                    Err(StorageError::CasConflict { .. }) => {
                        if let Ok(delta) = self
                            .storage
                            .list_thread_events(ctx.key, wait_after_seq)
                            .await
                            && let Some(found) = delta.iter().find(|e| {
                                is_external_result_event(&e.event_type)
                                    && e.payload.get("call_id").and_then(|v| v.as_str())
                                        == Some(action.id.as_str())
                            })
                        {
                            opt_result_ev = Some(found.clone());
                            break;
                        }
                        if let Ok(fresh) = self.storage.read_head(ctx.key).await {
                            *ctx.applied_seq = fresh.applied_seq;
                        } else {
                            let _ = ctx.step_monitor.on_finalize_failed(false);
                            let _ = ctx.env_bond.release_and_tombstone();
                            return StepDispatchOutcome::EarlyReturn;
                        }
                    }
                    Err(_) => {
                        let _ = ctx.step_monitor.on_finalize_failed(false);
                        let _ = ctx.env_bond.release_and_tombstone();
                        return StepDispatchOutcome::EarlyReturn;
                    }
                }
            }
        }

        let Some(res_ev) = opt_result_ev else {
            let _ = ctx.step_monitor.on_finalize_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        };
        if let Ok(fresh) = self.storage.read_head(ctx.key).await {
            if let Ok(delta) = self
                .storage
                .list_thread_events(ctx.key, *ctx.applied_seq)
                .await
            {
                for ev in delta {
                    if ev.thread_seq > ctx.cached_events.last().map_or(0, |e| e.thread_seq) {
                        ctx.cached_events.push(ev);
                    }
                }
            }
            *ctx.applied_seq = fresh.applied_seq;
        }
        *ctx.consumed_input_seq = (*ctx.consumed_input_seq).max(res_ev.thread_seq);

        let obs = external_result_to_observation(&action.id, &res_ev.payload);
        let is_ambiguous = matches!(obs, Observation::Ambiguous { .. });
        let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
        let t_res = self.now_ms();
        let agent_res_ev = NewEventInput {
            event_id: self.next_ev_id("tr"),
            event_type: "agent.tool_result".to_string(),
            dedupe_key: Some(format!("res:{}", action.id)),
            payload: serde_json::json!({
                "call_id": action.id,
                "name": action.kind,
                "observation": obs_json,
            }),
            is_user_input: false,
            created_at_ms: t_res,
        };
        if self
            .commit_with_steering_refresh(
                ctx.key,
                ctx.epoch,
                ctx.applied_seq,
                ctx.cached_events,
                &[agent_res_ev],
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(seq + 1),
                    next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(ctx.turn_id.to_string()),
                    now_ms: t_res,
                },
            )
            .await
            .is_err()
        {
            let _ = ctx.step_monitor.on_finalize_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if ctx.step_monitor.on_finalized_park().is_err() {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if is_ambiguous {
            StepDispatchOutcome::BreakLoop
        } else {
            StepDispatchOutcome::Continue
        }
    }

    async fn dispatch_mcp_single_action(
        &self,
        ctx: &mut StepDispatchCtx<'_>,
        action: Action,
    ) -> StepDispatchOutcome {
        let server_name = action
            .params
            .get("server_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let tool_name = action
            .params
            .get("tool_name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string();
        let route = action
            .params
            .get("route")
            .and_then(|v| v.as_str())
            .map(str::to_string)
            .or_else(|| ctx.mcp_ctx.server_routes.get(&server_name).cloned())
            .unwrap_or_else(|| "cloud".to_string());
        let arguments = action
            .params
            .get("arguments")
            .cloned()
            .unwrap_or_else(|| serde_json::json!({}));

        let doorbell_rx = self
            .doorbell
            .subscribe(&ctx.key.workspace_id, &ctx.key.session_id)
            .await;
        let t_call = self.now_ms();
        let use_ev = NewEventInput {
            event_id: self.next_ev_id("mcp_use"),
            event_type: "agent.mcp_tool_use".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({
                "call_id": action.id,
                "server_name": server_name,
                "tool_name": tool_name,
                "route": route,
                "arguments": arguments,
                "effect_class": action.effect_class
            }),
            is_user_input: false,
            created_at_ms: t_call,
        };
        if self
            .commit_with_steering_refresh(
                ctx.key,
                ctx.epoch,
                ctx.applied_seq,
                ctx.cached_events,
                &[use_ev],
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                    next_phase: "waiting_tools".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 1,
                    next_active_turn_id: Some(ctx.turn_id.to_string()),
                    now_ms: t_call,
                },
            )
            .await
            .is_err()
        {
            let _ = ctx.step_monitor.on_commit_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if ctx.step_monitor.on_runner_turn_committed().is_err() {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        let wait_after_seq = *ctx.applied_seq;

        if let Some(mcp_port) = &self.mcp_port {
            mcp_port
                .bump_call_demand(&ctx.key.workspace_id, &ctx.key.session_id, &route, t_call)
                .await;
            self.mcp_wake.notify_one();
        }

        // Step A: Short in-memory Hot Wait for fast tools
        let wait_res = self
            .hot_wait_for_external_result(
                ctx.key,
                &action.id,
                wait_after_seq,
                doorbell_rx,
                ctx.lease_lost_rx,
            )
            .await;
        let Ok(mut opt_result_ev) = wait_res else {
            let _ = ctx.step_monitor.on_finalize_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        };

        // Step B: Hot-wait expired -> gracefully park into Cold Hibernation (`RequiresAction`)
        if opt_result_ev.is_none() {
            for _ in 0..3 {
                match self
                    .storage
                    .park_thread_for_calls(
                        ctx.key,
                        &self.config.owner_id,
                        ctx.epoch,
                        *ctx.applied_seq,
                        *ctx.consumed_input_seq,
                        1,
                        self.now_ms(),
                    )
                    .await
                {
                    Ok(_) => {
                        let _ = ctx.step_monitor.on_finalized_park();
                        let _ = ctx.env_bond.release_and_tombstone();
                        return StepDispatchOutcome::EarlyReturn;
                    }
                    Err(StorageError::CasConflict { .. }) => {
                        if let Ok(delta) = self
                            .storage
                            .list_thread_events(ctx.key, wait_after_seq)
                            .await
                        {
                            if let Some(found) = delta.iter().find(|e| {
                                is_external_result_event(&e.event_type)
                                    && e.payload.get("call_id").and_then(|v| v.as_str())
                                        == Some(action.id.as_str())
                            }) {
                                opt_result_ev = Some(found.clone());
                                break;
                            }
                            for ev in delta {
                                if ev.thread_seq
                                    > ctx.cached_events.last().map_or(0, |e| e.thread_seq)
                                {
                                    ctx.cached_events.push(ev);
                                }
                            }
                        }
                        if let Ok(fresh) = self.storage.read_head(ctx.key).await {
                            *ctx.applied_seq = fresh.applied_seq;
                        } else {
                            let _ = ctx.step_monitor.on_finalize_failed(false);
                            let _ = ctx.env_bond.release_and_tombstone();
                            return StepDispatchOutcome::EarlyReturn;
                        }
                    }
                    Err(_) => {
                        let _ = ctx.step_monitor.on_finalize_failed(false);
                        let _ = ctx.env_bond.release_and_tombstone();
                        return StepDispatchOutcome::EarlyReturn;
                    }
                }
            }
        }

        // Result arrived hot! Sync EventLog delta and emit `agent.mcp_tool_result`
        let Some(res_ev) = opt_result_ev else {
            let _ = ctx.step_monitor.on_finalize_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        };
        if let Ok(fresh) = self.storage.read_head(ctx.key).await {
            if let Ok(delta) = self
                .storage
                .list_thread_events(ctx.key, *ctx.applied_seq)
                .await
            {
                for ev in delta {
                    if ev.thread_seq > ctx.cached_events.last().map_or(0, |e| e.thread_seq) {
                        ctx.cached_events.push(ev);
                    }
                }
            }
            *ctx.applied_seq = fresh.applied_seq;
        }
        *ctx.consumed_input_seq = (*ctx.consumed_input_seq).max(res_ev.thread_seq);

        let obs = external_result_to_observation(&action.id, &res_ev.payload);
        let is_ambiguous = matches!(obs, Observation::Ambiguous { .. });
        let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
        let t_res = self.now_ms();
        let agent_res_ev = NewEventInput {
            event_id: self.next_ev_id("mcp_res"),
            event_type: "agent.mcp_tool_result".to_string(),
            dedupe_key: Some(format!("agent_mcp_res:{}", action.id)),
            payload: serde_json::json!({
                "call_id": action.id,
                "server_name": server_name,
                "tool_name": tool_name,
                "observation": obs_json
            }),
            is_user_input: false,
            created_at_ms: t_res,
        };
        if self
            .commit_with_steering_refresh(
                ctx.key,
                ctx.epoch,
                ctx.applied_seq,
                ctx.cached_events,
                &[agent_res_ev],
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(seq + 1),
                    next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(ctx.turn_id.to_string()),
                    now_ms: t_res,
                },
            )
            .await
            .is_err()
        {
            let _ = ctx.step_monitor.on_finalize_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if ctx.step_monitor.on_finalized_park().is_err() {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if is_ambiguous {
            StepDispatchOutcome::BreakLoop
        } else {
            StepDispatchOutcome::Continue
        }
    }

    async fn dispatch_env_single_action(
        &self,
        ctx: &mut StepDispatchCtx<'_>,
        action: Action,
    ) -> StepDispatchOutcome {
        let is_mutating = action.effect_class != ActionEffectClass::Epistemic;
        if is_mutating {
            // Issue #775 / INV-S2: Write-Ahead Log `agent.tool_use` BEFORE executing
            // any Pragmatic/ExternalMutating side effect.
            let t_wal = self.now_ms();
            let wal_use = NewEventInput {
                event_id: self.next_ev_id("tu"),
                event_type: "agent.tool_use".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "call_id": action.id,
                    "name": action.kind,
                    "effect_class": action.effect_class,
                    "input": action.params,
                    "env_lease_epoch": ctx.env_bond.lease_epoch()
                }),
                is_user_input: false,
                created_at_ms: t_wal,
            };
            if self
                .commit_with_steering_refresh(
                    ctx.key,
                    ctx.epoch,
                    ctx.applied_seq,
                    ctx.cached_events,
                    &[wal_use],
                    |seq| ThreadHeadPatch {
                        expected_applied_seq: seq,
                        next_settled_seq: None,
                        next_calls_settled_seq: None,
                        next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                        next_phase: "running".to_string(),
                        next_ready_kind: "none".to_string(),
                        next_wake_at_ms: None,
                        next_open_calls_count: 1,
                        next_active_turn_id: Some(ctx.turn_id.to_string()),
                        now_ms: t_wal,
                    },
                )
                .await
                .is_err()
            {
                let _ = ctx.step_monitor.on_inline_tools_failed(false);
                let _ = ctx.env_bond.release_and_tombstone();
                return StepDispatchOutcome::EarlyReturn;
            }
        }

        let obs = tokio::select! {
            biased;
            int_seq = wait_for_user_interrupt(
                &self.storage,
                ctx.key,
                ctx.interrupt_rx,
                ctx.turn_interrupt_floor,
            ) => {
                *ctx.consumed_input_seq = (*ctx.consumed_input_seq).max(int_seq);
                if is_mutating {
                    let t_int = self.now_ms();
                    let obs = Observation::Ambiguous {
                        action_id: action.id.clone(),
                        reason: format!("interrupted by user.interrupt@{int_seq} while pragmatic tool was in-flight"),
                    };
                    let int_res = NewEventInput {
                        event_id: self.next_ev_id("tr"),
                        event_type: "agent.tool_result".to_string(),
                        dedupe_key: Some(format!("res:{}", action.id)),
                        payload: serde_json::json!({
                            "call_id": action.id,
                            "name": action.kind,
                            "observation": serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null),
                            "interrupted": true,
                        }),
                        is_user_input: false,
                        created_at_ms: t_int,
                    };
                    let _ = self
                        .commit_with_steering_refresh(
                            ctx.key,
                            ctx.epoch,
                            ctx.applied_seq,
                            ctx.cached_events,
                            &[int_res],
                            |seq| ThreadHeadPatch {
                                expected_applied_seq: seq,
                                next_settled_seq: None,
                                next_calls_settled_seq: Some(seq + 1),
                                next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                                next_phase: "running".to_string(),
                                next_ready_kind: "none".to_string(),
                                next_wake_at_ms: None,
                                next_open_calls_count: 0,
                                next_active_turn_id: Some(ctx.turn_id.to_string()),
                                now_ms: t_int,
                            },
                        )
                        .await;
                }
                let _ = ctx.step_monitor.on_inline_tools_failed(is_mutating);
                return StepDispatchOutcome::Interrupted(int_seq);
            }
            _ = wait_lease_lost(ctx.lease_lost_rx) => {
                let _ = ctx.step_monitor.on_inline_tools_failed(false);
                let _ = ctx.env_bond.release_and_tombstone();
                return StepDispatchOutcome::EarlyReturn;
            }
            obs = self.execute_env_action_with_prefetch(ctx.key, ctx.env_bond, &action) => obs,
        };
        let is_ambiguous = matches!(obs, Observation::Ambiguous { .. });
        if ctx.step_monitor.on_inline_tools_executed().is_err() {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
        let t_now = self.now_ms();
        let batch = if is_mutating {
            vec![NewEventInput {
                event_id: self.next_ev_id("tr"),
                event_type: "agent.tool_result".to_string(),
                dedupe_key: Some(format!("res:{}", action.id)),
                payload: serde_json::json!({
                    "call_id": action.id,
                    "name": action.kind,
                    "observation": obs_json
                }),
                is_user_input: false,
                created_at_ms: t_now,
            }]
        } else {
            vec![
                NewEventInput {
                    event_id: self.next_ev_id("tu"),
                    event_type: "agent.tool_use".to_string(),
                    dedupe_key: None,
                    payload: serde_json::json!({
                        "call_id": action.id,
                        "name": action.kind,
                        "effect_class": action.effect_class,
                        "input": action.params,
                        "env_lease_epoch": ctx.env_bond.lease_epoch()
                    }),
                    is_user_input: false,
                    created_at_ms: t_now,
                },
                NewEventInput {
                    event_id: self.next_ev_id("tr"),
                    event_type: "agent.tool_result".to_string(),
                    dedupe_key: Some(format!("res:{}", action.id)),
                    payload: serde_json::json!({
                        "call_id": action.id,
                        "name": action.kind,
                        "observation": obs_json
                    }),
                    is_user_input: false,
                    created_at_ms: t_now,
                },
            ]
        };
        let batch_len = batch.len() as u64;

        if self
            .commit_with_steering_refresh(
                ctx.key,
                ctx.epoch,
                ctx.applied_seq,
                ctx.cached_events,
                &batch,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(seq + batch_len),
                    next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(ctx.turn_id.to_string()),
                    now_ms: t_now + 1,
                },
            )
            .await
            .is_err()
        {
            let _ = ctx.step_monitor.on_commit_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if ctx.step_monitor.on_inline_turn_committed().is_err()
            || ctx.step_monitor.on_finalized_settle().is_err()
        {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if is_ambiguous {
            StepDispatchOutcome::BreakLoop
        } else {
            StepDispatchOutcome::Continue
        }
    }

    async fn dispatch_mcp_bundle_actions(
        &self,
        ctx: &mut StepDispatchCtx<'_>,
        actions: Vec<Action>,
        dag: ScoreboardDag,
    ) -> StepDispatchOutcome {
        let doorbell_rx = self
            .doorbell
            .subscribe(&ctx.key.workspace_id, &ctx.key.session_id)
            .await;
        let t_call = self.now_ms();
        let mut use_evs = Vec::with_capacity(actions.len());
        let mut call_ids = Vec::with_capacity(actions.len());
        let mut routes = BTreeSet::new();
        let mut meta_by_id: BTreeMap<String, (String, String)> = BTreeMap::new();

        for (idx, action) in actions.iter().enumerate() {
            let server_name = action
                .params
                .get("server_name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let tool_name = action
                .params
                .get("tool_name")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .to_string();
            let route = action
                .params
                .get("route")
                .and_then(|v| v.as_str())
                .map(str::to_string)
                .or_else(|| ctx.mcp_ctx.server_routes.get(&server_name).cloned())
                .unwrap_or_else(|| "cloud".to_string());
            let arguments = action
                .params
                .get("arguments")
                .cloned()
                .unwrap_or_else(|| serde_json::json!({}));
            let node = &dag.nodes[idx];
            routes.insert(route.clone());
            call_ids.push(action.id.clone());
            meta_by_id.insert(action.id.clone(), (server_name.clone(), tool_name.clone()));
            let mut payload = serde_json::json!({
                "call_id": action.id,
                "server_name": server_name,
                "tool_name": tool_name,
                "route": route,
                "arguments": arguments,
                "effect_class": action.effect_class,
                "scoreboard": {
                    "index": node.index,
                    "depends_on_mask": node.depends_on_mask,
                    "scope": node.scope,
                }
            });
            if let Some(ann) = action.params.get("annotations") {
                payload["annotations"] = ann.clone();
            }
            use_evs.push(NewEventInput {
                event_id: self.next_ev_id("mcp_use"),
                event_type: "agent.mcp_tool_use".to_string(),
                dedupe_key: None,
                payload,
                is_user_input: false,
                created_at_ms: t_call,
            });
        }
        let open_count = use_evs.len() as u64;
        if self
            .commit_with_steering_refresh(
                ctx.key,
                ctx.epoch,
                ctx.applied_seq,
                ctx.cached_events,
                &use_evs,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                    next_phase: "waiting_tools".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: open_count,
                    next_active_turn_id: Some(ctx.turn_id.to_string()),
                    now_ms: t_call,
                },
            )
            .await
            .is_err()
        {
            let _ = ctx.step_monitor.on_commit_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if ctx.step_monitor.on_runner_turn_committed().is_err() {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        let wait_after_seq = *ctx.applied_seq;

        if let Some(mcp_port) = &self.mcp_port {
            for r in routes {
                mcp_port
                    .bump_call_demand(&ctx.key.workspace_id, &ctx.key.session_id, &r, t_call)
                    .await;
            }
            self.mcp_wake.notify_one();
        }

        let Ok(mut arrived_map) = self
            .hot_wait_for_external_results_batch(
                ctx.key,
                &call_ids,
                wait_after_seq,
                doorbell_rx,
                ctx.lease_lost_rx,
            )
            .await
        else {
            let _ = ctx.step_monitor.on_finalize_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        };

        if arrived_map.len() < call_ids.len() {
            let remaining = (call_ids.len() - arrived_map.len()) as u64;
            for _ in 0..3 {
                match self
                    .storage
                    .park_thread_for_calls(
                        ctx.key,
                        &self.config.owner_id,
                        ctx.epoch,
                        *ctx.applied_seq,
                        *ctx.consumed_input_seq,
                        remaining,
                        self.now_ms(),
                    )
                    .await
                {
                    Ok(_) => {
                        let _ = ctx.step_monitor.on_finalized_park();
                        let _ = ctx.env_bond.release_and_tombstone();
                        return StepDispatchOutcome::EarlyReturn;
                    }
                    Err(StorageError::CasConflict { .. }) => {
                        if let Ok(delta) = self
                            .storage
                            .list_thread_events(ctx.key, wait_after_seq)
                            .await
                        {
                            for ev in delta {
                                if is_external_result_event(&ev.event_type)
                                    && let Some(cid) =
                                        ev.payload.get("call_id").and_then(|v| v.as_str())
                                {
                                    arrived_map
                                        .entry(cid.to_string())
                                        .or_insert_with(|| ev.clone());
                                }
                                if ev.thread_seq
                                    > ctx.cached_events.last().map_or(0, |e| e.thread_seq)
                                {
                                    ctx.cached_events.push(ev);
                                }
                            }
                        }
                        if let Ok(fresh) = self.storage.read_head(ctx.key).await {
                            *ctx.applied_seq = fresh.applied_seq;
                        } else {
                            let _ = ctx.step_monitor.on_finalize_failed(false);
                            let _ = ctx.env_bond.release_and_tombstone();
                            return StepDispatchOutcome::EarlyReturn;
                        }
                        if arrived_map.len() == call_ids.len() {
                            break;
                        }
                    }
                    Err(_) => {
                        let _ = ctx.step_monitor.on_finalize_failed(false);
                        let _ = ctx.env_bond.release_and_tombstone();
                        return StepDispatchOutcome::EarlyReturn;
                    }
                }
            }
        }

        if arrived_map.len() < call_ids.len() {
            let _ = ctx.step_monitor.on_finalize_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if let Ok(fresh) = self.storage.read_head(ctx.key).await {
            if let Ok(delta) = self
                .storage
                .list_thread_events(ctx.key, *ctx.applied_seq)
                .await
            {
                for ev in delta {
                    if ev.thread_seq > ctx.cached_events.last().map_or(0, |e| e.thread_seq) {
                        ctx.cached_events.push(ev);
                    }
                }
            }
            *ctx.applied_seq = fresh.applied_seq;
        }

        let t_res = self.now_ms();
        let mut agent_res_evs = Vec::with_capacity(call_ids.len());
        let mut any_ambiguous = false;
        for cid in &call_ids {
            let Some(res_ev) = arrived_map.get(cid) else {
                continue;
            };
            *ctx.consumed_input_seq = (*ctx.consumed_input_seq).max(res_ev.thread_seq);
            let (srv, tool) = meta_by_id.get(cid).cloned().unwrap_or_default();
            let obs = external_result_to_observation(cid, &res_ev.payload);
            if matches!(obs, Observation::Ambiguous { .. }) {
                any_ambiguous = true;
            }
            let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
            agent_res_evs.push(NewEventInput {
                event_id: self.next_ev_id("mcp_res"),
                event_type: "agent.mcp_tool_result".to_string(),
                dedupe_key: Some(format!("agent_mcp_res:{cid}")),
                payload: serde_json::json!({
                    "call_id": cid,
                    "server_name": srv,
                    "tool_name": tool,
                    "observation": obs_json
                }),
                is_user_input: false,
                created_at_ms: t_res,
            });
        }
        let res_len = agent_res_evs.len() as u64;
        if self
            .commit_with_steering_refresh(
                ctx.key,
                ctx.epoch,
                ctx.applied_seq,
                ctx.cached_events,
                &agent_res_evs,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(seq + res_len),
                    next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(ctx.turn_id.to_string()),
                    now_ms: t_res,
                },
            )
            .await
            .is_err()
        {
            let _ = ctx.step_monitor.on_finalize_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if ctx.step_monitor.on_finalized_park().is_err() {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if any_ambiguous {
            StepDispatchOutcome::BreakLoop
        } else {
            StepDispatchOutcome::Continue
        }
    }

    async fn dispatch_local_scoreboard_bundle_actions(
        &self,
        ctx: &mut StepDispatchCtx<'_>,
        actions: Vec<Action>,
        dag: ScoreboardDag,
    ) -> StepDispatchOutcome {
        let has_mutating = actions
            .iter()
            .any(|a| a.effect_class != ActionEffectClass::Epistemic);
        if has_mutating && !actions.is_empty() {
            let t_wal = self.now_ms();
            let mut wal_uses = Vec::with_capacity(actions.len());
            for (idx, action) in actions.iter().enumerate() {
                let node = &dag.nodes[idx];
                wal_uses.push(NewEventInput {
                    event_id: self.next_ev_id("tu"),
                    event_type: "agent.tool_use".to_string(),
                    dedupe_key: None,
                    payload: serde_json::json!({
                        "call_id": action.id,
                        "name": action.kind,
                        "effect_class": action.effect_class,
                        "input": action.params,
                        "env_lease_epoch": ctx.env_bond.lease_epoch(),
                        "scoreboard": {
                            "index": node.index,
                            "depends_on_mask": node.depends_on_mask,
                        }
                    }),
                    is_user_input: false,
                    created_at_ms: t_wal,
                });
            }
            let open_n = wal_uses.len() as u64;
            if self
                .commit_with_steering_refresh(
                    ctx.key,
                    ctx.epoch,
                    ctx.applied_seq,
                    ctx.cached_events,
                    &wal_uses,
                    |seq| ThreadHeadPatch {
                        expected_applied_seq: seq,
                        next_settled_seq: None,
                        next_calls_settled_seq: None,
                        next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                        next_phase: "running".to_string(),
                        next_ready_kind: "none".to_string(),
                        next_wake_at_ms: None,
                        next_open_calls_count: open_n,
                        next_active_turn_id: Some(ctx.turn_id.to_string()),
                        now_ms: t_wal,
                    },
                )
                .await
                .is_err()
            {
                let _ = ctx.step_monitor.on_inline_tools_failed(false);
                let _ = ctx.env_bond.release_and_tombstone();
                return StepDispatchOutcome::EarlyReturn;
            }
        }

        let executed = tokio::select! {
            biased;
            int_seq = wait_for_user_interrupt(
                &self.storage,
                ctx.key,
                ctx.interrupt_rx,
                ctx.turn_interrupt_floor,
            ) => {
                *ctx.consumed_input_seq = (*ctx.consumed_input_seq).max(int_seq);
                if has_mutating && !actions.is_empty() {
                    let t_int = self.now_ms();
                    let int_res: Vec<NewEventInput> = actions
                        .iter()
                        .map(|action| {
                            let obs = Observation::Ambiguous {
                                action_id: action.id.clone(),
                                reason: format!("interrupted by user.interrupt@{int_seq} while pragmatic bundle was in-flight"),
                            };
                            NewEventInput {
                                event_id: self.next_ev_id("tr"),
                                event_type: "agent.tool_result".to_string(),
                                dedupe_key: Some(format!("res:{}", action.id)),
                                payload: serde_json::json!({
                                    "call_id": action.id,
                                    "name": action.kind,
                                    "observation": serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null),
                                    "interrupted": true,
                                }),
                                is_user_input: false,
                                created_at_ms: t_int,
                            }
                        })
                        .collect();
                    let int_len = int_res.len() as u64;
                    let _ = self
                        .commit_with_steering_refresh(
                            ctx.key,
                            ctx.epoch,
                            ctx.applied_seq,
                            ctx.cached_events,
                            &int_res,
                            |seq| ThreadHeadPatch {
                                expected_applied_seq: seq,
                                next_settled_seq: None,
                                next_calls_settled_seq: Some(seq + int_len),
                                next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                                next_phase: "running".to_string(),
                                next_ready_kind: "none".to_string(),
                                next_wake_at_ms: None,
                                next_open_calls_count: 0,
                                next_active_turn_id: Some(ctx.turn_id.to_string()),
                                now_ms: t_int,
                            },
                        )
                        .await;
                }
                let _ = ctx.step_monitor.on_inline_tools_failed(has_mutating);
                return StepDispatchOutcome::Interrupted(int_seq);
            }
            _ = wait_lease_lost(ctx.lease_lost_rx) => {
                let _ = ctx.step_monitor.on_inline_tools_failed(false);
                let _ = ctx.env_bond.release_and_tombstone();
                return StepDispatchOutcome::EarlyReturn;
            }
            res = self.execute_local_scoreboard_bundle(
                ctx.key,
                ctx.env_bond,
                ctx.mcp_ctx,
                &actions,
                &dag,
            ) => res,
        };

        if ctx.step_monitor.on_inline_tools_executed().is_err() {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }

        let t_now = self.now_ms();
        let mut batch = Vec::with_capacity(if has_mutating {
            executed.len()
        } else {
            executed.len() * 2
        });
        let mut any_ambiguous = false;
        for (idx, obs) in executed {
            let action = &actions[idx];
            if matches!(obs, Observation::Ambiguous { .. }) {
                any_ambiguous = true;
            }
            let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
            if !has_mutating {
                let node = &dag.nodes[idx];
                batch.push(NewEventInput {
                    event_id: self.next_ev_id("tu"),
                    event_type: "agent.tool_use".to_string(),
                    dedupe_key: None,
                    payload: serde_json::json!({
                        "call_id": action.id,
                        "name": action.kind,
                        "effect_class": action.effect_class,
                        "input": action.params,
                        "env_lease_epoch": ctx.env_bond.lease_epoch(),
                        "scoreboard": {
                            "index": node.index,
                            "depends_on_mask": node.depends_on_mask,
                        }
                    }),
                    is_user_input: false,
                    created_at_ms: t_now,
                });
            }
            batch.push(NewEventInput {
                event_id: self.next_ev_id("tr"),
                event_type: "agent.tool_result".to_string(),
                dedupe_key: Some(format!("res:{}", action.id)),
                payload: serde_json::json!({
                    "call_id": action.id,
                    "name": action.kind,
                    "observation": obs_json
                }),
                is_user_input: false,
                created_at_ms: t_now,
            });
        }

        let batch_len = batch.len() as u64;
        if batch_len > 0
            && self
                .commit_with_steering_refresh(
                    ctx.key,
                    ctx.epoch,
                    ctx.applied_seq,
                    ctx.cached_events,
                    &batch,
                    |seq| ThreadHeadPatch {
                        expected_applied_seq: seq,
                        next_settled_seq: None,
                        next_calls_settled_seq: Some(seq + batch_len),
                        next_consumed_input_seq: Some(*ctx.consumed_input_seq),
                        next_phase: "running".to_string(),
                        next_ready_kind: "none".to_string(),
                        next_wake_at_ms: None,
                        next_open_calls_count: 0,
                        next_active_turn_id: Some(ctx.turn_id.to_string()),
                        now_ms: t_now + 1,
                    },
                )
                .await
                .is_err()
        {
            let _ = ctx.step_monitor.on_commit_failed(false);
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if ctx.step_monitor.on_inline_turn_committed().is_err()
            || ctx.step_monitor.on_finalized_settle().is_err()
        {
            let _ = ctx.env_bond.release_and_tombstone();
            return StepDispatchOutcome::EarlyReturn;
        }
        if any_ambiguous {
            StepDispatchOutcome::BreakLoop
        } else {
            StepDispatchOutcome::Continue
        }
    }
}
