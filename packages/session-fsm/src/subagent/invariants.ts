import { FsmInvariantError, type InvariantViolation, type StepResult } from "../types";
import type { SubagentPoolEffect, SubagentPoolRejectionReason } from "./effect";
import type { SubagentPoolInput } from "./input";
import { activeSubagentCount, type SubagentPoolState } from "./state";

/**
 * Executable Ring-1 state invariant checker for `SubagentPoolState` (`INV-S10`, `INV-L7`).
 */
export function checkSubagentPoolInvariants(state: SubagentPoolState): InvariantViolation[] {
  const violations: InvariantViolation[] = [];

  if (!Number.isSafeInteger(state.maxConcurrent) || state.maxConcurrent < 1) {
    violations.push({
      id: "INV-S10",
      message: `maxConcurrent=${state.maxConcurrent} must be a positive integer`,
    });
  }
  if (!Number.isSafeInteger(state.pendingCreates) || state.pendingCreates < 0) {
    violations.push({
      id: "INV-S10",
      message: `pendingCreates=${state.pendingCreates} must be a non-negative integer`,
    });
  }

  const occupiedSlots = activeSubagentCount(state) + state.pendingCreates;
  if (occupiedSlots > state.maxConcurrent) {
    violations.push({
      id: "INV-S10",
      message: `occupied subagent slots ${occupiedSlots} exceeds maxConcurrent=${state.maxConcurrent}`,
    });
  }

  for (const [key, child] of state.children.entries()) {
    if (!child.threadId || key !== child.threadId) {
      violations.push({
        id: "INV-S10",
        message: `child map key "${key}" mismatches threadId "${child.threadId}"`,
      });
    }
    const expectsRunning = child.status === "running";
    if (child.activeTurn !== expectsRunning) {
      violations.push({
        id: "INV-S10",
        message: `child ${child.threadId} has activeTurn=${child.activeTurn} with status="${child.status}"`,
      });
    }
    const seenIds = new Set<string>();
    for (const msg of child.pending) {
      if (!msg.id) {
        violations.push({
          id: "INV-S10",
          message: `child ${child.threadId} has empty pending message id`,
        });
      } else if (seenIds.has(msg.id)) {
        violations.push({
          id: "INV-S10",
          message: `child ${child.threadId} has duplicate pending message id "${msg.id}"`,
        });
      } else {
        seenIds.add(msg.id);
      }
    }
    if (state.parentAborted && child.activeTurn && !child.paused) {
      violations.push({
        id: "INV-L7",
        message: `child ${child.threadId} remained active and unpaused after parentAborted=true`,
      });
    }
  }

  return violations;
}

/**
 * Executable Ring-1 transition invariant checker across pre-state, input, and `StepResult`
 * (`INV-S10`, `INV-L7`).
 */
export function checkSubagentTransitionInvariants(
  before: SubagentPoolState,
  input: SubagentPoolInput,
  result: StepResult<SubagentPoolState, SubagentPoolEffect, SubagentPoolRejectionReason>,
): InvariantViolation[] {
  const violations: InvariantViolation[] = [];

  if (!result.ok) {
    if (result.state !== before) {
      violations.push({
        id: "INV-S10",
        message: `rejected ${input.type} must return unchanged state`,
      });
    }
    return violations;
  }

  const after = result.state;
  violations.push(...checkSubagentPoolInvariants(after));

  if (input.type === "send") {
    const prev = before.children.get(input.threadId);
    if (prev?.status === "closed") {
      violations.push({
        id: "INV-S10",
        message: `send succeeded on closed subagent ${input.threadId}`,
      });
    }
  }

  if (input.type === "close") {
    const prev = before.children.get(input.threadId);
    if (
      prev?.status === "closed"
      && result.effects.some((effect) => effect.type === "emit_thread_terminated")
    ) {
      violations.push({
        id: "INV-S10",
        message: `idempotent close on already-closed subagent ${input.threadId} emitted duplicate terminated event`,
      });
    }
  }

  if (input.type === "turn_failed" && !input.aborted) {
    const prev = before.children.get(input.threadId);
    const next = after.children.get(input.threadId);
    if (next && (next.activeTurn || next.status !== "failed")) {
      violations.push({
        id: "INV-S10",
        message: `non-aborted turn_failed must leave child ${input.threadId} in failed/inactive state`,
      });
    }
    if (prev && next && next.pending.length !== prev.pending.length) {
      violations.push({
        id: "INV-S10",
        message: `turn_failed must preserve queued pending messages on ${input.threadId}`,
      });
    }
  }

  if (input.type === "restore") {
    const restored = after.children.get(input.threadId);
    if (restored?.activeTurn) {
      violations.push({
        id: "INV-S10",
        message: `restored child ${input.threadId} cannot enter activeTurn=true from facts`,
      });
    }
  }

  return violations;
}

export function assertSubagentPoolInvariants(state: SubagentPoolState, context?: string): void {
  const violations = checkSubagentPoolInvariants(state);
  if (violations.length > 0) {
    throw new FsmInvariantError(violations, context);
  }
}
