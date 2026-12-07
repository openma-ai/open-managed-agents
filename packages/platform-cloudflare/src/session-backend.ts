/**
 * Dual-backend Cloudflare Session Runtime Port Adapter (`do` vs `stateless`).
 *
 * Exposes the exact 5-port runtime interface (`CfSessionRuntimeBackend`) required by
 * `apps/main`'s `SqlManagedSessionsComposition` and `EnvironmentAwareSession*Router`
 * so `apps/main` and conformance tests can switch seamlessly between:
 *   1. `mode: "do"` — Durable Object sharded SQLite + Hibernated internal WS (`CfManagedSessionRuntimeAdapter`)
 *   2. `mode: "stateless"` — Single-DB code-owned `StatelessSessionRuntimeAdapter` + `SqlSessionProjectionStore`
 *      + `SqlMergedSessionEventStream` (`UNLOGGED TABLE` ephemeral Pub/Sub + pure SSE)
 */

import {
  SqlEphemeralDeltaStore,
  SqlMergedSessionEventStream,
  SqlSessionProjectionStore,
  type SqlSessionProjectionDialect,
} from "@open-managed-agents/managed-agents-adapters-sql";
import type {
  SessionEventStreamPort,
  SessionEventView,
  SessionThreadEventStreamPort,
  SessionThreadLifecycleCommandPort,
} from "@open-managed-agents/managed-agents-application";
import type { SessionEventDispatchPort } from "@open-managed-agents/session-runtime-contract/dispatch";
import type { EphemeralDeltaStorePort } from "@open-managed-agents/session-runtime-contract/ephemeral-delta";
import { encodeSessionEventDocument } from "@open-managed-agents/session-runtime-contract/history";
import type {
  SessionLifecycleCommandPort,
  StartSessionExecution,
  StopSessionExecution,
} from "@open-managed-agents/session-runtime-contract/lifecycle";
import type {
  EventProjectionStorePort,
  SessionProjectionState,
} from "@open-managed-agents/session-runtime-contract/projection";
import {
  StatelessSessionRuntimeAdapter,
  type StatelessSessionWakeHint,
} from "@open-managed-agents/session-runtime-contract/stateless-session-runtime";
import type { SqlClient } from "@open-managed-agents/sql-client";

export type CfSessionRuntimeBackend =
  & SessionLifecycleCommandPort
  & SessionEventDispatchPort
  & SessionThreadLifecycleCommandPort
  & SessionEventStreamPort
  & SessionThreadEventStreamPort;

export type CreateCfSessionRuntimeBackendOptions =
  | {
      readonly mode: "do";
      readonly doRuntime: CfSessionRuntimeBackend;
    }
  | {
      readonly mode: "stateless";
      /** Single authoritative SQL handle holding sessions, event log, projections, and ephemeral deltas. */
      readonly sql: SqlClient;
      readonly dialect: SqlSessionProjectionDialect;
      readonly projectionStore?: EventProjectionStorePort;
      readonly ephemeralDeltas?: EphemeralDeltaStorePort;
      readonly foldOnAccept?: boolean;
      readonly pollIntervalMs?: number;
      readonly stopOnIdle?: boolean;
      readonly streamSignal?: AbortSignal;
      readonly onRetainStream?: () => () => void;
      readonly onStreamClose?: () => Promise<void> | void;
      readonly sleep?: (milliseconds: number) => Promise<void>;
      readonly onWake?: (hint: StatelessSessionWakeHint) => Promise<void> | void;
      readonly onSessionStopped?: (input: StopSessionExecution) => Promise<void> | void;
      readonly nowMs?: () => number;
    };

function parseTimestampOrFallback(raw: string | null | undefined, fallbackMs: number): number {
  if (typeof raw === "string" && raw.length > 0) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

function createCanonicalEventWriters(
  sql: SqlClient,
  dialect: SqlSessionProjectionDialect,
  nowMs: () => number,
) {
  let hasEventSeqPromise: Promise<boolean> | null = null;
  const hasEventSeqColumn = (): Promise<boolean> => {
    if (!hasEventSeqPromise) {
      hasEventSeqPromise = (async () => {
        try {
          await sql.prepare("SELECT event_seq FROM managed_session_events LIMIT 0").all();
          return true;
        } catch {
          return false;
        }
      })();
    }
    return hasEventSeqPromise;
  };

  const nextBaseEventSeq = async (workspaceId: string, sessionId: string): Promise<number> => {
    const row = await sql
      .prepare(
        `SELECT COALESCE(MAX(event_seq), COUNT(*)) AS base_seq
         FROM managed_session_events
         WHERE workspace_id = ? AND session_id = ?`,
      )
      .bind(workspaceId, sessionId)
      .first<{ base_seq: number | string | null }>();
    const parsed = Number(row?.base_seq ?? 0);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  };

  const insertCanonicalEvent = async (input: {
    workspaceId: string;
    sessionId: string;
    threadId: string | null;
    eventId: string;
    type: string;
    document: string;
    processedAtMs: number;
    eventSeq: number | null;
  }): Promise<void> => {
    const withSeq = input.eventSeq !== null;
    const insertSql =
      dialect === "mysql"
        ? withSeq
          ? `INSERT IGNORE INTO managed_session_events
              (workspace_id, session_id, thread_id, id, type, document, processed_at, event_seq)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
          : `INSERT IGNORE INTO managed_session_events
              (workspace_id, session_id, thread_id, id, type, document, processed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
        : withSeq
          ? `INSERT INTO managed_session_events
              (workspace_id, session_id, thread_id, id, type, document, processed_at, event_seq)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (workspace_id, session_id, id) DO NOTHING`
          : `INSERT INTO managed_session_events
              (workspace_id, session_id, thread_id, id, type, document, processed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT (workspace_id, session_id, id) DO NOTHING`;

    const params: unknown[] = [
      input.workspaceId,
      input.sessionId,
      input.threadId,
      input.eventId,
      input.type,
      input.document,
      input.processedAtMs,
      ...(withSeq ? [input.eventSeq] : []),
    ];
    await sql.prepare(insertSql).bind(...params).run();
  };

  const appendCanonicalBootstrapEvents = async (input: StartSessionExecution): Promise<void> => {
    if (input.initialEvents.length === 0) return;
    const withSeq = await hasEventSeqColumn();
    let seqCursor = withSeq
      ? await nextBaseEventSeq(input.workspaceId, input.sessionId)
      : 0;
    for (let index = 0; index < input.initialEvents.length; index += 1) {
      const event = input.initialEvents[index]!;
      const eventId =
        "id" in event && typeof event.id === "string" && event.id.length > 0
          ? event.id
          : `bootstrap_${input.sessionId}:${index}`;
      const existing = await sql
        .prepare(
          `SELECT 1 AS present FROM managed_session_events
           WHERE workspace_id = ? AND session_id = ? AND id = ?`,
        )
        .bind(input.workspaceId, input.sessionId, eventId)
        .first<{ present: number }>();
      if (existing !== null) continue;

      const processedAt =
        "processedAt" in event && typeof event.processedAt === "string" && event.processedAt.length > 0
          ? event.processedAt
          : input.session.createdAt;
      const processedAtMs = parseTimestampOrFallback(processedAt, nowMs());
      const threadId =
        "sessionThreadId" in event && typeof event.sessionThreadId === "string"
          ? event.sessionThreadId
          : null;
      const canonical = {
        ...event,
        id: eventId,
        processedAt,
      } as unknown as SessionEventView;
      const document = encodeSessionEventDocument(canonical, { revision: 1, index });
      seqCursor += 1;
      await insertCanonicalEvent({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        threadId,
        eventId,
        type: event.type,
        document,
        processedAtMs,
        eventSeq: withSeq ? seqCursor : null,
      });
    }
  };

  const appendCanonicalTerminalEvent = async (input: {
    workspaceId: string;
    sessionId: string;
    threadId: string;
    type: "session.status_terminated" | "session.thread_status_terminated";
    processedAtMs: number;
  }): Promise<void> => {
    const dbThreadId = input.type === "session.status_terminated" ? null : input.threadId;
    const existing = await sql
      .prepare(
        dbThreadId === null
          ? `SELECT 1 AS present FROM managed_session_events
             WHERE workspace_id = ? AND session_id = ? AND type = ? AND thread_id IS NULL
             LIMIT 1`
          : `SELECT 1 AS present FROM managed_session_events
             WHERE workspace_id = ? AND session_id = ? AND type = ? AND thread_id = ?
             LIMIT 1`,
      )
      .bind(
        input.workspaceId,
        input.sessionId,
        input.type,
        ...(dbThreadId === null ? [] : [dbThreadId]),
      )
      .first<{ present: number }>();
    if (existing !== null) return;

    const withSeq = await hasEventSeqColumn();
    const nextSeq = withSeq
      ? (await nextBaseEventSeq(input.workspaceId, input.sessionId)) + 1
      : null;
    const sessRow = await sql
      .prepare(
        `SELECT COALESCE(MAX(revision), 1) AS revision FROM managed_sessions
         WHERE workspace_id = ? AND id = ?`,
      )
      .bind(input.workspaceId, input.sessionId)
      .first<{ revision: number | string | null }>();
    const revision = Math.max(1, Number(sessRow?.revision ?? 1) || 1);
    const processedAt = new Date(input.processedAtMs).toISOString();
    const eventId =
      dbThreadId === null
        ? `term_${input.sessionId}`
        : `term_${input.sessionId}:${dbThreadId}`;
    const event: SessionEventView =
      input.type === "session.status_terminated"
        ? { id: eventId, type: "session.status_terminated", processedAt }
        : {
            id: eventId,
            type: "session.thread_status_terminated",
            agentName: "subagent",
            sessionThreadId: input.threadId,
            processedAt,
          };
    const document = encodeSessionEventDocument(event, { revision, index: 0 });
    await insertCanonicalEvent({
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      threadId: dbThreadId,
      eventId,
      type: input.type,
      document,
      processedAtMs: input.processedAtMs,
      eventSeq: nextSeq,
    });
  };

  return { appendCanonicalBootstrapEvents, appendCanonicalTerminalEvent };
}

/**
 * Construct the unified 5-port Cloudflare session runtime backend for either
 * `"do"` (`SessionDO`) or `"stateless"` (Single-DB Worker + PG/SQL + `UNLOGGED` Pub/Sub SSE).
 */
export function createCfSessionRuntimeBackend(
  options: CreateCfSessionRuntimeBackendOptions,
): CfSessionRuntimeBackend {
  if (options.mode === "do") {
    return options.doRuntime;
  }
  const nowMs = options.nowMs ?? (() => Date.now());
  const projectionStore =
    options.projectionStore
    ?? new SqlSessionProjectionStore(options.sql, { dialect: options.dialect, nowMs });
  const ephemeralDeltas =
    options.ephemeralDeltas
    ?? new SqlEphemeralDeltaStore(options.sql, options.dialect);
  const eventStream = new SqlMergedSessionEventStream(options.sql, {
    ephemeralDeltas,
    pollIntervalMs: options.pollIntervalMs,
    stopOnIdle: options.stopOnIdle,
    signal: options.streamSignal,
    onRetain: options.onRetainStream,
    onClose: options.onStreamClose,
    sleep: options.sleep,
  });

  const catchUpStore = projectionStore as EventProjectionStorePort & {
    catchUpFromEventLog?: (scope: {
      workspaceId: string;
      sessionId: string;
      threadId?: string;
    }) => Promise<SessionProjectionState>;
  };
  const supportsCatchUp = typeof catchUpStore.catchUpFromEventLog === "function";
  const writers = supportsCatchUp
    ? createCanonicalEventWriters(options.sql, options.dialect, nowMs)
    : undefined;

  return new StatelessSessionRuntimeAdapter({
    projectionStore,
    eventStream,
    foldOnAccept: options.foldOnAccept ?? !supportsCatchUp,
    ...(supportsCatchUp
      ? {
          syncProjection: (scope) => catchUpStore.catchUpFromEventLog!(scope),
          appendCanonicalBootstrapEvents: writers!.appendCanonicalBootstrapEvents,
          appendCanonicalTerminalEvent: writers!.appendCanonicalTerminalEvent,
        }
      : {}),
    onWake: options.onWake,
    onSessionStopped: options.onSessionStopped,
    nowMs,
  });
}
