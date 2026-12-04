/**
 * Thin Cloudflare `RunnerHostDO` Polling & Assembly Layer (ADR 0018 / ADR 0019).
 *
 * Contains ZERO session business logic: a Durable Object acting purely as a
 * push-wake + `alarm()` + Effect.js `EffectSlotRunner` host over
 * `EventProjectionStorePort` (D1 / DO SQLite / PG / MySQL).
 */

import { Effect, Layer } from "effect";
import type {
  EventProjectionStorePort,
  SessionProjectionState,
  SessionThreadClaimFence,
  SessionThreadReadyKind,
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

export interface RunnerHostAlarmStorage {
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
}

export interface CloudflareRunnerHostOptions {
  ownerId: string;
  maxSlots: number;
  projectionStore: EventProjectionStorePort;
  alarmStorage: RunnerHostAlarmStorage;
  readyKinds?: readonly SessionThreadReadyKind[];
  leaseTtlMs?: number;
  /** Interval for steady-state fallback alarm when work might arrive without wake(). */
  idleAlarmMs?: number;
  /** Short follow-up alarm when `drainOnce()` filled all slots and more work may remain. */
  busyAlarmMs?: number;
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

export interface CloudflareRunnerHost {
  /** Called by push-wake RPC/HTTP hints AND by `DO.alarm()`. Executes one bounded pass and arms the next alarm. */
  pump(): Promise<{ claimed: number; hasMoreHint: boolean }>;
  /** Alias for push-wake RPC handlers (`wake()` triggers an immediate bounded `pump()`). */
  wake(): Promise<{ claimed: number; hasMoreHint: boolean }>;
  /** Ensures a fallback alarm is armed without blocking the caller. */
  ensureAlarmArmed(delayMs?: number): Promise<void>;
  /** Current EffectSlotRunner metrics snapshot. */
  getMetrics(): Promise<SlotRunnerMetrics>;
  /** Stop active slots gracefully during DO shutdown/eviction. */
  stop(): Promise<void>;
}

/**
 * Create a thin, stateless Cloudflare DO runner host backed by Effect.js
 * `EffectSlotRunner` and `EventProjectionStorePort`.
 */
export function createCloudflareRunnerHost(options: CloudflareRunnerHostOptions): CloudflareRunnerHost {
  const nowMs = options.nowMs ?? (() => Date.now());
  const idleAlarmMs = Math.max(250, options.idleAlarmMs ?? 5_000);
  const busyAlarmMs = Math.max(50, options.busyAlarmMs ?? 250);
  const stopAbort = new AbortController();

  const brainLayer = Layer.succeed(BrainStepExecutorPort, {
    executeStep: ({ claim, currentFence, signal }) =>
      Effect.gen(function* () {
        const fence = yield* currentFence;
        const outcome = yield* Effect.tryPromise({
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
          nextReadyKind: outcome?.nextReadyKind,
          nextReadyAtMs: outcome?.nextReadyAtMs,
        };
      }),
  });

  const layer = Layer.mergeAll(
    makeControlPlaneLayerFromProjectionStore(options.projectionStore),
    brainLayer,
    NoopEphemeralFanoutLayer,
  );

  let runnerPromise: Promise<EffectSlotRunner> | null = null;
  const getRunner = (): Promise<EffectSlotRunner> => {
    if (!runnerPromise) {
      runnerPromise = runKernelEffect(
        makeEffectSlotRunner({
          ownerId: options.ownerId,
          maxSlots: options.maxSlots,
          readyKinds: options.readyKinds,
          leaseTtlMs: options.leaseTtlMs ?? 30_000,
          nowMs,
          onError: (err, claim) => {
            options.onError?.(err, claim?.projection);
          },
        }).pipe(Effect.provide(layer)),
      );
    }
    return runnerPromise;
  };

  async function ensureAlarmArmed(delayMs = idleAlarmMs): Promise<void> {
    const target = nowMs() + Math.max(10, delayMs);
    const existing = await options.alarmStorage.getAlarm();
    if (existing === null || existing > target) {
      await options.alarmStorage.setAlarm(target);
    }
  }

  async function pump(): Promise<{ claimed: number; hasMoreHint: boolean }> {
    const runner = await getRunner();
    const result = await runKernelEffect(runner.drainOnce(stopAbort.signal), stopAbort.signal);
    if (result.hasMoreHint) {
      await ensureAlarmArmed(busyAlarmMs);
    } else if (result.claimed > 0) {
      await ensureAlarmArmed(idleAlarmMs);
    }
    return result;
  }

  return {
    pump,
    wake: pump,
    ensureAlarmArmed,
    async getMetrics() {
      const runner = await getRunner();
      return runKernelEffect(runner.getMetrics);
    },
    async stop() {
      stopAbort.abort("runner_host_stopped");
    },
  };
}
