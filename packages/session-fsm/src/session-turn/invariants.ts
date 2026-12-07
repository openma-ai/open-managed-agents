import { FsmInvariantError, type InvariantViolation } from "../types";
import type { SessionTurnPhase, SessionTurnState } from "./state";

const ACTIVE_OP_PHASES = new Set<SessionTurnPhase>([
  "preflight",
  "calling_model",
  "dispatching_tools",
  "evaluating_outcome",
  "settling",
]);

/**
 * Executable pure invariant checker for `SessionTurnState`.
 * Enforces INV-S4 (terminated absorption + Persist-Before-Effect + fence affinity),
 * INV-S6 (bounded outcome loop), and INV-L3 (active-op progress & call-count consistency).
 */
export function checkSessionTurnInvariants(state: SessionTurnState): InvariantViolation[] {
  const violations: InvariantViolation[] = [];

  // INV-S4: Terminated absorption, idle cleanliness, Persist-Before-Effect & fence affinity
  if (state.phase === "terminated") {
    if (
      state.pendingOp !== null
      || state.pendingPersist
      || state.openWorkerCalls !== 0
      || state.openClientCalls !== 0
      || state.outcomeActive
    ) {
      violations.push({
        id: "INV-S4",
        message: "terminated turn state must clear pendingOp, pendingPersist, openCalls, and outcomeActive",
      });
    }
  }
  if (state.phase === "idle") {
    if (
      state.pendingOp !== null
      || state.pendingPersist
      || state.openWorkerCalls !== 0
      || state.openClientCalls !== 0
    ) {
      violations.push({
        id: "INV-S4",
        message: "idle turn state must have no pendingOp, pendingPersist, or open calls",
      });
    }
  }
  if (state.pendingPersist && state.pendingOp?.kind !== "persist") {
    violations.push({
      id: "INV-S4",
      message: `pendingPersist=true requires pendingOp.kind='persist' (got ${state.pendingOp?.kind ?? "null"})`,
    });
  }
  if (state.pendingOp !== null) {
    if (state.fenceGeneration < 1 || state.pendingOp.fenceGeneration !== state.fenceGeneration) {
      violations.push({
        id: "INV-S4",
        message: `pendingOp fenceGeneration (${state.pendingOp.fenceGeneration}) must equal state.fenceGeneration (${state.fenceGeneration}) >= 1`,
      });
    }
  }

  // INV-S6: Bounded outcome iterations
  if (state.maxOutcomeIterations < 1) {
    violations.push({
      id: "INV-S6",
      message: `maxOutcomeIterations must be >= 1 (got ${state.maxOutcomeIterations})`,
    });
  }
  if (state.outcomeIteration < 0 || state.outcomeIteration > state.maxOutcomeIterations) {
    violations.push({
      id: "INV-S6",
      message: `outcomeIteration (${state.outcomeIteration}) out of bounds [0, ${state.maxOutcomeIterations}]`,
    });
  }
  if (state.phase === "evaluating_outcome") {
    if (!state.outcomeActive || state.outcomeIteration >= state.maxOutcomeIterations) {
      violations.push({
        id: "INV-S6",
        message: `evaluating_outcome requires outcomeActive=true and outcomeIteration (${state.outcomeIteration}) < maxOutcomeIterations (${state.maxOutcomeIterations})`,
      });
    }
  }

  // INV-L3: Progress & open-call phase consistency
  if (state.openWorkerCalls < 0 || state.openClientCalls < 0) {
    violations.push({
      id: "INV-L3",
      message: `open call counts cannot be negative (${state.openWorkerCalls}, ${state.openClientCalls})`,
    });
  }
  if (state.phase === "awaiting_tools" && !state.pendingPersist && state.openWorkerCalls <= 0) {
    violations.push({
      id: "INV-L3",
      message: "awaiting_tools requires openWorkerCalls > 0",
    });
  }
  if (
    state.phase === "awaiting_client"
    && !state.pendingPersist
    && (state.openWorkerCalls !== 0 || state.openClientCalls <= 0)
  ) {
    violations.push({
      id: "INV-L3",
      message: "awaiting_client requires openWorkerCalls === 0 and openClientCalls > 0",
    });
  }
  if (ACTIVE_OP_PHASES.has(state.phase) && state.pendingOp === null) {
    violations.push({
      id: "INV-L3",
      message: `active phase ${state.phase} must hold a non-null pendingOp`,
    });
  }

  return violations;
}

export function assertSessionTurnInvariants(state: SessionTurnState): void {
  const violations = checkSessionTurnInvariants(state);
  if (violations.length > 0) {
    throw new FsmInvariantError(violations, `SessionTurn (${state.phase})`);
  }
}
