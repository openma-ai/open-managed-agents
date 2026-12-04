/**
 * Thin Cloudflare `RunnerHostDO` Polling & Assembly Layer (ADR 0018 §5).
 *
 * Contains ZERO session business logic: a Durable Object acting purely as a
 * push-wake + `alarm()` + `SessionSlotRunner` host over `EventProjectionStorePort`
 * (D1 / SQLite / PG / MySQL). Identical execution kernel to Node and Vercel.
 */

import type {
  EventProjectionStorePort,
  SessionProjectionState,
  SessionThreadClaimFence,
  SessionThreadReadyKind,
} from "@open-managed-agents/session-runtime-contract/projection";
import {
  SessionSlotRunner,
  type SlotLeaseFence,
} from "@open-managed-agents/session-runtime-contract/slot-runner";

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

interface CfSlotFence extends SlotLeaseFence {
  workspaceId: string;
  sessionId: string;
  threadId: string;
}

export interface CloudflareRunnerHost {
  /** Called by push-wake RPC/HTTP hints AND by `DO.alarm()`. Executes one bounded pass and arms the next alarm. */
  pump(): Promise<{ claimed: number; hasMoreHint: boolean }>;
  /** Alias for push-wake RPC handlers (`wake()` triggers an immediate bounded `pump()`). */
  wake(): Promise<{ claimed: number; hasMoreHint: boolean }>;
  /** Ensures a fallback alarm is armed without blocking the caller. */
  ensureAlarmArmed(delayMs?: number): Promise<void>;
  /** Stop active slots gracefully during DO shutdown/eviction. */
  stop(): Promise<void>;
}

/**
 * Create a thin, stateless Cloudflare DO runner host backed by `SessionSlotRunner`
 * and `EventProjectionStorePort`.
 */
export function createCloudflareRunnerHost(options: CloudflareRunnerHostOptions): CloudflareRunnerHost {
  const nowMs = options.nowMs ?? (() => Date.now());
  const idleAlarmMs = Math.max(250, options.idleAlarmMs ?? 5_000);
  const busyAlarmMs = Math.max(50, options.busyAlarmMs ?? 250);

  const runner = new SessionSlotRunner<SessionProjectionState, CfSlotFence>({
    ownerId: options.ownerId,
    maxSlots: options.maxSlots,
    leaseTtlMs: options.leaseTtlMs ?? 30_000,
    nowMs,
    claim: async ({ ownerId, limit, nowMs: ts, leaseTtlMs }) => {
      await options.projectionStore.reclaimExpiredClaims({ nowMs: ts });
      const res = await options.projectionStore.claimReadyThreads({
        ownerId,
        nowMs: ts,
        leaseTtlMs,
        limit,
        readyKinds: options.readyKinds,
      });
      if (res.type === "empty") return [];
      return res.claims.map((c) => ({
        item: c.projection,
        fence: {
          id: `${c.fence.workspaceId}:${c.fence.sessionId}:${c.fence.threadId}`,
          ...c.fence,
        },
      }));
    },
    renew: async ({ fence, nowMs: ts, leaseTtlMs }) => {
      const res = await options.projectionStore.renewThreadClaim({ fence, nowMs: ts, leaseTtlMs });
      if (res.type === "lost") return { type: "lost" };
      return { type: "renewed", fence: { id: fence.id, ...res.fence } };
    },
    execute: async ({ item }, { signal, currentFence }) => {
      try {
        const outcome = await options.executeStep(item, {
          fence: currentFence(),
          signal,
        });
        await options.projectionStore.settleThreadClaim({
          fence: currentFence(),
          nextReadyKind: outcome?.nextReadyKind,
          nextReadyAtMs: outcome?.nextReadyAtMs,
        });
      } catch (error) {
        await options.projectionStore.settleThreadClaim({
          fence: currentFence(),
          nextReadyKind: "none",
          nextReadyAtMs: null,
        });
        throw error;
      }
    },
    onError: (err, claim) => {
      options.onError?.(err, claim?.item);
    },
  });

  async function ensureAlarmArmed(delayMs = idleAlarmMs): Promise<void> {
    const target = nowMs() + Math.max(10, delayMs);
    const existing = await options.alarmStorage.getAlarm();
    if (existing === null || existing > target) {
      await options.alarmStorage.setAlarm(target);
    }
  }

  async function pump(): Promise<{ claimed: number; hasMoreHint: boolean }> {
    const result = await runner.drainOnce();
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
    stop: () => runner.stop(),
  };
}
