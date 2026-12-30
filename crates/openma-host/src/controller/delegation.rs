//! Multi-Thread Sub-Agent Delegation (`INV-S4`, `INV-S15`, `INV-L13`) and the unified
//! isolated child-thread execution engine (`depth = 1`) shared verbatim by Sub-Agents
//! and the Independent Outcome Grader (`INV-S16`).

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use openma_core::bonds::ModelDescriptor;
use openma_core::metering::estimate_turn_cost_picodollars;
use openma_core::pomdp::{
    Action, Budget, CompactionPolicy, DelegationConfig, DelegationTarget,
    GENERAL_SUBAGENT_AGENT_ID, Observation, OutcomeEvidenceEntry, OutcomeEvidenceKind,
    OutcomeUsageSummary, Priors, ShieldLevel, StatelessTransition, SUBMIT_OUTCOME_VERDICT_TOOL_NAME,
    VERIFY_COMMAND_TOOL_NAME, admit_subagent_delegation, is_delegation_action_kind,
    outcome_grader_tool_schemas, parse_shield_level, reconstruct_episode, reduce_stateless_step,
    shield_level_label,
};
use openma_core::protocol::{SessionEventRecord, UsageEventRecord};
use openma_storage::prefetch::PrefetchStagingPort;
use openma_storage::{NewEventInput, StoragePort, ThreadHeadPatch, ThreadKey};
use tokio::sync::watch;
use tokio::task::JoinSet;

use super::EpisodeController;
use super::helpers::{
    build_turn_history, now_ms_raw, project_belief, wait_cancel_flag, wait_for_user_interrupt,
    wait_lease_lost,
};
use super::tools::execute_env_action_with_prefetch_shared;
use crate::doorbell::{DoorbellFrame, SessionDoorbell};
use crate::model_port::ModelPort;
use crate::ports::{EnvironmentSession, McpCatalogSnapshot};

pub(super) enum DelegationBatchStatus {
    Completed,
    Interrupted(u64),
    LeaseLost,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum ChildThreadRole {
    SubAgent,
    OutcomeGrader,
}

pub(super) struct ChildThreadRunReport {
    pub(super) observation: Observation,
    pub(super) interrupted: bool,
    pub(super) final_text: String,
    pub(super) error_msg: Option<String>,
    pub(super) usage: OutcomeUsageSummary,
    pub(super) evidence: Vec<OutcomeEvidenceEntry>,
    pub(super) submitted_verdict: Option<serde_json::Value>,
}

impl EpisodeController {
    /// Executes 1 or N parallel Multi-Thread Sub-Agent / Callable Agent delegations under
    /// `INV-S4` + `INV-S15` + `INV-L13`:
    /// - Enforces single-level depth (`parent_depth == 0`), Shield lattice monotonicity
    ///   (`child_shield <= parent_shield`), and additive Assume-Guarantee budget conservation
    ///   across all parallel children (`sum(child_budgets) <= parent.remaining_budget()`).
    /// - WAL-commits `agent.tool_use` + `session.thread_created` on the parent thread BEFORE
    ///   spawning concurrent child tasks on isolated `sthr_*` threads.
    /// - Propagates parent `user.interrupt` / lease loss to EVERY running child via a shared
    ///   cancellation channel and joins all children cleanly so zero orphan tasks remain.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn execute_delegation_batch(
        &self,
        key: &ThreadKey,
        epoch: u64,
        turn_id: &str,
        parent_depth: u64,
        parent_shield: ShieldLevel,
        parent_budget: Budget,
        parent_descriptor: &ModelDescriptor,
        delegation_cfg: &DelegationConfig,
        env_bond: &Arc<dyn EnvironmentSession>,
        compaction_policy: &CompactionPolicy,
        memory_store_id: Option<&str>,
        actions: &[Action],
        applied_seq: &mut u64,
        consumed_input_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
        interrupt_rx: &mut tokio::sync::broadcast::Receiver<DoorbellFrame>,
        turn_interrupt_floor: u64,
        lease_lost_rx: &mut watch::Receiver<bool>,
    ) -> DelegationBatchStatus {
        struct AdmittedSpawn {
            idx: usize,
            action: Action,
            child_thread_id: String,
            agent_id: String,
            agent_name: String,
            task: String,
            descriptor: ModelDescriptor,
            child_shield: ShieldLevel,
            child_budget: Budget,
        }

        let t_wal = self.now_ms();
        let mut remaining_pool = parent_budget;
        let mut admitted: Vec<AdmittedSpawn> = Vec::new();
        let mut immediate_results: BTreeMap<usize, (Option<String>, Observation, bool)> =
            BTreeMap::new();
        let mut wal_events: Vec<NewEventInput> = Vec::with_capacity(actions.len() * 2);

        for (idx, action) in actions.iter().enumerate() {
            wal_events.push(NewEventInput {
                event_id: self.next_ev_id("tu"),
                event_type: "agent.tool_use".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "call_id": action.id,
                    "name": action.kind,
                    "effect_class": action.effect_class,
                    "input": action.params,
                }),
                is_user_input: false,
                created_at_ms: t_wal,
            });

            let Some(target) = delegation_cfg.resolve_target(&action.kind) else {
                immediate_results.insert(
                    idx,
                    (
                        None,
                        Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({
                                "ok": false,
                                "error": format!("delegation tool `{}` is not enabled on this agent", action.kind),
                            }),
                            cost_picodollars: 0,
                        },
                        false,
                    ),
                );
                continue;
            };

            let task = action
                .params
                .get("task")
                .or_else(|| action.params.get("prompt"))
                .or_else(|| action.params.get("message"))
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            if task.is_empty() {
                immediate_results.insert(
                    idx,
                    (
                        None,
                        Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({
                                "ok": false,
                                "error": "delegation task cannot be empty",
                            }),
                            cost_picodollars: 0,
                        },
                        false,
                    ),
                );
                continue;
            }

            let req_param_shield = action
                .params
                .get("shield_level")
                .and_then(|v| v.as_str())
                .and_then(parse_shield_level);
            let req_param_steps = action.params.get("max_steps").and_then(|v| v.as_u64());
            let req_param_cost = action
                .params
                .get("max_cost_picodollars")
                .and_then(|v| v.as_u64());

            let (agent_id, agent_name, child_desc, cfg_shield, cfg_steps, cfg_cost) = match target {
                DelegationTarget::General => (
                    GENERAL_SUBAGENT_AGENT_ID.to_string(),
                    "General Sub-Agent".to_string(),
                    parent_descriptor.clone(),
                    req_param_shield,
                    req_param_steps,
                    req_param_cost,
                ),
                DelegationTarget::Callable(c) => {
                    let resolved_desc = match self
                        .storage
                        .get_agent(&key.workspace_id, &c.agent_id)
                        .await
                        .ok()
                        .flatten()
                    {
                        Some(rec) => ModelDescriptor {
                            provider: rec.provider,
                            model: rec.model,
                            provider_config_id: None,
                        },
                        None => parent_descriptor.clone(),
                    };
                    (
                        c.agent_id,
                        c.name,
                        resolved_desc,
                        req_param_shield.or(c.shield_level),
                        req_param_steps.or(c.max_steps),
                        req_param_cost.or(c.max_cost_picodollars),
                    )
                }
            };

            let remaining_slots = (actions.len().saturating_sub(idx)).max(1) as u64;
            let default_steps_share = Some(
                (remaining_pool.remaining_steps() / remaining_slots)
                    .max(1)
                    .min(remaining_pool.remaining_steps())
                    .min(openma_core::pomdp::DEFAULT_SUBAGENT_MAX_STEPS),
            );
            let default_cost_share = Some(
                (remaining_pool.remaining_cost_picodollars() / remaining_slots)
                    .max(1)
                    .min(remaining_pool.remaining_cost_picodollars()),
            );

            let adm = match admit_subagent_delegation(
                parent_depth,
                parent_shield,
                remaining_pool,
                cfg_shield,
                cfg_steps.or(default_steps_share),
                cfg_cost.or(default_cost_share),
            ) {
                Ok(a) => a,
                Err(reason) => {
                    immediate_results.insert(
                        idx,
                        (
                            None,
                            Observation::Deterministic {
                                action_id: action.id.clone(),
                                payload: serde_json::json!({
                                    "ok": false,
                                    "error": reason,
                                }),
                                cost_picodollars: 0,
                            },
                            false,
                        ),
                    );
                    continue;
                }
            };

            // Deduct allocated budget from remaining pool so parallel siblings satisfy
            // Assume-Guarantee additive conservation (`sum(child_alloc) <= parent.remaining()`).
            remaining_pool.spent_steps = remaining_pool
                .spent_steps
                .saturating_add(adm.child_budget.max_steps);
            remaining_pool.spent_cost_picodollars = remaining_pool
                .spent_cost_picodollars
                .saturating_add(adm.child_budget.max_cost_picodollars);

            let safe_slug: String = action
                .id
                .chars()
                .map(|ch| {
                    if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
                        ch
                    } else {
                        '_'
                    }
                })
                .collect();
            let child_thread_id = format!("sthr_{safe_slug}");
            let child_key = ThreadKey::new(&key.workspace_id, &key.session_id, &child_thread_id);
            let _ = self.storage.ensure_thread(&child_key, t_wal).await;

            wal_events.push(NewEventInput {
                event_id: self.next_ev_id("thrc"),
                event_type: "session.thread_created".to_string(),
                dedupe_key: Some(format!("thread_created:{child_thread_id}")),
                payload: serde_json::json!({
                    "child_thread_id": child_thread_id,
                    "parent_thread_id": key.thread_id,
                    "call_id": action.id,
                    "agent_id": agent_id,
                    "agent_name": agent_name,
                    "task": task,
                    "shield_level": shield_level_label(adm.child_shield),
                    "max_steps": adm.child_budget.max_steps,
                    "max_cost_picodollars": adm.child_budget.max_cost_picodollars,
                }),
                is_user_input: false,
                created_at_ms: t_wal,
            });

            admitted.push(AdmittedSpawn {
                idx,
                action: action.clone(),
                child_thread_id,
                agent_id,
                agent_name,
                task,
                descriptor: child_desc,
                child_shield: adm.child_shield,
                child_budget: adm.child_budget,
            });
        }

        // WAL-commit parent `agent.tool_use` + `session.thread_created` BEFORE launching children!
        let open_n = actions.len() as u64;
        if self
            .commit_with_steering_refresh(
                key,
                epoch,
                applied_seq,
                cached_events,
                &wal_events,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(*consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: open_n,
                    next_active_turn_id: Some(turn_id.to_string()),
                    now_ms: t_wal,
                },
            )
            .await
            .is_err()
        {
            return DelegationBatchStatus::LeaseLost;
        }

        // Spawn all admitted child sub-agents concurrently via JoinSet with shared cancellation!
        let (cancel_tx, cancel_rx) = watch::channel(false);
        let mut join_set: JoinSet<(usize, String, Observation, bool)> = JoinSet::new();

        for spawn in admitted {
            let storage = self.storage.clone();
            let doorbell = self.doorbell.clone();
            let model_port = self.model_port.clone();
            let prefetch = self.prefetch.clone();
            let env_bond = env_bond.clone();
            let owner_id = format!("{}_sub_{}", self.config.owner_id, spawn.child_thread_id);
            let lease_ttl_ms = self.config.lease_ttl_ms;
            let command_timeout = self.config.command_timeout;
            let enable_prefetch = self.config.enable_speculative_prefetch;
            let policy = compaction_policy.clone();
            let mem_store_id = memory_store_id.map(str::to_string);
            let parent_key = key.clone();
            let mut child_cancel_rx = cancel_rx.clone();

            join_set.spawn(async move {
                let report = run_isolated_child_thread_episode(
                    storage,
                    doorbell,
                    model_port,
                    prefetch,
                    env_bond,
                    parent_key,
                    spawn.child_thread_id.clone(),
                    spawn.action.id.clone(),
                    spawn.agent_id,
                    spawn.agent_name,
                    spawn.task,
                    spawn.descriptor,
                    ChildThreadRole::SubAgent,
                    spawn.child_shield,
                    spawn.child_budget,
                    owner_id,
                    lease_ttl_ms,
                    command_timeout,
                    enable_prefetch,
                    policy,
                    mem_store_id,
                    &mut child_cancel_rx,
                )
                .await;
                (spawn.idx, spawn.child_thread_id, report.observation, report.interrupted)
            });
        }

        let mut interrupted_seq: Option<u64> = None;
        let mut lost_lease = false;

        while !join_set.is_empty() {
            tokio::select! {
                biased;
                int_seq = wait_for_user_interrupt(
                    &self.storage,
                    key,
                    interrupt_rx,
                    turn_interrupt_floor,
                ), if interrupted_seq.is_none() => {
                    interrupted_seq = Some(int_seq);
                    let _ = cancel_tx.send(true);
                }
                _ = wait_lease_lost(lease_lost_rx), if !lost_lease => {
                    lost_lease = true;
                    let _ = cancel_tx.send(true);
                }
                joined = join_set.join_next() => {
                    match joined {
                        Some(Ok((idx, child_tid, obs, was_interrupted))) => {
                            immediate_results.insert(idx, (Some(child_tid), obs, was_interrupted));
                        }
                        Some(Err(err)) => {
                            let _ = err;
                        }
                        None => break,
                    }
                }
            }
        }

        if lost_lease {
            return DelegationBatchStatus::LeaseLost;
        }

        // Commit all parent `agent.tool_result` entries atomically in canonical action order
        let t_res = self.now_ms();
        let mut res_evs = Vec::with_capacity(actions.len());
        for (idx, action) in actions.iter().enumerate() {
            let (child_tid, obs, was_int) = immediate_results.remove(&idx).unwrap_or_else(|| {
                (
                    None,
                    Observation::Ambiguous {
                        action_id: action.id.clone(),
                        reason: "sub-agent task ended without result".to_string(),
                    },
                    interrupted_seq.is_some(),
                )
            });
            let obs_json = serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
            let mut payload = serde_json::json!({
                "call_id": action.id,
                "name": action.kind,
                "observation": obs_json,
                "interrupted": was_int || interrupted_seq.is_some(),
            });
            if let Some(tid) = child_tid {
                payload["child_thread_id"] = serde_json::Value::String(tid);
            }
            res_evs.push(NewEventInput {
                event_id: self.next_ev_id("tr"),
                event_type: "agent.tool_result".to_string(),
                dedupe_key: Some(format!("res:{}", action.id)),
                payload,
                is_user_input: false,
                created_at_ms: t_res,
            });
        }
        let res_len = res_evs.len() as u64;
        if let Some(int_seq) = interrupted_seq {
            *consumed_input_seq = (*consumed_input_seq).max(int_seq);
        }
        if self
            .commit_with_steering_refresh(
                key,
                epoch,
                applied_seq,
                cached_events,
                &res_evs,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(seq + res_len),
                    next_consumed_input_seq: Some(*consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(turn_id.to_string()),
                    now_ms: t_res,
                },
            )
            .await
            .is_err()
        {
            return DelegationBatchStatus::LeaseLost;
        }

        if let Some(int_seq) = interrupted_seq {
            DelegationBatchStatus::Interrupted(int_seq)
        } else {
            DelegationBatchStatus::Completed
        }
    }

}

/// Unified isolated child-thread execution engine (`depth = 1`) shared verbatim by BOTH:
///  - **Sub-Agent Delegation** (`ChildThreadRole::SubAgent`, `INV-S4` / `INV-S15`), AND
///  - **Independent Outcome Grader** (`ChildThreadRole::OutcomeGrader`, `ShieldLevel::ReadOnly`, `INV-S16`).
///
/// Shares the parent's `EnvironmentSession`, enforces strict `child_shield` and `child_budget`,
/// attributes all LLM tokens/picodollars strictly to `child_thread_id` (zero double-billing),
/// forbids depth > 1 re-delegation, and cancels immediately on parent `user.interrupt`.
#[allow(clippy::too_many_arguments)]
pub(super) async fn run_isolated_child_thread_episode(
    storage: Arc<dyn StoragePort>,
    doorbell: Arc<SessionDoorbell>,
    model_port: Arc<dyn ModelPort>,
    prefetch: Arc<dyn PrefetchStagingPort>,
    env_bond: Arc<dyn EnvironmentSession>,
    parent_key: ThreadKey,
    child_thread_id: String,
    parent_call_id: String,
    agent_id: String,
    agent_name: String,
    task: String,
    descriptor: ModelDescriptor,
    role: ChildThreadRole,
    child_shield: ShieldLevel,
    child_budget: Budget,
    owner_id: String,
    lease_ttl_ms: i64,
    command_timeout: Duration,
    enable_prefetch: bool,
    compaction_policy: CompactionPolicy,
    memory_store_id: Option<String>,
    cancel_rx: &mut watch::Receiver<bool>,
) -> ChildThreadRunReport {
    let child_key = ThreadKey::new(&parent_key.workspace_id, &parent_key.session_id, &child_thread_id);
    let mut seq_counter = 1u64;
    let mut next_id = |prefix: &str| {
        seq_counter += 1;
        format!("{prefix}_{}_{}_{}", child_thread_id, now_ms_raw(), seq_counter)
    };

    let err_report = |action_id: String, msg: String| ChildThreadRunReport {
        observation: Observation::Deterministic {
            action_id,
            payload: serde_json::json!({ "ok": false, "error": msg }),
            cost_picodollars: 0,
        },
        interrupted: false,
        final_text: String::new(),
        error_msg: Some(msg),
        usage: OutcomeUsageSummary::default(),
        evidence: Vec::new(),
        submitted_verdict: None,
    };

    let t0 = now_ms_raw();
    if let Err(err) = storage.ensure_thread(&child_key, t0).await {
        return err_report(parent_call_id, err.to_string());
    }

    let head0 = match storage.read_head(&child_key).await {
        Ok(h) => h,
        Err(err) => return err_report(parent_call_id, err.to_string()),
    };
    let mut child_applied = head0.applied_seq;
    let mut child_events = storage
        .list_thread_events(&child_key, 0)
        .await
        .unwrap_or_default();
    let user_ev = NewEventInput {
        event_id: next_id("cu"),
        event_type: "user.message".to_string(),
        dedupe_key: None,
        payload: serde_json::json!({
            "text": task,
            "parent_thread_id": parent_key.thread_id,
            "parent_call_id": parent_call_id,
            "agent_id": agent_id,
            "agent_name": agent_name,
            "role": match role {
                ChildThreadRole::SubAgent => "subagent",
                ChildThreadRole::OutcomeGrader => "outcome_grader",
            },
        }),
        is_user_input: true,
        created_at_ms: t0,
    };
    let child_input_seq = match storage
        .append_user_events(&child_key, child_applied, &[user_ev], t0)
        .await
    {
        Ok((h, committed)) => {
            child_applied = h.applied_seq;
            child_events.extend(committed.clone());
            doorbell.publish(&committed).await;
            h.last_input_seq
        }
        Err(err) => return err_report(parent_call_id, err.to_string()),
    };

    let child_epoch = match storage
        .acquire_lease(&child_key, 0, &owner_id, t0, lease_ttl_ms)
        .await
    {
        Ok(lease) => lease.epoch,
        Err(err) => return err_report(parent_call_id, err.to_string()),
    };

    let empty_mcp = McpCatalogSnapshot::default();
    let grader_tools = if role == ChildThreadRole::OutcomeGrader {
        outcome_grader_tool_schemas()
    } else {
        Vec::new()
    };
    let mut final_text = String::new();
    let mut stop_reason = "end_turn".to_string();
    let mut interrupted = false;
    let mut usage_summary = OutcomeUsageSummary::default();
    let mut evidence: Vec<OutcomeEvidenceEntry> = Vec::new();
    let mut submitted_verdict: Option<serde_json::Value> = None;
    let mut error_msg: Option<String> = None;

    'child_loop: for step in 0..child_budget.max_steps as usize {
        if *cancel_rx.borrow() {
            interrupted = true;
            stop_reason = "interrupted".to_string();
            break;
        }
        let history = build_turn_history(&child_thread_id, &child_events);
        let episode = reconstruct_episode(
            format!("sub_{child_thread_id}"),
            child_epoch,
            child_shield,
            child_budget,
            &history,
        );
        if episode.terminal || episode.budget.is_exhausted() {
            break;
        }

        // Single-level depth guard (`depth = 1`): empty `delegation_tools`!
        let mut belief = project_belief(
            &child_thread_id,
            0,
            &child_events,
            &compaction_policy,
            &episode,
            &empty_mcp,
            if role == ChildThreadRole::OutcomeGrader {
                None
            } else {
                memory_store_id.as_deref()
            },
            &[],
        );
        if role == ChildThreadRole::OutcomeGrader {
            belief.projected_context["outcome_grader_mode"] = serde_json::Value::Bool(true);
            belief.projected_context["grader_tools"] =
                serde_json::Value::Array(grader_tools.clone());
        }

        let turn_res = tokio::select! {
            biased;
            _ = wait_cancel_flag(cancel_rx) => {
                interrupted = true;
                stop_reason = "interrupted".to_string();
                break;
            }
            res = model_port.select_next(&descriptor, &belief, step) => res,
        };

        let turn_out = match turn_res {
            Ok(out) => out,
            Err(err) => {
                error_msg = Some(err);
                stop_reason = "error".to_string();
                break;
            }
        };

        let step_cost = estimate_turn_cost_picodollars(
            &descriptor.provider,
            &descriptor.model,
            turn_out.input_tokens,
            turn_out.output_tokens,
            turn_out.cache_read_input_tokens,
            turn_out.cache_creation_input_tokens,
        );
        usage_summary.add_step(
            turn_out.input_tokens,
            turn_out.output_tokens,
            turn_out.cache_creation_input_tokens,
            turn_out.cache_read_input_tokens,
            step_cost,
        );
        if turn_out.input_tokens > 0 || turn_out.output_tokens > 0 || step_cost > 0 {
            let _ = storage
                .record_usage_event(UsageEventRecord {
                    workspace_id: child_key.workspace_id.clone(),
                    usage_event_id: next_id("use"),
                    session_id: child_key.session_id.clone(),
                    thread_id: child_key.thread_id.clone(),
                    provider: descriptor.provider.clone(),
                    model: descriptor.model.clone(),
                    input_tokens: turn_out.input_tokens,
                    output_tokens: turn_out.output_tokens,
                    cost_picodollars: step_cost,
                    created_at_ms: now_ms_raw(),
                })
                .await;
        }

        let transition = reduce_stateless_step(
            format!("sub_{child_thread_id}"),
            child_epoch,
            child_shield,
            child_budget,
            &history,
            &Priors::default(),
            turn_out.proposal,
        );

        let batch_actions: Vec<Action> = match transition {
            StatelessTransition::DispatchAction { action, .. } => vec![action],
            StatelessTransition::DispatchBundle { actions, .. } => actions,
            StatelessTransition::Complete { output, .. } => {
                final_text = output
                    .get("text")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .unwrap_or_else(|| output.to_string());
                let t_msg = now_ms_raw();
                let msg_ev = NewEventInput {
                    event_id: next_id("cmsg"),
                    event_type: "agent.message".to_string(),
                    dedupe_key: None,
                    payload: serde_json::json!({
                        "content": output,
                        "parent_thread_id": parent_key.thread_id,
                        "agent_id": agent_id,
                        "agent_name": agent_name,
                    }),
                    is_user_input: false,
                    created_at_ms: t_msg,
                };
                if let Ok((h, committed)) = storage
                    .commit_runner_events(
                        &child_key,
                        &owner_id,
                        child_epoch,
                        &[msg_ev],
                        &ThreadHeadPatch {
                            expected_applied_seq: child_applied,
                            next_settled_seq: None,
                            next_calls_settled_seq: Some(child_applied + 1),
                            next_consumed_input_seq: Some(child_input_seq),
                            next_phase: "running".to_string(),
                            next_ready_kind: "none".to_string(),
                            next_wake_at_ms: None,
                            next_open_calls_count: 0,
                            next_active_turn_id: Some(format!("sub_{child_thread_id}")),
                            now_ms: t_msg,
                        },
                    )
                    .await
                {
                    child_applied = h.applied_seq;
                    child_events.extend(committed.clone());
                    doorbell.publish(&committed).await;
                }
                break;
            }
            StatelessTransition::Halt { violation, .. } => {
                error_msg = Some(violation.to_string());
                stop_reason = "error".to_string();
                let t_err = now_ms_raw();
                let err_ev = NewEventInput {
                    event_id: next_id("cerr"),
                    event_type: "session.error".to_string(),
                    dedupe_key: None,
                    payload: serde_json::json!({
                        "message": violation.to_string(),
                        "parent_thread_id": parent_key.thread_id,
                    }),
                    is_user_input: false,
                    created_at_ms: t_err,
                };
                if let Ok((h, committed)) = storage
                    .commit_runner_events(
                        &child_key,
                        &owner_id,
                        child_epoch,
                        &[err_ev],
                        &ThreadHeadPatch {
                            expected_applied_seq: child_applied,
                            next_settled_seq: None,
                            next_calls_settled_seq: Some(child_applied + 1),
                            next_consumed_input_seq: Some(child_input_seq),
                            next_phase: "running".to_string(),
                            next_ready_kind: "none".to_string(),
                            next_wake_at_ms: None,
                            next_open_calls_count: 0,
                            next_active_turn_id: None,
                            now_ms: t_err,
                        },
                    )
                    .await
                {
                    child_applied = h.applied_seq;
                    child_events.extend(committed.clone());
                    doorbell.publish(&committed).await;
                }
                break;
            }
            StatelessTransition::Suspend { .. } | StatelessTransition::ActivateOption { .. } => {
                break;
            }
        };

        for action in batch_actions {
            if is_delegation_action_kind(&action.kind) {
                error_msg = Some(
                    "INV-S15: recursive sub-agent delegation forbidden at depth=1".to_string(),
                );
                stop_reason = "error".to_string();
                break 'child_loop;
            }
            // Defense-in-depth (`INV-S16`): Outcome Grader can NEVER run `write_file` or raw `bash`.
            if role == ChildThreadRole::OutcomeGrader
                && !matches!(
                    action.kind.as_str(),
                    "list_dir"
                        | "read_file"
                        | "grep_search"
                        | "glob_files"
                        | VERIFY_COMMAND_TOOL_NAME
                        | SUBMIT_OUTCOME_VERDICT_TOOL_NAME
                )
            {
                error_msg = Some(format!(
                    "INV-S16: tool `{}` forbidden inside ReadOnly Outcome Grader thread",
                    action.kind
                ));
                stop_reason = "error".to_string();
                break 'child_loop;
            }

            let t_u = now_ms_raw();
            let use_ev = NewEventInput {
                event_id: next_id("ctu"),
                event_type: "agent.tool_use".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "call_id": action.id,
                    "name": action.kind,
                    "effect_class": action.effect_class,
                    "input": action.params,
                    "parent_thread_id": parent_key.thread_id,
                }),
                is_user_input: false,
                created_at_ms: t_u,
            };
            if let Ok((h, committed)) = storage
                .commit_runner_events(
                    &child_key,
                    &owner_id,
                    child_epoch,
                    &[use_ev],
                    &ThreadHeadPatch {
                        expected_applied_seq: child_applied,
                        next_settled_seq: None,
                        next_calls_settled_seq: None,
                        next_consumed_input_seq: Some(child_input_seq),
                        next_phase: "running".to_string(),
                        next_ready_kind: "none".to_string(),
                        next_wake_at_ms: None,
                        next_open_calls_count: 1,
                        next_active_turn_id: Some(format!("sub_{child_thread_id}")),
                        now_ms: t_u,
                    },
                )
                .await
            {
                child_applied = h.applied_seq;
                child_events.extend(committed.clone());
                doorbell.publish(&committed).await;
            }

            let mut verdict_submitted_now = false;
            let obs = if role == ChildThreadRole::OutcomeGrader
                && action.kind == SUBMIT_OUTCOME_VERDICT_TOOL_NAME
            {
                submitted_verdict = Some(action.params.clone());
                verdict_submitted_now = true;
                Observation::Deterministic {
                    action_id: action.id.clone(),
                    payload: serde_json::json!({ "ok": true, "recorded": true }),
                    cost_picodollars: 0,
                }
            } else if role == ChildThreadRole::OutcomeGrader
                && action.kind == VERIFY_COMMAND_TOOL_NAME
            {
                let obs = tokio::select! {
                    biased;
                    _ = wait_cancel_flag(cancel_rx) => {
                        interrupted = true;
                        stop_reason = "interrupted".to_string();
                        break 'child_loop;
                    }
                    obs = env_bond.step_readonly_staging_async(&action, command_timeout) => obs,
                };
                if evidence.len() < 32 {
                    let target = action
                        .params
                        .get("command")
                        .and_then(|v| v.as_str())
                        .unwrap_or("")
                        .to_string();
                    let (exit_code, summary) = match &obs {
                        Observation::Deterministic { payload, .. } => {
                            let code = payload.get("exit_code").and_then(|v| v.as_i64()).map(|c| c as i32);
                            let out = payload
                                .get("stdout")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim();
                            let err = payload
                                .get("stderr")
                                .and_then(|v| v.as_str())
                                .unwrap_or("")
                                .trim();
                            let s = if !out.is_empty() {
                                out.chars().take(180).collect()
                            } else if !err.is_empty() {
                                format!("stderr: {}", err.chars().take(160).collect::<String>())
                            } else {
                                format!("exit_code={}", code.unwrap_or(-1))
                            };
                            (code, s)
                        }
                        Observation::Ambiguous { reason, .. } => (None, reason.clone()),
                        Observation::Noisy { summary, .. } => (None, summary.clone()),
                        _ => (None, "observed".to_string()),
                    };
                    evidence.push(OutcomeEvidenceEntry {
                        kind: OutcomeEvidenceKind::Command,
                        target,
                        exit_code,
                        summary,
                    });
                }
                obs
            } else {
                let obs = tokio::select! {
                    biased;
                    _ = wait_cancel_flag(cancel_rx) => {
                        interrupted = true;
                        stop_reason = "interrupted".to_string();
                        break 'child_loop;
                    }
                    obs = execute_env_action_with_prefetch_shared(
                        &child_key,
                        &env_bond,
                        &prefetch,
                        &action,
                        command_timeout,
                        enable_prefetch,
                    ) => obs,
                };
                if role == ChildThreadRole::OutcomeGrader
                    && matches!(
                        action.kind.as_str(),
                        "read_file" | "list_dir" | "grep_search" | "glob_files"
                    )
                    && evidence.len() < 32
                {
                    let target = action
                        .params
                        .get("path")
                        .and_then(|v| v.as_str())
                        .unwrap_or(".")
                        .to_string();
                    let summary = match &obs {
                        Observation::Deterministic { payload, .. } => {
                            if let Some(err) = payload.get("error").and_then(|v| v.as_str()) {
                                format!("error: {err}")
                            } else if let Some(c) = payload.get("content").and_then(|v| v.as_str()) {
                                format!("read {} bytes", c.len())
                            } else {
                                "inspected".to_string()
                            }
                        }
                        _ => "inspected".to_string(),
                    };
                    evidence.push(OutcomeEvidenceEntry {
                        kind: OutcomeEvidenceKind::File,
                        target,
                        exit_code: None,
                        summary,
                    });
                }
                obs
            };

            let t_r = now_ms_raw();
            let res_ev = NewEventInput {
                event_id: next_id("ctr"),
                event_type: "agent.tool_result".to_string(),
                dedupe_key: Some(format!("res:{}", action.id)),
                payload: serde_json::json!({
                    "call_id": action.id,
                    "name": action.kind,
                    "observation": serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null),
                }),
                is_user_input: false,
                created_at_ms: t_r,
            };
            if let Ok((h, committed)) = storage
                .commit_runner_events(
                    &child_key,
                    &owner_id,
                    child_epoch,
                    &[res_ev],
                    &ThreadHeadPatch {
                        expected_applied_seq: child_applied,
                        next_settled_seq: None,
                        next_calls_settled_seq: Some(child_applied + 1),
                        next_consumed_input_seq: Some(child_input_seq),
                        next_phase: "running".to_string(),
                        next_ready_kind: "none".to_string(),
                        next_wake_at_ms: None,
                        next_open_calls_count: 0,
                        next_active_turn_id: Some(format!("sub_{child_thread_id}")),
                        now_ms: t_r,
                    },
                )
                .await
            {
                child_applied = h.applied_seq;
                child_events.extend(committed.clone());
                doorbell.publish(&committed).await;
            }
            if verdict_submitted_now || matches!(obs, Observation::Ambiguous { .. }) {
                break 'child_loop;
            }
        }
    }

    // Emit AMA `session.thread_status_idle` (with explicit `interrupted` boolean for #777!)
    // and release child thread lease cleanly.
    let t_idle = now_ms_raw();
    let idle_ev = NewEventInput {
        event_id: next_id("cidle"),
        event_type: "session.thread_status_idle".to_string(),
        dedupe_key: None,
        payload: serde_json::json!({
            "thread_id": child_thread_id,
            "parent_thread_id": parent_key.thread_id,
            "parent_call_id": parent_call_id,
            "agent_id": agent_id,
            "agent_name": agent_name,
            "role": match role {
                ChildThreadRole::SubAgent => "subagent",
                ChildThreadRole::OutcomeGrader => "outcome_grader",
            },
            "stop_reason": stop_reason,
            "interrupted": interrupted,
            "output_text": final_text,
            "error": error_msg,
        }),
        is_user_input: false,
        created_at_ms: t_idle,
    };
    if let Ok((h, committed)) = storage
        .commit_runner_events(
            &child_key,
            &owner_id,
            child_epoch,
            &[idle_ev],
            &ThreadHeadPatch {
                expected_applied_seq: child_applied,
                next_settled_seq: None,
                next_calls_settled_seq: Some(child_applied + 1),
                next_consumed_input_seq: Some(child_input_seq),
                next_phase: "running".to_string(),
                next_ready_kind: "none".to_string(),
                next_wake_at_ms: None,
                next_open_calls_count: 0,
                next_active_turn_id: None,
                now_ms: t_idle,
            },
        )
        .await
    {
        child_applied = h.applied_seq;
        doorbell.publish(&committed).await;
    }
    let _ = storage
        .settle_thread(
            &child_key,
            &owner_id,
            child_epoch,
            child_applied,
            child_input_seq,
            t_idle + 1,
        )
        .await;

    let observation = if interrupted {
        Observation::Ambiguous {
            action_id: parent_call_id,
            reason: format!("child thread `{child_thread_id}` cancelled by parent user.interrupt"),
        }
    } else if let Some(ref err) = error_msg {
        Observation::Deterministic {
            action_id: parent_call_id,
            payload: serde_json::json!({
                "ok": false,
                "child_thread_id": child_thread_id,
                "agent_id": agent_id,
                "error": err,
            }),
            cost_picodollars: usage_summary.cost_picodollars,
        }
    } else {
        Observation::Deterministic {
            action_id: parent_call_id,
            payload: serde_json::json!({
                "ok": true,
                "child_thread_id": child_thread_id,
                "agent_id": agent_id,
                "agent_name": agent_name,
                "text": final_text,
            }),
            cost_picodollars: usage_summary.cost_picodollars,
        }
    };

    ChildThreadRunReport {
        observation,
        interrupted,
        final_text,
        error_msg,
        usage: usage_summary,
        evidence,
        submitted_verdict,
    }
}

