//! v2 Brain Execution Loop — polling + optional doorbell wakeup driving
//! `openma_core::pomdp::DeterministicShield`, `LocalEnvironmentBond` (with ILVM RV),
//! and epoch-fenced CAS #1 / CAS #4 / CAS #5 commits.

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{
    Belief, Budget, DeterministicShield, Environment, Episode, History, Observation, Proposal,
    ShieldLevel, ShieldVerdict,
};
use openma_core::protocol::SessionEventRecord;
use openma_storage::{NewEventInput, StoragePort, ThreadHeadPatch, ThreadKey};
use tokio::sync::Notify;

use crate::doorbell::SessionDoorbell;
use crate::env_bond_local::LocalEnvironmentBond;
use crate::model_port::ModelPort;

pub struct BrainConfig {
    pub owner_id: String,
    pub workdir_root: PathBuf,
    pub lease_ttl_ms: i64,
    pub poll_interval: Duration,
    pub max_steps_per_turn: u64,
}

impl Default for BrainConfig {
    fn default() -> Self {
        Self {
            owner_id: "brain_local_1".to_string(),
            workdir_root: std::env::temp_dir().join("openma-v2-sandboxes"),
            lease_ttl_ms: 30_000,
            poll_interval: Duration::from_millis(50),
            max_steps_per_turn: 8,
        }
    }
}

pub struct BrainRunner {
    storage: Arc<dyn StoragePort>,
    doorbell: Arc<SessionDoorbell>,
    wake_notify: Arc<Notify>,
    model_port: Arc<dyn ModelPort>,
    config: BrainConfig,
    ev_seq: AtomicU64,
}

impl BrainRunner {
    pub fn new(
        storage: Arc<dyn StoragePort>,
        doorbell: Arc<SessionDoorbell>,
        wake_notify: Arc<Notify>,
        model_port: Arc<dyn ModelPort>,
        config: BrainConfig,
    ) -> Self {
        Self {
            storage,
            doorbell,
            wake_notify,
            model_port,
            config,
            ev_seq: AtomicU64::new(1),
        }
    }

    fn now_ms(&self) -> i64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0)
    }

    fn next_ev_id(&self, tag: &str) -> String {
        let n = self.ev_seq.fetch_add(1, Ordering::Relaxed);
        format!("sevt_{tag}_{}_{n}", self.now_ms())
    }

    /// Runs continuously until the cancellation future resolves.
    /// Truth lives in `session_threads.wake_at_ms`; `wake_notify` is purely a low-latency hint.
    pub async fn run_until<F: std::future::Future<Output = ()>>(self: Arc<Self>, shutdown: F) {
        tokio::pin!(shutdown);
        loop {
            let processed = self.tick_once().await;
            if processed > 0 {
                continue;
            }
            tokio::select! {
                _ = &mut shutdown => break,
                _ = self.wake_notify.notified() => {}
                _ = tokio::time::sleep(self.config.poll_interval) => {}
            }
        }
    }

    /// Scans ready threads once and executes any acquired episode. Returns number of turns run.
    pub async fn tick_once(&self) -> usize {
        let now = self.now_ms();
        let candidates = match self.storage.list_ready_threads(now, 8).await {
            Ok(list) => list,
            Err(_) => return 0,
        };
        let mut ran = 0;
        for (key, head, expected_epoch) in candidates {
            let lease = match self
                .storage
                .acquire_lease(
                    &key,
                    expected_epoch,
                    &self.config.owner_id,
                    now,
                    self.config.lease_ttl_ms,
                )
                .await
            {
                Ok(l) => l,
                Err(_) => continue, // Lost CAS race to another runner
            };
            self.execute_claimed_episode(&key, head.applied_seq, head.last_input_seq, lease.epoch)
                .await;
            ran += 1;
        }
        ran
    }

    async fn execute_claimed_episode(
        &self,
        key: &ThreadKey,
        mut applied_seq: u64,
        consumed_input_seq: u64,
        epoch: u64,
    ) {
        let turn_id = format!("turn_{epoch}_{}", self.now_ms());

        // Resolve Session & Agent `pi`-style `(provider, model)` descriptor
        let descriptor = match self
            .storage
            .get_session(&key.workspace_id, &key.session_id)
            .await
            .ok()
            .flatten()
        {
            Some(sess) => match self
                .storage
                .get_agent(&key.workspace_id, &sess.agent_id)
                .await
                .ok()
                .flatten()
            {
                Some(agent) => ModelDescriptor {
                    provider: agent.provider,
                    model: agent.model,
                    provider_config_id: None,
                },
                None => ModelDescriptor {
                    provider: "local-demo".to_string(),
                    model: "local-demo-v2".to_string(),
                    provider_config_id: None,
                },
            },
            None => return,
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
                "provider": descriptor.provider,
                "model": descriptor.model
            }),
            is_user_input: false,
            created_at_ms: now,
        };
        let Ok((head_after_run, committed_run)) = self
            .storage
            .commit_runner_events(
                key,
                &self.config.owner_id,
                epoch,
                &[running_ev],
                &ThreadHeadPatch {
                    expected_applied_seq: applied_seq,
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
        else {
            return;
        };
        applied_seq = head_after_run.applied_seq;
        self.doorbell.publish(&committed_run).await;

        // 2. Provision & Claim Rust Native Local Environment Bond (verified by ILVM RV)
        let sandbox_dir = self
            .config
            .workdir_root
            .join(format!("{}_{}", key.session_id, key.thread_id));
        let mut env_bond = match LocalEnvironmentBond::provision_and_claim(sandbox_dir) {
            Ok(b) => b,
            Err(err) => {
                self.emit_terminal_error(key, &mut applied_seq, consumed_input_seq, epoch, &err)
                    .await;
                return;
            }
        };

        // 3. Drive Shielded POMDP Episode step-by-step
        let shield = DeterministicShield;
        let mut episode = Episode::new(
            turn_id.clone(),
            epoch,
            ShieldLevel::Standard,
            Budget::new(self.config.max_steps_per_turn, 1_000_000),
        );
        let mut history = History::new(&key.thread_id);

        for step_index in 0..(self.config.max_steps_per_turn as usize) {
            if episode.terminal {
                break;
            }
            let all_events = self
                .storage
                .list_thread_events(key, 0)
                .await
                .unwrap_or_default();
            let belief = project_belief(&key.thread_id, &all_events, &episode);

            let turn_out = match self
                .model_port
                .select_next(&descriptor, &belief, step_index)
                .await
            {
                Ok(out) => out,
                Err(err) => {
                    let _ = env_bond.release_and_tombstone();
                    self.emit_terminal_error(key, &mut applied_seq, consumed_input_seq, epoch, &err)
                        .await;
                    return;
                }
            };

            match shield.admit(&episode, turn_out.proposal) {
                ShieldVerdict::Admit(Proposal::InvokeAction(action)) => {
                    let obs = env_bond.step(&action);
                    let is_ambiguous = matches!(obs, Observation::Ambiguous { .. });
                    let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
                    let action_clone = action.clone();
                    let _ = shield.commit_observation(&mut episode, &mut history, action, obs);

                    let t_now = self.now_ms();
                    let batch = vec![
                        NewEventInput {
                            event_id: self.next_ev_id("tu"),
                            event_type: "agent.tool_use".to_string(),
                            dedupe_key: None,
                            payload: serde_json::json!({
                                "call_id": action_clone.id,
                                "name": action_clone.kind,
                                "effect_class": action_clone.effect_class,
                                "input": action_clone.params,
                                "env_lease_epoch": env_bond.lease_epoch()
                            }),
                            is_user_input: false,
                            created_at_ms: t_now,
                        },
                        NewEventInput {
                            event_id: self.next_ev_id("tr"),
                            event_type: "agent.tool_result".to_string(),
                            dedupe_key: Some(format!("res:{}", action_clone.id)),
                            payload: serde_json::json!({
                                "call_id": action_clone.id,
                                "name": action_clone.kind,
                                "observation": obs_json
                            }),
                            is_user_input: false,
                            created_at_ms: t_now + 1,
                        },
                    ];

                    if let Ok((next_head, committed)) = self
                        .storage
                        .commit_runner_events(
                            key,
                            &self.config.owner_id,
                            epoch,
                            &batch,
                            &ThreadHeadPatch {
                                expected_applied_seq: applied_seq,
                                next_settled_seq: None,
                                next_calls_settled_seq: Some(applied_seq + 2),
                                next_consumed_input_seq: Some(consumed_input_seq),
                                next_phase: "running".to_string(),
                                next_ready_kind: "none".to_string(),
                                next_wake_at_ms: None,
                                next_open_calls_count: 0,
                                next_active_turn_id: Some(turn_id.clone()),
                                now_ms: t_now + 1,
                            },
                        )
                        .await
                    {
                        applied_seq = next_head.applied_seq;
                        self.doorbell.publish(&committed).await;
                    } else {
                        let _ = env_bond.release_and_tombstone();
                        return;
                    }

                    if is_ambiguous {
                        episode.terminal = true;
                        break;
                    }
                }
                ShieldVerdict::Admit(Proposal::Terminate { output }) => {
                    let t_now = self.now_ms();
                    let msg_ev = NewEventInput {
                        event_id: self.next_ev_id("msg"),
                        event_type: "agent.message".to_string(),
                        dedupe_key: None,
                        payload: serde_json::json!({
                            "content": output,
                            "sandbox_root": env_bond.root().display().to_string(),
                            "env_lease_epoch": env_bond.lease_epoch(),
                            "budget_spent_steps": episode.budget.spent_steps
                        }),
                        is_user_input: false,
                        created_at_ms: t_now,
                    };
                    if let Ok((next_head, committed)) = self
                        .storage
                        .commit_runner_events(
                            key,
                            &self.config.owner_id,
                            epoch,
                            &[msg_ev],
                            &ThreadHeadPatch {
                                expected_applied_seq: applied_seq,
                                next_settled_seq: None,
                                next_calls_settled_seq: Some(applied_seq + 1),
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
                    {
                        applied_seq = next_head.applied_seq;
                        self.doorbell.publish(&committed).await;
                    }
                    episode.terminal = true;
                    break;
                }
                ShieldVerdict::Deny(violation) => {
                    let _ = env_bond.release_and_tombstone();
                    self.emit_terminal_error(
                        key,
                        &mut applied_seq,
                        consumed_input_seq,
                        epoch,
                        &violation.to_string(),
                    )
                    .await;
                    return;
                }
                ShieldVerdict::Suspend(_) | ShieldVerdict::Admit(_) => {
                    episode.terminal = true;
                    break;
                }
            }
        }

        // 4. Release & Tombstone Environment Bond (verified via ILVM), emit idle, settle via CAS #5
        let _ = env_bond.release_and_tombstone();
        let t_idle = self.now_ms();
        let idle_ev = NewEventInput {
            event_id: self.next_ev_id("idle"),
            event_type: "session.status_idle".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({
                "turn_id": turn_id,
                "epoch": epoch,
                "env_state": format!("{:?}", env_bond.lease_state().instance_state)
            }),
            is_user_input: false,
            created_at_ms: t_idle,
        };
        if let Ok((next_head, committed)) = self
            .storage
            .commit_runner_events(
                key,
                &self.config.owner_id,
                epoch,
                &[idle_ev],
                &ThreadHeadPatch {
                    expected_applied_seq: applied_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(applied_seq + 1),
                    next_consumed_input_seq: Some(consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(turn_id),
                    now_ms: t_idle,
                },
            )
            .await
        {
            applied_seq = next_head.applied_seq;
            self.doorbell.publish(&committed).await;
        }
        let _ = self
            .storage
            .settle_thread(
                key,
                &self.config.owner_id,
                epoch,
                applied_seq,
                consumed_input_seq,
                t_idle + 1,
            )
            .await;
    }

    async fn emit_terminal_error(
        &self,
        key: &ThreadKey,
        applied_seq: &mut u64,
        consumed_input_seq: u64,
        epoch: u64,
        message: &str,
    ) {
        let now = self.now_ms();
        let err_ev = NewEventInput {
            event_id: self.next_ev_id("err"),
            event_type: "session.error".to_string(),
            dedupe_key: None,
            payload: serde_json::json!({ "message": message }),
            is_user_input: false,
            created_at_ms: now,
        };
        if let Ok((next_head, committed)) = self
            .storage
            .commit_runner_events(
                key,
                &self.config.owner_id,
                epoch,
                &[err_ev],
                &ThreadHeadPatch {
                    expected_applied_seq: *applied_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(*applied_seq + 1),
                    next_consumed_input_seq: Some(consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: None,
                    now_ms: now,
                },
            )
            .await
        {
            *applied_seq = next_head.applied_seq;
            self.doorbell.publish(&committed).await;
        }
        let _ = self
            .storage
            .settle_thread(
                key,
                &self.config.owner_id,
                epoch,
                *applied_seq,
                consumed_input_seq,
                now + 1,
            )
            .await;
    }
}

fn project_belief(thread_id: &str, events: &[SessionEventRecord], episode: &Episode) -> Belief {
    let last_user_prompt = events
        .iter()
        .rev()
        .find(|e| e.event_type == "user.message")
        .and_then(|e| e.payload.get("text").and_then(|v| v.as_str()))
        .unwrap_or("")
        .to_string();
    let last_observation = events
        .iter()
        .rev()
        .find(|e| e.event_type == "agent.tool_result")
        .map(|e| e.payload.clone())
        .unwrap_or(serde_json::Value::Null);
    let compact_events: Vec<serde_json::Value> = events
        .iter()
        .map(|e| {
            serde_json::json!({
                "seq": e.thread_seq,
                "type": e.event_type,
                "payload": e.payload
            })
        })
        .collect();

    Belief {
        thread_id: thread_id.to_string(),
        history_watermark: events.last().map_or(0, |e| e.thread_seq),
        active_options: Vec::new(),
        ambiguous_unreconciled: episode.ambiguous_action_id.is_some(),
        projected_context: serde_json::json!({
            "last_user_prompt": last_user_prompt,
            "last_observation": last_observation,
            "events": compact_events
        }),
        remaining_budget: episode.budget,
    }
}
