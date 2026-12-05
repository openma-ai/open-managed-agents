/**
 * Rebuildable Durable Object SQLite Event-Sourced Projection Index (ADR 0018).
 *
 * Eliminates hot-path O(N) full-history scans inside `SessionDO`
 * (`toolUseExists`, `toolUseAlreadyAnswered`, `shouldAppendWorkerAgentResult`,
 * `laneLastStatus`, open-call inspection) by incrementally folding newly
 * committed `events` rows (`seq > last_indexed_seq`) through the pure
 * `foldSessionEvent` reducer.
 *
 * Ground Truth remains the DO SQLite `events` table: calling `rebuild()`
 * drops every projection table and replays `seq = 1..N` deterministically.
 */

import {
  PRIMARY_SESSION_THREAD_ID,
  emptySessionProjectionState,
  foldSessionEvent,
  projectionEventThreadId,
  type SessionOpenCall,
  type SessionOpenCallKind,
  type SessionOpenCallLane,
  type SessionOpenCallState,
  type SessionProjectionEvent,
  type SessionProjectionState,
  type SessionThreadPhase,
  type SessionThreadProjection,
  type SessionThreadReadyKind,
} from "@open-managed-agents/session-runtime-contract/projection";
import type { ToolExecutionConcurrency } from "@open-managed-agents/session-runtime-contract/tool-dispatch";
import type { SettleOnlyReason } from "@open-managed-agents/session-runtime-contract/settle-events";

const DO_PROJECTION_DDL = [
  `CREATE TABLE IF NOT EXISTS do_session_projection_cursor (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    last_indexed_seq INTEGER NOT NULL DEFAULT 0,
    agent_event_count INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS do_session_thread_projection (
    thread_id TEXT PRIMARY KEY,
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
    lane_last_status TEXT,
    last_session_status_type TEXT,
    last_session_idle_stop_type TEXT,
    last_session_idle_event_ids_json TEXT NOT NULL DEFAULT '[]'
  )`,
  `CREATE TABLE IF NOT EXISTS do_session_open_calls (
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
    PRIMARY KEY (thread_id, call_id)
  )`,
  `CREATE TABLE IF NOT EXISTS do_session_tool_call_index (
    call_id TEXT PRIMARY KEY,
    has_use INTEGER NOT NULL DEFAULT 0,
    has_user_tool_result INTEGER NOT NULL DEFAULT 0,
    has_agent_tool_result INTEGER NOT NULL DEFAULT 0,
    has_mcp_tool_result INTEGER NOT NULL DEFAULT 0,
    has_custom_tool_result INTEGER NOT NULL DEFAULT 0,
    has_confirmation INTEGER NOT NULL DEFAULT 0
  )`,
];

const DO_PROJECTION_MIGRATIONS = [
  "ALTER TABLE do_session_projection_cursor ADD COLUMN agent_event_count INTEGER NOT NULL DEFAULT 0",
  "ALTER TABLE do_session_thread_projection ADD COLUMN last_session_status_type TEXT",
  "ALTER TABLE do_session_thread_projection ADD COLUMN last_session_idle_stop_type TEXT",
  "ALTER TABLE do_session_thread_projection ADD COLUMN last_session_idle_event_ids_json TEXT NOT NULL DEFAULT '[]'",
  "ALTER TABLE do_session_tool_call_index ADD COLUMN has_confirmation INTEGER NOT NULL DEFAULT 0",
];

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function nullableNum(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function parseArray(raw: unknown): string[] {
  if (typeof raw !== "string") return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

export class SessionProjectionDoIndex {
  private schemaReady = false;

  constructor(
    private readonly sql: SqlStorage,
    private readonly scope: { workspaceId?: string; sessionId?: string } = {},
  ) {}

  ensureSchema(): void {
    if (this.schemaReady) return;
    for (const stmt of DO_PROJECTION_DDL) {
      this.sql.exec(stmt);
    }
    for (const migration of DO_PROJECTION_MIGRATIONS) {
      try {
        this.sql.exec(migration);
      } catch {
        // Column already exists on fresh or migrated DO instances.
      }
    }
    this.sql.exec(
      "INSERT OR IGNORE INTO do_session_projection_cursor (id, last_indexed_seq, agent_event_count) VALUES (1, 0, 0)",
    );
    this.schemaReady = true;
  }

  private getCursor(): { lastIndexedSeq: number; agentEventCount: number } {
    this.ensureSchema();
    const rows = this.sql
      .exec("SELECT last_indexed_seq, agent_event_count FROM do_session_projection_cursor WHERE id = 1")
      .toArray();
    if (rows.length === 0) return { lastIndexedSeq: 0, agentEventCount: 0 };
    return {
      lastIndexedSeq: num(rows[0]!.last_indexed_seq, 0),
      agentEventCount: num(rows[0]!.agent_event_count, 0),
    };
  }

  private setCursor(seq: number, agentEventCount: number): void {
    this.sql.exec(
      "UPDATE do_session_projection_cursor SET last_indexed_seq = ?, agent_event_count = ? WHERE id = 1",
      seq,
      agentEventCount,
    );
  }

  private loadThreadState(threadId: string): {
    state: SessionProjectionState;
    laneLastStatus: "running" | "idle" | null;
    lastSessionStatusType: string | null;
    lastSessionIdleStopType: string | null;
    lastSessionIdleEventIds: string[];
  } {
    const ws = this.scope.workspaceId ?? "";
    const sid = this.scope.sessionId ?? "";
    const rows = this.sql
      .exec("SELECT * FROM do_session_thread_projection WHERE thread_id = ?", threadId)
      .toArray();
    if (rows.length === 0) {
      return {
        state: emptySessionProjectionState({ workspaceId: ws, sessionId: sid, threadId }),
        laneLastStatus: null,
        lastSessionStatusType: null,
        lastSessionIdleStopType: null,
        lastSessionIdleEventIds: [],
      };
    }
    const r = rows[0]!;
    const thread: SessionThreadProjection = {
      workspaceId: ws,
      sessionId: sid,
      threadId,
      appliedSeq: num(r.applied_seq),
      phase: String(r.phase) as SessionThreadPhase,
      lastCompactedSeq: num(r.last_compacted_seq),
      activeOutcomeId: typeof r.active_outcome_id === "string" ? r.active_outcome_id : null,
      activeOutcomeEventId: typeof r.active_outcome_event_id === "string" ? r.active_outcome_event_id : null,
      activeOutcomeSeq: nullableNum(r.active_outcome_seq),
      activeOutcomeIteration: num(r.active_outcome_iteration),
      openWorkerCount: num(r.open_worker_count),
      openClientCount: num(r.open_client_count),
      openUnknownCount: num(r.open_unknown_count),
      lastStatusType: (typeof r.last_status_type === "string"
        ? r.last_status_type
        : null) as SessionThreadProjection["lastStatusType"],
      lastStatusSeq: num(r.last_status_seq),
      lastIdleStopReasonType: typeof r.last_idle_stop_reason_type === "string" ? r.last_idle_stop_reason_type : null,
      turnCustomIds: parseArray(r.turn_custom_ids_json),
      unknownWarningToolIds: parseArray(r.unknown_warning_tool_ids_json),
      readyKind: String(r.ready_kind) as SessionThreadReadyKind,
      readyAtMs: nullableNum(r.ready_at_ms),
      interruptRequestedSeq: nullableNum(r.interrupt_requested_seq),
      usage: {
        inputTokens: num(r.usage_input_tokens),
        outputTokens: num(r.usage_output_tokens),
        cacheReadInputTokens: num(r.usage_cache_read_tokens),
        cacheCreationInputTokens: num(r.usage_cache_creation_tokens),
      },
    };
    const openCalls = new Map<string, SessionOpenCall>();
    const callRows = this.sql
      .exec(
        "SELECT * FROM do_session_open_calls WHERE thread_id = ? ORDER BY tool_use_seq ASC, call_id ASC",
        threadId,
      )
      .toArray();
    for (const c of callRows) {
      const callId = String(c.call_id);
      openCalls.set(callId, {
        workspaceId: ws,
        sessionId: sid,
        threadId,
        callId,
        callKind: String(c.call_kind) as SessionOpenCallKind,
        lane: String(c.lane) as SessionOpenCallLane,
        state: String(c.state) as SessionOpenCallState,
        toolName: String(c.tool_name),
        toolUseSeq: num(c.tool_use_seq),
        batchSeq: num(c.batch_seq),
        concurrency: String(c.concurrency) as ToolExecutionConcurrency,
        ...(typeof c.resource_key === "string" ? { resourceKey: c.resource_key } : {}),
        ...(typeof c.external_handle === "string" ? { externalHandle: c.external_handle } : {}),
        hasUserToolResult: num(c.has_user_tool_result) !== 0,
        requiresApproval: num(c.requires_approval) !== 0,
      });
    }
    const laneStatus = r.lane_last_status === "running" || r.lane_last_status === "idle"
      ? r.lane_last_status
      : null;
    return {
      state: { thread, openCalls },
      laneLastStatus: laneStatus,
      lastSessionStatusType: typeof r.last_session_status_type === "string" ? r.last_session_status_type : null,
      lastSessionIdleStopType: typeof r.last_session_idle_stop_type === "string" ? r.last_session_idle_stop_type : null,
      lastSessionIdleEventIds: parseArray(r.last_session_idle_event_ids_json),
    };
  }

  private persistThreadState(
    thread: SessionThreadProjection,
    upsertedCalls: readonly SessionOpenCall[],
    deletedCallIds: readonly string[],
    laneLastStatus: "running" | "idle" | null,
    lastSessionStatusType: string | null,
    lastSessionIdleStopType: string | null,
    lastSessionIdleEventIds: readonly string[],
  ): void {
    this.sql.exec(
      `INSERT INTO do_session_thread_projection (
        thread_id, applied_seq, phase, last_compacted_seq,
        active_outcome_id, active_outcome_event_id, active_outcome_seq, active_outcome_iteration,
        open_worker_count, open_client_count, open_unknown_count,
        last_status_type, last_status_seq, last_idle_stop_reason_type,
        turn_custom_ids_json, unknown_warning_tool_ids_json,
        ready_kind, ready_at_ms, interrupt_requested_seq,
        usage_input_tokens, usage_output_tokens, usage_cache_read_tokens, usage_cache_creation_tokens,
        lane_last_status, last_session_status_type, last_session_idle_stop_type, last_session_idle_event_ids_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET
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
        lane_last_status = excluded.lane_last_status,
        last_session_status_type = excluded.last_session_status_type,
        last_session_idle_stop_type = excluded.last_session_idle_stop_type,
        last_session_idle_event_ids_json = excluded.last_session_idle_event_ids_json`,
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
      laneLastStatus,
      lastSessionStatusType,
      lastSessionIdleStopType,
      JSON.stringify(lastSessionIdleEventIds),
    );
    for (const call of upsertedCalls) {
      this.sql.exec(
        `INSERT INTO do_session_open_calls (
          thread_id, call_id, call_kind, lane, state, tool_name,
          tool_use_seq, batch_seq, concurrency, resource_key, external_handle,
          has_user_tool_result, requires_approval
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(thread_id, call_id) DO UPDATE SET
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
      );
    }
    for (const id of deletedCallIds) {
      this.sql.exec(
        "DELETE FROM do_session_open_calls WHERE thread_id = ? AND call_id = ?",
        thread.threadId,
        id,
      );
    }
  }

  private indexToolCallEvent(ev: Record<string, unknown>): void {
    const type = typeof ev.type === "string" ? ev.type : "";
    if (
      (type === "agent.tool_use" || type === "agent.custom_tool_use" || type === "agent.mcp_tool_use")
      && typeof ev.id === "string" && ev.id.length > 0
    ) {
      this.sql.exec(
        `INSERT INTO do_session_tool_call_index (call_id, has_use) VALUES (?, 1)
         ON CONFLICT(call_id) DO UPDATE SET has_use = 1`,
        ev.id,
      );
    } else if (type === "user.tool_result") {
      const id = ev.tool_use_id ?? ev.toolUseId;
      if (typeof id === "string" && id.length > 0) {
        this.sql.exec(
          `INSERT INTO do_session_tool_call_index (call_id, has_user_tool_result) VALUES (?, 1)
           ON CONFLICT(call_id) DO UPDATE SET has_user_tool_result = 1`,
          id,
        );
      }
    } else if (type === "agent.tool_result") {
      const id = ev.tool_use_id ?? ev.toolUseId;
      if (typeof id === "string" && id.length > 0) {
        this.sql.exec(
          `INSERT INTO do_session_tool_call_index (call_id, has_agent_tool_result) VALUES (?, 1)
           ON CONFLICT(call_id) DO UPDATE SET has_agent_tool_result = 1`,
          id,
        );
      }
    } else if (type === "agent.mcp_tool_result") {
      const id = ev.mcp_tool_use_id ?? ev.mcpToolUseId;
      if (typeof id === "string" && id.length > 0) {
        this.sql.exec(
          `INSERT INTO do_session_tool_call_index (call_id, has_mcp_tool_result) VALUES (?, 1)
           ON CONFLICT(call_id) DO UPDATE SET has_mcp_tool_result = 1`,
          id,
        );
      }
    } else if (type === "user.custom_tool_result") {
      const id = ev.custom_tool_use_id ?? ev.customToolUseId;
      if (typeof id === "string" && id.length > 0) {
        this.sql.exec(
          `INSERT INTO do_session_tool_call_index (call_id, has_custom_tool_result) VALUES (?, 1)
           ON CONFLICT(call_id) DO UPDATE SET has_custom_tool_result = 1`,
          id,
        );
      }
    } else if (type === "user.tool_confirmation") {
      const id = ev.tool_use_id ?? ev.toolUseId;
      if (typeof id === "string" && id.length > 0) {
        this.sql.exec(
          `INSERT INTO do_session_tool_call_index (call_id, has_confirmation) VALUES (?, 1)
           ON CONFLICT(call_id) DO UPDATE SET has_confirmation = 1`,
          id,
        );
      }
    }
  }

  /** Fold only newly appended `events` rows (`seq > last_indexed_seq`). */
  catchUp(): number {
    const cursor = this.getCursor();
    const rows = this.sql
      .exec(
        "SELECT seq, type, data, processed_at, session_thread_id FROM events WHERE seq > ? ORDER BY seq ASC",
        cursor.lastIndexedSeq,
      )
      .toArray();
    if (rows.length === 0) return cursor.lastIndexedSeq;

    const loaded = new Map<string, {
      state: SessionProjectionState;
      laneLastStatus: "running" | "idle" | null;
      lastSessionStatusType: string | null;
      lastSessionIdleStopType: string | null;
      lastSessionIdleEventIds: string[];
      upserted: Map<string, SessionOpenCall>;
      deleted: Set<string>;
    }>();

    let maxSeq = cursor.lastIndexedSeq;
    let agentEvents = cursor.agentEventCount;
    for (const row of rows) {
      const seq = num(row.seq, 0);
      if (seq > maxSeq) maxSeq = seq;
      let ev: Record<string, unknown>;
      try {
        ev = JSON.parse(String(row.data ?? "{}")) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (typeof ev.type !== "string" && typeof row.type === "string") {
        ev.type = row.type;
      }
      if (row.session_thread_id != null && typeof row.session_thread_id === "string") {
        ev.session_thread_id = row.session_thread_id;
      }
      const evType = String(ev.type ?? "");
      if (evType.startsWith("agent.")) {
        agentEvents += 1;
      }
      this.indexToolCallEvent(ev);

      const projEvent: SessionProjectionEvent = {
        ...ev,
        seq,
        type: evType,
        ...(row.processed_at !== null && row.processed_at !== undefined
          ? { processedAtMs: num(row.processed_at) }
          : {}),
      };
      const threadId = projectionEventThreadId(projEvent);
      let entry = loaded.get(threadId);
      if (!entry) {
        const current = this.loadThreadState(threadId);
        entry = {
          state: current.state,
          laneLastStatus: current.laneLastStatus,
          lastSessionStatusType: current.lastSessionStatusType,
          lastSessionIdleStopType: current.lastSessionIdleStopType,
          lastSessionIdleEventIds: current.lastSessionIdleEventIds,
          upserted: new Map(),
          deleted: new Set(),
        };
        loaded.set(threadId, entry);
      }
      if (projEvent.type === "session.status_running") entry.laneLastStatus = "running";
      else if (projEvent.type === "session.status_idle") entry.laneLastStatus = "idle";
      if (projEvent.type.startsWith("session.status_")) {
        entry.lastSessionStatusType = projEvent.type;
        if (projEvent.type === "session.status_idle") {
          const rawStop = (ev.stop_reason ?? ev.stopReason) as
            | { type?: unknown; event_ids?: unknown; eventIds?: unknown }
            | undefined;
          entry.lastSessionIdleStopType = typeof rawStop?.type === "string" ? rawStop.type : null;
          const rawIds = Array.isArray(rawStop?.eventIds)
            ? rawStop.eventIds
            : Array.isArray(rawStop?.event_ids)
              ? rawStop.event_ids
              : [];
          entry.lastSessionIdleEventIds = rawIds.filter((x): x is string => typeof x === "string");
        } else {
          entry.lastSessionIdleStopType = null;
          entry.lastSessionIdleEventIds = [];
        }
      }

      const folded = foldSessionEvent(entry.state, projEvent);
      entry.state = folded.next;
      for (const call of folded.delta.upsertedCalls) {
        entry.deleted.delete(call.callId);
        entry.upserted.set(call.callId, call);
      }
      for (const id of folded.delta.deletedCallIds) {
        entry.upserted.delete(id);
        entry.deleted.add(id);
      }
    }

    for (const entry of loaded.values()) {
      this.persistThreadState(
        entry.state.thread,
        [...entry.upserted.values()],
        [...entry.deleted],
        entry.laneLastStatus,
        entry.lastSessionStatusType,
        entry.lastSessionIdleStopType,
        entry.lastSessionIdleEventIds,
      );
    }
    this.setCursor(maxSeq, agentEvents);
    return maxSeq;
  }

  /** Truncate all DO projection index tables and rebuild strictly from `events` `seq = 1..N`. */
  rebuild(): number {
    this.ensureSchema();
    this.sql.exec("DELETE FROM do_session_open_calls");
    this.sql.exec("DELETE FROM do_session_thread_projection");
    this.sql.exec("DELETE FROM do_session_tool_call_index");
    this.setCursor(0, 0);
    return this.catchUp();
  }

  /** O(1) replacement for `knownToolCallIds(asWireEvents(history.getEvents())).has(toolUseId)`. */
  toolUseExists(toolUseId: string): boolean {
    this.catchUp();
    const rows = this.sql
      .exec("SELECT has_use FROM do_session_tool_call_index WHERE call_id = ?", toolUseId)
      .toArray();
    return rows.length > 0 && num(rows[0]!.has_use) === 1;
  }

  /** O(1) replacement for `toolUseIsAnswered(toolUseId, asWireEvents(history.getEvents()))`. */
  toolUseAlreadyAnswered(toolUseId: string): boolean {
    this.catchUp();
    const rows = this.sql
      .exec(
        `SELECT has_user_tool_result, has_agent_tool_result, has_mcp_tool_result, has_custom_tool_result
         FROM do_session_tool_call_index WHERE call_id = ?`,
        toolUseId,
      )
      .toArray();
    if (rows.length === 0) return false;
    const r = rows[0]!;
    return (
      num(r.has_user_tool_result) === 1
      || num(r.has_agent_tool_result) === 1
      || num(r.has_mcp_tool_result) === 1
      || num(r.has_custom_tool_result) === 1
    );
  }

  /** O(1) replacement for `shouldAppendWorkerAgentResult(toolUseId, asWireEvents(history.getEvents()))`. */
  shouldAppendWorkerAgentResult(toolUseId: string): boolean {
    this.catchUp();
    const rows = this.sql
      .exec(
        "SELECT has_user_tool_result, has_agent_tool_result, has_mcp_tool_result FROM do_session_tool_call_index WHERE call_id = ?",
        toolUseId,
      )
      .toArray();
    if (rows.length === 0) return false;
    const r = rows[0]!;
    return num(r.has_user_tool_result) === 1 && num(r.has_agent_tool_result) === 0 && num(r.has_mcp_tool_result) === 0;
  }

  /** O(1) replacement for scanning full history for latest `session.status_running | session.status_idle`. */
  laneLastStatus(threadId: string = PRIMARY_SESSION_THREAD_ID): "running" | "idle" | null {
    this.catchUp();
    const rows = this.sql
      .exec("SELECT lane_last_status FROM do_session_thread_projection WHERE thread_id = ?", threadId)
      .toArray();
    if (rows.length === 0) return null;
    const val = rows[0]!.lane_last_status;
    return val === "running" || val === "idle" ? val : null;
  }

  /** O(1) replacement for `settleOnlyReason(history.getEvents(), threadId)`. */
  laneSettleOnlyReason(threadId: string = PRIMARY_SESSION_THREAD_ID): SettleOnlyReason | null {
    this.catchUp();
    const rows = this.sql
      .exec(
        `SELECT last_session_status_type, last_session_idle_stop_type, last_session_idle_event_ids_json
         FROM do_session_thread_projection WHERE thread_id = ?`,
        threadId,
      )
      .toArray();
    if (rows.length === 0) return null;
    const r = rows[0]!;
    if (r.last_session_status_type !== "session.status_idle") return null;
    if (r.last_session_idle_stop_type === "budget_reached") return "budget_reached";
    if (r.last_session_idle_stop_type !== "requires_action") return null;
    const ids = parseArray(r.last_session_idle_event_ids_json);
    if (ids.length === 0) return null;
    for (const id of ids) {
      const idx = this.sql
        .exec(
          `SELECT has_user_tool_result, has_agent_tool_result, has_mcp_tool_result,
                  has_custom_tool_result, has_confirmation
           FROM do_session_tool_call_index WHERE call_id = ?`,
          id,
        )
        .toArray();
      const row = idx[0];
      const answered = row !== undefined && (
        num(row.has_user_tool_result) === 1
        || num(row.has_agent_tool_result) === 1
        || num(row.has_mcp_tool_result) === 1
        || num(row.has_custom_tool_result) === 1
        || num(row.has_confirmation) === 1
      );
      if (!answered) return "requires_action";
    }
    return null;
  }

  /** O(1) replacement for `countAgentEvents(history.getEvents())`. */
  agentEventCount(): number {
    this.catchUp();
    return this.getCursor().agentEventCount;
  }

  /** O(1) projection snapshot for one thread. */
  getThreadProjection(threadId: string = PRIMARY_SESSION_THREAD_ID): SessionProjectionState {
    this.catchUp();
    return this.loadThreadState(threadId).state;
  }
}
