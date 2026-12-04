/**
 * Node control-plane ADR 0018 projection & slot-runner helpers.
 *
 * 1. `IncrementalWireProjection`: folds wire events incrementally through the
 *    pure `foldSessionEvent` reducer so `DefaultNodeManagedSessionRunner` answers
 *    open-call & held-tool queries in O(1) without repeated full-history scans.
 * 2. `NodeProjectionSlotRunner`: wires `SessionSlotRunner` directly over
 *    `EventProjectionStorePort` (`SqlSessionProjectionStore`) + push-wake hints
 *    for both long-lived Node servers (`start()`) and bounded passes (`drainOnce()`).
 */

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
  SessionSlotRunner,
  type SlotLeaseFence,
} from "@open-managed-agents/session-runtime-contract/slot-runner";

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

interface NodeSlotFence extends SlotLeaseFence {
  workspaceId: string;
  sessionId: string;
  threadId: string;
}

/**
 * Node host assembly of ADR 0018's `SessionSlotRunner` over `EventProjectionStorePort`.
 * Supports continuous background execution (`start()`/`stop()`), push-wake hints (`wake()`),
 * and single bounded passes (`drainOnce()`).
 */
export class NodeProjectionSlotRunner {
  private readonly runner: SessionSlotRunner<SessionProjectionState, NodeSlotFence>;
  private unsubWake: (() => void) | null = null;

  constructor(private readonly options: NodeProjectionSlotRunnerOptions) {
    const nowMs = options.nowMs ?? (() => Date.now());
    this.runner = new SessionSlotRunner<SessionProjectionState, NodeSlotFence>({
      ownerId: options.ownerId,
      maxSlots: options.maxSlots,
      leaseTtlMs: options.leaseTtlMs ?? 30_000,
      pollIntervalMs: options.pollIntervalMs ?? 250,
      maxPollIntervalMs: options.maxPollIntervalMs ?? 2_000,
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
  }

  start(signal?: AbortSignal): void {
    if (this.options.wakeScheduler && !this.unsubWake) {
      this.unsubWake = this.options.wakeScheduler.onTarget("model", () => this.runner.wake());
    }
    this.runner.start(signal);
  }

  async stop(): Promise<void> {
    this.unsubWake?.();
    this.unsubWake = null;
    await this.runner.stop();
  }

  wake(): void {
    this.runner.wake();
  }

  drainOnce(): Promise<{ claimed: number; hasMoreHint: boolean }> {
    return this.runner.drainOnce();
  }
}
