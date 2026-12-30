//! Primary leased episode execution loop (`EpisodeController::execute_claimed_episode`):
//! drives belief projection, streaming LLM inference with speculative prefix prefetch,
//! direct ILVM `episode_step_v1_tokio::drive_tokio_interruptible` step execution (`step_driver.rs`),
//! delegated action/bundle dispatch (`dispatch.rs`), independent outcome grading (`outcome.rs`),
//! environment provisioning (`egress_env.rs`), and dual-mode compaction & settlement (`settle.rs`).

use std::sync::Arc;
use std::time::Duration;

use openma_core::acp_harness::parse_acp_harness_spec;
use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{
    Budget, CompactionPolicy, DelegationConfig, ShieldLevel, extract_active_outcome_from_events,
    parse_shield_level,
};
use openma_storage::{NewEventInput, StorageError, ThreadHeadPatch, ThreadKey};
use tokio::sync::watch;

use super::EpisodeController;
use super::acp_harness::AcpTurnExecArgs;
use super::helpers::{AbortOnDrop, is_external_result_event, now_ms_raw};
use super::outcome::OutcomeEvalFlow;
use super::step_driver::{
    HostStepEnv, HostStepResult, HostStepState, drive_host_episode_step,
};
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

        // Resolve Session, per-session CompactionPolicy, & Agent `(provider, model, harness)` descriptor
        let (descriptor, agent_harness, agent_spec, session_config) = match self
            .storage
            .get_session(&key.workspace_id, &key.session_id)
            .await
            .ok()
            .flatten()
        {
            Some(sess) => {
                let (desc, harness, spec) = match self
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
                        agent.harness,
                        agent.spec,
                    ),
                    None => (
                        ModelDescriptor {
                            provider: "local-demo".to_string(),
                            model: "local-demo-v2".to_string(),
                            provider_config_id: None,
                        },
                        "default".to_string(),
                        serde_json::json!({}),
                    ),
                };
                (desc, harness, spec, sess.config)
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
            .provision_session_environment(key, &session_config, &agent_spec)
            .await
        {
            Ok(b) => b,
            Err(err) => {
                self.emit_terminal_error(key, &mut applied_seq, consumed_input_seq, epoch, &err)
                    .await;
                return;
            }
        };

        // 4. Drive either External ACP Sandbox Harness (`OpaquePolicy`, `INV-S33`) OR
        //    100% Stateless White-Box POMDP Loop (`episode_step_v1_tokio`)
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
        let mut interrupted_by_seq: Option<u64> = if is_interrupt_only_turn {
            Some(last_interrupt_seq)
        } else {
            None
        };

        if !resumed_ambiguous && !is_compact_only_turn && !is_interrupt_only_turn {
            let parsed_acp_spec = match parse_acp_harness_spec(&agent_harness, &agent_spec, &session_config) {
                Ok(spec_opt) => spec_opt,
                Err(err) => {
                    let _ = env_bond.release_and_tombstone();
                    self.emit_terminal_error(key, &mut applied_seq, consumed_input_seq, epoch, &err)
                        .await;
                    return;
                }
            };

            if let Some(acp_spec) = parsed_acp_spec {
                let outcome = self
                    .run_acp_harness_turn(
                        AcpTurnExecArgs {
                            key,
                            epoch,
                            turn_id: &turn_id,
                            descriptor: &descriptor,
                            acp_spec,
                            parent_shield,
                            env_bond: &env_bond,
                            mcp_ctx: &mcp_ctx,
                            session_config: &session_config,
                            initial_budget,
                            turn_interrupt_floor,
                        },
                        &mut applied_seq,
                        &mut consumed_input_seq,
                        &mut cached_events,
                        &mut interrupt_rx,
                        &mut lease_lost_rx,
                    )
                    .await;
                match outcome {
                    HostStepResult::Interrupted(int_seq) => {
                        consumed_input_seq = consumed_input_seq.max(int_seq);
                        interrupted_by_seq = Some(int_seq);
                    }
                    HostStepResult::EarlyReturn => {
                        let _ = env_bond.release_and_tombstone();
                        return;
                    }
                    HostStepResult::CompleteForOutcomeCheck { .. }
                    | HostStepResult::Continue
                    | HostStepResult::BreakToSettle => {}
                }
            } else {
            let step_env = HostStepEnv {
                controller: self,
                key,
                epoch,
                turn_id: &turn_id,
                base_seq,
                parent_depth,
                parent_shield,
                max_session_steps,
                max_cost_picodollars,
                initial_budget,
                descriptor: &descriptor,
                delegation_cfg: &delegation_cfg,
                delegation_tool_schemas: &delegation_tool_schemas,
                env_bond: &env_bond,
                effective_compaction: &effective_compaction,
                session_memory_store_id: session_memory_store_id.as_deref(),
                enable_ask_user,
                turn_interrupt_floor,
            };

            'step_loop: loop {
                let outcome = drive_host_episode_step(
                    &step_env,
                    HostStepState {
                        mcp_ctx: &mut mcp_ctx,
                        applied_seq: &mut applied_seq,
                        consumed_input_seq: &mut consumed_input_seq,
                        cached_events: &mut cached_events,
                        interrupt_rx: &mut interrupt_rx,
                        lease_lost_rx: &mut lease_lost_rx,
                    },
                )
                .await;

                match outcome {
                    HostStepResult::Continue => continue 'step_loop,
                    HostStepResult::CompleteForOutcomeCheck { next_budget } => {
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
                                    next_budget,
                                    &mut applied_seq,
                                    &mut consumed_input_seq,
                                    &mut cached_events,
                                    &mut interrupt_rx,
                                    turn_interrupt_floor,
                                    &mut lease_lost_rx,
                                )
                                .await
                            {
                                OutcomeEvalFlow::ContinueRevision => continue 'step_loop,
                                OutcomeEvalFlow::Settled => break 'step_loop,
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
                        break 'step_loop;
                    }
                    HostStepResult::BreakToSettle => break 'step_loop,
                    HostStepResult::Interrupted(int_seq) => {
                        consumed_input_seq = consumed_input_seq.max(int_seq);
                        interrupted_by_seq = Some(int_seq);
                        break 'step_loop;
                    }
                    HostStepResult::EarlyReturn => return,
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
