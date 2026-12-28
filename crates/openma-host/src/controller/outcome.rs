//! Independent Goal-Conditioned Outcome Evaluator (`INV-S16`, `INV-L14`):
//! runs an isolated `ReadOnly` Grader child thread (`depth = 1`) with zero workspace mutation
//! and zero double-billing before committing a fenced `span.outcome_evaluation_end` verdict.

use std::sync::Arc;

use openma_core::bonds::ModelDescriptor;
use openma_core::pomdp::{
    ActiveOutcomeSpec, Budget, CompactionPolicy, DEFAULT_OUTCOME_GRADER_MAX_STEPS,
    OUTCOME_GRADER_AGENT_ID, OUTCOME_GRADER_AGENT_NAME, Observation, OutcomeEvidenceCompleteness,
    OutcomeResultKind, OutcomeRubric, OutcomeUsageSummary, OutcomeVerdict, ShieldLevel,
    build_outcome_grader_prompt, finalize_grader_verdict, shield_level_label,
    verify_outcome_evaluation_rv,
};
use openma_core::protocol::SessionEventRecord;
use openma_storage::{NewEventInput, ThreadHeadPatch, ThreadKey};
use tokio::sync::watch;

use super::EpisodeController;
use super::delegation::{ChildThreadRole, ChildThreadRunReport, run_isolated_child_thread_episode};
use super::helpers::{wait_for_user_interrupt, wait_lease_lost};
use crate::doorbell::DoorbellFrame;
use crate::ports::EnvironmentSession;

pub(super) enum OutcomeEvalFlow {
    ContinueRevision,
    Settled,
    Interrupted(u64),
    LeaseLost,
}

impl EpisodeController {
    /// Resolves an `OutcomeRubric` (`Text` or `File` backed by `BlobStorePort` / `kv_entries`).
    async fn resolve_outcome_rubric(
        &self,
        workspace_id: &str,
        rubric: Option<&OutcomeRubric>,
    ) -> Result<Option<String>, String> {
        let Some(r) = rubric else {
            return Ok(None);
        };
        match r {
            OutcomeRubric::Text { content } => Ok(Some(content.clone())),
            OutcomeRubric::File { file_id } => {
                let file = self
                    .storage
                    .get_file(workspace_id, file_id)
                    .await
                    .map_err(|e| format!("failed to look up rubric file `{file_id}`: {e}"))?
                    .ok_or_else(|| format!("rubric file `{file_id}` not found"))?;
                if let Some(blob_store) = &self.blob_store
                    && let Ok(Some(bytes)) = blob_store.get_blob(&file.blob_key).await
                {
                    let text = String::from_utf8(bytes)
                        .map_err(|e| format!("rubric file `{file_id}` is not valid UTF-8: {e}"))?;
                    return Ok(Some(text));
                }
                let kv_key = format!("{workspace_id}:file:{}", file.sha256);
                if let Ok(Some(val)) = self
                    .storage
                    .get_kv("kernel_blobs", &kv_key, self.now_ms())
                    .await
                    && let Some(content) = val.get("content").and_then(|v| v.as_str())
                {
                    return Ok(Some(content.to_string()));
                }
                Err(format!("rubric file `{file_id}` content unavailable"))
            }
        }
    }

    /// Independent Outcome Evaluator Gate (`INV-S16`, `INV-L14`):
    /// Reuses the EXACT same isolated child-thread execution substrate (`run_isolated_child_thread_episode`)
    /// under strict `ShieldLevel::ReadOnly` + zero-side-effect CoW staging verification (`verify_command`),
    /// per-thread `usage_events` attribution (zero double-billing), parent lease authority fencing,
    /// and immediate parent `user.interrupt` orphan cancellation.
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn evaluate_active_outcome(
        &self,
        key: &ThreadKey,
        epoch: u64,
        turn_id: &str,
        active: &ActiveOutcomeSpec,
        parent_descriptor: &ModelDescriptor,
        agent_spec: &serde_json::Value,
        env_bond: &Arc<dyn EnvironmentSession>,
        compaction_policy: &CompactionPolicy,
        memory_store_id: Option<&str>,
        parent_budget: Budget,
        applied_seq: &mut u64,
        consumed_input_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
        interrupt_rx: &mut tokio::sync::broadcast::Receiver<DoorbellFrame>,
        turn_interrupt_floor: u64,
        lease_lost_rx: &mut watch::Receiver<bool>,
    ) -> OutcomeEvalFlow {
        if *lease_lost_rx.borrow() {
            return OutcomeEvalFlow::LeaseLost;
        }
        if active.current_iteration >= active.max_iterations {
            return OutcomeEvalFlow::Settled;
        }
        if let Err(reason) = verify_outcome_evaluation_rv(
            active.current_iteration,
            active.max_iterations,
            !*lease_lost_rx.borrow(),
            true,
            false,
            false,
        ) {
            let _ = reason;
            return OutcomeEvalFlow::Settled;
        }

        let safe_oid: String = active
            .outcome_id
            .chars()
            .map(|ch| {
                if ch.is_ascii_alphanumeric() || ch == '_' || ch == '-' {
                    ch
                } else {
                    '_'
                }
            })
            .collect();
        let grader_thread_id = format!("eval_{safe_oid}_i{}", active.current_iteration);
        let start_span_id = self.next_ev_id("oevs");
        let t_start = self.now_ms();

        // Resolve optional grader model/step overrides from `agent.spec.outcome_grader`
        let grader_spec = agent_spec.get("outcome_grader");
        let grader_desc = ModelDescriptor {
            provider: grader_spec
                .and_then(|g| g.get("provider"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| parent_descriptor.provider.clone()),
            model: grader_spec
                .and_then(|g| g.get("model"))
                .and_then(|v| v.as_str())
                .filter(|s| !s.is_empty())
                .map(str::to_string)
                .unwrap_or_else(|| parent_descriptor.model.clone()),
            provider_config_id: parent_descriptor.provider_config_id.clone(),
        };
        let grader_max_steps = grader_spec
            .and_then(|g| g.get("max_steps"))
            .and_then(|v| v.as_u64())
            .unwrap_or(DEFAULT_OUTCOME_GRADER_MAX_STEPS)
            .clamp(1, 16);
        let grader_budget = Budget::new(
            grader_max_steps,
            parent_budget.remaining_cost_picodollars().max(10_000_000),
        );

        let grader_key = ThreadKey::new(&key.workspace_id, &key.session_id, &grader_thread_id);
        let _ = self.storage.ensure_thread(&grader_key, t_start).await;

        // WAL-commit `span.outcome_evaluation_start` + `session.thread_created` atomically under parent fence
        let start_events = vec![
            NewEventInput {
                event_id: start_span_id.clone(),
                event_type: "span.outcome_evaluation_start".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "outcome_id": active.outcome_id,
                    "iteration": active.current_iteration,
                    "max_iterations": active.max_iterations,
                    "description": active.description,
                    "grader_thread_id": grader_thread_id,
                    "epoch": epoch,
                }),
                is_user_input: false,
                created_at_ms: t_start,
            },
            NewEventInput {
                event_id: self.next_ev_id("thrc"),
                event_type: "session.thread_created".to_string(),
                dedupe_key: Some(format!("thread_created:{grader_thread_id}")),
                payload: serde_json::json!({
                    "child_thread_id": grader_thread_id,
                    "parent_thread_id": key.thread_id,
                    "call_id": start_span_id,
                    "agent_id": OUTCOME_GRADER_AGENT_ID,
                    "agent_name": OUTCOME_GRADER_AGENT_NAME,
                    "role": "outcome_grader",
                    "outcome_id": active.outcome_id,
                    "iteration": active.current_iteration,
                    "task": active.description,
                    "shield_level": shield_level_label(ShieldLevel::ReadOnly),
                    "max_steps": grader_budget.max_steps,
                    "max_cost_picodollars": grader_budget.max_cost_picodollars,
                }),
                is_user_input: false,
                created_at_ms: t_start,
            },
        ];
        if self
            .commit_with_steering_refresh(
                key,
                epoch,
                applied_seq,
                cached_events,
                &start_events,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(*consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 1,
                    next_active_turn_id: Some(turn_id.to_string()),
                    now_ms: t_start,
                },
            )
            .await
            .is_err()
        {
            return OutcomeEvalFlow::LeaseLost;
        }

        // Resolve optional rubric file before running grader child thread
        let resolved_rubric = match self
            .resolve_outcome_rubric(&key.workspace_id, active.rubric.as_ref())
            .await
        {
            Ok(r) => r,
            Err(err_msg) => {
                let verdict = OutcomeVerdict {
                    outcome_id: active.outcome_id.clone(),
                    result: OutcomeResultKind::Failed,
                    iteration: active.current_iteration,
                    explanation: err_msg,
                    grader_thread_id: Some(grader_thread_id),
                    evidence: Vec::new(),
                    completeness: OutcomeEvidenceCompleteness::Partial,
                    usage: OutcomeUsageSummary::default(),
                };
                return self
                    .commit_outcome_verdict(
                        key,
                        epoch,
                        turn_id,
                        &start_span_id,
                        active,
                        &verdict,
                        None,
                        applied_seq,
                        consumed_input_seq,
                        cached_events,
                        lease_lost_rx,
                    )
                    .await;
            }
        };

        let grader_prompt =
            build_outcome_grader_prompt(active, resolved_rubric.as_deref(), cached_events);

        // Execute isolated ReadOnly Outcome Grader on the unified child-thread engine,
        // racing against parent `user.interrupt` and parent lease authority loss (`INV-S16`).
        let (cancel_tx, mut child_cancel_rx) = watch::channel(false);
        let storage = self.storage.clone();
        let doorbell = self.doorbell.clone();
        let model_port = self.model_port.clone();
        let prefetch = self.prefetch.clone();
        let env_for_grader = env_bond.clone();
        let parent_key = key.clone();
        let grader_tid_c = grader_thread_id.clone();
        let start_id_c = start_span_id.clone();
        let owner_id = format!("{}_grader_{}", self.config.owner_id, grader_thread_id);
        let lease_ttl_ms = self.config.lease_ttl_ms;
        let command_timeout = self.config.command_timeout;
        let enable_prefetch = self.config.enable_speculative_prefetch;
        let policy = compaction_policy.clone();
        let mem_store_id = memory_store_id.map(str::to_string);

        let mut grader_handle = tokio::spawn(async move {
            run_isolated_child_thread_episode(
                storage,
                doorbell,
                model_port,
                prefetch,
                env_for_grader,
                parent_key,
                grader_tid_c,
                start_id_c,
                OUTCOME_GRADER_AGENT_ID.to_string(),
                OUTCOME_GRADER_AGENT_NAME.to_string(),
                grader_prompt,
                grader_desc,
                ChildThreadRole::OutcomeGrader,
                ShieldLevel::ReadOnly,
                grader_budget,
                owner_id,
                lease_ttl_ms,
                command_timeout,
                enable_prefetch,
                policy,
                mem_store_id,
                &mut child_cancel_rx,
            )
            .await
        });

        let mut interrupted_seq: Option<u64> = None;
        let mut lost_lease = false;
        let report = loop {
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
                joined = &mut grader_handle => {
                    match joined {
                        Ok(rep) => break rep,
                        Err(err) => break ChildThreadRunReport {
                            observation: Observation::Ambiguous {
                                action_id: start_span_id.clone(),
                                reason: format!("outcome grader task panicked: {err}"),
                            },
                            interrupted: interrupted_seq.is_some(),
                            final_text: String::new(),
                            error_msg: Some(format!("outcome grader task failed: {err}")),
                            usage: OutcomeUsageSummary::default(),
                            evidence: Vec::new(),
                            submitted_verdict: None,
                        },
                    }
                }
            }
        };

        // Fail-closed parent authority check (`INV-S16` / `OutcomeAuthorityLostError`):
        // if parent lease was lost during grading, NEVER commit a stale verdict!
        if lost_lease || *lease_lost_rx.borrow() {
            return OutcomeEvalFlow::LeaseLost;
        }

        let verdict = if report.interrupted || interrupted_seq.is_some() {
            OutcomeVerdict {
                outcome_id: active.outcome_id.clone(),
                result: OutcomeResultKind::Interrupted,
                iteration: active.current_iteration,
                explanation: "Outcome evaluation interrupted by user.".to_string(),
                grader_thread_id: Some(grader_thread_id),
                evidence: report.evidence,
                completeness: OutcomeEvidenceCompleteness::Partial,
                usage: report.usage,
            }
        } else if let Some(err) = report.error_msg
            && report.submitted_verdict.is_none()
        {
            OutcomeVerdict {
                outcome_id: active.outcome_id.clone(),
                result: OutcomeResultKind::Failed,
                iteration: active.current_iteration,
                explanation: format!("Independent grader failed: {err}"),
                grader_thread_id: Some(grader_thread_id),
                evidence: report.evidence,
                completeness: OutcomeEvidenceCompleteness::Partial,
                usage: report.usage,
            }
        } else {
            finalize_grader_verdict(
                &active.outcome_id,
                active.current_iteration,
                active.max_iterations,
                &grader_thread_id,
                report.submitted_verdict.as_ref(),
                &report.final_text,
                report.evidence,
                report.usage,
            )
        };

        self.commit_outcome_verdict(
            key,
            epoch,
            turn_id,
            &start_span_id,
            active,
            &verdict,
            interrupted_seq,
            applied_seq,
            consumed_input_seq,
            cached_events,
            lease_lost_rx,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn commit_outcome_verdict(
        &self,
        key: &ThreadKey,
        epoch: u64,
        turn_id: &str,
        start_span_id: &str,
        active: &ActiveOutcomeSpec,
        verdict: &OutcomeVerdict,
        interrupted_seq: Option<u64>,
        applied_seq: &mut u64,
        consumed_input_seq: &mut u64,
        cached_events: &mut Vec<SessionEventRecord>,
        lease_lost_rx: &watch::Receiver<bool>,
    ) -> OutcomeEvalFlow {
        if *lease_lost_rx.borrow() {
            return OutcomeEvalFlow::LeaseLost;
        }
        if let Some(int_seq) = interrupted_seq {
            *consumed_input_seq = (*consumed_input_seq).max(int_seq);
        }

        let t_end = self.now_ms();
        let mut end_payload = serde_json::json!({
            "outcome_id": verdict.outcome_id,
            "outcome_evaluation_start_id": start_span_id,
            "result": verdict.result.as_str(),
            "iteration": verdict.iteration,
            "max_iterations": active.max_iterations,
            "explanation": verdict.explanation,
            "feedback": verdict.explanation,
            "grader_thread_id": verdict.grader_thread_id,
            "evidence": verdict.evidence,
            "completeness": verdict.completeness,
            "epoch": epoch,
        });
        if !verdict.usage.is_zero() {
            end_payload["usage"] = serde_json::json!({
                "input_tokens": verdict.usage.input_tokens,
                "output_tokens": verdict.usage.output_tokens,
                "cache_creation_input_tokens": verdict.usage.cache_creation_input_tokens,
                "cache_read_input_tokens": verdict.usage.cache_read_input_tokens,
                "cost_picodollars": verdict.usage.cost_picodollars,
            });
        }

        let mut events = vec![NewEventInput {
            event_id: self.next_ev_id("oeve"),
            event_type: "span.outcome_evaluation_end".to_string(),
            dedupe_key: None,
            payload: end_payload,
            is_user_input: false,
            created_at_ms: t_end,
        }];

        let needs_revision = verdict.result == OutcomeResultKind::NeedsRevision;
        if needs_revision {
            let next_iter = verdict.iteration.saturating_add(1);
            events.push(NewEventInput {
                event_id: self.next_ev_id("orev"),
                event_type: "user.outcome_revision".to_string(),
                dedupe_key: None,
                payload: serde_json::json!({
                    "outcome_id": verdict.outcome_id,
                    "iteration": next_iter,
                    "max_iterations": active.max_iterations,
                    "explanation": verdict.explanation,
                    "text": format!(
                        "[Outcome Revision Required — iteration {}/{}]\nOutcome `{}` was not yet satisfied.\nGrader feedback: {}\nPlease fix the issues and verify your work before finishing.",
                        next_iter,
                        active.max_iterations,
                        verdict.outcome_id,
                        verdict.explanation
                    ),
                }),
                is_user_input: false,
                created_at_ms: t_end,
            });
        }

        let ev_len = events.len() as u64;
        if self
            .commit_with_steering_refresh(
                key,
                epoch,
                applied_seq,
                cached_events,
                &events,
                |seq| ThreadHeadPatch {
                    expected_applied_seq: seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: Some(seq + ev_len),
                    next_consumed_input_seq: Some(*consumed_input_seq),
                    next_phase: "running".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 0,
                    next_active_turn_id: Some(turn_id.to_string()),
                    now_ms: t_end,
                },
            )
            .await
            .is_err()
        {
            return OutcomeEvalFlow::LeaseLost;
        }

        if let Some(int_seq) = interrupted_seq {
            OutcomeEvalFlow::Interrupted(int_seq)
        } else if needs_revision {
            OutcomeEvalFlow::ContinueRevision
        } else {
            OutcomeEvalFlow::Settled
        }
    }
}
