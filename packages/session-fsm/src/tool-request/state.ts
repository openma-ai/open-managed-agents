import type { ToolExecutionConcurrency } from "../types";

export const PRIMARY_TOOL_THREAD_ID = "sthr_primary";
export const DEFAULT_MAX_TOOL_REQUEST_ATTEMPTS = 3;

export type ToolRequestState =
  | "queued"
  | "claimed"
  | "completed"
  | "cancelled";

export type ToolRequestExecutionStatus = "succeeded" | "failed";

export type ToolRequestExecutionOutcome = "dispatched_unknown";

export type ToolRequestExpiryDecision =
  | "requeue"
  | "dispatched_unknown"
  | "exhausted";

export interface ToolRequestScopeLike {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly concurrency: ToolExecutionConcurrency;
  readonly resourceKey?: string;
}

export interface ToolNameFilter {
  readonly toolNames?: readonly string[];
  readonly excludeToolNames?: readonly string[];
  readonly toolNamePrefixes?: readonly string[];
  readonly excludeToolNamePrefixes?: readonly string[];
}

export interface ToolRequestClaimRecord {
  readonly ownerId: string;
  readonly attemptId: string;
  readonly generation: number;
  readonly claimedAtMs: number;
  readonly leaseExpiresAtMs: number;
}

export interface ToolRequestFenceRecord {
  readonly requestId: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly attemptId: string;
  readonly ownerId: string;
  readonly generation: number;
  readonly leaseExpiresAtMs: number;
}

export interface ToolRequestResultRecord {
  readonly status: ToolRequestExecutionStatus;
  readonly isError: boolean;
  readonly outcome?: ToolRequestExecutionOutcome;
  readonly exhausted?: boolean;
  readonly completedAtMs: number;
  readonly idempotencyKey: string;
  readonly completedByAttemptId?: string;
  readonly completedByGeneration?: number;
  readonly publishedAtMs: number | null;
}

export interface ToolRequestRecord {
  readonly id: string;
  readonly idempotencyKey: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly sessionThreadId?: string;
  readonly toolUseId: string;
  readonly toolName: string;
  readonly payloadFingerprint: string;
  readonly concurrency: ToolExecutionConcurrency;
  readonly resourceKey?: string;
  readonly createdAtMs: number;
  readonly availableAtMs: number;
  readonly state: ToolRequestState;
  readonly attemptCount: number;
  readonly revision: number;
  readonly claim: ToolRequestClaimRecord | null;
  readonly result: ToolRequestResultRecord | null;
  readonly cancelledAtMs: number | null;
}

export interface ToolRequestPoolState {
  readonly requests: ReadonlyMap<string, ToolRequestRecord>;
  readonly idempotencyIndex: ReadonlyMap<string, string>;
  readonly maxSessionConcurrency?: number;
  readonly maxAttempts: number;
}

export interface PublishableCandidate {
  readonly id: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly sessionThreadId?: string;
  readonly state: ToolRequestState;
  readonly createdAtMs: number;
}

export function initialToolRequestPoolState(options: {
  readonly maxSessionConcurrency?: number;
  readonly maxAttempts?: number;
} = {}): ToolRequestPoolState {
  const maxAttempts = options.maxAttempts ?? DEFAULT_MAX_TOOL_REQUEST_ATTEMPTS;
  if (!Number.isSafeInteger(maxAttempts) || maxAttempts <= 0) {
    throw new RangeError("maxAttempts must be a positive integer");
  }
  if (
    options.maxSessionConcurrency !== undefined
    && (!Number.isSafeInteger(options.maxSessionConcurrency) || options.maxSessionConcurrency <= 0)
  ) {
    throw new RangeError("maxSessionConcurrency must be a positive integer");
  }
  return {
    requests: new Map(),
    idempotencyIndex: new Map(),
    ...(options.maxSessionConcurrency !== undefined
      ? { maxSessionConcurrency: options.maxSessionConcurrency }
      : {}),
    maxAttempts,
  };
}

/**
 * Pure POSIX path normalization for resource locks. Works identically on
 * Cloudflare Workers and Node without importing `node:path`.
 */
export function normalizeToolResourcePath(
  rawPath: unknown,
  kind: "file" | "dir" = "file",
  workspaceRoot = "/workspace",
): string | undefined {
  if (typeof rawPath !== "string") return undefined;
  const trimmed = rawPath.trim().replaceAll("\\", "/");
  if (trimmed.length === 0) return undefined;
  const base = workspaceRoot.startsWith("/") ? workspaceRoot : `/${workspaceRoot}`;
  const combined = trimmed.startsWith("/") ? trimmed : `${base}/${trimmed}`;
  const segments: string[] = [];
  for (const part of combined.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      segments.pop();
    } else {
      segments.push(part);
    }
  }
  const normalized = `/${segments.join("/")}`;
  return `${kind}:${normalized}`;
}

function parsePathResource(key: string): { kind: "file" | "dir"; path: string } | null {
  if (key.startsWith("file:")) return { kind: "file", path: key.slice(5) };
  if (key.startsWith("dir:")) return { kind: "dir", path: key.slice(4) };
  return null;
}

function dirContainsPath(dir: string, target: string): boolean {
  if (dir === "/") return true;
  return target === dir || target.startsWith(`${dir}/`);
}

/** Whether two concrete resource keys address overlapping state (exact match or dir containment). */
export function toolResourcesOverlap(left: string | undefined, right: string | undefined): boolean {
  if (!left || !right) return false;
  if (left === right) return true;
  const a = parsePathResource(left);
  const b = parsePathResource(right);
  if (!a || !b) return false;
  if (a.kind === "dir" && dirContainsPath(a.path, b.path)) return true;
  if (b.kind === "dir" && dirContainsPath(b.path, a.path)) return true;
  return false;
}

/** Whether two requests in the same Session conflict under capability rules. */
export function toolRequestsConflict(
  left: ToolRequestScopeLike,
  right: ToolRequestScopeLike,
): boolean {
  if (left.workspaceId !== right.workspaceId || left.sessionId !== right.sessionId) return false;
  if (left.concurrency === "exclusive" || right.concurrency === "exclusive") return true;
  if (left.concurrency === "parallel_safe" && right.concurrency === "parallel_safe") return false;
  const scope = `${left.workspaceId}/${left.sessionId}`;
  const leftSessionWide = left.resourceKey === undefined || left.resourceKey === scope;
  const rightSessionWide = right.resourceKey === undefined || right.resourceKey === scope;
  if (left.concurrency === "resource_serial" && leftSessionWide) return true;
  if (right.concurrency === "resource_serial" && rightSessionWide) return true;
  if (!left.resourceKey || !right.resourceKey) return false;
  return toolResourcesOverlap(left.resourceKey, right.resourceKey);
}

/**
 * Admission-order claim gate shared across Ring-1 FSM, InMemory, SQLite/D1, PG, and MySQL.
 * Prevents a later read from jumping ahead of an earlier queued write on an overlapping
 * resource, and enforces per-session concurrency caps.
 */
export function canClaimToolRequest(
  candidate: ToolRequestScopeLike,
  active: readonly ToolRequestScopeLike[],
  earlierQueued: readonly ToolRequestScopeLike[],
  maxSessionConcurrency?: number,
): boolean {
  const scope = `${candidate.workspaceId}/${candidate.sessionId}`;
  if (maxSessionConcurrency !== undefined) {
    let activeInSession = 0;
    for (const request of active) {
      if (`${request.workspaceId}/${request.sessionId}` === scope) activeInSession += 1;
    }
    if (activeInSession >= maxSessionConcurrency) return false;
  }
  for (const request of active) {
    if (toolRequestsConflict(candidate, request)) return false;
  }
  for (const request of earlierQueued) {
    if (toolRequestsConflict(candidate, request)) return false;
  }
  return true;
}

/**
 * Whether a request may be automatically redelivered after claim lease expiry.
 * Only pure `parallel_safe` calls are safe to re-execute; mutating calls enter
 * the unknown-outcome path instead of risking duplicate side effects.
 */
export function isIdempotentToolRequest(request: Pick<ToolRequestScopeLike, "concurrency">): boolean {
  return request.concurrency === "parallel_safe";
}

/** Pure tool-name filter shared across InMemoryToolRequestStore and SqlToolRequestStore. */
export function matchesToolNameFilter(toolName: string, filter: ToolNameFilter): boolean {
  const hasInclude = filter.toolNames !== undefined || filter.toolNamePrefixes !== undefined;
  if (hasInclude) {
    const exactHit = filter.toolNames?.includes(toolName) ?? false;
    const prefixHit = filter.toolNamePrefixes?.some((prefix) => toolName.startsWith(prefix)) ?? false;
    if (!exactHit && !prefixHit) return false;
  }
  if (filter.excludeToolNames?.includes(toolName)) return false;
  if (filter.excludeToolNamePrefixes?.some((prefix) => toolName.startsWith(prefix))) return false;
  return true;
}

export function compareToolRequestAdmissionOrder(
  left: { readonly createdAtMs: number; readonly id: string },
  right: { readonly createdAtMs: number; readonly id: string },
): number {
  const created = left.createdAtMs - right.createdAtMs;
  if (created !== 0) return created;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

/** Pure expiry decision: mutating calls settle as `dispatched_unknown`; idempotent retries cap at `maxAttempts`. */
export function decideExpiredToolRequest(
  request: Pick<ToolRequestScopeLike, "concurrency"> & { readonly attemptCount: number },
  maxAttempts = DEFAULT_MAX_TOOL_REQUEST_ATTEMPTS,
): ToolRequestExpiryDecision {
  if (!isIdempotentToolRequest(request)) {
    return "dispatched_unknown";
  }
  if (request.attemptCount >= maxAttempts) {
    return "exhausted";
  }
  return "requeue";
}

export function toolRequestFenceFromClaim(
  request: Pick<ToolRequestRecord, "id" | "workspaceId" | "sessionId" | "claim">,
): ToolRequestFenceRecord | null {
  if (request.claim === null) return null;
  return {
    requestId: request.id,
    workspaceId: request.workspaceId,
    sessionId: request.sessionId,
    attemptId: request.claim.attemptId,
    ownerId: request.claim.ownerId,
    generation: request.claim.generation,
    leaseExpiresAtMs: request.claim.leaseExpiresAtMs,
  };
}

export function matchesToolRequestFence(
  request: Pick<ToolRequestRecord, "id" | "workspaceId" | "sessionId" | "state" | "claim">,
  fence: ToolRequestFenceRecord,
): boolean {
  return request.state === "claimed"
    && request.claim !== null
    && request.id === fence.requestId
    && request.workspaceId === fence.workspaceId
    && request.sessionId === fence.sessionId
    && request.claim.ownerId === fence.ownerId
    && request.claim.attemptId === fence.attemptId
    && request.claim.generation === fence.generation
    && request.claim.leaseExpiresAtMs === fence.leaseExpiresAtMs;
}

export function isSameCompletedToolRequestFence(
  request: Pick<ToolRequestRecord, "id" | "workspaceId" | "sessionId" | "state" | "result">,
  fence: ToolRequestFenceRecord,
): boolean {
  return request.state === "completed"
    && request.result !== null
    && request.id === fence.requestId
    && request.workspaceId === fence.workspaceId
    && request.sessionId === fence.sessionId
    && request.result.completedByAttemptId === fence.attemptId
    && request.result.completedByGeneration === fence.generation;
}

function compareStringsLexicographically(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Canonical head-of-line publish selector shared by Ring-1 invariants, InMemory, and SQL stores.
 * Excludes cancelled and already-published requests, orders `(workspaceId, sessionId)` scopes
 * deterministically, partitions by `sessionThreadId ?? "sthr_primary"`, and emits unpublished
 * completed results preceding the first queued/claimed barrier in strict admission order.
 */
export function selectPublishableItems<T extends PublishableCandidate>(
  items: readonly T[],
  isUnpublishedCompleted: (item: T) => boolean,
  filter: {
    readonly workspaceId?: string;
    readonly sessionId?: string;
    readonly limit?: number;
  } = {},
): T[] {
  if (filter.limit !== undefined && filter.limit <= 0) {
    return [];
  }

  const byScope = new Map<string, T[]>();
  for (const item of items) {
    if (filter.workspaceId !== undefined && item.workspaceId !== filter.workspaceId) continue;
    if (filter.sessionId !== undefined && item.sessionId !== filter.sessionId) continue;
    if (item.state === "cancelled") continue;
    if (item.state === "completed" && !isUnpublishedCompleted(item)) continue;
    const scopeKey = `${item.workspaceId}\0${item.sessionId}`;
    let list = byScope.get(scopeKey);
    if (!list) {
      list = [];
      byScope.set(scopeKey, list);
    }
    list.push(item);
  }

  const scopes = [...byScope.entries()].sort((left, right) => {
    const a = left[1][0]!;
    const b = right[1][0]!;
    const wsCmp = compareStringsLexicographically(a.workspaceId, b.workspaceId);
    if (wsCmp !== 0) return wsCmp;
    return compareStringsLexicographically(a.sessionId, b.sessionId);
  });

  const ready: T[] = [];
  for (const [, scopeItems] of scopes) {
    const ordered = [...scopeItems].sort(compareToolRequestAdmissionOrder);
    const byThread = new Map<string, T[]>();
    for (const item of ordered) {
      const threadKey = item.sessionThreadId ?? PRIMARY_TOOL_THREAD_ID;
      let list = byThread.get(threadKey);
      if (!list) {
        list = [];
        byThread.set(threadKey, list);
      }
      list.push(item);
    }
    for (const threadItems of byThread.values()) {
      for (const item of threadItems) {
        if (item.state === "queued" || item.state === "claimed") break;
        if (item.state === "completed" && isUnpublishedCompleted(item)) {
          ready.push(item);
          if (filter.limit !== undefined && ready.length >= filter.limit) {
            return ready;
          }
        }
      }
    }
  }
  return ready;
}

/**
 * Canonical finite discrete hash for bounded BFS state exploration over `ToolRequestPoolState`.
 * Normalizes monotonic revisions and wall-clock timestamps into discrete lease/outcome flags.
 */
export function hashToolRequestPoolDiscreteState(state: ToolRequestPoolState): string {
  const ordered = [...state.requests.values()].sort((a, b) => compareStringsLexicographically(a.id, b.id));
  return ordered
    .map((req) => {
      const claimTag = req.claim === null
        ? "-"
        : `${req.claim.ownerId}:${req.claim.generation}:${req.claim.leaseExpiresAtMs - req.claim.claimedAtMs}`;
      const resultTag = req.result === null
        ? "-"
        : `${req.result.outcome ?? (req.result.exhausted ? "exhausted" : req.result.status)}:${req.result.publishedAtMs === null ? "u" : "p"}`;
      return `${req.id}:${req.state}:a${req.attemptCount}:c[${claimTag}]:r[${resultTag}]`;
    })
    .join("|");
}
