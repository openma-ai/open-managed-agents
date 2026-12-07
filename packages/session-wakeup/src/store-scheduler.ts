/**
 * Code-owned Store-Backed Wakeup Scheduler Port (`@open-managed-agents/session-wakeup`).
 *
 * Platform-neutral (`globalThis.crypto.randomUUID()`, zero `node:*`, zero SQL).
 * Hosts plug in any `SessionWakeupStore` (SQL / Memory) and an optional
 * `nextCronFireAtMs` parser (e.g. `cron-schedule`).
 */

import type {
  CancelSessionWakeup,
  CancelSessionWakeupResult,
  ScheduleSessionWakeupOnPlatform,
  ScheduleSessionWakeupOnPlatformResult,
  SessionWakeup,
  SessionWakeupApplication,
  SessionWakeupDelivery,
  SessionWakeupScheduler,
  SessionWakeupScope,
} from "./index";

export interface StoredSessionWakeup {
  readonly wakeup: SessionWakeup;
  readonly nextFireAtMs: number;
  readonly createdAtMs: number;
  readonly claimExpiresAtMs?: number | null;
}

export interface SessionWakeupStore {
  insertIfUnderCapacity(input: {
    wakeup: SessionWakeup;
    nextFireAtMs: number;
    createdAtMs: number;
    maxPending: number;
  }): Promise<{ inserted: true } | { inserted: false; pending: number }>;
  cancel(input: CancelSessionWakeup): Promise<boolean>;
  list(input: SessionWakeupScope): Promise<SessionWakeup[]>;
  listDue(input: { nowMs: number; limit: number }): Promise<StoredSessionWakeup[]>;
  countDue(nowMs: number): Promise<number>;
  /** Atomically lease a due wakeup before side-effect delivery to prevent duplicate fires across concurrent pollers. */
  tryClaim(input: {
    id: string;
    expectedNextFireAtMs: number;
    nowMs: number;
    claimExpiresAtMs: number;
  }): Promise<boolean>;
  deleteIfMatch(input: { id: string; expectedNextFireAtMs: number }): Promise<boolean>;
  advanceCronIfMatch(input: {
    id: string;
    expectedNextFireAtMs: number;
    nextFireAtMs: number;
  }): Promise<boolean>;
}

/** In-memory reference implementation of `SessionWakeupStore` for unit tests and local embedding. */
export class MemorySessionWakeupStore implements SessionWakeupStore {
  private readonly records = new Map<string, StoredSessionWakeup>();

  async insertIfUnderCapacity(input: {
    wakeup: SessionWakeup;
    nextFireAtMs: number;
    createdAtMs: number;
    maxPending: number;
  }): Promise<{ inserted: true } | { inserted: false; pending: number }> {
    let pending = 0;
    for (const record of this.records.values()) {
      if (
        record.wakeup.workspaceId === input.wakeup.workspaceId
        && record.wakeup.sessionId === input.wakeup.sessionId
      ) {
        pending += 1;
      }
    }
    if (pending >= input.maxPending) {
      return { inserted: false, pending };
    }
    this.records.set(input.wakeup.id, {
      wakeup: structuredClone(input.wakeup),
      nextFireAtMs: input.nextFireAtMs,
      createdAtMs: input.createdAtMs,
      claimExpiresAtMs: null,
    });
    return { inserted: true };
  }

  async cancel(input: CancelSessionWakeup): Promise<boolean> {
    const existing = this.records.get(input.wakeupId);
    if (
      !existing
      || existing.wakeup.workspaceId !== input.workspaceId
      || existing.wakeup.sessionId !== input.sessionId
    ) {
      return false;
    }
    return this.records.delete(input.wakeupId);
  }

  async list(input: SessionWakeupScope): Promise<SessionWakeup[]> {
    return [...this.records.values()]
      .filter(
        (record) =>
          record.wakeup.workspaceId === input.workspaceId
          && record.wakeup.sessionId === input.sessionId,
      )
      .sort((a, b) => a.nextFireAtMs - b.nextFireAtMs || a.createdAtMs - b.createdAtMs)
      .map((record) => structuredClone(record.wakeup));
  }

  async listDue(input: { nowMs: number; limit: number }): Promise<StoredSessionWakeup[]> {
    return [...this.records.values()]
      .filter(
        (record) =>
          record.nextFireAtMs <= input.nowMs
          && (record.claimExpiresAtMs == null || record.claimExpiresAtMs <= input.nowMs),
      )
      .sort((a, b) => a.nextFireAtMs - b.nextFireAtMs || a.createdAtMs - b.createdAtMs)
      .slice(0, Math.max(1, input.limit))
      .map((record) => ({
        ...record,
        wakeup: structuredClone(record.wakeup),
      }));
  }

  async countDue(nowMs: number): Promise<number> {
    let count = 0;
    for (const record of this.records.values()) {
      if (
        record.nextFireAtMs <= nowMs
        && (record.claimExpiresAtMs == null || record.claimExpiresAtMs <= nowMs)
      ) {
        count += 1;
      }
    }
    return count;
  }

  async tryClaim(input: {
    id: string;
    expectedNextFireAtMs: number;
    nowMs: number;
    claimExpiresAtMs: number;
  }): Promise<boolean> {
    const existing = this.records.get(input.id);
    if (!existing || existing.nextFireAtMs !== input.expectedNextFireAtMs) return false;
    if (existing.claimExpiresAtMs != null && existing.claimExpiresAtMs > input.nowMs) return false;
    this.records.set(input.id, {
      ...existing,
      claimExpiresAtMs: input.claimExpiresAtMs,
    });
    return true;
  }

  async deleteIfMatch(input: { id: string; expectedNextFireAtMs: number }): Promise<boolean> {
    const existing = this.records.get(input.id);
    if (!existing || existing.nextFireAtMs !== input.expectedNextFireAtMs) return false;
    return this.records.delete(input.id);
  }

  async advanceCronIfMatch(input: {
    id: string;
    expectedNextFireAtMs: number;
    nextFireAtMs: number;
  }): Promise<boolean> {
    const existing = this.records.get(input.id);
    if (
      !existing
      || existing.wakeup.kind !== "cron"
      || existing.nextFireAtMs !== input.expectedNextFireAtMs
    ) {
      return false;
    }
    this.records.set(input.id, {
      ...existing,
      nextFireAtMs: input.nextFireAtMs,
      claimExpiresAtMs: null,
    });
    return true;
  }
}

export interface StoreBackedSessionWakeupSchedulerOptions {
  store: SessionWakeupStore;
  nowMs?: () => number;
  nextWakeupId?: () => string;
  /** Compute next fire timestamp (ms) for a cron expression strictly after `afterMs`. */
  nextCronFireAtMs?: (cronExpression: string, afterMs: number) => number;
}

export interface DrainDueWakeupsInput {
  application: SessionWakeupApplication;
  nowMs?: number;
  limit?: number;
  leaseTtlMs?: number;
  signal?: AbortSignal;
}

export interface DrainDueWakeupsResult {
  fired: number;
  remaining: number;
}

function defaultNextWakeupId(): string {
  const webCrypto = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (typeof webCrypto?.randomUUID === "function") {
    return `wkup_${webCrypto.randomUUID()}`;
  }
  return `wkup_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function toWakeupDelivery(wakeup: SessionWakeup): SessionWakeupDelivery {
  return {
    id: wakeup.id,
    workspaceId: wakeup.workspaceId,
    sessionId: wakeup.sessionId,
    kind: wakeup.kind,
    prompt: wakeup.prompt,
    scheduledAt: wakeup.scheduledAt,
    causalEventId: wakeup.causalEventId,
  };
}

/**
 * Code-owned `SessionWakeupScheduler` backed by `SessionWakeupStore`
 * and drained synchronously inside Cron/scheduled invocations.
 */
export class StoreBackedSessionWakeupScheduler implements SessionWakeupScheduler {
  protected readonly store: SessionWakeupStore;
  protected readonly nowMs: () => number;
  protected readonly nextWakeupId: () => string;
  private readonly nextCronFireAtMsFn?: (cronExpression: string, afterMs: number) => number;

  constructor(options: StoreBackedSessionWakeupSchedulerOptions) {
    this.store = options.store;
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.nextWakeupId = options.nextWakeupId ?? defaultNextWakeupId;
    this.nextCronFireAtMsFn = options.nextCronFireAtMs;
  }

  private resolveCronFireAtMs(cronExpression: string, afterMs: number): number {
    if (!this.nextCronFireAtMsFn) {
      throw new Error(
        `Cron wakeup "${cronExpression}" requires StoreBackedSessionWakeupSchedulerOptions.nextCronFireAtMs`,
      );
    }
    const nextMs = this.nextCronFireAtMsFn(cronExpression, afterMs);
    if (!Number.isFinite(nextMs) || nextMs <= afterMs) {
      throw new RangeError(`Invalid next cron fire time computed for "${cronExpression}"`);
    }
    return nextMs;
  }

  async schedule(
    input: ScheduleSessionWakeupOnPlatform,
  ): Promise<ScheduleSessionWakeupOnPlatformResult> {
    const now = this.nowMs();
    const nextFireAtMs =
      input.wakeup.kind === "cron"
        ? this.resolveCronFireAtMs(input.wakeup.cron, now)
        : Date.parse(input.wakeup.fireAt);
    if (!Number.isFinite(nextFireAtMs)) {
      throw new RangeError(`Invalid wakeup fire time for kind "${input.wakeup.kind}"`);
    }
    const wakeup: SessionWakeup = {
      ...structuredClone(input.wakeup),
      id: this.nextWakeupId(),
    };
    const result = await this.store.insertIfUnderCapacity({
      wakeup,
      nextFireAtMs,
      createdAtMs: now,
      maxPending: input.maxPending,
    });
    if (!result.inserted) {
      return { type: "capacity_reached", pending: result.pending };
    }
    return { type: "scheduled", wakeup };
  }

  async cancel(input: CancelSessionWakeup): Promise<CancelSessionWakeupResult> {
    const cancelled = await this.store.cancel(input);
    return cancelled ? { type: "cancelled" } : { type: "not_found" };
  }

  async list(input: SessionWakeupScope): Promise<SessionWakeup[]> {
    return this.store.list(input);
  }

  async drainDueWakeups(input: DrainDueWakeupsInput): Promise<DrainDueWakeupsResult> {
    const now = input.nowMs ?? this.nowMs();
    const limit = Math.max(1, Math.floor(input.limit ?? 20));
    const leaseTtlMs = Math.max(1_000, Math.floor(input.leaseTtlMs ?? 30_000));
    const due = await this.store.listDue({ nowMs: now, limit });
    let fired = 0;
    for (const record of due) {
      if (input.signal?.aborted) break;
      const claimed = await this.store.tryClaim({
        id: record.wakeup.id,
        expectedNextFireAtMs: record.nextFireAtMs,
        nowMs: now,
        claimExpiresAtMs: now + leaseTtlMs,
      });
      if (!claimed) continue;
      const result = await input.application.fire({
        wakeup: toWakeupDelivery(record.wakeup),
      });
      if (result.type === "delivered") {
        fired += 1;
      }
      if (
        record.wakeup.kind === "one_shot"
        || result.type === "not_found"
        || result.type === "terminated"
      ) {
        await this.store.deleteIfMatch({
          id: record.wakeup.id,
          expectedNextFireAtMs: record.nextFireAtMs,
        });
      } else {
        const nextTick = this.resolveCronFireAtMs(
          record.wakeup.cron,
          Math.max(now, record.nextFireAtMs),
        );
        await this.store.advanceCronIfMatch({
          id: record.wakeup.id,
          expectedNextFireAtMs: record.nextFireAtMs,
          nextFireAtMs: nextTick,
        });
      }
    }
    const remaining = await this.store.countDue(now);
    return { fired, remaining };
  }
}
