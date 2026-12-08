import {
  constantTimeEqualHex,
  isOpaqueEnvironmentWorkToken,
  opaqueEnvironmentWorkTokenSha256,
  type EnvironmentWorkQueueStats,
  type EnvironmentWorkSecret,
} from "@open-managed-agents/domain/environment-work";
import {
  applyEnvironmentWorkItemRecord,
  compareEnvironmentWorkClaimOrder,
  computeEnvironmentWorkQueueStats,
  environmentWorkKey,
  environmentWorkWorkerKey,
  isConsumableEnvironmentWorkState,
  selectClaimableEnvironmentWork,
  toEnvironmentWorkItemRecord,
  transitionEnvironmentWorkClaim,
  type ClaimAvailableEnvironmentWork,
  type ClaimAvailableEnvironmentWorkResult,
  type ClaimableEnvironmentWorkWakeup,
  type EnvironmentWorkItemRecord,
  type EnvironmentWorkLocation,
  type EnvironmentWorkRecord,
  type EnvironmentWorkStore,
  type FindActiveEnvironmentSessionWork,
  type GetEnvironmentWorkQueueStatsRecord,
  type InsertEnvironmentWorkRecord,
  type ListClaimableEnvironmentWorkWakeups,
  type ListEnvironmentWorkRecords,
  type ReplaceEnvironmentWorkRecord,
  type ReplaceEnvironmentWorkRecordResult,
  type StoredEnvironmentWork,
} from "@open-managed-agents/environment-work-store";

interface InternalStoredWork extends StoredEnvironmentWork {
  workspaceId: string;
  claimGeneration: number;
  lastClaimAtMs: number | null;
}

function epochMs(value: string): number {
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid Environment Work timestamp: ${value}`);
  }
  return parsed;
}

function canonicalIso(value: string): string {
  return new Date(epochMs(value)).toISOString();
}

async function prepareMemorySecret(
  secret: EnvironmentWorkSecret,
  state: StoredEnvironmentWork["work"]["state"],
  claim: StoredEnvironmentWork["claim"],
): Promise<{ stored: EnvironmentWorkSecret; ephemeralSessionsToken: string | null }> {
  const base: Omit<EnvironmentWorkSecret, "sessionsToken"> = {
    ...(secret.apiBaseUrl !== undefined && { apiBaseUrl: secret.apiBaseUrl }),
    ...(secret.claimGeneration !== undefined && { claimGeneration: secret.claimGeneration }),
  };
  if (isOpaqueEnvironmentWorkToken(secret.sessionsToken)) {
    const hash = await opaqueEnvironmentWorkTokenSha256(secret.sessionsToken);
    if (hash === null) throw new Error("Invalid opaque Environment Work sessions_token");
    if (secret.tokenHash !== undefined && !constantTimeEqualHex(secret.tokenHash, hash)) {
      throw new Error("Environment Work sessions_token hash mismatch");
    }
    if (state === "stopped" || claim === null) {
      return { stored: { ...base, sessionsToken: "" }, ephemeralSessionsToken: state === "stopped" ? null : secret.sessionsToken };
    }
    const expiresAtIso = secret.tokenExpiresAt === undefined ? undefined : canonicalIso(secret.tokenExpiresAt);
    return {
      stored: { ...base, sessionsToken: "", tokenHash: hash, ...(expiresAtIso !== undefined && { tokenExpiresAt: expiresAtIso }) },
      ephemeralSessionsToken: secret.sessionsToken,
    };
  }
  if (secret.sessionsToken === "" && typeof secret.tokenHash === "string" && secret.tokenHash.length > 0) {
    if (state === "stopped" || claim === null) {
      return { stored: { ...base, sessionsToken: "" }, ephemeralSessionsToken: null };
    }
    const expiresAtIso = secret.tokenExpiresAt === undefined ? undefined : canonicalIso(secret.tokenExpiresAt);
    return {
      stored: { ...base, sessionsToken: "", tokenHash: secret.tokenHash, ...(expiresAtIso !== undefined && { tokenExpiresAt: expiresAtIso }) },
      ephemeralSessionsToken: null,
    };
  }
  return { stored: { ...secret }, ephemeralSessionsToken: null };
}

function normalizeRecordTimestamps(record: EnvironmentWorkRecord): EnvironmentWorkRecord {
  const work = {
    ...record.work,
    data: { ...record.work.data },
    metadata: { ...record.work.metadata },
    createdAt: canonicalIso(record.work.createdAt),
    acknowledgedAt: record.work.acknowledgedAt === null ? null : canonicalIso(record.work.acknowledgedAt),
    latestHeartbeatAt: record.work.latestHeartbeatAt === null ? null : canonicalIso(record.work.latestHeartbeatAt),
    startedAt: record.work.startedAt === null ? null : canonicalIso(record.work.startedAt),
    stopRequestedAt: record.work.stopRequestedAt === null ? null : canonicalIso(record.work.stopRequestedAt),
    stoppedAt: record.work.stoppedAt === null ? null : canonicalIso(record.work.stoppedAt),
  };
  return {
    work,
    secret: { ...record.secret },
    claim: record.claim === null
      ? null
      : {
          claimedAt: canonicalIso(record.claim.claimedAt),
          workerId: record.claim.workerId,
          generation: record.claim.generation,
        },
    heartbeatTtlSeconds: record.heartbeatTtlSeconds,
  };
}

function cloneStored(record: InternalStoredWork): StoredEnvironmentWork {
  const cloned = normalizeRecordTimestamps(record);
  const work = cloned.work.state === "queued"
    ? {
        ...cloned.work,
        acknowledgedAt: null,
        latestHeartbeatAt: null,
        startedAt: null,
        state: "queued" as const,
      }
    : cloned.work;
  return {
    ...cloned,
    work,
    claim: work.state === "stopped" ? null : cloned.claim,
    revision: record.revision,
  };
}

function compareDescendingCreatedAt(left: InternalStoredWork, right: InternalStoredWork): number {
  const leftCreated = epochMs(left.work.createdAt);
  const rightCreated = epochMs(right.work.createdAt);
  if (rightCreated !== leftCreated) return rightCreated - leftCreated;
  return right.work.id < left.work.id ? -1 : right.work.id > left.work.id ? 1 : 0;
}

function toInternalItem(entry: InternalStoredWork): EnvironmentWorkItemRecord {
  return toEnvironmentWorkItemRecord(entry.workspaceId, entry, {
    claimGeneration: entry.claimGeneration,
    lastClaimAtMs: entry.lastClaimAtMs,
  });
}

export class MemoryEnvironmentWorkStore implements EnvironmentWorkStore {
  private readonly records = new Map<string, InternalStoredWork>();
  private readonly workerPolls = new Map<string, number>();

  constructor(
    private readonly recovery?: {
      sessionRevision?(input: { workspaceId: string; sessionId: string }): number | null;
      isSessionArchived?(input: { workspaceId: string; sessionId: string }): boolean;
    },
  ) {}

  async ensureSession(input: InsertEnvironmentWorkRecord): Promise<StoredEnvironmentWork> {
    if (input.record.work.data.type !== "session" || input.record.work.state !== "queued" || input.record.claim !== null) {
      throw new Error("Session ensure requires a fresh queued Work");
    }
    const normalized = normalizeRecordTimestamps(input.record);
    const prepared = await prepareMemorySecret(normalized.secret, normalized.work.state, normalized.claim);
    // No await between lookup and insert: the memory adapter's atomic operation.
    // SQL implementations must instead serialize against the durable Session row.
    if (
      input.expectedSessionRevision !== undefined
      && this.recovery?.sessionRevision?.({
        workspaceId: input.workspaceId,
        sessionId: input.record.work.data.id,
      }) !== input.expectedSessionRevision
    ) {
      throw new Error("Session Work recovery snapshot changed or unavailable");
    }
    const current = [...this.records.values()].find((candidate) =>
      candidate.workspaceId === input.workspaceId
      && candidate.work.data.type === "session"
      && candidate.work.data.id === input.record.work.data.id
      && isConsumableEnvironmentWorkState(candidate.work.state));
    if (current) {
      if (current.work.environmentId !== input.record.work.environmentId) {
        throw new Error("Session Work environment mismatch");
      }
      return cloneStored(current);
    }
    const recordKey = environmentWorkKey(
      input.workspaceId,
      normalized.work.environmentId,
      normalized.work.id,
    );
    if (this.records.has(recordKey)) {
      throw new Error(`Environment Work ${normalized.work.id} already exists`);
    }
    const stored: InternalStoredWork = {
      ...normalized,
      secret: prepared.stored,
      workspaceId: input.workspaceId,
      revision: 1,
      claimGeneration: normalized.claim?.generation ?? 0,
      lastClaimAtMs: normalized.claim === null ? null : epochMs(normalized.claim.claimedAt),
    };
    this.records.set(recordKey, stored);
    const cloned = cloneStored(stored);
    return prepared.ephemeralSessionsToken === null
      ? cloned
      : { ...cloned, secret: { ...cloned.secret, sessionsToken: prepared.ephemeralSessionsToken } };
  }

  async insert(input: InsertEnvironmentWorkRecord): Promise<StoredEnvironmentWork> {
    const normalized = normalizeRecordTimestamps(input.record);
    const prepared = await prepareMemorySecret(normalized.secret, normalized.work.state, normalized.claim);
    const recordKey = environmentWorkKey(
      input.workspaceId,
      normalized.work.environmentId,
      normalized.work.id,
    );
    if (this.records.has(recordKey)) {
      throw new Error(`Environment Work ${normalized.work.id} already exists`);
    }
    const stored: InternalStoredWork = {
      ...normalized,
      secret: prepared.stored,
      workspaceId: input.workspaceId,
      revision: 1,
      claimGeneration: normalized.claim?.generation ?? 0,
      lastClaimAtMs: normalized.claim === null ? null : epochMs(normalized.claim.claimedAt),
    };
    this.records.set(recordKey, stored);
    const cloned = cloneStored(stored);
    return prepared.ephemeralSessionsToken === null
      ? cloned
      : { ...cloned, secret: { ...cloned.secret, sessionsToken: prepared.ephemeralSessionsToken } };
  }

  async find(input: EnvironmentWorkLocation): Promise<StoredEnvironmentWork | null> {
    const record = this.records.get(
      environmentWorkKey(input.workspaceId, input.environmentId, input.workId),
    );
    return record === undefined ? null : cloneStored(record);
  }

  async findActiveSession(
    input: FindActiveEnvironmentSessionWork,
  ): Promise<StoredEnvironmentWork | null> {
    const record = [...this.records.values()]
      .filter((candidate) =>
        candidate.workspaceId === input.workspaceId
        && candidate.work.state !== "stopped"
        && candidate.work.data.type === "session"
        && candidate.work.data.id === input.sessionId)
      .sort(compareDescendingCreatedAt)[0];
    return record === undefined ? null : cloneStored(record);
  }

  async list(input: ListEnvironmentWorkRecords): Promise<StoredEnvironmentWork[]> {
    if (!Number.isInteger(input.limit) || input.limit < 1) {
      throw new Error("Environment Work list limit must be a positive integer");
    }
    const cursorMs = input.position === undefined ? undefined : epochMs(input.position.createdAt);
    return [...this.records.values()]
      .filter((candidate) => {
        if (candidate.workspaceId !== input.workspaceId || candidate.work.environmentId !== input.environmentId) {
          return false;
        }
        if (cursorMs === undefined || input.position === undefined) return true;
        const createdMs = epochMs(candidate.work.createdAt);
        return createdMs < cursorMs
          || (createdMs === cursorMs && candidate.work.id < input.position.workId);
      })
      .sort(compareDescendingCreatedAt)
      .slice(0, input.limit)
      .map(cloneStored);
  }

  async replace(
    input: ReplaceEnvironmentWorkRecord,
  ): Promise<ReplaceEnvironmentWorkRecordResult> {
    if (
      input.next.work.id !== input.workId
      || input.next.work.environmentId !== input.environmentId
    ) {
      throw new Error("Replacement Environment Work identity does not match its target");
    }
    const normalized = normalizeRecordTimestamps(input.next);
    const nextClaim = normalized.work.state === "stopped"
      ? null
      : normalized.claim;
    const prepared = await prepareMemorySecret(normalized.secret, normalized.work.state, nextClaim);
    // No await between reading current revision and writing the replacement.
    const recordKey = environmentWorkKey(input.workspaceId, input.environmentId, input.workId);
    const current = this.records.get(recordKey);
    if (current === undefined) return { type: "not_found" };
    if (current.revision !== input.expectedRevision) {
      return { type: "revision_conflict", actualRevision: current.revision };
    }
    const preservedClaimAtMs = normalized.claim !== null
      ? epochMs(normalized.claim.claimedAt)
      : normalized.work.state === "stopped"
        ? (current.claim !== null ? epochMs(current.claim.claimedAt) : current.lastClaimAtMs)
        : null;
    const record: InternalStoredWork = {
      ...normalized,
      secret: prepared.stored,
      workspaceId: input.workspaceId,
      claim: nextClaim,
      claimGeneration: normalized.claim?.generation ?? current.claimGeneration,
      lastClaimAtMs: preservedClaimAtMs,
      revision: current.revision + 1,
    };
    this.records.set(recordKey, record);
    const cloned = cloneStored(record);
    return {
      type: "replaced",
      record: prepared.ephemeralSessionsToken === null
        ? cloned
        : { ...cloned, secret: { ...cloned.secret, sessionsToken: prepared.ephemeralSessionsToken } },
    };
  }

  async claimAvailable(
    input: ClaimAvailableEnvironmentWork,
  ): Promise<ClaimAvailableEnvironmentWorkResult> {
    const claimedAtMs = epochMs(input.claimedAt);
    const reclaimBeforeMs = epochMs(input.reclaimBefore);
    if (input.workerId !== null) {
      this.workerPolls.set(
        environmentWorkWorkerKey(input.workspaceId, input.environmentId, input.workerId),
        claimedAtMs,
      );
    }

    const scoped = [...this.records.values()]
      .filter((entry) =>
        entry.workspaceId === input.workspaceId
        && entry.work.environmentId === input.environmentId)
      .map((entry) => ({ entry, fsm: toInternalItem(entry) }));

    const chosen = selectClaimableEnvironmentWork(
      scoped.map((pair) => pair.fsm),
      claimedAtMs,
      reclaimBeforeMs,
    )[0];
    if (!chosen) return { type: "empty" };

    const targetPair = scoped.find((pair) => pair.fsm.id === chosen.id)!;
    const claimed = transitionEnvironmentWorkClaim(targetPair.fsm, {
      claimedAtMs,
      reclaimBeforeMs,
      workerId: input.workerId,
      heartbeatTtlSeconds: input.heartbeatTtlSeconds,
    });
    if (!claimed.ok) return { type: "empty" };

    const updatedRecord = applyEnvironmentWorkItemRecord(claimed.item, targetPair.entry);
    const clearedSecret: EnvironmentWorkSecret = updatedRecord.secret.sessionsToken === ""
      ? {
          sessionsToken: "",
          ...(updatedRecord.secret.apiBaseUrl !== undefined && { apiBaseUrl: updatedRecord.secret.apiBaseUrl }),
          ...(updatedRecord.secret.claimGeneration !== undefined && { claimGeneration: updatedRecord.secret.claimGeneration }),
        }
      : updatedRecord.secret;
    const updatedInternal: InternalStoredWork = {
      ...updatedRecord,
      secret: clearedSecret,
      workspaceId: input.workspaceId,
      revision: claimed.item.revision,
      claimGeneration: claimed.item.claimGeneration,
      lastClaimAtMs: claimed.item.lastClaimAtMs,
    };
    this.records.set(
      environmentWorkKey(input.workspaceId, input.environmentId, updatedInternal.work.id),
      updatedInternal,
    );
    return { type: "claimed", record: cloneStored(updatedInternal) };
  }

  async listClaimableWakeups(
    input: ListClaimableEnvironmentWorkWakeups,
  ): Promise<ClaimableEnvironmentWorkWakeup[]> {
    if (!Number.isInteger(input.limit) || input.limit < 1 || input.limit > 100) {
      throw new Error("Claimable work wakeup limit must be 1..100");
    }
    const nowMs = epochMs(input.now);
    const reclaimBeforeMs = epochMs(input.reclaimBefore);
    const sessionItems = [...this.records.values()]
      .filter((entry) =>
        entry.work.data.type === "session"
        && !(this.recovery?.isSessionArchived?.({
          workspaceId: entry.workspaceId,
          sessionId: entry.work.data.id,
        }) ?? false))
      .map((entry) => toInternalItem(entry));
    const claimable = selectClaimableEnvironmentWork(sessionItems, nowMs, reclaimBeforeMs)
      .filter(
        (item): item is EnvironmentWorkItemRecord & { state: "queued" | "starting" | "active" } =>
          isConsumableEnvironmentWorkState(item.state),
      )
      .sort(compareEnvironmentWorkClaimOrder)
      .slice(0, input.limit);
    return claimable.map((item) => ({
      workspaceId: item.workspaceId,
      environmentId: item.environmentId,
      sessionId: item.data.id,
      workId: item.id,
      state: item.state,
      createdAt: new Date(item.createdAtMs).toISOString(),
    }));
  }

  async queueStats(
    input: GetEnvironmentWorkQueueStatsRecord,
  ): Promise<EnvironmentWorkQueueStats> {
    const items = new Map<string, EnvironmentWorkItemRecord>();
    for (const [key, entry] of this.records.entries()) {
      items.set(key, toInternalItem(entry));
    }
    const stats = computeEnvironmentWorkQueueStats(
      { items, workerPolls: this.workerPolls },
      {
        workspaceId: input.workspaceId,
        environmentId: input.environmentId,
        workerActiveSinceMs: epochMs(input.workerActiveSince),
      },
    );
    return {
      depth: stats.depth,
      oldestQueuedAt: stats.oldestQueuedAtMs === null ? null : new Date(stats.oldestQueuedAtMs).toISOString(),
      pending: stats.pending,
      workersPolling: stats.workersPolling,
    };
  }
}
