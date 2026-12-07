/**
 * Ring 2: Event-Sourced Session Projection Ports & Reference In-Memory Adapter (ADR 0018).
 *
 * Pure Ring-1 types, reducer (`foldSessionEvent`), decision (`decideSessionStep`),
 * and executable invariants live in `@open-managed-agents/session-fsm/session-projection`.
 * This module re-exports them untouched and provides the minimal platform Ports +
 * in-memory adapter for local agents and tests.
 */

import {
  PRIMARY_SESSION_THREAD_ID,
  assertSessionProjectionInvariants,
  cloneSessionProjectionState,
  emptySessionProjectionState,
  foldSessionEvents,
  type SessionProjectionEvent,
  type SessionProjectionState,
  type SessionThreadClaimFence,
  type SessionThreadReadyKind,
  type SessionOpenCall,
  type SessionOpenCallLane,
  type SessionOpenCallState,
  type WakeTarget,
} from "@open-managed-agents/session-fsm/session-projection";

export interface WakeScope {
  workspaceId: string;
  sessionId: string;
  threadId?: string;
}

export {
  FsmInvariantError,
  type InvariantId,
  type InvariantViolation,
  type StepResult,
} from "@open-managed-agents/session-fsm/types";
export {
  PRIMARY_SESSION_THREAD_ID,
  activeOutcomeFromProjection,
  assertSessionProjectionInvariants,
  checkSessionProjectionFsmInvariants,
  checkSessionProjectionInvariants,
  cloneSessionProjectionState,
  decideSessionStep,
  emptySessionProjectionState,
  emptySessionThreadProjection,
  foldSessionEvent,
  foldSessionEvents,
  hashSessionProjectionDiscreteState,
  initialSessionProjectionFsmState,
  openBatchToolCallsFromProjection,
  projectionEventThreadId,
  rebuildSessionProjection,
  shouldAppendWorkerAgentResultFromProjection,
  stepSessionProjection,
} from "@open-managed-agents/session-fsm/session-projection";
export type {
  SessionOpenCall,
  SessionOpenCallKind,
  SessionOpenCallLane,
  SessionOpenCallState,
  SessionProjectionClaimState,
  SessionProjectionDelta,
  SessionProjectionEffect,
  SessionProjectionEvent,
  SessionProjectionFsmInput,
  SessionProjectionFsmState,
  SessionProjectionRejectionReason,
  SessionProjectionState,
  SessionStepDecision,
  SessionThreadClaimFence,
  SessionThreadPhase,
  SessionThreadProjection,
  SessionThreadReadyKind,
  SessionUsageTotals,
  WakeTarget,
} from "@open-managed-agents/session-fsm/session-projection";

// ============================================================================
// Minimal 3 Core Platform Ports (+ Optional StreamFanoutPort) — ADR 0018 §7
// ============================================================================

export interface ClaimedSessionThread {
  projection: SessionProjectionState;
  fence: SessionThreadClaimFence;
}

export type ClaimReadyThreadResult =
  | { type: "empty" }
  | { type: "claimed"; claims: ClaimedSessionThread[] };

export type RenewThreadClaimResult =
  | { type: "renewed"; fence: SessionThreadClaimFence }
  | { type: "lost" };

export type SettleThreadClaimResult =
  | { type: "settled" }
  | { type: "lost" };

/**
 * Core Port 1: Storage boundary for Event Log + Projection Index Tables.
 * Implemented identically across Cloudflare D1, Node SQLite, PostgreSQL, and MySQL.
 */
export interface EventProjectionStorePort {
  /** Load the projection for one thread, or null if not yet materialized. */
  load(scope: {
    workspaceId: string;
    sessionId: string;
    threadId?: string;
  }): Promise<SessionProjectionState | null>;

  /** Fold newly committed events into the projection tables atomically (idempotent by `appliedSeq`). */
  applyEvents(
    scope: { workspaceId: string; sessionId: string; threadId?: string },
    events: readonly SessionProjectionEvent[],
  ): Promise<SessionProjectionState>;

  /** Claim up to `limit` runnable thread projections (`ready_kind != 'none'`). */
  claimReadyThreads(input: {
    ownerId: string;
    nowMs: number;
    leaseTtlMs: number;
    limit?: number;
    readyKinds?: readonly SessionThreadReadyKind[];
    workspaceId?: string;
    sessionId?: string;
  }): Promise<ClaimReadyThreadResult>;

  /** Extend the active lease on a claimed thread projection. */
  renewThreadClaim(input: {
    fence: SessionThreadClaimFence;
    nowMs: number;
    leaseTtlMs: number;
  }): Promise<RenewThreadClaimResult>;

  /** Release/settle a claimed thread projection after committing output events. */
  settleThreadClaim(input: {
    fence: SessionThreadClaimFence;
    nextReadyKind?: SessionThreadReadyKind;
    nextReadyAtMs?: number | null;
  }): Promise<SettleThreadClaimResult>;

  /** Reclaim expired leases so another runner slot can pick them up. */
  reclaimExpiredClaims(input: {
    nowMs: number;
    workspaceId?: string;
    sessionId?: string;
  }): Promise<number>;

  /** Drop projection rows for a session (used for rebuild verification and cleanup). */
  clearSession(scope: { workspaceId: string; sessionId: string }): Promise<void>;
}

/** Core Port 2: Best-effort push wake + steady-state polling driver. */
export interface WakeSchedulerPort {
  wake(target: WakeTarget, scope?: WakeScope): Promise<void> | void;
}

/** Core Port 3: Single-step streaming model execution boundary. */
export interface ModelStreamPort<Request = unknown, Chunk = unknown> {
  stream(request: Request, signal: AbortSignal): AsyncIterable<Chunk>;
}

/** Optional ephemeral UI fanout port (non-authoritative live token chunks). */
export interface StreamFanoutPort {
  emit(scope: WakeScope, frame: unknown): Promise<void> | void;
}

// ============================================================================
// Reference In-Memory / In-Process Port Implementations (Local Agent & Tests)
// ============================================================================

interface StoredThreadProjectionRow {
  state: SessionProjectionState;
  claimOwnerId: string | null;
  claimAttemptId: string | null;
  claimGeneration: number;
  claimExpiresAtMs: number | null;
}

function threadScopeKey(workspaceId: string, sessionId: string, threadId: string): string {
  return `${workspaceId}\0${sessionId}\0${threadId}`;
}

function cmpLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Zero-dependency in-memory `EventProjectionStorePort`.
 * Used by unit tests AND zero-DB local agent / embedded `pi-bot` sessions.
 */
export class InMemoryEventProjectionStore implements EventProjectionStorePort {
  private readonly rows = new Map<string, StoredThreadProjectionRow>();
  private attemptCounter = 0;

  async load(scope: {
    workspaceId: string;
    sessionId: string;
    threadId?: string;
  }): Promise<SessionProjectionState | null> {
    const key = threadScopeKey(scope.workspaceId, scope.sessionId, scope.threadId ?? PRIMARY_SESSION_THREAD_ID);
    const row = this.rows.get(key);
    return row ? cloneSessionProjectionState(row.state) : null;
  }

  async applyEvents(
    scope: { workspaceId: string; sessionId: string; threadId?: string },
    events: readonly SessionProjectionEvent[],
  ): Promise<SessionProjectionState> {
    const threadId = scope.threadId ?? PRIMARY_SESSION_THREAD_ID;
    const key = threadScopeKey(scope.workspaceId, scope.sessionId, threadId);
    let row = this.rows.get(key);
    if (!row) {
      row = {
        state: emptySessionProjectionState({
          workspaceId: scope.workspaceId,
          sessionId: scope.sessionId,
          threadId,
        }),
        claimOwnerId: null,
        claimAttemptId: null,
        claimGeneration: 0,
        claimExpiresAtMs: null,
      };
      this.rows.set(key, row);
    }
    const folded = foldSessionEvents(row.state, events);
    assertSessionProjectionInvariants(folded.state);
    row.state = folded.state;
    return cloneSessionProjectionState(row.state);
  }

  async claimReadyThreads(input: {
    ownerId: string;
    nowMs: number;
    leaseTtlMs: number;
    limit?: number;
    readyKinds?: readonly SessionThreadReadyKind[];
    workspaceId?: string;
    sessionId?: string;
  }): Promise<ClaimReadyThreadResult> {
    const limit = Math.max(1, input.limit ?? 1);
    const allowedKinds = input.readyKinds ? new Set(input.readyKinds) : null;
    const candidates: StoredThreadProjectionRow[] = [];

    for (const row of this.rows.values()) {
      const t = row.state.thread;
      if (t.phase === "terminated") continue;
      if (input.workspaceId !== undefined && t.workspaceId !== input.workspaceId) continue;
      if (input.sessionId !== undefined && t.sessionId !== input.sessionId) continue;
      if (t.readyKind === "none") continue;
      if (allowedKinds && !allowedKinds.has(t.readyKind)) continue;
      if (t.readyAtMs !== null && t.readyAtMs > input.nowMs) continue;
      const leaseActive = row.claimOwnerId !== null
        && row.claimExpiresAtMs !== null
        && row.claimExpiresAtMs > input.nowMs;
      if (leaseActive) continue;
      candidates.push(row);
    }

    candidates.sort((a, b) => {
      const ta = a.state.thread;
      const tb = b.state.thread;
      return (
        (ta.readyAtMs ?? 0) - (tb.readyAtMs ?? 0)
        || cmpLex(ta.workspaceId, tb.workspaceId)
        || cmpLex(ta.sessionId, tb.sessionId)
        || cmpLex(ta.threadId, tb.threadId)
      );
    });

    const claimed: ClaimedSessionThread[] = [];
    for (const row of candidates.slice(0, limit)) {
      this.attemptCounter += 1;
      row.claimGeneration += 1;
      row.claimOwnerId = input.ownerId;
      row.claimAttemptId = `att_${this.attemptCounter}`;
      row.claimExpiresAtMs = input.nowMs + Math.max(1, input.leaseTtlMs);
      claimed.push({
        projection: cloneSessionProjectionState(row.state),
        fence: {
          workspaceId: row.state.thread.workspaceId,
          sessionId: row.state.thread.sessionId,
          threadId: row.state.thread.threadId,
          ownerId: row.claimOwnerId,
          attemptId: row.claimAttemptId,
          generation: row.claimGeneration,
          leaseExpiresAtMs: row.claimExpiresAtMs,
        },
      });
    }

    return claimed.length === 0 ? { type: "empty" } : { type: "claimed", claims: claimed };
  }

  async renewThreadClaim(input: {
    fence: SessionThreadClaimFence;
    nowMs: number;
    leaseTtlMs: number;
  }): Promise<RenewThreadClaimResult> {
    const key = threadScopeKey(input.fence.workspaceId, input.fence.sessionId, input.fence.threadId);
    const row = this.rows.get(key);
    if (
      !row
      || row.claimOwnerId !== input.fence.ownerId
      || row.claimAttemptId !== input.fence.attemptId
      || row.claimGeneration !== input.fence.generation
      || row.claimExpiresAtMs === null
      || row.claimExpiresAtMs <= input.nowMs
    ) {
      return { type: "lost" };
    }
    row.claimExpiresAtMs = input.nowMs + Math.max(1, input.leaseTtlMs);
    return {
      type: "renewed",
      fence: {
        ...input.fence,
        leaseExpiresAtMs: row.claimExpiresAtMs,
      },
    };
  }

  async settleThreadClaim(input: {
    fence: SessionThreadClaimFence;
    nextReadyKind?: SessionThreadReadyKind;
    nextReadyAtMs?: number | null;
  }): Promise<SettleThreadClaimResult> {
    const key = threadScopeKey(input.fence.workspaceId, input.fence.sessionId, input.fence.threadId);
    const row = this.rows.get(key);
    if (
      !row
      || row.claimOwnerId !== input.fence.ownerId
      || row.claimAttemptId !== input.fence.attemptId
      || row.claimGeneration !== input.fence.generation
    ) {
      return { type: "lost" };
    }
    row.claimOwnerId = null;
    row.claimAttemptId = null;
    row.claimExpiresAtMs = null;

    const t = row.state.thread;
    if (t.phase === "terminated" || t.phase === "requires_action") {
      t.readyKind = "none";
      t.readyAtMs = null;
    } else if (input.nextReadyKind !== undefined) {
      const blockedByOpenCalls = t.openWorkerCount > 0 || t.openClientCount > 0;
      const missingOutcome = input.nextReadyKind === "outcome" && t.activeOutcomeId === null;
      const nextKind = blockedByOpenCalls || missingOutcome ? "none" : input.nextReadyKind;
      t.readyKind = nextKind;
      if (nextKind === "none") {
        t.readyAtMs = null;
      } else if (input.nextReadyAtMs !== undefined) {
        t.readyAtMs = input.nextReadyAtMs;
      }
    } else if (input.nextReadyAtMs !== undefined) {
      if (t.readyKind !== "none") {
        t.readyAtMs = input.nextReadyAtMs;
      } else if (input.nextReadyAtMs === null) {
        t.readyAtMs = null;
      }
    }
    assertSessionProjectionInvariants(row.state);
    return { type: "settled" };
  }

  async reclaimExpiredClaims(input: {
    nowMs: number;
    workspaceId?: string;
    sessionId?: string;
  }): Promise<number> {
    let reclaimed = 0;
    for (const row of this.rows.values()) {
      const t = row.state.thread;
      if (input.workspaceId !== undefined && t.workspaceId !== input.workspaceId) continue;
      if (input.sessionId !== undefined && t.sessionId !== input.sessionId) continue;
      if (row.claimOwnerId !== null && row.claimExpiresAtMs !== null && row.claimExpiresAtMs <= input.nowMs) {
        row.claimOwnerId = null;
        row.claimAttemptId = null;
        row.claimExpiresAtMs = null;
        reclaimed += 1;
      }
    }
    return reclaimed;
  }

  async clearSession(scope: { workspaceId: string; sessionId: string }): Promise<void> {
    for (const [key, row] of this.rows) {
      if (row.state.thread.workspaceId === scope.workspaceId && row.state.thread.sessionId === scope.sessionId) {
        this.rows.delete(key);
      }
    }
  }

  /** Inspect all open calls across a session or thread (useful for local tool workers and tests). */
  listOpenCalls(filter?: {
    workspaceId?: string;
    sessionId?: string;
    threadId?: string;
    lane?: SessionOpenCallLane;
    state?: SessionOpenCallState;
  }): SessionOpenCall[] {
    const out: SessionOpenCall[] = [];
    for (const row of this.rows.values()) {
      const t = row.state.thread;
      if (filter?.workspaceId !== undefined && t.workspaceId !== filter.workspaceId) continue;
      if (filter?.sessionId !== undefined && t.sessionId !== filter.sessionId) continue;
      if (filter?.threadId !== undefined && t.threadId !== filter.threadId) continue;
      for (const call of row.state.openCalls.values()) {
        if (filter?.lane !== undefined && call.lane !== filter.lane) continue;
        if (filter?.state !== undefined && call.state !== filter.state) continue;
        out.push({ ...call });
      }
    }
    return out;
  }
}

/**
 * In-process `WakeSchedulerPort` for single-process local agents, `pi-bot`,
 * and Node hosts: fans out wake hints directly to subscribed `SessionSlotRunner`s.
 */
export class InProcessWakeScheduler implements WakeSchedulerPort {
  private readonly listeners = new Set<(target: WakeTarget, scope?: WakeScope) => void>();

  wake(target: WakeTarget, scope?: WakeScope): void {
    for (const listener of this.listeners) {
      try {
        listener(target, scope);
      } catch {
        // Wake listeners are best-effort hints; polling remains the safety net.
      }
    }
  }

  subscribe(listener: (target: WakeTarget, scope?: WakeScope) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onTarget(target: WakeTarget, listener: (scope?: WakeScope) => void): () => void {
    return this.subscribe((fired, scope) => {
      if (fired === target) listener(scope);
    });
  }
}

/**
 * In-process `StreamFanoutPort` for live UI / CLI / `pi-bot` event streaming.
 */
export class InProcessStreamFanout implements StreamFanoutPort {
  private readonly listeners = new Set<(scope: WakeScope, frame: unknown) => void>();

  emit(scope: WakeScope, frame: unknown): void {
    for (const listener of this.listeners) {
      try {
        listener(scope, frame);
      } catch {
        // Ephemeral UI listeners cannot fail harness execution.
      }
    }
  }

  subscribe(listener: (scope: WakeScope, frame: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
