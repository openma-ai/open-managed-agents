// Session execution wakeup message contract, portable SQL outbox ledger,
// and lease-aligned retry helpers (#589).
//
// Shared across Node (in-memory, SQL/PG/MySQL/SQLite, custom broker Queue)
// and Cloudflare (CF Queues + D1). Wakeup messages are hints only: the
// execution store (`managed_session_executions`) remains authoritative for
// progress, ownership/fencing, and completion.

import type { SqlClient } from "@open-managed-agents/sql-client";

export type SessionExecutionWakeupReason =
  | "event_admitted"
  | "custom_tool_result"
  | "tool_confirmation"
  | "bootstrap"
  | "reconcile"
  | "redelivery"
  | "lease_retry"
  | "handoff"
  | "interrupt";

export interface SessionExecutionWakeupMessage {
  readonly kind?: "session_execution_wakeup";
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly executionId?: string;
  readonly laneId?: string;
  readonly reason: SessionExecutionWakeupReason;
  readonly enqueuedAt: string;
}

const VALID_REASONS: ReadonlySet<string> = new Set([
  "event_admitted",
  "custom_tool_result",
  "tool_confirmation",
  "bootstrap",
  "reconcile",
  "redelivery",
  "lease_retry",
  "handoff",
  "interrupt",
]);

export function createSessionExecutionWakeupMessage(input: {
  workspaceId: string;
  sessionId: string;
  executionId?: string;
  laneId?: string;
  reason: SessionExecutionWakeupReason;
  enqueuedAt?: string | Date;
}): SessionExecutionWakeupMessage {
  const enqueuedAt =
    input.enqueuedAt instanceof Date
      ? input.enqueuedAt.toISOString()
      : typeof input.enqueuedAt === "string" && input.enqueuedAt.length > 0
        ? input.enqueuedAt
        : new Date().toISOString();
  return {
    kind: "session_execution_wakeup",
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    ...(input.executionId !== undefined ? { executionId: input.executionId } : {}),
    ...(input.laneId !== undefined ? { laneId: input.laneId } : {}),
    reason: input.reason,
    enqueuedAt,
  };
}

export function isSessionExecutionWakeupMessage(
  value: unknown,
): value is SessionExecutionWakeupMessage {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (
    candidate.kind !== undefined
    && candidate.kind !== "session_execution_wakeup"
  ) {
    return false;
  }
  if (
    typeof candidate.workspaceId !== "string"
    || candidate.workspaceId.length === 0
    || typeof candidate.sessionId !== "string"
    || candidate.sessionId.length === 0
    || typeof candidate.reason !== "string"
    || !VALID_REASONS.has(candidate.reason)
    || typeof candidate.enqueuedAt !== "string"
    || candidate.enqueuedAt.length === 0
  ) {
    return false;
  }
  if (
    candidate.executionId !== undefined
    && (typeof candidate.executionId !== "string" || candidate.executionId.length === 0)
  ) {
    return false;
  }
  if (
    candidate.laneId !== undefined
    && (typeof candidate.laneId !== "string" || candidate.laneId.length === 0)
  ) {
    return false;
  }
  return true;
}

export interface SessionWakeupMetrics {
  observeQueueAgeMs?(ageMs: number, tags?: { reason?: string; mode?: string }): void;
  incRedelivery?(tags?: { reason?: string }): void;
  incPublishFailure?(tags?: { source?: string; reason?: string }): void;
  incStaleCompletionRejected?(tags?: { stage?: string }): void;
  incExhaustedWorkRecovery?(tags?: { action?: string }): void;
  incDeliveryOutcome?(outcome: string, tags?: { reason?: string }): void;
}

export interface SessionWakeupMetricsSnapshot {
  queueAgeSamplesMs: number[];
  redeliveries: number;
  publishFailures: number;
  staleCompletionsRejected: number;
  exhaustedWorkRecoveries: number;
  deliveryOutcomes: Record<string, number>;
}

/** Lightweight in-memory metrics collector for tests and diagnostics. */
export function createInMemorySessionWakeupMetrics(): SessionWakeupMetrics & {
  snapshot(): SessionWakeupMetricsSnapshot;
} {
  const queueAgeSamplesMs: number[] = [];
  let redeliveries = 0;
  let publishFailures = 0;
  let staleCompletionsRejected = 0;
  let exhaustedWorkRecoveries = 0;
  const deliveryOutcomes: Record<string, number> = {};

  return {
    observeQueueAgeMs(ageMs) {
      if (Number.isFinite(ageMs) && ageMs >= 0) queueAgeSamplesMs.push(ageMs);
    },
    incRedelivery() {
      redeliveries += 1;
    },
    incPublishFailure() {
      publishFailures += 1;
    },
    incStaleCompletionRejected() {
      staleCompletionsRejected += 1;
    },
    incExhaustedWorkRecovery() {
      exhaustedWorkRecoveries += 1;
    },
    incDeliveryOutcome(outcome) {
      deliveryOutcomes[outcome] = (deliveryOutcomes[outcome] ?? 0) + 1;
    },
    snapshot() {
      return {
        queueAgeSamplesMs: [...queueAgeSamplesMs],
        redeliveries,
        publishFailures,
        staleCompletionsRejected,
        exhaustedWorkRecoveries,
        deliveryOutcomes: { ...deliveryOutcomes },
      };
    },
  };
}

/**
 * Compute retry delay (seconds) aligned with an active execution owner's
 * remaining DB lease TTL so a premature wakeup redelivery is never ACKed into
 * permanent dormancy and wakes promptly once the lease clears.
 */
export function computeLeaseRetryDelaySec(
  leaseExpiresAtMs: number,
  nowMs: number,
  opts: {
    bufferMs?: number;
    minDelaySec?: number;
    maxDelaySec?: number;
    ceilToWholeSeconds?: boolean;
  } = {},
): number {
  const bufferMs = opts.bufferMs ?? 250;
  const minDelaySec = opts.minDelaySec ?? 1;
  const maxDelaySec = opts.maxDelaySec ?? 3_600;
  const remainingMs = Math.max(0, leaseExpiresAtMs - nowMs) + bufferMs;
  const rawSec = remainingMs / 1_000;
  const rounded = opts.ceilToWholeSeconds === false ? rawSec : Math.ceil(rawSec);
  return Math.min(maxDelaySec, Math.max(minDelaySec, rounded));
}

export type SessionWakeupOutboxDialect = "sqlite" | "postgres" | "mysql";
export const SESSION_WAKEUP_DISPATCHES_TABLE = "managed_session_wakeup_dispatches";

/**
 * Idempotently ensure the portable wakeup dispatch ledger table exists across
 * SQLite, Cloudflare D1, PostgreSQL, and MySQL.
 *
 * `managed_session_executions` is the transactional outbox written atomically
 * with accepted session events. `managed_session_wakeup_dispatches` records
 * the highest `managed_session_executions.revision` for which an external queue
 * wakeup has been durably published, keeping DB admission and MQ publish
 * cleanly decoupled with zero two-phase commit assumption.
 */
export async function ensureSessionWakeupOutboxSchema(
  sql: SqlClient,
  dialect: SessionWakeupOutboxDialect = "sqlite",
): Promise<void> {
  const mysqlSuffix =
    dialect === "mysql"
      ? " ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci"
      : "";
  await sql.exec(`
    CREATE TABLE IF NOT EXISTS ${SESSION_WAKEUP_DISPATCHES_TABLE} (
      workspace_id VARCHAR(191) NOT NULL,
      execution_id VARCHAR(191) NOT NULL,
      published_revision BIGINT NOT NULL,
      published_at_ms BIGINT NOT NULL,
      PRIMARY KEY (workspace_id, execution_id)
    )${mysqlSuffix}
  `);
}

export interface PendingSessionWakeupRecord {
  workspaceId: string;
  sessionId: string;
  laneId: string;
  executionId: string;
  state: "queued" | "running";
  admittedAtMs: number;
  leaseExpiresAtMs: number | null;
  revision: number;
  publishedRevision: number | null;
  publishedAtMs: number | null;
}

interface PendingSessionWakeupRow {
  workspace_id: string;
  session_id: string;
  lane_id: string;
  id: string;
  state: "queued" | "running";
  admitted_at_ms: number | string;
  lease_expires_at_ms: number | string | null;
  revision: number | string;
  published_revision: number | string | null;
  published_at_ms: number | string | null;
}

export interface SessionWakeupOutboxStorePort {
  ensureSchema(): Promise<void>;
  listPending(input: {
    nowMs: number;
    limit: number;
    staleRepublishMs?: number;
  }): Promise<PendingSessionWakeupRecord[]>;
  markPublished(input: {
    workspaceId: string;
    executionId: string;
    revision: number;
    publishedAtMs: number;
  }): Promise<void>;
  pruneTerminal(): Promise<number>;
}

/**
 * Portable SQL outbox tracker over `managed_session_executions` +
 * `managed_session_wakeup_dispatches` (SQLite, D1, PostgreSQL, MySQL).
 */
export class SqlSessionWakeupOutboxStore implements SessionWakeupOutboxStorePort {
  #schemaReady: Promise<void> | null = null;

  constructor(
    private readonly sql: SqlClient,
    private readonly dialect: SessionWakeupOutboxDialect = "sqlite",
  ) {}

  ensureSchema(): Promise<void> {
    if (this.#schemaReady === null) {
      this.#schemaReady = ensureSessionWakeupOutboxSchema(this.sql, this.dialect).catch(
        (error) => {
          this.#schemaReady = null;
          throw error;
        },
      );
    }
    return this.#schemaReady;
  }

  async listPending(input: {
    nowMs: number;
    limit: number;
    staleRepublishMs?: number;
  }): Promise<PendingSessionWakeupRecord[]> {
    await this.ensureSchema();
    const limit = Math.max(1, Math.floor(input.limit));
    const staleRepublishMs = Math.max(0, Math.floor(input.staleRepublishMs ?? 0));
    const staleBeforeMs = input.nowMs - staleRepublishMs;
    const rows = await this.sql
      .prepare(`
        SELECT e.workspace_id, e.session_id, e.lane_id, e.id, e.state,
               e.admitted_at_ms, e.lease_expires_at_ms, e.revision,
               d.published_revision, d.published_at_ms
          FROM managed_session_executions AS e
          LEFT JOIN ${SESSION_WAKEUP_DISPATCHES_TABLE} AS d
            ON d.workspace_id = e.workspace_id AND d.execution_id = e.id
         WHERE e.held_after_exhausted_ms IS NULL
           AND e.attempt_count < e.max_attempts
           AND e.deadline_at_ms > ?
           AND (
             (e.state = 'queued' AND (
               d.execution_id IS NULL
               OR d.published_revision < e.revision
               OR (? > 0 AND d.published_at_ms <= ?)
             ))
             OR (e.state = 'running'
                 AND (e.lease_expires_at_ms IS NULL OR e.lease_expires_at_ms <= ?)
                 AND (
                   d.execution_id IS NULL
                   OR d.published_revision < e.revision
                   OR d.published_at_ms <= COALESCE(e.lease_expires_at_ms, 0)
                   OR (? > 0 AND d.published_at_ms <= ?)
                 ))
           )
           AND NOT EXISTS (
             SELECT 1 FROM managed_session_executions AS earlier
              WHERE earlier.workspace_id = e.workspace_id
                AND earlier.session_id = e.session_id
                AND earlier.lane_id = e.lane_id
                AND earlier.state IN ('queued', 'running')
                AND earlier.held_after_exhausted_ms IS NULL
                AND (
                  earlier.admitted_at_ms < e.admitted_at_ms
                  OR (earlier.admitted_at_ms = e.admitted_at_ms AND earlier.id < e.id)
                )
           )
         ORDER BY e.admitted_at_ms ASC, e.id ASC
         LIMIT ?
      `)
      .bind(
        input.nowMs,
        staleRepublishMs,
        staleBeforeMs,
        input.nowMs,
        staleRepublishMs,
        staleBeforeMs,
        limit,
      )
      .all<PendingSessionWakeupRow>();

    return (rows.results ?? []).map((row) => ({
      workspaceId: row.workspace_id,
      sessionId: row.session_id,
      laneId: row.lane_id,
      executionId: row.id,
      state: row.state,
      admittedAtMs: Number(row.admitted_at_ms),
      leaseExpiresAtMs:
        row.lease_expires_at_ms === null ? null : Number(row.lease_expires_at_ms),
      revision: Number(row.revision),
      publishedRevision:
        row.published_revision === null ? null : Number(row.published_revision),
      publishedAtMs:
        row.published_at_ms === null ? null : Number(row.published_at_ms),
    }));
  }

  async markPublished(input: {
    workspaceId: string;
    executionId: string;
    revision: number;
    publishedAtMs: number;
  }): Promise<void> {
    await this.ensureSchema();
    await this.sql
      .prepare(`
        INSERT INTO ${SESSION_WAKEUP_DISPATCHES_TABLE}
          (workspace_id, execution_id, published_revision, published_at_ms)
        VALUES (?, ?, ?, ?)
        ON CONFLICT (workspace_id, execution_id) DO UPDATE SET
          published_at_ms = ?,
          published_revision = ?
        WHERE ${SESSION_WAKEUP_DISPATCHES_TABLE}.published_revision <= ?
      `)
      .bind(
        input.workspaceId,
        input.executionId,
        input.revision,
        input.publishedAtMs,
        input.publishedAtMs,
        input.revision,
        input.revision,
      )
      .run();
  }

  async pruneTerminal(): Promise<number> {
    await this.ensureSchema();
    const res = await this.sql
      .prepare(`
        DELETE FROM ${SESSION_WAKEUP_DISPATCHES_TABLE}
         WHERE NOT EXISTS (
           SELECT 1 FROM managed_session_executions AS e
            WHERE e.workspace_id = ${SESSION_WAKEUP_DISPATCHES_TABLE}.workspace_id
              AND e.id = ${SESSION_WAKEUP_DISPATCHES_TABLE}.execution_id
              AND e.state IN ('queued', 'running')
         )
      `)
      .run();
    return res.meta?.changes ?? 0;
  }
}
