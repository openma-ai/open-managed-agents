/**
 * Multi-backend SQL implementation of `EventProjectionStorePort` (ADR 0018).
 *
 * Supports Cloudflare D1 (SQLite), Node SQLite, PostgreSQL, and MySQL:
 * - PostgreSQL & MySQL use `FOR UPDATE SKIP LOCKED` inside an explicit transaction
 *   for zero-contention horizontal `claimReadyThreads` across runner pools.
 * - SQLite / Cloudflare D1 use atomic single-statement CAS (`claim_generation = ?`)
 *   and `sql.batch(...)` for atomic projection + open-call writes.
 * - `applyEvents` is monotonic & idempotent (`applied_seq`) and preserves active
 *   claim lease columns so concurrent appends never clobber an active runner fence.
 * - `rebuildFromEventLog` proves ADR 0018's rebuildability invariant: truncating
 *   both projection tables and replaying `managed_session_events` reproduces every row.
 */

import type { SqlClient, SqlStatement, SqlTransaction } from "@open-managed-agents/sql-client";
import {
  PRIMARY_SESSION_THREAD_ID,
  assertSessionProjectionInvariants,
  cloneSessionProjectionState,
  emptySessionProjectionState,
  foldSessionEvents,
  projectionEventThreadId,
  rebuildSessionProjection,
  type ClaimReadyThreadResult,
  type ClaimedSessionThread,
  type EventProjectionStorePort,
  type RenewThreadClaimResult,
  type SessionOpenCall,
  type SessionOpenCallKind,
  type SessionOpenCallLane,
  type SessionOpenCallState,
  type SessionProjectionEvent,
  type SessionProjectionState,
  type SessionThreadClaimFence,
  type SessionThreadPhase,
  type SessionThreadProjection,
  type SessionThreadReadyKind,
  type SettleThreadClaimResult,
} from "@open-managed-agents/session-runtime-contract/projection";
import type { ToolExecutionConcurrency } from "@open-managed-agents/session-runtime-contract/tool-dispatch";

export type SqlSessionProjectionDialect = "sqlite" | "postgres" | "mysql";

export interface SqlSessionProjectionStoreOptions {
  dialect?: SqlSessionProjectionDialect;
  nowMs?: () => number;
}

/** Lightweight SQLite DDL for unit tests (matches official Drizzle migrations). */
export const sessionProjectionSchema = `
CREATE TABLE IF NOT EXISTS session_thread_projection (
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  applied_seq INTEGER NOT NULL DEFAULT 0,
  phase TEXT NOT NULL DEFAULT 'idle',
  last_compacted_seq INTEGER NOT NULL DEFAULT 0,
  active_outcome_id TEXT,
  active_outcome_event_id TEXT,
  active_outcome_seq INTEGER,
  active_outcome_iteration INTEGER NOT NULL DEFAULT 0,
  open_worker_count INTEGER NOT NULL DEFAULT 0,
  open_client_count INTEGER NOT NULL DEFAULT 0,
  open_unknown_count INTEGER NOT NULL DEFAULT 0,
  last_status_type TEXT,
  last_status_seq INTEGER NOT NULL DEFAULT 0,
  last_idle_stop_reason_type TEXT,
  turn_custom_ids_json TEXT NOT NULL DEFAULT '[]',
  unknown_warning_tool_ids_json TEXT NOT NULL DEFAULT '[]',
  ready_kind TEXT NOT NULL DEFAULT 'none',
  ready_at_ms INTEGER,
  interrupt_requested_seq INTEGER,
  usage_input_tokens INTEGER NOT NULL DEFAULT 0,
  usage_output_tokens INTEGER NOT NULL DEFAULT 0,
  usage_cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  usage_cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
  claim_owner_id TEXT,
  claim_attempt_id TEXT,
  claim_generation INTEGER NOT NULL DEFAULT 0,
  claim_expires_at_ms INTEGER,
  updated_at_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, session_id, thread_id)
);
CREATE INDEX IF NOT EXISTS idx_session_thread_projection_ready
  ON session_thread_projection (ready_kind, ready_at_ms, claim_expires_at_ms);
CREATE INDEX IF NOT EXISTS idx_session_thread_projection_session
  ON session_thread_projection (workspace_id, session_id);

CREATE TABLE IF NOT EXISTS session_open_calls (
  workspace_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  call_kind TEXT NOT NULL,
  lane TEXT NOT NULL,
  state TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  tool_use_seq INTEGER NOT NULL,
  batch_seq INTEGER NOT NULL,
  concurrency TEXT NOT NULL,
  resource_key TEXT,
  external_handle TEXT,
  has_user_tool_result INTEGER NOT NULL DEFAULT 0,
  requires_approval INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, session_id, thread_id, call_id)
);
CREATE INDEX IF NOT EXISTS idx_session_open_calls_thread_seq
  ON session_open_calls (workspace_id, session_id, thread_id, tool_use_seq);
CREATE INDEX IF NOT EXISTS idx_session_open_calls_lane_state
  ON session_open_calls (lane, state, tool_use_seq);
`;

interface ThreadProjectionRow {
  workspace_id: string;
  session_id: string;
  thread_id: string;
  applied_seq: number | string;
  phase: SessionThreadPhase;
  last_compacted_seq: number | string;
  active_outcome_id: string | null;
  active_outcome_event_id: string | null;
  active_outcome_seq: number | string | null;
  active_outcome_iteration: number | string;
  open_worker_count: number | string;
  open_client_count: number | string;
  open_unknown_count: number | string;
  last_status_type: SessionThreadProjection["lastStatusType"];
  last_status_seq: number | string;
  last_idle_stop_reason_type: string | null;
  turn_custom_ids_json: string;
  unknown_warning_tool_ids_json: string;
  ready_kind: SessionThreadReadyKind;
  ready_at_ms: number | string | null;
  interrupt_requested_seq: number | string | null;
  usage_input_tokens: number | string;
  usage_output_tokens: number | string;
  usage_cache_read_tokens: number | string;
  usage_cache_creation_tokens: number | string;
  claim_owner_id: string | null;
  claim_attempt_id: string | null;
  claim_generation: number | string;
  claim_expires_at_ms: number | string | null;
  updated_at_ms: number | string;
}

interface OpenCallRow {
  workspace_id: string;
  session_id: string;
  thread_id: string;
  call_id: string;
  call_kind: SessionOpenCallKind;
  lane: SessionOpenCallLane;
  state: SessionOpenCallState;
  tool_name: string;
  tool_use_seq: number | string;
  batch_seq: number | string;
  concurrency: ToolExecutionConcurrency;
  resource_key: string | null;
  external_handle: string | null;
  has_user_tool_result: number | string;
  requires_approval: number | string;
}

interface StoredEventRow {
  id: string;
  type: string;
  thread_id: string | null;
  document: string;
  processed_at: number | string;
  event_seq: number | string | null;
}

function num(value: number | string | null | undefined, fallback = 0): number {
  if (value === null || value === undefined) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function nullableNum(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseStringArray(json: string): string[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

function rowToThreadProjection(row: ThreadProjectionRow): SessionThreadProjection {
  return {
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    threadId: row.thread_id,
    appliedSeq: num(row.applied_seq),
    phase: row.phase,
    lastCompactedSeq: num(row.last_compacted_seq),
    activeOutcomeId: row.active_outcome_id,
    activeOutcomeEventId: row.active_outcome_event_id,
    activeOutcomeSeq: nullableNum(row.active_outcome_seq),
    activeOutcomeIteration: num(row.active_outcome_iteration),
    openWorkerCount: num(row.open_worker_count),
    openClientCount: num(row.open_client_count),
    openUnknownCount: num(row.open_unknown_count),
    lastStatusType: row.last_status_type,
    lastStatusSeq: num(row.last_status_seq),
    lastIdleStopReasonType: row.last_idle_stop_reason_type,
    turnCustomIds: parseStringArray(row.turn_custom_ids_json),
    unknownWarningToolIds: parseStringArray(row.unknown_warning_tool_ids_json),
    readyKind: row.ready_kind,
    readyAtMs: nullableNum(row.ready_at_ms),
    interruptRequestedSeq: nullableNum(row.interrupt_requested_seq),
    usage: {
      inputTokens: num(row.usage_input_tokens),
      outputTokens: num(row.usage_output_tokens),
      cacheReadInputTokens: num(row.usage_cache_read_tokens),
      cacheCreationInputTokens: num(row.usage_cache_creation_tokens),
    },
  };
}

function rowToOpenCall(row: OpenCallRow): SessionOpenCall {
  return {
    workspaceId: row.workspace_id,
    sessionId: row.session_id,
    threadId: row.thread_id,
    callId: row.call_id,
    callKind: row.call_kind,
    lane: row.lane,
    state: row.state,
    toolName: row.tool_name,
    toolUseSeq: num(row.tool_use_seq),
    batchSeq: num(row.batch_seq),
    concurrency: row.concurrency,
    ...(row.resource_key !== null ? { resourceKey: row.resource_key } : {}),
    ...(row.external_handle !== null ? { externalHandle: row.external_handle } : {}),
    hasUserToolResult: num(row.has_user_tool_result) !== 0,
    requiresApproval: num(row.requires_approval) !== 0,
  };
}

function eventRowToProjectionEvent(row: StoredEventRow, fallbackSeq: number): SessionProjectionEvent {
  let doc: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.document);
    if (parsed && typeof parsed === "object") {
      doc = parsed as Record<string, unknown>;
    }
  } catch {
    doc = {};
  }
  const seq = row.event_seq !== null && row.event_seq !== undefined ? num(row.event_seq, fallbackSeq) : fallbackSeq;
  return {
    ...doc,
    id: typeof doc.id === "string" ? doc.id : row.id,
    type: typeof doc.type === "string" ? doc.type : row.type,
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
    seq,
    processedAtMs: num(row.processed_at),
  } as SessionProjectionEvent;
}

type SqlExecutor = Pick<SqlClient, "prepare"> | SqlTransaction;

function generateAttemptId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `att_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
  }
  return `att_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
}

export class SqlSessionProjectionStore implements EventProjectionStorePort {
  private readonly dialect: SqlSessionProjectionDialect;
  private readonly nowMs: () => number;

  constructor(
    private readonly sql: SqlClient,
    options: SqlSessionProjectionStoreOptions = {},
  ) {
    this.dialect = options.dialect ?? "sqlite";
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  private async loadWith(
    exec: SqlExecutor,
    scope: { workspaceId: string; sessionId: string; threadId: string },
  ): Promise<{ state: SessionProjectionState; generation: number } | null> {
    const row = await exec
      .prepare(
        `SELECT * FROM session_thread_projection
         WHERE workspace_id = ? AND session_id = ? AND thread_id = ?`,
      )
      .bind(scope.workspaceId, scope.sessionId, scope.threadId)
      .first<ThreadProjectionRow>();
    if (!row) return null;
    const callRows = await exec
      .prepare(
        `SELECT * FROM session_open_calls
         WHERE workspace_id = ? AND session_id = ? AND thread_id = ?
         ORDER BY tool_use_seq ASC, call_id ASC`,
      )
      .bind(scope.workspaceId, scope.sessionId, scope.threadId)
      .all<OpenCallRow>();
    const openCalls = new Map<string, SessionOpenCall>();
    for (const c of callRows.results ?? []) {
      openCalls.set(c.call_id, rowToOpenCall(c));
    }
    return {
      state: {
        thread: rowToThreadProjection(row),
        openCalls,
      },
      generation: num(row.claim_generation),
    };
  }

  async load(scope: {
    workspaceId: string;
    sessionId: string;
    threadId?: string;
  }): Promise<SessionProjectionState | null> {
    const loaded = await this.loadWith(this.sql, {
      workspaceId: scope.workspaceId,
      sessionId: scope.sessionId,
      threadId: scope.threadId ?? PRIMARY_SESSION_THREAD_ID,
    });
    return loaded ? loaded.state : null;
  }

  private buildUpsertThreadStatement(
    exec: SqlExecutor,
    thread: SessionThreadProjection,
    updatedAtMs: number,
  ): SqlStatement {
    const values = [
      thread.workspaceId,
      thread.sessionId,
      thread.threadId,
      thread.appliedSeq,
      thread.phase,
      thread.lastCompactedSeq,
      thread.activeOutcomeId,
      thread.activeOutcomeEventId,
      thread.activeOutcomeSeq,
      thread.activeOutcomeIteration,
      thread.openWorkerCount,
      thread.openClientCount,
      thread.openUnknownCount,
      thread.lastStatusType,
      thread.lastStatusSeq,
      thread.lastIdleStopReasonType,
      JSON.stringify(thread.turnCustomIds),
      JSON.stringify(thread.unknownWarningToolIds),
      thread.readyKind,
      thread.readyAtMs,
      thread.interruptRequestedSeq,
      thread.usage.inputTokens,
      thread.usage.outputTokens,
      thread.usage.cacheReadInputTokens,
      thread.usage.cacheCreationInputTokens,
      updatedAtMs,
    ];
    const columns = `
      workspace_id, session_id, thread_id,
      applied_seq, phase, last_compacted_seq,
      active_outcome_id, active_outcome_event_id, active_outcome_seq, active_outcome_iteration,
      open_worker_count, open_client_count, open_unknown_count,
      last_status_type, last_status_seq, last_idle_stop_reason_type,
      turn_custom_ids_json, unknown_warning_tool_ids_json,
      ready_kind, ready_at_ms, interrupt_requested_seq,
      usage_input_tokens, usage_output_tokens, usage_cache_read_tokens, usage_cache_creation_tokens,
      updated_at_ms`;
    const placeholders = Array(values.length).fill("?").join(", ");
    if (this.dialect === "mysql") {
      return exec
        .prepare(
          `INSERT INTO session_thread_projection (${columns})
           VALUES (${placeholders})
           ON DUPLICATE KEY UPDATE
             applied_seq = VALUES(applied_seq),
             phase = VALUES(phase),
             last_compacted_seq = VALUES(last_compacted_seq),
             active_outcome_id = VALUES(active_outcome_id),
             active_outcome_event_id = VALUES(active_outcome_event_id),
             active_outcome_seq = VALUES(active_outcome_seq),
             active_outcome_iteration = VALUES(active_outcome_iteration),
             open_worker_count = VALUES(open_worker_count),
             open_client_count = VALUES(open_client_count),
             open_unknown_count = VALUES(open_unknown_count),
             last_status_type = VALUES(last_status_type),
             last_status_seq = VALUES(last_status_seq),
             last_idle_stop_reason_type = VALUES(last_idle_stop_reason_type),
             turn_custom_ids_json = VALUES(turn_custom_ids_json),
             unknown_warning_tool_ids_json = VALUES(unknown_warning_tool_ids_json),
             ready_kind = VALUES(ready_kind),
             ready_at_ms = VALUES(ready_at_ms),
             interrupt_requested_seq = VALUES(interrupt_requested_seq),
             usage_input_tokens = VALUES(usage_input_tokens),
             usage_output_tokens = VALUES(usage_output_tokens),
             usage_cache_read_tokens = VALUES(usage_cache_read_tokens),
             usage_cache_creation_tokens = VALUES(usage_cache_creation_tokens),
             updated_at_ms = VALUES(updated_at_ms)`,
        )
        .bind(...values);
    }
    return exec
      .prepare(
        `INSERT INTO session_thread_projection (${columns})
         VALUES (${placeholders})
         ON CONFLICT (workspace_id, session_id, thread_id) DO UPDATE SET
           applied_seq = excluded.applied_seq,
           phase = excluded.phase,
           last_compacted_seq = excluded.last_compacted_seq,
           active_outcome_id = excluded.active_outcome_id,
           active_outcome_event_id = excluded.active_outcome_event_id,
           active_outcome_seq = excluded.active_outcome_seq,
           active_outcome_iteration = excluded.active_outcome_iteration,
           open_worker_count = excluded.open_worker_count,
           open_client_count = excluded.open_client_count,
           open_unknown_count = excluded.open_unknown_count,
           last_status_type = excluded.last_status_type,
           last_status_seq = excluded.last_status_seq,
           last_idle_stop_reason_type = excluded.last_idle_stop_reason_type,
           turn_custom_ids_json = excluded.turn_custom_ids_json,
           unknown_warning_tool_ids_json = excluded.unknown_warning_tool_ids_json,
           ready_kind = excluded.ready_kind,
           ready_at_ms = excluded.ready_at_ms,
           interrupt_requested_seq = excluded.interrupt_requested_seq,
           usage_input_tokens = excluded.usage_input_tokens,
           usage_output_tokens = excluded.usage_output_tokens,
           usage_cache_read_tokens = excluded.usage_cache_read_tokens,
           usage_cache_creation_tokens = excluded.usage_cache_creation_tokens,
           updated_at_ms = excluded.updated_at_ms`,
      )
      .bind(...values);
  }

  private buildUpsertOpenCallStatement(exec: SqlExecutor, call: SessionOpenCall): SqlStatement {
    const values = [
      call.workspaceId,
      call.sessionId,
      call.threadId,
      call.callId,
      call.callKind,
      call.lane,
      call.state,
      call.toolName,
      call.toolUseSeq,
      call.batchSeq,
      call.concurrency,
      call.resourceKey ?? null,
      call.externalHandle ?? null,
      call.hasUserToolResult ? 1 : 0,
      call.requiresApproval ? 1 : 0,
    ];
    const columns = `
      workspace_id, session_id, thread_id, call_id,
      call_kind, lane, state, tool_name,
      tool_use_seq, batch_seq, concurrency,
      resource_key, external_handle, has_user_tool_result, requires_approval`;
    const placeholders = Array(values.length).fill("?").join(", ");
    if (this.dialect === "mysql") {
      return exec
        .prepare(
          `INSERT INTO session_open_calls (${columns})
           VALUES (${placeholders})
           ON DUPLICATE KEY UPDATE
             call_kind = VALUES(call_kind),
             lane = VALUES(lane),
             state = VALUES(state),
             tool_name = VALUES(tool_name),
             tool_use_seq = VALUES(tool_use_seq),
             batch_seq = VALUES(batch_seq),
             concurrency = VALUES(concurrency),
             resource_key = VALUES(resource_key),
             external_handle = VALUES(external_handle),
             has_user_tool_result = VALUES(has_user_tool_result),
             requires_approval = VALUES(requires_approval)`,
        )
        .bind(...values);
    }
    return exec
      .prepare(
        `INSERT INTO session_open_calls (${columns})
         VALUES (${placeholders})
         ON CONFLICT (workspace_id, session_id, thread_id, call_id) DO UPDATE SET
           call_kind = excluded.call_kind,
           lane = excluded.lane,
           state = excluded.state,
           tool_name = excluded.tool_name,
           tool_use_seq = excluded.tool_use_seq,
           batch_seq = excluded.batch_seq,
           concurrency = excluded.concurrency,
           resource_key = excluded.resource_key,
           external_handle = excluded.external_handle,
           has_user_tool_result = excluded.has_user_tool_result,
           requires_approval = excluded.requires_approval`,
      )
      .bind(...values);
  }

  private buildGuardedUpdateThreadStatement(
    exec: SqlExecutor,
    thread: SessionThreadProjection,
    expectedAppliedSeq: number,
    updatedAtMs: number,
  ): SqlStatement {
    return exec
      .prepare(
        `UPDATE session_thread_projection
         SET applied_seq = ?,
             phase = ?,
             last_compacted_seq = ?,
             active_outcome_id = ?,
             active_outcome_event_id = ?,
             active_outcome_seq = ?,
             active_outcome_iteration = ?,
             open_worker_count = ?,
             open_client_count = ?,
             open_unknown_count = ?,
             last_status_type = ?,
             last_status_seq = ?,
             last_idle_stop_reason_type = ?,
             turn_custom_ids_json = ?,
             unknown_warning_tool_ids_json = ?,
             ready_kind = ?,
             ready_at_ms = ?,
             interrupt_requested_seq = ?,
             usage_input_tokens = ?,
             usage_output_tokens = ?,
             usage_cache_read_tokens = ?,
             usage_cache_creation_tokens = ?,
             updated_at_ms = ?
         WHERE workspace_id = ? AND session_id = ? AND thread_id = ?
           AND applied_seq = ?`,
      )
      .bind(
        thread.appliedSeq,
        thread.phase,
        thread.lastCompactedSeq,
        thread.activeOutcomeId,
        thread.activeOutcomeEventId,
        thread.activeOutcomeSeq,
        thread.activeOutcomeIteration,
        thread.openWorkerCount,
        thread.openClientCount,
        thread.openUnknownCount,
        thread.lastStatusType,
        thread.lastStatusSeq,
        thread.lastIdleStopReasonType,
        JSON.stringify(thread.turnCustomIds),
        JSON.stringify(thread.unknownWarningToolIds),
        thread.readyKind,
        thread.readyAtMs,
        thread.interruptRequestedSeq,
        thread.usage.inputTokens,
        thread.usage.outputTokens,
        thread.usage.cacheReadInputTokens,
        thread.usage.cacheCreationInputTokens,
        updatedAtMs,
        thread.workspaceId,
        thread.sessionId,
        thread.threadId,
        expectedAppliedSeq,
      );
  }

  private buildOpenCallMutations(
    exec: SqlExecutor,
    prev: SessionProjectionState | null,
    next: SessionProjectionState,
  ): SqlStatement[] {
    const statements: SqlStatement[] = [];
    const prevKeys = new Set<string>(prev ? prev.openCalls.keys() : []);
    for (const call of next.openCalls.values()) {
      prevKeys.delete(call.callId);
      statements.push(this.buildUpsertOpenCallStatement(exec, call));
    }
    for (const deletedId of prevKeys) {
      statements.push(
        exec
          .prepare(
            `DELETE FROM session_open_calls
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND call_id = ?`,
          )
          .bind(next.thread.workspaceId, next.thread.sessionId, next.thread.threadId, deletedId),
      );
    }
    return statements;
  }

  private async persistState(
    exec: SqlExecutor,
    prev: SessionProjectionState | null,
    next: SessionProjectionState,
    useBatchOnClient: boolean,
  ): Promise<void> {
    const updatedAtMs = this.nowMs();
    const statements: SqlStatement[] = [
      this.buildUpsertThreadStatement(exec, next.thread, updatedAtMs),
      ...this.buildOpenCallMutations(exec, prev, next),
    ];

    if (useBatchOnClient) {
      await this.sql.batch(statements);
    } else {
      for (const stmt of statements) {
        await stmt.run();
      }
    }
  }

  async applyEvents(
    scope: { workspaceId: string; sessionId: string; threadId?: string },
    events: readonly SessionProjectionEvent[],
  ): Promise<SessionProjectionState> {
    const threadId = scope.threadId ?? PRIMARY_SESSION_THREAD_ID;
    const fullScope = { workspaceId: scope.workspaceId, sessionId: scope.sessionId, threadId };

    if (this.sql.rowLockTransactions && (this.dialect === "postgres" || this.dialect === "mysql")) {
      return this.sql.rowLockTransactions.run(async (tx) => {
        // Ensure anchor row exists before locking so concurrent first-event appends serialize cleanly.
        if (this.dialect === "mysql") {
          await tx
            .prepare(
              `INSERT IGNORE INTO session_thread_projection (workspace_id, session_id, thread_id)
               VALUES (?, ?, ?)`,
            )
            .bind(fullScope.workspaceId, fullScope.sessionId, fullScope.threadId)
            .run();
        } else {
          await tx
            .prepare(
              `INSERT INTO session_thread_projection (workspace_id, session_id, thread_id)
               VALUES (?, ?, ?)
               ON CONFLICT (workspace_id, session_id, thread_id) DO NOTHING`,
            )
            .bind(fullScope.workspaceId, fullScope.sessionId, fullScope.threadId)
            .run();
        }
        await tx
          .prepare(
            `SELECT applied_seq FROM session_thread_projection
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ?
             FOR UPDATE`,
          )
          .bind(fullScope.workspaceId, fullScope.sessionId, fullScope.threadId)
          .first();
        const existing = await this.loadWith(tx, fullScope);
        const base = existing ? existing.state : emptySessionProjectionState(fullScope);
        const folded = foldSessionEvents(base, events);
        if (existing && folded.state.thread.appliedSeq === existing.state.thread.appliedSeq) {
          return cloneSessionProjectionState(existing.state);
        }
        assertSessionProjectionInvariants(folded.state);
        await this.persistState(tx, existing?.state ?? null, folded.state, false);
        return cloneSessionProjectionState(folded.state);
      });
    }

    // SQLite / Cloudflare D1: ensure anchor row, then CAS loop guarded on `applied_seq`
    // inside `sql.batch` so concurrent stale writers abort and roll back partial call writes.
    await this.sql
      .prepare(
        `INSERT OR IGNORE INTO session_thread_projection (workspace_id, session_id, thread_id, applied_seq)
         VALUES (?, ?, ?, 0)`,
      )
      .bind(fullScope.workspaceId, fullScope.sessionId, fullScope.threadId)
      .run();

    for (let attempt = 0; attempt < 8; attempt += 1) {
      const existing = await this.loadWith(this.sql, fullScope);
      const base = existing ? existing.state : emptySessionProjectionState(fullScope);
      const expectedSeq = base.thread.appliedSeq;
      const folded = foldSessionEvents(base, events);
      if (folded.state.thread.appliedSeq <= expectedSeq) {
        return cloneSessionProjectionState(base);
      }
      assertSessionProjectionInvariants(folded.state);
      const statements: SqlStatement[] = [
        this.buildGuardedUpdateThreadStatement(this.sql, folded.state.thread, expectedSeq, this.nowMs()),
        this.sql.prepare("SELECT CASE WHEN changes() = 1 THEN 1 ELSE abs(-9223372036854775808) END"),
        ...this.buildOpenCallMutations(this.sql, existing?.state ?? null, folded.state),
      ];
      try {
        await this.sql.batch(statements);
        return cloneSessionProjectionState(folded.state);
      } catch (error) {
        if (error instanceof Error && error.message.includes("integer overflow")) {
          continue;
        }
        throw error;
      }
    }
    throw new Error("session_thread_projection SQLite/D1 CAS conflict retries exhausted");
  }

  async claimReadyThreads(input: {
    ownerId: string;
    nowMs: number;
    leaseTtlMs: number;
    limit?: number;
    readyKinds?: readonly SessionThreadReadyKind[];
    workspaceId?: string;
    sessionId?: string;
  }): Promise<ClaimReadyThreadResult> {
    const limit = Math.max(1, input.limit ?? 1);
    const leaseTtlMs = Math.max(1, input.leaseTtlMs);
    const expiresAtMs = input.nowMs + leaseTtlMs;

    const whereClauses: string[] = [
      "phase != 'terminated'",
      "ready_kind != 'none'",
      "(ready_at_ms IS NULL OR ready_at_ms <= ?)",
      "(claim_owner_id IS NULL OR claim_expires_at_ms IS NULL OR claim_expires_at_ms <= ?)",
    ];
    const params: unknown[] = [input.nowMs, input.nowMs];
    if (input.readyKinds && input.readyKinds.length > 0) {
      const qs = input.readyKinds.map(() => "?").join(", ");
      whereClauses.push(`ready_kind IN (${qs})`);
      params.push(...input.readyKinds);
    }
    if (input.workspaceId !== undefined) {
      whereClauses.push("workspace_id = ?");
      params.push(input.workspaceId);
    }
    if (input.sessionId !== undefined) {
      whereClauses.push("session_id = ?");
      params.push(input.sessionId);
    }
    const whereSql = whereClauses.join(" AND ");

    if (this.sql.rowLockTransactions && (this.dialect === "postgres" || this.dialect === "mysql")) {
      const claimLockedRow = async (
        tx: SqlTransaction,
        row: ThreadProjectionRow,
      ): Promise<ClaimedSessionThread> => {
        const nextGen = num(row.claim_generation) + 1;
        const attemptId = generateAttemptId();
        await tx
          .prepare(
            `UPDATE session_thread_projection
             SET claim_owner_id = ?, claim_attempt_id = ?, claim_generation = ?, claim_expires_at_ms = ?, updated_at_ms = ?
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ?`,
          )
          .bind(
            input.ownerId,
            attemptId,
            nextGen,
            expiresAtMs,
            input.nowMs,
            row.workspace_id,
            row.session_id,
            row.thread_id,
          )
          .run();
        const calls = await tx
          .prepare(
            `SELECT * FROM session_open_calls
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ?
             ORDER BY tool_use_seq ASC, call_id ASC`,
          )
          .bind(row.workspace_id, row.session_id, row.thread_id)
          .all<OpenCallRow>();
        const openCalls = new Map<string, SessionOpenCall>();
        for (const c of calls.results ?? []) openCalls.set(c.call_id, rowToOpenCall(c));
        return {
          projection: { thread: rowToThreadProjection(row), openCalls },
          fence: {
            workspaceId: row.workspace_id,
            sessionId: row.session_id,
            threadId: row.thread_id,
            ownerId: input.ownerId,
            attemptId,
            generation: nextGen,
            leaseExpiresAtMs: expiresAtMs,
          },
        };
      };

      if (this.dialect === "mysql") {
        // MySQL InnoDB acquires FOR UPDATE locks during the storage-engine scan
        // before filesort/LIMIT, so a range + ORDER BY FOR UPDATE SKIP LOCKED
        // query locks unrelated ready rows and starves concurrent workers.
        // Select candidate PKs lock-free first, then acquire exact primary-key
        // FOR UPDATE SKIP LOCKED inside the transaction.
        const candidateLimit = Math.max(limit * 8, 32);
        const candidateRows = await this.sql
          .prepare(
            `SELECT workspace_id, session_id, thread_id FROM session_thread_projection
             WHERE ${whereSql}
             ORDER BY COALESCE(ready_at_ms, 0) ASC, workspace_id ASC, session_id ASC, thread_id ASC
             LIMIT ?`,
          )
          .bind(...params, candidateLimit)
          .all<{ workspace_id: string; session_id: string; thread_id: string }>();
        const candidates = candidateRows.results ?? [];
        if (candidates.length === 0) return { type: "empty" };
        const claims = await this.sql.rowLockTransactions.run(async (tx) => {
          const out: ClaimedSessionThread[] = [];
          for (const candidate of candidates) {
            if (out.length >= limit) break;
            const row = await tx
              .prepare(
                `SELECT * FROM session_thread_projection
                 WHERE workspace_id = ? AND session_id = ? AND thread_id = ?
                   AND ${whereSql}
                 FOR UPDATE SKIP LOCKED`,
              )
              .bind(candidate.workspace_id, candidate.session_id, candidate.thread_id, ...params)
              .first<ThreadProjectionRow>();
            if (!row) continue;
            out.push(await claimLockedRow(tx, row));
          }
          return out;
        });
        return claims.length === 0 ? { type: "empty" } : { type: "claimed", claims };
      }

      const claims = await this.sql.rowLockTransactions.run(async (tx) => {
        const rows = await tx
          .prepare(
            `SELECT * FROM session_thread_projection
             WHERE ${whereSql}
             ORDER BY COALESCE(ready_at_ms, 0) ASC, workspace_id ASC, session_id ASC, thread_id ASC
             LIMIT ?
             FOR UPDATE SKIP LOCKED`,
          )
          .bind(...params, limit)
          .all<ThreadProjectionRow>();
        const lockedRows = rows.results ?? [];
        if (lockedRows.length === 0) return [];
        const out: ClaimedSessionThread[] = [];
        for (const row of lockedRows) {
          out.push(await claimLockedRow(tx, row));
        }
        return out;
      });
      return claims.length === 0 ? { type: "empty" } : { type: "claimed", claims };
    }

    // SQLite / Cloudflare D1: candidate query + per-row atomic generation CAS.
    const candidates = await this.sql
      .prepare(
        `SELECT * FROM session_thread_projection
         WHERE ${whereSql}
         ORDER BY COALESCE(ready_at_ms, 0) ASC, workspace_id ASC, session_id ASC, thread_id ASC
         LIMIT ?`,
      )
      .bind(...params, limit * 2)
      .all<ThreadProjectionRow>();
    const claims: ClaimedSessionThread[] = [];
    for (const row of candidates.results ?? []) {
      if (claims.length >= limit) break;
      const curGen = num(row.claim_generation);
      const nextGen = curGen + 1;
      const attemptId = generateAttemptId();
      const updated = await this.sql
        .prepare(
          `UPDATE session_thread_projection
           SET claim_owner_id = ?, claim_attempt_id = ?, claim_generation = ?, claim_expires_at_ms = ?, updated_at_ms = ?
           WHERE workspace_id = ? AND session_id = ? AND thread_id = ?
             AND claim_generation = ?
             AND phase != 'terminated'
             AND ready_kind != 'none'
             AND (claim_owner_id IS NULL OR claim_expires_at_ms IS NULL OR claim_expires_at_ms <= ?)`,
        )
        .bind(
          input.ownerId,
          attemptId,
          nextGen,
          expiresAtMs,
          input.nowMs,
          row.workspace_id,
          row.session_id,
          row.thread_id,
          curGen,
          input.nowMs,
        )
        .run();
      if (updated.meta.changes !== 1) continue;
      const calls = await this.sql
        .prepare(
          `SELECT * FROM session_open_calls
           WHERE workspace_id = ? AND session_id = ? AND thread_id = ?
           ORDER BY tool_use_seq ASC, call_id ASC`,
        )
        .bind(row.workspace_id, row.session_id, row.thread_id)
        .all<OpenCallRow>();
      const openCalls = new Map<string, SessionOpenCall>();
      for (const c of calls.results ?? []) openCalls.set(c.call_id, rowToOpenCall(c));
      claims.push({
        projection: { thread: rowToThreadProjection(row), openCalls },
        fence: {
          workspaceId: row.workspace_id,
          sessionId: row.session_id,
          threadId: row.thread_id,
          ownerId: input.ownerId,
          attemptId,
          generation: nextGen,
          leaseExpiresAtMs: expiresAtMs,
        },
      });
    }
    return claims.length === 0 ? { type: "empty" } : { type: "claimed", claims };
  }

  async renewThreadClaim(input: {
    fence: SessionThreadClaimFence;
    nowMs: number;
    leaseTtlMs: number;
  }): Promise<RenewThreadClaimResult> {
    const nextExpiresAtMs = input.nowMs + Math.max(1, input.leaseTtlMs);
    const result = await this.sql
      .prepare(
        `UPDATE session_thread_projection
         SET claim_expires_at_ms = ?, updated_at_ms = ?
         WHERE workspace_id = ? AND session_id = ? AND thread_id = ?
           AND claim_owner_id = ? AND claim_attempt_id = ? AND claim_generation = ?
           AND claim_expires_at_ms IS NOT NULL AND claim_expires_at_ms > ?`,
      )
      .bind(
        nextExpiresAtMs,
        input.nowMs,
        input.fence.workspaceId,
        input.fence.sessionId,
        input.fence.threadId,
        input.fence.ownerId,
        input.fence.attemptId,
        input.fence.generation,
        input.nowMs,
      )
      .run();
    if (result.meta.changes !== 1) return { type: "lost" };
    return {
      type: "renewed",
      fence: {
        ...input.fence,
        leaseExpiresAtMs: nextExpiresAtMs,
      },
    };
  }

  async settleThreadClaim(input: {
    fence: SessionThreadClaimFence;
    nextReadyKind?: SessionThreadReadyKind;
    nextReadyAtMs?: number | null;
  }): Promise<SettleThreadClaimResult> {
    const setClauses = [
      "claim_owner_id = NULL",
      "claim_attempt_id = NULL",
      "claim_expires_at_ms = NULL",
      "updated_at_ms = ?",
    ];
    const params: unknown[] = [this.nowMs()];
    if (input.nextReadyKind !== undefined) {
      if (input.nextReadyKind === "none") {
        setClauses.push("ready_kind = 'none'");
        setClauses.push("ready_at_ms = NULL");
      } else {
        const extraGuard = input.nextReadyKind === "outcome" ? " OR active_outcome_id IS NULL" : "";
        const blockedExpr = `phase = 'terminated' OR phase = 'requires_action' OR open_worker_count > 0 OR open_client_count > 0${extraGuard}`;
        setClauses.push(`ready_kind = CASE WHEN ${blockedExpr} THEN 'none' ELSE ? END`);
        params.push(input.nextReadyKind);
        if (input.nextReadyAtMs !== undefined) {
          if (input.nextReadyAtMs === null) {
            setClauses.push("ready_at_ms = NULL");
          } else {
            setClauses.push(`ready_at_ms = CASE WHEN ${blockedExpr} THEN ready_at_ms ELSE ? END`);
            params.push(input.nextReadyAtMs);
          }
        }
      }
    } else if (input.nextReadyAtMs !== undefined) {
      if (input.nextReadyAtMs === null) {
        setClauses.push("ready_at_ms = NULL");
      } else {
        setClauses.push(
          "ready_at_ms = CASE WHEN phase = 'terminated' OR phase = 'requires_action' OR ready_kind = 'none' THEN ready_at_ms ELSE ? END",
        );
        params.push(input.nextReadyAtMs);
      }
    }
    params.push(
      input.fence.workspaceId,
      input.fence.sessionId,
      input.fence.threadId,
      input.fence.ownerId,
      input.fence.attemptId,
      input.fence.generation,
    );
    const result = await this.sql
      .prepare(
        `UPDATE session_thread_projection
         SET ${setClauses.join(", ")}
         WHERE workspace_id = ? AND session_id = ? AND thread_id = ?
           AND claim_owner_id = ? AND claim_attempt_id = ? AND claim_generation = ?`,
      )
      .bind(...params)
      .run();
    return result.meta.changes === 1 ? { type: "settled" } : { type: "lost" };
  }

  async reclaimExpiredClaims(input: {
    nowMs: number;
    workspaceId?: string;
    sessionId?: string;
  }): Promise<number> {
    const where: string[] = [
      "claim_owner_id IS NOT NULL",
      "claim_expires_at_ms IS NOT NULL",
      "claim_expires_at_ms <= ?",
    ];
    const params: unknown[] = [input.nowMs];
    if (input.workspaceId !== undefined) {
      where.push("workspace_id = ?");
      params.push(input.workspaceId);
    }
    if (input.sessionId !== undefined) {
      where.push("session_id = ?");
      params.push(input.sessionId);
    }
    // Primary-key-bounded updates avoid secondary-index range-lock deadlocks on MySQL.
    const expired = await this.sql
      .prepare(
        `SELECT workspace_id, session_id, thread_id, claim_generation
         FROM session_thread_projection
         WHERE ${where.join(" AND ")}`,
      )
      .bind(...params)
      .all<{ workspace_id: string; session_id: string; thread_id: string; claim_generation: number | string }>();
    let reclaimed = 0;
    for (const row of expired.results ?? []) {
      const res = await this.sql
        .prepare(
          `UPDATE session_thread_projection
           SET claim_owner_id = NULL, claim_attempt_id = NULL, claim_expires_at_ms = NULL, updated_at_ms = ?
           WHERE workspace_id = ? AND session_id = ? AND thread_id = ?
             AND claim_generation = ?
             AND claim_owner_id IS NOT NULL AND claim_expires_at_ms <= ?`,
        )
        .bind(
          input.nowMs,
          row.workspace_id,
          row.session_id,
          row.thread_id,
          num(row.claim_generation),
          input.nowMs,
        )
        .run();
      if (res.meta.changes === 1) reclaimed += 1;
    }
    return reclaimed;
  }

  async clearSession(scope: { workspaceId: string; sessionId: string }): Promise<void> {
    const stmts = [
      this.sql
        .prepare(`DELETE FROM session_open_calls WHERE workspace_id = ? AND session_id = ?`)
        .bind(scope.workspaceId, scope.sessionId),
      this.sql
        .prepare(`DELETE FROM session_thread_projection WHERE workspace_id = ? AND session_id = ?`)
        .bind(scope.workspaceId, scope.sessionId),
    ];
    if (this.sql.rowLockTransactions && (this.dialect === "postgres" || this.dialect === "mysql")) {
      await this.sql.rowLockTransactions.run(async (tx) => {
        await tx
          .prepare(`DELETE FROM session_open_calls WHERE workspace_id = ? AND session_id = ?`)
          .bind(scope.workspaceId, scope.sessionId)
          .run();
        await tx
          .prepare(`DELETE FROM session_thread_projection WHERE workspace_id = ? AND session_id = ?`)
          .bind(scope.workspaceId, scope.sessionId)
          .run();
      });
    } else {
      await this.sql.batch(stmts);
    }
  }

  /** Fast indexed read of currently open calls (replaces full-history open-call scans). */
  async listOpenCalls(filter: {
    workspaceId?: string;
    sessionId?: string;
    threadId?: string;
    lane?: SessionOpenCallLane;
    state?: SessionOpenCallState;
  } = {}): Promise<SessionOpenCall[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter.workspaceId !== undefined) {
      where.push("workspace_id = ?");
      params.push(filter.workspaceId);
    }
    if (filter.sessionId !== undefined) {
      where.push("session_id = ?");
      params.push(filter.sessionId);
    }
    if (filter.threadId !== undefined) {
      where.push("thread_id = ?");
      params.push(filter.threadId);
    }
    if (filter.lane !== undefined) {
      where.push("lane = ?");
      params.push(filter.lane);
    }
    if (filter.state !== undefined) {
      where.push("state = ?");
      params.push(filter.state);
    }
    const sqlText = `SELECT * FROM session_open_calls${
      where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""
    } ORDER BY tool_use_seq ASC, call_id ASC`;
    const rows = await this.sql.prepare(sqlText).bind(...params).all<OpenCallRow>();
    return (rows.results ?? []).map(rowToOpenCall);
  }

  /**
   * Lazy catch-up from committed `managed_session_events`: loads only events with
   * `event_seq > appliedSeq` (falling back to full ordered replay for legacy rows
   * with `event_seq IS NULL`).
   */
  async catchUpFromEventLog(scope: {
    workspaceId: string;
    sessionId: string;
    threadId?: string;
  }): Promise<SessionProjectionState> {
    const threadId = scope.threadId ?? PRIMARY_SESSION_THREAD_ID;
    const existing = await this.load({ ...scope, threadId });
    if (existing && existing.thread.appliedSeq > 0) {
      const deltaRows = await this.sql
        .prepare(
          `SELECT id, type, thread_id, document, processed_at, event_seq
           FROM managed_session_events
           WHERE workspace_id = ? AND session_id = ? AND event_seq > ?
           ORDER BY event_seq ASC, id ASC`,
        )
        .bind(scope.workspaceId, scope.sessionId, existing.thread.appliedSeq)
        .all<StoredEventRow>();
      const deltaList = deltaRows.results ?? [];
      if (deltaList.length === 0) return existing;
      const projEvents = deltaList.map((r, i) =>
        eventRowToProjectionEvent(r, existing.thread.appliedSeq + i + 1),
      );
      return this.applyEvents({ ...scope, threadId }, projEvents);
    }
    return this.rebuildFromEventLog({ ...scope, threadId });
  }

  /**
   * Drop and rebuild projection rows for a session strictly from committed
   * `managed_session_events` (proves Event Log is the sole Ground Truth).
   */
  async rebuildFromEventLog(scope: {
    workspaceId: string;
    sessionId: string;
    threadId?: string;
  }): Promise<SessionProjectionState> {
    const targetThreadId = scope.threadId ?? PRIMARY_SESSION_THREAD_ID;
    await this.clearSession({ workspaceId: scope.workspaceId, sessionId: scope.sessionId });
    const rows = await this.sql
      .prepare(
        `SELECT id, type, thread_id, document, processed_at, event_seq
         FROM managed_session_events
         WHERE workspace_id = ? AND session_id = ?
         ORDER BY CASE WHEN event_seq IS NULL THEN 1 ELSE 0 END ASC, event_seq ASC, processed_at ASC, id ASC`,
      )
      .bind(scope.workspaceId, scope.sessionId)
      .all<StoredEventRow>();
    const events = (rows.results ?? []).map((row, idx) => eventRowToProjectionEvent(row, idx + 1));

    // Group and persist every thread seen in this session so sub-agent threads rebuild too.
    const threadIds = new Set<string>([targetThreadId]);
    for (const event of events) {
      threadIds.add(projectionEventThreadId(event));
    }
    let targetState = emptySessionProjectionState({
      workspaceId: scope.workspaceId,
      sessionId: scope.sessionId,
      threadId: targetThreadId,
    });
    for (const tid of threadIds) {
      const rebuilt = rebuildSessionProjection(
        { workspaceId: scope.workspaceId, sessionId: scope.sessionId, threadId: tid },
        events,
      );
      if (rebuilt.thread.appliedSeq > 0 || tid === targetThreadId) {
        if (this.sql.rowLockTransactions && (this.dialect === "postgres" || this.dialect === "mysql")) {
          await this.sql.rowLockTransactions.run(async (tx) => {
            await this.persistState(tx, null, rebuilt, false);
          });
        } else {
          await this.persistState(this.sql, null, rebuilt, true);
        }
      }
      if (tid === targetThreadId) {
        targetState = rebuilt;
      }
    }
    return targetState;
  }
}

export interface SqlCommittedProjectionEvent {
  readonly seq: number;
  readonly event: unknown;
  readonly processedAtMs: number;
}

/**
 * Shared post-commit event sync hook that keeps `session_thread_projection`
 * and `session_open_calls` caught up after any `managed_session_events` append
 * (including Work finalization, model-egress usage, startup failures, and
 * direct event persistence). Lazily probes once whether projection tables
 * exist so legacy minimal SQL fixtures remain unaffected.
 */
export function createSqlSessionProjectionEventSync(
  sql: SqlClient,
  options: { dialect?: "sqlite" | "postgres" | "mysql"; store?: SqlSessionProjectionStore } = {},
): (committed: {
  workspaceId: string;
  sessionId: string;
  events: ReadonlyArray<SqlCommittedProjectionEvent>;
}) => Promise<void> {
  const store = options.store ?? new SqlSessionProjectionStore(sql, { dialect: options.dialect });
  let projectionTablesReady: Promise<boolean> | null = null;
  const hasProjectionTables = (): Promise<boolean> => {
    if (!projectionTablesReady) {
      projectionTablesReady = (async () => {
        try {
          await sql.prepare("SELECT applied_seq FROM session_thread_projection LIMIT 0").all();
          return true;
        } catch {
          return false;
        }
      })();
    }
    return projectionTablesReady;
  };
  return async (committed) => {
    if (committed.events.length === 0 || !(await hasProjectionTables())) return;
    const byThread = new Map<string, SessionProjectionEvent[]>();
    for (const item of committed.events) {
      const raw = item.event as Record<string, unknown>;
      const projEvent: SessionProjectionEvent = {
        ...raw,
        seq: item.seq,
        type: String(raw.type ?? ""),
        processedAtMs: item.processedAtMs,
      };
      const tid = projectionEventThreadId(projEvent);
      const list = byThread.get(tid);
      if (list) list.push(projEvent);
      else byThread.set(tid, [projEvent]);
    }
    for (const [threadId, threadEvents] of byThread) {
      const scope = { workspaceId: committed.workspaceId, sessionId: committed.sessionId, threadId };
      const minSeq = threadEvents[0]?.seq ?? 0;
      const current = await store.load(scope);
      const appliedSeq = current?.thread.appliedSeq ?? 0;
      if (minSeq > appliedSeq + 1) {
        await store.catchUpFromEventLog(scope);
      } else {
        await store.applyEvents(scope, threadEvents);
      }
    }
  };
}
