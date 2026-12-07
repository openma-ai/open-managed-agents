import { FsmInvariantError, type InvariantViolation } from "../types";
import {
  compareToolRequestAdmissionOrder,
  isIdempotentToolRequest,
  PRIMARY_TOOL_THREAD_ID,
  selectPublishableItems,
  toolRequestsConflict,
  type ToolRequestPoolState,
  type ToolRequestRecord,
} from "./state";

/**
 * Executable pure invariant checker for a single `ToolRequestRecord` (`INV-S7`).
 * Reused across Ring-1 BFS/DST, InMemoryToolRequestStore, and SqlToolRequestStore.
 */
export function checkToolRequestRecordInvariants(
  request: ToolRequestRecord,
  maxAttempts?: number,
): InvariantViolation[] {
  const violations: InvariantViolation[] = [];

  if (!request.id || !request.idempotencyKey || !request.workspaceId || !request.sessionId || !request.toolUseId || !request.toolName) {
    violations.push({ id: "INV-S7", message: `request ${request.id || "<empty>"} has empty identity fields` });
  }
  if (!Number.isFinite(request.createdAtMs) || !Number.isFinite(request.availableAtMs)) {
    violations.push({ id: "INV-S7", message: `request ${request.id} has non-finite timestamps` });
  }
  if (!Number.isSafeInteger(request.revision) || request.revision < 1) {
    violations.push({ id: "INV-S7", message: `request ${request.id} revision=${request.revision} must be >= 1` });
  }
  if (!Number.isSafeInteger(request.attemptCount) || request.attemptCount < 0) {
    violations.push({ id: "INV-S7", message: `request ${request.id} attemptCount=${request.attemptCount} must be >= 0` });
  }

  const idempotent = isIdempotentToolRequest(request);
  if (!idempotent && request.attemptCount > 1) {
    violations.push({
      id: "INV-S7",
      message: `non-idempotent request ${request.id} (${request.concurrency}) exceeded attemptCount=1 (got ${request.attemptCount})`,
    });
  }

  switch (request.state) {
    case "queued": {
      if (request.claim !== null || request.result !== null || request.cancelledAtMs !== null) {
        violations.push({
          id: "INV-S7",
          message: `queued request ${request.id} must have claim=null, result=null, cancelledAtMs=null`,
        });
      }
      if (!idempotent && request.attemptCount !== 0) {
        violations.push({
          id: "INV-S7",
          message: `non-idempotent queued request ${request.id} must have attemptCount=0 (got ${request.attemptCount})`,
        });
      }
      if (maxAttempts !== undefined && request.attemptCount >= maxAttempts) {
        violations.push({
          id: "INV-S7",
          message: `queued request ${request.id} already reached maxAttempts=${maxAttempts} (attemptCount=${request.attemptCount})`,
        });
      }
      break;
    }

    case "claimed": {
      if (request.claim === null) {
        violations.push({ id: "INV-S7", message: `claimed request ${request.id} is missing active claim` });
      } else {
        if (!request.claim.ownerId || !request.claim.attemptId) {
          violations.push({ id: "INV-S7", message: `claimed request ${request.id} has empty ownerId or attemptId` });
        }
        if (request.attemptCount < 1 || request.claim.generation !== request.attemptCount) {
          violations.push({
            id: "INV-S7",
            message: `claimed request ${request.id} generation=${request.claim.generation} mismatches attemptCount=${request.attemptCount}`,
          });
        }
        if (
          !Number.isFinite(request.claim.claimedAtMs)
          || !Number.isFinite(request.claim.leaseExpiresAtMs)
          || request.claim.leaseExpiresAtMs <= request.claim.claimedAtMs
        ) {
          violations.push({
            id: "INV-S7",
            message: `claimed request ${request.id} has non-positive lease window (${request.claim.claimedAtMs}..${request.claim.leaseExpiresAtMs})`,
          });
        }
      }
      if (request.result !== null || request.cancelledAtMs !== null) {
        violations.push({
          id: "INV-S7",
          message: `claimed request ${request.id} must have result=null and cancelledAtMs=null`,
        });
      }
      break;
    }

    case "completed": {
      if (request.claim !== null || request.cancelledAtMs !== null || request.result === null) {
        violations.push({
          id: "INV-S7",
          message: `completed request ${request.id} must have claim=null, cancelledAtMs=null, and non-null result`,
        });
      } else {
        if (request.result.idempotencyKey !== request.idempotencyKey) {
          violations.push({
            id: "INV-S7",
            message: `completed request ${request.id} result idempotencyKey=${request.result.idempotencyKey} mismatches ${request.idempotencyKey}`,
          });
        }
        if (!Number.isFinite(request.result.completedAtMs)) {
          violations.push({ id: "INV-S7", message: `completed request ${request.id} has non-finite completedAtMs` });
        }
        if (request.result.publishedAtMs !== null && !Number.isFinite(request.result.publishedAtMs)) {
          violations.push({ id: "INV-S7", message: `completed request ${request.id} has non-finite publishedAtMs` });
        }
        if (request.result.exhausted === true && !idempotent) {
          violations.push({
            id: "INV-S7",
            message: `non-idempotent request ${request.id} must not settle with exhausted=true`,
          });
        }
        if (
          request.result.exhausted === true
          && maxAttempts !== undefined
          && request.attemptCount < maxAttempts
        ) {
          violations.push({
            id: "INV-S7",
            message: `exhausted request ${request.id} settled prematurely at attemptCount=${request.attemptCount} < maxAttempts=${maxAttempts}`,
          });
        }
        if (
          request.result.completedByGeneration !== undefined
          && request.result.completedByGeneration !== request.attemptCount
        ) {
          violations.push({
            id: "INV-S7",
            message: `completed request ${request.id} completedByGeneration=${request.result.completedByGeneration} != attemptCount=${request.attemptCount}`,
          });
        }
      }
      break;
    }

    case "cancelled": {
      if (
        request.claim !== null
        || request.result !== null
        || request.cancelledAtMs === null
        || !Number.isFinite(request.cancelledAtMs)
      ) {
        violations.push({
          id: "INV-S7",
          message: `cancelled request ${request.id} must have claim=null, result=null, and finite cancelledAtMs`,
        });
      }
      break;
    }
  }

  return violations;
}

/**
 * Pool-level invariant checker enforcing INV-S5 (concurrency conflict exclusion + session cap),
 * INV-S7 (per-record shape + idempotency bijection), and INV-L4 (head-of-line thread publish order).
 */
export function checkToolRequestPoolInvariants(state: ToolRequestPoolState): InvariantViolation[] {
  const violations: InvariantViolation[] = [];

  if (!Number.isSafeInteger(state.maxAttempts) || state.maxAttempts <= 0) {
    violations.push({ id: "INV-S7", message: `maxAttempts=${state.maxAttempts} must be a positive integer` });
  }
  if (
    state.maxSessionConcurrency !== undefined
    && (!Number.isSafeInteger(state.maxSessionConcurrency) || state.maxSessionConcurrency <= 0)
  ) {
    violations.push({
      id: "INV-S5",
      message: `maxSessionConcurrency=${state.maxSessionConcurrency} must be a positive integer`,
    });
  }

  const claimed: ToolRequestRecord[] = [];
  const claimedCountBySession = new Map<string, number>();

  for (const [key, req] of state.requests.entries()) {
    if (key !== req.id) {
      violations.push({ id: "INV-S7", message: `request map key=${key} mismatches req.id=${req.id}` });
    }
    if (state.idempotencyIndex.get(req.idempotencyKey) !== req.id) {
      violations.push({
        id: "INV-S7",
        message: `idempotencyIndex missing or mismatched for ${req.idempotencyKey} -> ${req.id}`,
      });
    }
    violations.push(...checkToolRequestRecordInvariants(req, state.maxAttempts));
    if (req.state === "claimed") {
      claimed.push(req);
      const scope = `${req.workspaceId}/${req.sessionId}`;
      claimedCountBySession.set(scope, (claimedCountBySession.get(scope) ?? 0) + 1);
    }
  }

  for (const [idemKey, reqId] of state.idempotencyIndex.entries()) {
    const req = state.requests.get(reqId);
    if (!req || req.idempotencyKey !== idemKey) {
      violations.push({
        id: "INV-S7",
        message: `dangling or mismatched idempotencyIndex entry ${idemKey} -> ${reqId}`,
      });
    }
  }

  // INV-S5: Pairwise conflict exclusion across all concurrently claimed requests & session caps.
  for (let i = 0; i < claimed.length; i += 1) {
    for (let j = i + 1; j < claimed.length; j += 1) {
      const a = claimed[i]!;
      const b = claimed[j]!;
      if (toolRequestsConflict(a, b)) {
        violations.push({
          id: "INV-S5",
          message: `conflicting requests simultaneously claimed: ${a.id} (${a.concurrency}, ${a.resourceKey ?? "none"}) vs ${b.id} (${b.concurrency}, ${b.resourceKey ?? "none"})`,
        });
      }
    }
  }
  if (state.maxSessionConcurrency !== undefined) {
    for (const [scope, count] of claimedCountBySession.entries()) {
      if (count > state.maxSessionConcurrency) {
        violations.push({
          id: "INV-S5",
          message: `session ${scope} has ${count} active claims > maxSessionConcurrency=${state.maxSessionConcurrency}`,
        });
      }
    }
  }

  // INV-L4: Verify publishability selector obeys strict per-thread head-of-line barriers & ordering.
  const publishable = selectPublishableItems(
    [...state.requests.values()],
    (req) => req.state === "completed" && req.result !== null && req.result.publishedAtMs === null,
  );
  violations.push(...checkPublishableSelectionInvariants([...state.requests.values()], publishable));

  return violations;
}

/**
 * Pure INV-L4 verifier usable directly on arbitrary candidate selections (including negative mutants).
 */
export function checkPublishableSelectionInvariants(
  allRequests: readonly ToolRequestRecord[],
  emitted: readonly ToolRequestRecord[],
): InvariantViolation[] {
  const violations: InvariantViolation[] = [];
  const seen = new Set<string>();
  const lastByThread = new Map<string, ToolRequestRecord>();

  for (const req of emitted) {
    if (seen.has(req.id)) {
      violations.push({ id: "INV-L4", message: `duplicate publishable request ${req.id}` });
    }
    seen.add(req.id);
    if (req.state !== "completed" || req.result === null || req.result.publishedAtMs !== null) {
      violations.push({ id: "INV-L4", message: `emitted non-publishable request ${req.id} (state=${req.state})` });
    }

    const threadKey = `${req.workspaceId}/${req.sessionId}/${req.sessionThreadId ?? PRIMARY_TOOL_THREAD_ID}`;
    const prev = lastByThread.get(threadKey);
    if (prev && compareToolRequestAdmissionOrder(prev, req) >= 0) {
      violations.push({
        id: "INV-L4",
        message: `out-of-order publishable items on ${threadKey}: ${prev.id} followed by ${req.id}`,
      });
    }
    lastByThread.set(threadKey, req);

    for (const candidate of allRequests) {
      if (candidate.workspaceId !== req.workspaceId || candidate.sessionId !== req.sessionId) continue;
      if ((candidate.sessionThreadId ?? PRIMARY_TOOL_THREAD_ID) !== (req.sessionThreadId ?? PRIMARY_TOOL_THREAD_ID)) {
        continue;
      }
      if (candidate.state !== "queued" && candidate.state !== "claimed") continue;
      if (compareToolRequestAdmissionOrder(candidate, req) < 0) {
        violations.push({
          id: "INV-L4",
          message: `request ${req.id} published past earlier active/queued barrier ${candidate.id} (${candidate.state}) on ${threadKey}`,
        });
      }
    }
  }

  return violations;
}

export function assertToolRequestPoolInvariants(
  state: ToolRequestPoolState,
  context?: string,
): void {
  const violations = checkToolRequestPoolInvariants(state);
  if (violations.length > 0) {
    throw new FsmInvariantError(violations, context);
  }
}
