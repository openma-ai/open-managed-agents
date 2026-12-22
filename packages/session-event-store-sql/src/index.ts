import {customInvocationCancellationStatements} from './custom-invocation-cancellation';
import { decodeSessionEventDocument, encodeSessionEventDocument } from '@open-managed-agents/session-runtime-contract/history';
import type { SqlClient } from "@open-managed-agents/sql-client";
import type {
  SentSessionEvent,
  SessionEventView,
} from "@open-managed-agents/domain/sessions";
import type {
  AppendSessionEvents,
  AppendSessionEventsResult,
  ListPersistedSessionEvents,
  ListPersistedSessionThreadEvents,
  MarkSessionEventsProcessed,
  SessionEventProcessingStore,
  SessionEventStore,
} from "@open-managed-agents/session-event-store";
import { rememberSessionEventSortTime } from "@open-managed-agents/session-event-store";
import {
  sessionExecutionEventBatches,
} from "@open-managed-agents/session-runtime-contract/coordination";

interface SessionEventRow {
  document: string;
  processed_at: number | string;
}

function decodeRow(row: SessionEventRow): SessionEventView {
  const event = decodeSessionEventDocument(row.document).event;
  return rememberSessionEventSortTime(
    event,
    new Date(Number(row.processed_at)).toISOString(),
  );
}

interface SessionRevisionRow {
  revision: number;
}

function timestamp(value: string): number {
  const milliseconds = Date.parse(value);
  if (Number.isNaN(milliseconds)) {
    throw new Error(`Invalid session event timestamp: ${value}`);
  }
  return milliseconds;
}

/**
 * Storage ordering time. Queued inputs have no processing time yet; they are
 * positioned at acceptance (the next Session `updatedAt`) until the runtime
 * stamps them, at which point `markProcessed` moves them to processing time.
 */
function sortTime(event: SentSessionEvent, acceptedAt: string): string {
  return event.processedAt ?? acceptedAt;
}

function relatedThreadId(event: SentSessionEvent): string | null {
  return "sessionThreadId" in event && event.sessionThreadId != null
    ? event.sessionThreadId
    : null;
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize);
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, child]) => [key, normalize(child)]),
    );
  }
  return value;
}

function stableJson(value: unknown): string {
  return JSON.stringify(normalize(value));
}

export interface SqlSessionEventStoreOptions {
  dialect?: 'sqlite'|'postgres'|'mysql';
  /** Atomically append accepted events and their Node execution outbox row. */
  executionOutbox?: boolean | ((scope: { workspaceId: string; environmentId: string; session: AppendSessionEvents["nextSession"] }) => Promise<boolean>);
  executionPolicy?: {
    maxAttempts: number;
    timeoutMs: number;
  };
  /** Optional post-commit hook (e.g. incremental fold into `SqlSessionProjectionStore`). */
  onEventsAppended?: (committed: {
    workspaceId: string;
    sessionId: string;
    events: ReadonlyArray<{ seq: number; event: SentSessionEvent; processedAtMs: number }>;
  }) => Promise<void> | void;
}

export class SqlSessionEventStore
  implements SessionEventStore, SessionEventProcessingStore
{
  private eventSeqColumnPromise: Promise<boolean> | null = null;

  constructor(
    private readonly client: SqlClient,
    private readonly options: SqlSessionEventStoreOptions = {},
  ) {}

  private hasEventSeqColumn(): Promise<boolean> {
    if (!this.eventSeqColumnPromise) {
      this.eventSeqColumnPromise = (async () => {
        try {
          await this.client
            .prepare("SELECT event_seq FROM managed_session_events LIMIT 0")
            .all();
          return true;
        } catch {
          return false;
        }
      })();
    }
    return this.eventSeqColumnPromise;
  }

  private async nextBaseEventSeq(workspaceId: string, sessionId: string): Promise<number> {
    const row = await this.client
      .prepare(
        `SELECT COALESCE(MAX(event_seq), COUNT(*)) AS base_seq
         FROM managed_session_events
         WHERE workspace_id = ? AND session_id = ?`,
      )
      .bind(workspaceId, sessionId)
      .first<{ base_seq: number | string | null }>();
    const parsed = Number(row?.base_seq ?? 0);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
  }

  private async notifyAppended(
    workspaceId: string,
    sessionId: string,
    baseSeq: number,
    events: readonly SentSessionEvent[],
    acceptedAt: string,
  ): Promise<void> {
    if (!this.options.onEventsAppended || events.length === 0) return;
    await this.options.onEventsAppended({
      workspaceId,
      sessionId,
      events: events.map((event, index) => ({
        seq: baseSeq + index + 1,
        event,
        processedAtMs: timestamp(sortTime(event, acceptedAt)),
      })),
    });
  }

  async append(input: AppendSessionEvents): Promise<AppendSessionEventsResult> {
    if (input.nextSession.id !== input.sessionId) {
      throw new Error("Next Session ID does not match the event target");
    }
    const executionOutbox = typeof this.options.executionOutbox === "function"
      ? await this.options.executionOutbox({ workspaceId: input.workspaceId, environmentId: input.nextSession.environmentId, session: input.nextSession })
      : this.options.executionOutbox;
    if (executionOutbox === true && (input.events.length > 0 || (input.executionEvents?.length ?? 0) > 0)) {
      return this.appendWithExecutionOutbox(input);
    }
    // One acceptance transaction/revision is the batch boundary. Keep source
    // dispatch IDs distinct; Work consumes the declared message group under its
    // first input root atomically, without a second outbox/ledger.
    const messageGroups = sessionExecutionEventBatches(input.events)
      .filter(batch => batch.events.length > 1 && batch.events.every(event => event.type === "user.message"));
    const workDocument = (event: SentSessionEvent, index: number) => {
      const document = JSON.parse(encodeSessionEventDocument(event, {revision:input.expectedRevision+1,index}));
      const batch = messageGroups.find(batch => batch.events.some(member => member.id === event.id));
      if (batch) document.source_position.input_batch = {rootId:batch.id,ids:batch.events.map(member=>member.id)};
      return JSON.stringify(document);
    };
    const assignEventSeq = input.events.length > 0 && await this.hasEventSeqColumn();
    const baseSeq = assignEventSeq
      ? await this.nextBaseEventSeq(input.workspaceId, input.sessionId)
      : 0;
    const eventStatements = input.events.map((event, index) =>
      assignEventSeq
        ? this.client
            .prepare(
              `INSERT INTO managed_session_events
                (workspace_id, session_id, thread_id, id, type, document, processed_at, event_seq)
               SELECT ?, ?, ?, ?, ?, ?, ?, ?
                WHERE EXISTS (
                  SELECT 1 FROM managed_sessions
                   WHERE workspace_id = ? AND id = ? AND revision = ?
                )
               ON CONFLICT (workspace_id, session_id, id) DO NOTHING`,
            )
            .bind(
              input.workspaceId,
              input.sessionId,
              relatedThreadId(event),
              event.id,
              event.type,
              workDocument(event, index),
              timestamp(sortTime(event, input.nextSession.updatedAt)),
              baseSeq + index + 1,
              input.workspaceId,
              input.sessionId,
              input.expectedRevision,
            )
        : this.client
            .prepare(
              `INSERT INTO managed_session_events
                (workspace_id, session_id, thread_id, id, type, document, processed_at)
               SELECT ?, ?, ?, ?, ?, ?, ?
                WHERE EXISTS (
                  SELECT 1 FROM managed_sessions
                   WHERE workspace_id = ? AND id = ? AND revision = ?
                )
               ON CONFLICT (workspace_id, session_id, id) DO NOTHING`,
            )
            .bind(
              input.workspaceId,
              input.sessionId,
              relatedThreadId(event),
              event.id,
              event.type,
              workDocument(event, index),
              timestamp(sortTime(event, input.nextSession.updatedAt)),
              input.workspaceId,
              input.sessionId,
              input.expectedRevision,
            ),
    );
    const update = this.client
      .prepare(
        `UPDATE managed_sessions
            SET document = ?, revision = revision + 1, status = ?, updated_at = ?
          WHERE workspace_id = ? AND id = ? AND revision = ?`,
      )
      .bind(
        JSON.stringify(input.nextSession),
        input.nextSession.status,
        timestamp(input.nextSession.updatedAt),
        input.workspaceId,
        input.sessionId,
        input.expectedRevision,
      );
    // Lock before inserting: concurrent PostgreSQL appends must not share one
    // successful source revision or leak events from a losing CAS.
    const revisionGuard = this.client.prepare(
      `UPDATE managed_sessions SET revision = revision
        WHERE workspace_id = ? AND id = ? AND revision = ?`,
    ).bind(input.workspaceId, input.sessionId, input.expectedRevision);
    const results = await this.client.batch([revisionGuard, ...eventStatements, ...await this.replacements(input), ...await customInvocationCancellationStatements(this.client,input,this.options.dialect??'sqlite'), update]);
    const updateResult = results[results.length - 1];
    if (updateResult === undefined) {
      throw new Error("Session event append returned no Session update result");
    }
    if (updateResult.meta.changes === 0) {
      const current = await this.client
        .prepare(
          `SELECT revision FROM managed_sessions
            WHERE workspace_id = ? AND id = ?`,
        )
        .bind(input.workspaceId, input.sessionId)
        .first<SessionRevisionRow>();
      return current === null
        ? { type: "not_found" }
        : {
            type: "revision_conflict",
            actualRevision: Number(current.revision),
          };
    }
    if (updateResult.meta.changes !== 1) {
      throw new Error(
        `Session event append updated ${updateResult.meta.changes} Session rows`,
      );
    }
    if (assignEventSeq) {
      await this.notifyAppended(
        input.workspaceId,
        input.sessionId,
        baseSeq,
        input.events,
        input.nextSession.updatedAt,
      );
    }
    return {
      type: "appended",
      events: structuredClone(input.events),
      session: structuredClone(input.nextSession),
    };
  }

  private async replacements(input: AppendSessionEvents) {
    const statements = [];
    for (const event of input.replaceEvents ?? []) {
      const row = await this.client.prepare('SELECT document FROM managed_session_events WHERE workspace_id = ? AND session_id = ? AND id = ?')
        .bind(input.workspaceId, input.sessionId, event.id).first<{ document: string }>();
      if (!row) throw new Error("Deferred canonical input disappeared");
      const old = decodeSessionEventDocument(row.document);
      if (!old.position) throw new Error("Deferred canonical input has no source position");
      statements.push(this.client.prepare(
        'UPDATE managed_session_events SET document = ? WHERE workspace_id = ? AND session_id = ? AND id = ? AND EXISTS (SELECT 1 FROM managed_sessions WHERE workspace_id = ? AND id = ? AND revision = ?)',
      ).bind(encodeSessionEventDocument(event, old.position, old.executionId ?? input.executionEvents?.[0]?.id, old.consumedByExecutionId), input.workspaceId, input.sessionId, event.id, input.workspaceId, input.sessionId, input.expectedRevision));
    }
    return statements;
  }

  private async appendWithExecutionOutbox(
    input: AppendSessionEvents,
  ): Promise<AppendSessionEventsResult> {
    const executionBatches = sessionExecutionEventBatches(input.executionEvents ?? input.events);
    const controlTimestamp = sortTime(input.events[0]!, input.nextSession.updatedAt);
    const policy = this.options.executionPolicy ?? {
      maxAttempts: 10,
      timeoutMs: 60 * 60 * 1_000,
    };
    const interruptLanes = new Set<string | null>();
    for (const event of input.events) {
      if (event.type === "user.interrupt") {
        interruptLanes.add(event.sessionThreadId ?? null);
      }
    }
    if (interruptLanes.has(null)) {
      interruptLanes.clear();
      interruptLanes.add(null);
    }
    // Serialize acceptance on the canonical Session row. PostgreSQL
    // re-evaluates the predicate after a concurrent UPDATE releases its row
    // lock, while SQLite serializes the write transaction. Every following
    // insert/update is gated by the still-current expected revision, so a
    // losing transaction cannot leak an Event, interrupt, or execution row.
    // The final UPDATE advances the revision after all side effects have been
    // staged in the same atomic batch.
    const revisionGuard = this.client.prepare(
      `UPDATE managed_sessions
          SET revision = revision
        WHERE workspace_id = ? AND id = ? AND revision = ?`,
    ).bind(
      input.workspaceId,
      input.sessionId,
      input.expectedRevision,
    );
    const update = this.client.prepare(
      `UPDATE managed_sessions
          SET document = ?, revision = revision + 1, status = ?, updated_at = ?
        WHERE workspace_id = ? AND id = ? AND revision = ?`,
    ).bind(
      JSON.stringify(input.nextSession),
      input.nextSession.status,
      timestamp(input.nextSession.updatedAt),
      input.workspaceId,
      input.sessionId,
      input.expectedRevision,
    );
    const assignEventSeq = input.events.length > 0 && await this.hasEventSeqColumn();
    const baseSeq = assignEventSeq
      ? await this.nextBaseEventSeq(input.workspaceId, input.sessionId)
      : 0;
    const eventStatements = input.events.map((event, index) =>
      assignEventSeq
        ? this.client.prepare(
            `INSERT INTO managed_session_events
              (workspace_id, session_id, thread_id, id, type, document, processed_at, event_seq)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?
              WHERE EXISTS (
                SELECT 1 FROM managed_sessions
                 WHERE workspace_id = ? AND id = ? AND revision = ?
              )
             ON CONFLICT (workspace_id, session_id, id) DO NOTHING`,
          ).bind(
            input.workspaceId,
            input.sessionId,
            relatedThreadId(event),
            event.id,
            event.type,
            encodeSessionEventDocument(event, { revision: input.expectedRevision + 1, index }, executionBatches.find(batch => batch.events.some(input => input.id === event.id))?.id),
            timestamp(sortTime(event, input.nextSession.updatedAt)),
            baseSeq + index + 1,
            input.workspaceId,
            input.sessionId,
            input.expectedRevision,
          )
        : this.client.prepare(
            `INSERT INTO managed_session_events
              (workspace_id, session_id, thread_id, id, type, document, processed_at)
             SELECT ?, ?, ?, ?, ?, ?, ?
              WHERE EXISTS (
                SELECT 1 FROM managed_sessions
                 WHERE workspace_id = ? AND id = ? AND revision = ?
              )
             ON CONFLICT (workspace_id, session_id, id) DO NOTHING`,
          ).bind(
            input.workspaceId,
            input.sessionId,
            relatedThreadId(event),
            event.id,
            event.type,
            encodeSessionEventDocument(event, { revision: input.expectedRevision + 1, index }, executionBatches.find(batch => batch.events.some(input => input.id === event.id))?.id),
            timestamp(sortTime(event, input.nextSession.updatedAt)),
            input.workspaceId,
            input.sessionId,
            input.expectedRevision,
          ),
    );
    const outbox = executionBatches.map((batch) => {
      const admittedAt = sortTime(
        batch.events.find((event) => event.type !== "system.message")!,
        input.nextSession.updatedAt,
      );
      const admittedAtMs = timestamp(admittedAt);
      const deadlineAtMs = admittedAtMs + policy.timeoutMs;
      const eventsJson = stableJson(batch.events);
      return this.client.prepare(
          `INSERT INTO managed_session_executions (
            workspace_id, session_id, lane_id, id, admitted_at_ms, events_json,
            events_fingerprint, state, generation, attempt_count, max_attempts,
            deadline_at_ms, revision
          )
          SELECT ?, ?, ?, ?, ?, ?, ?, 'queued', 0, 0, ?, ?, 1
           WHERE EXISTS (
             SELECT 1 FROM managed_sessions
              WHERE workspace_id = ? AND id = ? AND revision = ?
           )
          ON CONFLICT (workspace_id, id) DO NOTHING`,
        ).bind(
          input.workspaceId,
          input.sessionId,
          batch.laneId,
          batch.id,
          admittedAtMs,
          eventsJson,
          eventsJson,
          policy.maxAttempts,
          deadlineAtMs,
          input.workspaceId,
          input.sessionId,
          input.expectedRevision,
        );
    });
    const interrupt = [...interruptLanes].flatMap((laneId) => [
          // Queued executions survive an interrupt; only the running execution
          // is signalled/cancelled.
          this.client.prepare(
            `UPDATE managed_session_executions
                SET state = 'cancelled', settled_at_ms = ?,
                    interrupt_requested_at_ms = COALESCE(interrupt_requested_at_ms, ?),
                    failure = 'interrupted after owner lease expired',
                    sandbox_token_hashes = NULL,
                    sealed_egress_ca = NULL,
                    revision = revision + 1
              WHERE workspace_id = ? AND session_id = ? AND state = 'running'
                AND lease_expires_at_ms <= ?
                AND (? = 1 OR lane_id = ?)
                AND EXISTS (
                  SELECT 1 FROM managed_sessions
                   WHERE workspace_id = ? AND id = ? AND revision = ?
                )`,
          ).bind(
            timestamp(controlTimestamp),
            timestamp(controlTimestamp),
            input.workspaceId,
            input.sessionId,
            timestamp(controlTimestamp),
            laneId === null ? 1 : 0,
            laneId,
            input.workspaceId,
            input.sessionId,
            input.expectedRevision,
          ),
          this.client.prepare(
          `UPDATE managed_session_executions
              SET interrupt_requested_at_ms = COALESCE(interrupt_requested_at_ms, ?),
                  revision = revision + 1
            WHERE workspace_id = ? AND session_id = ? AND state = 'running'
              AND lease_expires_at_ms > ?
              AND (? = 1 OR lane_id = ?)
              AND EXISTS (
                SELECT 1 FROM managed_sessions
                 WHERE workspace_id = ? AND id = ? AND revision = ?
              )`,
        ).bind(
          timestamp(controlTimestamp),
          input.workspaceId,
          input.sessionId,
          timestamp(controlTimestamp),
          laneId === null ? 1 : 0,
          laneId,
          input.workspaceId,
          input.sessionId,
          input.expectedRevision,
          ),
        ]);
    const results = await this.client.batch([
      revisionGuard,
      ...eventStatements,
      ...await this.replacements(input),
      ...await customInvocationCancellationStatements(this.client,input,this.options.dialect??'sqlite'),
      ...interrupt,
      ...outbox,
      update,
    ]);
    const updateResult = results[results.length - 1];
    if (updateResult === undefined) {
      throw new Error("Session event outbox append returned no Session update result");
    }
    if (updateResult.meta.changes === 0) {
      const current = await this.client.prepare(
        `SELECT revision FROM managed_sessions
          WHERE workspace_id = ? AND id = ?`,
      ).bind(input.workspaceId, input.sessionId).first<SessionRevisionRow>();
      return current === null
        ? { type: "not_found" }
        : { type: "revision_conflict", actualRevision: Number(current.revision) };
    }
    if (updateResult.meta.changes !== 1) {
      throw new Error(
        `Session event outbox append updated ${updateResult.meta.changes} Session rows`,
      );
    }
    if (assignEventSeq) {
      await this.notifyAppended(
        input.workspaceId,
        input.sessionId,
        baseSeq,
        input.events,
        input.nextSession.updatedAt,
      );
    }
    return {
      type: "appended",
      events: structuredClone(input.events),
      session: structuredClone(input.nextSession),
    };
  }

  async markProcessed(
    input: MarkSessionEventsProcessed,
  ): Promise<SessionEventView[]> {
    const processedAtMs = timestamp(input.processedAt);
    const out: SessionEventView[] = [];
    for (const eventId of new Set(input.eventIds)) {
      const row = await this.client.prepare(
        `SELECT document, processed_at FROM managed_session_events
          WHERE workspace_id = ? AND session_id = ? AND id = ?`,
      ).bind(input.workspaceId, input.sessionId, eventId).first<SessionEventRow>();
      if (row === null) {
        const prefix = `bootstrap_${input.sessionId}:`;
        if (!eventId.startsWith(prefix)) continue;
        const sequence = Number(eventId.slice(prefix.length));
        if (!Number.isSafeInteger(sequence) || sequence < 0) continue;
        const initial = await this.client.prepare(`SELECT document FROM managed_session_initial_events
          WHERE workspace_id = ? AND session_id = ? AND sequence = ?`)
          .bind(input.workspaceId, input.sessionId, sequence).first<{ document: string }>();
        if (!initial) continue;
        const decoded = decodeSessionEventDocument(initial.document);
        if (!decoded.position || decoded.consumedByExecutionId) continue;
        const event = { ...decoded.event, id: eventId, processedAt: input.processedAt } as SessionEventView;
        const document = encodeSessionEventDocument(event, decoded.position, decoded.executionId, input.consumedByExecutionId);
        const updated = await this.client.prepare(`UPDATE managed_session_initial_events SET document = ?
          WHERE workspace_id = ? AND session_id = ? AND sequence = ? AND document = ?`)
          .bind(document, input.workspaceId, input.sessionId, sequence, initial.document).run();
        if (updated.meta.changes === 1) out.push(event);
        continue;
      }
      const decoded = decodeSessionEventDocument(row.document);
      if (decoded.consumedByExecutionId !== undefined || (decoded.event.processedAt != null && input.consumedByExecutionId === undefined)) {
        out.push(decodeRow(row));
        continue;
      }
      const event = { ...decoded.event, processedAt: decoded.event.processedAt ?? input.processedAt } as SessionEventView;
      const document = decoded.position === undefined
        ? JSON.stringify(event)
        : encodeSessionEventDocument(event, decoded.position, decoded.executionId, input.consumedByExecutionId);
      // Compare-and-set on the queued document so concurrent stampers keep
      // the first processing time.
      const result = await this.client.prepare(
        `UPDATE managed_session_events SET document = ?, processed_at = ?
          WHERE workspace_id = ? AND session_id = ? AND id = ? AND document = ?`,
      ).bind(
        document,
        processedAtMs,
        input.workspaceId,
        input.sessionId,
        eventId,
        row.document,
      ).run();
      if (result.meta.changes === 1) {
        out.push(rememberSessionEventSortTime(event, input.processedAt));
        continue;
      }
      const current = await this.client.prepare(
        `SELECT document, processed_at FROM managed_session_events
          WHERE workspace_id = ? AND session_id = ? AND id = ?`,
      ).bind(input.workspaceId, input.sessionId, eventId).first<SessionEventRow>();
      if (current !== null) out.push(decodeRow(current));
    }
    return out;
  }

  async list(input: ListPersistedSessionEvents): Promise<SessionEventView[]> {
    if (!Number.isInteger(input.limit) || input.limit < 1) {
      throw new Error("Session event list limit must be a positive integer");
    }
    if (input.types !== undefined && input.types.length === 0) return [];
    if (input.eventIds?.length === 0) return [];
    const conditions = ["workspace_id = ?", "session_id = ?"];
    const parameters: Array<string | number> = [
      input.workspaceId,
      input.sessionId,
    ];
    if (input.createdAfter !== undefined) {
      conditions.push("processed_at > ?");
      parameters.push(timestamp(input.createdAfter));
    }
    if (input.createdAtOrAfter !== undefined) {
      conditions.push("processed_at >= ?");
      parameters.push(timestamp(input.createdAtOrAfter));
    }
    if (input.createdBefore !== undefined) {
      conditions.push("processed_at < ?");
      parameters.push(timestamp(input.createdBefore));
    }
    if (input.createdAtOrBefore !== undefined) {
      conditions.push("processed_at <= ?");
      parameters.push(timestamp(input.createdAtOrBefore));
    }
    if (input.types !== undefined) {
      conditions.push(`type IN (${input.types.map(() => "?").join(", ")})`);
      parameters.push(...input.types);
    }
    if (input.eventIds !== undefined) {
      conditions.push(`id IN (${input.eventIds.map(() => "?").join(", ")})`);
      parameters.push(...input.eventIds);
    }
    if (input.position !== undefined) {
      const operator = input.order === "asc" ? ">" : "<";
      const positionTime = timestamp(input.position.processedAt);
      conditions.push(
        `(processed_at ${operator} ? OR (processed_at = ? AND id ${operator} ?))`,
      );
      parameters.push(
        positionTime,
        positionTime,
        input.position.eventId,
      );
    }
    const direction = input.order === "asc" ? "ASC" : "DESC";
    parameters.push(input.limit);
    const rows = await this.client
      .prepare(
        `SELECT document, processed_at
           FROM managed_session_events
          WHERE ${conditions.join(" AND ")}
          ORDER BY processed_at ${direction}, id ${direction}
          LIMIT ?`,
      )
      .bind(...parameters)
      .all<SessionEventRow>();
    return (rows.results ?? []).map(decodeRow);
  }

  async listThread(
    input: ListPersistedSessionThreadEvents,
  ): Promise<SessionEventView[]> {
    if (!Number.isInteger(input.limit) || input.limit < 1) {
      throw new Error(
        "Session Thread event list limit must be a positive integer",
      );
    }
    const conditions = [
      "workspace_id = ?",
      "session_id = ?",
      "thread_id = ?",
    ];
    const parameters: Array<string | number> = [
      input.workspaceId,
      input.sessionId,
      input.threadId,
    ];
    if (input.position !== undefined) {
      const positionTime = timestamp(input.position.processedAt);
      conditions.push(
        "(processed_at > ? OR (processed_at = ? AND id > ?))",
      );
      parameters.push(
        positionTime,
        positionTime,
        input.position.eventId,
      );
    }
    parameters.push(input.limit);
    const rows = await this.client
      .prepare(
        `SELECT document, processed_at
           FROM managed_session_events
          WHERE ${conditions.join(" AND ")}
          ORDER BY processed_at ASC, id ASC
          LIMIT ?`,
      )
      .bind(...parameters)
      .all<SessionEventRow>();
    return (rows.results ?? []).map(decodeRow);
  }
}
