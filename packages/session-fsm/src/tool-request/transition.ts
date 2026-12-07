import type { StepResult } from "../types";
import type { ToolRequestPoolEffect } from "./effect";
import type { ToolRequestPoolInput } from "./input";
import {
  canClaimToolRequest,
  compareToolRequestAdmissionOrder,
  decideExpiredToolRequest,
  isIdempotentToolRequest,
  isSameCompletedToolRequestFence,
  matchesToolNameFilter,
  matchesToolRequestFence,
  PRIMARY_TOOL_THREAD_ID,
  toolRequestFenceFromClaim,
  type ToolRequestPoolState,
  type ToolRequestRecord,
} from "./state";

export type ToolRequestRejectionReason =
  | "invalid_argument"
  | "enqueue_conflict"
  | "empty"
  | "fence_lost"
  | "not_found"
  | "not_completed";

function ok(
  state: ToolRequestPoolState,
  effects: readonly ToolRequestPoolEffect[],
): StepResult<ToolRequestPoolState, ToolRequestPoolEffect, ToolRequestRejectionReason> {
  return { ok: true, state, effects };
}

function reject(
  state: ToolRequestPoolState,
  reason: ToolRequestRejectionReason,
): StepResult<ToolRequestPoolState, ToolRequestPoolEffect, ToolRequestRejectionReason> {
  return { ok: false, reason, state };
}

function applyReclaimExpired(
  state: ToolRequestPoolState,
  params: {
    readonly nowMs: number;
    readonly maxAttempts?: number;
    readonly workspaceId?: string;
    readonly sessionId?: string;
  },
):
  | { readonly ok: true; readonly state: ToolRequestPoolState; readonly effects: ToolRequestPoolEffect[] }
  | { readonly ok: false; readonly reason: ToolRequestRejectionReason; readonly state: ToolRequestPoolState } {
  const maxAttempts = params.maxAttempts ?? state.maxAttempts;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts <= 0 || !Number.isFinite(params.nowMs)) {
    return { ok: false, reason: "invalid_argument", state };
  }

  const ordered = [...state.requests.values()].sort(compareToolRequestAdmissionOrder);
  const nextRequests = new Map(state.requests);
  const effects: ToolRequestPoolEffect[] = [];

  for (const request of ordered) {
    if (request.state !== "claimed" || request.claim === null) continue;
    if (params.workspaceId !== undefined && request.workspaceId !== params.workspaceId) continue;
    if (params.sessionId !== undefined && request.sessionId !== params.sessionId) continue;
    if (request.claim.leaseExpiresAtMs > params.nowMs) continue;

    const decision = decideExpiredToolRequest(request, maxAttempts);
    if (decision === "dispatched_unknown") {
      const updated: ToolRequestRecord = {
        ...request,
        state: "completed",
        claim: null,
        revision: request.revision + 1,
        result: {
          status: "failed",
          isError: true,
          outcome: "dispatched_unknown",
          completedAtMs: params.nowMs,
          idempotencyKey: request.idempotencyKey,
          publishedAtMs: null,
        },
      };
      nextRequests.set(updated.id, updated);
      effects.push({ type: "reclaimed_unknown_outcome", request: updated });
    } else if (decision === "exhausted") {
      const updated: ToolRequestRecord = {
        ...request,
        state: "completed",
        claim: null,
        revision: request.revision + 1,
        result: {
          status: "failed",
          isError: true,
          exhausted: true,
          completedAtMs: params.nowMs,
          idempotencyKey: request.idempotencyKey,
          publishedAtMs: null,
        },
      };
      nextRequests.set(updated.id, updated);
      effects.push({ type: "reclaimed_exhausted", request: updated });
    } else {
      const updated: ToolRequestRecord = {
        ...request,
        state: "queued",
        claim: null,
        revision: request.revision + 1,
        availableAtMs: params.nowMs,
      };
      nextRequests.set(updated.id, updated);
      effects.push({ type: "reclaimed_requeued", request: updated });
    }
  }

  if (effects.length === 0) {
    return { ok: true, state, effects };
  }
  return {
    ok: true,
    state: {
      ...state,
      requests: nextRequests,
    },
    effects,
  };
}

/**
 * Pure deterministic state-machine step function for a pool of durable `ToolRequest` records.
 * Enforces INV-S5 (capability/resource conflict locks & session caps), INV-S7 (lease fencing,
 * idempotent enqueue, non-idempotent `dispatched_unknown` expiry safety), and INV-L4
 * (admission-order claim barriers & head-of-line publication readiness).
 */
export function stepToolRequestPool(
  state: ToolRequestPoolState,
  input: ToolRequestPoolInput,
): StepResult<ToolRequestPoolState, ToolRequestPoolEffect, ToolRequestRejectionReason> {
  switch (input.type) {
    case "enqueue": {
      if (
        !input.id
        || !input.idempotencyKey
        || !input.workspaceId
        || !input.sessionId
        || !input.toolUseId
        || !input.toolName
        || !Number.isFinite(input.createdAtMs)
      ) {
        return reject(state, "invalid_argument");
      }
      const availableAtMs = input.availableAtMs ?? input.createdAtMs;
      if (!Number.isFinite(availableAtMs)) {
        return reject(state, "invalid_argument");
      }

      const existingId = state.idempotencyIndex.get(input.idempotencyKey);
      if (existingId !== undefined) {
        const existing = state.requests.get(existingId);
        if (!existing) {
          return reject(state, "enqueue_conflict");
        }
        if (existing.id === input.id && existing.payloadFingerprint === input.payloadFingerprint) {
          return ok(state, [{ type: "enqueue_replayed", request: existing }]);
        }
        return reject(state, "enqueue_conflict");
      }
      if (state.requests.has(input.id)) {
        return reject(state, "enqueue_conflict");
      }

      const created: ToolRequestRecord = {
        id: input.id,
        idempotencyKey: input.idempotencyKey,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        ...(input.sessionThreadId !== undefined ? { sessionThreadId: input.sessionThreadId } : {}),
        toolUseId: input.toolUseId,
        toolName: input.toolName,
        payloadFingerprint: input.payloadFingerprint,
        concurrency: input.concurrency,
        ...(input.resourceKey !== undefined ? { resourceKey: input.resourceKey } : {}),
        createdAtMs: input.createdAtMs,
        availableAtMs,
        state: "queued",
        attemptCount: 0,
        revision: 1,
        claim: null,
        result: null,
        cancelledAtMs: null,
      };
      const nextRequests = new Map(state.requests);
      nextRequests.set(created.id, created);
      const nextIdempotencyIndex = new Map(state.idempotencyIndex);
      nextIdempotencyIndex.set(created.idempotencyKey, created.id);
      return ok(
        {
          ...state,
          requests: nextRequests,
          idempotencyIndex: nextIdempotencyIndex,
        },
        [{ type: "enqueued", request: created }],
      );
    }

    case "reclaim_expired": {
      const reclaimed = applyReclaimExpired(state, input);
      if (!reclaimed.ok) return reject(state, reclaimed.reason);
      return ok(reclaimed.state, reclaimed.effects);
    }

    case "poll": {
      if (
        !input.workerId
        || !Number.isFinite(input.nowMs)
        || !Number.isSafeInteger(input.leaseTtlMs)
        || input.leaseTtlMs <= 0
      ) {
        return reject(state, "invalid_argument");
      }
      const limit = input.limit ?? 1;
      if (!Number.isSafeInteger(limit) || limit <= 0) {
        return reject(state, "invalid_argument");
      }
      if (
        input.maxSessionConcurrency !== undefined
        && (!Number.isSafeInteger(input.maxSessionConcurrency) || input.maxSessionConcurrency <= 0)
      ) {
        return reject(state, "invalid_argument");
      }
      if (
        input.maxAttempts !== undefined
        && (!Number.isSafeInteger(input.maxAttempts) || input.maxAttempts <= 0)
      ) {
        return reject(state, "invalid_argument");
      }

      let currentState = state;
      const effects: ToolRequestPoolEffect[] = [];
      if (input.skipReclaim !== true) {
        const reclaimed = applyReclaimExpired(currentState, {
          nowMs: input.nowMs,
          maxAttempts: input.maxAttempts,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
        });
        if (!reclaimed.ok) return reject(state, reclaimed.reason);
        currentState = reclaimed.state;
        effects.push(...reclaimed.effects);
      }

      const effectiveMaxSessionConcurrency = state.maxSessionConcurrency !== undefined && input.maxSessionConcurrency !== undefined
        ? Math.min(state.maxSessionConcurrency, input.maxSessionConcurrency)
        : (input.maxSessionConcurrency ?? state.maxSessionConcurrency);

      const allOrdered = [...currentState.requests.values()].sort(compareToolRequestAdmissionOrder);
      const active: ToolRequestRecord[] = allOrdered.filter((req) => req.state === "claimed");
      const queued = allOrdered.filter((req) => req.state === "queued");
      const earlierQueuedByScope = new Map<string, ToolRequestRecord[]>();
      const nextRequests = new Map(currentState.requests);
      let claimedCount = 0;

      for (const candidate of queued) {
        const scopeKey = `${candidate.workspaceId}\0${candidate.sessionId}`;
        let earlier = earlierQueuedByScope.get(scopeKey);
        if (!earlier) {
          earlier = [];
          earlierQueuedByScope.set(scopeKey, earlier);
        }

        const eligible = (input.workspaceId === undefined || candidate.workspaceId === input.workspaceId)
          && (input.sessionId === undefined || candidate.sessionId === input.sessionId)
          && matchesToolNameFilter(candidate.toolName, input)
          && candidate.availableAtMs <= input.nowMs;

        if (
          !eligible
          || claimedCount >= limit
          || !canClaimToolRequest(candidate, active, earlier, effectiveMaxSessionConcurrency)
        ) {
          earlier.push(candidate);
          continue;
        }

        const generation = candidate.attemptCount + 1;
        const claimed: ToolRequestRecord = {
          ...candidate,
          state: "claimed",
          attemptCount: generation,
          revision: candidate.revision + 1,
          claim: {
            ownerId: input.workerId,
            attemptId: `${input.workerId}:${candidate.id}:${generation}`,
            generation,
            claimedAtMs: input.nowMs,
            leaseExpiresAtMs: input.nowMs + input.leaseTtlMs,
          },
        };
        const fence = toolRequestFenceFromClaim(claimed)!;
        nextRequests.set(claimed.id, claimed);
        active.push(claimed);
        claimedCount += 1;
        effects.push({ type: "claimed", request: claimed, fence });
      }

      if (effects.length === 0) {
        return reject(currentState, "empty");
      }
      return ok(
        {
          ...currentState,
          requests: nextRequests,
        },
        effects,
      );
    }

    case "renew": {
      if (
        !Number.isFinite(input.renewedAtMs)
        || !Number.isSafeInteger(input.leaseTtlMs)
        || input.leaseTtlMs <= 0
        || !Number.isFinite(input.fence.leaseExpiresAtMs)
      ) {
        return reject(state, "invalid_argument");
      }
      const existing = state.requests.get(input.fence.requestId);
      if (
        !existing
        || existing.claim === null
        || !matchesToolRequestFence(existing, input.fence)
        || input.fence.leaseExpiresAtMs <= input.renewedAtMs
      ) {
        return reject(state, "fence_lost");
      }
      const updated: ToolRequestRecord = {
        ...existing,
        revision: existing.revision + 1,
        claim: {
          ...existing.claim,
          leaseExpiresAtMs: input.renewedAtMs + input.leaseTtlMs,
        },
      };
      const nextRequests = new Map(state.requests);
      nextRequests.set(updated.id, updated);
      const nextFence = toolRequestFenceFromClaim(updated)!;
      return ok(
        { ...state, requests: nextRequests },
        [{ type: "renewed", fence: nextFence, request: updated }],
      );
    }

    case "complete": {
      if (
        !Number.isFinite(input.completedAtMs)
        || !Number.isFinite(input.fence.leaseExpiresAtMs)
      ) {
        return reject(state, "invalid_argument");
      }
      const existing = state.requests.get(input.fence.requestId);
      if (!existing) {
        return reject(state, "fence_lost");
      }
      if (existing.state === "completed" && existing.result !== null) {
        if (isSameCompletedToolRequestFence(existing, input.fence)) {
          return ok(state, [{ type: "complete_replayed", request: existing }]);
        }
        return reject(state, "fence_lost");
      }
      if (
        !matchesToolRequestFence(existing, input.fence)
        || input.fence.leaseExpiresAtMs <= input.completedAtMs
      ) {
        return reject(state, "fence_lost");
      }
      if (input.exhausted === true && !isIdempotentToolRequest(existing)) {
        return reject(state, "invalid_argument");
      }
      const completed: ToolRequestRecord = {
        ...existing,
        state: "completed",
        claim: null,
        revision: existing.revision + 1,
        result: {
          status: input.status,
          isError: input.isError,
          ...(input.outcome !== undefined ? { outcome: input.outcome } : {}),
          ...(input.exhausted !== undefined ? { exhausted: input.exhausted } : {}),
          completedAtMs: input.completedAtMs,
          idempotencyKey: existing.idempotencyKey,
          completedByAttemptId: input.fence.attemptId,
          completedByGeneration: input.fence.generation,
          publishedAtMs: null,
        },
      };
      const nextRequests = new Map(state.requests);
      nextRequests.set(completed.id, completed);
      return ok(
        { ...state, requests: nextRequests },
        [{ type: "completed", request: completed }],
      );
    }

    case "cancel": {
      if (!Number.isFinite(input.cancelledAtMs)) {
        return reject(state, "invalid_argument");
      }
      const existing = state.requests.get(input.requestId);
      if (!existing) {
        return reject(state, "not_found");
      }
      if (existing.state === "completed" || existing.state === "cancelled") {
        return ok(state, [{ type: "already_settled", request: existing }]);
      }
      if (existing.state === "claimed") {
        if (
          !input.fence
          || !Number.isFinite(input.fence.leaseExpiresAtMs)
          || !matchesToolRequestFence(existing, input.fence)
          || input.fence.leaseExpiresAtMs <= input.cancelledAtMs
        ) {
          return reject(state, "fence_lost");
        }
      }
      const cancelled: ToolRequestRecord = {
        ...existing,
        state: "cancelled",
        claim: null,
        cancelledAtMs: input.cancelledAtMs,
        revision: existing.revision + 1,
      };
      const nextRequests = new Map(state.requests);
      nextRequests.set(cancelled.id, cancelled);
      return ok(
        { ...state, requests: nextRequests },
        [{ type: "cancelled", request: cancelled }],
      );
    }

    case "cancel_session": {
      if (!Number.isFinite(input.cancelledAtMs)) {
        return reject(state, "invalid_argument");
      }
      const ordered = [...state.requests.values()].sort(compareToolRequestAdmissionOrder);
      const nextRequests = new Map(state.requests);
      const effects: ToolRequestPoolEffect[] = [];

      for (const request of ordered) {
        if (request.workspaceId !== input.workspaceId || request.sessionId !== input.sessionId) continue;
        if (
          input.sessionThreadId !== undefined
          && (request.sessionThreadId ?? PRIMARY_TOOL_THREAD_ID) !== input.sessionThreadId
        ) {
          continue;
        }
        if (request.state !== "queued" && request.state !== "claimed") continue;
        const cancelled: ToolRequestRecord = {
          ...request,
          state: "cancelled",
          claim: null,
          cancelledAtMs: input.cancelledAtMs,
          revision: request.revision + 1,
        };
        nextRequests.set(cancelled.id, cancelled);
        effects.push({ type: "cancelled", request: cancelled });
      }

      if (effects.length === 0) {
        return ok(state, effects);
      }
      return ok({ ...state, requests: nextRequests }, effects);
    }

    case "mark_published": {
      if (!Number.isFinite(input.publishedAtMs)) {
        return reject(state, "invalid_argument");
      }
      const existing = state.requests.get(input.requestId);
      if (!existing || existing.state !== "completed" || existing.result === null) {
        return reject(state, "not_completed");
      }
      if (existing.result.publishedAtMs !== null) {
        return ok(state, [{ type: "already_published", request: existing }]);
      }
      const published: ToolRequestRecord = {
        ...existing,
        revision: existing.revision + 1,
        result: {
          ...existing.result,
          publishedAtMs: input.publishedAtMs,
        },
      };
      const nextRequests = new Map(state.requests);
      nextRequests.set(published.id, published);
      return ok(
        { ...state, requests: nextRequests },
        [{ type: "published", request: published }],
      );
    }
  }
}
