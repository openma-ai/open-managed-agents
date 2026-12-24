//! Stateless Cloudflare Queue Consumer CPU Offload (`max_batch_size = 1`, `wasm32`-clean).
//!
//! Executes the 100% stateless Ring 1 POMDP reducer (`openma_core::pomdp::reduce_stateless_step`)
//! inside a free/CPU-billed CF Queue Worker without keeping Durable Object Duration open,
//! returning atomic D1 batch payloads (`commit_runner_events` + `park_thread_for_calls` or
//! `settle_thread`) ready for single-round-trip persistence.

use openma_core::pomdp::{
    Budget, History, Priors, Proposal, ShieldLevel, StatelessTransition, reduce_stateless_step,
};
use openma_storage::{NewEventInput, ThreadHeadPatch, ThreadKey};

use crate::d1_adapter::{D1BatchPayload, D1ControlPlaneAdapter};

#[derive(Debug, Clone)]
pub struct QueueOffloadEnvelope {
    pub key: ThreadKey,
    pub episode_id: String,
    pub owner_id: String,
    pub epoch: u64,
    pub expected_applied_seq: u64,
    pub consumed_input_seq: u64,
    pub shield_level: ShieldLevel,
    pub initial_budget: Budget,
    pub history: History,
    pub priors: Priors,
    pub proposal: Proposal,
    pub now_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QueueOffloadOutcome {
    /// Emitted an external call event and atomically parked the thread into Cold Hibernation
    /// (`requires_action`, lease released, zero DO Duration held).
    ParkedForExternalCall {
        action_id: String,
        commit_batch: D1BatchPayload,
        park_batch: D1BatchPayload,
    },
    /// Emitted a multi-action Scoreboard DAG bundle (`open_calls_count = N`) in ONE atomic
    /// D1 batch and parked into Cold Hibernation with `depends_on_mask` metadata preserved.
    ParkedForExternalBundle {
        action_ids: Vec<String>,
        commit_batch: D1BatchPayload,
        park_batch: D1BatchPayload,
    },
    /// Completed the turn and emitted atomic commit + settle D1 batches.
    CompletedAndSettled {
        output: serde_json::Value,
        commit_batch: D1BatchPayload,
        settle_batch: D1BatchPayload,
    },
    /// Fail-closed Shield halt or suspension; emits atomic settle/release D1 batch.
    HaltedOrSuspended {
        reason: String,
        commit_batch: D1BatchPayload,
        settle_batch: D1BatchPayload,
    },
}

/// Stateless CF Queue consumer executing Ring 1 POMDP transitions with zero DO lock-in.
#[derive(Debug, Clone, Default)]
pub struct CfQueueComputeOffload {
    d1: D1ControlPlaneAdapter,
}

impl CfQueueComputeOffload {
    pub const fn new() -> Self {
        Self {
            d1: D1ControlPlaneAdapter::new(),
        }
    }

    pub fn execute_single(&self, env: &QueueOffloadEnvelope) -> QueueOffloadOutcome {
        let transition = reduce_stateless_step(
            &env.episode_id,
            env.epoch,
            env.shield_level,
            env.initial_budget,
            &env.history,
            &env.priors,
            env.proposal.clone(),
        );

        match transition {
            StatelessTransition::DispatchAction { action, .. } => {
                let event_type = match action.kind.as_str() {
                    "mcp_tool" => "agent.mcp_tool_use",
                    "custom_tool" => "agent.custom_tool_use",
                    "code_step" => "agent.code_step_use",
                    _ => "agent.tool_use",
                };
                let ev = NewEventInput {
                    event_id: format!("ev_cf_act_{}_e{}", action.id, env.epoch),
                    event_type: event_type.to_string(),
                    dedupe_key: Some(format!("cf_act:{}:e{}", action.id, env.epoch)),
                    payload: serde_json::json!({
                        "call_id": action.id,
                        "kind": action.kind,
                        "params": action.params,
                    }),
                    is_user_input: false,
                    created_at_ms: env.now_ms,
                };
                let patch = ThreadHeadPatch {
                    expected_applied_seq: env.expected_applied_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(env.consumed_input_seq),
                    next_phase: "waiting_tools".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 1,
                    next_active_turn_id: Some(env.episode_id.clone()),
                    now_ms: env.now_ms,
                };
                let commit_batch = self.d1.commit_runner_events_batch(
                    &env.key,
                    &env.owner_id,
                    env.epoch,
                    &[ev],
                    &patch,
                );
                let park_batch = self.d1.park_thread_for_calls_batch(
                    &env.key,
                    &env.owner_id,
                    env.epoch,
                    env.expected_applied_seq + 1,
                    env.consumed_input_seq,
                    1,
                    env.now_ms,
                );
                QueueOffloadOutcome::ParkedForExternalCall {
                    action_id: action.id,
                    commit_batch,
                    park_batch,
                }
            }
            StatelessTransition::DispatchBundle { actions, dag, .. } => {
                let count = actions.len() as u64;
                let mut events = Vec::with_capacity(actions.len());
                let mut action_ids = Vec::with_capacity(actions.len());
                for (idx, action) in actions.into_iter().enumerate() {
                    let event_type = match action.kind.as_str() {
                        "mcp_call" | "mcp_tool" => "agent.mcp_tool_use",
                        "custom_tool" => "agent.custom_tool_use",
                        "code_step" => "agent.code_step_use",
                        _ => "agent.tool_use",
                    };
                    let node = &dag.nodes[idx];
                    action_ids.push(action.id.clone());
                    events.push(NewEventInput {
                        event_id: format!("ev_cf_act_{}_e{}", action.id, env.epoch),
                        event_type: event_type.to_string(),
                        dedupe_key: Some(format!("cf_act:{}:e{}", action.id, env.epoch)),
                        payload: serde_json::json!({
                            "call_id": action.id,
                            "kind": action.kind,
                            "effect_class": action.effect_class,
                            "params": action.params,
                            "scoreboard": {
                                "index": node.index,
                                "chunk": node.chunk,
                                "depends_on_mask": node.depends_on_mask,
                                "scope": node.scope,
                            },
                        }),
                        is_user_input: false,
                        created_at_ms: env.now_ms,
                    });
                }
                let patch = ThreadHeadPatch {
                    expected_applied_seq: env.expected_applied_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(env.consumed_input_seq),
                    next_phase: "waiting_tools".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: count,
                    next_active_turn_id: Some(env.episode_id.clone()),
                    now_ms: env.now_ms,
                };
                let commit_batch = self.d1.commit_runner_events_batch(
                    &env.key,
                    &env.owner_id,
                    env.epoch,
                    &events,
                    &patch,
                );
                let park_batch = self.d1.park_thread_for_calls_batch(
                    &env.key,
                    &env.owner_id,
                    env.epoch,
                    env.expected_applied_seq + count,
                    env.consumed_input_seq,
                    count,
                    env.now_ms,
                );
                QueueOffloadOutcome::ParkedForExternalBundle {
                    action_ids,
                    commit_batch,
                    park_batch,
                }
            }
            StatelessTransition::Complete { output, .. } => {
                let ev = NewEventInput {
                    event_id: format!("ev_cf_done_{}_e{}", env.episode_id, env.epoch),
                    event_type: "agent.message".to_string(),
                    dedupe_key: Some(format!("cf_done:{}:e{}", env.episode_id, env.epoch)),
                    payload: serde_json::json!({ "output": output }),
                    is_user_input: false,
                    created_at_ms: env.now_ms,
                };
                let patch = ThreadHeadPatch {
                    expected_applied_seq: env.expected_applied_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(env.consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(env.episode_id.clone()),
                    now_ms: env.now_ms,
                };
                let commit_batch = self.d1.commit_runner_events_batch(
                    &env.key,
                    &env.owner_id,
                    env.epoch,
                    &[ev],
                    &patch,
                );
                let settle_batch = self.d1.settle_thread_batch(
                    &env.key,
                    &env.owner_id,
                    env.epoch,
                    env.expected_applied_seq + 1,
                    env.consumed_input_seq,
                    env.now_ms,
                );
                QueueOffloadOutcome::CompletedAndSettled {
                    output,
                    commit_batch,
                    settle_batch,
                }
            }
            StatelessTransition::ActivateOption {
                option_id,
                child_shield,
                ..
            } => {
                let ev = NewEventInput {
                    event_id: format!("ev_cf_opt_{option_id}_e{}", env.epoch),
                    event_type: "agent.option_activated".to_string(),
                    dedupe_key: Some(format!("cf_opt:{option_id}:e{}", env.epoch)),
                    payload: serde_json::json!({
                        "option_id": option_id,
                        "child_shield": format!("{child_shield:?}"),
                    }),
                    is_user_input: false,
                    created_at_ms: env.now_ms,
                };
                let patch = ThreadHeadPatch {
                    expected_applied_seq: env.expected_applied_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(env.consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "immediate".to_string(),
                    next_wake_at_ms: Some(env.now_ms),
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(env.episode_id.clone()),
                    now_ms: env.now_ms,
                };
                let commit_batch = self.d1.commit_runner_events_batch(
                    &env.key,
                    &env.owner_id,
                    env.epoch,
                    &[ev],
                    &patch,
                );
                let settle_batch = self.d1.settle_thread_batch(
                    &env.key,
                    &env.owner_id,
                    env.epoch,
                    env.expected_applied_seq + 1,
                    env.consumed_input_seq,
                    env.now_ms,
                );
                QueueOffloadOutcome::CompletedAndSettled {
                    output: serde_json::json!({ "activated_option": option_id }),
                    commit_batch,
                    settle_batch,
                }
            }
            StatelessTransition::Suspend { reason, .. } => {
                let reason_str = format!("{reason:?}");
                self.build_halt_or_suspend(env, "agent.suspended", &reason_str)
            }
            StatelessTransition::Halt { violation, .. } => {
                let reason_str = violation.to_string();
                self.build_halt_or_suspend(env, "session.error", &reason_str)
            }
        }
    }

    fn build_halt_or_suspend(
        &self,
        env: &QueueOffloadEnvelope,
        event_type: &str,
        reason: &str,
    ) -> QueueOffloadOutcome {
        let ev = NewEventInput {
            event_id: format!("ev_cf_halt_{}_e{}", env.episode_id, env.epoch),
            event_type: event_type.to_string(),
            dedupe_key: Some(format!("cf_halt:{}:e{}", env.episode_id, env.epoch)),
            payload: serde_json::json!({ "reason": reason }),
            is_user_input: false,
            created_at_ms: env.now_ms,
        };
        let patch = ThreadHeadPatch {
            expected_applied_seq: env.expected_applied_seq,
            next_settled_seq: None,
            next_calls_settled_seq: None,
            next_consumed_input_seq: Some(env.consumed_input_seq),
            next_phase: "running".to_string(),
            next_ready_kind: "none".to_string(),
            next_wake_at_ms: None,
            next_open_calls_count: 0,
            next_active_turn_id: Some(env.episode_id.clone()),
            now_ms: env.now_ms,
        };
        let commit_batch = self.d1.commit_runner_events_batch(
            &env.key,
            &env.owner_id,
            env.epoch,
            &[ev],
            &patch,
        );
        let settle_batch = self.d1.settle_thread_batch(
            &env.key,
            &env.owner_id,
            env.epoch,
            env.expected_applied_seq + 1,
            env.consumed_input_seq,
            env.now_ms,
        );
        QueueOffloadOutcome::HaltedOrSuspended {
            reason: reason.to_string(),
            commit_batch,
            settle_batch,
        }
    }
}
