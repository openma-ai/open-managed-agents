import { FsmInvariantError, type InvariantViolation } from "../types";
import type { SessionProjectionFsmState, SessionProjectionState } from "./state";
import { decideSessionStep } from "./transition";

/**
 * Executable pure invariant checker for `SessionProjectionState`.
 * Reused across bounded BFS exploration, DST, InMemory store, and SQL stores.
 */
export function checkSessionProjectionInvariants(state: SessionProjectionState): InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  const { thread, openCalls } = state;

  // INV-S1: Sequence monotonicity bounds
  if (thread.appliedSeq < 0) {
    violations.push({ id: "INV-S1", message: `appliedSeq must be >= 0 (got ${thread.appliedSeq})` });
  }
  if (thread.lastCompactedSeq < 0 || thread.lastCompactedSeq > thread.appliedSeq) {
    violations.push({
      id: "INV-S1",
      message: `lastCompactedSeq (${thread.lastCompactedSeq}) exceeds [0, appliedSeq=${thread.appliedSeq}]`,
    });
  }
  if (thread.lastStatusSeq < 0 || thread.lastStatusSeq > thread.appliedSeq) {
    violations.push({
      id: "INV-S1",
      message: `lastStatusSeq (${thread.lastStatusSeq}) exceeds [0, appliedSeq=${thread.appliedSeq}]`,
    });
  }
  if (
    thread.interruptRequestedSeq !== null
    && (thread.interruptRequestedSeq < 0 || thread.interruptRequestedSeq > thread.appliedSeq)
  ) {
    violations.push({
      id: "INV-S1",
      message: `interruptRequestedSeq (${thread.interruptRequestedSeq}) exceeds [0, appliedSeq=${thread.appliedSeq}]`,
    });
  }

  // INV-S2: Exact open-call counters & phase alignment
  let expectedWorker = 0;
  let expectedClient = 0;
  let expectedUnknown = 0;
  for (const call of openCalls.values()) {
    if (call.state === "unknown_outcome") expectedUnknown += 1;
    if (call.hasUserToolResult) continue;
    if (call.callKind === "custom") {
      expectedClient += 1;
    } else if (call.callKind === "tool" || call.callKind === "mcp") {
      if (call.requiresApproval || call.lane === "confirm" || call.lane === "client") {
        expectedClient += 1;
      } else {
        expectedWorker += 1;
      }
    } else if (call.callKind === "host_orch") {
      if (call.requiresApproval || call.lane === "confirm" || call.lane === "client") {
        expectedClient += 1;
      }
    }
  }
  if (
    thread.openWorkerCount !== expectedWorker
    || thread.openClientCount !== expectedClient
    || thread.openUnknownCount !== expectedUnknown
  ) {
    violations.push({
      id: "INV-S2",
      message: `open counts (${thread.openWorkerCount},${thread.openClientCount},${thread.openUnknownCount}) != actual (${expectedWorker},${expectedClient},${expectedUnknown})`,
    });
  }
  if (thread.phase !== "terminated") {
    if (thread.openWorkerCount > 0 && thread.phase !== "parked_worker") {
      violations.push({
        id: "INV-S2",
        message: `openWorkerCount=${thread.openWorkerCount} requires phase=parked_worker (got ${thread.phase})`,
      });
    }
    if (thread.phase === "parked_worker" && thread.openWorkerCount === 0) {
      violations.push({
        id: "INV-S2",
        message: "phase=parked_worker requires openWorkerCount > 0",
      });
    }
    if (thread.openWorkerCount === 0 && thread.openClientCount > 0 && thread.phase !== "requires_action") {
      violations.push({
        id: "INV-S2",
        message: `openClientCount=${thread.openClientCount} with 0 workers requires phase=requires_action (got ${thread.phase})`,
      });
    }
    if (thread.phase === "requires_action" && thread.readyKind !== "none") {
      violations.push({
        id: "INV-S2",
        message: `phase=requires_action cannot have readyKind=${thread.readyKind}`,
      });
    }
  }

  // INV-S4: Terminated absorbing state
  if (thread.phase === "terminated") {
    if (thread.readyKind !== "none" || thread.readyAtMs !== null) {
      violations.push({
        id: "INV-S4",
        message: `terminated thread must have readyKind=none & readyAtMs=null (got ${thread.readyKind}, ${String(thread.readyAtMs)})`,
      });
    }
    if (openCalls.size > 0 || thread.openWorkerCount > 0 || thread.openClientCount > 0 || thread.openUnknownCount > 0) {
      violations.push({
        id: "INV-S4",
        message: `terminated thread must have zero openCalls (got ${openCalls.size})`,
      });
    }
    if (thread.activeOutcomeId !== null) {
      violations.push({
        id: "INV-S4",
        message: `terminated thread must clear activeOutcomeId (got ${thread.activeOutcomeId})`,
      });
    }
  }

  // INV-L2: Ready-work liveness consistency
  if (thread.readyKind !== "none") {
    if (thread.phase === "terminated") {
      violations.push({
        id: "INV-L2",
        message: `terminated thread cannot expose readyKind=${thread.readyKind}`,
      });
    }
    if (thread.openWorkerCount > 0 || thread.openClientCount > 0) {
      violations.push({
        id: "INV-L2",
        message: `readyKind=${thread.readyKind} violates parked open calls (${thread.openWorkerCount} worker, ${thread.openClientCount} client)`,
      });
    }
    if (thread.readyKind === "outcome" && thread.activeOutcomeId === null) {
      violations.push({
        id: "INV-L2",
        message: "readyKind=outcome requires non-null activeOutcomeId",
      });
    }
    const decision = decideSessionStep(state);
    if (decision.type === "idle" || decision.type === "terminated") {
      violations.push({
        id: "INV-L2",
        message: `readyKind=${thread.readyKind} produced terminal/idle decision ${decision.type}`,
      });
    }
  }

  return violations;
}

/**
 * Executable invariant checker for lease-integrated `SessionProjectionFsmState`.
 * Adds INV-S3 single-active-fence checks over `checkSessionProjectionInvariants`.
 */
export function checkSessionProjectionFsmInvariants(fsm: SessionProjectionFsmState): InvariantViolation[] {
  const violations = checkSessionProjectionInvariants(fsm.projection);

  // INV-S3: Monotonic claim generation & active claim integrity
  if (!Number.isInteger(fsm.claimGeneration) || fsm.claimGeneration < 0) {
    violations.push({
      id: "INV-S3",
      message: `claimGeneration must be a non-negative integer (got ${fsm.claimGeneration})`,
    });
  }
  if (fsm.claim !== null) {
    if (fsm.claimGeneration < 1 || fsm.claim.generation !== fsm.claimGeneration) {
      violations.push({
        id: "INV-S3",
        message: `active claim generation (${fsm.claim.generation}) must equal claimGeneration (${fsm.claimGeneration}) >= 1`,
      });
    }
    if (fsm.claim.ownerId.length === 0 || fsm.claim.attemptId.length === 0) {
      violations.push({
        id: "INV-S3",
        message: "active claim requires non-empty ownerId and attemptId",
      });
    }
  }

  return violations;
}

export function assertSessionProjectionInvariants(state: SessionProjectionState): void {
  const violations = checkSessionProjectionInvariants(state);
  if (violations.length > 0) {
    throw new FsmInvariantError(violations, `SessionProjection (${state.thread.workspaceId}/${state.thread.sessionId}/${state.thread.threadId})`);
  }
}
