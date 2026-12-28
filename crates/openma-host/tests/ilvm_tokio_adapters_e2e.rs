//! Live Tokio runtime verification for ILVM-generated Ring 3 adapters:
//!   - `subagent_delegation_v1_tokio::drive_tokio_with_hooks` (`INV-S15`, `INV-L13`)
//!   - `outcome_evaluation_v1_tokio::drive_tokio_with_hooks` (`INV-S16`, `INV-L14`)
//!   - `thread_compaction_v1_tokio::drive_tokio_with_hooks` (`INV-S10`, `INV-L8`)
//!   - `vault_credential_rotation_v1_tokio::drive_tokio_with_hooks` (`INV-SEC3`, `INV-L9`)
//!   - `memory_version_audit_v1_tokio::drive_tokio_with_hooks` (`INV-S11`, `INV-L10`)

use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};

use openma_core::generated::memory_version_audit_v1 as mem_core;
use openma_core::generated::outcome_evaluation_v1 as out_core;
use openma_core::generated::subagent_delegation_v1 as sub_core;
use openma_core::generated::thread_compaction_v1 as cmp_core;
use openma_core::generated::vault_credential_rotation_v1 as vault_core;
use openma_host::generated::memory_version_audit_v1_tokio::{
    MemoryVersionAuditAsyncPort, drive_tokio_with_hooks as drive_memory_hooks,
};
use openma_host::generated::outcome_evaluation_v1_tokio::{
    OutcomeEvaluationAsyncPort, drive_tokio_with_hooks as drive_outcome_hooks,
};
use openma_host::generated::subagent_delegation_v1_tokio::{
    SubagentDelegationAsyncPort, drive_tokio_with_hooks as drive_subagent_hooks,
};
use openma_host::generated::thread_compaction_v1_tokio::{
    ThreadCompactionAsyncPort, drive_tokio_with_hooks as drive_compaction_hooks,
};
use openma_host::generated::vault_credential_rotation_v1_tokio::{
    VaultCredentialRotationAsyncPort, drive_tokio_with_hooks as drive_vault_hooks,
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

struct MockCompactionPort {
    async_summaries: AtomicUsize,
    cas_advances: AtomicUsize,
}

impl ThreadCompactionAsyncPort for MockCompactionPort {
    async fn execute<'a>(
        &'a self,
        effect: cmp_core::Effect,
        _state: &'a cmp_core::ThreadCompaction,
    ) -> cmp_core::EffectOutcome {
        tokio::task::yield_now().await;
        match effect {
            cmp_core::Effect::SummarizeAsync => {
                self.async_summaries.fetch_add(1, Ordering::SeqCst);
                cmp_core::EffectOutcome::SummarizeAsyncOk(true)
            }
            cmp_core::Effect::SummarizeSync => cmp_core::EffectOutcome::SummarizeSyncOk(true),
            cmp_core::Effect::CasAdvanceBaseAndMcpWindow => {
                self.cas_advances.fetch_add(1, Ordering::SeqCst);
                cmp_core::EffectOutcome::CasAdvanceBaseAndMcpWindowOk(true)
            }
            cmp_core::Effect::ReconcileBaseHead => {
                cmp_core::EffectOutcome::ReconcileBaseHeadOk(true)
            }
        }
    }
}

#[tokio::test]
async fn thread_compaction_tokio_adapter_drives_hybrid_async_and_mcp_window_advance() {
    let port = MockCompactionPort {
        async_summaries: AtomicUsize::new(0),
        cas_advances: AtomicUsize::new(0),
    };
    let mut machine = cmp_core::Machine::new();

    for start in [
        cmp_core::Input::StartAppendAndSettleTurn,
        cmp_core::Input::StartAppendAndSettleTurn,
        cmp_core::Input::StartBeginAsyncDraft,
        cmp_core::Input::StartFinishAsyncDraft,
        cmp_core::Input::StartPromoteAsyncDraft,
    ] {
        let out = drive_compaction_hooks(
            &mut machine,
            start,
            &port,
            |_, _| async { Ok(()) },
            8,
            cmp_core::OnViolation::FailFast,
        )
        .await
        .expect("compaction transition must satisfy FailFast invariants");
        assert_eq!(out.finished, Some(Ok(())));
    }
    assert_eq!(machine.state.base_seq, 2);
    assert_eq!(machine.state.mcp_window_gen, 2);
    assert_eq!(machine.state.compactions, 1);
    assert_eq!(port.async_summaries.load(Ordering::SeqCst), 1);
    assert_eq!(port.cas_advances.load(Ordering::SeqCst), 1);
}

struct MockVaultPort {
    seals: AtomicUsize,
    invalidations: AtomicUsize,
}

impl VaultCredentialRotationAsyncPort for MockVaultPort {
    async fn execute<'a>(
        &'a self,
        effect: vault_core::Effect,
        _state: &'a vault_core::VaultCredentialRotation,
    ) -> vault_core::EffectOutcome {
        tokio::task::yield_now().await;
        match effect {
            vault_core::Effect::SealAndUpsertCredential => {
                self.seals.fetch_add(1, Ordering::SeqCst);
                vault_core::EffectOutcome::SealAndUpsertCredentialOk(true)
            }
            vault_core::Effect::InvalidateMcpCache => {
                self.invalidations.fetch_add(1, Ordering::SeqCst);
                vault_core::EffectOutcome::InvalidateMcpCacheOk(true)
            }
            vault_core::Effect::RevokeAndInvalidate => {
                self.invalidations.fetch_add(1, Ordering::SeqCst);
                vault_core::EffectOutcome::RevokeAndInvalidateOk(true)
            }
            vault_core::Effect::ReconcileVaultState => {
                vault_core::EffectOutcome::ReconcileVaultStateOk(true)
            }
        }
    }
}

#[tokio::test]
async fn vault_rotation_tokio_adapter_enforces_sealed_dek_and_mcp_invalidation() {
    let port = MockVaultPort {
        seals: AtomicUsize::new(0),
        invalidations: AtomicUsize::new(0),
    };
    let mut machine = vault_core::Machine::new();

    for start in [
        vault_core::Input::StartCreateCredential,
        vault_core::Input::StartRotateKek,
        vault_core::Input::StartRotateCredential,
        vault_core::Input::StartPropagateMcpInvalidation,
        vault_core::Input::StartRevokeCredential,
    ] {
        let out = drive_vault_hooks(
            &mut machine,
            start,
            &port,
            |_, _| async { Ok(()) },
            8,
            vault_core::OnViolation::FailFast,
        )
        .await
        .expect("vault rotation must pass FailFast invariants");
        assert_eq!(out.finished, Some(Ok(())));
    }
    assert!(!machine.state.plaintext_exposed);
    assert!(!machine.state.dek_sealed);
    assert_eq!(machine.state.status, vault_core::CredStatus::Revoked);
    assert_eq!(port.seals.load(Ordering::SeqCst), 2);
    assert_eq!(port.invalidations.load(Ordering::SeqCst), 2);
}

struct MockMemoryAuditPort {
    writes: AtomicUsize,
    redactions: AtomicUsize,
}

impl MemoryVersionAuditAsyncPort for MockMemoryAuditPort {
    async fn execute<'a>(
        &'a self,
        effect: mem_core::Effect,
        _state: &'a mem_core::MemoryVersionAudit,
    ) -> mem_core::EffectOutcome {
        tokio::task::yield_now().await;
        match effect {
            mem_core::Effect::CasWriteMemoryVersion => {
                self.writes.fetch_add(1, Ordering::SeqCst);
                mem_core::EffectOutcome::CasWriteMemoryVersionOk(true)
            }
            mem_core::Effect::RedactAuditVersion => {
                self.redactions.fetch_add(1, Ordering::SeqCst);
                mem_core::EffectOutcome::RedactAuditVersionOk(true)
            }
            mem_core::Effect::ReconcileMemoryHead => {
                mem_core::EffectOutcome::ReconcileMemoryHeadOk(true)
            }
        }
    }
}

#[tokio::test]
async fn memory_version_audit_tokio_adapter_enforces_cas_versions_and_absorbing_redaction() {
    let port = MockMemoryAuditPort {
        writes: AtomicUsize::new(0),
        redactions: AtomicUsize::new(0),
    };
    let mut machine = mem_core::Machine::new();

    for start in [
        mem_core::Input::StartWriteVersionCas,
        mem_core::Input::StartWriteVersionCas,
        mem_core::Input::StartRedactHistoricalVersion,
        mem_core::Input::StartRedactHeadVersion,
    ] {
        let out = drive_memory_hooks(
            &mut machine,
            start,
            &port,
            |_, _| async { Ok(()) },
            8,
            mem_core::OnViolation::FailFast,
        )
        .await
        .expect("memory audit transition must pass FailFast invariants");
        assert_eq!(out.finished, Some(Ok(())));
    }
    assert_eq!(machine.state.head_version, 2);
    assert_eq!(machine.state.version_rows, 2);
    assert_eq!(machine.state.redacted_rows, 2);
    assert_eq!(port.writes.load(Ordering::SeqCst), 2);
    assert_eq!(port.redactions.load(Ordering::SeqCst), 2);
}
