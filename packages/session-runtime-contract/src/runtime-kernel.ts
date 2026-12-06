/**
 * Effect.js Runtime Kernel for Control Plane ↔ Stateless Brain Decoupling (ADR 0019).
 *
 * Platform-neutral (zero `node:*` or `cloudflare:*` imports; runs identically in
 * Node, Cloudflare Workers / Durable Objects, and tests).
 *
 * Provides:
 * - Typed domain errors (`Data.TaggedError`) for control plane, leases, brain steps, and fanout
 * - `Context.Tag` service ports (`SessionControlPlanePort`, `BrainStepExecutorPort`,
 *   `EphemeralFanoutPort`)
 * - Pure + scoped `CoalescingFanoutBuffer` (strict FIFO, coalesces consecutive `*_delta`
 *   chunks across 100-200ms windows, flushes immediately on `*_end` and `Scope` exit)
 * - `RuntimeSlotRunner` backed by `Semaphore`, `Queue.sliding(1)`, and `Scope`/`Fiber`
 *   lease heartbeats (structurally eliminates renew-vs-settle races)
 * - `runKernelEffect` Promise boundary helper (never leaks `FiberFailure`)
 */

import {
  Cause,
  Context,
  Data,
  Duration,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
  Queue,
  Ref,
  Scope,
} from "effect";
import type {
  ClaimedSessionThread,
  EventProjectionStorePort,
  SessionThreadClaimFence,
  SessionThreadReadyKind,
} from "./projection";
import type { SlotRunnerMetrics } from "./slot-runner";

// ---------------------------------------------------------------------------
// 1. Typed Domain Errors
// ---------------------------------------------------------------------------

export class ControlPlaneError extends Data.TaggedError("ControlPlaneError")<{
  readonly operation: string;
  readonly cause: unknown;
  readonly retryable: boolean;
}> {}

export class LeaseLostError extends Data.TaggedError("LeaseLostError")<{
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly threadId: string;
  readonly attemptId: string;
  readonly generation: number;
}> {}

export class BrainStepError extends Data.TaggedError("BrainStepError")<{
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly threadId: string;
  readonly reason: string;
  readonly cause?: unknown;
  readonly retryable: boolean;
}> {}

export class BrainCancelledError extends Data.TaggedError("BrainCancelledError")<{
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly threadId: string;
  readonly reason: string;
}> {}

export class FanoutError extends Data.TaggedError("FanoutError")<{
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly cause: unknown;
}> {}

// ---------------------------------------------------------------------------
// 2. Transient Delta & Coalesced Fanout Protocol
// ---------------------------------------------------------------------------

export type TransientDeltaFrame =
  | { readonly type: "message_start"; readonly messageId: string; readonly threadId: string }
  | { readonly type: "message_delta"; readonly messageId: string; readonly threadId: string; readonly delta: string }
  | {
      readonly type: "message_end";
      readonly messageId: string;
      readonly threadId: string;
      readonly status: "completed" | "aborted";
      readonly errorText?: string;
    }
  | { readonly type: "thinking_start"; readonly thinkingId: string; readonly threadId: string }
  | { readonly type: "thinking_delta"; readonly thinkingId: string; readonly threadId: string; readonly delta: string }
  | {
      readonly type: "thinking_end";
      readonly thinkingId: string;
      readonly threadId: string;
      readonly status: "completed" | "aborted";
    }
  | { readonly type: "tool_input_start"; readonly toolUseId: string; readonly toolName?: string; readonly threadId: string }
  | { readonly type: "tool_input_delta"; readonly toolUseId: string; readonly threadId: string; readonly delta: string }
  | {
      readonly type: "tool_input_end";
      readonly toolUseId: string;
      readonly threadId: string;
      readonly status: "completed" | "aborted";
    };

export function isTransientBoundaryFrame(frame: TransientDeltaFrame): boolean {
  return (
    frame.type === "message_end" ||
    frame.type === "thinking_end" ||
    frame.type === "tool_input_end"
  );
}

/**
 * Pure deterministic coalescer: merges consecutive `*_delta` frames that share
 * `(type, id, threadId)` while strictly preserving order across lifecycle boundaries.
 */
export function coalesceTransientFrames(
  frames: readonly TransientDeltaFrame[],
): TransientDeltaFrame[] {
  if (frames.length <= 1) return [...frames];
  const out: TransientDeltaFrame[] = [];
  for (const frame of frames) {
    const prev = out[out.length - 1];
    if (
      prev &&
      prev.type === "message_delta" &&
      frame.type === "message_delta" &&
      prev.messageId === frame.messageId &&
      prev.threadId === frame.threadId
    ) {
      out[out.length - 1] = { ...prev, delta: prev.delta + frame.delta };
      continue;
    }
    if (
      prev &&
      prev.type === "thinking_delta" &&
      frame.type === "thinking_delta" &&
      prev.thinkingId === frame.thinkingId &&
      prev.threadId === frame.threadId
    ) {
      out[out.length - 1] = { ...prev, delta: prev.delta + frame.delta };
      continue;
    }
    if (
      prev &&
      prev.type === "tool_input_delta" &&
      frame.type === "tool_input_delta" &&
      prev.toolUseId === frame.toolUseId &&
      prev.threadId === frame.threadId
    ) {
      out[out.length - 1] = { ...prev, delta: prev.delta + frame.delta };
      continue;
    }
    out.push(frame);
  }
  return out;
}

export interface EphemeralFanoutPublishResult {
  readonly hasSubscribers?: boolean;
  readonly fenceLost?: boolean;
}

export interface EphemeralFanoutService {
  readonly publishBatch: (input: {
    readonly workspaceId: string;
    readonly sessionId: string;
    readonly frames: readonly TransientDeltaFrame[];
  }) => Effect.Effect<void | EphemeralFanoutPublishResult, FanoutError>;
}

export class EphemeralFanoutPort extends Context.Tag("@oma/EphemeralFanoutPort")<
  EphemeralFanoutPort,
  EphemeralFanoutService
>() {}

export const NoopEphemeralFanoutLayer: Layer.Layer<EphemeralFanoutPort> = Layer.succeed(
  EphemeralFanoutPort,
  {
    publishBatch: () => Effect.void,
  },
);

export interface CoalescingFanoutOptions {
  readonly workspaceId: string;
  readonly sessionId: string;
  /** Default periodic flush window for buffered delta frames (default: 150ms). */
  readonly flushIntervalMs?: number;
  /** Adaptive flush window for text/tool-input output deltas (defaults to `flushIntervalMs ?? 150`). */
  readonly messageFlushIntervalMs?: number;
  /** Adaptive flush window when buffered frames only contain `thinking_start`/`thinking_delta` (defaults to `flushIntervalMs ?? 150`). */
  readonly thinkingFlushIntervalMs?: number;
  /** Whether live subscribers are present initially (default: true). */
  readonly initialHasSubscribers?: boolean;
  /** Skip transient RPC batches when no live subscribers exist (default: false). */
  readonly skipDeltasWhenNoSubscribers?: boolean;
  /** While unsubscribed and skipping deltas, send one probe batch after this interval if frames arrive (default: 0 = disabled). */
  readonly noSubscribersProbeIntervalMs?: number;
  /** Wall-clock override for deterministic timing tests. */
  readonly nowMs?: () => number;
  /** Invoked if the Control Plane reports `fenceLost: true` from `publishBatch`. */
  readonly onFenceLost?: () => void;
  /** Maximum raw frames buffered before an eager flush (default: 64). */
  readonly maxBufferedFrames?: number;
  readonly onFanoutError?: (error: FanoutError) => void;
}

export interface CoalescingFanoutHandle {
  readonly emit: (frame: TransientDeltaFrame) => Effect.Effect<void>;
  readonly flush: Effect.Effect<void>;
  readonly setHasSubscribers: (hasSubscribers: boolean) => Effect.Effect<void>;
  readonly hasSubscribers: Effect.Effect<boolean>;
}

function isThinkingOnlyFrames(frames: readonly TransientDeltaFrame[]): boolean {
  return frames.length > 0
    && frames.every((frame) => frame.type === "thinking_start" || frame.type === "thinking_delta");
}

/**
 * Scoped coalescing delta publisher.
 *
 * - Consecutive token deltas are merged over adaptive `messageFlushIntervalMs` /
 *   `thinkingFlushIntervalMs` windows into a single RPC batch (0 RPCs when silent).
 * - Optionally skips delta RPCs when no live subscribers exist (with bounded probe support).
 * - Boundary frames (`*_end`) flush immediately when subscribed so clients see completion with zero extra lag.
 * - Serialized via a 1-permit `Semaphore` to guarantee strict FIFO frame order.
 * - Closing the owning `Scope` interrupts the periodic timer and drains all remaining frames.
 */
export function makeCoalescingFanoutHandle(
  options: CoalescingFanoutOptions,
): Effect.Effect<CoalescingFanoutHandle, never, EphemeralFanoutPort | Scope.Scope> {
  return Effect.gen(function* () {
    const fanout = yield* EphemeralFanoutPort;
    const defaultIntervalMs = Math.max(10, options.flushIntervalMs ?? 150);
    const messageFlushIntervalMs = Math.max(10, options.messageFlushIntervalMs ?? defaultIntervalMs);
    const thinkingFlushIntervalMs = Math.max(10, options.thinkingFlushIntervalMs ?? defaultIntervalMs);
    const maxBufferedFrames = Math.max(1, options.maxBufferedFrames ?? 64);
    const skipDeltasWhenNoSubscribers = options.skipDeltasWhenNoSubscribers ?? false;
    const noSubscribersProbeIntervalMs = Math.max(0, options.noSubscribersProbeIntervalMs ?? 0);
    const nowMs = options.nowMs ?? (() => Date.now());
    const initialSubscribed = options.initialHasSubscribers ?? true;

    const bufferRef = yield* Ref.make<{
      readonly frames: TransientDeltaFrame[];
      readonly firstAtMs: number | null;
    }>({ frames: [], firstAtMs: null });
    const hasSubscribersRef = yield* Ref.make<boolean>(initialSubscribed);
    const lastProbeAtMsRef = yield* Ref.make<number>(initialSubscribed ? 0 : nowMs());
    const flushLock = yield* Effect.makeSemaphore(1);

    const flush = flushLock.withPermits(1)(
      Effect.gen(function* () {
        const drained = yield* Ref.getAndSet(bufferRef, { frames: [], firstAtMs: null });
        if (drained.frames.length === 0) return;
        const coalesced = coalesceTransientFrames(drained.frames);
        if (coalesced.length === 0) return;
        const result = yield* fanout
          .publishBatch({
            workspaceId: options.workspaceId,
            sessionId: options.sessionId,
            frames: coalesced,
          })
          .pipe(
            Effect.catchAll((error) =>
              Effect.sync(() => {
                options.onFanoutError?.(error);
                return undefined;
              }),
            ),
          );
        if (result && typeof result === "object") {
          if (typeof result.hasSubscribers === "boolean") {
            yield* Ref.set(hasSubscribersRef, result.hasSubscribers);
            if (!result.hasSubscribers) {
              yield* Ref.set(lastProbeAtMsRef, nowMs());
            }
          }
          if (result.fenceLost === true) {
            options.onFenceLost?.();
          }
        }
      }),
    );

    const checkAndFlushTick = Effect.gen(function* () {
      const current = yield* Ref.get(bufferRef);
      if (current.frames.length === 0) return;
      const targetWindowMs = isThinkingOnlyFrames(current.frames)
        ? thinkingFlushIntervalMs
        : messageFlushIntervalMs;
      if (current.firstAtMs !== null && nowMs() - current.firstAtMs < targetWindowMs) {
        return;
      }
      yield* flush;
    });

    const minWindowMs = Math.min(messageFlushIntervalMs, thinkingFlushIntervalMs);
    const tickIntervalMs = Math.max(10, Math.min(100, Math.floor(minWindowMs / 2)));
    const ticker = yield* Effect.forkScoped(
      Effect.forever(
        Effect.sleep(Duration.millis(tickIntervalMs)).pipe(Effect.andThen(checkAndFlushTick)),
      ),
    );

    yield* Effect.addFinalizer(() =>
      Fiber.interrupt(ticker).pipe(Effect.andThen(flush), Effect.ignore),
    );

    const emit = (frame: TransientDeltaFrame): Effect.Effect<void> =>
      Effect.gen(function* () {
        const subscribed = yield* Ref.get(hasSubscribersRef);
        if (skipDeltasWhenNoSubscribers && !subscribed) {
          if (noSubscribersProbeIntervalMs > 0) {
            const now = nowMs();
            const shouldProbe = yield* Ref.modify(lastProbeAtMsRef, (last) =>
              now - last >= noSubscribersProbeIntervalMs
                ? ([true, now] as const)
                : ([false, last] as const),
            );
            if (shouldProbe) {
              yield* Ref.update(bufferRef, (current) => ({
                frames: [...current.frames, frame],
                firstAtMs: current.firstAtMs ?? now,
              }));
              yield* flush;
            }
          }
          return;
        }

        const now = nowMs();
        const nextLen = yield* Ref.modify(bufferRef, (current) => {
          const nextFrames = [...current.frames, frame];
          return [
            nextFrames.length,
            {
              frames: nextFrames,
              firstAtMs: current.firstAtMs ?? now,
            },
          ] as const;
        });
        if (isTransientBoundaryFrame(frame) || nextLen >= maxBufferedFrames) {
          yield* flush;
        }
      });

    return {
      emit,
      flush,
      setHasSubscribers: (hasSubscribers: boolean) =>
        Effect.gen(function* () {
          yield* Ref.set(hasSubscribersRef, hasSubscribers);
          if (!hasSubscribers) {
            yield* Ref.set(lastProbeAtMsRef, nowMs());
          }
        }),
      hasSubscribers: Ref.get(hasSubscribersRef),
    };
  });
}

// ---------------------------------------------------------------------------
// 3. Control Plane and Brain Plane Ports
// ---------------------------------------------------------------------------

export interface SessionControlPlaneService {
  readonly reclaimExpiredClaims: (input: {
    readonly nowMs: number;
  }) => Effect.Effect<number, ControlPlaneError>;
  readonly claimReadyThreads: (input: {
    readonly ownerId: string;
    readonly nowMs: number;
    readonly leaseTtlMs: number;
    readonly limit: number;
    readonly readyKinds?: readonly SessionThreadReadyKind[];
  }) => Effect.Effect<readonly ClaimedSessionThread[], ControlPlaneError>;
  readonly renewThreadClaim: (input: {
    readonly fence: SessionThreadClaimFence;
    readonly nowMs: number;
    readonly leaseTtlMs: number;
  }) => Effect.Effect<SessionThreadClaimFence, LeaseLostError | ControlPlaneError>;
  readonly settleThreadClaim: (input: {
    readonly fence: SessionThreadClaimFence;
    readonly nextReadyKind?: SessionThreadReadyKind;
    readonly nextReadyAtMs?: number | null;
  }) => Effect.Effect<"settled" | "lost", ControlPlaneError>;
}

export class SessionControlPlanePort extends Context.Tag("@oma/SessionControlPlanePort")<
  SessionControlPlanePort,
  SessionControlPlaneService
>() {}

/** Lift any `EventProjectionStorePort` (PG / MySQL / D1 / DO SQLite / InMemory) into an Effect `Layer`. */
export function makeControlPlaneLayerFromProjectionStore(
  store: EventProjectionStorePort,
): Layer.Layer<SessionControlPlanePort> {
  return Layer.succeed(SessionControlPlanePort, {
    reclaimExpiredClaims: ({ nowMs }) =>
      Effect.tryPromise({
        try: () => store.reclaimExpiredClaims({ nowMs }),
        catch: (cause) =>
          new ControlPlaneError({ operation: "reclaimExpiredClaims", cause, retryable: true }),
      }),
    claimReadyThreads: (input) =>
      Effect.tryPromise({
        try: async () => {
          const result = await store.claimReadyThreads({
            ownerId: input.ownerId,
            nowMs: input.nowMs,
            leaseTtlMs: input.leaseTtlMs,
            limit: input.limit,
            readyKinds: input.readyKinds ? [...input.readyKinds] : undefined,
          });
          return result.type === "claimed" ? result.claims : [];
        },
        catch: (cause) =>
          new ControlPlaneError({ operation: "claimReadyThreads", cause, retryable: true }),
      }),
    renewThreadClaim: ({ fence, nowMs, leaseTtlMs }) =>
      Effect.tryPromise({
        try: () => store.renewThreadClaim({ fence, nowMs, leaseTtlMs }),
        catch: (cause) =>
          new ControlPlaneError({ operation: "renewThreadClaim", cause, retryable: true }),
      }).pipe(
        Effect.flatMap((result) =>
          result.type === "renewed"
            ? Effect.succeed(result.fence)
            : Effect.fail(
                new LeaseLostError({
                  workspaceId: fence.workspaceId,
                  sessionId: fence.sessionId,
                  threadId: fence.threadId,
                  attemptId: fence.attemptId,
                  generation: fence.generation,
                }),
              ),
        ),
      ),
    settleThreadClaim: (input) =>
      Effect.tryPromise({
        try: async () => {
          const result = await store.settleThreadClaim({
            fence: input.fence,
            nextReadyKind: input.nextReadyKind,
            nextReadyAtMs: input.nextReadyAtMs,
          });
          return result.type;
        },
        catch: (cause) =>
          new ControlPlaneError({ operation: "settleThreadClaim", cause, retryable: true }),
      }),
  });
}

export interface BrainStepOutcome {
  readonly nextReadyKind?: SessionThreadReadyKind;
  readonly nextReadyAtMs?: number | null;
  readonly yieldedForTools?: boolean;
  readonly yieldedForClient?: boolean;
}

export interface BrainStepContext {
  readonly claim: ClaimedSessionThread;
  readonly currentFence: Effect.Effect<SessionThreadClaimFence>;
  readonly signal: AbortSignal;
  readonly emitDelta: (frame: TransientDeltaFrame) => Effect.Effect<void>;
  readonly flushDeltas: Effect.Effect<void>;
}

export interface BrainStepExecutorService {
  readonly executeStep: (
    ctx: BrainStepContext,
  ) => Effect.Effect<BrainStepOutcome, BrainStepError | BrainCancelledError | LeaseLostError>;
}

export class BrainStepExecutorPort extends Context.Tag("@oma/BrainStepExecutorPort")<
  BrainStepExecutorPort,
  BrainStepExecutorService
>() {}

// ---------------------------------------------------------------------------
// 4. Effect-Native Slot Runner (Semaphore + Queue.sliding(1) + Scoped Heartbeat)
// ---------------------------------------------------------------------------

export interface RuntimeSlotRunnerConfig {
  readonly ownerId: string;
  readonly maxSlots: number;
  readonly readyKinds?: readonly SessionThreadReadyKind[];
  readonly leaseTtlMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxPollIntervalMs?: number;
  readonly fanoutFlushIntervalMs?: number;
  readonly fanoutMessageFlushIntervalMs?: number;
  readonly fanoutThinkingFlushIntervalMs?: number;
  readonly fanoutInitialHasSubscribers?: boolean;
  readonly fanoutSkipDeltasWhenNoSubscribers?: boolean;
  readonly fanoutNoSubscribersProbeIntervalMs?: number;
  readonly fanoutMaxBufferedFrames?: number;
  readonly nowMs?: () => number;
  readonly onError?: (error: unknown, claim?: ClaimedSessionThread) => void;
}

export interface RuntimeSlotRunner {
  /** Push-wake latency hint: coalesced into a sliding(1) queue. */
  readonly wake: Effect.Effect<void>;
  /** Execute one specific pre-claimed step with scoped lease heartbeat + coalescing fanout + settle. */
  readonly executeClaim: (
    claim: ClaimedSessionThread,
    externalSignal?: AbortSignal,
  ) => Effect.Effect<
    | { readonly status: "settled"; readonly outcome: BrainStepOutcome }
    | { readonly status: "lease_lost"; readonly error: LeaseLostError }
    | { readonly status: "cancelled"; readonly reason: string }
    | { readonly status: "failed"; readonly error: unknown }
  >;
  /** Single bounded claim-and-execute pass (Cloudflare alarm / Vercel). */
  readonly drainOnce: (
    externalSignal?: AbortSignal,
  ) => Effect.Effect<{ readonly claimed: number; readonly hasMoreHint: boolean }>;
  /** Continuous push-wake + adaptive-backoff slot loop (Node / long-lived workers). */
  readonly runLoop: (externalSignal?: AbortSignal) => Effect.Effect<void>;
  /** Current runner metrics snapshot. */
  readonly getMetrics: Effect.Effect<SlotRunnerMetrics>;
}

function linkExternalSignal(
  target: AbortController,
  externalSignal?: AbortSignal,
): () => void {
  if (!externalSignal) return () => undefined;
  if (externalSignal.aborted) {
    target.abort(externalSignal.reason);
    return () => undefined;
  }
  const onAbort = () => target.abort(externalSignal.reason);
  externalSignal.addEventListener("abort", onAbort, { once: true });
  return () => externalSignal.removeEventListener("abort", onAbort);
}

/**
 * Construct a `RuntimeSlotRunner` backed by `SessionControlPlanePort`,
 * `BrainStepExecutorPort`, and `EphemeralFanoutPort`.
 */
export function makeRuntimeSlotRunner(
  config: RuntimeSlotRunnerConfig,
): Effect.Effect<
  RuntimeSlotRunner,
  never,
  SessionControlPlanePort | BrainStepExecutorPort | EphemeralFanoutPort
> {
  return Effect.gen(function* () {
    const controlPlane = yield* SessionControlPlanePort;
    const brainExecutor = yield* BrainStepExecutorPort;
    const fanout = yield* EphemeralFanoutPort;

    const maxSlots = Math.max(1, Math.floor(config.maxSlots));
    const leaseTtlMs = Math.max(300, config.leaseTtlMs ?? 30_000);
    const heartbeatIntervalMs = Math.max(50, Math.floor(leaseTtlMs / 3));
    const basePollIntervalMs = Math.max(10, config.pollIntervalMs ?? 250);
    const maxPollIntervalMs = Math.max(basePollIntervalMs, config.maxPollIntervalMs ?? 2_000);
    const nowMs = config.nowMs ?? (() => Date.now());

    const semaphore = yield* Effect.makeSemaphore(maxSlots);
    const wakeQueue = yield* Queue.sliding<void>(1);
    const activeKeysRef = yield* Ref.make<ReadonlySet<string>>(new Set());
    const metricsRef = yield* Ref.make<SlotRunnerMetrics>({
      inFlight: 0,
      maxSlots,
      claimedTotal: 0,
      completedTotal: 0,
      failedTotal: 0,
      leaseLostTotal: 0,
      wakeCount: 0,
      pollCount: 0,
      backpressureSkips: 0,
    });

    const updateMetrics = (fn: (m: SlotRunnerMetrics) => SlotRunnerMetrics) =>
      Ref.update(metricsRef, fn);

    const wake = Effect.gen(function* () {
      yield* updateMetrics((m) => ({ ...m, wakeCount: m.wakeCount + 1 }));
      yield* Queue.offer(wakeQueue, undefined);
    });

    const executeClaim: RuntimeSlotRunner["executeClaim"] = (claim, externalSignal) =>
      semaphore.withPermits(1)(
        Effect.scoped(
          Effect.gen(function* () {
            const fenceRef = yield* Ref.make(claim.fence);
            const leaseLostRef = yield* Ref.make<LeaseLostError | null>(null);
            const slotAbort = new AbortController();
            const unlink = linkExternalSignal(slotAbort, externalSignal);
            yield* Effect.addFinalizer(() =>
              Effect.sync(() => {
                unlink();
                if (!slotAbort.signal.aborted) slotAbort.abort("scope_closed");
              }),
            );

            const fanoutHandle = yield* makeCoalescingFanoutHandle({
              workspaceId: claim.fence.workspaceId,
              sessionId: claim.fence.sessionId,
              flushIntervalMs: config.fanoutFlushIntervalMs,
              messageFlushIntervalMs: config.fanoutMessageFlushIntervalMs,
              thinkingFlushIntervalMs: config.fanoutThinkingFlushIntervalMs,
              initialHasSubscribers: config.fanoutInitialHasSubscribers,
              skipDeltasWhenNoSubscribers: config.fanoutSkipDeltasWhenNoSubscribers,
              noSubscribersProbeIntervalMs: config.fanoutNoSubscribersProbeIntervalMs,
              nowMs,
              onFenceLost: () => {
                if (!slotAbort.signal.aborted) slotAbort.abort("lease_lost");
              },
              maxBufferedFrames: config.fanoutMaxBufferedFrames,
              onFanoutError: (err) => config.onError?.(err, claim),
            }).pipe(Effect.provideService(EphemeralFanoutPort, fanout));

            const stepFiber = yield* Effect.fork(
              brainExecutor
                .executeStep({
                  claim,
                  currentFence: Ref.get(fenceRef),
                  signal: slotAbort.signal,
                  emitDelta: fanoutHandle.emit,
                  flushDeltas: fanoutHandle.flush,
                })
                .pipe(
                  Effect.onInterrupt(() =>
                    Effect.sync(() => {
                      if (!slotAbort.signal.aborted) slotAbort.abort("fiber_interrupted");
                    }),
                  ),
                ),
            );

            const heartbeatFiber = yield* Effect.fork(
              Effect.forever(
                Effect.sleep(Duration.millis(heartbeatIntervalMs)).pipe(
                  Effect.andThen(
                    Effect.gen(function* () {
                      if (slotAbort.signal.aborted) return yield* Effect.interrupt;
                      const currentFence = yield* Ref.get(fenceRef);
                      const renewed = yield* controlPlane
                        .renewThreadClaim({
                          fence: currentFence,
                          nowMs: nowMs(),
                          leaseTtlMs,
                        })
                        .pipe(Effect.either);
                      if (renewed._tag === "Right") {
                        yield* Ref.set(fenceRef, renewed.right);
                      } else if (renewed.left._tag === "LeaseLostError") {
                        yield* Ref.set(leaseLostRef, renewed.left);
                        yield* Effect.sync(() => {
                          if (!slotAbort.signal.aborted) slotAbort.abort("lease_lost");
                        });
                        yield* Fiber.interruptFork(stepFiber);
                        return yield* Effect.interrupt;
                      } else {
                        yield* Effect.sync(() => config.onError?.(renewed.left, claim));
                      }
                    }),
                  ),
                ),
              ),
            );

            // Wait for step completion, then deterministically stop & join heartbeat
            // BEFORE flushing final deltas or settling the claim (zero renew-vs-settle race).
            const stepExit = yield* Fiber.await(stepFiber).pipe(
              Effect.onInterrupt(() =>
                Effect.all(
                  [Fiber.interrupt(heartbeatFiber), Fiber.interrupt(stepFiber)],
                  { concurrency: "unbounded", discard: true },
                ),
              ),
            );
            yield* Fiber.interrupt(heartbeatFiber);
            yield* fanoutHandle.flush;

            const lost = yield* Ref.get(leaseLostRef);
            if (lost !== null) {
              yield* updateMetrics((m) => ({ ...m, leaseLostTotal: m.leaseLostTotal + 1 }));
              return { status: "lease_lost" as const, error: lost };
            }

            const finalFence = yield* Ref.get(fenceRef);

            if (Exit.isSuccess(stepExit)) {
              const outcome = stepExit.value;
              yield* controlPlane
                .settleThreadClaim({
                  fence: finalFence,
                  nextReadyKind: outcome.nextReadyKind,
                  nextReadyAtMs: outcome.nextReadyAtMs,
                })
                .pipe(
                  Effect.catchAll((err) =>
                    Effect.sync(() => {
                      config.onError?.(err, claim);
                      return "lost" as const;
                    }),
                  ),
                );
              yield* updateMetrics((m) => ({ ...m, completedTotal: m.completedTotal + 1 }));
              return { status: "settled" as const, outcome };
            }

            const failure = Cause.failureOption(stepExit.cause);
            if (Option.isSome(failure) && failure.value._tag === "LeaseLostError") {
              yield* updateMetrics((m) => ({ ...m, leaseLostTotal: m.leaseLostTotal + 1 }));
              return { status: "lease_lost" as const, error: failure.value };
            }

            // Settle non-lease-lost failures cleanly so claims do not remain stuck until TTL.
            yield* controlPlane
              .settleThreadClaim({
                fence: finalFence,
                nextReadyKind: "none",
                nextReadyAtMs: null,
              })
              .pipe(
                Effect.catchAll((err) =>
                  Effect.sync(() => {
                    config.onError?.(err, claim);
                    return "lost" as const;
                  }),
                ),
              );

            if (Option.isSome(failure) && failure.value._tag === "BrainCancelledError") {
              return { status: "cancelled" as const, reason: failure.value.reason };
            }
            if (Cause.isInterruptedOnly(stepExit.cause) || slotAbort.signal.aborted) {
              return {
                status: "cancelled" as const,
                reason: String(slotAbort.signal.reason ?? "interrupted"),
              };
            }

            const error = Option.isSome(failure) ? failure.value : Cause.squash(stepExit.cause);
            yield* updateMetrics((m) => ({ ...m, failedTotal: m.failedTotal + 1 }));
            yield* Effect.sync(() => config.onError?.(error, claim));
            return { status: "failed" as const, error };
          }),
        ),
      );

    const claimBatch = (limit: number) =>
      Effect.gen(function* () {
        yield* updateMetrics((m) => ({ ...m, pollCount: m.pollCount + 1 }));
        const ts = nowMs();
        yield* controlPlane.reclaimExpiredClaims({ nowMs: ts }).pipe(
          Effect.catchAll((err) =>
            Effect.sync(() => {
              config.onError?.(err);
              return 0;
            }),
          ),
        );
        return yield* controlPlane
          .claimReadyThreads({
            ownerId: config.ownerId,
            nowMs: ts,
            leaseTtlMs,
            limit,
            readyKinds: config.readyKinds,
          })
          .pipe(
            Effect.catchAll((err) =>
              Effect.sync(() => {
                config.onError?.(err);
                return [] as readonly ClaimedSessionThread[];
              }),
            ),
          );
      });

    const launchTrackedClaim = (
      claim: ClaimedSessionThread,
      externalSignal?: AbortSignal,
      wakeOnFinish = false,
    ) =>
      Effect.gen(function* () {
        const key = `${claim.fence.workspaceId}:${claim.fence.sessionId}:${claim.fence.threadId}:${claim.fence.attemptId}`;
        const registered = yield* Ref.modify(activeKeysRef, (current) => {
          if (current.has(key) || current.size >= maxSlots) {
            return [false, current] as const;
          }
          const next = new Set(current);
          next.add(key);
          return [true, next] as const;
        });
        if (!registered) return Option.none<Fiber.RuntimeFiber<void, never>>();

        yield* updateMetrics((m) => ({
          ...m,
          inFlight: m.inFlight + 1,
          claimedTotal: m.claimedTotal + 1,
        }));

        const fiber = yield* Effect.fork(
          executeClaim(claim, externalSignal).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                yield* Ref.update(activeKeysRef, (current) => {
                  const next = new Set(current);
                  next.delete(key);
                  return next;
                });
                yield* updateMetrics((m) => ({
                  ...m,
                  inFlight: Math.max(0, m.inFlight - 1),
                }));
                if (wakeOnFinish) {
                  yield* Queue.offer(wakeQueue, undefined);
                }
              }),
            ),
            Effect.asVoid,
          ),
        );
        return Option.some(fiber);
      });

    const drainOnce: RuntimeSlotRunner["drainOnce"] = (externalSignal) =>
      Effect.gen(function* () {
        if (externalSignal?.aborted) {
          return { claimed: 0, hasMoreHint: false };
        }
        const active = yield* Ref.get(activeKeysRef);
        const available = maxSlots - active.size;
        if (available <= 0) {
          yield* updateMetrics((m) => ({ ...m, backpressureSkips: m.backpressureSkips + 1 }));
          return { claimed: 0, hasMoreHint: true };
        }
        const claims = yield* claimBatch(available);
        if (claims.length === 0) {
          return { claimed: 0, hasMoreHint: false };
        }
        const fibers: Fiber.RuntimeFiber<void, never>[] = [];
        for (const claim of claims) {
          const launched = yield* launchTrackedClaim(claim, externalSignal, false);
          if (Option.isSome(launched)) fibers.push(launched.value);
        }
        yield* Fiber.awaitAll(fibers);
        return {
          claimed: fibers.length,
          hasMoreHint: fibers.length >= maxSlots,
        };
      });

    const runLoop: RuntimeSlotRunner["runLoop"] = (externalSignal) =>
      Effect.gen(function* () {
        const runningFibers = yield* Ref.make<Set<Fiber.RuntimeFiber<void, never>>>(new Set());
        let backoffMs = basePollIntervalMs;

        const waitUntilAborted = (signal: AbortSignal) =>
          Effect.async<void>((resume) => {
            if (signal.aborted) {
              resume(Effect.void);
              return;
            }
            const onAbort = () => resume(Effect.void);
            signal.addEventListener("abort", onAbort, { once: true });
            return Effect.sync(() => signal.removeEventListener("abort", onAbort));
          });

        const loopBody = Effect.gen(function* () {
          while (!externalSignal?.aborted) {
            // Drain any stale coalesced wake token before polling.
            yield* Queue.takeAll(wakeQueue);

            const active = yield* Ref.get(activeKeysRef);
            const available = maxSlots - active.size;
            let launchedCount = 0;

            if (available <= 0) {
              yield* updateMetrics((m) => ({
                ...m,
                backpressureSkips: m.backpressureSkips + 1,
              }));
            } else {
              const claims = yield* claimBatch(available);
              for (const claim of claims) {
                const launched = yield* launchTrackedClaim(claim, externalSignal, true);
                if (Option.isSome(launched)) {
                  launchedCount += 1;
                  const f = launched.value;
                  yield* Ref.update(runningFibers, (set) => {
                    const next = new Set(set);
                    next.add(f);
                    return next;
                  });
                  yield* Effect.forkDaemon(
                    Fiber.await(f).pipe(
                      Effect.andThen(
                        Ref.update(runningFibers, (set) => {
                          const next = new Set(set);
                          next.delete(f);
                          return next;
                        }),
                      ),
                    ),
                  );
                }
              }
            }

            if (launchedCount > 0) {
              backoffMs = basePollIntervalMs;
              const nowActive = (yield* Ref.get(activeKeysRef)).size;
              const wakePending = (yield* Queue.size(wakeQueue)) > 0;
              if (nowActive < maxSlots && wakePending) continue;
            } else {
              backoffMs = Math.min(maxPollIntervalMs, Math.round(backoffMs * 1.5));
            }

            const sleepOrWake = Effect.raceFirst(
              Queue.take(wakeQueue).pipe(Effect.asVoid),
              Effect.sleep(Duration.millis(backoffMs)),
            );
            if (externalSignal) {
              yield* Effect.raceFirst(sleepOrWake, waitUntilAborted(externalSignal));
            } else {
              yield* sleepOrWake;
            }
          }
        });

        yield* loopBody.pipe(
          Effect.ensuring(
            Effect.gen(function* () {
              const live = [...(yield* Ref.get(runningFibers))];
              if (live.length > 0) {
                yield* Fiber.interruptAll(live);
              }
            }),
          ),
        );
      });

    return {
      wake,
      executeClaim,
      drainOnce,
      runLoop,
      getMetrics: Ref.get(metricsRef),
    };
  });
}

// ---------------------------------------------------------------------------
// 5. Promise Boundary Helper (Never Leaks FiberFailure)
// ---------------------------------------------------------------------------

export async function runKernelEffect<A, E>(
  effect: Effect.Effect<A, E, never>,
  signal?: AbortSignal,
): Promise<A> {
  const exit = await Effect.runPromiseExit(effect, { signal });
  if (Exit.isSuccess(exit)) return exit.value;

  const failure = Cause.failureOption(exit.cause);
  if (Option.isSome(failure)) throw failure.value;
  if (signal?.aborted) throw signal.reason;
  throw Cause.squash(exit.cause);
}
