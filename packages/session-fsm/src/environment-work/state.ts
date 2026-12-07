export const DEFAULT_ENVIRONMENT_WORK_HEARTBEAT_TTL_SECONDS = 90;

export type EnvironmentWorkState =
  | "queued"
  | "starting"
  | "active"
  | "stopping"
  | "stopped";

export type EnvironmentWorkDataRecord =
  | { readonly type: "session"; readonly id: string }
  | { readonly type: "healthcheck"; readonly id: string };

export interface EnvironmentWorkClaimRecord {
  readonly claimedAtMs: number;
  readonly workerId: string | null;
  readonly generation: number;
}

export interface EnvironmentWorkItemRecord {
  readonly id: string;
  readonly workspaceId: string;
  readonly environmentId: string;
  readonly data: EnvironmentWorkDataRecord;
  readonly state: EnvironmentWorkState;
  readonly createdAtMs: number;
  readonly acknowledgedAtMs: number | null;
  readonly startedAtMs: number | null;
  readonly latestHeartbeatAtMs: number | null;
  readonly stopRequestedAtMs: number | null;
  readonly stoppedAtMs: number | null;
  /** Public live claim (always null when unclaimed or stopped). */
  readonly claim: EnvironmentWorkClaimRecord | null;
  /** Retained claim timestamp across stopped transitions for final-publication window enforcement. */
  readonly lastClaimAtMs: number | null;
  /** Monotonic per-Work generation counter, retained even after stopped. */
  readonly claimGeneration: number;
  readonly heartbeatTtlSeconds: number;
  readonly revision: number;
}

export interface EnvironmentWorkPoolState {
  readonly items: ReadonlyMap<string, EnvironmentWorkItemRecord>;
  readonly workerPolls: ReadonlyMap<string, number>;
}

export type EnvironmentWorkBearerRequestKind =
  | "ack"
  | "work_control"
  | "session_access";

export type EnvironmentWorkHostClaimMode =
  | "open"
  | "is_current"
  | "publish"
  | "publish_final";

export interface EnvironmentWorkQueueStatsRecord {
  readonly depth: number;
  readonly oldestQueuedAtMs: number | null;
  readonly pending: number;
  readonly workersPolling: number | null;
}

export function environmentWorkKey(
  workspaceId: string,
  environmentId: string,
  workId: string,
): string {
  return `${workspaceId}\0${environmentId}\0${workId}`;
}

export function environmentWorkWorkerKey(
  workspaceId: string,
  environmentId: string,
  workerId: string,
): string {
  return `${workspaceId}\0${environmentId}\0${workerId}`;
}

export function initialEnvironmentWorkPoolState(): EnvironmentWorkPoolState {
  return {
    items: new Map(),
    workerPolls: new Map(),
  };
}

export function isConsumableEnvironmentWorkState(
  state: EnvironmentWorkState,
): state is "queued" | "starting" | "active" {
  return state === "queued" || state === "starting" || state === "active";
}

export function isEnvironmentWorkClaimLive(
  claim: Pick<EnvironmentWorkClaimRecord, "claimedAtMs"> | null,
  heartbeatTtlSeconds: number,
  nowMs: number,
): boolean {
  if (claim === null) return false;
  if (!Number.isFinite(claim.claimedAtMs) || !Number.isFinite(nowMs)) return false;
  if (!Number.isFinite(heartbeatTtlSeconds) || heartbeatTtlSeconds <= 0) return false;
  return claim.claimedAtMs + heartbeatTtlSeconds * 1_000 > nowMs;
}

export function isEnvironmentWorkLeaseExpired(
  item: Pick<EnvironmentWorkItemRecord, "state" | "claim" | "heartbeatTtlSeconds">,
  nowMs: number,
): boolean {
  if (item.state !== "starting" && item.state !== "active") {
    return false;
  }
  if (item.claim === null) return false;
  return item.claim.claimedAtMs + item.heartbeatTtlSeconds * 1_000 <= nowMs;
}

export function isEnvironmentWorkClaimable(
  item: Pick<EnvironmentWorkItemRecord, "state" | "claim" | "heartbeatTtlSeconds">,
  nowMs: number,
  reclaimBeforeMs: number,
): boolean {
  if (item.state === "queued") {
    return item.claim === null || item.claim.claimedAtMs <= reclaimBeforeMs;
  }
  return isEnvironmentWorkLeaseExpired(item, nowMs);
}

function compareStringsLexicographically(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/**
 * Starvation-free claim order shared across Memory and SQL stores (INV-L5):
 * `COALESCE(claim_at, created_at) ASC, created_at ASC, id ASC`.
 * A rejected/retried delivery gets bumped to its new `claimedAtMs`, preventing
 * it from starving newer un-offered Work.
 */
export function compareEnvironmentWorkClaimOrder(
  left: Pick<EnvironmentWorkItemRecord, "id" | "createdAtMs" | "claim">,
  right: Pick<EnvironmentWorkItemRecord, "id" | "createdAtMs" | "claim">,
): number {
  const leftPriority = left.claim?.claimedAtMs ?? left.createdAtMs;
  const rightPriority = right.claim?.claimedAtMs ?? right.createdAtMs;
  if (leftPriority !== rightPriority) return leftPriority - rightPriority;
  if (left.createdAtMs !== right.createdAtMs) return left.createdAtMs - right.createdAtMs;
  return compareStringsLexicographically(left.id, right.id);
}

export function selectClaimableEnvironmentWork<
  T extends Pick<EnvironmentWorkItemRecord, "id" | "state" | "createdAtMs" | "claim" | "heartbeatTtlSeconds">,
>(
  items: readonly T[],
  nowMs: number,
  reclaimBeforeMs: number,
): T[] {
  return items
    .filter((item) => isEnvironmentWorkClaimable(item, nowMs, reclaimBeforeMs))
    .sort(compareEnvironmentWorkClaimOrder);
}

/**
 * Pure ADR 0005 bearer authorization rule shared by Ring-1 invariants and Ring-2
 * `isCurrentEnvironmentWorkClaim`. Ensures expired leases never write Session state,
 * `queued` reservations only allow `/ack`, and `stopping`/`stopped` reject Session writes.
 */
export function authorizeEnvironmentWorkBearer(
  item: Pick<EnvironmentWorkItemRecord, "state" | "data" | "claim" | "heartbeatTtlSeconds">,
  request: {
    readonly sessionId: string;
    readonly generation: number;
    readonly tokenMatches: boolean;
    readonly requestKind: EnvironmentWorkBearerRequestKind;
    readonly nowMs: number;
  },
): boolean {
  if (
    item.data.type !== "session"
    || item.data.id !== request.sessionId
    || item.claim === null
    || !Number.isSafeInteger(request.generation)
    || item.claim.generation !== request.generation
    || !request.tokenMatches
  ) {
    return false;
  }

  if (item.state === "queued") {
    return (
      request.requestKind === "ack"
      && isEnvironmentWorkClaimLive(item.claim, item.heartbeatTtlSeconds, request.nowMs)
    );
  }
  if (item.state === "starting" || item.state === "active") {
    if (request.requestKind === "work_control") return true;
    if (request.requestKind === "session_access") {
      return isEnvironmentWorkClaimLive(item.claim, item.heartbeatTtlSeconds, request.nowMs);
    }
    return false;
  }
  if (item.state === "stopping") {
    return request.requestKind === "work_control";
  }
  return false;
}

/**
 * Pure ADR 0005 host claim authorization rule shared by Ring-1 invariants and Ring-3
 * `SqlEnvironmentWorkClaimPort`. Only live consumable states may `open`; `stopping` keeps
 * `is_current`/`publish` while live; `stopped` permits only `publish_final` when `stoppedAt`
 * fell inside the claim's active TTL window.
 */
export function authorizeEnvironmentWorkHostClaim(
  item: Pick<
    EnvironmentWorkItemRecord,
    "state" | "data" | "claim" | "lastClaimAtMs" | "claimGeneration" | "heartbeatTtlSeconds" | "stoppedAtMs"
  >,
  request: {
    readonly sessionId: string;
    readonly generation: number;
    readonly nowMs: number;
    readonly mode: EnvironmentWorkHostClaimMode;
  },
): boolean {
  if (
    !Number.isSafeInteger(request.generation)
    || request.generation < 1
    || item.data.type !== "session"
    || item.data.id !== request.sessionId
    || item.claimGeneration !== request.generation
  ) {
    return false;
  }

  const live = item.claim !== null
    && isEnvironmentWorkClaimLive(item.claim, item.heartbeatTtlSeconds, request.nowMs);

  if (request.mode === "open") {
    return isConsumableEnvironmentWorkState(item.state) && live;
  }
  if (request.mode === "is_current" || request.mode === "publish") {
    return (isConsumableEnvironmentWorkState(item.state) || item.state === "stopping") && live;
  }
  if (
    (isConsumableEnvironmentWorkState(item.state) || item.state === "stopping")
    && live
  ) {
    return true;
  }
  return (
    item.state === "stopped"
    && item.lastClaimAtMs !== null
    && item.stoppedAtMs !== null
    && item.stoppedAtMs <= item.lastClaimAtMs + item.heartbeatTtlSeconds * 1_000
  );
}

export function computeEnvironmentWorkQueueStats(
  state: EnvironmentWorkPoolState,
  filter: {
    readonly workspaceId: string;
    readonly environmentId: string;
    readonly workerActiveSinceMs: number;
  },
): EnvironmentWorkQueueStatsRecord {
  const queued: EnvironmentWorkItemRecord[] = [];
  for (const item of state.items.values()) {
    if (
      item.workspaceId === filter.workspaceId
      && item.environmentId === filter.environmentId
      && item.state === "queued"
    ) {
      queued.push(item);
    }
  }
  let depth = 0;
  let pending = 0;
  let oldestQueuedAtMs: number | null = null;
  for (const item of queued) {
    if (item.claim === null) depth += 1;
    else pending += 1;
    if (oldestQueuedAtMs === null || item.createdAtMs < oldestQueuedAtMs) {
      oldestQueuedAtMs = item.createdAtMs;
    }
  }
  const workerPrefix = `${filter.workspaceId}\0${filter.environmentId}\0`;
  let totalWorkers = 0;
  let activeWorkers = 0;
  for (const [key, polledAtMs] of state.workerPolls.entries()) {
    if (!key.startsWith(workerPrefix)) continue;
    totalWorkers += 1;
    if (polledAtMs >= filter.workerActiveSinceMs) {
      activeWorkers += 1;
    }
  }
  return {
    depth,
    oldestQueuedAtMs,
    pending,
    workersPolling: totalWorkers === 0 ? null : activeWorkers,
  };
}

/**
 * Finite discrete hash for BFS state exploration over `EnvironmentWorkPoolState`.
 * Encodes relative claim-priority rank among items rather than raw monotonic timestamps,
 * and caps `claimGeneration` in the hash key at 3 so repeated reclaim cycles stay finite.
 */
export function hashEnvironmentWorkPoolDiscreteState(state: EnvironmentWorkPoolState): string {
  const byClaimPriority = [...state.items.values()].sort(compareEnvironmentWorkClaimOrder);
  const rankByKey = new Map<string, number>();
  for (let i = 0; i < byClaimPriority.length; i += 1) {
    const item = byClaimPriority[i]!;
    rankByKey.set(environmentWorkKey(item.workspaceId, item.environmentId, item.id), i);
  }

  const orderedById = [...state.items.entries()].sort((a, b) => compareStringsLexicographically(a[0], b[0]));
  return orderedById
    .map(([key, item]) => {
      const rank = rankByKey.get(key) ?? -1;
      const genBucket = item.claimGeneration <= 3 ? item.claimGeneration : 3;
      const claimTag = item.claim === null
        ? "-"
        : `${item.claim.workerId ?? "null"}:g${Math.min(item.claim.generation, 3)}:t${item.heartbeatTtlSeconds}`;
      const flags = [
        item.acknowledgedAtMs !== null ? "a" : "",
        item.startedAtMs !== null ? "s" : "",
        item.latestHeartbeatAtMs !== null ? "h" : "",
        item.stopRequestedAtMs !== null ? "r" : "",
        item.stoppedAtMs !== null ? "x" : "",
        item.lastClaimAtMs !== null ? "l" : "",
      ].join("");
      return `${item.id}:${item.state}:g${genBucket}:rk${rank}:c[${claimTag}]:f[${flags}]`;
    })
    .join("|");
}
