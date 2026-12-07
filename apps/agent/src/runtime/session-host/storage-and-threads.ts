/**
 * Cloudflare `SessionDO` Storage, Schema & Thread Directory Port.
 *
 * Isolates DO SQLite schema creation (`cf_agents_state`, `cf_agents_schedules`,
 * `threads`, event-log + projection schema), `SqliteHistory` construction,
 * persisted `SessionState` hydration, and AMA `session_thread` serialization.
 */

import type { EventLogRepo, StreamRepo } from "@open-managed-agents/event-log";
import {
  CfDoEventLog,
  CfDoStreamRepo,
  ensureSchema as ensureEventLogSchema,
} from "@open-managed-agents/event-log/cf-do";
import type { Env, MonotonicClock, SessionEvent } from "@open-managed-agents/shared";
import { generateEventId } from "@open-managed-agents/shared";
import { SessionProjectionDoIndex, stripLegacyShadowState } from "../session-projection-do";
import { SqliteHistory } from "../sqlite-history";
import { backfillStaleTurnEvents } from "../stale-turn-settlement";
import {
  INITIAL_SESSION_STATE,
  sdoLog,
  STATE_ROW_ID,
  type SessionState,
} from "./types";

export interface SessionDoStoragePort {
  readonly env: Env;
  readonly sql: SqlStorage;
  readonly state: SessionState;
  rawState: SessionState | undefined;
  initialized: boolean;
  projectionIndex: SessionProjectionDoIndex | undefined;
  streams: StreamRepo | null;
  queueRepo: EventLogRepo | null;
  recoveryPromise: Promise<void> | null;
  readonly processedClock: MonotonicClock;
  getWebSockets(): WebSocket[];
  openHistory(): SqliteHistory;
  recoverInterruptedState(): Promise<void>;
  runRecovery(reason: "cold_start" | "alarm"): Promise<void>;
}

/** History stamped with this DO's monotonic clock (avoids same-ms idle/tool_result reorder). */
export function openSessionDoHistory(port: SessionDoStoragePort): SqliteHistory {
  return new SqliteHistory(
    port.sql,
    port.env.FILES_BUCKET ?? null,
    `t/${port.state.tenant_id ?? "default"}/sessions/${port.state.session_id ?? "unknown"}`,
    port.processedClock,
  );
}

/** Lazily initialize event-log, projection, stream, and queue repos on first cold access. */
export function ensureSessionDoSchema(port: SessionDoStoragePort): void {
  if (port.initialized) return;
  sdoLog("isolate.cold_start", {
    session_id: port.rawState?.session_id,
    tenant_id: port.rawState?.tenant_id,
    first_init: true,
  });
  ensureEventLogSchema(port.sql);
  port.projectionIndex = new SessionProjectionDoIndex(port.sql, {
    workspaceId: port.rawState?.tenant_id,
    sessionId: port.rawState?.session_id,
  });
  port.projectionIndex.ensureSchema();
  port.streams = new CfDoStreamRepo(port.sql);
  port.queueRepo = new CfDoEventLog(port.sql, (e) => {
    const ev = e as SessionEvent & { id?: string; processed_at?: string };
    if (!ev.id) ev.id = `sevt_${generateEventId()}`;
    if (!ev.processed_at) ev.processed_at = port.processedClock.nowIso();
  });
  port.initialized = true;
  port.recoveryPromise = backfillStaleTurnEvents({
    binding: port.env.MAIN_MCP,
    workspaceId: port.state.tenant_id,
    sessionId: port.state.session_id,
    history: port.openHistory(),
    sockets: () => port.getWebSockets(),
  }).then(() => port.recoverInterruptedState());
  void port.runRecovery("cold_start");
}

/** Hydrate persisted `SessionState` from DO SQLite, seeding initial state if missing/corrupt. */
export function loadSessionDoStateFromSql(port: SessionDoStoragePort): void {
  const rows = port.sql
    .exec<{ state: string | null }>(
      `SELECT state FROM cf_agents_state WHERE id = ?`,
      STATE_ROW_ID,
    )
    .toArray();
  if (rows.length > 0 && rows[0].state) {
    try {
      port.rawState = stripLegacyShadowState(JSON.parse(rows[0].state) as SessionState);
      return;
    } catch (err) {
      console.warn(
        `[session_do] failed to parse persisted state, falling back to INITIAL_SESSION_STATE: ${(err as Error).message}`,
      );
    }
  }
  port.rawState = { ...INITIAL_SESSION_STATE };
  port.sql.exec(
    `INSERT OR REPLACE INTO cf_agents_state (id, state) VALUES (?, ?)`,
    STATE_ROW_ID,
    JSON.stringify(port.rawState),
  );
}

/** Create idempotent `cf_agents_state`, `cf_agents_schedules`, and `threads` tables. */
export function ensureCfAgentsSchema(port: SessionDoStoragePort): void {
  const sql = port.sql;
  sql.exec(`
      CREATE TABLE IF NOT EXISTS cf_agents_state (
        id TEXT PRIMARY KEY NOT NULL,
        state TEXT
      )
    `);
  sql.exec(`
      CREATE TABLE IF NOT EXISTS cf_agents_schedules (
        id TEXT PRIMARY KEY NOT NULL,
        callback TEXT,
        payload TEXT,
        type TEXT NOT NULL CHECK(type IN ('scheduled', 'delayed', 'cron', 'interval')),
        time INTEGER,
        delayInSeconds INTEGER,
        cron TEXT,
        intervalSeconds INTEGER,
        running INTEGER DEFAULT 0,
        created_at INTEGER DEFAULT (unixepoch()),
        execution_started_at INTEGER,
        retry_options TEXT
      )
    `);
  sql.exec(`DROP TABLE IF EXISTS cf_agents_runs`);
  sql.exec(`DELETE FROM cf_agents_schedules WHERE callback = '_oma_stallCheckHeartbeat'`);
  sql.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        agent_id TEXT NOT NULL,
        agent_name TEXT,
        parent_thread_id TEXT,
        created_at INTEGER NOT NULL,
        archived_at INTEGER
      )
    `);
  sql.exec(`CREATE INDEX IF NOT EXISTS idx_threads_parent ON threads(parent_thread_id, created_at)`);
}

/** Serialize a DO `threads` row into the AMA `session_thread` wire shape with event-derived stats. */
export function serializeSessionDoThreadRow(
  port: SessionDoStoragePort,
  row: Record<string, unknown>,
): Record<string, unknown> {
  const id = row.id as string;
  const createdAt = row.created_at as number;
  const archivedAt = row.archived_at as number | null | undefined;
  const isPrimary = id === "sthr_primary";

  const endTs = archivedAt ?? Date.now();
  const elapsedSeconds = Math.max(0, Math.round((endTs - createdAt) / 1000));

  let timeToFirstRunSeconds: number | null = 0;
  if (isPrimary) {
    let firstAt: number | null = null;
    for (const r of port.sql.exec(
      `SELECT processed_at, ts FROM events
           WHERE session_thread_id = ? AND type = 'user.message'
           ORDER BY seq ASC LIMIT 1`,
      id,
    )) {
      firstAt = (r.processed_at as number | null) ?? (r.ts as number);
    }
    timeToFirstRunSeconds = firstAt != null
      ? Math.max(0, Math.round((firstAt - createdAt) / 1000))
      : null;
  }

  let activeSeconds = 0;
  {
    const starts = new Map<string, number>();
    for (const r of port.sql.exec(
      `SELECT type, data, ts FROM events
           WHERE session_thread_id = ?
             AND (type = 'span.model_request_start' OR type = 'span.model_request_end')
           ORDER BY seq ASC`,
      id,
    )) {
      const ts = r.ts as number;
      let payload: Record<string, unknown> | null = null;
      try {
        payload = JSON.parse(r.data as string) as Record<string, unknown>;
      } catch {
        continue;
      }
      if (r.type === "span.model_request_start") {
        const sid = payload?.id as string | undefined;
        if (sid) starts.set(sid, ts);
      } else {
        const sid = payload?.model_request_start_id as string | undefined;
        if (!sid) continue;
        const startTs = starts.get(sid);
        if (startTs == null) continue;
        starts.delete(sid);
        activeSeconds += Math.max(0, ts - startTs);
      }
    }
  }

  const updatedTs = archivedAt ?? createdAt;
  const threadUsage = port.state.thread_usage?.[id];
  const usage = threadUsage
    ? {
        input_tokens: threadUsage.input_tokens,
        output_tokens: threadUsage.output_tokens,
        cache_read_input_tokens: threadUsage.cache_read_input_tokens,
        cache_creation_input_tokens: threadUsage.cache_creation_input_tokens,
      }
    : null;
  return {
    id,
    type: "session_thread",
    session_id: port.state.session_id,
    agent_id: row.agent_id,
    agent_name: row.agent_name,
    parent_thread_id: row.parent_thread_id,
    status: archivedAt != null ? "archived" : "active",
    created_at: new Date(createdAt).toISOString(),
    archived_at: archivedAt != null ? new Date(archivedAt).toISOString() : null,
    updated_at: new Date(updatedTs).toISOString(),
    stats: {
      elapsed_seconds: elapsedSeconds,
      active_seconds: activeSeconds,
      time_to_first_run_seconds: timeToFirstRunSeconds,
    },
    usage,
  };
}

/** Idempotently seed the primary thread (`sthr_primary`) once `/init` provides `agent_id`. */
export function ensureSessionDoPrimaryThread(port: SessionDoStoragePort): void {
  const agentId = port.state.agent_id;
  if (!agentId) return;
  port.sql.exec(
    `INSERT OR IGNORE INTO threads (id, agent_id, agent_name, parent_thread_id, created_at)
       VALUES ('sthr_primary', ?, ?, NULL, ?)`,
    agentId,
    port.state.agent_snapshot?.name ?? null,
    Date.now(),
  );
}
