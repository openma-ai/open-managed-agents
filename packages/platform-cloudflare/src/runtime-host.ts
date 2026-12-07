/**
 * Cloudflare Stateless Runtime Host & Wakeup Port Composition (ADR 0018 / ADR 0019).
 *
 * Composes the shared code-owned `createServerlessRuntimeHost` and
 * `StoreBackedSessionWakeupScheduler` with Cloudflare `SqlEphemeralDeltaStore`
 * (Postgres `UNLOGGED TABLE` via Hyperdrive or SQLite/D1 fallback),
 * `ctx.waitUntil(...)`, and Cloudflare Queue continuation.
 */

import { parseCronExpression } from "cron-schedule";
import {
  SqlEphemeralDeltaStore,
  SqlSessionProjectionStore,
  SqlSessionWakeupStore,
  type SqlSessionProjectionDialect,
} from "@open-managed-agents/managed-agents-adapters-sql";
import type { EphemeralDeltaStorePort } from "@open-managed-agents/session-runtime-contract/ephemeral-delta";
import type {
  EventProjectionStorePort,
  SessionProjectionState,
  SessionThreadReadyKind,
} from "@open-managed-agents/session-runtime-contract/projection";
import {
  createServerlessRuntimeHost,
  type ServerlessRuntimeHost,
  type ServerlessStepContext,
} from "@open-managed-agents/session-runtime-contract/serverless-runtime-host";
import type { SessionWakeupApplication } from "@open-managed-agents/session-wakeup";
import {
  StoreBackedSessionWakeupScheduler,
  type SessionWakeupStore,
} from "@open-managed-agents/session-wakeup/store-scheduler";
import type { SqlClient } from "@open-managed-agents/sql-client";

export interface CfQueueSenderLike<T = unknown> {
  send(message: T): Promise<void>;
}

export interface CreateCfStatelessRuntimeHostOptions {
  ownerId: string;
  sql: SqlClient;
  dialect: SqlSessionProjectionDialect;
  projectionStore?: EventProjectionStorePort;
  ephemeralDeltas?: EphemeralDeltaStorePort;
  wakeupStore?: SessionWakeupStore;
  wakeupApplication?: SessionWakeupApplication;
  maxSlots?: number;
  leaseTtlMs?: number;
  invocationTimeoutMs?: number;
  readyKinds?: readonly SessionThreadReadyKind[];
  maxBufferedDeltaFrames?: number;
  nowMs?: () => number;
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Optional Queue used to chain follow-up drains when `hasMoreHint` is true. */
  brainQueue?: CfQueueSenderLike<{
    kind: "stateless_brain";
    workspaceId?: string;
    sessionId?: string;
    reason: "has_more";
  }>;
  onHasMore?: (result: { claimed: number; hasMoreHint: boolean }) => Promise<void> | void;
  appendHeldToolResult?: Parameters<typeof createServerlessRuntimeHost>[0]["appendHeldToolResult"];
  executeStep(
    projection: SessionProjectionState,
    context: ServerlessStepContext,
  ): Promise<{ nextReadyKind?: SessionThreadReadyKind; nextReadyAtMs?: number | null } | void>;
  onError?: (error: unknown, projection?: SessionProjectionState) => void;
}

export interface CfStatelessRuntimeHost extends ServerlessRuntimeHost {
  readonly projectionStore: EventProjectionStorePort;
  readonly ephemeralDeltas: EphemeralDeltaStorePort;
  readonly wakeupScheduler: StoreBackedSessionWakeupScheduler;
  drainDueWakeups(
    signal?: AbortSignal,
    overrideApplication?: SessionWakeupApplication,
  ): Promise<{ fired: number; remaining: number }>;
}

function nextCronFireAtMs(cron: string, afterMs: number): number {
  const expr = parseCronExpression(cron);
  let nextMs = expr.getNextDate(new Date(afterMs)).getTime();
  if (nextMs <= afterMs) {
    nextMs = expr.getNextDate(new Date(afterMs + 1_000)).getTime();
  }
  return nextMs;
}

/** Construct a Cloudflare stateless runtime host over shared code-owned ports and Postgres/SQLite stores. */
export function createCfStatelessRuntimeHost(
  options: CreateCfStatelessRuntimeHostOptions,
): CfStatelessRuntimeHost {
  const nowMs = options.nowMs ?? (() => Date.now());
  const projectionStore =
    options.projectionStore
    ?? new SqlSessionProjectionStore(options.sql, { dialect: options.dialect, nowMs });
  const ephemeralDeltas =
    options.ephemeralDeltas
    ?? new SqlEphemeralDeltaStore(options.sql, options.dialect);
  const wakeupStore =
    options.wakeupStore
    ?? new SqlSessionWakeupStore(options.sql, options.dialect);
  const wakeupScheduler = new StoreBackedSessionWakeupScheduler({
    store: wakeupStore,
    nowMs,
    nextCronFireAtMs,
  });

  const onHasMore =
    options.onHasMore
    ?? (options.brainQueue
      ? async () => {
          await options.brainQueue!.send({ kind: "stateless_brain", reason: "has_more" });
        }
      : undefined);

  const host = createServerlessRuntimeHost({
    ownerId: options.ownerId,
    maxSlots: options.maxSlots,
    leaseTtlMs: options.leaseTtlMs,
    invocationTimeoutMs: options.invocationTimeoutMs,
    projectionStore,
    ephemeralDeltaStore: ephemeralDeltas,
    readyKinds: options.readyKinds,
    maxBufferedDeltaFrames: options.maxBufferedDeltaFrames,
    nowMs,
    waitUntil: options.waitUntil,
    onHasMore,
    appendHeldToolResult: options.appendHeldToolResult,
    wakeupDrainer: options.wakeupApplication
      ? {
          drainDueWakeups: (signal) =>
            wakeupScheduler.drainDueWakeups({
              application: options.wakeupApplication!,
              signal,
            }),
        }
      : undefined,
    executeStep: options.executeStep,
    onError: options.onError,
  });

  return {
    projectionStore,
    ephemeralDeltas,
    wakeupScheduler,
    drainOnce: (signal) => host.drainOnce(signal),
    completeHeldTool: (input) => host.completeHeldTool(input),
    drainDueWakeups: async (signal, overrideApplication) => {
      const application = overrideApplication ?? options.wakeupApplication;
      if (!application) return { fired: 0, remaining: 0 };
      return wakeupScheduler.drainDueWakeups({ application, signal });
    },
    getMetrics: () => host.getMetrics(),
    stop: () => host.stop(),
  };
}
