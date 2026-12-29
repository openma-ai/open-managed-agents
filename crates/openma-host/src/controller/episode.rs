//! Primary leased episode execution loop (`EpisodeController::execute_claimed_episode`):
//! drives belief projection, streaming LLM inference with speculative prefix prefetch,
//! parallel `ScoreboardDag` action execution, sub-agent delegation, independent outcome grading,
//! and dual-mode compaction under fenced SQL CAS leases.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;
use std::time::Duration;

use openma_core::bonds::ModelDescriptor;
use openma_core::egress::{EnvironmentNetworkPolicy, extract_vault_forward_rules};
use openma_core::env_layers::{
    EnvLayerPlanRequest, EnvLayerStackPlan, EnvPackagesSpec, EnvPrepStrategy,
    EnvironmentBuildRecord, EnvironmentBuildStatus, SanitizedGithubRepoRef,
    apply_environment_build_transition, extract_github_repo_layers_from_session_config,
    normalize_mount_path, plan_environment_layer_stack, sanitize_repo_url, validate_commit_sha,
};
use openma_core::metering::AdmissionDecision;
use openma_core::pomdp::{
    ActionEffectClass, Budget, COMPACTION_DRAFT_KV_NAMESPACE, CompactionCutDecision,
    CompactionDraft, CompactionMode, CompactionPolicy, DelegationConfig, Observation, Priors,
    ShieldLevel, SpeculativePrefetchKey, StatelessTransition,
    build_deterministic_compaction_summary, compaction_draft_kv_key, decide_compaction_cutover,
    extract_active_outcome_from_events, extract_latest_compaction_checkpoint,
    has_unreconciled_ambiguous_in_events, infer_action_scope, is_delegation_action_kind,
    parse_shield_level, reconstruct_episode, reconstruct_episode_with_checkpoint,
    reduce_stateless_step, slice_events_for_active_window, verify_compaction_cutover_rv,
};
use openma_core::protocol::{BondRecord, SessionEventRecord, SessionThreadHead, UsageEventRecord};
use openma_storage::prefetch::DEFAULT_PREFETCH_TTL_MS;
use openma_storage::{NewEventInput, StorageError, ThreadHeadPatch, ThreadKey};
use tokio::sync::watch;

use super::EpisodeController;
use super::delegation::DelegationBatchStatus;
use super::helpers::{
    AbortOnDrop, build_turn_history, external_result_to_observation, is_external_result_event,
    now_ms_raw, project_belief, wait_for_user_interrupt, wait_lease_lost,
};
use super::outcome::OutcomeEvalFlow;
use crate::doorbell::{CmaDeltaStreamKind, EphemeralPreviewFrame};
use crate::egress_proxy::{EgressProxyConfig, HostEgressProxy};
use crate::model_port::ModelDelta;
use crate::ports::{EnvironmentSession, SandboxEgressAttachment};

/// Wraps an `EnvironmentSession` with a per-session host-side `HostEgressProxy` (`INV-SEC4`)
/// so the proxy shuts down automatically when the sandbox session is released/dropped.
struct EgressBoundEnvironmentSession {
    inner: Arc<dyn EnvironmentSession>,
    _egress_proxy: Arc<HostEgressProxy>,
}

#[async_trait::async_trait]
impl EnvironmentSession for EgressBoundEnvironmentSession {
    fn root_display(&self) -> String {
        self.inner.root_display()
    }
    fn lease_epoch(&self) -> u64 {
        self.inner.lease_epoch()
    }
    fn lease_state_label(&self) -> String {
        self.inner.lease_state_label()
    }
    async fn step_async(
        &self,
        action: &openma_core::pomdp::Action,
        default_timeout: Duration,
    ) -> Observation {
        self.inner.step_async(action, default_timeout).await
    }
    fn release_and_tombstone(&self) -> Result<(), String> {
        self.inner.release_and_tombstone()
    }
    async fn try_execute_speculative_bash_batch(
        &self,
        actions: &[openma_core::pomdp::Action],
        default_timeout: Duration,
    ) -> Option<Vec<Observation>> {
        self.inner
            .try_execute_speculative_bash_batch(actions, default_timeout)
            .await
    }
    async fn step_readonly_staging_async(
        &self,
        action: &openma_core::pomdp::Action,
        default_timeout: Duration,
    ) -> Observation {
        self.inner
            .step_readonly_staging_async(action, default_timeout)
            .await
    }
}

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

        // Resolve Session, per-session CompactionPolicy, & Agent `pi`-style `(provider, model)` descriptor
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
        let parent_depth: u64 = if key.thread_id.starts_with("sthr_")
            || key.thread_id.starts_with("eval_")
        {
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

        // Refresh head under our newly acquired lease
        if let Ok(fresh) = self.storage.read_head(key).await {
            base_seq = fresh.base_seq;
            applied_seq = fresh.applied_seq;
            consumed_input_seq = consumed_input_seq.max(fresh.last_input_seq);
        }

        // Load thread event window ONCE from `base_seq`:
        //  - ActiveHot (`archived_seq <= base_seq`): 0 cold blob reads (hot SQL only)
        //  - ColdFrozen after wake-on-write (`archived_seq > base_seq`): transparently lazy-hydrates
        //    `(base_seq, archived_seq]` from BlobStorePort + hot SQL tail!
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

        // 2. Reconcile any external tool results that arrived while parked in Cold Hibernation (`RequiresAction`)
        //    AND fail-closed any orphaned Pragmatic WAL `agent.tool_use` from a crashed previous epoch (Issue #775 / INV-S2).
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

        // Load frozen MCP catalog context (0ms when Ready; up to 3s grace window when Pending).
        let mut mcp_ctx = self.load_mcp_context(key).await;

        // 2b. Formally Verified Pre-Inference Compaction Cutover (`INV-S11`):
        // Supports `Disabled`, `SyncOnly` (default, zero background work), and `HybridAsync`
        // (0ms CAS promotion of kv_entries draft + stale-draft discard + sync emergency fallback).
        // Atomically advances MCP `window_generation` & unfreezes drifted schemas whenever `base_seq` moves!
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

        let fresh_head = self.storage.read_head(key).await.ok();
        if let Some(ref fh) = fresh_head {
            base_seq = fh.base_seq;
            applied_seq = fh.applied_seq;
            let settled_seq = fh.settled_seq;
            let calls_settled_seq = fh.calls_settled_seq;
            let open_calls_count = fh.open_calls_count;
            let ambiguous_unreconciled = resumed_ambiguous
                || has_unreconciled_ambiguous_in_events(&cached_events, base_seq);

            let kv_key = compaction_draft_kv_key(&key.workspace_id, &key.session_id, &key.thread_id);
            let mut ready_draft: Option<CompactionDraft> = None;
            if effective_compaction.mode == CompactionMode::HybridAsync
                && let Ok(Some(raw_draft)) = self
                    .storage
                    .get_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key, self.now_ms())
                    .await
                && let Ok(draft) = serde_json::from_value::<CompactionDraft>(raw_draft)
            {
                if draft.from_base_seq < base_seq {
                    // Formally verified stale-draft discard (`discard_stale_draft` in `thread_compaction.ilvm`)
                    let _ = self
                        .storage
                        .delete_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key)
                        .await;
                } else {
                    ready_draft = Some(draft);
                }
            }

            let prior_drift_voi_renew = effective_compaction.renew_on_mcp_drift
                && effective_compaction.mode != CompactionMode::Disabled
                && mcp_ctx.has_schema_drift
                && base_seq < settled_seq.min(calls_settled_seq);

            let cut_decision = decide_compaction_cutover(
                &effective_compaction,
                &cached_events,
                base_seq,
                settled_seq,
                calls_settled_seq,
                open_calls_count,
                ambiguous_unreconciled,
                explicit_compact_requested,
                prior_drift_voi_renew,
                ready_draft.as_ref(),
            );

            let mut compacted_now = false;
            match cut_decision {
                CompactionCutDecision::None => {}
                CompactionCutDecision::RefusedUnsettled { reason } => {
                    if explicit_compact_requested {
                        let t_ref = self.now_ms();
                        let ref_ev = NewEventInput {
                            event_id: self.next_ev_id("cmp_ref"),
                            event_type: "session.compaction_refused".to_string(),
                            dedupe_key: None,
                            payload: serde_json::json!({
                                "reason": reason,
                                "base_seq": base_seq,
                                "open_calls_count": open_calls_count,
                                "ambiguous_unreconciled": ambiguous_unreconciled
                            }),
                            is_user_input: false,
                            created_at_ms: t_ref,
                        };
                        let _ = self
                            .commit_with_steering_refresh(
                                key,
                                epoch,
                                &mut applied_seq,
                                &mut cached_events,
                                &[ref_ev],
                                |seq| ThreadHeadPatch {
                                    expected_applied_seq: seq,
                                    next_settled_seq: None,
                                    next_calls_settled_seq: None,
                                    next_consumed_input_seq: Some(consumed_input_seq),
                                    next_phase: "running".to_string(),
                                    next_ready_kind: "none".to_string(),
                                    next_wake_at_ms: None,
                                    next_open_calls_count: open_calls_count,
                                    next_active_turn_id: Some(turn_id.clone()),
                                    now_ms: t_ref,
                                },
                            )
                            .await;
                    }
                }
                CompactionCutDecision::PromoteAsyncDraft(draft) => {
                    if verify_compaction_cutover_rv(
                        true,
                        base_seq,
                        draft.through_seq,
                        settled_seq,
                        calls_settled_seq,
                        open_calls_count,
                        ambiguous_unreconciled,
                    )
                    .is_ok()
                        && self
                            .commit_compaction_with_retry(
                                key,
                                epoch,
                                &mut base_seq,
                                &mut applied_seq,
                                &mut cached_events,
                                draft.from_base_seq,
                                draft.through_seq,
                                draft.compacted_events,
                                draft.summary,
                                "hybrid_async_promote",
                            )
                            .await
                            .is_ok()
                    {
                        let _ = self
                            .storage
                            .delete_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key)
                            .await;
                        compacted_now = true;
                    }
                }
                CompactionCutDecision::RunSyncCompaction {
                    from_base_seq,
                    through_seq,
                } => {
                    if verify_compaction_cutover_rv(
                        false,
                        base_seq,
                        through_seq,
                        settled_seq,
                        calls_settled_seq,
                        open_calls_count,
                        ambiguous_unreconciled,
                    )
                    .is_ok()
                    {
                        let (prior_summary, _) =
                            slice_events_for_active_window(&cached_events, from_base_seq);
                        let slice: Vec<SessionEventRecord> = cached_events
                            .iter()
                            .filter(|e| {
                                e.thread_seq > from_base_seq
                                    && e.thread_seq <= through_seq
                                    && e.event_type != "session.compaction"
                            })
                            .cloned()
                            .collect();
                        let summary = match self
                            .compaction_summarizer
                            .summarize(&slice, prior_summary.as_deref())
                            .await
                        {
                            Ok(s) => s,
                            Err(_) => build_deterministic_compaction_summary(
                                &slice,
                                prior_summary.as_deref(),
                            ),
                        };
                        if self
                            .commit_compaction_with_retry(
                                key,
                                epoch,
                                &mut base_seq,
                                &mut applied_seq,
                                &mut cached_events,
                                from_base_seq,
                                through_seq,
                                slice.len(),
                                summary,
                                "sync_compaction",
                            )
                            .await
                            .is_ok()
                        {
                            let _ = self
                                .storage
                                .delete_kv(COMPACTION_DRAFT_KV_NAMESPACE, &kv_key)
                                .await;
                            compacted_now = true;
                        }
                    }
                }
            }

            if compacted_now
                && let Some(mcp_port) = &self.mcp_port
                && mcp_port.advance_compaction_window(key, self.now_ms()).await
            {
                self.mcp_wake.notify_one();
                mcp_ctx = self.load_mcp_context(key).await;
            }
        }

        // Deterministically restore `activated_tools` / `unlocked_tools` strictly from the active
        // post-compaction EventLog window (`thread_seq > base_seq`)!
        if let Some(mcp_port) = &self.mcp_port {
            let (_, active_for_mcp) = slice_events_for_active_window(&cached_events, base_seq);
            mcp_port.restore_activated_from_events(&mut mcp_ctx, &active_for_mcp);
        }

        // 3. Provision & Claim Environment Bond session via narrow `EnvironmentBondFactory` port
        //    (automatically resolves & Single-Flight builds `environment` + `github_repository`
        //    overlays into a first-class `environment_build` when `environment_id` or
        //    `environment_build_id` is configured on the session!)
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

        // 4. Drive 100% Stateless POMDP Loop step-by-step using `reconstruct_episode` + `reduce_stateless_step`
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

                let belief = project_belief(
                    &key.thread_id,
                    base_seq,
                    &cached_events,
                    &effective_compaction,
                    &episode,
                    &mcp_ctx,
                    session_memory_store_id.as_deref(),
                    &delegation_tool_schemas,
                );

                // Official CMA `span.model_request_start` + pre-allocated stable IDs for
                // ephemeral `event_start`/`event_delta` previews so final canonical
                // `agent.message`/`agent.thinking` reuse the exact same `event_id` (#585).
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
                    let _ = env_bond.release_and_tombstone();
                    return;
                }

                // Stream model response while:
                //  (a) pushing epoch-fenced CMA `event_start`/`event_delta` previews via Doorbell
                //      (NEVER written to SQL EventLog),
                //  (b) launching zero-canonical-pollution Speculative Prefetch for pure reads (`INV-S9`),
                //  (c) racing against lease loss and real-time `user.interrupt` cancellation!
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
                    let mut on_delta = |delta: ModelDelta| {
                        match delta {
                            ModelDelta::ThinkingStart => {
                                // Per CMA BetaManagedAgentsAgentThinkingPreview: start-only preview!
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
                                        "read_file" | "list_dir" | "bash"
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
                            consumed_input_seq = consumed_input_seq.max(int_seq);
                            // Per CMA contract: interrupted model request produces NO buffered
                            // agent.message; its terminal span.model_request_end closes previews!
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

                // Record immutable fixed-point token & picodollar metering ledger (`usage_events`, table #16)
                // honoring per-workspace white-box pricing overrides (`WhiteBoxPricingTable`).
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

                // For non-Complete transitions (tool dispatches / suspend), close the model
                // request span immediately before executing actions (concluding any thinking or
                // pre-tool preview cleanly per CMA contract).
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
                    StatelessTransition::DispatchAction { action, .. }
                        if is_delegation_action_kind(&action.kind) =>
                    {
                        let outcome = self
                            .execute_delegation_batch(
                                key,
                                epoch,
                                &turn_id,
                                parent_depth,
                                parent_shield,
                                episode.budget,
                                &descriptor,
                                &delegation_cfg,
                                &env_bond,
                                &effective_compaction,
                                session_memory_store_id.as_deref(),
                                &[action],
                                &mut applied_seq,
                                &mut consumed_input_seq,
                                &mut cached_events,
                                &mut interrupt_rx,
                                turn_interrupt_floor,
                                &mut lease_lost_rx,
                            )
                            .await;
                        match outcome {
                            DelegationBatchStatus::Completed => {}
                            DelegationBatchStatus::Interrupted(int_seq) => {
                                consumed_input_seq = consumed_input_seq.max(int_seq);
                                interrupted_by_seq = Some(int_seq);
                                break 'step_loop;
                            }
                            DelegationBatchStatus::LeaseLost => {
                                let _ = env_bond.release_and_tombstone();
                                return;
                            }
                        }
                    }
                    StatelessTransition::DispatchAction { action, .. }
                        if matches!(
                            action.kind.as_str(),
                            "memory_list" | "memory_read" | "memory_write"
                        ) =>
                    {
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
                                    key,
                                    epoch,
                                    &mut applied_seq,
                                    &mut cached_events,
                                    &[wal_use],
                                    |seq| ThreadHeadPatch {
                                        expected_applied_seq: seq,
                                        next_settled_seq: None,
                                        next_calls_settled_seq: None,
                                        next_consumed_input_seq: Some(consumed_input_seq),
                                        next_phase: "running".to_string(),
                                        next_ready_kind: "none".to_string(),
                                        next_wake_at_ms: None,
                                        next_open_calls_count: 1,
                                        next_active_turn_id: Some(turn_id.clone()),
                                        now_ms: t_wal,
                                    },
                                )
                                .await
                                .is_err()
                            {
                                let _ = env_bond.release_and_tombstone();
                                return;
                            }
                        }

                        let obs = self
                            .execute_memory_tool_action(
                                key,
                                session_memory_store_id.as_deref(),
                                &action,
                            )
                            .await;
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
                                key,
                                epoch,
                                &mut applied_seq,
                                &mut cached_events,
                                &batch,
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
                                    now_ms: t_now + 1,
                                },
                            )
                            .await
                            .is_err()
                        {
                            let _ = env_bond.release_and_tombstone();
                            return;
                        }
                    }
                    StatelessTransition::DispatchAction { action, .. }
                        if matches!(action.kind.as_str(), "web_fetch" | "web_search") =>
                    {
                        let obs = self.execute_server_tool_action(key, &action).await;
                        let is_ambiguous = matches!(obs, Observation::Ambiguous { .. });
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
                                key,
                                epoch,
                                &mut applied_seq,
                                &mut cached_events,
                                &batch,
                                |seq| ThreadHeadPatch {
                                    expected_applied_seq: seq,
                                    next_settled_seq: None,
                                    next_calls_settled_seq: Some(seq + 2),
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
                            .is_err()
                        {
                            let _ = env_bond.release_and_tombstone();
                            return;
                        }
                        if is_ambiguous {
                            break;
                        }
                    }
                    StatelessTransition::DispatchAction { action, .. }
                        if matches!(action.kind.as_str(), "code_mode" | "code_mode_exec") =>
                    {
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
                                key,
                                epoch,
                                &mut applied_seq,
                                &mut cached_events,
                                &[wal_use],
                                |seq| ThreadHeadPatch {
                                    expected_applied_seq: seq,
                                    next_settled_seq: None,
                                    next_calls_settled_seq: None,
                                    next_consumed_input_seq: Some(consumed_input_seq),
                                    next_phase: "running".to_string(),
                                    next_ready_kind: "none".to_string(),
                                    next_wake_at_ms: None,
                                    next_open_calls_count: 1,
                                    next_active_turn_id: Some(turn_id.clone()),
                                    now_ms: t_wal,
                                },
                            )
                            .await
                            .is_err()
                        {
                            let _ = env_bond.release_and_tombstone();
                            return;
                        }
                        let obs = self.execute_code_mode_action(key, epoch, &action).await;
                        let is_ambiguous = matches!(obs, Observation::Ambiguous { .. });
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
                                key,
                                epoch,
                                &mut applied_seq,
                                &mut cached_events,
                                &[res_ev],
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
                                    now_ms: t_now + 1,
                                },
                            )
                            .await
                            .is_err()
                        {
                            let _ = env_bond.release_and_tombstone();
                            return;
                        }
                        if is_ambiguous {
                            break;
                        }
                    }
                    StatelessTransition::DispatchAction { action, .. }
                        if action.kind == "tool_search" =>
                    {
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
                            .map(|p| p.search_tools(&mut mcp_ctx, query, limit))
                            .unwrap_or_default();
                        let obs = Observation::Deterministic {
                            action_id: action.id.clone(),
                            payload: serde_json::json!({
                                "query": query,
                                "matches": unlocked,
                                "activated_tools": mcp_ctx.activated_tools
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
                                key,
                                epoch,
                                &mut applied_seq,
                                &mut cached_events,
                                &batch,
                                |seq| ThreadHeadPatch {
                                    expected_applied_seq: seq,
                                    next_settled_seq: None,
                                    next_calls_settled_seq: Some(seq + 2),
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
                            .is_err()
                        {
                            let _ = env_bond.release_and_tombstone();
                            return;
                        }
                    }
                    StatelessTransition::DispatchAction { action, .. }
                        if action.kind == "mcp_call" =>
                    {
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
                            .or_else(|| mcp_ctx.server_routes.get(&server_name).cloned())
                            .unwrap_or_else(|| "cloud".to_string());
                        let arguments = action
                            .params
                            .get("arguments")
                            .cloned()
                            .unwrap_or_else(|| serde_json::json!({}));

                        let doorbell_rx = self
                            .doorbell
                            .subscribe(&key.workspace_id, &key.session_id)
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
                                key,
                                epoch,
                                &mut applied_seq,
                                &mut cached_events,
                                &[use_ev],
                                |seq| ThreadHeadPatch {
                                    expected_applied_seq: seq,
                                    next_settled_seq: None,
                                    next_calls_settled_seq: None,
                                    next_consumed_input_seq: Some(consumed_input_seq),
                                    next_phase: "waiting_tools".to_string(),
                                    next_ready_kind: "none".to_string(),
                                    next_wake_at_ms: None,
                                    next_open_calls_count: 1,
                                    next_active_turn_id: Some(turn_id.clone()),
                                    now_ms: t_call,
                                },
                            )
                            .await
                            .is_err()
                        {
                            let _ = env_bond.release_and_tombstone();
                            return;
                        }
                        let wait_after_seq = applied_seq;

                        if let Some(mcp_port) = &self.mcp_port {
                            mcp_port
                                .bump_call_demand(&key.workspace_id, &key.session_id, &route, t_call)
                                .await;
                            self.mcp_wake.notify_one();
                        }

                        // Step A: Short in-memory Hot Wait for fast tools
                        let wait_res = self
                            .hot_wait_for_external_result(
                                key,
                                &action.id,
                                wait_after_seq,
                                doorbell_rx,
                                &mut lease_lost_rx,
                            )
                            .await;
                        let Ok(mut opt_result_ev) = wait_res else {
                            let _ = env_bond.release_and_tombstone();
                            return;
                        };

                        // Step B: Hot-wait expired -> gracefully park into Cold Hibernation (`RequiresAction`)
                        // releasing lease & RAM! Protected by `WHERE applied_seq = ?` against late-arriving results.
                        if opt_result_ev.is_none() {
                            for _ in 0..3 {
                                match self
                                    .storage
                                    .park_thread_for_calls(
                                        key,
                                        &self.config.owner_id,
                                        epoch,
                                        applied_seq,
                                        consumed_input_seq,
                                        1,
                                        self.now_ms(),
                                    )
                                    .await
                                {
                                    Ok(_) => {
                                        // Parked cleanly! Drop sandbox, heartbeat, and RAM; resume on EventLog result!
                                        let _ = env_bond.release_and_tombstone();
                                        return;
                                    }
                                    Err(StorageError::CasConflict { .. }) => {
                                        // Event arrived right at the boundary: check if it's our tool result!
                                        if let Ok(delta) =
                                            self.storage.list_thread_events(key, wait_after_seq).await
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
                                                    > cached_events.last().map_or(0, |e| e.thread_seq)
                                                {
                                                    cached_events.push(ev);
                                                }
                                            }
                                        }
                                        if let Ok(fresh) = self.storage.read_head(key).await {
                                            applied_seq = fresh.applied_seq;
                                        } else {
                                            let _ = env_bond.release_and_tombstone();
                                            return;
                                        }
                                    }
                                    Err(_) => {
                                        let _ = env_bond.release_and_tombstone();
                                        return;
                                    }
                                }
                            }
                        }

                        // Result arrived hot! Sync EventLog delta and emit `agent.mcp_tool_result`
                        let Some(res_ev) = opt_result_ev else {
                            let _ = env_bond.release_and_tombstone();
                            return;
                        };
                        if let Ok(fresh) = self.storage.read_head(key).await {
                            if let Ok(delta) = self.storage.list_thread_events(key, applied_seq).await
                            {
                                for ev in delta {
                                    if ev.thread_seq > cached_events.last().map_or(0, |e| e.thread_seq)
                                    {
                                        cached_events.push(ev);
                                    }
                                }
                            }
                            applied_seq = fresh.applied_seq;
                        }
                        consumed_input_seq = consumed_input_seq.max(res_ev.thread_seq);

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
                                key,
                                epoch,
                                &mut applied_seq,
                                &mut cached_events,
                                &[agent_res_ev],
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
                                    now_ms: t_res,
                                },
                            )
                            .await
                            .is_err()
                        {
                            let _ = env_bond.release_and_tombstone();
                            return;
                        }
                        if is_ambiguous {
                            break;
                        }
                    }
                    StatelessTransition::DispatchAction { action, .. } => {
                        let is_mutating = action.effect_class != ActionEffectClass::Epistemic;
                        if is_mutating {
                            // Issue #775 / INV-S2: Write-Ahead Log `agent.tool_use` BEFORE executing
                            // any Pragmatic/ExternalMutating side effect so a crash/failover can
                            // NEVER lose track of an already-dispatched tool and execute it twice!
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
                                    "env_lease_epoch": env_bond.lease_epoch()
                                }),
                                is_user_input: false,
                                created_at_ms: t_wal,
                            };
                            if self
                                .commit_with_steering_refresh(
                                    key,
                                    epoch,
                                    &mut applied_seq,
                                    &mut cached_events,
                                    &[wal_use],
                                    |seq| ThreadHeadPatch {
                                        expected_applied_seq: seq,
                                        next_settled_seq: None,
                                        next_calls_settled_seq: None,
                                        next_consumed_input_seq: Some(consumed_input_seq),
                                        next_phase: "running".to_string(),
                                        next_ready_kind: "none".to_string(),
                                        next_wake_at_ms: None,
                                        next_open_calls_count: 1,
                                        next_active_turn_id: Some(turn_id.clone()),
                                        now_ms: t_wal,
                                    },
                                )
                                .await
                                .is_err()
                            {
                                let _ = env_bond.release_and_tombstone();
                                return;
                            }
                        }

                        let obs = tokio::select! {
                            biased;
                            int_seq = wait_for_user_interrupt(
                                &self.storage,
                                key,
                                &mut interrupt_rx,
                                turn_interrupt_floor,
                            ) => {
                                consumed_input_seq = consumed_input_seq.max(int_seq);
                                interrupted_by_seq = Some(int_seq);
                                if is_mutating {
                                    // Close WAL open call as Ambiguous before settling interrupted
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
                                            key,
                                            epoch,
                                            &mut applied_seq,
                                            &mut cached_events,
                                            &[int_res],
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
                                }
                                break 'step_loop;
                            }
                            _ = wait_lease_lost(&mut lease_lost_rx) => {
                                let _ = env_bond.release_and_tombstone();
                                return;
                            }
                            obs = self.execute_env_action_with_prefetch(key, &env_bond, &action) => obs,
                        };
                        let is_ambiguous = matches!(obs, Observation::Ambiguous { .. });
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
                                        "env_lease_epoch": env_bond.lease_epoch()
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
                                key,
                                epoch,
                                &mut applied_seq,
                                &mut cached_events,
                                &batch,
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
                                    now_ms: t_now + 1,
                                },
                            )
                            .await
                            .is_err()
                        {
                            let _ = env_bond.release_and_tombstone();
                            return;
                        }
                        if is_ambiguous {
                            break;
                        }
                    }
                    StatelessTransition::DispatchBundle { actions, dag, .. } => {
                        let all_delegation = !actions.is_empty()
                            && actions.iter().all(|a| is_delegation_action_kind(&a.kind));
                        let all_mcp = !actions.is_empty()
                            && actions.iter().all(|a| a.kind == "mcp_call");
                        if all_delegation {
                            let outcome = self
                                .execute_delegation_batch(
                                    key,
                                    epoch,
                                    &turn_id,
                                    parent_depth,
                                    parent_shield,
                                    episode.budget,
                                    &descriptor,
                                    &delegation_cfg,
                                    &env_bond,
                                    &effective_compaction,
                                    session_memory_store_id.as_deref(),
                                    &actions,
                                    &mut applied_seq,
                                    &mut consumed_input_seq,
                                    &mut cached_events,
                                    &mut interrupt_rx,
                                    turn_interrupt_floor,
                                    &mut lease_lost_rx,
                                )
                                .await;
                            match outcome {
                                DelegationBatchStatus::Completed => {}
                                DelegationBatchStatus::Interrupted(int_seq) => {
                                    consumed_input_seq = consumed_input_seq.max(int_seq);
                                    interrupted_by_seq = Some(int_seq);
                                    break 'step_loop;
                                }
                                DelegationBatchStatus::LeaseLost => {
                                    let _ = env_bond.release_and_tombstone();
                                    return;
                                }
                            }
                        } else if all_mcp {
                            // External MCP bundle: 1 batched CAS (`open_calls_count = N`),
                            // parallel EventLog Pull execution by McpBondWorker, hot-wait -> Cold Hibernation.
                            let doorbell_rx = self
                                .doorbell
                                .subscribe(&key.workspace_id, &key.session_id)
                                .await;
                            let t_call = self.now_ms();
                            let mut use_evs = Vec::with_capacity(actions.len());
                            let mut call_ids = Vec::with_capacity(actions.len());
                            let mut routes = BTreeSet::new();
                            let mut meta_by_id: BTreeMap<String, (String, String)> =
                                BTreeMap::new();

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
                                    .or_else(|| mcp_ctx.server_routes.get(&server_name).cloned())
                                    .unwrap_or_else(|| "cloud".to_string());
                                let arguments = action
                                    .params
                                    .get("arguments")
                                    .cloned()
                                    .unwrap_or_else(|| serde_json::json!({}));
                                let node = &dag.nodes[idx];
                                routes.insert(route.clone());
                                call_ids.push(action.id.clone());
                                meta_by_id.insert(
                                    action.id.clone(),
                                    (server_name.clone(), tool_name.clone()),
                                );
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
                                    key,
                                    epoch,
                                    &mut applied_seq,
                                    &mut cached_events,
                                    &use_evs,
                                    |seq| ThreadHeadPatch {
                                        expected_applied_seq: seq,
                                        next_settled_seq: None,
                                        next_calls_settled_seq: None,
                                        next_consumed_input_seq: Some(consumed_input_seq),
                                        next_phase: "waiting_tools".to_string(),
                                        next_ready_kind: "none".to_string(),
                                        next_wake_at_ms: None,
                                        next_open_calls_count: open_count,
                                        next_active_turn_id: Some(turn_id.clone()),
                                        now_ms: t_call,
                                    },
                                )
                                .await
                                .is_err()
                            {
                                let _ = env_bond.release_and_tombstone();
                                return;
                            }
                            let wait_after_seq = applied_seq;

                            if let Some(mcp_port) = &self.mcp_port {
                                for r in routes {
                                    mcp_port
                                        .bump_call_demand(
                                            &key.workspace_id,
                                            &key.session_id,
                                            &r,
                                            t_call,
                                        )
                                        .await;
                                }
                                self.mcp_wake.notify_one();
                            }

                            let Ok(mut arrived_map) = self
                                .hot_wait_for_external_results_batch(
                                    key,
                                    &call_ids,
                                    wait_after_seq,
                                    doorbell_rx,
                                    &mut lease_lost_rx,
                                )
                                .await
                            else {
                                let _ = env_bond.release_and_tombstone();
                                return;
                            };

                            if arrived_map.len() < call_ids.len() {
                                let remaining = (call_ids.len() - arrived_map.len()) as u64;
                                for _ in 0..3 {
                                    match self
                                        .storage
                                        .park_thread_for_calls(
                                            key,
                                            &self.config.owner_id,
                                            epoch,
                                            applied_seq,
                                            consumed_input_seq,
                                            remaining,
                                            self.now_ms(),
                                        )
                                        .await
                                    {
                                        Ok(_) => {
                                            let _ = env_bond.release_and_tombstone();
                                            return;
                                        }
                                        Err(StorageError::CasConflict { .. }) => {
                                            if let Ok(delta) = self
                                                .storage
                                                .list_thread_events(key, wait_after_seq)
                                                .await
                                            {
                                                for ev in delta {
                                                    if is_external_result_event(&ev.event_type)
                                                        && let Some(cid) = ev
                                                            .payload
                                                            .get("call_id")
                                                            .and_then(|v| v.as_str())
                                                    {
                                                        arrived_map
                                                            .entry(cid.to_string())
                                                            .or_insert_with(|| ev.clone());
                                                    }
                                                    if ev.thread_seq
                                                        > cached_events
                                                            .last()
                                                            .map_or(0, |e| e.thread_seq)
                                                    {
                                                        cached_events.push(ev);
                                                    }
                                                }
                                            }
                                            if let Ok(fresh) = self.storage.read_head(key).await {
                                                applied_seq = fresh.applied_seq;
                                            } else {
                                                let _ = env_bond.release_and_tombstone();
                                                return;
                                            }
                                            if arrived_map.len() == call_ids.len() {
                                                break;
                                            }
                                        }
                                        Err(_) => {
                                            let _ = env_bond.release_and_tombstone();
                                            return;
                                        }
                                    }
                                }
                            }

                            if arrived_map.len() < call_ids.len() {
                                let _ = env_bond.release_and_tombstone();
                                return;
                            }
                            if let Ok(fresh) = self.storage.read_head(key).await {
                                if let Ok(delta) =
                                    self.storage.list_thread_events(key, applied_seq).await
                                {
                                    for ev in delta {
                                        if ev.thread_seq
                                            > cached_events.last().map_or(0, |e| e.thread_seq)
                                        {
                                            cached_events.push(ev);
                                        }
                                    }
                                }
                                applied_seq = fresh.applied_seq;
                            }

                            let t_res = self.now_ms();
                            let mut agent_res_evs = Vec::with_capacity(call_ids.len());
                            let mut any_ambiguous = false;
                            for cid in &call_ids {
                                let Some(res_ev) = arrived_map.get(cid) else {
                                    continue;
                                };
                                consumed_input_seq = consumed_input_seq.max(res_ev.thread_seq);
                                let (srv, tool) =
                                    meta_by_id.get(cid).cloned().unwrap_or_default();
                                let obs = external_result_to_observation(cid, &res_ev.payload);
                                if matches!(obs, Observation::Ambiguous { .. }) {
                                    any_ambiguous = true;
                                }
                                let obs_json =
                                    serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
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
                                    key,
                                    epoch,
                                    &mut applied_seq,
                                    &mut cached_events,
                                    &agent_res_evs,
                                    |seq| ThreadHeadPatch {
                                        expected_applied_seq: seq,
                                        next_settled_seq: None,
                                        next_calls_settled_seq: Some(seq + res_len),
                                        next_consumed_input_seq: Some(consumed_input_seq),
                                        next_phase: "running".to_string(),
                                        next_ready_kind: "none".to_string(),
                                        next_wake_at_ms: None,
                                        next_open_calls_count: 0,
                                        next_active_turn_id: Some(turn_id.clone()),
                                        now_ms: t_res,
                                    },
                                )
                                .await
                                .is_err()
                            {
                                let _ = env_bond.release_and_tombstone();
                                return;
                            }
                            if any_ambiguous {
                                break;
                            }
                        } else {
                            // Local Environment / Scoreboard DAG bundle: true critical-path concurrent
                            // execution (`u64` Scoreboard + `PrefetchStagingPort` + opt-in Ring 4 `hS`).
                            // Issue #775 / INV-S2: when any action is Pragmatic/ExternalMutating, WAL-commit
                            // all `agent.tool_use` entries BEFORE dispatching execution!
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
                                            "env_lease_epoch": env_bond.lease_epoch(),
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
                                        key,
                                        epoch,
                                        &mut applied_seq,
                                        &mut cached_events,
                                        &wal_uses,
                                        |seq| ThreadHeadPatch {
                                            expected_applied_seq: seq,
                                            next_settled_seq: None,
                                            next_calls_settled_seq: None,
                                            next_consumed_input_seq: Some(consumed_input_seq),
                                            next_phase: "running".to_string(),
                                            next_ready_kind: "none".to_string(),
                                            next_wake_at_ms: None,
                                            next_open_calls_count: open_n,
                                            next_active_turn_id: Some(turn_id.clone()),
                                            now_ms: t_wal,
                                        },
                                    )
                                    .await
                                    .is_err()
                                {
                                    let _ = env_bond.release_and_tombstone();
                                    return;
                                }
                            }

                            let executed = tokio::select! {
                                biased;
                                int_seq = wait_for_user_interrupt(
                                    &self.storage,
                                    key,
                                    &mut interrupt_rx,
                                    turn_interrupt_floor,
                                ) => {
                                    consumed_input_seq = consumed_input_seq.max(int_seq);
                                    interrupted_by_seq = Some(int_seq);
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
                                                key,
                                                epoch,
                                                &mut applied_seq,
                                                &mut cached_events,
                                                &int_res,
                                                |seq| ThreadHeadPatch {
                                                    expected_applied_seq: seq,
                                                    next_settled_seq: None,
                                                    next_calls_settled_seq: Some(seq + int_len),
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
                                    }
                                    break 'step_loop;
                                }
                                _ = wait_lease_lost(&mut lease_lost_rx) => {
                                    let _ = env_bond.release_and_tombstone();
                                    return;
                                }
                                res = self.execute_local_scoreboard_bundle(
                                    key,
                                    &env_bond,
                                    &mut mcp_ctx,
                                    &actions,
                                    &dag,
                                ) => res,
                            };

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
                                let obs_json =
                                    serde_json::to_value(&obs).unwrap_or(serde_json::Value::Null);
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
                                            "env_lease_epoch": env_bond.lease_epoch(),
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
                                        key,
                                        epoch,
                                        &mut applied_seq,
                                        &mut cached_events,
                                        &batch,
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
                                            now_ms: t_now + 1,
                                        },
                                    )
                                    .await
                                    .is_err()
                            {
                                let _ = env_bond.release_and_tombstone();
                                return;
                            }
                            if any_ambiguous {
                                break;
                            }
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
                        // Exact CMA ID correlation: reuse `preview_msg_id` so clients atomically
                        // replace & seal in-flight `event_start`/`event_delta` previews (#585).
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
                            let _ = env_bond.release_and_tombstone();
                            return;
                        }

                        // Goal-Conditioned Outcome Evaluation Gate (`INV-S16` / `INV-L14`):
                        // When an active `user.define_outcome` exists on the primary thread,
                        // intercept `Terminate` and run the independent ReadOnly Grader on an
                        // isolated child thread sharing the same `env_bond` (zero mutation,
                        // zero double-billing, fenced lease authority).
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
                    StatelessTransition::Suspend { .. }
                    | StatelessTransition::ActivateOption { .. } => {
                        break;
                    }
                }
            }
        }

        if *lease_lost_rx.borrow() {
            let _ = env_bond.release_and_tombstone();
            return;
        }

        // 5. Release & Tombstone Environment Bond (verified via ILVM), emit idle, settle via CAS #5
        let _ = env_bond.release_and_tombstone();
        let t_idle = self.now_ms();
        let idle_payload = if let Some(int_seq) = interrupted_by_seq {
            consumed_input_seq = consumed_input_seq.max(int_seq);
            serde_json::json!({
                "turn_id": turn_id,
                "epoch": epoch,
                "owner_id": self.config.owner_id,
                "env_state": env_bond.lease_state_label(),
                "stop_reason": "interrupted",
                "interrupted_by_seq": int_seq,
            })
        } else {
            serde_json::json!({
                "turn_id": turn_id,
                "epoch": epoch,
                "owner_id": self.config.owner_id,
                "env_state": env_bond.lease_state_label(),
                "stop_reason": "end_turn",
            })
        };
        let idle_ev = NewEventInput {
            event_id: self.next_ev_id("idle"),
            event_type: "session.status_idle".to_string(),
            dedupe_key: None,
            payload: idle_payload,
            is_user_input: false,
            created_at_ms: t_idle,
        };
        let _ = self
            .commit_with_steering_refresh(
                key,
                epoch,
                &mut applied_seq,
                &mut cached_events,
                &[idle_ev],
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
                    now_ms: t_idle,
                },
            )
            .await;
        let mut settled_head: Option<SessionThreadHead> = None;
        for _ in 0..3 {
            match self
                .storage
                .settle_thread(
                    key,
                    &self.config.owner_id,
                    epoch,
                    applied_seq,
                    consumed_input_seq,
                    t_idle + 1,
                )
                .await
            {
                Ok(h) => {
                    settled_head = Some(h);
                    break;
                }
                Err(StorageError::CasConflict { .. }) => {
                    if let Ok(fresh) = self.storage.read_head(key).await {
                        applied_seq = fresh.applied_seq;
                    } else {
                        break;
                    }
                }
                Err(_) => break,
            }
        }

        // 6. Opt-in `HybridAsync` ONLY: spawn non-blocking background draft precomputation into
        // `kv_entries` once settled context crosses `soft_context_chars` (`SyncOnly` / `Disabled`
        // spawn ZERO background tasks and incur ZERO speculative summary tokens!).
        if effective_compaction.mode == CompactionMode::HybridAsync
            && let Some(ref sh) = settled_head
        {
            self.maybe_spawn_async_compaction_draft(key, sh, &cached_events, &effective_compaction)
                .await;
        }
    }

    /// Resolves `environment_build_id` / `environment_id` + `github_repository` resources from
    /// `session.config`, performs Single-Flight `environment_build` (`envb_*`) tracking in storage,
    /// materializes the BuildKit/Snapshot layer stack, and claims the leased sandbox session.
    async fn provision_session_environment(
        &self,
        key: &ThreadKey,
        session_config: &serde_json::Value,
    ) -> Result<Arc<dyn EnvironmentSession>, String> {
        const ENV_TEMPLATE_KIND: &str = "environment_template";
        const ENV_BUILD_KIND: &str = "environment_build";

        let pinned_build_id = session_config
            .get("environment_build_id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let env_id = session_config
            .get("environment_id")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string);

        // Fast path: plain sessions with no environment template or build binding
        if pinned_build_id.is_none() && env_id.is_none() {
            return self
                .env_factory
                .provision_and_claim_with_plan(&key.session_id, &key.thread_id, None)
                .await
                .map(|p| p.session);
        }

        let sandbox_native_avail = self.env_factory.sandbox_native_available();
        let buildkit_avail = self.env_factory.buildkit_available();

        // Case A: Session explicitly pins a specific `environment_build_id` (`envb_*`)
        if let Some(build_id) = pinned_build_id {
            let bond = self
                .storage
                .get_bond(&key.workspace_id, &build_id)
                .await
                .map_err(|e| format!("failed to load environment_build `{build_id}`: {e}"))?
                .filter(|b| b.kind == ENV_BUILD_KIND)
                .ok_or_else(|| format!("environment_build `{build_id}` not found"))?;
            let mut rec: EnvironmentBuildRecord = serde_json::from_value(bond.config)
                .map_err(|e| format!("corrupt environment_build `{build_id}`: {e}"))?;
            if rec.status == EnvironmentBuildStatus::Archived {
                return Err(format!("environment_build `{build_id}` is archived"));
            }
            let effective_backend = rec
                .strategy
                .resolve_backend_with_caps(sandbox_native_avail, buildkit_avail);
            let plan = EnvLayerStackPlan {
                strategy: rec.strategy,
                sandbox_native_available: sandbox_native_avail,
                buildkit_available: buildkit_avail,
                effective_backend,
                skip_layer_cache: rec.skip_layer_cache,
                layers: rec.layers.clone(),
                top_layer_key: rec.top_layer_key.clone(),
            };
            let provisioned = self
                .env_factory
                .provision_and_claim_with_plan(&key.session_id, &key.thread_id, Some(&plan))
                .await?;
            let now = self.now_ms();
            if rec.status == EnvironmentBuildStatus::Ready {
                rec.cache_hits = rec.cache_hits.saturating_add(1);
                rec.updated_at_ms = now;
            } else {
                let art_ref = provisioned
                    .artifact_ref
                    .unwrap_or_else(|| format!("local://{}", rec.top_layer_key));
                rec.backend = provisioned.backend;
                let _ = apply_environment_build_transition(
                    &mut rec,
                    EnvironmentBuildStatus::Ready,
                    Some(art_ref),
                    Some(true),
                    None,
                    now,
                );
            }
            let _ = self
                .storage
                .upsert_bond(BondRecord {
                    workspace_id: rec.workspace_id.clone(),
                    bond_id: rec.id.clone(),
                    kind: ENV_BUILD_KIND.to_string(),
                    endpoint: rec.top_layer_key.clone(),
                    config: serde_json::to_value(&rec).unwrap_or_else(|_| serde_json::json!({})),
                    status: rec.status.as_str().to_string(),
                    created_at_ms: rec.created_at_ms,
                    updated_at_ms: rec.updated_at_ms,
                })
                .await;
            return Ok(provisioned.session);
        }

        // Case B: Session binds an `environment_id` (`env_*`) + optional `resources[github_repository]`
        let env_id = env_id.unwrap();
        let env_bond = self
            .storage
            .get_bond(&key.workspace_id, &env_id)
            .await
            .map_err(|e| format!("failed to load environment `{env_id}`: {e}"))?
            .filter(|b| b.kind == ENV_TEMPLATE_KIND)
            .ok_or_else(|| format!("environment `{env_id}` not found"))?;
        if env_bond.status == "archived" {
            return Err(format!("environment `{env_id}` is archived"));
        }

        let stored_strategy: EnvPrepStrategy = env_bond
            .config
            .get("prep_strategy")
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or_default();
        let packages: EnvPackagesSpec = env_bond
            .config
            .get("config")
            .and_then(|c| c.get("packages"))
            .and_then(|p| serde_json::from_value(p.clone()).ok())
            .unwrap_or_default();
        let net_policy = env_bond
            .config
            .get("config")
            .map(EnvironmentNetworkPolicy::from_environment_config)
            .unwrap_or_default();
        let mut vault_rules = extract_vault_forward_rules(&env_bond.config);
        vault_rules.extend(extract_vault_forward_rules(session_config));
        let needs_egress_proxy =
            !matches!(net_policy, EnvironmentNetworkPolicy::Unrestricted) || !vault_rules.is_empty();
        let (egress_proxy, egress_attachment) = if needs_egress_proxy {
            let mut proxy_cfg = EgressProxyConfig::new(&key.workspace_id, net_policy.clone())
                .with_vault_forward_rules(vault_rules);
            if let Some(ref vault) = self.vault {
                proxy_cfg = proxy_cfg.with_vault(Arc::clone(vault));
            }
            let proxy = Arc::new(HostEgressProxy::start(proxy_cfg).await?);
            let attachment = SandboxEgressAttachment {
                network_policy: Some(net_policy),
                egress_env: proxy.sandbox_env_vars(),
            };
            (Some(proxy), Some(attachment))
        } else {
            (None, None)
        };
        let image_alias = env_bond
            .config
            .get("_oma")
            .and_then(|o| o.get("sandbox_image"))
            .and_then(|v| v.as_str())
            .map(str::to_string);
        let github_repos = extract_github_repo_layers_from_session_config(session_config);
        let mut sanitized_repos = Vec::with_capacity(github_repos.len());
        for repo in &github_repos {
            sanitized_repos.push(SanitizedGithubRepoRef {
                url: sanitize_repo_url(&repo.url)?,
                resolved_commit_sha: validate_commit_sha(&repo.resolved_commit_sha)?,
                requested_ref: repo.requested_ref.clone(),
                mount_path: normalize_mount_path(&repo.mount_path)?,
                is_private: repo.is_private,
            });
        }

        let plan = plan_environment_layer_stack(&EnvLayerPlanRequest {
            workspace_id: key.workspace_id.clone(),
            provider: env_bond.endpoint.clone(),
            base_image: image_alias
                .clone()
                .unwrap_or_else(|| "openma-base:latest".to_string()),
            image_alias,
            arch: None,
            strategy: stored_strategy,
            sandbox_native_available: sandbox_native_avail,
            buildkit_available: buildkit_avail,
            packages,
            pip_index_url: None,
            acp_install: None,
            github_repos,
            setup_version: None,
        })?;
        let parent_layer_key = plan.layers.last().and_then(|l| l.parent_layer_key.clone());

        // Single-Flight lookup/upsert of the `environment_build` entity in storage
        let existing_builds: Vec<EnvironmentBuildRecord> = self
            .storage
            .list_bonds(&key.workspace_id)
            .await
            .unwrap_or_default()
            .into_iter()
            .filter(|b| b.kind == ENV_BUILD_KIND)
            .filter_map(|b| serde_json::from_value::<EnvironmentBuildRecord>(b.config).ok())
            .collect();

        let now = self.now_ms();
        let (mut build_rec, was_existing_reusable) = if !plan.skip_layer_cache {
            if let Some(hit) = existing_builds
                .iter()
                .find(|b| {
                    b.environment_id == env_id
                        && b.top_layer_key == plan.top_layer_key
                        && b.backend == plan.effective_backend
                        && b.status.is_single_flight_reusable()
                })
                .cloned()
            {
                (hit, true)
            } else {
                let parent_build_id = parent_layer_key.as_deref().and_then(|pkey| {
                    existing_builds
                        .iter()
                        .find(|b| {
                            b.environment_id == env_id
                                && b.top_layer_key == pkey
                                && b.status.is_single_flight_reusable()
                        })
                        .map(|b| b.id.clone())
                });
                let build_id = format!(
                    "envb_{}_{}",
                    now,
                    self.ev_seq.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                );
                let fresh = EnvironmentBuildRecord {
                    id: build_id,
                    record_type: "environment_build".to_string(),
                    workspace_id: key.workspace_id.clone(),
                    environment_id: env_id.clone(),
                    parent_build_id,
                    strategy: plan.strategy,
                    backend: plan.effective_backend,
                    status: EnvironmentBuildStatus::Building,
                    top_layer_key: plan.top_layer_key.clone(),
                    parent_layer_key,
                    skip_layer_cache: plan.skip_layer_cache,
                    layers: plan.layers.clone(),
                    github_repos: sanitized_repos,
                    artifact_ref: None,
                    secrets_scrubbed: false,
                    build_epoch: 1,
                    cache_hits: 0,
                    error_message: None,
                    metadata: serde_json::json!({ "auto_built_by_session": key.session_id }),
                    created_at_ms: now,
                    updated_at_ms: now,
                    completed_at_ms: None,
                    archived_at_ms: None,
                };
                let _ = self
                    .storage
                    .upsert_bond(BondRecord {
                        workspace_id: fresh.workspace_id.clone(),
                        bond_id: fresh.id.clone(),
                        kind: ENV_BUILD_KIND.to_string(),
                        endpoint: fresh.top_layer_key.clone(),
                        config: serde_json::to_value(&fresh)
                            .unwrap_or_else(|_| serde_json::json!({})),
                        status: fresh.status.as_str().to_string(),
                        created_at_ms: fresh.created_at_ms,
                        updated_at_ms: fresh.updated_at_ms,
                    })
                    .await;
                (fresh, false)
            }
        } else {
            // DirectLiveSetup skips layer cache completely
            let provisioned = self
                .env_factory
                .provision_and_claim_with_egress(
                    &key.session_id,
                    &key.thread_id,
                    Some(&plan),
                    egress_attachment,
                )
                .await?;
            return Ok(match egress_proxy {
                Some(proxy) => Arc::new(EgressBoundEnvironmentSession {
                    inner: provisioned.session,
                    _egress_proxy: proxy,
                }),
                None => provisioned.session,
            });
        };

        // Materialize layers (Single-Flight deduplicated in LocalLayerCache / Remote Bridge) and boot!
        match self
            .env_factory
            .provision_and_claim_with_egress(
                &key.session_id,
                &key.thread_id,
                Some(&plan),
                egress_attachment,
            )
            .await
        {
            Ok(provisioned) => {
                let done_ms = self.now_ms();
                if was_existing_reusable
                    && build_rec.status == EnvironmentBuildStatus::Ready
                {
                    build_rec.cache_hits = build_rec.cache_hits.saturating_add(1);
                    build_rec.updated_at_ms = done_ms;
                } else {
                    if was_existing_reusable {
                        build_rec.cache_hits = build_rec.cache_hits.saturating_add(1);
                    }
                    let art_ref = provisioned
                        .artifact_ref
                        .unwrap_or_else(|| format!("local://{}", build_rec.top_layer_key));
                    build_rec.backend = provisioned.backend;
                    let _ = apply_environment_build_transition(
                        &mut build_rec,
                        EnvironmentBuildStatus::Ready,
                        Some(art_ref),
                        Some(true),
                        None,
                        done_ms,
                    );
                }
                let _ = self
                    .storage
                    .upsert_bond(BondRecord {
                        workspace_id: build_rec.workspace_id.clone(),
                        bond_id: build_rec.id.clone(),
                        kind: ENV_BUILD_KIND.to_string(),
                        endpoint: build_rec.top_layer_key.clone(),
                        config: serde_json::to_value(&build_rec)
                            .unwrap_or_else(|_| serde_json::json!({})),
                        status: build_rec.status.as_str().to_string(),
                        created_at_ms: build_rec.created_at_ms,
                        updated_at_ms: build_rec.updated_at_ms,
                    })
                    .await;
                Ok(match egress_proxy {
                    Some(proxy) => Arc::new(EgressBoundEnvironmentSession {
                        inner: provisioned.session,
                        _egress_proxy: proxy,
                    }),
                    None => provisioned.session,
                })
            }
            Err(err) => {
                let _ = apply_environment_build_transition(
                    &mut build_rec,
                    EnvironmentBuildStatus::Failed,
                    None,
                    None,
                    Some(err.clone()),
                    self.now_ms(),
                );
                let _ = self
                    .storage
                    .upsert_bond(BondRecord {
                        workspace_id: build_rec.workspace_id.clone(),
                        bond_id: build_rec.id.clone(),
                        kind: ENV_BUILD_KIND.to_string(),
                        endpoint: build_rec.top_layer_key.clone(),
                        config: serde_json::to_value(&build_rec)
                            .unwrap_or_else(|_| serde_json::json!({})),
                        status: build_rec.status.as_str().to_string(),
                        created_at_ms: build_rec.created_at_ms,
                        updated_at_ms: build_rec.updated_at_ms,
                    })
                    .await;
                Err(err)
            }
        }
    }

}
