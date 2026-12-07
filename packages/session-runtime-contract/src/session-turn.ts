/**
 * Ring 2: Pure SessionTurn FSM Re-Exports (FVDD Wave 4).
 *
 * Pure Ring-1 state types, transition reducer (`stepSessionTurn`), and
 * executable invariant checks (`checkSessionTurnInvariants`,
 * `assertSessionTurnInvariants`) live in `@open-managed-agents/session-fsm/session-turn`.
 * This module re-exports them untouched for Ring-3 drivers and host runtimes.
 */

export {
  FsmInvariantError,
  type InvariantId,
  type InvariantViolation,
  type StepResult,
} from "@open-managed-agents/session-fsm/types";
export {
  assertSessionTurnInvariants,
  checkSessionTurnInvariants,
  hashSessionTurnState,
  initialSessionTurnState,
  stepSessionTurn,
} from "@open-managed-agents/session-fsm/session-turn";
export type {
  PendingTurnOp,
  PendingTurnOpKind,
  PersistFollowupPhase,
  SessionTurnEffect,
  SessionTurnInput,
  SessionTurnPhase,
  SessionTurnRejectionReason,
  SessionTurnState,
} from "@open-managed-agents/session-fsm/session-turn";
