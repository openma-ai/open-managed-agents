/**
 * Effect.js Stateless Brain Kernel & Harness Layer Adapters (ADR 0019).
 *
 * Bridges any `HarnessInterface` (e.g. `PiHarness`) and `HarnessRuntime` into
 * `@open-managed-agents/session-runtime-contract/runtime-kernel`:
 * - `makeCoalescedHarnessStreamBridge`: maps `HarnessRuntime`'s 9 transient
 *   `broadcast*` streaming callbacks into `TransientDeltaFrame` emissions so
 *   100-200ms of token deltas coalesce into a single Control Plane RPC batch.
 * - `makeBrainStepExecutorLayer`: wraps host step preparation + `HarnessInterface.run`
 *   behind `BrainStepExecutorPort`, enforcing pure `decideSessionStep` guards,
 *   structured cancellation (`BrainCancelledError`), and typed step errors (`BrainStepError`).
 * - `runStatelessBrainStep`: runs one fenced Brain step end-to-end inside a
 *   `RuntimeSlotRunner` with scoped lease heartbeat, coalesced fanout, and deterministic settle.
 */

import { Effect, Layer } from "effect";
import {
  decideSessionStep,
  PRIMARY_SESSION_THREAD_ID,
  type ClaimedSessionThread,
  type SessionStepDecision,
  type SessionThreadReadyKind,
} from "@open-managed-agents/session-runtime-contract/projection";
import {
  BrainCancelledError,
  BrainStepError,
  BrainStepExecutorPort,
  EphemeralFanoutPort,
  LeaseLostError,
  makeRuntimeSlotRunner,
  runKernelEffect,
  SessionControlPlanePort,
  type BrainStepContext,
  type BrainStepOutcome,
  type TransientDeltaFrame,
} from "@open-managed-agents/session-runtime-contract/runtime-kernel";
import type { HarnessRuntime } from "./interface";

export type HarnessStreamCallbacks = Pick<
  HarnessRuntime,
  | "broadcastStreamStart"
  | "broadcastChunk"
  | "broadcastStreamEnd"
  | "broadcastThinkingStart"
  | "broadcastThinkingChunk"
  | "broadcastThinkingEnd"
  | "broadcastToolInputStart"
  | "broadcastToolInputChunk"
  | "broadcastToolInputEnd"
>;

/**
 * Bridge `HarnessRuntime`'s Promise-based transient streaming hooks into the
 * Effect coalescing fanout emitter. Zero changes required in `pi-loop.ts`.
 */
export function makeCoalescedHarnessStreamBridge(input: {
  readonly threadId?: string;
  readonly emitDelta: (frame: TransientDeltaFrame) => Effect.Effect<void>;
  readonly signal?: AbortSignal;
}): HarnessStreamCallbacks {
  const threadId = input.threadId ?? PRIMARY_SESSION_THREAD_ID;
  const emit = (frame: TransientDeltaFrame): Promise<void> =>
    runKernelEffect(input.emitDelta(frame), input.signal).catch(() => undefined);

  return {
    broadcastStreamStart: (messageId) =>
      emit({ type: "message_start", messageId, threadId }),
    broadcastChunk: (messageId, delta) =>
      emit({ type: "message_delta", messageId, threadId, delta }),
    broadcastStreamEnd: (messageId, status, errorText) =>
      emit({
        type: "message_end",
        messageId,
        threadId,
        status,
        ...(errorText !== undefined ? { errorText } : {}),
      }),
    broadcastThinkingStart: (thinkingId) =>
      emit({ type: "thinking_start", thinkingId, threadId }),
    broadcastThinkingChunk: (thinkingId, delta) =>
      emit({ type: "thinking_delta", thinkingId, threadId, delta }),
    broadcastThinkingEnd: (thinkingId, status) =>
      emit({ type: "thinking_end", thinkingId, threadId, status }),
    broadcastToolInputStart: (toolUseId, toolName) =>
      emit({
        type: "tool_input_start",
        toolUseId,
        ...(toolName !== undefined ? { toolName } : {}),
        threadId,
      }),
    broadcastToolInputChunk: (toolUseId, delta) =>
      emit({ type: "tool_input_delta", toolUseId, threadId, delta }),
    broadcastToolInputEnd: (toolUseId, status) =>
      emit({ type: "tool_input_end", toolUseId, threadId, status }),
  };
}

export interface HostBrainStepInput {
  readonly claim: ClaimedSessionThread;
  readonly decision: SessionStepDecision;
  readonly signal: AbortSignal;
  readonly streamCallbacks: HarnessStreamCallbacks;
  readonly flushDeltas: () => Promise<void>;
}

export interface HostBrainStepResult {
  readonly nextReadyKind?: SessionThreadReadyKind;
  readonly nextReadyAtMs?: number | null;
  readonly pendingDispatches?: readonly string[];
  readonly pendingConfirmations?: readonly string[];
}

export interface BrainStepExecutorAdapterOptions {
  /**
   * Execute one bounded Brain step for a runnable decision (`call_model`,
   * `evaluate_outcome`, or `compact`). Non-runnable decisions (`idle`,
   * `await_tools`, `await_client`, `terminated`) short-circuit cleanly before
   * invoking this callback.
   */
  readonly runStep: (input: HostBrainStepInput) => Promise<HostBrainStepResult | void>;
  /** Optional classifier for retryable model/provider failures. */
  readonly isRetryableError?: (error: unknown) => boolean;
}

function isRunnableDecision(
  decision: SessionStepDecision,
): decision is Extract<
  SessionStepDecision,
  { type: "call_model" | "evaluate_outcome" | "compact" }
> {
  return (
    decision.type === "call_model" ||
    decision.type === "evaluate_outcome" ||
    decision.type === "compact"
  );
}

/**
 * Wrap a host step runner (Node `DefaultNodeManagedSessionRunner`, Cloudflare
 * Queue Brain Worker, or tests) into a typed `BrainStepExecutorPort` Effect `Layer`.
 */
export function makeBrainStepExecutorLayer(
  options: BrainStepExecutorAdapterOptions,
): Layer.Layer<BrainStepExecutorPort> {
  return Layer.succeed(BrainStepExecutorPort, {
    executeStep: (ctx: BrainStepContext) =>
      Effect.gen(function* () {
        const { claim, signal, emitDelta, flushDeltas } = ctx;
        const { workspaceId, sessionId, threadId } = claim.fence;

        if (signal.aborted) {
          return yield* Effect.fail(
            new BrainCancelledError({
              workspaceId,
              sessionId,
              threadId,
              reason: String(signal.reason ?? "aborted"),
            }),
          );
        }

        const decision = decideSessionStep(claim.projection);
        if (!isRunnableDecision(decision)) {
          return {
            nextReadyKind: "none" as const,
            nextReadyAtMs: null,
            yieldedForTools: decision.type === "await_tools",
            yieldedForClient: decision.type === "await_client",
          } satisfies BrainStepOutcome;
        }

        const streamCallbacks = makeCoalescedHarnessStreamBridge({
          threadId,
          emitDelta,
          signal,
        });

        const result = yield* Effect.tryPromise({
          try: () =>
            options.runStep({
              claim,
              decision,
              signal,
              streamCallbacks,
              flushDeltas: () => runKernelEffect(flushDeltas),
            }),
          catch: (error) => {
            if (error instanceof LeaseLostError) return error;
            if (signal.aborted) {
              return new BrainCancelledError({
                workspaceId,
                sessionId,
                threadId,
                reason: String(signal.reason ?? "aborted"),
              });
            }
            return new BrainStepError({
              workspaceId,
              sessionId,
              threadId,
              reason: error instanceof Error ? error.message : String(error),
              cause: error,
              retryable: options.isRetryableError?.(error) ?? false,
            });
          },
        });

        yield* flushDeltas;

        const yieldedForTools = (result?.pendingDispatches?.length ?? 0) > 0;
        const yieldedForClient = (result?.pendingConfirmations?.length ?? 0) > 0;
        const nextReadyKind: SessionThreadReadyKind =
          result?.nextReadyKind ??
          (yieldedForTools || yieldedForClient ? "none" : "none");

        return {
          nextReadyKind,
          nextReadyAtMs: result?.nextReadyAtMs ?? null,
          yieldedForTools,
          yieldedForClient,
        } satisfies BrainStepOutcome;
      }),
  });
}

/**
 * Execute one pre-claimed stateless Brain step with scoped lease heartbeat,
 * coalesced transient delta fanout, and deterministic claim settlement.
 */
export function runStatelessBrainStep(input: {
  readonly ownerId: string;
  readonly claim: ClaimedSessionThread;
  readonly leaseTtlMs?: number;
  readonly fanoutFlushIntervalMs?: number;
  readonly fanoutMessageFlushIntervalMs?: number;
  readonly fanoutThinkingFlushIntervalMs?: number;
  readonly fanoutInitialHasSubscribers?: boolean;
  readonly fanoutSkipDeltasWhenNoSubscribers?: boolean;
  readonly fanoutNoSubscribersProbeIntervalMs?: number;
  readonly fanoutMaxBufferedFrames?: number;
  readonly nowMs?: () => number;
  readonly signal?: AbortSignal;
  readonly onError?: (error: unknown, claim?: ClaimedSessionThread) => void;
}): Effect.Effect<
  | { readonly status: "settled"; readonly outcome: BrainStepOutcome }
  | { readonly status: "lease_lost"; readonly error: LeaseLostError }
  | { readonly status: "cancelled"; readonly reason: string }
  | { readonly status: "failed"; readonly error: unknown },
  never,
  SessionControlPlanePort | BrainStepExecutorPort | EphemeralFanoutPort
> {
  return Effect.gen(function* () {
    const runner = yield* makeRuntimeSlotRunner({
      ownerId: input.ownerId,
      maxSlots: 1,
      leaseTtlMs: input.leaseTtlMs,
      fanoutFlushIntervalMs: input.fanoutFlushIntervalMs,
      fanoutMessageFlushIntervalMs: input.fanoutMessageFlushIntervalMs,
      fanoutThinkingFlushIntervalMs: input.fanoutThinkingFlushIntervalMs,
      fanoutInitialHasSubscribers: input.fanoutInitialHasSubscribers,
      fanoutSkipDeltasWhenNoSubscribers: input.fanoutSkipDeltasWhenNoSubscribers,
      fanoutNoSubscribersProbeIntervalMs: input.fanoutNoSubscribersProbeIntervalMs,
      fanoutMaxBufferedFrames: input.fanoutMaxBufferedFrames,
      nowMs: input.nowMs,
      onError: input.onError,
    });
    return yield* runner.executeClaim(input.claim, input.signal);
  });
}
