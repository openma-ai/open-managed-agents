//! Stateless single-shot Vercel Function step handler.
//!
//! Runs ZERO long-lived background threads: each serverless invocation (HTTP webhook or
//! `/internal/vercel/cron-tick`) claims at most `max_threads` ready threads via lock-free
//! `StoragePort::acquire_lease`, runs ONE stateless Ring 1 `reduce_stateless_step` turn,
//! and either parks into Cold Hibernation (`park_thread_for_calls`) or settles cleanly.

use std::sync::Arc;

use openma_core::pomdp::{
    Action, ActionEffectClass, Budget, History, Observation, Priors, Proposal, ShieldLevel,
    StatelessTransition, reduce_stateless_step,
};
use openma_core::protocol::SessionEventRecord;
use openma_storage::{NewEventInput, StorageError, StoragePort, ThreadHeadPatch, ThreadKey};
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum VercelHandlerError {
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CronTickReport {
    pub scanned: usize,
    pub settled: usize,
    pub parked_cold: usize,
    pub contended: usize,
}

/// Stateless proposal function pluggable per Vercel deployment (LLM HTTP call or deterministic policy).
pub trait StatelessStepProposer: Send + Sync {
    fn propose(&self, events: &[SessionEventRecord]) -> Proposal;
}

/// Default deterministic proposer: echoes the latest `user.message` or dispatches an external
/// custom/mcp tool call if the message starts with `/call <tool> <arg>`.
#[derive(Debug, Clone, Default)]
pub struct EchoOrCallProposer;

impl StatelessStepProposer for EchoOrCallProposer {
    fn propose(&self, events: &[SessionEventRecord]) -> Proposal {
        // If a user.*_tool_result just arrived after an agent.*_tool_use, complete with its output.
        if let Some(last) = events.last() {
            if matches!(
                last.event_type.as_str(),
                "user.mcp_tool_result" | "user.custom_tool_result" | "user.code_step_result"
            ) {
                return Proposal::Terminate {
                    output: serde_json::json!({
                        "status": "resumed_after_cold_hibernation",
                        "tool_output": last.payload.get("output").cloned().unwrap_or(serde_json::Value::Null),
                    }),
                };
            }
            if last.event_type == "user.message" {
                let text = last
                    .payload
                    .get("text")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default();
                if let Some(rest) = text.strip_prefix("/call ") {
                    let mut parts = rest.splitn(2, ' ');
                    let tool = parts.next().unwrap_or("custom_tool").to_string();
                    let arg = parts.next().unwrap_or("").to_string();
                    return Proposal::InvokeAction(Action {
                        id: format!("vercel_call_seq_{}", last.thread_seq),
                        kind: "custom_tool".to_string(),
                        effect_class: ActionEffectClass::Pragmatic,
                        estimated_cost_picodollars: 100,
                        params: serde_json::json!({ "tool_name": tool, "input": arg }),
                    });
                }
                return Proposal::Terminate {
                    output: serde_json::json!({ "reply": format!("vercel-echo: {text}") }),
                };
            }
        }
        Proposal::Terminate {
            output: serde_json::json!({ "reply": "noop" }),
        }
    }
}

pub struct VercelStatelessStepHandler<S: StoragePort> {
    store: Arc<S>,
    proposer: Arc<dyn StatelessStepProposer>,
    worker_id: String,
    lease_ttl_ms: i64,
}

impl<S: StoragePort> VercelStatelessStepHandler<S> {
    pub fn new(
        store: Arc<S>,
        proposer: Arc<dyn StatelessStepProposer>,
        worker_id: impl Into<String>,
    ) -> Self {
        Self {
            store,
            proposer,
            worker_id: worker_id.into(),
            lease_ttl_ms: 15_000,
        }
    }

    /// Executes a single stateless cron tick draining up to `max_threads` ready threads.
    pub async fn run_cron_tick(
        &self,
        now_ms: i64,
        max_threads: usize,
    ) -> Result<CronTickReport, VercelHandlerError> {
        let candidates = self.store.list_ready_threads(now_ms, max_threads).await?;
        let mut report = CronTickReport {
            scanned: candidates.len(),
            settled: 0,
            parked_cold: 0,
            contended: 0,
        };

        for (key, head, expected_epoch) in candidates {
            let lease = match self
                .store
                .acquire_lease(
                    &key,
                    expected_epoch,
                    &self.worker_id,
                    now_ms,
                    self.lease_ttl_ms,
                )
                .await
            {
                Ok(l) => l,
                Err(StorageError::CasConflict { .. }) => {
                    report.contended += 1;
                    continue;
                }
                Err(e) => return Err(e.into()),
            };

            let events = self.store.list_thread_events(&key, 0).await?;
            let history = events_to_history(&key, &events);
            let proposal = self.proposer.propose(&events);
            let episode_id = format!("vercel_ep_{}_e{}", key.thread_id, lease.epoch);

            let transition = reduce_stateless_step(
                &episode_id,
                lease.epoch,
                ShieldLevel::Standard,
                Budget::new(16, 10_000_000),
                &history,
                &Priors::default(),
                proposal,
            );

            match transition {
                StatelessTransition::DispatchAction { action, .. } => {
                    let call_ev = NewEventInput {
                        event_id: format!("ev_v_call_{}", action.id),
                        event_type: "agent.custom_tool_use".to_string(),
                        dedupe_key: Some(format!("v_call:{}:e{}", action.id, lease.epoch)),
                        payload: serde_json::json!({
                            "call_id": action.id,
                            "tool_name": action.params.get("tool_name").cloned().unwrap_or_else(|| serde_json::json!(action.kind)),
                            "arguments": action.params,
                        }),
                        is_user_input: false,
                        created_at_ms: now_ms,
                    };
                    let patch = ThreadHeadPatch {
                        expected_applied_seq: head.applied_seq,
                        next_settled_seq: None,
                        next_calls_settled_seq: None,
                        next_consumed_input_seq: Some(head.last_input_seq),
                        next_phase: "waiting_tools".to_string(),
                        next_ready_kind: "none".to_string(),
                        next_wake_at_ms: None,
                        next_open_calls_count: 1,
                        next_active_turn_id: Some(episode_id),
                        now_ms,
                    };
                    let (h2, _) = self
                        .store
                        .commit_runner_events(&key, &self.worker_id, lease.epoch, &[call_ev], &patch)
                        .await?;
                    self.store
                        .park_thread_for_calls(
                            &key,
                            &self.worker_id,
                            lease.epoch,
                            h2.applied_seq,
                            head.last_input_seq,
                            1,
                            now_ms,
                        )
                        .await?;
                    report.parked_cold += 1;
                }
                StatelessTransition::DispatchBundle { actions, dag, .. } => {
                    let count = actions.len() as u64;
                    let call_evs: Vec<NewEventInput> = actions
                        .into_iter()
                        .enumerate()
                        .map(|(idx, action)| {
                            let node = &dag.nodes[idx];
                            NewEventInput {
                                event_id: format!("ev_v_call_{}", action.id),
                                event_type: "agent.custom_tool_use".to_string(),
                                dedupe_key: Some(format!("v_call:{}:e{}", action.id, lease.epoch)),
                                payload: serde_json::json!({
                                    "call_id": action.id,
                                    "tool_name": action.params.get("tool_name").cloned().unwrap_or_else(|| serde_json::json!(action.kind)),
                                    "arguments": action.params,
                                    "scoreboard": {
                                        "index": node.index,
                                        "depends_on_mask": node.depends_on_mask,
                                        "scope": node.scope,
                                    },
                                }),
                                is_user_input: false,
                                created_at_ms: now_ms,
                            }
                        })
                        .collect();
                    let patch = ThreadHeadPatch {
                        expected_applied_seq: head.applied_seq,
                        next_settled_seq: None,
                        next_calls_settled_seq: None,
                        next_consumed_input_seq: Some(head.last_input_seq),
                        next_phase: "waiting_tools".to_string(),
                        next_ready_kind: "none".to_string(),
                        next_wake_at_ms: None,
                        next_open_calls_count: count,
                        next_active_turn_id: Some(episode_id),
                        now_ms,
                    };
                    let (h2, _) = self
                        .store
                        .commit_runner_events(&key, &self.worker_id, lease.epoch, &call_evs, &patch)
                        .await?;
                    self.store
                        .park_thread_for_calls(
                            &key,
                            &self.worker_id,
                            lease.epoch,
                            h2.applied_seq,
                            head.last_input_seq,
                            count,
                            now_ms,
                        )
                        .await?;
                    report.parked_cold += 1;
                }
                StatelessTransition::Complete { output, .. } => {
                    let msg_ev = NewEventInput {
                        event_id: format!("ev_v_msg_{}_e{}", key.thread_id, lease.epoch),
                        event_type: "agent.message".to_string(),
                        dedupe_key: Some(format!("v_msg:{}:e{}", key.thread_id, lease.epoch)),
                        payload: output,
                        is_user_input: false,
                        created_at_ms: now_ms,
                    };
                    let patch = ThreadHeadPatch {
                        expected_applied_seq: head.applied_seq,
                        next_settled_seq: None,
                        next_calls_settled_seq: None,
                        next_consumed_input_seq: Some(head.last_input_seq),
                        next_phase: "running".to_string(),
                        next_ready_kind: "none".to_string(),
                        next_wake_at_ms: None,
                        next_open_calls_count: 0,
                        next_active_turn_id: Some(episode_id),
                        now_ms,
                    };
                    let (h2, _) = self
                        .store
                        .commit_runner_events(&key, &self.worker_id, lease.epoch, &[msg_ev], &patch)
                        .await?;
                    self.store
                        .settle_thread(
                            &key,
                            &self.worker_id,
                            lease.epoch,
                            h2.applied_seq,
                            head.last_input_seq,
                            now_ms,
                        )
                        .await?;
                    report.settled += 1;
                }
                StatelessTransition::ActivateOption { .. }
                | StatelessTransition::Suspend { .. }
                | StatelessTransition::Halt { .. } => {
                    self.store
                        .settle_thread(
                            &key,
                            &self.worker_id,
                            lease.epoch,
                            head.applied_seq,
                            head.last_input_seq,
                            now_ms,
                        )
                        .await?;
                    report.settled += 1;
                }
            }
        }
        Ok(report)
    }
}

fn events_to_history(key: &ThreadKey, events: &[SessionEventRecord]) -> History {
    let mut history = History::new(&key.thread_id);
    for ev in events {
        history.push(
            None,
            Observation::ExternalInput {
                seq: ev.thread_seq,
                payload: ev.payload.clone(),
            },
        );
    }
    history
}
