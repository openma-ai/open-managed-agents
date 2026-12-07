import type { StepResult } from "../types";
import type { EnvironmentWorkPoolEffect } from "./effect";
import type { EnvironmentWorkPoolInput } from "./input";
import {
  DEFAULT_ENVIRONMENT_WORK_HEARTBEAT_TTL_SECONDS,
  environmentWorkKey,
  environmentWorkWorkerKey,
  isConsumableEnvironmentWorkState,
  isEnvironmentWorkClaimable,
  isEnvironmentWorkLeaseExpired,
  selectClaimableEnvironmentWork,
  type EnvironmentWorkItemRecord,
  type EnvironmentWorkPoolState,
} from "./state";

export type EnvironmentWorkRejectionReason =
  | "invalid_argument"
  | "already_exists"
  | "environment_mismatch"
  | "not_found"
  | "empty"
  | "conflict"
  | "lease_expired"
  | "precondition_mismatch"
  | "not_acknowledged"
  | "already_stopped";

export type EnvironmentWorkItemTransitionResult =
  | { readonly ok: true; readonly item: EnvironmentWorkItemRecord }
  | { readonly ok: false; readonly reason: EnvironmentWorkRejectionReason };

function ok(
  state: EnvironmentWorkPoolState,
  effects: readonly EnvironmentWorkPoolEffect[],
): StepResult<EnvironmentWorkPoolState, EnvironmentWorkPoolEffect, EnvironmentWorkRejectionReason> {
  return { ok: true, state, effects };
}

function reject(
  state: EnvironmentWorkPoolState,
  reason: EnvironmentWorkRejectionReason,
): StepResult<EnvironmentWorkPoolState, EnvironmentWorkPoolEffect, EnvironmentWorkRejectionReason> {
  return { ok: false, reason, state };
}

/**
 * Pure single-item claim/reclaim transition shared by Ring-1 `stepEnvironmentWorkPool`
 * and `MemoryEnvironmentWorkStore`. Reclaimed leases wipe `acknowledgedAtMs`/`startedAtMs`/
 * `latestHeartbeatAtMs`, advance `claimGeneration`, and always install fresh `heartbeatTtlSeconds`.
 */
export function transitionEnvironmentWorkClaim(
  item: EnvironmentWorkItemRecord,
  params: {
    readonly claimedAtMs: number;
    readonly reclaimBeforeMs: number;
    readonly workerId: string | null;
    readonly heartbeatTtlSeconds: number;
  },
): EnvironmentWorkItemTransitionResult {
  if (
    !Number.isFinite(params.claimedAtMs)
    || !Number.isFinite(params.reclaimBeforeMs)
    || !Number.isSafeInteger(params.heartbeatTtlSeconds)
    || params.heartbeatTtlSeconds <= 0
  ) {
    return { ok: false, reason: "invalid_argument" };
  }
  if (!isEnvironmentWorkClaimable(item, params.claimedAtMs, params.reclaimBeforeMs)) {
    return { ok: false, reason: "conflict" };
  }
  const nextGeneration = item.claimGeneration + 1;
  const expiredActiveOrStarting = item.state === "starting" || item.state === "active";
  return {
    ok: true,
    item: {
      ...item,
      state: "queued",
      acknowledgedAtMs: expiredActiveOrStarting ? null : item.acknowledgedAtMs,
      startedAtMs: expiredActiveOrStarting ? null : item.startedAtMs,
      latestHeartbeatAtMs: expiredActiveOrStarting ? null : item.latestHeartbeatAtMs,
      claim: {
        claimedAtMs: params.claimedAtMs,
        workerId: params.workerId,
        generation: nextGeneration,
      },
      lastClaimAtMs: params.claimedAtMs,
      claimGeneration: nextGeneration,
      heartbeatTtlSeconds: params.heartbeatTtlSeconds,
      revision: item.revision + 1,
    },
  };
}

/** Pure single-item acknowledge transition (`queued` with active reservation -> `starting`). */
export function transitionEnvironmentWorkAcknowledge(
  item: EnvironmentWorkItemRecord,
  nowMs: number,
): EnvironmentWorkItemTransitionResult {
  if (!Number.isFinite(nowMs)) {
    return { ok: false, reason: "invalid_argument" };
  }
  if (item.state !== "queued" || item.claim === null) {
    return { ok: false, reason: "conflict" };
  }
  return {
    ok: true,
    item: {
      ...item,
      state: "starting",
      acknowledgedAtMs: nowMs,
      claim: {
        ...item.claim,
        claimedAtMs: nowMs,
      },
      lastClaimAtMs: nowMs,
      revision: item.revision + 1,
    },
  };
}

/**
 * Pure single-item heartbeat transition (`starting` -> `active`, `active` -> `active`,
 * `stopping` -> `stopping` without extending lease or setting `startedAtMs`).
 */
export function transitionEnvironmentWorkHeartbeat(
  item: EnvironmentWorkItemRecord,
  params: {
    readonly nowMs: number;
    readonly desiredTtlSeconds?: number;
    readonly expectedLastHeartbeat?: "NO_HEARTBEAT" | number | null;
  },
):
  | { readonly ok: true; readonly item: EnvironmentWorkItemRecord; readonly leaseExtended: boolean }
  | { readonly ok: false; readonly reason: EnvironmentWorkRejectionReason } {
  if (!Number.isFinite(params.nowMs)) {
    return { ok: false, reason: "invalid_argument" };
  }
  if (
    params.desiredTtlSeconds !== undefined
    && (!Number.isSafeInteger(params.desiredTtlSeconds) || params.desiredTtlSeconds < 0)
  ) {
    return { ok: false, reason: "invalid_argument" };
  }
  if (isEnvironmentWorkLeaseExpired(item, params.nowMs)) {
    return { ok: false, reason: "lease_expired" };
  }
  if (params.expectedLastHeartbeat !== undefined && params.expectedLastHeartbeat !== null) {
    const matches = params.expectedLastHeartbeat === "NO_HEARTBEAT"
      ? item.latestHeartbeatAtMs === null
      : item.latestHeartbeatAtMs === params.expectedLastHeartbeat;
    if (!matches) {
      return { ok: false, reason: "precondition_mismatch" };
    }
  }
  if (item.state === "queued") {
    return { ok: false, reason: "not_acknowledged" };
  }

  const leaseExtended = item.state === "starting" || item.state === "active";
  const nextState = item.state === "starting" ? "active" : item.state;
  const ttlSeconds = params.desiredTtlSeconds ?? item.heartbeatTtlSeconds;

  return {
    ok: true,
    leaseExtended,
    item: {
      ...item,
      state: nextState,
      startedAtMs: item.state === "starting" && item.startedAtMs === null
        ? params.nowMs
        : item.startedAtMs,
      latestHeartbeatAtMs: params.nowMs,
      heartbeatTtlSeconds: ttlSeconds,
      claim: leaseExtended
        ? {
            claimedAtMs: params.nowMs,
            workerId: item.claim?.workerId ?? null,
            generation: item.claim?.generation ?? item.claimGeneration,
          }
        : item.claim,
      lastClaimAtMs: leaseExtended ? params.nowMs : item.lastClaimAtMs,
      revision: item.revision + 1,
    },
  };
}

/**
 * Pure single-item stop transition (`queued` or `force=true` -> `stopped` clearing live `claim`
 * while retaining `claimGeneration` and `lastClaimAtMs`; otherwise `stopping`).
 */
export function transitionEnvironmentWorkStop(
  item: EnvironmentWorkItemRecord,
  params: {
    readonly nowMs: number;
    readonly force?: boolean;
  },
):
  | { readonly ok: true; readonly item: EnvironmentWorkItemRecord; readonly immediatelyStopped: boolean }
  | { readonly ok: false; readonly reason: EnvironmentWorkRejectionReason } {
  if (!Number.isFinite(params.nowMs)) {
    return { ok: false, reason: "invalid_argument" };
  }
  if (item.state === "stopped") {
    return { ok: false, reason: "already_stopped" };
  }
  const immediatelyStopped = params.force === true || item.state === "queued";
  return {
    ok: true,
    immediatelyStopped,
    item: {
      ...item,
      state: immediatelyStopped ? "stopped" : "stopping",
      stopRequestedAtMs: item.stopRequestedAtMs ?? params.nowMs,
      stoppedAtMs: immediatelyStopped ? params.nowMs : item.stoppedAtMs,
      claim: immediatelyStopped ? null : item.claim,
      lastClaimAtMs: item.claim?.claimedAtMs ?? item.lastClaimAtMs,
      revision: item.revision + 1,
    },
  };
}

/**
 * Pure deterministic pool step function for `EnvironmentWork`.
 * Enforces INV-S8 (single consumable session Work, monotonic `claimGeneration`,
 * non-reclaimable `stopping`/`stopped`, fresh claim TTL) and INV-L5 (starvation-free
 * claim ordering and deadlock freedom).
 */
export function stepEnvironmentWorkPool(
  state: EnvironmentWorkPoolState,
  input: EnvironmentWorkPoolInput,
): StepResult<EnvironmentWorkPoolState, EnvironmentWorkPoolEffect, EnvironmentWorkRejectionReason> {
  switch (input.type) {
    case "ensure_session": {
      if (
        !input.workspaceId
        || !input.environmentId
        || !input.workId
        || !input.sessionId
        || !Number.isFinite(input.createdAtMs)
      ) {
        return reject(state, "invalid_argument");
      }
      const ttl = input.heartbeatTtlSeconds ?? DEFAULT_ENVIRONMENT_WORK_HEARTBEAT_TTL_SECONDS;
      if (!Number.isSafeInteger(ttl) || ttl <= 0) {
        return reject(state, "invalid_argument");
      }

      for (const candidate of state.items.values()) {
        if (
          candidate.workspaceId === input.workspaceId
          && candidate.data.type === "session"
          && candidate.data.id === input.sessionId
          && isConsumableEnvironmentWorkState(candidate.state)
        ) {
          if (candidate.environmentId !== input.environmentId) {
            return reject(state, "environment_mismatch");
          }
          return ok(state, [{ type: "reused_session_work", item: candidate }]);
        }
      }

      const key = environmentWorkKey(input.workspaceId, input.environmentId, input.workId);
      if (state.items.has(key)) {
        return reject(state, "already_exists");
      }
      const item: EnvironmentWorkItemRecord = {
        id: input.workId,
        workspaceId: input.workspaceId,
        environmentId: input.environmentId,
        data: { type: "session", id: input.sessionId },
        state: "queued",
        createdAtMs: input.createdAtMs,
        acknowledgedAtMs: null,
        startedAtMs: null,
        latestHeartbeatAtMs: null,
        stopRequestedAtMs: null,
        stoppedAtMs: null,
        claim: null,
        lastClaimAtMs: null,
        claimGeneration: 0,
        heartbeatTtlSeconds: ttl,
        revision: 1,
      };
      const nextItems = new Map(state.items);
      nextItems.set(key, item);
      return ok({ ...state, items: nextItems }, [{ type: "inserted", item }]);
    }

    case "insert": {
      if (
        !input.workspaceId
        || !input.environmentId
        || !input.workId
        || !Number.isFinite(input.createdAtMs)
      ) {
        return reject(state, "invalid_argument");
      }
      const key = environmentWorkKey(input.workspaceId, input.environmentId, input.workId);
      if (state.items.has(key)) {
        return reject(state, "already_exists");
      }
      const ttl = input.heartbeatTtlSeconds ?? DEFAULT_ENVIRONMENT_WORK_HEARTBEAT_TTL_SECONDS;
      if (!Number.isSafeInteger(ttl) || ttl <= 0) {
        return reject(state, "invalid_argument");
      }
      const itemState = input.state ?? "queued";
      const rawClaim = input.claim ?? null;
      if (itemState !== "stopped" && input.data.type === "session" && isConsumableEnvironmentWorkState(itemState)) {
        for (const existing of state.items.values()) {
          if (
            existing.workspaceId === input.workspaceId
            && existing.data.type === "session"
            && existing.data.id === input.data.id
            && isConsumableEnvironmentWorkState(existing.state)
          ) {
            return reject(state, "conflict");
          }
        }
      }
      const generation = rawClaim?.generation ?? 0;
      if (generation < 0 || !Number.isSafeInteger(generation)) {
        return reject(state, "invalid_argument");
      }
      const item: EnvironmentWorkItemRecord = {
        id: input.workId,
        workspaceId: input.workspaceId,
        environmentId: input.environmentId,
        data: input.data,
        state: itemState,
        createdAtMs: input.createdAtMs,
        acknowledgedAtMs: input.acknowledgedAtMs ?? null,
        startedAtMs: input.startedAtMs ?? null,
        latestHeartbeatAtMs: input.latestHeartbeatAtMs ?? null,
        stopRequestedAtMs: input.stopRequestedAtMs ?? null,
        stoppedAtMs: input.stoppedAtMs ?? null,
        claim: itemState === "stopped" ? null : rawClaim,
        lastClaimAtMs: rawClaim?.claimedAtMs ?? null,
        claimGeneration: generation,
        heartbeatTtlSeconds: ttl,
        revision: 1,
      };
      const nextItems = new Map(state.items);
      nextItems.set(key, item);
      return ok({ ...state, items: nextItems }, [{ type: "inserted", item }]);
    }

    case "claim_available": {
      if (
        !input.workspaceId
        || !input.environmentId
        || !Number.isFinite(input.claimedAtMs)
        || !Number.isFinite(input.reclaimBeforeMs)
        || !Number.isSafeInteger(input.heartbeatTtlSeconds)
        || input.heartbeatTtlSeconds <= 0
      ) {
        return reject(state, "invalid_argument");
      }

      const nextPolls = new Map(state.workerPolls);
      if (input.workerId !== null) {
        nextPolls.set(
          environmentWorkWorkerKey(input.workspaceId, input.environmentId, input.workerId),
          input.claimedAtMs,
        );
      }

      const scopedItems: EnvironmentWorkItemRecord[] = [];
      for (const item of state.items.values()) {
        if (item.workspaceId === input.workspaceId && item.environmentId === input.environmentId) {
          scopedItems.push(item);
        }
      }
      const candidate = selectClaimableEnvironmentWork(
        scopedItems,
        input.claimedAtMs,
        input.reclaimBeforeMs,
      )[0];
      if (!candidate) {
        if (input.workerId === null) {
          return reject(state, "empty");
        }
        return reject({ ...state, workerPolls: nextPolls }, "empty");
      }

      const previousGeneration = candidate.claimGeneration;
      const reclaimed = previousGeneration > 0;
      const claimed = transitionEnvironmentWorkClaim(candidate, {
        claimedAtMs: input.claimedAtMs,
        reclaimBeforeMs: input.reclaimBeforeMs,
        workerId: input.workerId,
        heartbeatTtlSeconds: input.heartbeatTtlSeconds,
      });
      if (!claimed.ok) {
        return reject(state, claimed.reason);
      }

      const nextItems = new Map(state.items);
      nextItems.set(
        environmentWorkKey(input.workspaceId, input.environmentId, claimed.item.id),
        claimed.item,
      );
      return ok(
        { items: nextItems, workerPolls: nextPolls },
        [{ type: "claimed", item: claimed.item, reclaimed, previousGeneration }],
      );
    }

    case "acknowledge": {
      const key = environmentWorkKey(input.workspaceId, input.environmentId, input.workId);
      const current = state.items.get(key);
      if (!current) return reject(state, "not_found");
      const acked = transitionEnvironmentWorkAcknowledge(current, input.nowMs);
      if (!acked.ok) return reject(state, acked.reason);
      const nextItems = new Map(state.items);
      nextItems.set(key, acked.item);
      return ok({ ...state, items: nextItems }, [{ type: "acknowledged", item: acked.item }]);
    }

    case "heartbeat": {
      const key = environmentWorkKey(input.workspaceId, input.environmentId, input.workId);
      const current = state.items.get(key);
      if (!current) return reject(state, "not_found");
      if (current.state === "stopped") return reject(state, "already_stopped");
      const hb = transitionEnvironmentWorkHeartbeat(current, {
        nowMs: input.nowMs,
        desiredTtlSeconds: input.desiredTtlSeconds,
        expectedLastHeartbeat: input.expectedLastHeartbeat,
      });
      if (!hb.ok) return reject(state, hb.reason);
      const nextItems = new Map(state.items);
      nextItems.set(key, hb.item);
      return ok(
        { ...state, items: nextItems },
        [{ type: "heartbeat_recorded", item: hb.item, leaseExtended: hb.leaseExtended }],
      );
    }

    case "stop": {
      const key = environmentWorkKey(input.workspaceId, input.environmentId, input.workId);
      const current = state.items.get(key);
      if (!current) return reject(state, "not_found");
      const stopped = transitionEnvironmentWorkStop(current, {
        nowMs: input.nowMs,
        force: input.force,
      });
      if (!stopped.ok) return reject(state, stopped.reason);
      const nextItems = new Map(state.items);
      nextItems.set(key, stopped.item);
      return ok(
        { ...state, items: nextItems },
        [
          stopped.immediatelyStopped
            ? { type: "stopped", item: stopped.item }
            : { type: "stop_requested", item: stopped.item },
        ],
      );
    }
  }
}
