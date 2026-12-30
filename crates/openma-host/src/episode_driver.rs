//! Ring 3 Tokio Stateless Episode Step Driver powered directly by ILVM `episode_step_v1`
//! (`spec/protocols/kernel/episode_step.ilvm`).
//!
//! Shares the exact same formal protocol, opaque payload pipeline, lease fencing, Fail-Closed
//! `Ambiguous` handling, Cold-Hibernation branching, and `on user_interrupt while @propose_llm`
//! cancellation semantics with Vercel Serverless and Cloudflare Workers.

use std::sync::Arc;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use openma_core::bonds::{ModelDescriptor, ServerToolRequest, ServerToolResponse};
use openma_core::generated::episode_step_v1::{
    AcquireErr, Effect, EffectOutcome, EpisodeStep, Input, Machine, OnViolation, OpaqueTypes,
    ShieldRoute, StepOutcome, StepPhase,
};
use openma_core::metering::estimate_turn_cost_picodollars;
use openma_core::pomdp::{
    Action, Belief, Budget, History, HistoryEntry, Observation, Priors, Proposal, ShieldLevel,
    StatelessTransition, reduce_stateless_step,
};
use openma_core::protocol::{SessionEventRecord, SessionThreadHead, UsageEventRecord};
use openma_storage::blob::BlobStorePort;
use openma_storage::tiering::{EventLogTieringService, ImmutableManifestCache};
use openma_storage::{NewEventInput, StorageError, StoragePort, ThreadHeadPatch, ThreadKey};
use serde_json::json;

use crate::generated::episode_step_v1_tokio::{
    DriveTokioOutcome, EpisodeStepAsyncPort, InterruptSignal, drive_tokio_interruptible,
};
use crate::model_port::ModelPort;
use crate::ports::{EnvironmentBondFactory, ServerToolBondPort};

/// Strongly-typed Ring 3 opaque payload bindings for `episode_step_v1::Machine<HostEpisodeOpaques>`.
#[derive(Debug, Clone)]
pub struct HostEpisodeOpaques;

#[derive(Debug, Clone)]
pub struct HostThreadContext {
    pub head: SessionThreadHead,
    pub lease_epoch: u64,
    pub owner_id: String,
    pub descriptor: ModelDescriptor,
    pub shield_level: ShieldLevel,
    pub budget: Budget,
}

#[derive(Debug, Clone)]
pub struct HostBeliefWindow {
    pub events: Vec<SessionEventRecord>,
    pub prompt_text: String,
    pub belief: Belief,
    pub history: History,
    pub priors: Priors,
    pub cold_hydrated_segments: usize,
}

#[derive(Debug, Clone)]
pub struct HostLlmTurn {
    pub proposal: Proposal,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_input_tokens: u64,
    pub cache_creation_input_tokens: u64,
    pub cost_picodollars: u64,
}

#[derive(Debug, Clone)]
pub struct HostCommitBundle {
    pub after_commit_seq: u64,
    pub committed_count: usize,
    pub open_calls_count: u64,
    pub turn_id: String,
    pub finalize_ts_ms: i64,
    pub route: ShieldRoute,
    pub transition: StatelessTransition,
    pub llm_turn: HostLlmTurn,
    pub cold_hydrated_segments: usize,
}

#[derive(Debug, Clone)]
pub struct EpisodeStepReceipt {
    pub committed: usize,
    pub epoch: u64,
    pub phase: String,
    pub ready_kind: String,
    pub applied_seq: u64,
    pub open_calls_count: u64,
    pub cost_picodollars: u64,
    pub cold_hydrated_segments: usize,
    pub outcome: StepOutcome,
}

#[derive(Debug, Clone)]
pub struct HostInlineToolResults {
    pub executed: Vec<(Action, Observation)>,
}

impl OpaqueTypes for HostEpisodeOpaques {
    type ThreadContext = HostThreadContext;
    type BeliefWindow = HostBeliefWindow;
    type LlmTurn = HostLlmTurn;
    type ShieldVerdict = StatelessTransition;
    type ToolResults = HostInlineToolResults;
    type CommitBundle = HostCommitBundle;
    type StepReceipt = EpisodeStepReceipt;
}

/// Configuration for executing one ILVM-driven stateless episode step on Rust Tokio.
#[derive(Clone)]
pub struct HostEpisodeStepConfig {
    pub key: ThreadKey,
    pub expected_lease_epoch: u64,
    pub owner_id: String,
    pub lease_ttl_ms: i64,
    pub default_descriptor: ModelDescriptor,
    pub default_shield_level: ShieldLevel,
    pub default_budget: Budget,
}

/// Result returned by `execute_ilvm_episode_step`.
#[derive(Debug, Clone)]
pub struct EpisodeStepExecution {
    pub phase: StepPhase,
    pub outcome: StepOutcome,
    pub lease_epoch: u64,
    pub steps_committed: u64,
    pub receipt: Option<EpisodeStepReceipt>,
    pub drive_outcome: DriveTokioOutcome,
}

/// Thin Ring 3 Tokio `EpisodeStepAsyncPort` bridging ILVM `episode_step_v1` effects to
/// `StoragePort`, `ModelPort`, and optional `BlobStorePort`.
pub struct HostEpisodeStepPort {
    storage: Arc<dyn StoragePort>,
    model_port: Arc<dyn ModelPort>,
    blob_store: Option<Arc<dyn BlobStorePort>>,
    manifest_cache: Arc<ImmutableManifestCache>,
    env_factory: Option<Arc<dyn EnvironmentBondFactory>>,
    server_tool_port: Option<Arc<dyn ServerToolBondPort>>,
    cfg: HostEpisodeStepConfig,
    id_seq: AtomicU64,
}

impl HostEpisodeStepPort {
    pub fn new(
        storage: Arc<dyn StoragePort>,
        model_port: Arc<dyn ModelPort>,
        blob_store: Option<Arc<dyn BlobStorePort>>,
        manifest_cache: Arc<ImmutableManifestCache>,
        cfg: HostEpisodeStepConfig,
    ) -> Self {
        Self {
            storage,
            model_port,
            blob_store,
            manifest_cache,
            env_factory: None,
            server_tool_port: None,
            cfg,
            id_seq: AtomicU64::new(1),
        }
    }

    pub fn with_env_factory(mut self, env_factory: Arc<dyn EnvironmentBondFactory>) -> Self {
        self.env_factory = Some(env_factory);
        self
    }

    pub fn with_server_tool_port(mut self, server_tool_port: Arc<dyn ServerToolBondPort>) -> Self {
        self.server_tool_port = Some(server_tool_port);
        self
    }

    fn is_action_executable_inline(&self, action: &Action) -> bool {
        match action.kind.as_str() {
            "web_fetch" | "web_search" => self.server_tool_port.is_some(),
            "bash" | "read_file" | "write_file" | "edit_file" | "apply_patch" | "grep_search"
            | "glob_files" | "list_dir" => self.env_factory.is_some(),
            _ => false,
        }
    }

    fn classify_transition(&self, t: &StatelessTransition) -> ShieldRoute {
        match t {
            StatelessTransition::DispatchAction { action, .. } => {
                if self.is_action_executable_inline(action) {
                    ShieldRoute::DispatchInlineTools
                } else {
                    ShieldRoute::DispatchActions
                }
            }
            StatelessTransition::DispatchBundle { actions, .. } => {
                if !actions.is_empty()
                    && actions.iter().all(|a| self.is_action_executable_inline(a))
                {
                    ShieldRoute::DispatchInlineTools
                } else {
                    ShieldRoute::DispatchActions
                }
            }
            StatelessTransition::ActivateOption { .. } => ShieldRoute::DispatchActions,
            StatelessTransition::Suspend { .. } => ShieldRoute::Suspend,
            StatelessTransition::Halt { .. } => ShieldRoute::Halt,
            StatelessTransition::Complete { .. } => ShieldRoute::Complete,
        }
    }

    fn next_id(&self, prefix: &str) -> String {
        static GLOBAL_STEP_ID_SEQ: AtomicU64 = AtomicU64::new(1);
        let _ = self.id_seq.fetch_add(1, Ordering::Relaxed);
        let n = GLOBAL_STEP_ID_SEQ.fetch_add(1, Ordering::Relaxed);
        format!("{prefix}_{}_{}", now_ms(), n)
    }
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

impl EpisodeStepAsyncPort<HostEpisodeOpaques> for HostEpisodeStepPort {
    async fn execute<'a>(
        &'a self,
        effect: Effect<HostEpisodeOpaques>,
        _state: &'a EpisodeStep<HostEpisodeOpaques>,
    ) -> EffectOutcome<HostEpisodeOpaques> {
        match effect {
            Effect::AcquireFencedLease => {
                let ts = now_ms();
                let head = match self.storage.ensure_thread(&self.cfg.key, ts).await {
                    Ok(h) => h,
                    Err(StorageError::NotFound { .. }) => {
                        return EffectOutcome::AcquireFencedLeaseRejected(AcquireErr::Quiescent);
                    }
                    Err(StorageError::CasConflict { .. }) => {
                        return EffectOutcome::AcquireFencedLeaseRejected(AcquireErr::LeaseBusy);
                    }
                    Err(_) => return EffectOutcome::Ambiguous,
                };
                if head.phase != "idle"
                    || (head.ready_kind == "none" && head.last_input_seq <= head.consumed_input_seq)
                {
                    return EffectOutcome::AcquireFencedLeaseRejected(AcquireErr::Quiescent);
                }
                let lease = match self
                    .storage
                    .acquire_lease(
                        &self.cfg.key,
                        self.cfg.expected_lease_epoch,
                        &self.cfg.owner_id,
                        ts,
                        self.cfg.lease_ttl_ms,
                    )
                    .await
                {
                    Ok(l) => l,
                    Err(StorageError::CasConflict { .. }) => {
                        return EffectOutcome::AcquireFencedLeaseRejected(AcquireErr::LeaseBusy);
                    }
                    Err(_) => return EffectOutcome::Ambiguous,
                };

                let mut descriptor = self.cfg.default_descriptor.clone();
                let mut shield_level = self.cfg.default_shield_level;
                let mut budget = self.cfg.default_budget.clone();

                if let Ok(Some(sess)) = self
                    .storage
                    .get_session(&self.cfg.key.workspace_id, &self.cfg.key.session_id)
                    .await
                {
                    if let Some(lvl) = sess.config.get("shield_level").and_then(|v| v.as_str()) {
                        shield_level = match lvl {
                            "ReadOnly" => ShieldLevel::ReadOnly,
                            "Standard" => ShieldLevel::Standard,
                            _ => ShieldLevel::AskBeforeMutate,
                        };
                    }
                    if let Some(ms) = sess.config.get("max_steps").and_then(|v| v.as_u64()) {
                        budget.max_steps = ms;
                    }
                    if let Some(mc) = sess
                        .config
                        .get("max_cost_picodollars")
                        .and_then(|v| v.as_u64())
                    {
                        budget.max_cost_picodollars = mc;
                    }
                    if let Ok(Some(agent)) = self
                        .storage
                        .get_agent(&self.cfg.key.workspace_id, &sess.agent_id)
                        .await
                    {
                        descriptor = ModelDescriptor {
                            provider: agent.provider,
                            model: agent.model,
                            provider_config_id: descriptor.provider_config_id,
                        };
                    }
                }

                EffectOutcome::AcquireFencedLeaseOk(HostThreadContext {
                    head,
                    lease_epoch: lease.epoch,
                    owner_id: self.cfg.owner_id.clone(),
                    descriptor,
                    shield_level,
                    budget,
                })
            }

            Effect::LoadBeliefWindow { ctx } => {
                let mut cold_hydrated_segments = 0usize;
                let events = if let Some(blobs) = &self.blob_store
                    && ctx.head.archived_seq > ctx.head.base_seq
                    && ctx.head.archive_manifest_key.is_some()
                {
                    let tiering = EventLogTieringService::new(
                        Arc::clone(&self.storage),
                        Arc::clone(blobs),
                    )
                    .with_manifest_cache(Arc::clone(&self.manifest_cache));
                    match tiering
                        .read_thread_events_tiered(&self.cfg.key, ctx.head.base_seq, None)
                        .await
                    {
                        Ok(res) => {
                            cold_hydrated_segments = res.cold_segments_fetched;
                            res.events
                        }
                        Err(_) => return EffectOutcome::Rejected,
                    }
                } else {
                    match self
                        .storage
                        .list_thread_events(&self.cfg.key, ctx.head.base_seq)
                        .await
                    {
                        Ok(evs) => evs,
                        Err(_) => return EffectOutcome::Rejected,
                    }
                };

                let prompt_text = events
                    .iter()
                    .rev()
                    .find(|e| e.event_type == "user.message")
                    .and_then(|e| e.payload.get("text").and_then(|v| v.as_str()))
                    .map(ToOwned::to_owned)
                    .unwrap_or_default();

                let projected_events: Vec<serde_json::Value> = events
                    .iter()
                    .filter(|e| e.event_type != "session.compaction")
                    .rev()
                    .take(64)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .map(|e| json!({ "type": e.event_type, "payload": e.payload }))
                    .collect();

                let history_watermark = events.last().map(|e| e.thread_seq).unwrap_or(0);
                let belief = Belief {
                    thread_id: self.cfg.key.thread_id.clone(),
                    history_watermark,
                    active_options: Vec::new(),
                    ambiguous_unreconciled: false,
                    projected_context: json!({
                        "last_user_prompt": prompt_text,
                        "events": projected_events,
                    }),
                    remaining_budget: ctx.budget.clone(),
                };
                let history = History {
                    thread_id: self.cfg.key.thread_id.clone(),
                    entries: events
                        .iter()
                        .rev()
                        .take(16)
                        .collect::<Vec<_>>()
                        .into_iter()
                        .rev()
                        .map(|e| HistoryEntry {
                            seq: e.thread_seq,
                            action: None,
                            observation: Observation::Deterministic {
                                action_id: e.event_id.clone(),
                                payload: e.payload.clone(),
                                cost_picodollars: 0,
                            },
                        })
                        .collect(),
                };
                EffectOutcome::LoadBeliefWindowOk(HostBeliefWindow {
                    events,
                    prompt_text,
                    belief,
                    history,
                    priors: Priors {
                        memory_mounts: Vec::new(),
                        available_options: Vec::new(),
                    },
                    cold_hydrated_segments,
                })
            }

            Effect::ProposeLlmTurn { ctx, win } => {
                match self
                    .model_port
                    .select_next(&ctx.descriptor, &win.belief, 0)
                    .await
                {
                    Ok(turn) => {
                        let cost_picodollars = estimate_turn_cost_picodollars(
                            &ctx.descriptor.provider,
                            &ctx.descriptor.model,
                            turn.input_tokens,
                            turn.output_tokens,
                            turn.cache_read_input_tokens,
                            turn.cache_creation_input_tokens,
                        );
                        EffectOutcome::ProposeLlmTurnOk(HostLlmTurn {
                            proposal: turn.proposal,
                            input_tokens: turn.input_tokens,
                            output_tokens: turn.output_tokens,
                            cache_read_input_tokens: turn.cache_read_input_tokens,
                            cache_creation_input_tokens: turn.cache_creation_input_tokens,
                            cost_picodollars,
                        })
                    }
                    Err(_) => EffectOutcome::Rejected,
                }
            }

            Effect::EvaluateShield { ctx, win, turn } => {
                let episode_id = format!("{}:{}", self.cfg.key.session_id, self.cfg.key.thread_id);
                let transition = reduce_stateless_step(
                    episode_id,
                    ctx.lease_epoch,
                    ctx.shield_level,
                    ctx.budget.clone(),
                    &win.history,
                    &win.priors,
                    turn.proposal,
                );
                EffectOutcome::EvaluateShieldOk(transition)
            }

            Effect::ClassifyShieldRoute { verdict } => {
                EffectOutcome::ClassifyShieldRouteOk(self.classify_transition(&verdict))
            }

            Effect::ExecuteInlineTools { ctx: _, win: _, verdict } => {
                let actions: Vec<Action> = match &verdict {
                    StatelessTransition::DispatchAction { action, .. } => vec![action.clone()],
                    StatelessTransition::DispatchBundle { actions, .. } => actions.clone(),
                    _ => Vec::new(),
                };
                if actions.is_empty() {
                    return EffectOutcome::Rejected;
                }
                let mut env_session: Option<Arc<dyn crate::ports::EnvironmentSession>> = None;
                let mut executed = Vec::with_capacity(actions.len());
                for action in actions {
                    let obs = match action.kind.as_str() {
                        "web_fetch" | "web_search" => {
                            let Some(st) = &self.server_tool_port else {
                                return EffectOutcome::Rejected;
                            };
                            let req = ServerToolRequest {
                                call_id: action.id.clone(),
                                tool_name: action.kind.clone(),
                                workspace_id: self.cfg.key.workspace_id.clone(),
                                session_id: self.cfg.key.session_id.clone(),
                                allowed_hosts: Vec::new(),
                                input: action.params.clone(),
                            };
                            match st.invoke(req).await {
                                ServerToolResponse::Ok { output, metadata } => {
                                    Observation::Deterministic {
                                        action_id: action.id.clone(),
                                        payload: json!({ "ok": true, "output": output, "metadata": metadata }),
                                        cost_picodollars: 0,
                                    }
                                }
                                ServerToolResponse::Denied { reason } => {
                                    Observation::Deterministic {
                                        action_id: action.id.clone(),
                                        payload: json!({ "ok": false, "code": "denied", "error": reason }),
                                        cost_picodollars: 0,
                                    }
                                }
                                ServerToolResponse::Failed { message, retryable } => {
                                    Observation::Deterministic {
                                        action_id: action.id.clone(),
                                        payload: json!({ "ok": false, "code": "failed", "retryable": retryable, "error": message }),
                                        cost_picodollars: 0,
                                    }
                                }
                                ServerToolResponse::Ambiguous { reason } => {
                                    Observation::Ambiguous {
                                        action_id: action.id.clone(),
                                        reason,
                                    }
                                }
                            }
                        }
                        _ => {
                            if env_session.is_none() {
                                let Some(factory) = &self.env_factory else {
                                    return EffectOutcome::Rejected;
                                };
                                match factory.provision_and_claim(
                                    &self.cfg.key.session_id,
                                    &self.cfg.key.thread_id,
                                ) {
                                    Ok(s) => env_session = Some(s),
                                    Err(_) => return EffectOutcome::Rejected,
                                }
                            }
                            let sess = env_session.as_ref().unwrap();
                            sess.step_async(&action, std::time::Duration::from_secs(30))
                                .await
                        }
                    };
                    if matches!(obs, Observation::Ambiguous { .. }) {
                        if let Some(sess) = env_session.take() {
                            let _ = sess.release_and_tombstone();
                        }
                        return EffectOutcome::Ambiguous;
                    }
                    executed.push((action, obs));
                }
                if let Some(sess) = env_session.take() {
                    let _ = sess.release_and_tombstone();
                }
                EffectOutcome::ExecuteInlineToolsOk(HostInlineToolResults { executed })
            }

            Effect::CommitInlineToolTurn {
                ctx,
                win,
                turn,
                verdict,
                results,
            } => {
                let commit_now = now_ms();
                let turn_id = self.next_id("turn");
                let _ = self
                    .storage
                    .record_usage_event(UsageEventRecord {
                        workspace_id: self.cfg.key.workspace_id.clone(),
                        usage_event_id: self.next_id("uevt"),
                        session_id: self.cfg.key.session_id.clone(),
                        thread_id: self.cfg.key.thread_id.clone(),
                        provider: ctx.descriptor.provider.clone(),
                        model: ctx.descriptor.model.clone(),
                        input_tokens: turn.input_tokens,
                        output_tokens: turn.output_tokens,
                        cost_picodollars: turn.cost_picodollars,
                        created_at_ms: commit_now + 1,
                    })
                    .await;

                let mut runner_events = Vec::with_capacity(1 + results.executed.len() * 2);
                runner_events.push(NewEventInput {
                    event_id: self.next_id("sevt"),
                    event_type: "session.status_running".to_string(),
                    dedupe_key: None,
                    payload: json!({
                        "epoch": ctx.lease_epoch,
                        "owner_id": ctx.owner_id,
                        "runtime": "openma-host-ilvm-tokio",
                        "provider": ctx.descriptor.provider,
                        "model": ctx.descriptor.model,
                        "turn_id": turn_id,
                    }),
                    is_user_input: false,
                    created_at_ms: commit_now,
                });
                for (action, obs) in &results.executed {
                    runner_events.push(NewEventInput {
                        event_id: self.next_id("tu"),
                        event_type: "agent.tool_use".to_string(),
                        dedupe_key: None,
                        payload: json!({
                            "call_id": action.id,
                            "name": action.kind,
                            "tool_name": action.kind,
                            "effect_class": action.effect_class,
                            "input": action.params,
                            "turn_id": turn_id,
                            "lease_epoch": ctx.lease_epoch,
                        }),
                        is_user_input: false,
                        created_at_ms: commit_now,
                    });
                    runner_events.push(NewEventInput {
                        event_id: self.next_id("tr"),
                        event_type: "agent.tool_result".to_string(),
                        dedupe_key: Some(format!("res:{}", action.id)),
                        payload: json!({
                            "call_id": action.id,
                            "name": action.kind,
                            "observation": obs,
                            "turn_id": turn_id,
                            "lease_epoch": ctx.lease_epoch,
                        }),
                        is_user_input: false,
                        created_at_ms: commit_now,
                    });
                }
                let patch = ThreadHeadPatch {
                    expected_applied_seq: ctx.head.applied_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(ctx.head.applied_seq + runner_events.len() as u64),
                    next_consumed_input_seq: Some(ctx.head.consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(turn_id.clone()),
                    now_ms: commit_now,
                };
                match self
                    .storage
                    .commit_runner_events(
                        &self.cfg.key,
                        &ctx.owner_id,
                        ctx.lease_epoch,
                        &runner_events,
                        &patch,
                    )
                    .await
                {
                    Ok((after_commit, committed_evs)) => {
                        EffectOutcome::CommitInlineToolTurnOk(HostCommitBundle {
                            after_commit_seq: after_commit.applied_seq,
                            committed_count: committed_evs.len(),
                            open_calls_count: 0,
                            turn_id,
                            finalize_ts_ms: now_ms(),
                            route: ShieldRoute::DispatchInlineTools,
                            transition: verdict,
                            llm_turn: turn,
                            cold_hydrated_segments: win.cold_hydrated_segments,
                        })
                    }
                    Err(StorageError::CasConflict { .. }) => EffectOutcome::Rejected,
                    Err(_) => EffectOutcome::Ambiguous,
                }
            }

            Effect::CommitRunnerTurn {
                ctx,
                win,
                turn,
                verdict,
                route,
            } => {
                let commit_now = now_ms();
                let turn_id = self.next_id("turn");

                let _ = self
                    .storage
                    .record_usage_event(UsageEventRecord {
                        workspace_id: self.cfg.key.workspace_id.clone(),
                        usage_event_id: self.next_id("uevt"),
                        session_id: self.cfg.key.session_id.clone(),
                        thread_id: self.cfg.key.thread_id.clone(),
                        provider: ctx.descriptor.provider.clone(),
                        model: ctx.descriptor.model.clone(),
                        input_tokens: turn.input_tokens,
                        output_tokens: turn.output_tokens,
                        cost_picodollars: turn.cost_picodollars,
                        created_at_ms: commit_now + 1,
                    })
                    .await;

                let mut runner_events = Vec::new();
                let open_calls_count: u64;
                let commit_ts: i64;

                runner_events.push(NewEventInput {
                    event_id: self.next_id("sevt"),
                    event_type: "session.status_running".to_string(),
                    dedupe_key: None,
                    payload: json!({
                        "epoch": ctx.lease_epoch,
                        "owner_id": ctx.owner_id,
                        "runtime": "openma-host-ilvm-tokio",
                        "provider": ctx.descriptor.provider,
                        "model": ctx.descriptor.model,
                        "turn_id": turn_id,
                    }),
                    is_user_input: false,
                    created_at_ms: commit_now,
                });

                match (&route, &verdict) {
                    (ShieldRoute::DispatchActions, StatelessTransition::DispatchAction { action, .. }) => {
                        open_calls_count = 1;
                        commit_ts = commit_now + 2;
                        runner_events.push(NewEventInput {
                            event_id: self.next_id("sevt"),
                            event_type: if action.kind == "mcp_call" {
                                "agent.mcp_tool_use".to_string()
                            } else {
                                "agent.tool_use".to_string()
                            },
                            dedupe_key: None,
                            payload: json!({
                                "call_id": action.id,
                                "name": action.kind,
                                "tool_name": action.kind,
                                "input": action.params,
                                "params": action.params,
                                "turn_id": turn_id,
                                "lease_epoch": ctx.lease_epoch,
                            }),
                            is_user_input: false,
                            created_at_ms: commit_now + 1,
                        });
                    }
                    (ShieldRoute::DispatchActions, StatelessTransition::DispatchBundle { actions, .. }) => {
                        open_calls_count = actions.len() as u64;
                        commit_ts = commit_now + 1 + actions.len() as i64;
                        for (idx, action) in actions.iter().enumerate() {
                            runner_events.push(NewEventInput {
                                event_id: self.next_id("sevt"),
                                event_type: if action.kind == "mcp_call" {
                                    "agent.mcp_tool_use".to_string()
                                } else {
                                    "agent.tool_use".to_string()
                                },
                                dedupe_key: None,
                                payload: json!({
                                    "call_id": action.id,
                                    "name": action.kind,
                                    "tool_name": action.kind,
                                    "input": action.params,
                                    "params": action.params,
                                    "turn_id": turn_id,
                                    "lease_epoch": ctx.lease_epoch,
                                }),
                                is_user_input: false,
                                created_at_ms: commit_now + 1 + idx as i64,
                            });
                        }
                    }
                    (ShieldRoute::Suspend, StatelessTransition::Suspend { reason, .. }) => {
                        open_calls_count = 1;
                        commit_ts = commit_now + 2;
                        runner_events.push(NewEventInput {
                            event_id: self.next_id("sevt"),
                            event_type: "agent.tool_confirmation_requested".to_string(),
                            dedupe_key: None,
                            payload: json!({
                                "reason": reason,
                                "proposal": turn.proposal,
                                "turn_id": turn_id,
                                "lease_epoch": ctx.lease_epoch,
                            }),
                            is_user_input: false,
                            created_at_ms: commit_now + 1,
                        });
                    }
                    (_, StatelessTransition::Halt { violation, .. }) => {
                        open_calls_count = 0;
                        commit_ts = commit_now + 2;
                        runner_events.push(NewEventInput {
                            event_id: self.next_id("sevt"),
                            event_type: "agent.message".to_string(),
                            dedupe_key: None,
                            payload: json!({
                                "content": { "text": format!("Shield halted step: {violation:?}") },
                                "lease_epoch": ctx.lease_epoch,
                                "ilvm_protocol": "episode_step_v1",
                            }),
                            is_user_input: false,
                            created_at_ms: commit_now + 1,
                        });
                        runner_events.push(NewEventInput {
                            event_id: self.next_id("sevt"),
                            event_type: "session.status_idle".to_string(),
                            dedupe_key: None,
                            payload: json!({ "epoch": ctx.lease_epoch, "turn_id": turn_id }),
                            is_user_input: false,
                            created_at_ms: commit_now + 2,
                        });
                    }
                    (_, StatelessTransition::Complete { output, .. }) => {
                        open_calls_count = 0;
                        commit_ts = commit_now + 2;
                        runner_events.push(NewEventInput {
                            event_id: self.next_id("sevt"),
                            event_type: "agent.message".to_string(),
                            dedupe_key: None,
                            payload: json!({
                                "content": output,
                                "provider": ctx.descriptor.provider,
                                "model": ctx.descriptor.model,
                                "cold_hydrated_segments": win.cold_hydrated_segments,
                                "lease_epoch": ctx.lease_epoch,
                                "ilvm_protocol": "episode_step_v1",
                            }),
                            is_user_input: false,
                            created_at_ms: commit_now + 1,
                        });
                        runner_events.push(NewEventInput {
                            event_id: self.next_id("sevt"),
                            event_type: "session.status_idle".to_string(),
                            dedupe_key: None,
                            payload: json!({ "epoch": ctx.lease_epoch, "turn_id": turn_id }),
                            is_user_input: false,
                            created_at_ms: commit_now + 2,
                        });
                    }
                    _ => {
                        open_calls_count = 1;
                        commit_ts = commit_now + 2;
                    }
                }

                let patch = ThreadHeadPatch {
                    expected_applied_seq: ctx.head.applied_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(ctx.head.last_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: open_calls_count,
                    next_active_turn_id: Some(turn_id.clone()),
                    now_ms: commit_ts,
                };

                match self
                    .storage
                    .commit_runner_events(
                        &self.cfg.key,
                        &ctx.owner_id,
                        ctx.lease_epoch,
                        &runner_events,
                        &patch,
                    )
                    .await
                {
                    Ok((after_commit, committed_evs)) => {
                        EffectOutcome::CommitRunnerTurnOk(HostCommitBundle {
                            after_commit_seq: after_commit.applied_seq,
                            committed_count: committed_evs.len(),
                            open_calls_count,
                            turn_id,
                            finalize_ts_ms: commit_ts + 1,
                            route,
                            transition: verdict,
                            llm_turn: turn,
                            cold_hydrated_segments: win.cold_hydrated_segments,
                        })
                    }
                    Err(StorageError::CasConflict { .. }) => EffectOutcome::Rejected,
                    Err(_) => EffectOutcome::Ambiguous,
                }
            }

            Effect::FinalizePark { ctx, bundle } => {
                match self
                    .storage
                    .park_thread_for_calls(
                        &self.cfg.key,
                        &ctx.owner_id,
                        ctx.lease_epoch,
                        bundle.after_commit_seq,
                        ctx.head.last_input_seq,
                        bundle.open_calls_count,
                        bundle.finalize_ts_ms,
                    )
                    .await
                {
                    Ok(parked) => EffectOutcome::FinalizeParkOk(EpisodeStepReceipt {
                        committed: bundle.committed_count,
                        epoch: ctx.lease_epoch,
                        phase: parked.phase,
                        ready_kind: parked.ready_kind,
                        applied_seq: parked.applied_seq,
                        open_calls_count: parked.open_calls_count,
                        cost_picodollars: bundle.llm_turn.cost_picodollars,
                        cold_hydrated_segments: bundle.cold_hydrated_segments,
                        outcome: if bundle.route == ShieldRoute::Suspend {
                            StepOutcome::SuspendedAuth
                        } else {
                            StepOutcome::ParkedTools
                        },
                    }),
                    Err(StorageError::CasConflict { .. }) => EffectOutcome::Rejected,
                    Err(_) => EffectOutcome::Ambiguous,
                }
            }

            Effect::FinalizeSettle { ctx, bundle } => {
                let next_consumed = if bundle.route == ShieldRoute::DispatchInlineTools {
                    ctx.head.consumed_input_seq
                } else {
                    ctx.head.last_input_seq
                };
                let settle_ts = now_ms();
                match self
                    .storage
                    .settle_thread(
                        &self.cfg.key,
                        &ctx.owner_id,
                        ctx.lease_epoch,
                        bundle.after_commit_seq,
                        next_consumed,
                        settle_ts,
                    )
                    .await
                {
                    Ok(settled) => EffectOutcome::FinalizeSettleOk(EpisodeStepReceipt {
                        committed: bundle.committed_count,
                        epoch: ctx.lease_epoch,
                        phase: settled.phase,
                        ready_kind: settled.ready_kind,
                        applied_seq: settled.applied_seq,
                        open_calls_count: settled.open_calls_count,
                        cost_picodollars: bundle.llm_turn.cost_picodollars,
                        cold_hydrated_segments: bundle.cold_hydrated_segments,
                        outcome: if bundle.route == ShieldRoute::Halt {
                            StepOutcome::HaltedByShield
                        } else if bundle.route == ShieldRoute::DispatchInlineTools {
                            StepOutcome::SettledInlineTools
                        } else {
                            StepOutcome::SettledIdle
                        },
                    }),
                    Err(StorageError::CasConflict { .. }) => EffectOutcome::Rejected,
                    Err(_) => EffectOutcome::Ambiguous,
                }
            }

            Effect::ReleaseFencedLease { ctx } => {
                let Some(c) = ctx else {
                    return EffectOutcome::ReleaseFencedLeaseOk(false);
                };
                match self
                    .storage
                    .release_lease(&self.cfg.key, c.lease_epoch, &c.owner_id, now_ms())
                    .await
                {
                    Ok(released) => EffectOutcome::ReleaseFencedLeaseOk(released),
                    Err(StorageError::CasConflict { .. }) => EffectOutcome::Rejected,
                    Err(_) => EffectOutcome::Ambiguous,
                }
            }
        }
    }
}

/// Drives ONE stateless POMDP episode step via ILVM `episode_step_v1_tokio::drive_tokio_interruptible`
/// under `OnViolation::FailFast`, wiring real `tokio::sync::mpsc::Receiver<InterruptSignal>` cancellation.
pub async fn execute_ilvm_episode_step(
    port: &HostEpisodeStepPort,
    interrupt_rx: &mut tokio::sync::mpsc::Receiver<InterruptSignal>,
) -> Result<EpisodeStepExecution, &'static str> {
    let mut machine = Machine::<HostEpisodeOpaques>::with_opaques();
    let mut drive_outcome = drive_tokio_interruptible(
        &mut machine,
        Input::StartExecuteStep,
        port,
        interrupt_rx,
        |_m, _effs| async { Ok(()) },
        24,
        OnViolation::FailFast,
    )
    .await?;

    // If any pre-commit abort or `user_interrupt` transitioned into `ReleasingLease`, ILVM
    // enforces explicit `release_fenced_lease` before entering `Interrupted` / `NeedsReconcile` (`INV-S17`).
    if machine.state.phase == StepPhase::ReleasingLease {
        drive_outcome = drive_tokio_interruptible(
            &mut machine,
            Input::StartReleaseAbortedLease,
            port,
            interrupt_rx,
            |_m, _effs| async { Ok(()) },
            8,
            OnViolation::FailFast,
        )
        .await?;
    }

    Ok(EpisodeStepExecution {
        phase: machine.state.phase,
        outcome: machine.state.outcome,
        lease_epoch: machine.state.lease_epoch,
        steps_committed: machine.state.steps_committed,
        receipt: machine.state.receipt,
        drive_outcome,
    })
}
