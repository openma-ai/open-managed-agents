import { FsmInvariantError, type InvariantViolation } from "../types";
import {
  authorizeEnvironmentWorkBearer,
  authorizeEnvironmentWorkHostClaim,
  compareEnvironmentWorkClaimOrder,
  environmentWorkKey,
  isConsumableEnvironmentWorkState,
  isEnvironmentWorkClaimable,
  type EnvironmentWorkItemRecord,
  type EnvironmentWorkPoolState,
} from "./state";

/**
 * Executable pure invariant checker for one `EnvironmentWorkItemRecord` (`INV-S8`).
 * Enforces lifecycle shape, monotonic generation/revision, claim retention rules, and
 * ADR 0005 bearer/host claim confinement properties.
 */
export function checkEnvironmentWorkItemInvariants(
  item: EnvironmentWorkItemRecord,
): InvariantViolation[] {
  const violations: InvariantViolation[] = [];

  if (!item.id || !item.workspaceId || !item.environmentId || !item.data.id) {
    violations.push({ id: "INV-S8", message: `work ${item.id || "<empty>"} has empty identity fields` });
  }
  if (!Number.isFinite(item.createdAtMs)) {
    violations.push({ id: "INV-S8", message: `work ${item.id} has non-finite createdAtMs` });
  }
  if (!Number.isSafeInteger(item.revision) || item.revision < 1) {
    violations.push({ id: "INV-S8", message: `work ${item.id} revision=${item.revision} must be >= 1` });
  }
  if (!Number.isSafeInteger(item.claimGeneration) || item.claimGeneration < 0) {
    violations.push({
      id: "INV-S8",
      message: `work ${item.id} claimGeneration=${item.claimGeneration} must be >= 0`,
    });
  }
  if (!Number.isSafeInteger(item.heartbeatTtlSeconds) || item.heartbeatTtlSeconds < 0) {
    violations.push({
      id: "INV-S8",
      message: `work ${item.id} heartbeatTtlSeconds=${item.heartbeatTtlSeconds} must be a non-negative integer`,
    });
  }
  if (item.lastClaimAtMs !== null && item.claimGeneration < 1) {
    violations.push({
      id: "INV-S8",
      message: `work ${item.id} claimGeneration regressed to ${item.claimGeneration} after previous claim`,
    });
  }

  if (item.claim !== null) {
    if (!Number.isFinite(item.claim.claimedAtMs)) {
      violations.push({ id: "INV-S8", message: `work ${item.id} has non-finite claim.claimedAtMs` });
    }
    if (!Number.isSafeInteger(item.claim.generation) || item.claim.generation < 1) {
      violations.push({
        id: "INV-S8",
        message: `work ${item.id} claim.generation=${item.claim.generation} must be >= 1`,
      });
    }
    if (item.claim.generation !== item.claimGeneration) {
      violations.push({
        id: "INV-S8",
        message: `work ${item.id} claim.generation=${item.claim.generation} mismatches claimGeneration=${item.claimGeneration}`,
      });
    }
  }

  switch (item.state) {
    case "queued": {
      if (item.acknowledgedAtMs !== null || item.startedAtMs !== null || item.latestHeartbeatAtMs !== null) {
        violations.push({
          id: "INV-S8",
          message: `queued work ${item.id} must clear acknowledgedAtMs, startedAtMs, and latestHeartbeatAtMs`,
        });
      }
      if (item.stopRequestedAtMs !== null || item.stoppedAtMs !== null) {
        violations.push({
          id: "INV-S8",
          message: `queued work ${item.id} must have stopRequestedAtMs=null and stoppedAtMs=null`,
        });
      }
      if (item.data.type === "session" && item.claim !== null) {
        const probeNowMs = item.claim.claimedAtMs;
        if (
          authorizeEnvironmentWorkBearer(item, {
            sessionId: item.data.id,
            generation: item.claim.generation,
            tokenMatches: true,
            requestKind: "session_access",
            nowMs: probeNowMs,
          })
        ) {
          violations.push({
            id: "INV-S8",
            message: `queued work ${item.id} leaked session_access before acknowledgement`,
          });
        }
      }
      break;
    }

    case "starting": {
      if (item.acknowledgedAtMs === null || !Number.isFinite(item.acknowledgedAtMs)) {
        violations.push({ id: "INV-S8", message: `starting work ${item.id} must have acknowledgedAtMs` });
      }
      if (item.startedAtMs !== null || item.latestHeartbeatAtMs !== null) {
        violations.push({
          id: "INV-S8",
          message: `starting work ${item.id} must have startedAtMs=null and latestHeartbeatAtMs=null`,
        });
      }
      if (item.stoppedAtMs !== null) {
        violations.push({ id: "INV-S8", message: `starting work ${item.id} must have stoppedAtMs=null` });
      }
      break;
    }

    case "active": {
      if (item.latestHeartbeatAtMs === null || !Number.isFinite(item.latestHeartbeatAtMs)) {
        violations.push({ id: "INV-S8", message: `active work ${item.id} must have latestHeartbeatAtMs` });
      }
      if (item.stoppedAtMs !== null) {
        violations.push({ id: "INV-S8", message: `active work ${item.id} must have stoppedAtMs=null` });
      }
      break;
    }

    case "stopping": {
      if (item.stopRequestedAtMs === null || !Number.isFinite(item.stopRequestedAtMs)) {
        violations.push({ id: "INV-S8", message: `stopping work ${item.id} must have stopRequestedAtMs` });
      }
      if (item.stoppedAtMs !== null) {
        violations.push({ id: "INV-S8", message: `stopping work ${item.id} must have stoppedAtMs=null` });
      }
      if (item.data.type === "session" && item.claim !== null) {
        const probeNowMs = item.claim.claimedAtMs;
        if (
          authorizeEnvironmentWorkBearer(item, {
            sessionId: item.data.id,
            generation: item.claim.generation,
            tokenMatches: true,
            requestKind: "session_access",
            nowMs: probeNowMs,
          })
        ) {
          violations.push({ id: "INV-S8", message: `stopping work ${item.id} must reject session_access` });
        }
        if (
          authorizeEnvironmentWorkHostClaim(item, {
            sessionId: item.data.id,
            generation: item.claim.generation,
            nowMs: probeNowMs,
            mode: "open",
          })
        ) {
          violations.push({ id: "INV-S8", message: `stopping work ${item.id} must reject host open` });
        }
      }
      break;
    }

    case "stopped": {
      if (item.claim !== null) {
        violations.push({ id: "INV-S8", message: `stopped work ${item.id} must expose claim=null` });
      }
      if (item.stoppedAtMs !== null && !Number.isFinite(item.stoppedAtMs)) {
        violations.push({ id: "INV-S8", message: `stopped work ${item.id} has non-finite stoppedAtMs` });
      }
      if (item.data.type === "session" && item.claimGeneration >= 1) {
        const probeNowMs = item.stoppedAtMs ?? item.createdAtMs;
        if (
          authorizeEnvironmentWorkHostClaim(item, {
            sessionId: item.data.id,
            generation: item.claimGeneration,
            nowMs: probeNowMs,
            mode: "is_current",
          })
        ) {
          violations.push({ id: "INV-S8", message: `stopped work ${item.id} must reject host is_current` });
        }
      }
      break;
    }
  }

  // ADR 0005 expired-lease safety check: once at claim expiry, bearer session_access MUST fail.
  if (item.data.type === "session" && item.claim !== null) {
    const expiredAtMs = item.claim.claimedAtMs + item.heartbeatTtlSeconds * 1_000;
    if (
      authorizeEnvironmentWorkBearer(item, {
        sessionId: item.data.id,
        generation: item.claim.generation,
        tokenMatches: true,
        requestKind: "session_access",
        nowMs: expiredAtMs,
      })
    ) {
      violations.push({
        id: "INV-S8",
        message: `work ${item.id} permitted expired bearer session_access at ${expiredAtMs}`,
      });
    }
  }

  return violations;
}

/**
 * Pure INV-L5 claim-ordering invariant checker (usable on Memory/SQL selections and negative mutants).
 * Verifies every selected item is eligible and that no earlier-priority claimable item was skipped.
 */
export function checkEnvironmentWorkClaimOrderInvariants(
  allScopedItems: readonly EnvironmentWorkItemRecord[],
  selectedItem: EnvironmentWorkItemRecord | null,
  nowMs: number,
  reclaimBeforeMs: number,
): InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  if (selectedItem === null) {
    const missed = allScopedItems.find((item) => isEnvironmentWorkClaimable(item, nowMs, reclaimBeforeMs));
    if (missed) {
      violations.push({
        id: "INV-L5",
        message: `claimable work ${missed.id} (${missed.state}) was skipped when claimAvailable returned empty`,
      });
    }
    return violations;
  }

  if (!isEnvironmentWorkClaimable(selectedItem, nowMs, reclaimBeforeMs)) {
    violations.push({
      id: "INV-L5",
      message: `claimed non-claimable work ${selectedItem.id} (state=${selectedItem.state})`,
    });
  }
  for (const other of allScopedItems) {
    if (other.id === selectedItem.id) continue;
    if (!isEnvironmentWorkClaimable(other, nowMs, reclaimBeforeMs)) continue;
    if (compareEnvironmentWorkClaimOrder(other, selectedItem) < 0) {
      violations.push({
        id: "INV-L5",
        message: `selected work ${selectedItem.id} starved earlier-priority claimable work ${other.id}`,
      });
    }
  }
  return violations;
}

/**
 * Pool-level invariant checker enforcing INV-S8 (item lifecycle shape + unique consumable
 * session Work) and INV-L5 (claimability on stopping/stopped exclusion & starvation-free order).
 */
export function checkEnvironmentWorkPoolInvariants(
  state: EnvironmentWorkPoolState,
): InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  const consumableBySession = new Map<string, EnvironmentWorkItemRecord>();

  for (const [key, item] of state.items.entries()) {
    const expectedKey = environmentWorkKey(item.workspaceId, item.environmentId, item.id);
    if (key !== expectedKey) {
      violations.push({
        id: "INV-S8",
        message: `item map key=${key} mismatches expected=${expectedKey}`,
      });
    }
    violations.push(...checkEnvironmentWorkItemInvariants(item));

    if (item.data.type === "session" && isConsumableEnvironmentWorkState(item.state)) {
      const sessionScope = `${item.workspaceId}\0${item.data.id}`;
      const existing = consumableBySession.get(sessionScope);
      if (existing) {
        violations.push({
          id: "INV-S8",
          message: `duplicate consumable session work for (${item.workspaceId}, ${item.data.id}): ${existing.id} (${existing.state}) and ${item.id} (${item.state})`,
        });
      } else {
        consumableBySession.set(sessionScope, item);
      }
    }

    if (
      (item.state === "stopping" || item.state === "stopped")
      && isEnvironmentWorkClaimable(item, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
    ) {
      violations.push({
        id: "INV-S8",
        message: `terminal/draining work ${item.id} (${item.state}) must never be claimable`,
      });
    }
  }

  return violations;
}

export function assertEnvironmentWorkPoolInvariants(
  state: EnvironmentWorkPoolState,
  context?: string,
): void {
  const violations = checkEnvironmentWorkPoolInvariants(state);
  if (violations.length > 0) {
    throw new FsmInvariantError(violations, context);
  }
}
