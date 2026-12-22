// Cloudflare session-execution wakeup queue consumer + bounded D1 outbox
// reconciler (#589).
//
// Handles queued D1 `managed_session_executions` work whose initial `SessionDO`
// notification was lost and which therefore has no existing DO alarm.
//
// Invariants:
//   - Wakeup messages are hints only; D1 `managed_session_executions` remains
//     authoritative for execution state, ownership/fencing, and completion.
//   - Active-owner timing mismatch: when a wakeup arrives while another owner
//     holds an unexpired DB lease, NEVER ACK into permanent dormancy — enqueue
//     a delayed `lease_retry` or throw `QueueRetryError` with `retryDelaySec`
//     aligned to the remaining lease TTL.
//   - If `SessionDO` returns 409 (`session_uninitialized`, e.g. `PUT /init`
//     was lost too), re-initialize it from authoritative D1 Session/Environment
//     rows before waking its execution queue.

import {
  computeLeaseRetryDelaySec,
  createCfDlq,
  createCfQueue,
  createSessionExecutionWakeupMessage,
  dispatchCfBatch,
  isSessionExecutionWakeupMessage,
  QueueRetryError,
  SqlSessionWakeupOutboxStore,
  type CfBatch,
  type DeadLetterQueue,
  type Queue,
  type QueueHandler,
  type SessionExecutionWakeupMessage,
  type SessionWakeupMetrics,
} from "@open-managed-agents/queue";
import { buildCfTenantDbProvider } from "@open-managed-agents/services";
import type { SessionExecution } from "@open-managed-agents/session-runtime-contract/coordination";
import {
  createSqlSessionRuntimeReaders,
  SqlSessionExecutionStore,
} from "@open-managed-agents/session-runtime-sql";
import {
  errFields,
  log,
  logError,
  recordEvent,
  type Env,
} from "@open-managed-agents/shared";
import type { SqlClient } from "@open-managed-agents/sql-client";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import { CfManagedRuntimeFetcher } from "./cf-managed-runtime-fetcher";
import { CfManagedSessionRuntimeAdapter } from "./cf-managed-session-runtime";
import { cfSandboxImageCatalog } from "./cf-sandbox-images";

export interface CfSessionWakeupRuntimeFetcher {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface CfSessionWakeupQueueDeps {
  /** Override tenant SQL client resolution (tests / custom D1 routing). */
  resolveTenantSql?: (workspaceId: string) => Promise<SqlClient>;
  /** Override runtime fetcher targeting `SessionDO` (tests). */
  fetcher?: CfSessionWakeupRuntimeFetcher;
  /** Override producer binding for delayed `lease_retry` successor enqueues. */
  producer?: {
    send(body: SessionExecutionWakeupMessage, opts?: { delaySeconds?: number }): Promise<void>;
    sendBatch?(messages: Array<{ body: SessionExecutionWakeupMessage; delaySeconds?: number }>): Promise<void>;
  } | null;
  clock?: { now(): Date };
  metrics?: SessionWakeupMetrics;
  leaseRetryDelaySec?: (remainingMs: number) => number;
}

function earliestUnexpiredLeaseMs(
  rows: readonly SessionExecution[],
  laneId: string | undefined,
  nowMs: number,
): number | null {
  let earliest: number | null = null;
  for (const row of rows) {
    if (row.state !== "running" || row.attempt === null) continue;
    if (laneId !== undefined && row.laneId !== laneId) continue;
    const expiresAtMs = Date.parse(row.attempt.leaseExpiresAt);
    if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) continue;
    earliest = earliest === null ? expiresAtMs : Math.min(earliest, expiresAtMs);
  }
  return earliest;
}

async function wakeCloudflareSessionDo(input: {
  env: Env;
  fetcher: CfSessionWakeupRuntimeFetcher;
  sql: SqlClient;
  message: SessionExecutionWakeupMessage;
}): Promise<void> {
  const path = `/sessions/${encodeURIComponent(input.message.sessionId)}/__internal/execution/wake`;
  const postWake = () =>
    input.fetcher.fetch(`https://managed-runtime${path}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-oma-workspace-id": input.message.workspaceId,
      },
      body: JSON.stringify({
        workspaceId: input.message.workspaceId,
        sessionId: input.message.sessionId,
        ...(input.message.executionId !== undefined
          ? { executionId: input.message.executionId }
          : {}),
        ...(input.message.laneId !== undefined ? { laneId: input.message.laneId } : {}),
        reason: input.message.reason,
      }),
    });

  let response = await postWake();
  if (response.status === 409) {
    const body = await response.clone().json().catch(() => null) as { error?: string } | null;
    if (body?.error === "session_uninitialized") {
      const readers = createSqlSessionRuntimeReaders(input.sql);
      const [context, history] = await Promise.all([
        readers.executionContext.find({
          workspaceId: input.message.workspaceId,
          sessionId: input.message.sessionId,
        }),
        readers.history.load({
          workspaceId: input.message.workspaceId,
          sessionId: input.message.sessionId,
        }),
      ]);
      if (context === null || context.session.status === "terminated") {
        return;
      }
      const runtimeAdapter = new CfManagedSessionRuntimeAdapter(
        input.fetcher,
        () => cfSandboxImageCatalog(input.env as unknown as { SANDBOX_IMAGES?: string }),
      );
      await runtimeAdapter.sessionStarted({
        workspaceId: input.message.workspaceId,
        sessionId: input.message.sessionId,
        session: context.session,
        environment: context.environment,
        initialEvents: history?.initialEvents ?? [],
      });
      response = await postWake();
    }
  }
  if (!response.ok) {
    throw new Error(
      `SessionDO execution wakeup failed: POST ${path} (${response.status})`,
    );
  }
}

export function buildCfSessionWakeupQueue(
  env: Env,
  deps: CfSessionWakeupQueueDeps = {},
): {
  queue: Queue<SessionExecutionWakeupMessage> & {
    __handler: QueueHandler<SessionExecutionWakeupMessage> | null;
  };
  dlq: DeadLetterQueue<SessionExecutionWakeupMessage> & {
    __handler: QueueHandler<SessionExecutionWakeupMessage> | null;
  };
} {
  const clock = deps.clock ?? { now: () => new Date() };
  const fetcher = deps.fetcher ?? new CfManagedRuntimeFetcher(env);
  const producerBinding =
    deps.producer !== undefined ? deps.producer : (env.SESSION_WAKEUP_QUEUE ?? null);
  const provider = buildCfTenantDbProvider(env);
  const resolveTenantSql =
    deps.resolveTenantSql ??
    (async (workspaceId: string): Promise<SqlClient> => {
      const db = await provider.resolve(workspaceId);
      return new CfD1SqlClient(db);
    });

  const queue = createCfQueue<SessionExecutionWakeupMessage>({
    binding: producerBinding,
  });

  const computeDelay = (leaseExpiresAtMs: number, nowMs: number): number => {
    const remainingMs = Math.max(0, leaseExpiresAtMs - nowMs);
    if (deps.leaseRetryDelaySec !== undefined) {
      return deps.leaseRetryDelaySec(remainingMs);
    }
    return computeLeaseRetryDelaySec(leaseExpiresAtMs, nowMs);
  };

  queue.subscribe(async (msg) => {
    const body = msg.body;
    if (!isSessionExecutionWakeupMessage(body)) {
      log(
        { op: "queue.session_wakeup.skip_invalid", message_id: msg.id },
        "skipping malformed session wakeup message",
      );
      return;
    }

    const nowMs = clock.now().getTime();
    const parsedEnqueued = Date.parse(body.enqueuedAt);
    const enqueuedMs = Number.isFinite(parsedEnqueued) ? parsedEnqueued : msg.enqueuedAt;
    deps.metrics?.observeQueueAgeMs?.(Math.max(0, nowMs - enqueuedMs), {
      reason: body.reason,
      mode: "cf_queue",
    });
    if (msg.attempts > 1 || body.reason === "redelivery" || body.reason === "lease_retry") {
      deps.metrics?.incRedelivery?.({ reason: body.reason });
      recordEvent(env.ANALYTICS, {
        op: "queue.session_wakeup.redelivery",
        tenant_id: body.workspaceId,
        session_id: body.sessionId,
      });
    }

    const sql = await resolveTenantSql(body.workspaceId);
    const store = new SqlSessionExecutionStore(sql);

    const target =
      body.executionId !== undefined
        ? await store.find({
            workspaceId: body.workspaceId,
            executionId: body.executionId,
          })
        : null;

    if (body.executionId !== undefined) {
      if (
        target === null
        || target.state === "completed"
        || target.state === "failed"
        || target.state === "cancelled"
        || target.heldAfterExhaustedAt !== null
      ) {
        deps.metrics?.incDeliveryOutcome?.("noop", { reason: body.reason });
        return;
      }
      const deadlineMs = Date.parse(target.deadlineAt);
      if (
        target.attemptCount >= target.maxAttempts
        || (Number.isFinite(deadlineMs) && deadlineMs <= nowMs)
      ) {
        // Wake SessionDO so it can finalize the expired/exhausted execution with
        // its local canonical-stream evidence.
        await wakeCloudflareSessionDo({ env, fetcher, sql, message: body });
        deps.metrics?.incExhaustedWorkRecovery?.({ action: "cf_wake_finalize" });
        deps.metrics?.incDeliveryOutcome?.("woke_finalize", { reason: body.reason });
        return;
      }
      if (target.state === "running" && target.attempt !== null) {
        const leaseExpiresAtMs = Date.parse(target.attempt.leaseExpiresAt);
        if (Number.isFinite(leaseExpiresAtMs) && leaseExpiresAtMs > nowMs) {
          const delaySec = computeDelay(leaseExpiresAtMs, nowMs);
          await deferActiveOwnerWakeup({
            queue,
            hasProducer: producerBinding !== null,
            message: createSessionExecutionWakeupMessage({
              workspaceId: target.workspaceId,
              sessionId: target.sessionId,
              executionId: target.id,
              laneId: target.laneId,
              reason: "lease_retry",
              enqueuedAt: new Date(nowMs).toISOString(),
            }),
            delaySec,
            metrics: deps.metrics,
          });
          deps.metrics?.incDeliveryOutcome?.("delayed_active_owner", { reason: body.reason });
          return;
        }
      }
      if (target.state === "queued") {
        const active = await store.listActive({
          workspaceId: target.workspaceId,
          sessionId: target.sessionId,
        });
        const blockingLeaseMs = earliestUnexpiredLeaseMs(active, target.laneId, nowMs);
        if (blockingLeaseMs !== null) {
          const delaySec = computeDelay(blockingLeaseMs, nowMs);
          await deferActiveOwnerWakeup({
            queue,
            hasProducer: producerBinding !== null,
            message: createSessionExecutionWakeupMessage({
              workspaceId: target.workspaceId,
              sessionId: target.sessionId,
              executionId: target.id,
              laneId: target.laneId,
              reason: "lease_retry",
              enqueuedAt: new Date(nowMs).toISOString(),
            }),
            delaySec,
            metrics: deps.metrics,
          });
          deps.metrics?.incDeliveryOutcome?.("delayed_active_owner", { reason: body.reason });
          return;
        }
      }
    } else {
      const active = await store.listActive({
        workspaceId: body.workspaceId,
        sessionId: body.sessionId,
      });
      if (active.length === 0) {
        deps.metrics?.incDeliveryOutcome?.("noop", { reason: body.reason });
        return;
      }
      const blockingLeaseMs = earliestUnexpiredLeaseMs(active, body.laneId, nowMs);
      if (blockingLeaseMs !== null) {
        const delaySec = computeDelay(blockingLeaseMs, nowMs);
        await deferActiveOwnerWakeup({
          queue,
          hasProducer: producerBinding !== null,
          message: createSessionExecutionWakeupMessage({
            workspaceId: body.workspaceId,
            sessionId: body.sessionId,
            laneId: body.laneId,
            reason: "lease_retry",
            enqueuedAt: new Date(nowMs).toISOString(),
          }),
          delaySec,
          metrics: deps.metrics,
        });
        deps.metrics?.incDeliveryOutcome?.("delayed_active_owner", { reason: body.reason });
        return;
      }
    }

    await wakeCloudflareSessionDo({ env, fetcher, sql, message: body });
    deps.metrics?.incDeliveryOutcome?.("woke_session_do", { reason: body.reason });
  });

  const dlq = createCfDlq<SessionExecutionWakeupMessage>();
  dlq.subscribe(async (msg) => {
    try {
      logError(
        {
          op: "queue.dlq.session_wakeup.message",
          message_id: msg.id,
          attempts: msg.attempts,
          body: msg.body,
        },
        "session wakeup reached DLQ — main consumer failed past retry limit",
      );
      recordEvent(env.ANALYTICS, {
        op: "queue.dlq.session_wakeup",
        tenant_id: msg.body?.workspaceId ?? "",
        session_id: msg.body?.sessionId ?? "",
        error_name: "DLQReached",
        error_message: `execution=${msg.body?.executionId ?? "none"} attempts=${msg.attempts}`,
      });
    } catch (err) {
      logError(
        {
          op: "queue.dlq.session_wakeup.handler_failed",
          message_id: msg.id,
          ...errFields(err),
        },
        "session wakeup DLQ handler threw — swallowing to keep DLQ draining",
      );
    }
  });

  return { queue, dlq };
}

async function deferActiveOwnerWakeup(input: {
  queue: Queue<SessionExecutionWakeupMessage>;
  hasProducer: boolean;
  message: SessionExecutionWakeupMessage;
  delaySec: number;
  metrics?: SessionWakeupMetrics;
}): Promise<void> {
  if (input.hasProducer) {
    try {
      await input.queue.enqueue(input.message, { delaySec: input.delaySec });
      return;
    } catch (error) {
      input.metrics?.incPublishFailure?.({
        source: "cf_active_owner_defer",
        reason: "lease_retry",
      });
      throw new QueueRetryError(
        "Failed to enqueue delayed lease_retry successor wakeup on CF",
        { retryDelaySec: input.delaySec, cause: error },
      );
    }
  }
  throw new QueueRetryError(
    "Active execution owner holds unexpired DB lease; deferring wakeup delivery",
    { retryDelaySec: input.delaySec },
  );
}

/**
 * Dispatch a CF queue batch for `session-wakeup` (or its `-dlq`) via the
 * runtime-neutral `dispatchCfBatch` helper.
 */
export async function dispatchCfSessionWakeupBatch(
  batch: CfBatch<SessionExecutionWakeupMessage>,
  env: Env,
  deps: CfSessionWakeupQueueDeps = {},
): Promise<void> {
  const q = buildCfSessionWakeupQueue(env, deps);
  if (batch.queue.endsWith("-dlq")) {
    const handler = q.dlq.__handler;
    if (!handler) return;
    for (const m of batch.messages) {
      try {
        await handler({
          id: m.id,
          body: m.body,
          attempts: m.attempts,
          enqueuedAt: m.timestamp.getTime(),
        });
      } finally {
        m.ack();
      }
    }
    return;
  }
  await dispatchCfBatch(q.queue, batch);
}

export interface CfReconcileSessionWakeupsReport {
  scanned: number;
  dispatched: number;
  failed: number;
  pruned: number;
}

/**
 * Bounded D1 outbox reconciler for Cloudflare `mode: "do"`.
 *
 * Recovers queued or expired-lease `managed_session_executions` rows whose
 * initial `SessionDO` HTTP notification was lost and which therefore have no
 * existing DO alarm. Publishes to `SESSION_WAKEUP_QUEUE` when bound, or wakes
 * `SessionDO` directly via `POST /__internal/execution/wake` when unbound.
 */
export async function reconcileCfSessionExecutionWakeups(input: {
  env: Env;
  sql: SqlClient;
  limit?: number;
  staleRepublishMs?: number;
  clock?: { now(): Date };
  fetcher?: CfSessionWakeupRuntimeFetcher;
  wakeupQueue?: Queue<SessionExecutionWakeupMessage>;
  metrics?: SessionWakeupMetrics;
  onError?: (error: unknown) => void;
}): Promise<CfReconcileSessionWakeupsReport> {
  const nowMs = (input.clock ?? { now: () => new Date() }).now().getTime();
  const nowIso = new Date(nowMs).toISOString();
  const outbox = new SqlSessionWakeupOutboxStore(input.sql, "sqlite");
  const limit = input.limit ?? 20;
  const staleRepublishMs = input.staleRepublishMs ?? 30_000;

  let records: Awaited<ReturnType<SqlSessionWakeupOutboxStore["listPending"]>>;
  try {
    records = await outbox.listPending({ nowMs, limit, staleRepublishMs });
  } catch (error) {
    // Minimal/legacy D1 shard without `managed_session_executions` table yet.
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("no such table")) {
      return { scanned: 0, dispatched: 0, failed: 0, pruned: 0 };
    }
    throw error;
  }

  const queue =
    input.wakeupQueue ??
    (input.env.SESSION_WAKEUP_QUEUE
      ? createCfQueue<SessionExecutionWakeupMessage>({
          binding: input.env.SESSION_WAKEUP_QUEUE,
        })
      : undefined);
  const fetcher = input.fetcher ?? new CfManagedRuntimeFetcher(input.env);

  let dispatched = 0;
  let failed = 0;
  for (const record of records) {
    const reason = record.state === "running" ? "redelivery" : "reconcile";
    const message = createSessionExecutionWakeupMessage({
      workspaceId: record.workspaceId,
      sessionId: record.sessionId,
      executionId: record.executionId,
      laneId: record.laneId,
      reason,
      enqueuedAt: nowIso,
    });
    try {
      if (queue !== undefined) {
        await queue.enqueue(message);
      } else {
        await wakeCloudflareSessionDo({
          env: input.env,
          fetcher,
          sql: input.sql,
          message,
        });
      }
      dispatched += 1;
    } catch (error) {
      failed += 1;
      input.metrics?.incPublishFailure?.({
        source: queue !== undefined ? "cf_outbox_queue" : "cf_outbox_direct",
        reason,
      });
      input.onError?.(error);
      continue;
    }
    try {
      await outbox.markPublished({
        workspaceId: record.workspaceId,
        executionId: record.executionId,
        revision: record.revision,
        publishedAtMs: nowMs,
      });
    } catch (error) {
      input.onError?.(error);
    }
  }

  let pruned = 0;
  try {
    pruned = await outbox.pruneTerminal();
  } catch (error) {
    input.onError?.(error);
  }

  return { scanned: records.length, dispatched, failed, pruned };
}
