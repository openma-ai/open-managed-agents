/**
 * Node control-plane ADR 0018 / ADR 0019 projection & Effect.js slot-runner helpers.
 *
 * 1. `IncrementalWireProjection`: folds wire events incrementally through the
 *    pure `foldSessionEvent` reducer so `DefaultNodeManagedSessionRunner` answers
 *    open-call & held-tool queries in O(1) without repeated full-history scans.
 * 2. `NodeProjectionSlotRunner`: wires ADR 0019's Effect-native `EffectSlotRunner`
 *    (`Semaphore` backpressure + `Queue.sliding(1)` wake + `Scope`/`Fiber` lease
 *    heartbeat) directly over `EventProjectionStorePort` (`SqlSessionProjectionStore`).
 */

import { Effect, Fiber, Layer } from "effect";
import type { WireEvent } from "@open-managed-agents/session-runtime-contract/requires-action";
import {
  PRIMARY_SESSION_THREAD_ID,
  decideSessionStep,
  emptySessionProjectionState,
  foldSessionEvent,
  openBatchToolCallsFromProjection,
  type EventProjectionStorePort,
  type InProcessWakeScheduler,
  type SessionProjectionEvent,
  type SessionProjectionState,
  type SessionThreadClaimFence,
  type SessionThreadReadyKind,
} from "@open-managed-agents/session-runtime-contract/projection";
import {
  BrainCancelledError,
  BrainStepError,
  BrainStepExecutorPort,
  makeControlPlaneLayerFromProjectionStore,
  makeEffectSlotRunner,
  NoopEphemeralFanoutLayer,
  runKernelEffect,
  type EffectSlotRunner,
} from "@open-managed-agents/session-runtime-contract/effect-kernel";
import type { SlotRunnerMetrics } from "@open-managed-agents/session-runtime-contract/slot-runner";

export interface IncrementalOpenBatchCalls {
  workerIds: string[];
  clientIds: string[];
  turnCustomIds: string[];
  heldIds: string[];
}

/**
 * Incremental O(delta) projection cursor over a session history array.
 * Calling `sync(wireEvents)` only folds newly appended tail items (`index >= foldedCount`),
 * avoiding repeated full-history O(N) scans across one turn.
 */
export class IncrementalWireProjection {
  private state: SessionProjectionState;
  private foldedCount = 0;

  constructor(scope: { workspaceId: string; sessionId: string; threadId?: string }) {
    this.state = emptySessionProjectionState({
      workspaceId: scope.workspaceId,
      sessionId: scope.sessionId,
      threadId: scope.threadId ?? PRIMARY_SESSION_THREAD_ID,
    });
  }

  sync(wireEvents: readonly WireEvent[]): SessionProjectionState {
    if (wireEvents.length < this.foldedCount) {
      // Defensive reset if caller rebuilt/truncated the underlying array.
      this.state = emptySessionProjectionState({
        workspaceId: this.state.thread.workspaceId,
        sessionId: this.state.thread.sessionId,
        threadId: this.state.thread.threadId,
      });
      this.foldedCount = 0;
    }
    for (let i = this.foldedCount; i < wireEvents.length; i += 1) {
      const wire = wireEvents[i]!;
      const seq = i + 1;
      const projEvent: SessionProjectionEvent = {
        ...wire,
        seq,
        type: typeof wire.type === "string" ? wire.type : "",
      };
      this.state = foldSessionEvent(this.state, projEvent).next;
    }
    this.foldedCount = wireEvents.length;
    return this.state;
  }

  openCalls(wireEvents: readonly WireEvent[]): IncrementalOpenBatchCalls {
    const state = this.sync(wireEvents);
    const batch = openBatchToolCallsFromProjection(state);
    const decision = decideSessionStep(state);
    return {
      ...batch,
      heldIds: decision.type === "await_tools" ? decision.heldCallIds : [],
    };
  }
}

export interface NodeProjectionSlotRunnerOptions {
  ownerId: string;
  maxSlots: number;
  projectionStore: EventProjectionStorePort;
  wakeScheduler?: InProcessWakeScheduler;
  readyKinds?: readonly SessionThreadReadyKind[];
  leaseTtlMs?: number;
  pollIntervalMs?: number;
  maxPollIntervalMs?: number;
  nowMs?: () => number;
  executeStep(
    projection: SessionProjectionState,
    context: {
      fence: SessionThreadClaimFence;
      signal: AbortSignal;
    },
  ): Promise<{ nextReadyKind?: SessionThreadReadyKind; nextReadyAtMs?: number | null } | void>;
  onError?: (error: unknown, projection?: SessionProjectionState) => void;
}

/**
 * Node host assembly of ADR 0019's Effect-native `EffectSlotRunner` over `EventProjectionStorePort`.
 * Supports continuous background execution (`start()`/`stop()`), push-wake hints (`wake()`),
 * single bounded passes (`drainOnce()`), and live `getMetrics()`.
 */
export class NodeProjectionSlotRunner {
  private readonly runnerPromise: Promise<EffectSlotRunner>;
  private loopFiber: Fiber.RuntimeFiber<void, never> | null = null;
  private loopAbort: AbortController | null = null;
  private unsubWake: (() => void) | null = null;

  constructor(private readonly options: NodeProjectionSlotRunnerOptions) {
    const brainLayer = Layer.succeed(BrainStepExecutorPort, {
      executeStep: ({ claim, currentFence, signal }) =>
        Effect.gen(function* () {
          const fence = yield* currentFence;
          const result = yield* Effect.tryPromise({
            try: () => options.executeStep(claim.projection, { fence, signal }),
            catch: (error) =>
              signal.aborted
                ? new BrainCancelledError({
                    workspaceId: fence.workspaceId,
                    sessionId: fence.sessionId,
                    threadId: fence.threadId,
                    reason: String(signal.reason ?? "aborted"),
                  })
                : new BrainStepError({
                    workspaceId: fence.workspaceId,
                    sessionId: fence.sessionId,
                    threadId: fence.threadId,
                    reason: error instanceof Error ? error.message : String(error),
                    cause: error,
                    retryable: false,
                  }),
          });
          return {
            nextReadyKind: result?.nextReadyKind,
            nextReadyAtMs: result?.nextReadyAtMs,
          };
        }),
    });

    const layer = Layer.mergeAll(
      makeControlPlaneLayerFromProjectionStore(options.projectionStore),
      brainLayer,
      NoopEphemeralFanoutLayer,
    );

    this.runnerPromise = runKernelEffect(
      makeEffectSlotRunner({
        ownerId: options.ownerId,
        maxSlots: options.maxSlots,
        readyKinds: options.readyKinds,
        leaseTtlMs: options.leaseTtlMs ?? 30_000,
        pollIntervalMs: options.pollIntervalMs ?? 250,
        maxPollIntervalMs: options.maxPollIntervalMs ?? 2_000,
        nowMs: options.nowMs ?? (() => Date.now()),
        onError: (err, claim) => {
          options.onError?.(err, claim?.projection);
        },
      }).pipe(Effect.provide(layer)),
    );
  }

  start(signal?: AbortSignal): void {
    if (this.loopAbort !== null) return;
    const abort = new AbortController();
    this.loopAbort = abort;
    if (signal) {
      if (signal.aborted) abort.abort(signal.reason);
      else signal.addEventListener("abort", () => abort.abort(signal.reason), { once: true });
    }
    if (this.options.wakeScheduler && !this.unsubWake) {
      this.unsubWake = this.options.wakeScheduler.onTarget("model", () => this.wake());
    }
    void this.runnerPromise.then((runner) => {
      if (this.loopAbort !== abort || abort.signal.aborted) return;
      this.loopFiber = Effect.runFork(runner.runLoop(abort.signal));
    });
  }

  async stop(): Promise<void> {
    this.unsubWake?.();
    this.unsubWake = null;
    const abort = this.loopAbort;
    this.loopAbort = null;
    abort?.abort("runner_stopped");
    const runner = await this.runnerPromise;
    await runKernelEffect(runner.wake).catch(() => undefined);
    const fiber = this.loopFiber;
    this.loopFiber = null;
    if (fiber !== null) {
      await Effect.runPromise(Fiber.interrupt(fiber)).catch(() => undefined);
    }
  }

  wake(): void {
    void this.runnerPromise.then((runner) => runKernelEffect(runner.wake)).catch(() => undefined);
  }

  async drainOnce(signal?: AbortSignal): Promise<{ claimed: number; hasMoreHint: boolean }> {
    const runner = await this.runnerPromise;
    return runKernelEffect(runner.drainOnce(signal), signal);
  }

  async getMetrics(): Promise<SlotRunnerMetrics> {
    const runner = await this.runnerPromise;
    return runKernelEffect(runner.getMetrics);
  }
}
