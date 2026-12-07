/**
 * Vercel Wakeup Scheduler Port (`@open-managed-agents/session-wakeup`).
 *
 * Composes the shared code-owned `StoreBackedSessionWakeupScheduler` and
 * multi-dialect `SqlSessionWakeupStore` with `cron-schedule` for Vercel Cron drains.
 */

import { parseCronExpression } from "cron-schedule";
import type { SessionWakeupApplication } from "@open-managed-agents/session-wakeup";
import {
  MemorySessionWakeupStore,
  StoreBackedSessionWakeupScheduler,
  type SessionWakeupStore,
  type StoredSessionWakeup,
} from "@open-managed-agents/session-wakeup/store-scheduler";
import {
  SESSION_WAKEUP_TABLE,
  SqlSessionWakeupStore,
  ensureSessionWakeupSchema,
  sessionWakeupSchemaSql,
  type SessionWakeupSqlDialect,
} from "@open-managed-agents/session-wakeup/sql";

export type { SessionWakeupSqlDialect, SessionWakeupStore, StoredSessionWakeup };
export type VercelSqlDialect = SessionWakeupSqlDialect;
export type StoredVercelWakeup = StoredSessionWakeup;
export type VercelWakeupStore = SessionWakeupStore;

export {
  MemorySessionWakeupStore,
  MemorySessionWakeupStore as MemoryVercelWakeupStore,
  SESSION_WAKEUP_TABLE,
  SESSION_WAKEUP_TABLE as VERCEL_WAKEUP_TABLE,
  SqlSessionWakeupStore,
  SqlSessionWakeupStore as SqlVercelWakeupStore,
  ensureSessionWakeupSchema,
  ensureSessionWakeupSchema as ensureVercelWakeupSchema,
  sessionWakeupSchemaSql,
  sessionWakeupSchemaSql as vercelWakeupSchemaSql,
};

export interface VercelSessionWakeupSchedulerOptions {
  store: SessionWakeupStore;
  nowMs?: () => number;
  nextWakeupId?: () => string;
}

export interface DrainVercelWakeupsInput {
  application: SessionWakeupApplication;
  nowMs?: number;
  limit?: number;
  signal?: AbortSignal;
}

function computeNextCronFireAtMs(cron: string, afterMs: number): number {
  const expr = parseCronExpression(cron);
  let nextMs = expr.getNextDate(new Date(afterMs)).getTime();
  if (nextMs <= afterMs) {
    nextMs = expr.getNextDate(new Date(afterMs + 1_000)).getTime();
  }
  return nextMs;
}

/**
 * Vercel serverless `SessionWakeupScheduler` backed by `SessionWakeupStore`
 * and drained synchronously inside Cron/poll invocations.
 */
export class VercelSessionWakeupScheduler extends StoreBackedSessionWakeupScheduler {
  constructor(options: VercelSessionWakeupSchedulerOptions) {
    super({
      store: options.store,
      nowMs: options.nowMs,
      nextWakeupId: options.nextWakeupId,
      nextCronFireAtMs: computeNextCronFireAtMs,
    });
  }
}
