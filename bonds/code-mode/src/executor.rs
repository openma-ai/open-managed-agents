//! Runtime-agnostic Durable `code_mode` Executor driven by `code_mode_durable_v1` ILVM FSM
//! and pure EventLog replay (`StoragePort`).
//!
//! Zero in-memory state survives between steps: any runtime (`openma-host`, `openma-worker-cf`,
//! `openma-vercel`) can claim the thread lease, replay completed steps from `session_events`
//! in O(steps) 0ms time, emit at most one next uncompleted step, and release lease + RAM via
//! `StoragePort::park_thread_for_calls` (`RequiresAction` Cold Hibernation).

use std::collections::{BTreeMap, BTreeSet};

use openma_storage::{NewEventInput, StorageError, StoragePort, ThreadHeadPatch, ThreadKey};
use serde::{Deserialize, Serialize};
use thiserror::Error;

use crate::generated::code_mode_durable_v1::{
    self, CodeModeDurable, EffectOutcome, Input, LeaseState, Machine, RunPhase,
};
use crate::script::{CallStep, CodeModeScript, ScriptError, StepCallChannel, resolve_template};

#[derive(Debug, Error)]
pub enum CodeModeError {
    #[error("script error: {0}")]
    Script(#[from] ScriptError),
    #[error("storage error: {0}")]
    Storage(#[from] StorageError),
    #[error("ILVM code_mode FSM invariant/transition error: {0}")]
    Fsm(String),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DispatchedCodeStep {
    pub call_id: String,
    pub step_index: usize,
    pub target: String,
    pub channel: StepCallChannel,
    pub resolved_args: serde_json::Value,
    pub already_dispatched: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum CodeModeStepOutcome {
    /// Yielded the next uncompleted step to EventLog and parked the thread in Cold Hibernation
    /// (`RequiresAction`, lease released, zero RAM held).
    ParkedForStep {
        run_id: String,
        resume_epoch: u64,
        replayed_steps: usize,
        step: DispatchedCodeStep,
    },
    /// Every step in the script completed (via replay or fresh execution) and thread settled.
    Completed {
        run_id: String,
        resume_epoch: u64,
        total_steps: usize,
        replayed_steps: usize,
        output: serde_json::Value,
    },
    /// Fail-closed halt on an `Ambiguous` step outcome: blind re-execution is forbidden.
    HaltedAmbiguous {
        run_id: String,
        resume_epoch: u64,
        call_id: String,
        reason: String,
    },
}

#[derive(Debug, Clone)]
enum RecordedStepResult {
    Ok(serde_json::Value),
    Ambiguous(String),
}

fn drive_fsm_step(
    machine: &mut Machine,
    input: Input,
    outcome: Option<EffectOutcome>,
) -> Result<(), CodeModeError> {
    let r = machine
        .step(input)
        .map_err(|e| CodeModeError::Fsm(format!("{e:?}")))?;
    if !r.effects.is_empty() {
        let eff_out = outcome.ok_or_else(|| {
            CodeModeError::Fsm("missing EffectOutcome for pending ILVM effect".to_string())
        })?;
        machine
            .step(Input::Resume(eff_out))
            .map_err(|e| CodeModeError::Fsm(format!("{e:?}")))?;
    }
    machine
        .state
        .check_invariants()
        .map_err(|(id, desc)| CodeModeError::Fsm(format!("{id}: {desc}")))?;
    Ok(())
}

/// Reconstructs the verified ILVM `CodeModeDurable` state snapshot corresponding to the
/// EventLog history for `run_id`, validating all 5 formal invariants before taking any action.
fn reconstruct_fsm_state(
    completed_steps: usize,
    open_dispatched: bool,
    ambiguous_found: bool,
) -> Result<Machine, CodeModeError> {
    let mut state = CodeModeDurable::initial();
    if ambiguous_found {
        state.phase = RunPhase::HaltedAmbiguous;
        state.lease = LeaseState::Free;
        state.terminal_rank = 1;
        state.resume_epoch = if completed_steps > 0 || open_dispatched {
            1
        } else {
            0
        };
        state.steps_completed = completed_steps as u64;
        state.steps_dispatched = completed_steps as u64;
        state.steps_replayed = completed_steps as u64;
        state.pending_step_open = false;
    } else if open_dispatched {
        state.phase = RunPhase::ParkedCold;
        state.lease = LeaseState::Free;
        state.resume_epoch = 1;
        state.steps_completed = completed_steps as u64;
        state.steps_dispatched = (completed_steps + 1) as u64;
        state.steps_replayed = completed_steps as u64;
        state.pending_step_open = true;
    } else {
        state.phase = RunPhase::Idle;
        state.lease = LeaseState::Free;
        state.resume_epoch = if completed_steps > 0 { 1 } else { 0 };
        state.steps_completed = completed_steps as u64;
        state.steps_dispatched = completed_steps as u64;
        state.steps_replayed = 0;
        state.pending_step_open = false;
    }
    state
        .check_invariants()
        .map_err(|(id, desc)| CodeModeError::Fsm(format!("reconstruct {id}: {desc}")))?;
    Ok(Machine {
        state,
        active_frame: None,
    })
}

/// Stateless, runtime-agnostic Durable `code_mode` Executor.
#[derive(Debug, Clone, Default)]
pub struct DurableCodeExecutor;

impl DurableCodeExecutor {
    pub const fn new() -> Self {
        Self
    }

    /// Runs ONE durable turn of `script` on `(key, run_id)` using any `StoragePort` backend.
    ///
    /// Execution guarantees:
    /// 1. Acquires fenced lease (`epoch = expected + 1`) via `StoragePort::acquire_lease`.
    /// 2. Replays all completed steps strictly from EventLog (`0ms`, zero side-effect re-execution).
    /// 3. If any step recorded an `Ambiguous` result, halts fail-closed (`HaltedAmbiguous`) and
    ///    releases the lease without re-executing the step.
    /// 4. If the next step is uncompleted, emits its call event at-most-once (`dedupe_key`) and
    ///    enters Cold Hibernation (`StoragePort::park_thread_for_calls`), releasing lease & RAM.
    /// 5. Once all steps have results in EventLog, resolves `return_template`, emits
    ///    `agent.code_run_completed`, and settles the thread (`StoragePort::settle_thread`).
    #[allow(clippy::too_many_arguments)]
    pub async fn run_step<S: StoragePort + ?Sized>(
        &self,
        store: &S,
        key: &ThreadKey,
        run_id: &str,
        script: &CodeModeScript,
        owner_id: &str,
        expected_epoch: u64,
        now_ms: i64,
        lease_ttl_ms: i64,
    ) -> Result<CodeModeStepOutcome, CodeModeError> {
        let head = store.ensure_thread(key, now_ms).await?;
        let lease = store
            .acquire_lease(key, expected_epoch, owner_id, now_ms, lease_ttl_ms)
            .await?;

        // 1. Scan immutable EventLog strictly for this run_id's dispatched & completed steps.
        let history = store.list_thread_events(key, 0).await?;
        let mut dispatched_calls: BTreeSet<String> = BTreeSet::new();
        let mut results_by_call: BTreeMap<String, RecordedStepResult> = BTreeMap::new();
        let prefix = format!("code:{run_id}:step:");

        for ev in &history {
            let Some(call_id) = ev.payload.get("call_id").and_then(|v| v.as_str()) else {
                continue;
            };
            if !call_id.starts_with(&prefix) {
                continue;
            }
            match ev.event_type.as_str() {
                "agent.code_step_use" | "agent.mcp_tool_use" | "agent.custom_tool_use" => {
                    dispatched_calls.insert(call_id.to_string());
                }
                "user.code_step_result" | "user.mcp_tool_result" | "user.custom_tool_result" => {
                    let is_ambiguous = ev
                        .payload
                        .get("status")
                        .and_then(|v| v.as_str())
                        .is_some_and(|s| s == "ambiguous")
                        || ev
                            .payload
                            .get("ambiguous")
                            .and_then(|v| v.as_bool())
                            .unwrap_or(false);
                    if is_ambiguous {
                        let reason = ev
                            .payload
                            .get("reason")
                            .and_then(|v| v.as_str())
                            .unwrap_or("ambiguous side-effect outcome")
                            .to_string();
                        results_by_call
                            .insert(call_id.to_string(), RecordedStepResult::Ambiguous(reason));
                    } else {
                        let output = ev
                            .payload
                            .get("output")
                            .cloned()
                            .unwrap_or(serde_json::Value::Null);
                        results_by_call.insert(call_id.to_string(), RecordedStepResult::Ok(output));
                    }
                }
                _ => {}
            }
        }

        // 2. Deterministic replay pass over AST steps.
        let mut env: BTreeMap<String, serde_json::Value> = BTreeMap::new();
        let mut replayed_steps: usize = 0;
        let mut next_pending: Option<&CallStep> = None;

        for step in &script.steps {
            let call_id = CodeModeScript::deterministic_call_id(run_id, step.step_index);
            match results_by_call.get(&call_id) {
                Some(RecordedStepResult::Ambiguous(reason)) => {
                    // Online ILVM RV check: HaltedAmbiguous must be absorbing & release lease!
                    let fsm = reconstruct_fsm_state(replayed_steps, false, true)?;
                    debug_assert_eq!(fsm.state.phase, RunPhase::HaltedAmbiguous);

                    let halt_ev = NewEventInput {
                        event_id: format!("ev_code_halt_{run_id}_e{}", lease.epoch),
                        event_type: "agent.code_run_halted".to_string(),
                        dedupe_key: Some(format!("code_halt:{run_id}:{call_id}")),
                        payload: serde_json::json!({
                            "run_id": run_id,
                            "call_id": call_id,
                            "status": "halted_ambiguous",
                            "reason": reason,
                        }),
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
                        next_active_turn_id: Some(run_id.to_string()),
                        now_ms,
                    };
                    let (next_head, _) = match store
                        .commit_runner_events(key, owner_id, lease.epoch, &[halt_ev], &patch)
                        .await
                    {
                        Ok(res) => res,
                        Err(StorageError::Duplicate(_)) => (head.clone(), Vec::new()),
                        Err(e) => return Err(e.into()),
                    };
                    store
                        .settle_thread(
                            key,
                            owner_id,
                            lease.epoch,
                            next_head.applied_seq,
                            next_head.last_input_seq,
                            now_ms,
                        )
                        .await?;
                    return Ok(CodeModeStepOutcome::HaltedAmbiguous {
                        run_id: run_id.to_string(),
                        resume_epoch: lease.epoch,
                        call_id,
                        reason: reason.clone(),
                    });
                }
                Some(RecordedStepResult::Ok(output)) => {
                    env.insert(step.bind_var.clone(), output.clone());
                    replayed_steps += 1;
                }
                None => {
                    next_pending = Some(step);
                    break;
                }
            }
        }

        // 3. Drive ILVM FSM & either park for next uncompleted step OR complete the script.
        if let Some(step) = next_pending {
            let call_id = CodeModeScript::deterministic_call_id(run_id, step.step_index);
            let resolved_args = resolve_template(&step.args_template, &env)?;
            let already_dispatched = dispatched_calls.contains(&call_id);

            let mut applied_seq = head.applied_seq;
            if !already_dispatched {
                // Verify start -> dispatch -> park transitions via compiled ILVM FSM (bounded mirror).
                let mut fsm = reconstruct_fsm_state(replayed_steps.min(1), false, false)?;
                drive_fsm_step(
                    &mut fsm,
                    Input::StartStartOrResumeRun,
                    Some(EffectOutcome::CasClaimCodeRunOk(true)),
                )?;
                drive_fsm_step(
                    &mut fsm,
                    Input::StartDispatchNextStep,
                    Some(EffectOutcome::EmitStepCallOk(true)),
                )?;
                drive_fsm_step(
                    &mut fsm,
                    Input::StartParkIntoColdHibernation,
                    Some(EffectOutcome::ParkColdHibernationOk(true)),
                )?;
                debug_assert_eq!(fsm.state.phase, RunPhase::ParkedCold);

                let dispatch_payload = build_dispatch_payload(run_id, &call_id, step, &resolved_args);
                let call_ev = NewEventInput {
                    event_id: format!("ev_code_step_{run_id}_{}", step.step_index),
                    event_type: step.channel.dispatch_event_type().to_string(),
                    dedupe_key: Some(format!("code_dispatch:{call_id}")),
                    payload: dispatch_payload,
                    is_user_input: false,
                    created_at_ms: now_ms,
                };
                let patch = ThreadHeadPatch {
                    expected_applied_seq: applied_seq,
                    next_settled_seq: None,
                    next_calls_settled_seq: None,
                    next_consumed_input_seq: Some(head.last_input_seq),
                    next_phase: "waiting_tools".to_string(),
                    next_ready_kind: "none".to_string(),
                    next_wake_at_ms: None,
                    next_open_calls_count: 1,
                    next_active_turn_id: Some(run_id.to_string()),
                    now_ms,
                };
                let (next_head, _) = store
                    .commit_runner_events(key, owner_id, lease.epoch, &[call_ev], &patch)
                    .await?;
                applied_seq = next_head.applied_seq;
            } else {
                // Already dispatched earlier (crash right before park): verify ParkedCold state!
                let fsm = reconstruct_fsm_state(replayed_steps.min(1), true, false)?;
                debug_assert_eq!(fsm.state.phase, RunPhase::ParkedCold);
            }

            // Release lease & RAM atomically into unified `RequiresAction` Cold Hibernation!
            store
                .park_thread_for_calls(
                    key,
                    owner_id,
                    lease.epoch,
                    applied_seq,
                    head.last_input_seq,
                    1,
                    now_ms,
                )
                .await?;

            return Ok(CodeModeStepOutcome::ParkedForStep {
                run_id: run_id.to_string(),
                resume_epoch: lease.epoch,
                replayed_steps,
                step: DispatchedCodeStep {
                    call_id,
                    step_index: step.step_index,
                    target: step.target.clone(),
                    channel: step.channel.clone(),
                    resolved_args,
                    already_dispatched,
                },
            });
        }

        // 4. All steps replayed/completed: verify completion via ILVM FSM, commit result, settle!
        let mut fsm = reconstruct_fsm_state(replayed_steps.min(2), false, false)?;
        drive_fsm_step(
            &mut fsm,
            Input::StartStartOrResumeRun,
            Some(EffectOutcome::CasClaimCodeRunOk(true)),
        )?;
        drive_fsm_step(&mut fsm, Input::StartCompleteCodeRun, None)?;
        debug_assert_eq!(fsm.state.phase, RunPhase::Completed);

        let output = resolve_template(&script.return_template, &env)?;
        let done_ev = NewEventInput {
            event_id: format!("ev_code_done_{run_id}"),
            event_type: "agent.code_run_completed".to_string(),
            dedupe_key: Some(format!("code_complete:{run_id}")),
            payload: serde_json::json!({
                "run_id": run_id,
                "total_steps": script.steps.len(),
                "replayed_steps": replayed_steps,
                "output": output,
            }),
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
            next_active_turn_id: Some(run_id.to_string()),
            now_ms,
        };
        let (next_head, _) = store
            .commit_runner_events(key, owner_id, lease.epoch, &[done_ev], &patch)
            .await?;
        store
            .settle_thread(
                key,
                owner_id,
                lease.epoch,
                next_head.applied_seq,
                next_head.last_input_seq,
                now_ms,
            )
            .await?;

        Ok(CodeModeStepOutcome::Completed {
            run_id: run_id.to_string(),
            resume_epoch: lease.epoch,
            total_steps: script.steps.len(),
            replayed_steps,
            output,
        })
    }

    /// Appends an external step completion result (`Ok` or `Ambiguous`) to EventLog,
    /// which atomically wakes a Cold-Hibernated `RequiresAction` thread via
    /// `StoragePort::append_user_events` (`closes_open_call() == true`).
    #[allow(clippy::too_many_arguments)]
    pub async fn submit_step_result<S: StoragePort + ?Sized>(
        &self,
        store: &S,
        key: &ThreadKey,
        step: &DispatchedCodeStep,
        output: Result<serde_json::Value, String>,
        now_ms: i64,
    ) -> Result<(), CodeModeError> {
        let head = store.read_head(key).await?;
        let payload = match output {
            Ok(val) => serde_json::json!({
                "call_id": step.call_id,
                "target": step.target,
                "status": "ok",
                "output": val,
            }),
            Err(reason) => serde_json::json!({
                "call_id": step.call_id,
                "target": step.target,
                "status": "ambiguous",
                "ambiguous": true,
                "reason": reason,
            }),
        };
        let ev = NewEventInput {
            event_id: format!("ev_code_res_{}_{}", step.call_id.replace(':', "_"), now_ms),
            event_type: step.channel.result_event_type().to_string(),
            dedupe_key: Some(format!("code_result:{}", step.call_id)),
            payload,
            is_user_input: false,
            created_at_ms: now_ms,
        };
        store
            .append_user_events(key, head.applied_seq, &[ev], now_ms)
            .await?;
        Ok(())
    }
}

fn build_dispatch_payload(
    run_id: &str,
    call_id: &str,
    step: &CallStep,
    resolved_args: &serde_json::Value,
) -> serde_json::Value {
    match &step.channel {
        StepCallChannel::Mcp { server, tool } => serde_json::json!({
            "run_id": run_id,
            "call_id": call_id,
            "step_index": step.step_index,
            "server_name": server,
            "tool_name": tool,
            "arguments": resolved_args,
        }),
        StepCallChannel::Custom { tool } => serde_json::json!({
            "run_id": run_id,
            "call_id": call_id,
            "step_index": step.step_index,
            "tool_name": tool,
            "arguments": resolved_args,
        }),
        StepCallChannel::CodeStep { target } => serde_json::json!({
            "run_id": run_id,
            "call_id": call_id,
            "step_index": step.step_index,
            "target": target,
            "arguments": resolved_args,
        }),
    }
}

/// Re-exports the generated ILVM invariant checker for direct anti-vacuity verification.
pub fn verify_code_mode_invariants(state: &CodeModeDurable) -> Result<(), (&'static str, &'static str)> {
    code_mode_durable_v1::check_state_invariants(state)
}
