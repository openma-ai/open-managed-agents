//! Shielded Hierarchical C-POMDP Meta-Harness core.
//!
//! Strictly pure decision-theory and control-theory vocabulary inside `pomdp/`:
//! `Episode`, `History`, `Belief`, `BeliefEstimator`, `Priors`, `OptionDescriptor`,
//! `Policy`, `OpaquePolicy`, `Action`, `Observation`, `Shield`, `Environment`,
//! `GoalCriterion`, `Budget`. External CMA wire terms live in `crate::protocol`.

pub mod channel_belief;
pub mod compaction;
pub mod delegation;
pub mod outcome;
pub mod scheduler;
pub mod tiering;
pub mod trajectory;

pub use channel_belief::{
    CapabilityChannelBelief, ChannelObservation, ChannelReachability, ChannelShieldDecision,
    ChannelTailSignal, PriorDriftState, evaluate_channel_action, should_renew_prior_window,
    update_channel_belief,
};
pub use compaction::{
    BlobRef, BlobRefEncoding, CLAIM_CHECK_PREVIEW_MAX_CHARS, COMPACTION_DRAFT_KV_NAMESPACE,
    CompactionCheckpoint, CompactionCutDecision, CompactionDraft, CompactionMode,
    CompactionPolicy, DEFAULT_OSS_FIRST_CLAIM_CHECK_BYTES, EXTERNAL_PAYLOAD_THRESHOLD_BYTES,
    build_claim_check_preview, build_deterministic_compaction_summary, claim_check_blob_key,
    compaction_draft_kv_key, decide_compaction_cutover, decode_claim_check_payload,
    encode_claim_check_payload, estimate_window_chars, extract_blob_ref,
    extract_claim_check_control_meta, extract_latest_compaction_checkpoint,
    find_safe_compaction_cut_seq, has_unreconciled_ambiguous_in_events,
    is_claim_check_eligible_event_type, make_blob_ref_payload, micro_compact_events,
    slice_events_for_active_window, verify_compaction_cutover_rv,
};
pub use delegation::{
    AdmittedDelegation, CALL_AGENT_TOOL_PREFIX, CallableAgentConfig, DEFAULT_SUBAGENT_MAX_STEPS,
    DelegationConfig, DelegationTarget, GENERAL_SUBAGENT_AGENT_ID, GENERAL_SUBAGENT_TOOL_NAME,
    PRIMARY_THREAD_ID, admit_subagent_delegation, callable_agent_tool_name,
    is_delegation_action_kind, parse_shield_level, shield_level_label, shield_level_rank,
    validate_thread_archive,
};
pub use outcome::{
    ActiveOutcomeSpec, DEFAULT_OUTCOME_GRADER_MAX_STEPS, DEFAULT_OUTCOME_MAX_ITERATIONS,
    MAX_OUTCOME_ITERATIONS, OUTCOME_GRADER_AGENT_ID, OUTCOME_GRADER_AGENT_NAME,
    OutcomeEvidenceCompleteness, OutcomeEvidenceEntry, OutcomeEvidenceKind, OutcomeResultKind,
    OutcomeRubric, OutcomeUsageSummary, OutcomeVerdict, SUBMIT_OUTCOME_VERDICT_TOOL_NAME,
    SessionOutcomeSummary, VERIFY_COMMAND_TOOL_NAME, build_outcome_grader_prompt,
    extract_active_outcome_from_events, finalize_grader_verdict, outcome_grader_tool_schemas,
    summarize_session_outcomes, verify_outcome_evaluation_rv,
};
pub use scheduler::{
    ActionScope, BuildScope, FsScope, MAX_SCOREBOARD_CHUNK, NetScope, ScoreboardDag,
    ScoreboardNode, SpeculativePrefetchKey, ToolHintProfile, TurnControl, VcsScope,
    canonical_json_fingerprint, classify_action_effect_and_scope, classify_mcp_hints,
    classify_shell_command, infer_action_scope, normalize_scope_path,
};
pub use tiering::{
    ArchiveReadPlan, ByteRangeFetch, COLD_ARCHIVE_SCHEMA_VERSION, ColdFrameDescriptor,
    ColdSegmentDescriptor, ColdSegmentEncoding, DEFAULT_SEEKABLE_FRAME_MAX_EVENTS,
    DEFAULT_SEEKABLE_FRAME_TARGET_BYTES, INLINE_ZSTD_MIN_BYTES, INLINE_ZSTD_PAYLOAD_PREFIX,
    MAX_ZSTD_DECOMPRESSED_BYTES, SeekTableEntry, ThreadArchiveManifest, TieringOperation,
    ZSTD_FRAME_MAGIC, ZSTD_SEEKABLE_FOOTER_MAGIC, ZSTD_SEEKABLE_SKIPPABLE_MAGIC,
    archive_manifest_blob_key, base64_decode, base64_encode, build_seekable_zstd_table_frame,
    cold_segment_blob_key, cold_segment_blob_key_with_encoding, cold_zstd_enabled,
    decode_cold_segment, decode_cold_segment_jsonl, decode_stored_event_payload,
    decode_zstd_frame_jsonl, encode_cold_segment_jsonl, encode_cold_segment_seekable_zstd,
    encode_stored_event_payload, fnv128_hex, parse_seekable_zstd_footer, plan_archive_read,
    plan_segment_frame_ranges, sanitize_key_component, thread_archive_prefix,
    verify_event_log_tiering_rv, zstd_compress_frame, zstd_decompress_all,
};
pub use trajectory::{
    ATIF_SCHEMA_VERSION, OMA_TRAJECTORY_SCHEMA_VERSION, TrajectoryFormat, format_iso8601_ms,
    project_session_trajectory,
};

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use thiserror::Error;

/// Hard resource constraint vector for C-POMDP admission (`u64` fixed-point picodollars).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct Budget {
    pub max_steps: u64,
    pub spent_steps: u64,
    pub max_cost_picodollars: u64,
    pub spent_cost_picodollars: u64,
}

impl Budget {
    pub const fn new(max_steps: u64, max_cost_picodollars: u64) -> Self {
        Self {
            max_steps,
            spent_steps: 0,
            max_cost_picodollars,
            spent_cost_picodollars: 0,
        }
    }

    pub const fn remaining_steps(&self) -> u64 {
        self.max_steps.saturating_sub(self.spent_steps)
    }

    pub const fn remaining_cost_picodollars(&self) -> u64 {
        self.max_cost_picodollars
            .saturating_sub(self.spent_cost_picodollars)
    }

    pub const fn is_exhausted(&self) -> bool {
        self.spent_steps >= self.max_steps || self.spent_cost_picodollars >= self.max_cost_picodollars
    }

    pub fn try_consume(&mut self, steps: u64, cost_picodollars: u64) -> Result<(), ShieldViolation> {
        let next_steps = self.spent_steps.saturating_add(steps);
        let next_cost = self.spent_cost_picodollars.saturating_add(cost_picodollars);
        if next_steps > self.max_steps || next_cost > self.max_cost_picodollars {
            return Err(ShieldViolation::BudgetExceeded {
                spent_steps: next_steps,
                max_steps: self.max_steps,
                spent_cost_picodollars: next_cost,
                max_cost_picodollars: self.max_cost_picodollars,
            });
        }
        self.spent_steps = next_steps;
        self.spent_cost_picodollars = next_cost;
        Ok(())
    }

    /// Assume-Guarantee budget conservation: a child Option budget can never exceed parent remaining budget.
    pub const fn can_delegate(&self, child: Budget) -> bool {
        child.max_steps <= self.remaining_steps()
            && child.max_cost_picodollars <= self.remaining_cost_picodollars()
    }
}

/// Shield lattice ordered from strictest (`ReadOnly`) to broadest (`Standard`).
/// Composition obeys monotonicity: `child <= parent` (strictly tighten, never escalate).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub enum ShieldLevel {
    ReadOnly = 0,
    AskBeforeMutate = 1,
    Standard = 2,
}

impl ShieldLevel {
    /// Returns `true` iff `child` is at least as strict as `parent` (`child <= parent`).
    pub const fn dominates(parent: Self, child: Self) -> bool {
        (child as u8) <= (parent as u8)
    }
}

/// Effect classification governing parallel non-interference and shield admission.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum ActionEffectClass {
    /// Pure read / information gathering reducing belief entropy (safe to parallelize).
    Epistemic,
    /// Mutates isolated environment state (requires write clearance / serialization or `fork`).
    Pragmatic,
    /// Mutates irreversible external systems (requires explicit shield clearance & fail-closed Ambiguous).
    ExternalMutating,
}

/// Parameterized action `a = (kind, params)` in PA-POMDP.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Action {
    pub id: String,
    pub kind: String,
    pub effect_class: ActionEffectClass,
    pub estimated_cost_picodollars: u64,
    pub params: serde_json::Value,
}

/// Option descriptor `<I, pi, beta>` (Skills and Delegated Sub-Options).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OptionDescriptor {
    pub id: String,
    pub initiation_summary: String,
    pub required_shield: ShieldLevel,
    pub isolated_history: bool,
}

/// Cross-episode persistent priors (`Memory` + `Skill` initiation catalog).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Priors {
    pub memory_mounts: Vec<String>,
    pub available_options: Vec<OptionDescriptor>,
}

/// Noisy partial observation returned by the Environment or Assistance channel.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum Observation {
    Deterministic {
        action_id: String,
        payload: serde_json::Value,
        cost_picodollars: u64,
    },
    Noisy {
        action_id: String,
        summary: String,
        truncated: bool,
        cost_picodollars: u64,
    },
    /// uPOMDP uncertain transition outcome (`dispatched_unknown`):
    /// world mutation may or may not have happened; blind retry is strictly forbidden.
    Ambiguous {
        action_id: String,
        reason: String,
    },
    ExternalInput {
        seq: u64,
        payload: serde_json::Value,
    },
    GoalFeedback {
        satisfied: bool,
        feedback: String,
    },
}

/// Single immutable transition entry recorded in History `h_t`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryEntry {
    pub seq: u64,
    pub action: Option<Action>,
    pub observation: Observation,
}

/// Immutable append-only trajectory `h_t` for a single thread/episode.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct History {
    pub thread_id: String,
    pub entries: Vec<HistoryEntry>,
}

impl History {
    pub fn new(thread_id: impl Into<String>) -> Self {
        Self {
            thread_id: thread_id.into(),
            entries: Vec::new(),
        }
    }

    pub fn last_seq(&self) -> u64 {
        self.entries.last().map_or(0, |e| e.seq)
    }

    pub fn push(&mut self, action: Option<Action>, observation: Observation) -> u64 {
        let next_seq = self.last_seq() + 1;
        self.entries.push(HistoryEntry {
            seq: next_seq,
            action,
            observation,
        });
        next_seq
    }
}

/// Lossy sufficient statistic `b_hat_t = Phi(h_t, priors, budget)`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Belief {
    pub thread_id: String,
    pub history_watermark: u64,
    pub active_options: Vec<String>,
    pub ambiguous_unreconciled: bool,
    pub projected_context: serde_json::Value,
    pub remaining_budget: Budget,
}

/// Proposal returned by a `Policy`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum Proposal {
    InvokeAction(Action),
    /// Factored joint-action sequence partitioned into a `ScoreboardDag` by Bernstein commutativity.
    InvokeBundle(Vec<Action>),
    ActivateOption {
        option_id: String,
        child_shield: ShieldLevel,
        child_budget: Budget,
    },
    RequestAssistance {
        reason: String,
    },
    Terminate {
        output: serde_json::Value,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum SuspendReason {
    AwaitAuthorization { action_id: String },
    AwaitExternalObservation { reason: String },
    AwaitAmbiguousDisambiguation { action_id: String },
    YieldLease,
}

#[derive(Debug, Clone, PartialEq, Eq, Error, Serialize, Deserialize)]
pub enum ShieldViolation {
    #[error("budget exceeded: steps {spent_steps}/{max_steps}, cost {spent_cost_picodollars}/{max_cost_picodollars}")]
    BudgetExceeded {
        spent_steps: u64,
        max_steps: u64,
        spent_cost_picodollars: u64,
        max_cost_picodollars: u64,
    },
    #[error("shield privilege escalation forbidden: child {child:?} exceeds parent {parent:?}")]
    ShieldEscalation {
        parent: ShieldLevel,
        child: ShieldLevel,
    },
    #[error("mutating action `{action_id}` forbidden under ReadOnly shield")]
    MutationUnderReadOnly { action_id: String },
    #[error("blind mutating retry `{action_id}` forbidden while prior Ambiguous outcome is unreconciled")]
    BlindRetryAfterAmbiguous { action_id: String },
    #[error("lease fence lost (epoch {epoch})")]
    LeaseLost { epoch: u64 },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum ShieldVerdict {
    Admit(Proposal),
    Suspend(SuspendReason),
    Deny(ShieldViolation),
}

/// Single wake-to-settle execution episode tracked by the deterministic Shield.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Episode {
    pub episode_id: String,
    pub lease_epoch: u64,
    pub shield_level: ShieldLevel,
    pub budget: Budget,
    pub ambiguous_action_id: Option<String>,
    pub terminal: bool,
    pub metadata: BTreeMap<String, String>,
}

impl Episode {
    pub fn new(
        episode_id: impl Into<String>,
        lease_epoch: u64,
        shield_level: ShieldLevel,
        budget: Budget,
    ) -> Self {
        Self {
            episode_id: episode_id.into(),
            lease_epoch,
            shield_level,
            budget,
            ambiguous_action_id: None,
            terminal: false,
            metadata: BTreeMap::new(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum GoalVerdict {
    Satisfied,
    Unsatisfied { feedback: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum EpisodeOutcome {
    Completed { output: serde_json::Value },
    Suspended { reason: SuspendReason },
    Halted { violation: ShieldViolation },
}

/// Belief estimator `Phi(h_t, priors, budget) -> b_hat_t`.
pub trait BeliefEstimator {
    fn estimate(&self, history: &History, priors: &Priors, episode: &Episode) -> Belief;
}

/// White-box decision policy `pi(b_hat_t) -> Proposal`.
pub trait Policy {
    fn id(&self) -> &str;
    fn select(&mut self, belief: &Belief) -> Proposal;
}

/// Black-box external harness policy (e.g., ACP Claude Code / Codex) hosted under the Meta-Shield.
pub trait OpaquePolicy {
    fn id(&self) -> &str;
    fn declared_shield_bounds(&self) -> ShieldLevel;
}

/// World interface `(S, T, O)` implemented by Environment Bonds and Server Tools.
pub trait Environment {
    fn step(&mut self, action: &Action) -> Observation;
    fn supports_fork(&self) -> bool {
        false
    }
}

/// Goal-conditioned SSP-POMDP termination evaluator (`Outcome`).
pub trait GoalCriterion {
    fn evaluate(&mut self, history: &History) -> GoalVerdict;
}

/// Deterministic Safety & Liveness Shield enforcing hard invariants over any Policy.
#[derive(Debug, Default)]
pub struct DeterministicShield;

impl DeterministicShield {
    pub fn admit(&self, episode: &Episode, proposal: Proposal) -> ShieldVerdict {
        if episode.lease_epoch == 0 {
            return ShieldVerdict::Deny(ShieldViolation::LeaseLost { epoch: 0 });
        }
        if episode.budget.is_exhausted() {
            return ShieldVerdict::Deny(ShieldViolation::BudgetExceeded {
                spent_steps: episode.budget.spent_steps,
                max_steps: episode.budget.max_steps,
                spent_cost_picodollars: episode.budget.spent_cost_picodollars,
                max_cost_picodollars: episode.budget.max_cost_picodollars,
            });
        }
        match proposal {
            Proposal::InvokeAction(ref action) => {
                // Fail-closed uPOMDP rule: once an Ambiguous mutation occurred, only Epistemic
                // disambiguation actions are admitted until reconciled.
                if episode.ambiguous_action_id.is_some()
                    && action.effect_class != ActionEffectClass::Epistemic
                {
                    return ShieldVerdict::Deny(ShieldViolation::BlindRetryAfterAmbiguous {
                        action_id: action.id.clone(),
                    });
                }
                if episode.shield_level == ShieldLevel::ReadOnly
                    && action.effect_class != ActionEffectClass::Epistemic
                {
                    return ShieldVerdict::Deny(ShieldViolation::MutationUnderReadOnly {
                        action_id: action.id.clone(),
                    });
                }
                if episode.shield_level == ShieldLevel::AskBeforeMutate
                    && action.effect_class != ActionEffectClass::Epistemic
                {
                    return ShieldVerdict::Suspend(SuspendReason::AwaitAuthorization {
                        action_id: action.id.clone(),
                    });
                }
                if action.estimated_cost_picodollars > episode.budget.remaining_cost_picodollars() {
                    return ShieldVerdict::Deny(ShieldViolation::BudgetExceeded {
                        spent_steps: episode.budget.spent_steps + 1,
                        max_steps: episode.budget.max_steps,
                        spent_cost_picodollars: episode
                            .budget
                            .spent_cost_picodollars
                            .saturating_add(action.estimated_cost_picodollars),
                        max_cost_picodollars: episode.budget.max_cost_picodollars,
                    });
                }
                ShieldVerdict::Admit(proposal)
            }
            Proposal::InvokeBundle(ref actions) => {
                if actions.is_empty() {
                    return ShieldVerdict::Admit(Proposal::Terminate {
                        output: serde_json::Value::Null,
                    });
                }
                let mut total_estimated_cost = 0u64;
                for action in actions {
                    if episode.ambiguous_action_id.is_some()
                        && action.effect_class != ActionEffectClass::Epistemic
                    {
                        return ShieldVerdict::Deny(ShieldViolation::BlindRetryAfterAmbiguous {
                            action_id: action.id.clone(),
                        });
                    }
                    if episode.shield_level == ShieldLevel::ReadOnly
                        && action.effect_class != ActionEffectClass::Epistemic
                    {
                        return ShieldVerdict::Deny(ShieldViolation::MutationUnderReadOnly {
                            action_id: action.id.clone(),
                        });
                    }
                    if episode.shield_level == ShieldLevel::AskBeforeMutate
                        && action.effect_class != ActionEffectClass::Epistemic
                    {
                        return ShieldVerdict::Suspend(SuspendReason::AwaitAuthorization {
                            action_id: action.id.clone(),
                        });
                    }
                    total_estimated_cost =
                        total_estimated_cost.saturating_add(action.estimated_cost_picodollars);
                }
                let needed_steps = actions.len() as u64;
                if needed_steps > episode.budget.remaining_steps()
                    || total_estimated_cost > episode.budget.remaining_cost_picodollars()
                {
                    return ShieldVerdict::Deny(ShieldViolation::BudgetExceeded {
                        spent_steps: episode.budget.spent_steps.saturating_add(needed_steps),
                        max_steps: episode.budget.max_steps,
                        spent_cost_picodollars: episode
                            .budget
                            .spent_cost_picodollars
                            .saturating_add(total_estimated_cost),
                        max_cost_picodollars: episode.budget.max_cost_picodollars,
                    });
                }
                ShieldVerdict::Admit(proposal)
            }
            Proposal::ActivateOption {
                child_shield,
                child_budget,
                ..
            } => {
                if !ShieldLevel::dominates(episode.shield_level, child_shield) {
                    return ShieldVerdict::Deny(ShieldViolation::ShieldEscalation {
                        parent: episode.shield_level,
                        child: child_shield,
                    });
                }
                if !episode.budget.can_delegate(child_budget) {
                    return ShieldVerdict::Deny(ShieldViolation::BudgetExceeded {
                        spent_steps: episode.budget.spent_steps.saturating_add(child_budget.max_steps),
                        max_steps: episode.budget.max_steps,
                        spent_cost_picodollars: episode
                            .budget
                            .spent_cost_picodollars
                            .saturating_add(child_budget.max_cost_picodollars),
                        max_cost_picodollars: episode.budget.max_cost_picodollars,
                    });
                }
                ShieldVerdict::Admit(proposal)
            }
            Proposal::RequestAssistance { reason } => {
                ShieldVerdict::Suspend(SuspendReason::AwaitExternalObservation { reason })
            }
            Proposal::Terminate { .. } => ShieldVerdict::Admit(proposal),
        }
    }

    pub fn commit_observation(
        &self,
        episode: &mut Episode,
        history: &mut History,
        action: Action,
        observation: Observation,
    ) -> Result<(), ShieldViolation> {
        let cost = match &observation {
            Observation::Deterministic {
                cost_picodollars, ..
            }
            | Observation::Noisy {
                cost_picodollars, ..
            } => *cost_picodollars,
            Observation::Ambiguous { action_id, .. } => {
                episode.ambiguous_action_id = Some(action_id.clone());
                0
            }
            Observation::ExternalInput { .. } | Observation::GoalFeedback { .. } => 0,
        };
        if matches!(
            (&action.effect_class, &observation),
            (
                ActionEffectClass::Epistemic,
                Observation::Deterministic { .. } | Observation::Noisy { .. }
            )
        ) {
            // Successful epistemic observation disambiguates prior unknown state.
            episode.ambiguous_action_id = None;
        }
        episode.budget.try_consume(1, cost)?;
        history.push(Some(action), observation);
        Ok(())
    }
}

/// Pure deterministic Shielded POMDP Episode Loop.
#[allow(clippy::too_many_arguments)]
pub fn run_episode<E, P, W, G>(
    episode: &mut Episode,
    history: &mut History,
    priors: &Priors,
    estimator: &E,
    policy: &mut P,
    shield: &DeterministicShield,
    world: &mut W,
    mut goal: Option<&mut G>,
) -> EpisodeOutcome
where
    E: BeliefEstimator,
    P: Policy,
    W: Environment,
    G: GoalCriterion,
{
    while !episode.terminal {
        let belief = estimator.estimate(history, priors, episode);
        let proposal = policy.select(&belief);
        match shield.admit(episode, proposal) {
            ShieldVerdict::Suspend(reason) => return EpisodeOutcome::Suspended { reason },
            ShieldVerdict::Deny(violation) => {
                episode.terminal = true;
                return EpisodeOutcome::Halted { violation };
            }
            ShieldVerdict::Admit(Proposal::InvokeAction(action)) => {
                let obs = world.step(&action);
                let is_ambiguous = matches!(obs, Observation::Ambiguous { .. });
                let action_id = action.id.clone();
                if let Err(violation) = shield.commit_observation(episode, history, action, obs) {
                    episode.terminal = true;
                    return EpisodeOutcome::Halted { violation };
                }
                if is_ambiguous {
                    return EpisodeOutcome::Suspended {
                        reason: SuspendReason::AwaitAmbiguousDisambiguation { action_id },
                    };
                }
            }
            ShieldVerdict::Admit(Proposal::InvokeBundle(actions)) => {
                let dag = ScoreboardDag::build(&actions);
                for chunk in 0..dag.chunk_count {
                    let mut completed = 0u64;
                    let mut aborted = 0u64;
                    let mut first_ambiguous: Option<String> = None;
                    loop {
                        let ready = dag.ready_indices_in_chunk(chunk, completed, 0, aborted);
                        if ready.is_empty() {
                            break;
                        }
                        for idx in ready {
                            let bit = 1u64 << dag.nodes[idx].local_bit;
                            let action = actions[idx].clone();
                            let obs = world.step(&action);
                            let is_ambiguous = matches!(obs, Observation::Ambiguous { .. });
                            let action_id = action.id.clone();
                            if let Err(violation) =
                                shield.commit_observation(episode, history, action, obs)
                            {
                                episode.terminal = true;
                                return EpisodeOutcome::Halted { violation };
                            }
                            completed |= bit;
                            if is_ambiguous {
                                aborted |=
                                    dag.post_ambiguous_abort_mask(chunk, dag.nodes[idx].local_bit);
                                if first_ambiguous.is_none() {
                                    first_ambiguous = Some(action_id);
                                }
                            }
                        }
                    }
                    if let Some(action_id) = first_ambiguous {
                        return EpisodeOutcome::Suspended {
                            reason: SuspendReason::AwaitAmbiguousDisambiguation { action_id },
                        };
                    }
                }
            }
            ShieldVerdict::Admit(Proposal::ActivateOption { option_id, .. }) => {
                history.push(
                    None,
                    Observation::ExternalInput {
                        seq: history.last_seq() + 1,
                        payload: serde_json::json!({ "option_activated": option_id }),
                    },
                );
                if let Err(violation) = episode.budget.try_consume(1, 0) {
                    episode.terminal = true;
                    return EpisodeOutcome::Halted { violation };
                }
            }
            ShieldVerdict::Admit(Proposal::Terminate { output }) => {
                if let Some(criterion) = goal.as_deref_mut() {
                    match criterion.evaluate(history) {
                        GoalVerdict::Satisfied => {
                            history.push(
                                None,
                                Observation::GoalFeedback {
                                    satisfied: true,
                                    feedback: "goal satisfied".to_string(),
                                },
                            );
                            episode.terminal = true;
                            return EpisodeOutcome::Completed { output };
                        }
                        GoalVerdict::Unsatisfied { feedback } => {
                            history.push(
                                None,
                                Observation::GoalFeedback {
                                    satisfied: false,
                                    feedback,
                                },
                            );
                            if let Err(violation) = episode.budget.try_consume(1, 0) {
                                episode.terminal = true;
                                return EpisodeOutcome::Halted { violation };
                            }
                        }
                    }
                } else {
                    episode.terminal = true;
                    return EpisodeOutcome::Completed { output };
                }
            }
            ShieldVerdict::Admit(Proposal::RequestAssistance { reason }) => {
                return EpisodeOutcome::Suspended {
                    reason: SuspendReason::AwaitExternalObservation { reason },
                };
            }
        }
    }
    EpisodeOutcome::Completed {
        output: serde_json::Value::Null,
    }
}

/// Pure declarative output of ONE stateless POMDP step (decoupled from both Control Plane
/// scheduling/leases and Communication/Transport execution).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum StatelessTransition {
    DispatchAction {
        action: Action,
        belief: Belief,
        next_episode: Episode,
    },
    DispatchBundle {
        actions: Vec<Action>,
        dag: ScoreboardDag,
        belief: Belief,
        next_episode: Episode,
    },
    ActivateOption {
        option_id: String,
        child_shield: ShieldLevel,
        child_budget: Budget,
        belief: Belief,
        next_episode: Episode,
    },
    Complete {
        output: serde_json::Value,
        belief: Belief,
        next_episode: Episode,
    },
    Suspend {
        reason: SuspendReason,
        belief: Belief,
        next_episode: Episode,
    },
    Halt {
        violation: ShieldViolation,
        belief: Belief,
        next_episode: Episode,
    },
}

/// Deterministically reconstructs an `Episode` purely from an immutable `History` slice.
/// Zero in-memory state is carried across steps — any worker, serverless isolate, or language
/// runtime can reconstruct the exact shield & budget state from the append-only History alone.
pub fn reconstruct_episode(
    episode_id: impl Into<String>,
    lease_epoch: u64,
    shield_level: ShieldLevel,
    initial_budget: Budget,
    history: &History,
) -> Episode {
    reconstruct_episode_with_checkpoint(
        episode_id,
        lease_epoch,
        shield_level,
        initial_budget,
        None,
        history,
    )
}

/// Deterministically reconstructs an `Episode` starting from an optional `CompactionCheckpoint`
/// embedded in the latest durable `session.compaction` event, preserving exact cumulative
/// budget consumption even after compacted history (`thread_seq <= base_seq`) is offloaded to OSS.
pub fn reconstruct_episode_with_checkpoint(
    episode_id: impl Into<String>,
    lease_epoch: u64,
    shield_level: ShieldLevel,
    mut initial_budget: Budget,
    checkpoint: Option<&CompactionCheckpoint>,
    history: &History,
) -> Episode {
    if let Some(cp) = checkpoint {
        initial_budget.spent_steps = initial_budget
            .spent_steps
            .saturating_add(cp.cumulative_spent_steps);
        initial_budget.spent_cost_picodollars = initial_budget
            .spent_cost_picodollars
            .saturating_add(cp.cumulative_spent_cost_picodollars);
    }
    let mut ep = Episode::new(episode_id, lease_epoch, shield_level, initial_budget);
    for entry in &history.entries {
        match (&entry.action, &entry.observation) {
            (Some(action), Observation::Deterministic { cost_picodollars, .. })
            | (Some(action), Observation::Noisy { cost_picodollars, .. }) => {
                ep.budget.spent_steps = ep.budget.spent_steps.saturating_add(1);
                ep.budget.spent_cost_picodollars = ep
                    .budget
                    .spent_cost_picodollars
                    .saturating_add(*cost_picodollars);
                if action.effect_class == ActionEffectClass::Epistemic {
                    ep.ambiguous_action_id = None;
                }
            }
            (Some(_), Observation::Ambiguous { action_id, .. }) => {
                ep.budget.spent_steps = ep.budget.spent_steps.saturating_add(1);
                ep.ambiguous_action_id = Some(action_id.clone());
            }
            (None, Observation::GoalFeedback { satisfied: true, .. }) => {
                ep.terminal = true;
            }
            (None, Observation::GoalFeedback { satisfied: false, .. }) => {
                ep.budget.spent_steps = ep.budget.spent_steps.saturating_add(1);
            }
            _ => {}
        }
    }
    ep
}

/// 100% stateless single-step Loop reducer:
/// `(History, Priors, Budget, Proposal) -> StatelessTransition`.
/// Holds zero control-plane handles, zero transport sockets, zero timers, and zero mutable memory.
pub fn reduce_stateless_step(
    episode_id: impl Into<String>,
    lease_epoch: u64,
    shield_level: ShieldLevel,
    initial_budget: Budget,
    history: &History,
    priors: &Priors,
    proposal: Proposal,
) -> StatelessTransition {
    let mut episode = reconstruct_episode(
        episode_id,
        lease_epoch,
        shield_level,
        initial_budget,
        history,
    );
    let active_options = priors
        .available_options
        .iter()
        .map(|o| o.id.clone())
        .collect();
    let belief = Belief {
        thread_id: history.thread_id.clone(),
        history_watermark: history.last_seq(),
        active_options,
        ambiguous_unreconciled: episode.ambiguous_action_id.is_some(),
        projected_context: serde_json::json!({
            "history_entries": history.entries.len(),
            "memory_mounts": priors.memory_mounts,
        }),
        remaining_budget: episode.budget,
    };

    let shield = DeterministicShield;
    match shield.admit(&episode, proposal) {
        ShieldVerdict::Admit(Proposal::InvokeAction(action)) => StatelessTransition::DispatchAction {
            action,
            belief,
            next_episode: episode,
        },
        ShieldVerdict::Admit(Proposal::InvokeBundle(actions)) => {
            let dag = ScoreboardDag::build(&actions);
            StatelessTransition::DispatchBundle {
                actions,
                dag,
                belief,
                next_episode: episode,
            }
        }
        ShieldVerdict::Admit(Proposal::ActivateOption {
            option_id,
            child_shield,
            child_budget,
        }) => StatelessTransition::ActivateOption {
            option_id,
            child_shield,
            child_budget,
            belief,
            next_episode: episode,
        },
        ShieldVerdict::Admit(Proposal::Terminate { output }) => {
            episode.terminal = true;
            StatelessTransition::Complete {
                output,
                belief,
                next_episode: episode,
            }
        }
        ShieldVerdict::Admit(Proposal::RequestAssistance { reason }) => {
            StatelessTransition::Suspend {
                reason: SuspendReason::AwaitExternalObservation { reason },
                belief,
                next_episode: episode,
            }
        }
        ShieldVerdict::Suspend(reason) => StatelessTransition::Suspend {
            reason,
            belief,
            next_episode: episode,
        },
        ShieldVerdict::Deny(violation) => {
            episode.terminal = true;
            StatelessTransition::Halt {
                violation,
                belief,
                next_episode: episode,
            }
        }
    }
}
