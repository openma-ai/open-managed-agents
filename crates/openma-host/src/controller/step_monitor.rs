//! Online ILVM Runtime Verification (RV) monitor wrapping the formally verified
//! `openma_core::generated::episode_step_v1::Machine` (`INV-S17`, `INV-L15`).
//!
//! Tracks every step inside `EpisodeController::execute_claimed_episode` through the exact
//! Z3-proved `EpisodeStep` phase graph (`AcquiringLease -> LoadingWindow -> ProposingLlm ->
//! EvaluatingShield -> ExecutingInlineTools | CommittingTurn -> Finalizing -> Settled |
//! ParkedForCalls | SuspendedForAuth | Interrupted | NeedsReconcile`), checking all O(1)
//! state invariants with `OnViolation::FailFast` on every transition.

use openma_core::generated::episode_step_v1::{
    BeliefWindow, CommitBundle, Effect, EffectOutcome, Input, LlmTurn, Machine, OnViolation,
    ShieldRoute, ShieldVerdict, StepOutcome, StepPhase, StepReceipt, ThreadContext, ToolResults,
    UnitOpaques,
};
use openma_core::pomdp::StatelessTransition;

/// Maps a Ring 1 pure `StatelessTransition` onto the Z3-proved ILVM `ShieldRoute`.
pub(super) fn classify_transition_route(transition: &StatelessTransition) -> ShieldRoute {
    match transition {
        StatelessTransition::Complete { .. } | StatelessTransition::ActivateOption { .. } => {
            ShieldRoute::Complete
        }
        StatelessTransition::Halt { .. } => ShieldRoute::Halt,
        StatelessTransition::Suspend { .. } => ShieldRoute::Suspend,
        StatelessTransition::DispatchAction { action, .. } => {
            if matches!(action.kind.as_str(), "mcp_call" | "ask_user") {
                ShieldRoute::DispatchActions
            } else {
                ShieldRoute::DispatchInlineTools
            }
        }
        StatelessTransition::DispatchBundle { actions, .. } => {
            if !actions.is_empty()
                && actions
                    .iter()
                    .all(|a| matches!(a.kind.as_str(), "mcp_call" | "ask_user"))
            {
                ShieldRoute::DispatchActions
            } else {
                ShieldRoute::DispatchInlineTools
            }
        }
    }
}

/// Single-field online RV guard over `episode_step_v1::Machine`.
pub(super) struct StepMonitor {
    machine: Machine<UnitOpaques>,
}

impl StepMonitor {
    /// Initializes a new leased step and advances `Idle -> AcquiringLease -> LoadingWindow`.
    pub(super) fn begin_leased_step() -> Result<Self, &'static str> {
        let mut monitor = Self {
            machine: Machine::<UnitOpaques>::new(),
        };
        let eff = monitor.observe_single(Input::StartExecuteStep)?;
        if !matches!(eff, Some(Effect::AcquireFencedLease)) {
            return Err("ilvm_expected_acquire_fenced_lease");
        }
        let eff = monitor.observe_single(Input::Resume(EffectOutcome::AcquireFencedLeaseOk(
            ThreadContext,
        )))?;
        if !matches!(eff, Some(Effect::LoadBeliefWindow { .. })) {
            return Err("ilvm_expected_load_belief_window");
        }
        Ok(monitor)
    }

    #[cfg(test)]
    pub(super) fn phase(&self) -> StepPhase {
        self.machine.state.phase
    }

    #[cfg(test)]
    pub(super) fn outcome(&self) -> StepOutcome {
        self.machine.state.outcome
    }

    fn observe_single(
        &mut self,
        input: Input<UnitOpaques>,
    ) -> Result<Option<Effect<UnitOpaques>>, &'static str> {
        let mut emitted: Option<Effect<UnitOpaques>> = None;
        self.machine
            .observe(input, OnViolation::FailFast, |e| emitted = Some(e), |_| {})?;
        Ok(emitted)
    }

    /// `LoadingWindow -> ProposingLlm` after reconstructing history & projecting belief.
    pub(super) fn on_window_loaded(&mut self) -> Result<(), &'static str> {
        let eff = self.observe_single(Input::Resume(EffectOutcome::LoadBeliefWindowOk(
            BeliefWindow,
        )))?;
        if !matches!(eff, Some(Effect::ProposeLlmTurn { .. })) {
            return Err("ilvm_expected_propose_llm_turn");
        }
        Ok(())
    }

    /// Drives the mandatory ILVM `ReleasingLease -> ReleaseFencedLease -> Interrupted | NeedsReconcile`
    /// cleanup phase whenever any pre-commit abort or interrupt occurred (`INV-S17`).
    fn finish_aborted_lease_release(&mut self) -> Result<(), &'static str> {
        if self.machine.state.phase != StepPhase::ReleasingLease {
            return Ok(());
        }
        let eff = self.observe_single(Input::StartReleaseAbortedLease)?;
        if !matches!(eff, Some(Effect::ReleaseFencedLease { .. })) {
            return Err("ilvm_expected_release_fenced_lease");
        }
        let _ = self.observe_single(Input::Resume(EffectOutcome::ReleaseFencedLeaseOk(true)))?;
        Ok(())
    }

    /// `ProposingLlm -> ReleasingLease -> Interrupted` when `user.interrupt` preempts streaming LLM inference.
    pub(super) fn on_user_interrupt(&mut self) -> Result<(), &'static str> {
        let _ = self.observe_single(Input::InterruptUserInterrupt)?;
        self.finish_aborted_lease_release()?;
        debug_assert_eq!(self.machine.state.phase, StepPhase::Interrupted);
        debug_assert_eq!(self.machine.state.outcome, StepOutcome::InterruptedByUser);
        Ok(())
    }

    /// `ProposingLlm -> ReleasingLease -> NeedsReconcile` on admission denial, lease loss, or model error.
    pub(super) fn on_llm_failed(&mut self) -> Result<(), &'static str> {
        let _ = self.observe_single(Input::Resume(EffectOutcome::Rejected))?;
        self.finish_aborted_lease_release()?;
        debug_assert_eq!(self.machine.state.phase, StepPhase::NeedsReconcile);
        Ok(())
    }

    /// `ProposingLlm -> EvaluatingShield -> ExecutingInlineTools | CommittingTurn`.
    pub(super) fn on_llm_proposed_and_routed(
        &mut self,
        route: ShieldRoute,
    ) -> Result<(), &'static str> {
        let eff = self.observe_single(Input::Resume(EffectOutcome::ProposeLlmTurnOk(LlmTurn)))?;
        if !matches!(eff, Some(Effect::EvaluateShield { .. })) {
            return Err("ilvm_expected_evaluate_shield");
        }
        let eff = self.observe_single(Input::Resume(EffectOutcome::EvaluateShieldOk(
            ShieldVerdict,
        )))?;
        if !matches!(eff, Some(Effect::ClassifyShieldRoute { .. })) {
            return Err("ilvm_expected_classify_shield_route");
        }
        let eff =
            self.observe_single(Input::Resume(EffectOutcome::ClassifyShieldRouteOk(route)))?;
        match route {
            ShieldRoute::DispatchInlineTools => {
                if !matches!(eff, Some(Effect::ExecuteInlineTools { .. })) {
                    return Err("ilvm_expected_execute_inline_tools");
                }
            }
            ShieldRoute::Complete
            | ShieldRoute::DispatchActions
            | ShieldRoute::Suspend
            | ShieldRoute::Halt => {
                if !matches!(eff, Some(Effect::CommitRunnerTurn { .. })) {
                    return Err("ilvm_expected_commit_runner_turn");
                }
            }
            ShieldRoute::Unrouted => {
                return Err("ilvm_rejected_unrouted_shield_route");
            }
        }
        Ok(())
    }

    /// `ExecutingInlineTools -> CommittingTurn` once inline tools finish execution.
    pub(super) fn on_inline_tools_executed(&mut self) -> Result<(), &'static str> {
        let eff = self.observe_single(Input::Resume(EffectOutcome::ExecuteInlineToolsOk(
            ToolResults,
        )))?;
        if !matches!(eff, Some(Effect::CommitInlineToolTurn { .. })) {
            return Err("ilvm_expected_commit_inline_tool_turn");
        }
        Ok(())
    }

    /// `ExecutingInlineTools -> ReleasingLease -> NeedsReconcile` on lease loss, interrupt, or ambiguous tool outcome.
    pub(super) fn on_inline_tools_failed(&mut self, ambiguous: bool) -> Result<(), &'static str> {
        let outcome = if ambiguous {
            EffectOutcome::Ambiguous
        } else {
            EffectOutcome::Rejected
        };
        let _ = self.observe_single(Input::Resume(outcome))?;
        self.finish_aborted_lease_release()?;
        debug_assert_eq!(self.machine.state.phase, StepPhase::NeedsReconcile);
        Ok(())
    }

    /// `CommittingTurn -> Finalizing` for `ShieldRoute::DispatchInlineTools`.
    pub(super) fn on_inline_turn_committed(&mut self) -> Result<(), &'static str> {
        let eff = self.observe_single(Input::Resume(EffectOutcome::CommitInlineToolTurnOk(
            CommitBundle,
        )))?;
        if !matches!(eff, Some(Effect::FinalizeSettle { .. })) {
            return Err("ilvm_expected_finalize_settle");
        }
        Ok(())
    }

    /// `CommittingTurn -> Finalizing` for `Complete`, `Halt`, `DispatchActions`, or `Suspend`.
    pub(super) fn on_runner_turn_committed(&mut self) -> Result<(), &'static str> {
        let eff = self.observe_single(Input::Resume(EffectOutcome::CommitRunnerTurnOk(
            CommitBundle,
        )))?;
        if !matches!(
            eff,
            Some(Effect::FinalizeSettle { .. } | Effect::FinalizePark { .. })
        ) {
            return Err("ilvm_expected_finalize_effect");
        }
        Ok(())
    }

    /// `CommittingTurn -> (ReleasingLease ->) NeedsReconcile` when a fenced CAS commit fails or is ambiguous.
    pub(super) fn on_commit_failed(&mut self, ambiguous: bool) -> Result<(), &'static str> {
        let outcome = if ambiguous {
            EffectOutcome::Ambiguous
        } else {
            EffectOutcome::Rejected
        };
        let _ = self.observe_single(Input::Resume(outcome))?;
        self.finish_aborted_lease_release()?;
        debug_assert_eq!(self.machine.state.phase, StepPhase::NeedsReconcile);
        Ok(())
    }

    /// `Finalizing -> Settled` (`SettledIdle`, `SettledInlineTools`, or `HaltedByShield`).
    pub(super) fn on_finalized_settle(&mut self) -> Result<(), &'static str> {
        let _ = self.observe_single(Input::Resume(EffectOutcome::FinalizeSettleOk(StepReceipt)))?;
        debug_assert_eq!(self.machine.state.phase, StepPhase::Settled);
        Ok(())
    }

    /// `Finalizing -> ParkedForCalls | SuspendedForAuth`.
    pub(super) fn on_finalized_park(&mut self) -> Result<(), &'static str> {
        let _ = self.observe_single(Input::Resume(EffectOutcome::FinalizeParkOk(StepReceipt)))?;
        debug_assert!(matches!(
            self.machine.state.phase,
            StepPhase::ParkedForCalls | StepPhase::SuspendedForAuth
        ));
        Ok(())
    }

    /// `Finalizing -> NeedsReconcile` when settle/park fails or is ambiguous.
    pub(super) fn on_finalize_failed(&mut self, ambiguous: bool) -> Result<(), &'static str> {
        let outcome = if ambiguous {
            EffectOutcome::Ambiguous
        } else {
            EffectOutcome::Rejected
        };
        let _ = self.observe_single(Input::Resume(outcome))?;
        debug_assert_eq!(self.machine.state.phase, StepPhase::NeedsReconcile);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rv_monitor_verifies_complete_inline_park_suspend_halt_and_interrupt_paths() {
        // 1. Complete -> SettledIdle
        let mut m = StepMonitor::begin_leased_step().unwrap();
        assert_eq!(m.phase(), StepPhase::LoadingWindow);
        m.on_window_loaded().unwrap();
        assert_eq!(m.phase(), StepPhase::ProposingLlm);
        m.on_llm_proposed_and_routed(ShieldRoute::Complete).unwrap();
        assert_eq!(m.phase(), StepPhase::CommittingTurn);
        m.on_runner_turn_committed().unwrap();
        assert_eq!(m.phase(), StepPhase::Finalizing);
        m.on_finalized_settle().unwrap();
        assert_eq!(m.phase(), StepPhase::Settled);
        assert_eq!(m.outcome(), StepOutcome::SettledIdle);

        // 2. DispatchInlineTools -> SettledInlineTools
        let mut m = StepMonitor::begin_leased_step().unwrap();
        m.on_window_loaded().unwrap();
        m.on_llm_proposed_and_routed(ShieldRoute::DispatchInlineTools)
            .unwrap();
        assert_eq!(m.phase(), StepPhase::ExecutingInlineTools);
        m.on_inline_tools_executed().unwrap();
        assert_eq!(m.phase(), StepPhase::CommittingTurn);
        m.on_inline_turn_committed().unwrap();
        assert_eq!(m.phase(), StepPhase::Finalizing);
        m.on_finalized_settle().unwrap();
        assert_eq!(m.phase(), StepPhase::Settled);
        assert_eq!(m.outcome(), StepOutcome::SettledInlineTools);

        // 3. DispatchActions -> ParkedTools
        let mut m = StepMonitor::begin_leased_step().unwrap();
        m.on_window_loaded().unwrap();
        m.on_llm_proposed_and_routed(ShieldRoute::DispatchActions)
            .unwrap();
        m.on_runner_turn_committed().unwrap();
        m.on_finalized_park().unwrap();
        assert_eq!(m.phase(), StepPhase::ParkedForCalls);
        assert_eq!(m.outcome(), StepOutcome::ParkedTools);

        // 4. Suspend -> SuspendedAuth
        let mut m = StepMonitor::begin_leased_step().unwrap();
        m.on_window_loaded().unwrap();
        m.on_llm_proposed_and_routed(ShieldRoute::Suspend).unwrap();
        m.on_runner_turn_committed().unwrap();
        m.on_finalized_park().unwrap();
        assert_eq!(m.phase(), StepPhase::SuspendedForAuth);
        assert_eq!(m.outcome(), StepOutcome::SuspendedAuth);

        // 5. Halt -> HaltedByShield
        let mut m = StepMonitor::begin_leased_step().unwrap();
        m.on_window_loaded().unwrap();
        m.on_llm_proposed_and_routed(ShieldRoute::Halt).unwrap();
        m.on_runner_turn_committed().unwrap();
        m.on_finalized_settle().unwrap();
        assert_eq!(m.phase(), StepPhase::Settled);
        assert_eq!(m.outcome(), StepOutcome::HaltedByShield);

        // 6. User Interrupt during ProposingLlm -> InterruptedByUser
        let mut m = StepMonitor::begin_leased_step().unwrap();
        m.on_window_loaded().unwrap();
        m.on_user_interrupt().unwrap();
        assert_eq!(m.phase(), StepPhase::Interrupted);
        assert_eq!(m.outcome(), StepOutcome::InterruptedByUser);
    }

    #[test]
    fn rv_monitor_rejects_stage_skip_and_handles_ambiguous_fail_closed() {
        // Cannot commit turn before loading window & evaluating shield
        let mut m = StepMonitor::begin_leased_step().unwrap();
        assert!(m.on_runner_turn_committed().is_err());
        assert!(m.on_inline_tools_executed().is_err());

        // Cannot settle inline route with runner commit outcome
        let mut m = StepMonitor::begin_leased_step().unwrap();
        m.on_window_loaded().unwrap();
        m.on_llm_proposed_and_routed(ShieldRoute::DispatchInlineTools)
            .unwrap();
        assert!(m.on_runner_turn_committed().is_err());

        // Ambiguous inline tool transitions fail-closed to NeedsReconcile
        m.on_inline_tools_failed(true).unwrap();
        assert_eq!(m.phase(), StepPhase::NeedsReconcile);
        assert_eq!(m.outcome(), StepOutcome::NeedsReconcile);
    }
}
