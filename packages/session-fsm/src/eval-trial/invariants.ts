import { FsmInvariantError, type InvariantViolation, type StepResult } from "../types";
import type { EvalTrialEffect, EvalTrialRejectionReason } from "./effect";
import type { EvalTrialInput } from "./input";
import {
  isEvalTerminalStatus,
  type EvalRunStatus,
  type EvalTrialFsmState,
  type EvalTrialSlotRef,
} from "./state";

/**
 * Executable Ring-1 state invariant checker for `EvalTrialFsmState` (`INV-S11`, `INV-L8`).
 */
export function checkEvalTrialInvariants(state: EvalTrialFsmState): InvariantViolation[] {
  const violations: InvariantViolation[] = [];

  if (!Number.isSafeInteger(state.maxAttempts) || state.maxAttempts < 1) {
    violations.push({
      id: "INV-S11",
      message: `maxAttempts=${state.maxAttempts} must be >= 1`,
    });
  }
  if (!Number.isSafeInteger(state.maxFinalizeRetries) || state.maxFinalizeRetries < 1) {
    violations.push({
      id: "INV-S11",
      message: `maxFinalizeRetries=${state.maxFinalizeRetries} must be >= 1`,
    });
  }
  if (!Number.isSafeInteger(state.attempts) || state.attempts < 0) {
    violations.push({
      id: "INV-S11",
      message: `attempts=${state.attempts} must be >= 0`,
    });
  }
  if (!Number.isSafeInteger(state.finalizeRetryCount) || state.finalizeRetryCount < 0) {
    violations.push({
      id: "INV-S11",
      message: `finalizeRetryCount=${state.finalizeRetryCount} must be >= 0`,
    });
  }
  if (!Number.isSafeInteger(state.totalMessages) || state.totalMessages < 1) {
    violations.push({
      id: "INV-S11",
      message: `totalMessages=${state.totalMessages} must be >= 1`,
    });
  }
  if (!Number.isSafeInteger(state.currentMessageIndex) || state.currentMessageIndex < 0) {
    violations.push({
      id: "INV-S11",
      message: `currentMessageIndex=${state.currentMessageIndex} must be >= 0`,
    });
  }

  if (state.status === "pending") {
    if (
      state.phase !== undefined
      || state.sessionId !== undefined
      || state.endedAtMs !== undefined
    ) {
      violations.push({
        id: "INV-S11",
        message: `pending trial must not carry phase, sessionId, or endedAtMs`,
      });
    }
  } else if (state.status === "running") {
    if (
      state.phase !== "provisioning"
      && state.phase !== "agent"
      && state.phase !== "verifying"
    ) {
      violations.push({
        id: "INV-S11",
        message: `running trial has invalid phase="${String(state.phase)}"`,
      });
    }
    if (!state.sessionId) {
      violations.push({
        id: "INV-S11",
        message: `running trial requires non-empty sessionId`,
      });
    }
    if (state.endedAtMs !== undefined) {
      violations.push({
        id: "INV-S11",
        message: `running trial must not carry endedAtMs`,
      });
    }
    if (state.attempts >= state.maxAttempts) {
      violations.push({
        id: "INV-L8",
        message: `running trial attempts=${state.attempts} reached maxAttempts=${state.maxAttempts} without failing`,
      });
    }
    if (state.finalizeRetryCount >= state.maxFinalizeRetries) {
      violations.push({
        id: "INV-L8",
        message: `running trial finalizeRetryCount=${state.finalizeRetryCount} reached maxFinalizeRetries=${state.maxFinalizeRetries} without failing`,
      });
    }
    if (state.kind === "messages") {
      if (state.phase === "verifying") {
        violations.push({
          id: "INV-S11",
          message: `messages trial cannot enter verifying phase`,
        });
      }
      if (state.currentMessageIndex >= state.totalMessages) {
        violations.push({
          id: "INV-S11",
          message: `messages trial currentMessageIndex=${state.currentMessageIndex} exceeds totalMessages=${state.totalMessages}`,
        });
      }
      if (state.phase === "agent" && !state.messageEventId) {
        violations.push({
          id: "INV-S11",
          message: `messages trial in agent phase requires messageEventId`,
        });
      }
    } else if (state.mode === "agent" && state.phase === "agent" && !state.messageEventId) {
      violations.push({
        id: "INV-S11",
        message: `harbor agent trial in agent phase requires messageEventId`,
      });
    }
  } else {
    if (state.phase !== "done") {
      violations.push({
        id: "INV-S11",
        message: `terminal trial (${state.status}) must have phase="done" (got ${String(state.phase)})`,
      });
    }
    if (typeof state.endedAtMs !== "number" || !Number.isFinite(state.endedAtMs)) {
      violations.push({
        id: "INV-S11",
        message: `terminal trial (${state.status}) requires finite endedAtMs`,
      });
    }
    if (state.status === "completed") {
      if (typeof state.reward !== "number" || !Number.isFinite(state.reward)) {
        violations.push({
          id: "INV-S11",
          message: `completed trial requires finite reward`,
        });
      }
    }
  }

  return violations;
}

/**
 * Executable Ring-1 transition invariant checker across pre-state, input, and `StepResult`
 * (`INV-S11`, `INV-L8`).
 */
export function checkEvalTrialTransitionInvariants(
  before: EvalTrialFsmState,
  input: EvalTrialInput,
  result: StepResult<EvalTrialFsmState, EvalTrialEffect, EvalTrialRejectionReason>,
): InvariantViolation[] {
  const violations: InvariantViolation[] = [];

  if (!result.ok) {
    if (result.state !== before) {
      violations.push({
        id: "INV-S11",
        message: `rejected ${input.type} must return unchanged state`,
      });
    }
    return violations;
  }

  if (isEvalTerminalStatus(before.status)) {
    violations.push({
      id: "INV-S11",
      message: `terminal trial (${before.status}) accepted ${input.type}`,
    });
  }

  violations.push(...checkEvalTrialInvariants(result.state));
  return violations;
}

/**
 * Verifies trial-index-major concurrency scheduling (`INV-S11` cap + order, `INV-L8` no starvation).
 */
export function checkEvalTrialScheduleInvariants(
  tasks: ReadonlyArray<{ readonly trials: ReadonlyArray<{ readonly status: EvalRunStatus }> }>,
  concurrencyLimit: number | undefined,
  selected: readonly EvalTrialSlotRef[],
  skipKeys?: ReadonlySet<string>,
): InvariantViolation[] {
  const violations: InvariantViolation[] = [];

  let active = 0;
  let maxTrials = 0;
  for (const task of tasks) {
    if (task.trials.length > maxTrials) maxTrials = task.trials.length;
    for (const trial of task.trials) {
      if (trial.status === "running") active += 1;
    }
  }

  if (
    concurrencyLimit !== undefined
    && selected.length > 0
    && active + selected.length > Math.max(0, concurrencyLimit)
  ) {
    violations.push({
      id: "INV-S11",
      message: `scheduled active(${active}) + selected(${selected.length}) exceeds concurrencyLimit(${concurrencyLimit})`,
    });
  }

  const seen = new Set<string>();
  let prevTuple: [number, number] | null = null;
  for (const slot of selected) {
    const key = `${slot.taskIndex}:${slot.trialIndex}`;
    if (seen.has(key)) {
      violations.push({ id: "INV-S11", message: `duplicate scheduled slot ${key}` });
      continue;
    }
    seen.add(key);

    if (skipKeys?.has(key)) {
      violations.push({ id: "INV-S11", message: `scheduled skipped slot ${key}` });
    }
    const trial = tasks[slot.taskIndex]?.trials[slot.trialIndex];
    if (!trial || trial.status !== "pending") {
      violations.push({
        id: "INV-S11",
        message: `scheduled non-pending slot ${key} (${trial?.status ?? "missing"})`,
      });
    }
    if (
      prevTuple !== null
      && (slot.trialIndex < prevTuple[0]
        || (slot.trialIndex === prevTuple[0] && slot.taskIndex <= prevTuple[1]))
    ) {
      violations.push({
        id: "INV-S11",
        message: `slot (${slot.taskIndex},${slot.trialIndex}) violated trial-index-major order after (${prevTuple[1]},${prevTuple[0]})`,
      });
    }
    prevTuple = [slot.trialIndex, slot.taskIndex];
  }

  // Starvation check: if remaining capacity existed, no eligible pending slot before the end was skipped.
  const limit = concurrencyLimit === undefined ? Number.MAX_SAFE_INTEGER : Math.max(0, concurrencyLimit);
  if (active + selected.length < limit) {
    for (let trialIndex = 0; trialIndex < maxTrials; trialIndex++) {
      for (let taskIndex = 0; taskIndex < tasks.length; taskIndex++) {
        const key = `${taskIndex}:${trialIndex}`;
        const trial = tasks[taskIndex]!.trials[trialIndex];
        if (trial?.status === "pending" && !skipKeys?.has(key) && !seen.has(key)) {
          violations.push({
            id: "INV-L8",
            message: `eligible pending slot ${key} was starved despite free concurrency capacity`,
          });
        }
      }
    }
  }

  return violations;
}

export function assertEvalTrialInvariants(state: EvalTrialFsmState, context?: string): void {
  const violations = checkEvalTrialInvariants(state);
  if (violations.length > 0) {
    throw new FsmInvariantError(violations, context);
  }
}
