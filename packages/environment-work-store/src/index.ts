import {
  environmentWorkSecretMatchesToken,
  type EnvironmentWork,
  type EnvironmentWorkQueueStats,
  type EnvironmentWorkSecret,
} from "@open-managed-agents/domain/environment-work";
import {
  assertEnvironmentWorkPoolInvariants,
  authorizeEnvironmentWorkBearer,
  authorizeEnvironmentWorkHostClaim,
  checkEnvironmentWorkClaimOrderInvariants,
  checkEnvironmentWorkItemInvariants,
  checkEnvironmentWorkPoolInvariants,
  compareEnvironmentWorkClaimOrder,
  computeEnvironmentWorkQueueStats,
  DEFAULT_ENVIRONMENT_WORK_HEARTBEAT_TTL_SECONDS,
  environmentWorkKey,
  environmentWorkWorkerKey,
  initialEnvironmentWorkPoolState,
  isConsumableEnvironmentWorkState,
  isEnvironmentWorkClaimable,
  isEnvironmentWorkClaimLive,
  isEnvironmentWorkLeaseExpired,
  selectClaimableEnvironmentWork,
  stepEnvironmentWorkPool,
  transitionEnvironmentWorkAcknowledge,
  transitionEnvironmentWorkClaim,
  transitionEnvironmentWorkHeartbeat,
  transitionEnvironmentWorkStop,
  type EnvironmentWorkBearerRequestKind,
  type EnvironmentWorkClaimRecord,
  type EnvironmentWorkDataRecord,
  type EnvironmentWorkHostClaimMode,
  type EnvironmentWorkItemRecord,
  type EnvironmentWorkPoolEffect,
  type EnvironmentWorkPoolInput,
  type EnvironmentWorkPoolState,
  type EnvironmentWorkQueueStatsRecord,
  type EnvironmentWorkRejectionReason,
} from "@open-managed-agents/session-fsm/environment-work";

export type { EnvironmentWorkQueueStats } from "@open-managed-agents/domain/environment-work";
export {
  assertEnvironmentWorkPoolInvariants,
  authorizeEnvironmentWorkBearer,
  authorizeEnvironmentWorkHostClaim,
  checkEnvironmentWorkClaimOrderInvariants,
  checkEnvironmentWorkItemInvariants,
  checkEnvironmentWorkPoolInvariants,
  compareEnvironmentWorkClaimOrder,
  computeEnvironmentWorkQueueStats,
  DEFAULT_ENVIRONMENT_WORK_HEARTBEAT_TTL_SECONDS,
  environmentWorkKey,
  environmentWorkWorkerKey,
  initialEnvironmentWorkPoolState,
  isConsumableEnvironmentWorkState,
  isEnvironmentWorkClaimable,
  isEnvironmentWorkClaimLive,
  isEnvironmentWorkLeaseExpired,
  selectClaimableEnvironmentWork,
  stepEnvironmentWorkPool,
  transitionEnvironmentWorkAcknowledge,
  transitionEnvironmentWorkClaim,
  transitionEnvironmentWorkHeartbeat,
  transitionEnvironmentWorkStop,
};
export type {
  EnvironmentWorkBearerRequestKind,
  EnvironmentWorkClaimRecord,
  EnvironmentWorkDataRecord,
  EnvironmentWorkHostClaimMode,
  EnvironmentWorkItemRecord,
  EnvironmentWorkPoolEffect,
  EnvironmentWorkPoolInput,
  EnvironmentWorkPoolState,
  EnvironmentWorkQueueStatsRecord,
  EnvironmentWorkRejectionReason,
};

export interface EnvironmentWorkClaim {
  claimedAt: string;
  workerId: string | null;
  /** Monotonic per-Work ownership generation; unchanged by heartbeats. */
  generation: number;
}

export interface EnvironmentWorkRecord {
  work: EnvironmentWork;
  secret: EnvironmentWorkSecret;
  claim: EnvironmentWorkClaim | null;
  heartbeatTtlSeconds: number;
}

export interface StoredEnvironmentWork extends EnvironmentWorkRecord {
  revision: number;
}

export interface EnvironmentWorkLocation {
  workspaceId: string;
  environmentId: string;
  workId: string;
}

export interface FindActiveEnvironmentSessionWork {
  workspaceId: string;
  sessionId: string;
}

export interface InsertEnvironmentWorkRecord {
  workspaceId: string;
  record: EnvironmentWorkRecord;
  /** Recovery is valid only for this canonical history snapshot. */
  expectedSessionRevision?: number;
  recoveryEventIds?: string[];
}

export interface ReplaceEnvironmentWorkRecord extends EnvironmentWorkLocation {
  expectedRevision: number;
  next: EnvironmentWorkRecord;
}

export type ReplaceEnvironmentWorkRecordResult =
  | { type: "replaced"; record: StoredEnvironmentWork }
  | { type: "not_found" }
  | { type: "revision_conflict"; actualRevision: number };

export interface EnvironmentWorkListPosition {
  createdAt: string;
  workId: string;
}

export interface ListEnvironmentWorkRecords {
  workspaceId: string;
  environmentId: string;
  limit: number;
  position?: EnvironmentWorkListPosition;
}

export interface ClaimAvailableEnvironmentWork {
  workspaceId: string;
  environmentId: string;
  claimedAt: string;
  reclaimBefore: string;
  workerId: string | null;
  /** Fresh lease TTL. Reclaim must not inherit the expired generation's TTL. */
  heartbeatTtlSeconds: number;
}

export type ClaimAvailableEnvironmentWorkResult =
  | { type: "claimed"; record: StoredEnvironmentWork }
  | { type: "empty" };

export interface GetEnvironmentWorkQueueStatsRecord {
  workspaceId: string;
  environmentId: string;
  workerActiveSince: string;
}

export interface ClaimableEnvironmentWorkWakeup {
  workspaceId: string;
  environmentId: string;
  sessionId: string;
  workId: string;
  state: "queued" | "starting" | "active";
  createdAt: string;
}

export interface ListClaimableEnvironmentWorkWakeups {
  now: string;
  reclaimBefore: string;
  limit: number;
}

export interface EnvironmentWorkStore {
  /** Atomically reuse queued/starting/active Session work or insert a fresh Work.
   * Never changes an existing Work/claim. Missing support must fail closed. */
  ensureSession?(input: InsertEnvironmentWorkRecord): Promise<StoredEnvironmentWork>;
  insert(input: InsertEnvironmentWorkRecord): Promise<StoredEnvironmentWork>;
  find(input: EnvironmentWorkLocation): Promise<StoredEnvironmentWork | null>;
  findActiveSession(
    input: FindActiveEnvironmentSessionWork,
  ): Promise<StoredEnvironmentWork | null>;
  list(input: ListEnvironmentWorkRecords): Promise<StoredEnvironmentWork[]>;
  listClaimableWakeups?(
    input: ListClaimableEnvironmentWorkWakeups,
  ): Promise<ClaimableEnvironmentWorkWakeup[]>;
  replace(
    input: ReplaceEnvironmentWorkRecord,
  ): Promise<ReplaceEnvironmentWorkRecordResult>;
  claimAvailable(
    input: ClaimAvailableEnvironmentWork,
  ): Promise<ClaimAvailableEnvironmentWorkResult>;
  queueStats(
    input: GetEnvironmentWorkQueueStatsRecord,
  ): Promise<EnvironmentWorkQueueStats>;
}

export interface CurrentEnvironmentWorkClaim {
  workspaceId: string;
  environmentId: string;
  sessionId: string;
  workId: string;
  claimedAt: string;
  generation: number;
  token: string;
  method: string;
  path: string;
}

function epochMs(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid Environment Work timestamp: ${value}`);
  }
  return parsed;
}

export function toEnvironmentWorkItemRecord(
  workspaceId: string,
  stored: EnvironmentWorkRecord & { revision?: number },
  internal?: {
    readonly claimGeneration?: number;
    readonly lastClaimAtMs?: number | null;
  },
): EnvironmentWorkItemRecord {
  const claim = stored.claim === null
    ? null
    : {
        claimedAtMs: epochMs(stored.claim.claimedAt),
        workerId: stored.claim.workerId,
        generation: stored.claim.generation,
      };
  return {
    id: stored.work.id,
    workspaceId,
    environmentId: stored.work.environmentId,
    data: { ...stored.work.data },
    state: stored.work.state,
    createdAtMs: epochMs(stored.work.createdAt),
    acknowledgedAtMs: stored.work.acknowledgedAt == null ? null : epochMs(stored.work.acknowledgedAt),
    startedAtMs: stored.work.startedAt == null ? null : epochMs(stored.work.startedAt),
    latestHeartbeatAtMs: stored.work.latestHeartbeatAt == null ? null : epochMs(stored.work.latestHeartbeatAt),
    stopRequestedAtMs: stored.work.stopRequestedAt == null ? null : epochMs(stored.work.stopRequestedAt),
    stoppedAtMs: stored.work.stoppedAt == null ? null : epochMs(stored.work.stoppedAt),
    claim,
    lastClaimAtMs: internal?.lastClaimAtMs ?? claim?.claimedAtMs ?? null,
    claimGeneration: internal?.claimGeneration ?? stored.claim?.generation ?? 0,
    heartbeatTtlSeconds: stored.heartbeatTtlSeconds,
    revision: stored.revision ?? 1,
  };
}

export function applyEnvironmentWorkItemRecord(
  item: EnvironmentWorkItemRecord,
  base: EnvironmentWorkRecord,
): EnvironmentWorkRecord {
  return {
    work: {
      ...base.work,
      id: item.id,
      environmentId: item.environmentId,
      data: { ...item.data },
      state: item.state,
      createdAt: new Date(item.createdAtMs).toISOString(),
      acknowledgedAt: item.acknowledgedAtMs === null ? null : new Date(item.acknowledgedAtMs).toISOString(),
      startedAt: item.startedAtMs === null ? null : new Date(item.startedAtMs).toISOString(),
      latestHeartbeatAt: item.latestHeartbeatAtMs === null ? null : new Date(item.latestHeartbeatAtMs).toISOString(),
      stopRequestedAt: item.stopRequestedAtMs === null ? null : new Date(item.stopRequestedAtMs).toISOString(),
      stoppedAt: item.stoppedAtMs === null ? null : new Date(item.stoppedAtMs).toISOString(),
    },
    secret: { ...base.secret },
    claim: item.claim === null
      ? null
      : {
          claimedAt: new Date(item.claim.claimedAtMs).toISOString(),
          workerId: item.claim.workerId,
          generation: item.claim.generation,
        },
    heartbeatTtlSeconds: item.heartbeatTtlSeconds,
  };
}

/**
 * Resolve a bearer against the current claimed Work, not merely its
 * cryptographic expiry. A replacement claim rotates the stored token and
 * immediately fences the previous executor from canonical Session writes.
 */
export async function isCurrentEnvironmentWorkClaim(
  dependencies: { store: EnvironmentWorkStore; now(): Date },
  claim: CurrentEnvironmentWorkClaim,
): Promise<boolean> {
  const current = await dependencies.store.find({
    workspaceId: claim.workspaceId,
    environmentId: claim.environmentId,
    workId: claim.workId,
  });
  if (current === null) return false;

  const encodedEnvironment = encodeURIComponent(claim.environmentId);
  const encodedWork = encodeURIComponent(claim.workId);
  const ackPath = `/v1/environments/${encodedEnvironment}/work/${encodedWork}/ack`;
  const workControlRequest = claim.path.startsWith(
    `/v1/environments/${encodedEnvironment}/work/${encodedWork}/`,
  );

  // Poll reserves a queued item. Its scoped bearer must only be able to POST /ack
  // before the item becomes starting, without granting Session access yet.
  if (current.work.state === "queued" && (claim.method !== "POST" || claim.path !== ackPath)) {
    return false;
  }

  const requestKind: EnvironmentWorkBearerRequestKind = current.work.state === "queued"
    ? "ack"
    : workControlRequest
      ? "work_control"
      : "session_access";

  return authorizeEnvironmentWorkBearer(
    toEnvironmentWorkItemRecord(claim.workspaceId, current),
    {
      sessionId: claim.sessionId,
      generation: claim.generation,
      tokenMatches: await environmentWorkSecretMatchesToken(current.secret, claim.token),
      requestKind,
      nowMs: dependencies.now().getTime(),
    },
  );
}
