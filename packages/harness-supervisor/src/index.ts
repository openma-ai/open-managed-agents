import type {
  HarnessSupervisorCommand,
  HarnessSupervisorEvent,
  RuntimeResourceScope,
  AbsoluteWorkspacePath,
} from "@open-managed-agents/runtime-resource-contract";

import {
  initialSupervisorState,
  shouldStopSupervisorOnClose,
  transitionSupervisor,
  type SupervisorFsmEffect,
  type SupervisorFsmEvent,
  type SupervisorFsmState,
  type SupervisorStopReason,
} from "./fsm";

export interface HarnessSupervisorRun {
  completed: Promise<{ exitCode: number }>;
  drain(): Promise<void>;
  stop(reason: "aborted" | "failed"): Promise<void>;
}

export interface HarnessSupervisorHarness {
  start(input: {
    scope: RuntimeResourceScope;
    harness: { id: string; version: string };
    workspacePath: AbsoluteWorkspacePath;
    outputPath: "/mnt/session/outputs" | null;
    checkpoint(input: { sessionId: string; turnId?: string }): Promise<void>;
    signal: AbortSignal;
  }): Promise<HarnessSupervisorRun>;
}

export interface HarnessSupervisorScheduler {
  sleep(milliseconds: number, signal: AbortSignal): Promise<void>;
}

export interface HarnessSupervisorOptions {
  heartbeatIntervalMs: number;
  resolveHarness(
    harness: { id: string; version: string },
  ): Promise<HarnessSupervisorHarness | null>;
  emit(event: HarnessSupervisorEvent): Promise<unknown>;
  scheduler?: HarnessSupervisorScheduler;
}

export interface HarnessSupervisor {
  dispatch(command: HarnessSupervisorCommand): Promise<void>;
  waitForCompletion(): Promise<void>;
  close(): Promise<void>;
}

interface CompletionDeferred {
  readonly promise: Promise<void>;
  resolve(): void;
  reject(error: Error): void;
}

interface CheckpointWaiter {
  readonly id: string;
  resolve(): void;
  reject(error: Error): void;
}

const defaultScheduler: HarnessSupervisorScheduler = {
  sleep(milliseconds, signal) {
    signal.throwIfAborted();
    return new Promise<void>((resolve, reject) => {
      let timeout: ReturnType<typeof setTimeout>;
      const onAbort = () => {
        clearTimeout(timeout);
        reject(signal.reason);
      };
      timeout = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, milliseconds);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  },
};

function createCompletionDeferred(): CompletionDeferred {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  void promise.catch(ignoreError);
  return { promise, resolve, reject };
}

export function createHarnessSupervisor(
  options: HarnessSupervisorOptions,
): HarnessSupervisor {
  if (
    !Number.isSafeInteger(options.heartbeatIntervalMs) ||
    options.heartbeatIntervalMs <= 0
  ) {
    throw new Error("heartbeatIntervalMs must be a positive integer");
  }

  const scheduler = options.scheduler ?? defaultScheduler;
  const controller = new AbortController();
  let fsmState: SupervisorFsmState = initialSupervisorState();
  let run: HarnessSupervisorRun | null = null;
  let completion: CompletionDeferred | null = null;
  let heartbeat: Promise<void> | null = null;
  let activeDrain: Promise<void> | null = null;
  let activeStop: Promise<void> | null = null;
  let eventQueue = Promise.resolve();
  let pendingCheckpointWaiter: CheckpointWaiter | null = null;

  const awaitBackgroundCleanup = async (): Promise<void> => {
    await heartbeat?.catch(ignoreError);
    await eventQueue;
  };

  const emit = (event: HarnessSupervisorEvent): Promise<void> => {
    const queued = eventQueue.then(async () => {
      await options.emit(event);
    });
    eventQueue = queued.catch(ignoreError);
    return queued;
  };

  const applyImmediateEffects = (
    effects: readonly SupervisorFsmEffect[],
    errorOverride?: Error,
  ): void => {
    for (const effect of effects) {
      if (effect.type === "abort") {
        controller.abort(errorOverride ?? new Error(effect.message));
      } else if (effect.type === "resolve_checkpoint") {
        const waiter = pendingCheckpointWaiter!;
        pendingCheckpointWaiter = null;
        waiter.resolve();
      } else if (effect.type === "reject_checkpoint") {
        const waiter = pendingCheckpointWaiter!;
        pendingCheckpointWaiter = null;
        waiter.reject(errorOverride ?? new Error(effect.message));
      }
    }
  };

  const emitEffects = async (
    effects: readonly SupervisorFsmEffect[],
  ): Promise<void> => {
    for (const effect of effects) {
      if (effect.type === "emit") {
        await emit(effect.event);
      }
    }
  };

  const settleCompletionEffects = (
    effects: readonly SupervisorFsmEffect[],
    errorOverride?: Error,
  ): void => {
    for (const effect of effects) {
      if (effect.type === "resolve_completion") {
        completion!.resolve();
      } else if (effect.type === "reject_completion") {
        completion!.reject(errorOverride ?? new Error(effect.message));
      }
    }
  };

  const applyRunOutcome = async (
    event: Extract<SupervisorFsmEvent, { type: "run_completed" | "run_failed" }>,
    errorOverride?: Error,
  ): Promise<void> => {
    const step = transitionSupervisor(fsmState, event);
    fsmState = step.state;
    applyImmediateEffects(step.effects, errorOverride);
    try {
      await emitEffects(step.effects);
      settleCompletionEffects(step.effects, errorOverride);
    } catch (emitError) {
      completion!.reject(errorOverride ?? normalizeError(emitError));
    }
  };

  const checkpoint = async (input: {
    sessionId: string;
    turnId?: string;
  }): Promise<void> => {
    // A host request is only a hint. The harness invokes this callback when
    // its own turn reaches a safe boundary; never force a mid-turn capture.
    const step = transitionSupervisor(fsmState, {
      type: "checkpoint_begin",
      sessionId: input.sessionId,
      ...(input.turnId === undefined ? {} : { turnId: input.turnId }),
    });
    if (!step.ok) {
      throw new Error(step.error);
    }
    fsmState = step.state;
    const emitEffect = step.effects[0] as Extract<
      SupervisorFsmEffect,
      { type: "emit" }
    >;
    const checkpointEvent = emitEffect.event as Extract<
      HarnessSupervisorEvent,
      { type: "checkpoint" }
    >;
    const id = checkpointEvent.checkpointId;

    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const committed = new Promise<void>((resolvePromise, rejectPromise) => {
      resolve = resolvePromise;
      reject = rejectPromise;
    });
    void committed.catch(ignoreError);
    pendingCheckpointWaiter = { id, resolve, reject };

    try {
      await emit(checkpointEvent);
    } catch (error) {
      const failedStep = transitionSupervisor(fsmState, {
        type: "checkpoint_emit_failed",
        checkpointId: id,
      });
      fsmState = failedStep.state;
      if (pendingCheckpointWaiter?.id === id) {
        pendingCheckpointWaiter = null;
      }
      throw error;
    }

    await committed;
  };

  const startHeartbeat = (): Promise<void> => {
    let sequence = 0;
    return (async () => {
      while (fsmState.phase === "running") {
        try {
          await scheduler.sleep(options.heartbeatIntervalMs, controller.signal);
        } catch (error) {
          if (controller.signal.aborted) return;
          throw error;
        }
        sequence += 1;
        const step = transitionSupervisor(fsmState, {
          type: "heartbeat_tick",
          sequence,
        });
        fsmState = step.state;
        await emitEffects(step.effects);
      }
    })();
  };

  const start = async (
    command: Extract<HarnessSupervisorCommand, { type: "start" }>,
  ): Promise<void> => {
    const beginStep = transitionSupervisor(fsmState, { type: "start_begin" });
    if (!beginStep.ok) {
      throw new Error(beginStep.error);
    }
    fsmState = beginStep.state;

    let startedRun: HarnessSupervisorRun;
    try {
      const harness = await options.resolveHarness(command.harness);
      if (harness === null) {
        throw new Error(
          `Harness ${command.harness.id}@${command.harness.version} is not registered`,
        );
      }
      startedRun = await harness.start({
        scope: command.scope,
        harness: command.harness,
        workspacePath: command.workspacePath,
        outputPath: command.outputPath,
        checkpoint,
        signal: controller.signal,
      });
    } catch (error) {
      const normalized = normalizeError(error);
      const failedStep = transitionSupervisor(fsmState, {
        type: "start_failed",
        errorMessage: normalized.message,
      });
      fsmState = failedStep.state;
      applyImmediateEffects(failedStep.effects, normalized);
      await emitEffects(failedStep.effects);
      throw normalized;
    }

    void startedRun.completed.catch(ignoreError);

    const startedStep = transitionSupervisor(fsmState, {
      type: "start_succeeded",
    });
    fsmState = startedStep.state;
    for (const effect of startedStep.effects) {
      if (effect.type === "stop_late_run") {
        await startedRun.stop(effect.reason).catch(ignoreError);
        throw new Error(`Harness stopped: ${effect.reason}`);
      }
    }

    run = startedRun;
    completion = createCompletionDeferred();

    try {
      await emitEffects(startedStep.effects);
    } catch (error) {
      const normalized = normalizeError(error);
      const failedStep = transitionSupervisor(fsmState, {
        type: "run_failed",
        errorMessage: normalized.message,
      });
      fsmState = failedStep.state;
      applyImmediateEffects(failedStep.effects, normalized);
      try {
        await emitEffects(failedStep.effects);
      } finally {
        settleCompletionEffects(failedStep.effects, normalized);
      }
      throw normalized;
    }

    if (fsmState.phase !== "running") {
      return;
    }

    heartbeat = startHeartbeat();
    void heartbeat.catch(ignoreError);

    void startedRun.completed.then(
      (result) =>
        applyRunOutcome({
          type: "run_completed",
          exitCode: result.exitCode,
        }),
      (error) => {
        const normalized = normalizeError(error);
        return applyRunOutcome(
          { type: "run_failed", errorMessage: normalized.message },
          normalized,
        );
      },
    );
  };

  const drain = async (): Promise<void> => {
    while (true) {
      const step = transitionSupervisor(fsmState, { type: "drain_begin" });
      if (!step.ok) {
        throw new Error(step.error);
      }
      fsmState = step.state;
      const action = step.effects[0];
      if (action === undefined) {
        return;
      }
      if (action.type === "await_completion") {
        await completion!.promise;
        continue;
      }
      if (action.type === "await_active_drain") {
        await activeDrain;
        return;
      }
      const currentDrain = (async () => {
        try {
          await run!.drain();
        } catch (error) {
          const normalized = normalizeError(error);
          const failedStep = transitionSupervisor(fsmState, {
            type: "drain_failed",
            errorMessage: normalized.message,
          });
          if (!failedStep.ok) {
            throw new Error(failedStep.error);
          }
          fsmState = failedStep.state;
          applyImmediateEffects(failedStep.effects, normalized);
          await emitEffects(failedStep.effects);
          throw normalized;
        }
        const doneStep = transitionSupervisor(fsmState, {
          type: "drain_succeeded",
        });
        if (!doneStep.ok) {
          throw new Error(doneStep.error);
        }
        fsmState = doneStep.state;
        await emitEffects(doneStep.effects);
      })();
      activeDrain = currentDrain;
      try {
        await currentDrain;
      } finally {
        activeDrain = null;
      }
      return;
    }
  };

  const stop = async (reason: SupervisorStopReason): Promise<void> => {
    const step = transitionSupervisor(fsmState, { type: "stop_begin", reason });
    if (!step.ok) {
      throw new Error(step.error);
    }
    fsmState = step.state;

    if (step.effects.some((effect) => effect.type === "await_active_stop")) {
      await activeStop;
      return;
    }

    const hasStopRun = step.effects.some(
      (effect) => effect.type === "stop_run",
    );
    const isStopping = fsmState.phase === "stopping";

    applyImmediateEffects(step.effects);
    settleCompletionEffects(step.effects);

    if (!isStopping) {
      await awaitBackgroundCleanup();
      return;
    }

    const currentStop = (async () => {
      let stopError: Error | undefined;
      if (hasStopRun) {
        try {
          await run!.stop(reason);
        } catch (error) {
          stopError = normalizeError(error);
        }
      }
      const settled = transitionSupervisor(fsmState, {
        type: "stop_settled",
        ...(stopError === undefined ? {} : { errorMessage: stopError.message }),
      });
      fsmState = settled.state;
      await awaitBackgroundCleanup();
      if (stopError !== undefined) {
        throw stopError;
      }
    })();

    activeStop = currentStop;
    try {
      await currentStop;
    } finally {
      activeStop = null;
    }
  };

  return {
    async dispatch(command) {
      switch (command.type) {
        case "start":
          await start(command);
          return;
        case "drain":
          await drain();
          return;
        case "checkpoint.request": {
          const step = transitionSupervisor(fsmState, {
            type: "checkpoint_request",
            requestId: command.requestId,
          });
          if (!step.ok) {
            throw new Error(step.error);
          }
          fsmState = step.state;
          return;
        }
        case "checkpoint.commit": {
          const step = transitionSupervisor(fsmState, {
            type: "checkpoint_commit",
            checkpointId: command.checkpointId,
          });
          if (!step.ok) {
            throw new Error(step.error);
          }
          fsmState = step.state;
          applyImmediateEffects(step.effects);
          await emitEffects(step.effects);
          return;
        }
        case "checkpoint.reject": {
          const step = transitionSupervisor(fsmState, {
            type: "checkpoint_reject",
            checkpointId: command.checkpointId,
            message: command.message,
          });
          if (!step.ok) {
            throw new Error(step.error);
          }
          fsmState = step.state;
          applyImmediateEffects(step.effects);
          return;
        }
        case "stop":
          await stop(command.reason);
          return;
      }
    },
    async waitForCompletion() {
      if (completion === null) {
        throw new Error("Cannot wait for completion before start");
      }
      await completion.promise;
      await eventQueue;
    },
    async close() {
      if (shouldStopSupervisorOnClose(fsmState)) {
        await stop("aborted");
        return;
      }
      controller.abort(new Error("Harness supervisor closed"));
      await awaitBackgroundCleanup();
    },
  };
}

function ignoreError(): void {}

function normalizeError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export * from "./fsm";
export * from "./jsonl";
