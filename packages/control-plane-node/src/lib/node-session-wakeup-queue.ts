// Node session-execution wakeup queue wiring, bounded outbox publisher,
// and structured observability metrics (#589).
//
// Keeps `node-managed.ts` below its line ratchet while cleanly separating:
//   - native push/broker queue mode (`memory` or injected `Queue<T>`) with
//     ZERO 1s global `managed_session_executions` polling on idle workers,
//   - durable SQL-queue fallback (`sql` via `queue_messages` across PG/MySQL/SQLite),
//   - legacy execution-table polling fallback (`poll`), and
//   - the bounded outbox publisher / reconciler that repairs crash windows
//     between transactional DB admission and external queue publish.

import type { Logger, MetricsRecorder } from "@open-managed-agents/observability";
import {
  createInMemoryDlq,
  createInMemoryQueue,
  createSessionExecutionWakeupMessage,
  createSqlDlq,
  createSqlQueue,
  ensureSqlQueueSchema,
  SqlSessionWakeupOutboxStore,
  type DeadLetterQueue,
  type Queue,
  type SessionExecutionWakeupMessage,
  type SessionWakeupMetrics,
  type SessionWakeupOutboxStorePort,
  type SqlQueueDialect,
} from "@open-managed-agents/queue";
import type { SqlSessionExecutionStore } from "@open-managed-agents/session-runtime-sql";
import type { SqlClient } from "@open-managed-agents/sql-client";

import type {
  NodeSessionWakeupQueueComponent,
  NodeSessionWakeupQueueOverride,
} from "../components.js";
import type {
  DatabaseConfig,
  RealtimeFanoutConfig,
  SessionWakeupQueueConfig,
} from "../config.js";

export const DEFAULT_SESSION_WAKEUP_QUEUE_NAME = "session-execution-wakeups";
export const DEFAULT_SESSION_WAKEUP_RECONCILE_INTERVAL_MS = 15_000;
export const DEFAULT_SESSION_WAKEUP_RECONCILE_BATCH_SIZE = 50;
export const DEFAULT_SESSION_WAKEUP_SQL_POLL_INTERVAL_MS = 250;
export const DEFAULT_SESSION_WAKEUP_VISIBILITY_TIMEOUT_MS = 60_000;
export const DEFAULT_SESSION_WAKEUP_MAX_RETRIES = 5;

export function defaultSessionWakeupQueueConfig(): SessionWakeupQueueConfig {
  return {
    mode: "auto",
    reconcileIntervalMs: DEFAULT_SESSION_WAKEUP_RECONCILE_INTERVAL_MS,
    reconcileBatchSize: DEFAULT_SESSION_WAKEUP_RECONCILE_BATCH_SIZE,
    sqlPollIntervalMs: DEFAULT_SESSION_WAKEUP_SQL_POLL_INTERVAL_MS,
    visibilityTimeoutMs: DEFAULT_SESSION_WAKEUP_VISIBILITY_TIMEOUT_MS,
    maxRetries: DEFAULT_SESSION_WAKEUP_MAX_RETRIES,
  };
}

/**
 * Bridge wakeup telemetry into the Node Prometheus `MetricsRecorder` and logger.
 * Exposes:
 *   - `oma_session_wakeup_queue_age_seconds`
 *   - `oma_session_wakeup_redeliveries_total`
 *   - `oma_session_wakeup_publish_failures_total`
 *   - `oma_session_wakeup_stale_completions_rejected_total`
 *   - `oma_session_wakeup_exhausted_recovery_total`
 *   - `oma_session_wakeup_deliveries_total`
 */
export function createNodeSessionWakeupMetrics(
  metrics: MetricsRecorder,
  logger?: Pick<Logger, "info" | "warn">,
): SessionWakeupMetrics {
  return {
    observeQueueAgeMs(ageMs, tags) {
      if (!Number.isFinite(ageMs) || ageMs < 0) return;
      metrics.histogram("oma_session_wakeup_queue_age_seconds", ageMs / 1_000, {
        reason: tags?.reason ?? "unknown",
        mode: tags?.mode ?? "queue",
      });
    },
    incRedelivery(tags) {
      const reason = tags?.reason ?? "redelivery";
      metrics.counter("oma_session_wakeup_redeliveries_total", 1, { reason });
      metrics.recordEvent({ op: "session_wakeup.redelivery", reason });
    },
    incPublishFailure(tags) {
      const source = tags?.source ?? "unknown";
      const reason = tags?.reason ?? "unknown";
      metrics.counter("oma_session_wakeup_publish_failures_total", 1, { source, reason });
      metrics.recordEvent({
        op: "session_wakeup.publish_failed",
        error_name: "WakeupPublishError",
        source,
        reason,
      });
      logger?.warn(
        { op: "session_wakeup.publish_failed", source, reason },
        "session wakeup publish failed; bounded outbox reconciler will retry",
      );
    },
    incStaleCompletionRejected(tags) {
      const stage = tags?.stage ?? "settle";
      metrics.counter("oma_session_wakeup_stale_completions_rejected_total", 1, { stage });
      metrics.recordEvent({
        op: "session_wakeup.stale_completion_rejected",
        error_name: "LeaseLost",
        stage,
      });
    },
    incExhaustedWorkRecovery(tags) {
      const action = tags?.action ?? "requeue";
      metrics.counter("oma_session_wakeup_exhausted_recovery_total", 1, { action });
      metrics.recordEvent({ op: "session_wakeup.exhausted_recovery", action });
      logger?.info(
        { op: "session_wakeup.exhausted_recovery", action },
        "session wakeup reconciler recovered expired or exhausted execution",
      );
    },
    incDeliveryOutcome(outcome, tags) {
      metrics.counter("oma_session_wakeup_deliveries_total", 1, {
        outcome,
        reason: tags?.reason ?? "unknown",
      });
    },
  };
}

export interface NodeSessionWakeupPublishReport {
  scanned: number;
  published: number;
  publishFailures: number;
  markFailures: number;
  swept: number;
  pruned: number;
}

export interface NodeSessionWakeupOutboxPublisherDependencies {
  queue: Queue<SessionExecutionWakeupMessage>;
  outbox: SessionWakeupOutboxStorePort;
  coordinator?: Pick<SqlSessionExecutionStore, "sweepExpired">;
  excludeAttemptIds?: () => readonly string[];
  clock?: { now(): Date };
  /** Interval between bounded outbox repair scans (default 15_000 ms). */
  intervalMs?: number;
  /** Maximum unpublished executions published per scan (default 50). */
  batchSize?: number;
  /** Republish a queued lane head if it remains unclaimed past this age (ms).
   *  Set 0 to disable staleness republishing (default max(30_000, intervalMs * 2)). */
  staleRepublishMs?: number;
  /** Run one bounded catch-up scan immediately on start() (default true). */
  runOnStart?: boolean;
  metrics?: SessionWakeupMetrics;
  logger?: Pick<Logger, "info" | "warn" | "error">;
  onError?(error: unknown): void;
}

/**
 * Bounded outbox publisher + reconciler for crash windows between transactional
 * DB execution admission (`managed_session_executions`) and external queue
 * publish (`Queue.enqueue`).
 *
 * Independent of worker normal-path delivery so idle queue workers execute
 * zero execution-table poll queries while reconciliation remains configurable
 * and independently testable.
 */
export class NodeSessionWakeupOutboxPublisher {
  readonly #intervalMs: number;
  readonly #batchSize: number;
  readonly #staleRepublishMs: number;
  readonly #runOnStart: boolean;
  readonly #clock: { now(): Date };
  #timer: ReturnType<typeof setTimeout> | null = null;
  #inFlight: Promise<NodeSessionWakeupPublishReport | void> | null = null;
  #stopped = true;

  constructor(private readonly deps: NodeSessionWakeupOutboxPublisherDependencies) {
    this.#intervalMs = deps.intervalMs ?? DEFAULT_SESSION_WAKEUP_RECONCILE_INTERVAL_MS;
    this.#batchSize = deps.batchSize ?? DEFAULT_SESSION_WAKEUP_RECONCILE_BATCH_SIZE;
    this.#staleRepublishMs =
      deps.staleRepublishMs ?? Math.max(30_000, this.#intervalMs * 2);
    this.#runOnStart = deps.runOnStart ?? true;
    this.#clock = deps.clock ?? { now: () => new Date() };
    if (!Number.isFinite(this.#intervalMs) || this.#intervalMs <= 0) {
      throw new Error("NodeSessionWakeupOutboxPublisher intervalMs must be positive");
    }
    if (!Number.isInteger(this.#batchSize) || this.#batchSize < 1) {
      throw new Error("NodeSessionWakeupOutboxPublisher batchSize must be a positive integer");
    }
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    if (this.#runOnStart) {
      this.#scheduleNext(0);
    } else {
      this.#scheduleNext(this.#intervalMs);
    }
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    const pending = this.#inFlight;
    if (pending !== null) {
      await pending.catch(() => undefined);
    }
  }

  async publishPendingOnce(): Promise<NodeSessionWakeupPublishReport> {
    const nowMs = this.#clock.now().getTime();
    const nowIso = new Date(nowMs).toISOString();
    let swept = 0;
    if (this.deps.coordinator !== undefined) {
      await this.deps.coordinator.sweepExpired(nowMs, {
        excludeAttemptIds: this.deps.excludeAttemptIds?.(),
        onDecision: (action) => {
          swept += 1;
          const label =
            action.type === "finalize-interrupted" ? action.reason : action.type;
          this.deps.metrics?.incExhaustedWorkRecovery?.({ action: label });
        },
      });
    }

    const records = await this.deps.outbox.listPending({
      nowMs,
      limit: this.#batchSize,
      staleRepublishMs: this.#staleRepublishMs,
    });

    let published = 0;
    let publishFailures = 0;
    let markFailures = 0;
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
        await this.deps.queue.enqueue(message);
        published += 1;
      } catch (error) {
        publishFailures += 1;
        this.deps.metrics?.incPublishFailure?.({ source: "outbox", reason });
        this.#reportError(error);
        continue;
      }
      try {
        await this.deps.outbox.markPublished({
          workspaceId: record.workspaceId,
          executionId: record.executionId,
          revision: record.revision,
          publishedAtMs: nowMs,
        });
      } catch (error) {
        markFailures += 1;
        this.#reportError(error);
      }
    }

    let pruned = 0;
    try {
      pruned = await this.deps.outbox.pruneTerminal();
    } catch (error) {
      this.#reportError(error);
    }

    const report: NodeSessionWakeupPublishReport = {
      scanned: records.length,
      published,
      publishFailures,
      markFailures,
      swept,
      pruned,
    };
    if (published > 0 || swept > 0 || publishFailures > 0) {
      this.deps.logger?.info(
        { op: "node.session_wakeup.outbox_reconciled", ...report },
        "session wakeup outbox reconcile pass finished",
      );
    }
    return report;
  }

  #scheduleNext(delayMs: number): void {
    if (this.#stopped) return;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#timer = null;
      if (this.#stopped || this.#inFlight !== null) return;
      const run = this.publishPendingOnce()
        .catch((error: unknown) => {
          this.#reportError(error);
        })
        .finally(() => {
          if (this.#inFlight === run) this.#inFlight = null;
          if (!this.#stopped) this.#scheduleNext(this.#intervalMs);
        });
      this.#inFlight = run;
    }, Math.max(0, delayMs));
    this.#timer.unref?.();
  }

  #reportError(error: unknown): void {
    try {
      this.deps.onError?.(error);
    } catch {
      // Observability hooks must never crash the reconciler.
    }
    this.deps.logger?.warn(
      { err: error, op: "node.session_wakeup.outbox_failed" },
      "session wakeup outbox reconciliation encountered an error",
    );
  }
}

function isQueueLike(
  value: NodeSessionWakeupQueueOverride,
): value is Queue<SessionExecutionWakeupMessage> {
  return (
    typeof (value as Queue<SessionExecutionWakeupMessage>).enqueue === "function"
    && typeof (value as Queue<SessionExecutionWakeupMessage>).subscribe === "function"
  );
}

export function normalizeNodeSessionWakeupQueue(
  override: NodeSessionWakeupQueueOverride,
): NodeSessionWakeupQueueComponent {
  if (isQueueLike(override)) {
    return {
      queue: override,
      kind: "native",
      description: "external",
    };
  }
  return override;
}

export interface ResolvedNodeSessionWakeupRuntime {
  /** Configured wakeup queue, or undefined when running in legacy `poll` mode. */
  wakeupQueue?: Queue<SessionExecutionWakeupMessage>;
  wakeupDlq?: DeadLetterQueue<SessionExecutionWakeupMessage> | null;
  outboxStore?: SqlSessionWakeupOutboxStore;
  outboxPublisher?: NodeSessionWakeupOutboxPublisher;
  wakeupMetrics: SessionWakeupMetrics;
  description: string;
  stop(): Promise<void>;
}

/**
 * Resolve Node's session execution wakeup queue from configuration and
 * optional injected `NodeComponents.sessionWakeupQueue`.
 */
export async function resolveNodeSessionWakeupRuntime(input: {
  config: SessionWakeupQueueConfig | undefined;
  database: DatabaseConfig;
  realtime: RealtimeFanoutConfig;
  dialect: SqlQueueDialect;
  sql: SqlClient;
  ownerId: string;
  concurrency: number;
  coordinator: Pick<SqlSessionExecutionStore, "sweepExpired">;
  excludeAttemptIds?: () => readonly string[];
  injected?: NodeSessionWakeupQueueOverride;
  metrics: MetricsRecorder;
  logger: Pick<Logger, "info" | "warn" | "error">;
}): Promise<ResolvedNodeSessionWakeupRuntime> {
  const cfg = input.config ?? defaultSessionWakeupQueueConfig();
  const wakeupMetrics = createNodeSessionWakeupMetrics(input.metrics, input.logger);

  if (input.injected !== undefined) {
    const component = normalizeNodeSessionWakeupQueue(input.injected);
    const outboxStore = new SqlSessionWakeupOutboxStore(input.sql, input.dialect);
    await outboxStore.ensureSchema();
    const outboxPublisher = new NodeSessionWakeupOutboxPublisher({
      queue: component.queue,
      outbox: outboxStore,
      coordinator: input.coordinator,
      excludeAttemptIds: input.excludeAttemptIds,
      intervalMs: cfg.reconcileIntervalMs,
      batchSize: cfg.reconcileBatchSize,
      metrics: wakeupMetrics,
      logger: input.logger,
    });
    const stopDlq = component.dlq?.subscribe((msg) => {
      input.logger.warn(
        {
          op: "node.session_wakeup.dlq",
          messageId: msg.id,
          attempts: msg.attempts,
          body: msg.body,
        },
        "session execution wakeup reached DLQ",
      );
    });
    return {
      wakeupQueue: component.queue,
      wakeupDlq: component.dlq ?? null,
      outboxStore,
      outboxPublisher,
      wakeupMetrics,
      description: component.description,
      async stop() {
        await outboxPublisher.stop();
        await Promise.resolve(stopDlq?.());
        await Promise.resolve(component.stop?.());
      },
    };
  }

  if (cfg.mode === "external") {
    throw new Error(
      "SESSION_WAKEUP_QUEUE=external requires components.sessionWakeupQueue to be supplied on NodeComponents",
    );
  }

  if (cfg.mode === "poll") {
    return {
      wakeupMetrics,
      description: "poll",
      async stop() {},
    };
  }

  const effectiveMode =
    cfg.mode === "auto"
      ? (input.database.kind === "sqlite" && input.realtime.mode === "memory"
          ? "memory"
          : "sql")
      : cfg.mode;

  const outboxStore = new SqlSessionWakeupOutboxStore(input.sql, input.dialect);
  await outboxStore.ensureSchema();

  let queue: Queue<SessionExecutionWakeupMessage>;
  let dlq: DeadLetterQueue<SessionExecutionWakeupMessage>;
  let description: string;

  if (effectiveMode === "sql") {
    await ensureSqlQueueSchema(input.sql, input.dialect);
    dlq = createSqlDlq<SessionExecutionWakeupMessage>({
      name: DEFAULT_SESSION_WAKEUP_QUEUE_NAME,
      sql: input.sql,
      dialect: input.dialect,
      workerId: `${input.ownerId}:wakeup-dlq`,
      pollIntervalMs: Math.max(5_000, cfg.sqlPollIntervalMs * 10),
    });
    queue = createSqlQueue<SessionExecutionWakeupMessage>({
      name: DEFAULT_SESSION_WAKEUP_QUEUE_NAME,
      sql: input.sql,
      dialect: input.dialect,
      workerId: `${input.ownerId}:wakeup`,
      pollIntervalMs: cfg.sqlPollIntervalMs,
      batchSize: Math.max(1, input.concurrency),
      maxConcurrency: Math.max(1, input.concurrency),
      maxRetries: cfg.maxRetries,
      visibilityTimeoutMs: cfg.visibilityTimeoutMs,
      logger: {
        warn: (message, err) =>
          input.logger.warn({ err, op: "node.session_wakeup.sql_queue" }, message),
      },
    });
    description = `sql(${input.dialect})`;
  } else {
    dlq = createInMemoryDlq<SessionExecutionWakeupMessage>();
    queue = createInMemoryQueue<SessionExecutionWakeupMessage>({
      dlq,
      maxRetries: cfg.maxRetries,
    });
    description = "in-memory";
  }

  const stopDlq = dlq.subscribe((msg) => {
    input.logger.warn(
      {
        op: "node.session_wakeup.dlq",
        messageId: msg.id,
        attempts: msg.attempts,
        body: msg.body,
      },
      "session execution wakeup reached DLQ",
    );
  });

  const outboxPublisher = new NodeSessionWakeupOutboxPublisher({
    queue,
    outbox: outboxStore,
    coordinator: input.coordinator,
    excludeAttemptIds: input.excludeAttemptIds,
    intervalMs: cfg.reconcileIntervalMs,
    batchSize: cfg.reconcileBatchSize,
    metrics: wakeupMetrics,
    logger: input.logger,
  });

  return {
    wakeupQueue: queue,
    wakeupDlq: dlq,
    outboxStore,
    outboxPublisher,
    wakeupMetrics,
    description,
    async stop() {
      await outboxPublisher.stop();
      await Promise.resolve(stopDlq());
    },
  };
}
