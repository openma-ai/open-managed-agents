/**
 * Ring-1 EvalTrial FSM state, concurrency scheduler, and task/run aggregation (`INV-S11`, `INV-L8`).
 * Zero external dependencies, zero I/O, zero clocks, zero ambient types.
 */

export type EvalRunStatus = "pending" | "running" | "completed" | "failed" | "cancelled";
export type EvalTrialKind = "messages" | "harbor";
export type EvalTrialMode = "agent" | "oracle";
export type EvalTrialPhase = "provisioning" | "agent" | "verifying" | "done";

export const DEFAULT_EVAL_MAX_ATTEMPTS = 5;
export const DEFAULT_EVAL_MAX_FINALIZE_RETRIES = 3;
export const DEFAULT_EVAL_INTERRUPT_GRACE_MS = 180_000;
export const DEFAULT_EVAL_PROVISION_TIMEOUT_MS = 15 * 60_000;
export const DEFAULT_EVAL_CONCURRENCY = 4;

export interface EvalTrialFsmState {
  readonly kind: EvalTrialKind;
  readonly mode: EvalTrialMode;
  readonly status: EvalRunStatus;
  readonly phase?: EvalTrialPhase;
  readonly sessionId?: string;
  readonly startedAtMs?: number;
  readonly endedAtMs?: number;
  readonly agentStartedAtMs?: number;
  readonly interruptedAtMs?: number;
  readonly verifyStartedAtMs?: number;
  readonly currentMessageIndex: number;
  readonly totalMessages: number;
  readonly messageEventId?: string;
  readonly agentTimedOut: boolean;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly finalizeRetryCount: number;
  readonly maxFinalizeRetries: number;
  readonly reward?: number;
  readonly error?: string;
}

export interface EvalTrialSlotRef {
  readonly taskIndex: number;
  readonly trialIndex: number;
}

export interface EvalTaskSummary {
  readonly status: EvalRunStatus;
  readonly trialTotal: number;
  readonly trialPassCount: number;
  readonly meanReward?: number;
  readonly error?: string;
}

export interface EvalRunSummary {
  readonly completedCount: number;
  readonly failedCount: number;
  readonly score?: number;
  readonly terminalStatus: "completed" | "failed" | null;
}

export function isEvalTerminalStatus(status: EvalRunStatus): boolean {
  return status === "completed" || status === "failed" || status === "cancelled";
}

export function initialEvalTrialFsmState(options: {
  readonly kind: EvalTrialKind;
  readonly mode?: EvalTrialMode;
  readonly totalMessages?: number;
  readonly maxAttempts?: number;
  readonly maxFinalizeRetries?: number;
}): EvalTrialFsmState {
  const mode = options.mode ?? "agent";
  const totalMessages = options.kind === "messages"
    ? Math.max(1, options.totalMessages ?? 1)
    : 1;
  return {
    kind: options.kind,
    mode,
    status: "pending",
    currentMessageIndex: 0,
    totalMessages,
    agentTimedOut: false,
    attempts: 0,
    maxAttempts: Math.max(1, options.maxAttempts ?? DEFAULT_EVAL_MAX_ATTEMPTS),
    finalizeRetryCount: 0,
    maxFinalizeRetries: Math.max(1, options.maxFinalizeRetries ?? DEFAULT_EVAL_MAX_FINALIZE_RETRIES),
  };
}

/**
 * Trial-index-major concurrency slot selector (`INV-S11`, `INV-L8`):
 * fills free slots with every task's `i`-th trial before any task's `(i+1)`-th trial,
 * stopping once total `running` + selected slots reaches `concurrencyLimit`.
 */
export function selectNextEvalTrialSlots(
  tasks: ReadonlyArray<{ readonly trials: ReadonlyArray<{ readonly status: EvalRunStatus }> }>,
  concurrencyLimit: number | undefined,
  skipKeys?: ReadonlySet<string>,
): EvalTrialSlotRef[] {
  let active = 0;
  let maxTrials = 0;
  for (const task of tasks) {
    if (task.trials.length > maxTrials) maxTrials = task.trials.length;
    for (const trial of task.trials) {
      if (trial.status === "running") active += 1;
    }
  }

  const limit = concurrencyLimit === undefined ? Number.MAX_SAFE_INTEGER : Math.max(0, concurrencyLimit);
  if (active >= limit) return [];

  const selected: EvalTrialSlotRef[] = [];
  for (let trialIndex = 0; trialIndex < maxTrials && active + selected.length < limit; trialIndex++) {
    for (let taskIndex = 0; taskIndex < tasks.length; taskIndex++) {
      if (active + selected.length >= limit) break;
      const trial = tasks[taskIndex]!.trials[trialIndex];
      if (!trial || trial.status !== "pending") continue;
      if (skipKeys?.has(`${taskIndex}:${trialIndex}`)) continue;
      selected.push({ taskIndex, trialIndex });
    }
  }
  return selected;
}

/** Task-level aggregation preserving `messages` vs `harbor` scoring semantics. */
export function summarizeEvalTask(
  kind: EvalTrialKind,
  trials: ReadonlyArray<{
    readonly status: EvalRunStatus;
    readonly reward?: number;
    readonly error?: string;
  }>,
): EvalTaskSummary {
  const trialTotal = trials.length;

  if (kind === "harbor") {
    const finished = trials.filter((t) => isEvalTerminalStatus(t.status));
    const graded = trials.filter((t) => t.status === "completed");
    const trialPassCount = graded.filter((t) => (t.reward ?? 0) >= 1).length;
    const meanReward = finished.length > 0
      ? finished.reduce((sum, t) => sum + (t.status === "completed" ? (t.reward ?? 0) : 0), 0) / finished.length
      : undefined;

    if (finished.length < trialTotal) {
      return {
        status: trials.some((t) => t.status !== "pending") ? "running" : "pending",
        trialTotal,
        trialPassCount,
        ...(meanReward !== undefined ? { meanReward } : {}),
      };
    }

    if (graded.length > 0) {
      return {
        status: "completed",
        trialTotal,
        trialPassCount,
        ...(meanReward !== undefined ? { meanReward } : {}),
      };
    }

    const firstError = trials.find((t) => t.error !== undefined)?.error;
    return {
      status: "failed",
      trialTotal,
      trialPassCount,
      ...(meanReward !== undefined ? { meanReward } : {}),
      ...(firstError !== undefined ? { error: firstError } : {}),
    };
  }

  const completed = trials.filter((t) => t.status === "completed").length;
  const failed = trials.filter((t) => t.status === "failed" || t.status === "cancelled").length;
  const trialPassCount = trials.filter((t) => t.status === "completed" && (t.reward ?? 0) >= 1).length;
  const rewards = trials
    .filter((t) => t.status === "completed" && typeof t.reward === "number")
    .map((t) => t.reward!);
  const meanReward = rewards.length > 0
    ? rewards.reduce((a, b) => a + b, 0) / rewards.length
    : undefined;

  if (completed + failed === trialTotal) {
    if (completed === trialTotal) {
      return {
        status: "completed",
        trialTotal,
        trialPassCount,
        ...(meanReward !== undefined ? { meanReward } : {}),
      };
    }
    const firstError = trials.find((t) => t.error !== undefined)?.error;
    return {
      status: "failed",
      trialTotal,
      trialPassCount,
      ...(meanReward !== undefined ? { meanReward } : {}),
      ...(firstError !== undefined ? { error: firstError } : {}),
    };
  }

  return {
    status: trials.some((t) => t.status !== "pending") ? "running" : "pending",
    trialTotal,
    trialPassCount,
    ...(meanReward !== undefined ? { meanReward } : {}),
  };
}

/** Run-level aggregation across tasks. */
export function summarizeEvalRun(
  tasks: ReadonlyArray<{ readonly status: EvalRunStatus; readonly meanReward?: number }>,
  taskCount: number,
): EvalRunSummary {
  const completedCount = tasks.filter((t) => t.status === "completed").length;
  const failedCount = tasks.filter((t) => t.status === "failed").length;
  const scored = tasks.filter((t) => typeof t.meanReward === "number");
  const score = scored.length > 0
    ? scored.reduce((sum, t) => sum + t.meanReward!, 0) / scored.length
    : undefined;
  const terminalStatus = completedCount + failedCount === taskCount
    ? (failedCount > 0 && completedCount === 0 ? "failed" : "completed")
    : null;
  return {
    completedCount,
    failedCount,
    ...(score !== undefined ? { score } : {}),
    terminalStatus,
  };
}

/** Canonical discrete state hash for bounded BFS exploration (omits clock timestamps). */
export function hashEvalTrialDiscreteState(state: EvalTrialFsmState): string {
  return [
    state.kind,
    state.mode,
    state.status,
    state.phase ?? "-",
    state.sessionId ? "s1" : "s0",
    `${state.currentMessageIndex}/${state.totalMessages}`,
    state.messageEventId ? "m1" : "m0",
    state.agentTimedOut ? "to1" : "to0",
    state.interruptedAtMs !== undefined ? "int1" : "int0",
    `a=${state.attempts}/${state.maxAttempts}`,
    `f=${state.finalizeRetryCount}/${state.maxFinalizeRetries}`,
    state.reward !== undefined ? "r1" : "r0",
  ].join("|");
}
