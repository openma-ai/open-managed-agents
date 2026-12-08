import { log, logWarn } from "@open-managed-agents/shared/log";
import type {
  AcknowledgeEnvironmentWorkCommand,
  AcknowledgeEnvironmentWorkResult,
  EnvironmentWorkApplicationPort,
  EnvironmentWorkResult,
  GetEnvironmentWorkQueueStatsQuery,
  GetEnvironmentWorkQueueStatsResult,
  HeartbeatEnvironmentWorkCommand,
  HeartbeatEnvironmentWorkResult,
  ListEnvironmentWorkQuery,
  ListEnvironmentWorkResult,
  PollEnvironmentWorkQuery,
  PollEnvironmentWorkResult,
  RetrieveEnvironmentWorkQuery,
  StopEnvironmentWorkCommand,
  StopEnvironmentWorkResult,
  UpdateEnvironmentWorkCommand,
  UpdateEnvironmentWorkResult,
} from "../ports/environment-work";
import type { EnvironmentWorkAvailabilityWaiterPort } from "@open-managed-agents/managed-agents-ports/environment-work/availability-waiter";
import type { EnvironmentWorkEnvironmentSourcePort } from "@open-managed-agents/managed-agents-ports/environment-work/environment-source";
import type { EnvironmentWorkSessionCredentialIssuerPort } from "@open-managed-agents/managed-agents-ports/environment-work/credential-issuer";
import {
  applyEnvironmentWorkItemRecord,
  isEnvironmentWorkLeaseExpired,
  toEnvironmentWorkItemRecord,
  transitionEnvironmentWorkAcknowledge,
  transitionEnvironmentWorkHeartbeat,
  transitionEnvironmentWorkStop,
  type EnvironmentWorkStore,
  type EnvironmentWorkRecord,
  type ReplaceEnvironmentWorkRecordResult,
  type StoredEnvironmentWork,
} from "@open-managed-agents/environment-work-store";

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;
const DEFAULT_RECLAIM_MILLISECONDS = 5_000;
const DEFAULT_HEARTBEAT_TTL_SECONDS = 90;

function encodeCursorPart(value: string): string {
  return btoa(encodeURIComponent(value))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function decodeCursorPart(value: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/u.test(value)) return null;
  const standard = value.replaceAll("-", "+").replaceAll("_", "/");
  const padded = standard.padEnd(Math.ceil(standard.length / 4) * 4, "=");
  try {
    const decoded = decodeURIComponent(atob(padded));
    return encodeCursorPart(decoded) === value ? decoded : null;
  } catch {
    return null;
  }
}

function encodeWorkCursor(record: StoredEnvironmentWork): string {
  return [
    "environment-work",
    encodeCursorPart(record.work.environmentId),
    encodeCursorPart(record.work.createdAt),
    encodeCursorPart(record.work.id),
  ].join(".");
}

function decodeWorkCursor(
  value: string,
  environmentId: string,
): { createdAt: string; workId: string } | null {
  const [scope, encodedEnvironmentId, createdAt, workId, extra] = value.split(".");
  if (
    scope !== "environment-work" ||
    encodedEnvironmentId === undefined ||
    createdAt === undefined ||
    workId === undefined ||
    extra !== undefined
  ) return null;
  const decodedEnvironmentId = decodeCursorPart(encodedEnvironmentId);
  const decodedCreatedAt = decodeCursorPart(createdAt);
  const decodedWorkId = decodeCursorPart(workId);
  if (
    decodedEnvironmentId !== environmentId ||
    decodedCreatedAt === null ||
    decodedWorkId === null ||
    decodedWorkId.length === 0 ||
    Number.isNaN(Date.parse(decodedCreatedAt)) ||
    new Date(decodedCreatedAt).toISOString() !== decodedCreatedAt
  ) return null;
  return { createdAt: decodedCreatedAt, workId: decodedWorkId };
}

function patchMetadata(
  current: Record<string, string>,
  patch: Record<string, string | null>,
): Record<string, string> {
  const next = { ...current };
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete next[key];
    else next[key] = value;
  }
  return next;
}

function validateMetadata(metadata: Record<string, string>): string | null {
  const entries = Object.entries(metadata);
  if (entries.length > 16) return "Work metadata may contain at most 16 keys";
  for (const [key, value] of entries) {
    if (key.length < 1 || key.length > 64) {
      return "Work metadata keys must contain 1 to 64 characters";
    }
    if (value.length > 512) {
      return "Work metadata values may contain at most 512 characters";
    }
  }
  return null;
}

function recordWithoutRevision(record: StoredEnvironmentWork): EnvironmentWorkRecord {
  return {
    work: record.work,
    secret: record.secret,
    claim: record.claim,
    heartbeatTtlSeconds: record.heartbeatTtlSeconds,
  };
}

function view(record: StoredEnvironmentWork, exposeSecret: boolean) {
  return {
    ...record.work,
    secret: exposeSecret ? structuredClone(record.secret) : null,
  };
}

export interface EnvironmentWorkApplicationServiceDependencies {
  workspaceId: string;
  environments: EnvironmentWorkEnvironmentSourcePort;
  store: EnvironmentWorkStore;
  availability: EnvironmentWorkAvailabilityWaiterPort;
  credentials: EnvironmentWorkSessionCredentialIssuerPort;
  clock: { now(): Date };
}

export class EnvironmentWorkApplicationService
  implements EnvironmentWorkApplicationPort
{
  constructor(
    private readonly dependencies: EnvironmentWorkApplicationServiceDependencies,
  ) {}

  async retrieveEnvironmentWork(
    query: RetrieveEnvironmentWorkQuery,
  ): Promise<EnvironmentWorkResult> {
    const record = await this.dependencies.store.find({
      workspaceId: this.dependencies.workspaceId,
      environmentId: query.environmentId,
      workId: query.workId,
    });
    return record === null
      ? { type: "not_found" }
      : { type: "found", work: view(record, false) };
  }

  async updateEnvironmentWork(
    command: UpdateEnvironmentWorkCommand,
  ): Promise<UpdateEnvironmentWorkResult> {
    const current = await this.dependencies.store.find({
      workspaceId: this.dependencies.workspaceId,
      environmentId: command.environmentId,
      workId: command.workId,
    });
    if (current === null) return { type: "not_found" };
    const metadata = patchMetadata(current.work.metadata, command.metadata);
    const invalid = validateMetadata(metadata);
    if (invalid !== null) return { type: "invalid_request", message: invalid };
    const replaced = await this.dependencies.store.replace({
      workspaceId: this.dependencies.workspaceId,
      environmentId: command.environmentId,
      workId: command.workId,
      expectedRevision: current.revision,
      next: {
        ...recordWithoutRevision(current),
        work: { ...current.work, metadata },
      },
    });
    return this.updatedResult(replaced);
  }

  async listEnvironmentWork(
    query: ListEnvironmentWorkQuery,
  ): Promise<ListEnvironmentWorkResult> {
    const environment = await this.dependencies.environments.find({
      workspaceId: this.dependencies.workspaceId,
      environmentId: query.environmentId,
    });
    if (environment === null || environment.archivedAt !== null) {
      return { type: "not_found" };
    }
    const position =
      query.cursor === undefined
        ? undefined
        : decodeWorkCursor(query.cursor, query.environmentId);
    if (query.cursor !== undefined && position === null) {
      return { type: "invalid_request", message: "Invalid work page cursor" };
    }
    const pageSize = Math.min(
      Math.max(query.pageSize ?? DEFAULT_PAGE_SIZE, 1),
      MAX_PAGE_SIZE,
    );
    const records = await this.dependencies.store.list({
      workspaceId: this.dependencies.workspaceId,
      environmentId: query.environmentId,
      limit: pageSize + 1,
      ...(position !== undefined && position !== null && { position }),
    });
    const page = records.slice(0, pageSize);
    return {
      type: "page",
      page: {
        workItems: page.map((record) => view(record, false)),
        nextCursor:
          records.length > pageSize && page.length > 0
            ? encodeWorkCursor(page[page.length - 1]!)
            : null,
      },
    };
  }

  async acknowledgeEnvironmentWork(
    command: AcknowledgeEnvironmentWorkCommand,
  ): Promise<AcknowledgeEnvironmentWorkResult> {
    const current = await this.dependencies.store.find({
      workspaceId: this.dependencies.workspaceId,
      environmentId: command.environmentId,
      workId: command.workId,
    });
    if (current === null) return { type: "not_found" };
    const acknowledged = transitionEnvironmentWorkAcknowledge(
      toEnvironmentWorkItemRecord(this.dependencies.workspaceId, current),
      this.dependencies.clock.now().getTime(),
    );
    if (!acknowledged.ok) {
      return {
        type: "conflict",
        message: `Work ${command.workId} is not a claimed queued item`,
      };
    }
    const replaced = await this.dependencies.store.replace({
      workspaceId: this.dependencies.workspaceId,
      environmentId: command.environmentId,
      workId: command.workId,
      expectedRevision: current.revision,
      next: applyEnvironmentWorkItemRecord(acknowledged.item, recordWithoutRevision(current)),
    });
    if (replaced.type === "not_found") return { type: "not_found" };
    if (replaced.type === "revision_conflict") {
      return {
        type: "conflict",
        message: `Work changed concurrently at revision ${replaced.actualRevision}`,
      };
    }
    return { type: "acknowledged", work: view(replaced.record, false) };
  }

  async heartbeatEnvironmentWork(
    command: HeartbeatEnvironmentWorkCommand,
  ): Promise<HeartbeatEnvironmentWorkResult> {
    // Other writers bump the Work revision without touching the claim (e.g.
    // terminal publication locks the row by revision). Losing that optimistic
    // race is not a lost lease: re-read and re-validate everything, but only
    // while the claim this heartbeat first observed is still the claim.
    let observedClaim: string | undefined;
    for (let attempt = 0; ; attempt++) {
      const result = await this.heartbeatEnvironmentWorkOnce(command, observedClaim);
      if (result.type !== "conflict") return result.result;
      observedClaim ??= result.claim;
      if (attempt >= 2 || result.claim !== observedClaim) {
        return {
          type: "precondition_failed",
          message: `Work changed concurrently at revision ${result.actualRevision}`,
        };
      }
    }
  }

  private async heartbeatEnvironmentWorkOnce(
    command: HeartbeatEnvironmentWorkCommand,
    observedClaim: string | undefined,
  ): Promise<{ type: "done"; result: HeartbeatEnvironmentWorkResult } | { type: "conflict"; claim: string; actualRevision: number }> {
    const done = (result: HeartbeatEnvironmentWorkResult) => ({ type: "done" as const, result });
    const current = await this.dependencies.store.find({
      workspaceId: this.dependencies.workspaceId,
      environmentId: command.environmentId,
      workId: command.workId,
    });
    if (current === null) return done({ type: "not_found" });
    const claim = JSON.stringify([current.claim?.workerId ?? null, current.claim?.generation ?? null]);
    // A different claim since the first read is a real competitor: never extend it.
    if (observedClaim !== undefined && claim !== observedClaim) return { type: "conflict", claim, actualRevision: current.revision };
    const now = this.dependencies.clock.now();
    const currentItem = toEnvironmentWorkItemRecord(this.dependencies.workspaceId, current);
    const expectedRaw = command.expectedLastHeartbeat;
    const expectedLastHeartbeat = expectedRaw == null
      ? undefined
      : expectedRaw === "NO_HEARTBEAT"
        ? "NO_HEARTBEAT"
        : Date.parse(expectedRaw);
    const hb = transitionEnvironmentWorkHeartbeat(currentItem, {
      nowMs: now.getTime(),
      desiredTtlSeconds: command.desiredTtlSeconds ?? undefined,
      expectedLastHeartbeat,
    });
    if (!hb.ok) {
      if (hb.reason === "lease_expired" || isEnvironmentWorkLeaseExpired(currentItem, now.getTime())) {
        logWarn({ op: "work.lease.lost", tenant_id: this.dependencies.workspaceId, environment_id: command.environmentId, work_id: command.workId, claim_generation: current.claim?.generation, reason: "heartbeat_lease_expired", claimed_at: current.claim?.claimedAt, observed_at: now.toISOString() }, "Expired Work lease rejected");
        return done({
          type: "precondition_failed",
          message: `Work ${command.workId} heartbeat lease has expired`,
        });
      }
      if (hb.reason === "precondition_mismatch") {
        return done({
          type: "precondition_failed",
          message: `Work ${command.workId} heartbeat precondition did not match`,
        });
      }
      if (hb.reason === "not_acknowledged") {
        return done({
          type: "precondition_failed",
          message: `Work ${command.workId} must be acknowledged before heartbeating`,
        });
      }
      return done({
        type: "precondition_failed",
        message: `Work ${command.workId} heartbeat precondition did not match`,
      });
    }
    const replaced = await this.dependencies.store.replace({
      workspaceId: this.dependencies.workspaceId,
      environmentId: command.environmentId,
      workId: command.workId,
      expectedRevision: current.revision,
      next: applyEnvironmentWorkItemRecord(hb.item, recordWithoutRevision(current)),
    });
    if (replaced.type === "not_found") return done({ type: "not_found" });
    if (replaced.type === "revision_conflict") {
      return { type: "conflict", claim, actualRevision: replaced.actualRevision };
    }
    log({ op: "work.lease.renew", tenant_id: this.dependencies.workspaceId, work_id: command.workId, claim_generation: replaced.record.claim?.generation, lease_extended: hb.leaseExtended, state: replaced.record.work.state }, "Work heartbeat recorded");
    return done({
      type: "recorded",
      heartbeat: {
        lastHeartbeat: replaced.record.work.latestHeartbeatAt!,
        leaseExtended: hb.leaseExtended,
        state: replaced.record.work.state,
        ttlSeconds: replaced.record.heartbeatTtlSeconds,
      },
    });
  }

  async pollEnvironmentWork(
    query: PollEnvironmentWorkQuery,
  ): Promise<PollEnvironmentWorkResult> {
    const environment = await this.dependencies.environments.find({
      workspaceId: this.dependencies.workspaceId,
      environmentId: query.environmentId,
    });
    if (environment === null || environment.archivedAt !== null) {
      logWarn({ op: "work.claim.skipped", tenant_id: this.dependencies.workspaceId, environment_id: query.environmentId, reason: environment === null ? "environment_not_found" : "environment_archived" }, "Work poll rejected before claim");
      return { type: "not_found" };
    }
    const reclaimMilliseconds = Math.max(
      query.reclaimOlderThanMilliseconds ?? DEFAULT_RECLAIM_MILLISECONDS,
      0,
    );
    const claim = () => {
      // A long-poll wait must not consume the next reservation's reclaim window.
      const now = this.dependencies.clock.now();
      return this.dependencies.store.claimAvailable({
        workspaceId: this.dependencies.workspaceId,
        environmentId: query.environmentId,
        claimedAt: now.toISOString(),
        reclaimBefore: new Date(now.getTime() - reclaimMilliseconds).toISOString(),
        workerId: query.workerId ?? null,
        heartbeatTtlSeconds: DEFAULT_HEARTBEAT_TTL_SECONDS,
      });
    };
    let result = await claim();
    const blockMilliseconds = query.blockMilliseconds ?? 0;
    if (result.type === "empty" && blockMilliseconds > 0) {
      await this.dependencies.availability.wait({
        workspaceId: this.dependencies.workspaceId,
        environmentId: query.environmentId,
        maximumWaitMilliseconds: blockMilliseconds,
      });
      result = await claim();
    }
    if (result.type === "empty") return { type: "empty" };
    if (result.record.claim === null) {
      throw new Error("Claimed Environment Work is missing its ownership claim");
    }
    const bound = await this.dependencies.credentials.bindToClaim({
      secret: result.record.secret,
      claimedAt: result.record.claim.claimedAt,
      generation: result.record.claim.generation,
    });
    const replaced = await this.dependencies.store.replace({
      workspaceId: this.dependencies.workspaceId,
      environmentId: query.environmentId,
      workId: result.record.work.id,
      expectedRevision: result.record.revision,
      next: {
        ...recordWithoutRevision(result.record),
        secret: { ...bound.secret, claimGeneration: result.record.claim.generation },
      },
    });
    if (replaced.type !== "replaced") {
      throw new Error(
        `Environment Work claim credential binding lost revision ${result.record.revision}`,
      );
    }
    return { type: "work", work: view(replaced.record, true) };
  }

  async getEnvironmentWorkQueueStats(
    query: GetEnvironmentWorkQueueStatsQuery,
  ): Promise<GetEnvironmentWorkQueueStatsResult> {
    const environment = await this.dependencies.environments.find({
      workspaceId: this.dependencies.workspaceId,
      environmentId: query.environmentId,
    });
    if (environment === null || environment.archivedAt !== null) {
      return { type: "not_found" };
    }
    const now = this.dependencies.clock.now();
    const stats = await this.dependencies.store.queueStats({
      workspaceId: this.dependencies.workspaceId,
      environmentId: query.environmentId,
      workerActiveSince: new Date(now.getTime() - 30_000).toISOString(),
    });
    return { type: "found", stats };
  }

  async stopEnvironmentWork(
    command: StopEnvironmentWorkCommand,
  ): Promise<StopEnvironmentWorkResult> {
    const current = await this.dependencies.store.find({
      workspaceId: this.dependencies.workspaceId,
      environmentId: command.environmentId,
      workId: command.workId,
    });
    if (current === null) return { type: "not_found" };
    const stopped = transitionEnvironmentWorkStop(
      toEnvironmentWorkItemRecord(this.dependencies.workspaceId, current),
      {
        nowMs: this.dependencies.clock.now().getTime(),
        force: command.force,
      },
    );
    if (!stopped.ok) {
      return {
        type: "conflict",
        message: `Work ${command.workId} is already stopped`,
      };
    }
    const replaced = await this.dependencies.store.replace({
      workspaceId: this.dependencies.workspaceId,
      environmentId: command.environmentId,
      workId: command.workId,
      expectedRevision: current.revision,
      next: applyEnvironmentWorkItemRecord(stopped.item, recordWithoutRevision(current)),
    });
    if (replaced.type === "not_found") return { type: "not_found" };
    if (replaced.type === "revision_conflict") {
      return {
        type: "conflict",
        message: `Work changed concurrently at revision ${replaced.actualRevision}`,
      };
    }
    return { type: "stopped", work: view(replaced.record, false) };
  }

  private updatedResult(
    result: ReplaceEnvironmentWorkRecordResult,
  ): UpdateEnvironmentWorkResult {
    if (result.type === "not_found") return { type: "not_found" };
    if (result.type === "revision_conflict") {
      return {
        type: "conflict",
        message: `Work changed concurrently at revision ${result.actualRevision}`,
      };
    }
    return { type: "updated", work: view(result.record, false) };
  }
}
