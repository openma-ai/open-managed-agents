//! Live Tokio runtime verification for ILVM-generated Ring 3 adapters:
//!   - `subagent_delegation_v1_tokio::drive_tokio_with_hooks` (`INV-S15`, `INV-L13`)
//!   - `outcome_evaluation_v1_tokio::drive_tokio_with_hooks` (`INV-S16`, `INV-L14`)

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use openma_core::generated::outcome_evaluation_v1 as out_core;
use openma_core::generated::subagent_delegation_v1 as sub_core;
use openma_host::generated::outcome_evaluation_v1_tokio::{
    OutcomeEvaluationAsyncPort, drive_tokio_with_hooks as drive_outcome_hooks,
};
use openma_host::generated::subagent_delegation_v1_tokio::{
    SubagentDelegationAsyncPort, drive_tokio_with_hooks as drive_subagent_hooks,
};

struct MockSubagentPort {
    spawn_calls: AtomicUsize,
    step_calls: AtomicUsize,
    idle_calls: AtomicUsize,
}

impl SubagentDelegationAsyncPort for MockSubagentPort {
    async fn execute<'a>(
        &'a self,
        effect: sub_core::Effect,
        _state: &'a sub_core::SubagentDelegation,
    ) -> sub_core::EffectOutcome {
        tokio::task::yield_now().await;
        match effect {
            sub_core::Effect::SpawnChildThread => {
                self.spawn_calls.fetch_add(1, Ordering::SeqCst);
                sub_core::EffectOutcome::SpawnChildThreadOk(true)
            }
            sub_core::Effect::ExecuteChildStep => {
                self.step_calls.fetch_add(1, Ordering::SeqCst);
                sub_core::EffectOutcome::ExecuteChildStepOk(true)
            }
            sub_core::Effect::CommitChildIdle => {
                self.idle_calls.fetch_add(1, Ordering::SeqCst);
                sub_core::EffectOutcome::CommitChildIdleOk(true)
            }
            sub_core::Effect::ReconcileChildThread => {
                sub_core::EffectOutcome::ReconcileChildThreadOk(true)
            }
        }
    }
}

#[tokio::test]
async fn subagent_delegation_tokio_adapter_enforces_shield_budget_and_orphan_cancel() {
    let port = MockSubagentPort {
        spawn_calls: AtomicUsize::new(0),
        step_calls: AtomicUsize::new(0),
        idle_calls: AtomicUsize::new(0),
    };
    let mut machine = sub_core::Machine::new();
    let hooks = AtomicUsize::new(0);

    // 1. Spawn tight sub-agent -> run 1 step -> complete -> archive
    for start in [
        sub_core::Input::StartTightenParentShield,
        sub_core::Input::StartSpawnSubagentTight,
        sub_core::Input::StartChildRunStep,
        sub_core::Input::StartCompleteSubagent,
        sub_core::Input::StartArchiveSettledChild,
    ] {
        let out = drive_subagent_hooks(
            &mut machine,
            start,
            &port,
            |_m, _effs| {
                hooks.fetch_add(1, Ordering::SeqCst);
                async { Ok(()) }
            },
            8,
            sub_core::OnViolation::FailFast,
        )
        .await
        .expect("subagent flow must satisfy FailFast invariants");
        assert_eq!(out.finished, Some(Ok(())));
    }
    assert_eq!(machine.state.parent_shield, 1);
    assert_eq!(machine.state.parent_spent, 1);
    assert_eq!(machine.state.child_phase, sub_core::ChildPhase::Archived);
    assert!(!machine.state.primary_archived);

    // 2. Spawn readonly sub-agent -> parent user.interrupt -> cancel orphaned child -> settle
    for start in [
        sub_core::Input::StartSpawnSubagentReadonly,
        sub_core::Input::StartInterruptParent,
        sub_core::Input::StartCancelOrphanedChild,
        sub_core::Input::StartSettleInterruptedParent,
    ] {
        let out = drive_subagent_hooks(
            &mut machine,
            start,
            &port,
            |_m, _effs| {
                hooks.fetch_add(1, Ordering::SeqCst);
                async { Ok(()) }
            },
            8,
            sub_core::OnViolation::FailFast,
        )
        .await
        .expect("interrupt cancellation must satisfy FailFast invariants");
        assert_eq!(out.finished, Some(Ok(())));
    }
    assert_eq!(machine.state.parent_phase, sub_core::ParentPhase::Idle);
    assert_eq!(machine.state.child_phase, sub_core::ChildPhase::Interrupted);
    assert_eq!(machine.state.children_spawned, 2);
    assert_eq!(machine.state.children_settled, 2);
    assert_eq!(port.spawn_calls.load(Ordering::SeqCst), 2);
    assert_eq!(port.step_calls.load(Ordering::SeqCst), 1);
    assert_eq!(port.idle_calls.load(Ordering::SeqCst), 1);
    assert!(hooks.load(Ordering::SeqCst) >= 9);
}

struct MockOutcomePort {
    fail_next_end_ambiguous: AtomicBool,
    inspects: AtomicUsize,
    reconciles: AtomicUsize,
}

impl OutcomeEvaluationAsyncPort for MockOutcomePort {
    async fn execute<'a>(
        &'a self,
        effect: out_core::Effect,
        _state: &'a out_core::OutcomeEvaluation,
    ) -> out_core::EffectOutcome {
        tokio::task::yield_now().await;
        match effect {
            out_core::Effect::CommitEvalStart => out_core::EffectOutcome::CommitEvalStartOk(true),
            out_core::Effect::ExecuteGraderInspect => {
                self.inspects.fetch_add(1, Ordering::SeqCst);
                out_core::EffectOutcome::ExecuteGraderInspectOk(true)
            }
            out_core::Effect::CommitEvalEnd => {
                if self.fail_next_end_ambiguous.swap(false, Ordering::SeqCst) {
                    out_core::EffectOutcome::Ambiguous
                } else {
                    out_core::EffectOutcome::CommitEvalEndOk(true)
                }
            }
            out_core::Effect::ReconcileEvalSpan => {
                self.reconciles.fetch_add(1, Ordering::SeqCst);
                out_core::EffectOutcome::ReconcileEvalSpanOk(true)
            }
        }
    }
}

#[tokio::test]
async fn outcome_evaluation_tokio_adapter_handles_revision_and_ambiguous_reconciliation() {
    let port = MockOutcomePort {
        fail_next_end_ambiguous: AtomicBool::new(false),
        inspects: AtomicUsize::new(0),
        reconciles: AtomicUsize::new(0),
    };
    let mut machine = out_core::Machine::new();

    // 1. Multi-round revision loop: define -> start -> readonly inspect -> NeedsRevision -> start -> inspect -> Satisfied
    for start in [
        out_core::Input::StartDefineOutcome,
        out_core::Input::StartStartGradingOnTerminate,
        out_core::Input::StartGraderReadonlyInspect,
        out_core::Input::StartFinishGraderNeedsRevision,
    ] {
        let out = drive_outcome_hooks(
            &mut machine,
            start,
            &port,
            |_, _| async { Ok(()) },
            8,
            out_core::OnViolation::FailFast,
        )
        .await
        .expect("round 1 needs_revision must pass FailFast");
        assert_eq!(out.finished, Some(Ok(())));
    }
    assert_eq!(machine.state.parent_phase, out_core::ParentOutcomePhase::Working);
    assert_eq!(machine.state.last_verdict, out_core::VerdictKind::NeedsRevision);
    assert_eq!(machine.state.iteration, 1);
    assert!(machine.state.active_outcome);
    assert_eq!(machine.state.grader_shield, 0);
    assert!(!machine.state.workspace_mutated_by_grader);
    assert!(!machine.state.double_billed);

    for start in [
        out_core::Input::StartStartGradingOnTerminate,
        out_core::Input::StartGraderReadonlyInspect,
        out_core::Input::StartFinishGraderSatisfied,
    ] {
        let out = drive_outcome_hooks(
            &mut machine,
            start,
            &port,
            |_, _| async { Ok(()) },
            8,
            out_core::OnViolation::FailFast,
        )
        .await
        .expect("round 2 satisfied must pass FailFast");
        assert_eq!(out.finished, Some(Ok(())));
    }
    assert_eq!(machine.state.parent_phase, out_core::ParentOutcomePhase::Settled);
    assert_eq!(machine.state.last_verdict, out_core::VerdictKind::Satisfied);
    assert!(!machine.state.active_outcome);
    assert_eq!(port.inspects.load(Ordering::SeqCst), 2);

    // 2. Fail-closed Ambiguous commit reconciliation on fresh machine
    port.fail_next_end_ambiguous.store(true, Ordering::SeqCst);
    let mut amb_machine = out_core::Machine::new();
    for start in [
        out_core::Input::StartDefineOutcome,
        out_core::Input::StartStartGradingOnTerminate,
    ] {
        let out = drive_outcome_hooks(
            &mut amb_machine,
            start,
            &port,
            |_, _| async { Ok(()) },
            8,
            out_core::OnViolation::FailFast,
        )
        .await
        .expect("ambiguous machine setup must pass FailFast");
        assert_eq!(out.finished, Some(Ok(())));
    }
    let amb = drive_outcome_hooks(
        &mut amb_machine,
        out_core::Input::StartFinishGraderSatisfied,
        &port,
        |_, _| async { Ok(()) },
        8,
        out_core::OnViolation::FailFast,
    )
    .await
    .expect("ambiguous commit must stay within FailFast invariants");
    assert_eq!(amb.finished, Some(Err("end_ambiguous")));
    assert!(amb_machine.state.ambiguous_eval);

    let rec = drive_outcome_hooks(
        &mut amb_machine,
        out_core::Input::StartReconcileAmbiguousEval,
        &port,
        |_, _| async { Ok(()) },
        8,
        out_core::OnViolation::FailFast,
    )
    .await
    .expect("reconciliation must satisfy FailFast invariants");
    assert_eq!(rec.finished, Some(Ok(())));
    assert!(!amb_machine.state.ambiguous_eval);
    assert_eq!(amb_machine.state.parent_phase, out_core::ParentOutcomePhase::Settled);
    assert_eq!(amb_machine.state.last_verdict, out_core::VerdictKind::Failed);
    assert!(!amb_machine.state.active_outcome);
    assert_eq!(port.reconciles.load(Ordering::SeqCst), 1);
}
