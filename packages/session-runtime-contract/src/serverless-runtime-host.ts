/**
 * Platform-neutral Serverless Runtime Host & Projection Drainer (ADR 0018 / ADR 0019).
 *
 * Composes `RuntimeSlotRunner` with bounded per-invocation drainage, soft deadline
 * aborts, `waitUntil` continuation hooks, buffered/UNLOGGED delta fanout,
 * held-tool resumption, and wakeup drainage — shared cleanly across Vercel
 * Functions and stateless Cloudflare Workers.
 */

import { Effect, Layer } from "effect";
import {
  PRIMARY_SESSION_THREAD_ID,
  type EventProjectionStorePort,
  type SessionProjectionState,
  type SessionThreadClaimFence,
  type SessionThreadReadyKind,
} from "./projection";
import {
  BrainCancelledError,
  BrainStepError,
  BrainStepExecutorPort,
  makeControlPlaneLayerFromProjectionStore,
  makeRuntimeSlotRunner,
  NoopEphemeralFanoutLayer,
  runKernelEffect,
  type RuntimeSlotRunner,
  type TransientDeltaFrame,
} from "./runtime-kernel";
import type { SlotRunnerMetrics } from "./slot-runner";
import {
  createBufferedEphemeralFanout,
  createStoreBackedEphemeralFanout,
  type BufferedEphemeralFanout,
  type CreateBufferedEphemeralFanoutOptions,
  type EphemeralDeltaStorePort,
} from "./ephemeral-delta";

export interface CompleteHeldToolInput {
  workspaceId: string;
  sessionId: string;
  threadId?: string;
  toolUseId: string;
  externalHandle?: string;
  content: unknown;
  isError?: boolean;
  /** Optional explicit sequence number when caller has already committed to Event Log. */
  nextSeq?: number;
  processedAtMs?: number;
}

export type CompleteHeldToolResult =
  | { status: "resumed"; resumed: true; appliedSeq: number }
  | { status: "already_closed"; resumed: false }
  | { status: "not_held"; resumed: false }
  | { status: "handle_mismatch"; resumed: false };

export interface ServerlessStepContext {
  fence: SessionThreadClaimFence;
  signal: AbortSignal;
  emitDelta(frame: TransientDeltaFrame): Promise<void>;
  flushDeltas(): Promise<void>;
}

export interface CreateServerlessRuntimeHostOptions {
  ownerId: string;
  /** Bounded per-invocation slot cap (defaults to 1 for serverless invocations). */
  maxSlots?: number;
  /** Short lease TTL aligned with serverless invocation budget (default 25_000ms). */
  leaseTtlMs?: number;
  /** Optional hard deadline per `drainOnce()` call so leases abort cleanly before host timeout. */
  invocationTimeoutMs?: number;
  projectionStore: EventProjectionStorePort;
  readyKinds?: readonly SessionThreadReadyKind[];
  nowMs?: () => number;
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Optional callback to chain another drain pass via `waitUntil` when `hasMoreHint` is true. */
  onHasMore?: (result: { claimed: number; hasMoreHint: boolean }) => Promise<void> | void;
  /** Custom delta delivery sink (takes precedence over `ephemeralDeltaStore`). */
  deliverDeltas?: CreateBufferedEphemeralFanoutOptions["deliver"];
  /** Optional store-backed Pub/Sub sink (`SqlEphemeralDeltaStore` / `MemoryEphemeralDeltaStore`). */
  ephemeralDeltaStore?: EphemeralDeltaStorePort;
  maxBufferedDeltaFrames?: number;
  /**
   * Commit a canonical `agent.tool_result` to the authoritative Event Log before folding
   * it into the projection store. Must return the assigned monotonic `event_seq`.
   */
  appendHeldToolResult?: (input: {
    workspaceId: string;
    sessionId: string;
    threadId: string;
    toolUseId: string;
    externalHandle?: string;
    content: unknown;
    isError?: boolean;
    processedAtMs: number;
  }) => Promise<{ seq: number }>;
  wakeupDrainer?: {
    drainDueWakeups(signal?: AbortSignal): Promise<{ fired: number; remaining: number }>;
  };
  executeStep(
    projection: SessionProjectionState,
    context: ServerlessStepContext,
  ): Promise<{ nextReadyKind?: SessionThreadReadyKind; nextReadyAtMs?: number | null } | void>;
  onError?: (error: unknown, projection?: SessionProjectionState) => void;
}

export interface ServerlessRuntimeHost {
  drainOnce(signal?: AbortSignal): Promise<{ claimed: number; failed: number; hasMoreHint: boolean; timedOut?: boolean }>;
  completeHeldTool(input: CompleteHeldToolInput): Promise<CompleteHeldToolResult>;
  drainDueWakeups(signal?: AbortSignal): Promise<{ fired: number; remaining: number }>;
  getMetrics(): Promise<SlotRunnerMetrics>;
  stop(): Promise<void>;
}

export interface ServerlessProjectionDrainer {
  drainOnce(signal?: AbortSignal): Promise<{ claimed: number; failed: number; hasMoreHint: boolean; timedOut?: boolean }>;
  completeHeldTool(input: CompleteHeldToolInput): Promise<CompleteHeldToolResult>;
}

export interface CreateServerlessProjectionDrainerOptions {
  ownerId: string;
  /** Bounded per-invocation slot cap (defaults to 1 for serverless invocations). */
  maxSlots?: number;
  /** Short lease TTL aligned with serverless invocation budget (default 25_000ms). */
  leaseTtlMs?: number;
  projectionStore: EventProjectionStorePort;
  readyKinds?: readonly SessionThreadReadyKind[];
  nowMs?: () => number;
  appendHeldToolResult?: CreateServerlessRuntimeHostOptions["appendHeldToolResult"];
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
 * Create a platform-neutral Serverless Runtime Host over `RuntimeSlotRunner`.
 */
export function createServerlessRuntimeHost(
  options: CreateServerlessRuntimeHostOptions,
): ServerlessRuntimeHost {
  const nowMs = options.nowMs ?? (() => Date.now());
  const fanout: BufferedEphemeralFanout | null = options.deliverDeltas
    ? createBufferedEphemeralFanout({
        deliver: options.deliverDeltas,
        maxBufferedFrames: options.maxBufferedDeltaFrames,
      })
    : options.ephemeralDeltaStore
      ? createStoreBackedEphemeralFanout(options.ephemeralDeltaStore, {
          maxBufferedFrames: options.maxBufferedDeltaFrames,
          nowMs,
        })
      : null;
  const stopAbort = new AbortController();

  const brainLayer = Layer.succeed(BrainStepExecutorPort, {
    executeStep: ({ claim, currentFence, signal, emitDelta, flushDeltas }) =>
      Effect.gen(function* () {
        const fence = yield* currentFence;
        const result = yield* Effect.tryPromise({
          try: () =>
            options.executeStep(claim.projection, {
              fence,
              signal,
              emitDelta: (frame) => Effect.runPromise(emitDelta(frame)),
              flushDeltas: () => Effect.runPromise(flushDeltas),
            }),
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
    fanout ? fanout.layer : NoopEphemeralFanoutLayer,
  );

  let runnerPromise: Promise<RuntimeSlotRunner> | null = null;
  const getRunner = (): Promise<RuntimeSlotRunner> => {
    if (!runnerPromise) {
      runnerPromise = runKernelEffect(
        makeRuntimeSlotRunner({
          ownerId: options.ownerId,
          maxSlots: options.maxSlots ?? 1,
          readyKinds: options.readyKinds,
          leaseTtlMs: options.leaseTtlMs ?? 25_000,
          nowMs,
          onError: (err, claim) => {
            options.onError?.(err, claim?.projection);
          },
        }).pipe(Effect.provide(layer)),
      );
    }
    return runnerPromise;
  };

  return {
    async drainOnce(signal?: AbortSignal) {
      signal?.throwIfAborted();
      const timeoutController =
        options.invocationTimeoutMs !== undefined
          ? new AbortController()
          : null;
      const timer =
        timeoutController !== null
          ? setTimeout(() => {
              timeoutController.abort(
                new DOMException("Serverless invocation deadline reached", "TimeoutError"),
              );
            }, Math.max(1, options.invocationTimeoutMs!))
          : null;
      const signals: AbortSignal[] = [stopAbort.signal];
      if (signal) signals.push(signal);
      if (timeoutController) signals.push(timeoutController.signal);
      const combinedSignal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);

      try {
        const runner = await getRunner();
        const initialMetrics = await runKernelEffect(runner.getMetrics);
        const beforeClaimed = initialMetrics.claimedTotal;
        const beforeFailed = initialMetrics.failedTotal;
        let claimed = 0;
        let hasMoreHint = false;
        let timedOut = false;

        try {
          const result = await runKernelEffect(runner.drainOnce(combinedSignal), combinedSignal);
          claimed = result.claimed;
          hasMoreHint = result.hasMoreHint;
        } catch (error) {
          const isInternalDeadline =
            timeoutController !== null
            && timeoutController.signal.aborted
            && !(signal?.aborted ?? false)
            && !stopAbort.signal.aborted;
          if (!isInternalDeadline) {
            throw error;
          }
          timedOut = true;
          const afterClaimed = (await runKernelEffect(runner.getMetrics)).claimedTotal;
          claimed = Math.max(0, afterClaimed - beforeClaimed);
          hasMoreHint = true;
        }
        const afterFailed = (await runKernelEffect(runner.getMetrics)).failedTotal;
        const failed = Math.max(0, afterFailed - beforeFailed);

        if (
          hasMoreHint
          && options.onHasMore
          && !(signal?.aborted ?? false)
          && !stopAbort.signal.aborted
        ) {
          const schedule = options.waitUntil ?? ((promise: Promise<unknown>) => void promise);
          schedule(
            Promise.resolve()
              .then(() => options.onHasMore!({ claimed, hasMoreHint }))
              .catch((error) => {
                options.onError?.(error);
              }),
          );
        }
        return timedOut
          ? { claimed, failed, hasMoreHint, timedOut: true }
          : { claimed, failed, hasMoreHint };
      } finally {
        if (timer !== null) clearTimeout(timer);
        if (fanout) {
          try {
            await fanout.flushAll();
          } catch (error) {
            options.onError?.(error);
          }
        }
      }
    },

    async completeHeldTool(
      input: CompleteHeldToolInput,
    ): Promise<CompleteHeldToolResult> {
      const threadId = input.threadId && input.threadId.length > 0 ? input.threadId : PRIMARY_SESSION_THREAD_ID;
      const scope = {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        threadId,
      };
      const current = await options.projectionStore.load(scope);
      const openCall = current?.openCalls.get(input.toolUseId);
      if (!current || !openCall) {
        return { status: "already_closed", resumed: false };
      }
      if (openCall.state !== "held") {
        return { status: "not_held", resumed: false };
      }
      if (
        input.externalHandle !== undefined
        && openCall.externalHandle !== undefined
        && openCall.externalHandle !== input.externalHandle
      ) {
        return { status: "handle_mismatch", resumed: false };
      }

      const processedAtMs = input.processedAtMs ?? nowMs();
      let seq = input.nextSeq;
      if (options.appendHeldToolResult) {
        const appended = await options.appendHeldToolResult({
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          threadId,
          toolUseId: input.toolUseId,
          ...(input.externalHandle !== undefined ? { externalHandle: input.externalHandle } : {}),
          content: input.content,
          ...(input.isError !== undefined ? { isError: input.isError } : {}),
          processedAtMs,
        });
        seq = appended.seq;
      }
      if (seq === undefined) {
        seq = current.thread.appliedSeq + 1;
      }

      const nextState = await options.projectionStore.applyEvents(scope, [
        {
          seq,
          type: "agent.tool_result",
          tool_use_id: input.toolUseId,
          session_thread_id: threadId,
          processedAtMs,
        },
      ]);
      return {
        status: "resumed",
        resumed: true,
        appliedSeq: nextState.thread.appliedSeq,
      };
    },

    async drainDueWakeups(signal?: AbortSignal) {
      if (!options.wakeupDrainer) return { fired: 0, remaining: 0 };
      return options.wakeupDrainer.drainDueWakeups(signal);
    },

    async getMetrics() {
      const runner = await getRunner();
      return runKernelEffect(runner.getMetrics);
    },

    async stop() {
      if (!stopAbort.signal.aborted) {
        stopAbort.abort("serverless_runtime_host_stopped");
      }
      if (fanout) {
        await fanout.flushAll();
      }
    },
  };
}

/** Projection-only bounded serverless drainer over `createServerlessRuntimeHost`. */
export function createServerlessProjectionDrainer(
  options: CreateServerlessProjectionDrainerOptions,
): ServerlessProjectionDrainer {
  const host = createServerlessRuntimeHost({
    ownerId: options.ownerId,
    maxSlots: options.maxSlots,
    leaseTtlMs: options.leaseTtlMs,
    projectionStore: options.projectionStore,
    readyKinds: options.readyKinds,
    nowMs: options.nowMs,
    appendHeldToolResult: options.appendHeldToolResult,
    executeStep: (projection, ctx) =>
      options.executeStep(projection, { fence: ctx.fence, signal: ctx.signal }),
    onError: options.onError,
  });

  return {
    drainOnce: (signal) => host.drainOnce(signal),
    completeHeldTool: (input) => host.completeHeldTool(input),
  };
}
