/**
 * Pure-SSE SQL-backed live stream merging committed `managed_session_events`
 * with ephemeral streaming chunks from `EphemeralDeltaStorePort` (PG `UNLOGGED TABLE`
 * / MySQL / SQLite).
 *
 * Works identically across Cloudflare Stateless Workers, Vercel Serverless, and
 * multi-replica Node without requiring internal WebSockets or PG `LISTEN/NOTIFY`.
 */

import type {
  SessionEventStreamPort,
  SessionThreadEventStreamPort,
  StreamSessionEvent,
  SubscribeSessionEvents,
  SubscribeSessionThreadEvents,
} from "@open-managed-agents/managed-agents-application";
import {
  decodeTransientDeltaFrames,
  streamEventBlockId,
  type EphemeralDeltaStorePort,
} from "@open-managed-agents/session-runtime-contract/ephemeral-delta";
import { decodeSessionEventDocument } from "@open-managed-agents/session-runtime-contract/history";
import type { SqlClient } from "@open-managed-agents/sql-client";

interface EventRow {
  id: string;
  processed_at: number | string;
  event_seq?: number | string | null;
  document: string;
}

interface CanonicalPosition {
  processedAtMs: number;
  eventId: string;
  eventSeq?: number;
}

export interface SqlMergedSessionEventStreamOptions {
  /** Optional ephemeral Pub/Sub store (`SqlEphemeralDeltaStore` / `MemoryEphemeralDeltaStore`). */
  ephemeralDeltas?: EphemeralDeltaStorePort;
  /** Poll interval in milliseconds (default: 200). */
  pollIntervalMs?: number;
  /** Maximum ephemeral delta rows fetched per poll tick (default: 100). */
  maxDeltaRowsPerPoll?: number;
  /** Close stream on `idle` as well as `terminated` / `deleted` (default: false). */
  stopOnIdle?: boolean;
  /** Optional abort signal to end the SSE loop cleanly when the caller disconnects. */
  signal?: AbortSignal;
  /** Retain a request-scoped resource (e.g. Hyperdrive SQL client) for the lifetime of this stream. */
  onRetain?: () => () => void;
  /** Hook invoked when the SSE generator closes (terminal event, signal abort, or consumer break). */
  onClose?: () => Promise<void> | void;
  /** Sleep hook for deterministic unit tests. */
  sleep?(milliseconds: number): Promise<void>;
}

function defaultSleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function sleepWithAbort(
  milliseconds: number,
  sleepFn: (milliseconds: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  if (!signal) {
    await sleepFn(milliseconds);
    return;
  }
  if (signal.aborted) return;
  if (sleepFn === defaultSleep) {
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener("abort", onAbort);
        resolve();
      }, milliseconds);
      signal.addEventListener("abort", onAbort, { once: true });
    });
    return;
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<void>((resolve) => {
    onAbort = () => resolve();
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([sleepFn(milliseconds), abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function isTerminal(
  event: StreamSessionEvent,
  thread: boolean,
  stopOnIdle: boolean,
): boolean {
  if (event.type === "event_start" || event.type === "event_delta" || event.type === "oma.queue_lifecycle") {
    return false;
  }
  if (thread) {
    return (
      event.type === "session.thread_status_terminated"
      || (stopOnIdle && event.type === "session.thread_status_idle")
    );
  }
  return (
    event.type === "session.status_terminated"
    || event.type === "session.deleted"
    || (stopOnIdle && event.type === "session.status_idle")
  );
}

class BoundedStringSet {
  private readonly items = new Set<string>();
  constructor(private readonly capacity = 2048) {}

  add(value: string): void {
    if (this.items.has(value)) return;
    this.items.add(value);
    if (this.items.size > this.capacity) {
      const oldest = this.items.values().next().value;
      if (oldest !== undefined) this.items.delete(oldest);
    }
  }

  has(value: string): boolean {
    return this.items.has(value);
  }
}

/**
 * Pure-SSE cross-process live stream merging canonical SQL events and ephemeral
 * Pub/Sub token deltas with block-id deduplication.
 */
export class SqlMergedSessionEventStream
  implements SessionEventStreamPort, SessionThreadEventStreamPort
{
  private readonly pollIntervalMs: number;
  private readonly maxDeltaRowsPerPoll: number;
  private readonly stopOnIdle: boolean;
  private readonly sleep: (milliseconds: number) => Promise<void>;
  private eventSeqColumnPromise: Promise<boolean> | null = null;

  constructor(
    private readonly client: SqlClient,
    private readonly options: SqlMergedSessionEventStreamOptions = {},
  ) {
    this.pollIntervalMs = options.pollIntervalMs ?? 200;
    if (!Number.isSafeInteger(this.pollIntervalMs) || this.pollIntervalMs < 1) {
      throw new Error("SqlMergedSessionEventStream poll interval must be a positive integer");
    }
    this.maxDeltaRowsPerPoll = Math.max(1, Math.floor(options.maxDeltaRowsPerPoll ?? 100));
    this.stopOnIdle = options.stopOnIdle ?? false;
    this.sleep = options.sleep ?? defaultSleep;
  }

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

  subscribe(
    input: SubscribeSessionEvents | SubscribeSessionThreadEvents,
  ): AsyncIterable<StreamSessionEvent> {
    const release = this.options.onRetain?.();
    const internalAc = new AbortController();
    let cleaned = false;
    let cleanupPromise: Promise<void> | undefined;
    let onAbort: (() => void) | undefined;

    const cleanupOnce = (): Promise<void> => {
      if (!cleaned) {
        cleaned = true;
        if (!internalAc.signal.aborted) {
          internalAc.abort();
        }
        if (onAbort) {
          this.options.signal?.removeEventListener("abort", onAbort);
        }
        try {
          release?.();
        } finally {
          const closing = this.options.onClose?.();
          cleanupPromise = closing ? Promise.resolve(closing) : Promise.resolve();
        }
      }
      return cleanupPromise ?? Promise.resolve();
    };

    if (this.options.signal) {
      if (this.options.signal.aborted) {
        internalAc.abort();
        void cleanupOnce();
      } else {
        onAbort = () => {
          internalAc.abort();
          void cleanupOnce();
        };
        this.options.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    const inner = this.stream(input, cleanupOnce, internalAc.signal);
    return {
      [Symbol.asyncIterator]: () => {
        const iterator = inner[Symbol.asyncIterator]();
        return {
          next: () => iterator.next(),
          return: async (value?: unknown) => {
            if (!internalAc.signal.aborted) {
              internalAc.abort();
            }
            try {
              if (iterator.return) {
                return await iterator.return(value);
              }
              return { value: undefined as never, done: true as const };
            } finally {
              await cleanupOnce();
            }
          },
          throw: async (error?: unknown) => {
            if (!internalAc.signal.aborted) {
              internalAc.abort();
            }
            try {
              if (iterator.throw) {
                return await iterator.throw(error);
              }
              throw error;
            } finally {
              await cleanupOnce();
            }
          },
        };
      },
    };
  }

  private async *stream(
    input: SubscribeSessionEvents | SubscribeSessionThreadEvents,
    cleanupOnce: () => Promise<void>,
    signal: AbortSignal,
  ): AsyncIterable<StreamSessionEvent> {
    try {
      if (signal.aborted) return;

      const threadId = "threadId" in input ? input.threadId : undefined;
      const deltaTypes = new Set(input.deltaEventTypes ?? []);
      const deltas = this.options.ephemeralDeltas;
      const committedBlockIds = new BoundedStringSet();

      let canonicalPos = await this.latestPosition(
        input.workspaceId,
        input.sessionId,
        threadId,
      );
      let deltaSeq =
        deltas && deltaTypes.size > 0
          ? await deltas.latestSeq({ workspaceId: input.workspaceId, sessionId: input.sessionId })
          : 0;

      for (;;) {
        if (signal.aborted) return;
        let emittedAny = false;

        if (deltas && deltaTypes.size > 0) {
          const deltaRows = await deltas.readAfter({
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
            afterSeq: deltaSeq,
            limit: this.maxDeltaRowsPerPoll,
            ...(threadId !== undefined ? { threadId } : {}),
          });
          for (const row of deltaRows) {
            if (signal.aborted) return;
            deltaSeq = row.seq;
            const decoded = decodeTransientDeltaFrames(row.frames, deltaTypes, threadId);
            for (const frame of decoded) {
              const blockId = streamEventBlockId(frame);
              if (blockId !== undefined && committedBlockIds.has(blockId)) {
                continue;
              }
              emittedAny = true;
              yield frame;
            }
          }
        }

        const canonicalEvents = await this.readAfter(
          input.workspaceId,
          input.sessionId,
          threadId,
          canonicalPos,
        );
        for (const item of canonicalEvents) {
          if (signal.aborted) return;
          canonicalPos = item.position;
          if (
            (item.event.type === "agent.message" || item.event.type === "agent.thinking")
            && "id" in item.event
            && typeof item.event.id === "string"
          ) {
            committedBlockIds.add(item.event.id);
          }
          emittedAny = true;
          yield item.event;
          if (isTerminal(item.event, threadId !== undefined, this.stopOnIdle)) {
            return;
          }
        }

        if (emittedAny) {
          continue;
        }

        if (await this.sessionRemoved(input.workspaceId, input.sessionId)) {
          // Drain any remaining canonical rows committed before session removal/archival.
          for (;;) {
            if (signal.aborted) return;
            const rest = await this.readAfter(
              input.workspaceId,
              input.sessionId,
              threadId,
              canonicalPos,
            );
            if (rest.length === 0) return;
            for (const item of rest) {
              if (signal.aborted) return;
              canonicalPos = item.position;
              yield item.event;
              if (isTerminal(item.event, threadId !== undefined, this.stopOnIdle)) {
                return;
              }
            }
          }
        }

        await sleepWithAbort(this.pollIntervalMs, this.sleep, signal);
      }
    } finally {
      await cleanupOnce();
    }
  }

  private async sessionRemoved(workspaceId: string, sessionId: string): Promise<boolean> {
    const row = await this.client
      .prepare(
        `SELECT archived_at FROM managed_sessions
         WHERE workspace_id = ? AND id = ?`,
      )
      .bind(workspaceId, sessionId)
      .first<{ archived_at: number | null }>();
    return row === null || row.archived_at !== null;
  }

  private async latestPosition(
    workspaceId: string,
    sessionId: string,
    threadId?: string,
  ): Promise<CanonicalPosition | undefined> {
    const hasEventSeq = await this.hasEventSeqColumn();
    const row = await this.client
      .prepare(
        hasEventSeq
          ? `SELECT id, processed_at, event_seq FROM managed_session_events
             WHERE workspace_id = ? AND session_id = ?
               ${threadId === undefined ? "" : "AND thread_id = ?"}
             ORDER BY CASE WHEN event_seq IS NOT NULL THEN 0 ELSE 1 END ASC, event_seq DESC, processed_at DESC, id DESC
             LIMIT 1`
          : `SELECT id, processed_at FROM managed_session_events
             WHERE workspace_id = ? AND session_id = ?
               ${threadId === undefined ? "" : "AND thread_id = ?"}
             ORDER BY processed_at DESC, id DESC
             LIMIT 1`,
      )
      .bind(
        workspaceId,
        sessionId,
        ...(threadId === undefined ? [] : [threadId]),
      )
      .first<{ id: string; processed_at: number | string; event_seq?: number | string | null }>();
    if (row === null) return undefined;
    const seqNum =
      row.event_seq !== undefined && row.event_seq !== null ? Number(row.event_seq) : undefined;
    return {
      processedAtMs: Number(row.processed_at),
      eventId: row.id,
      ...(seqNum !== undefined && Number.isFinite(seqNum) ? { eventSeq: seqNum } : {}),
    };
  }

  private async readAfter(
    workspaceId: string,
    sessionId: string,
    threadId: string | undefined,
    position: CanonicalPosition | undefined,
  ): Promise<Array<{ event: StreamSessionEvent; position: CanonicalPosition }>> {
    const hasEventSeq = await this.hasEventSeqColumn();
    const selectCols = hasEventSeq ? "id, processed_at, event_seq, document" : "id, processed_at, document";
    let predicate = "";
    const extraParams: unknown[] = [];

    if (position !== undefined) {
      if (hasEventSeq && position.eventSeq !== undefined) {
        predicate = "AND (event_seq > ? OR (event_seq IS NULL AND (processed_at > ? OR (processed_at = ? AND id > ?))))";
        extraParams.push(position.eventSeq, position.processedAtMs, position.processedAtMs, position.eventId);
      } else if (hasEventSeq) {
        predicate = "AND (event_seq IS NOT NULL OR processed_at > ? OR (processed_at = ? AND id > ?))";
        extraParams.push(position.processedAtMs, position.processedAtMs, position.eventId);
      } else {
        predicate = "AND (processed_at > ? OR (processed_at = ? AND id > ?))";
        extraParams.push(position.processedAtMs, position.processedAtMs, position.eventId);
      }
    }

    const orderBy = hasEventSeq
      ? "ORDER BY CASE WHEN event_seq IS NOT NULL THEN 0 ELSE 1 END ASC, event_seq ASC, processed_at ASC, id ASC"
      : "ORDER BY processed_at ASC, id ASC";

    const rows = await this.client
      .prepare(
        `SELECT ${selectCols} FROM managed_session_events
         WHERE workspace_id = ? AND session_id = ?
           ${threadId === undefined ? "" : "AND thread_id = ?"}
           ${predicate}
         ${orderBy}
         LIMIT 100`,
      )
      .bind(
        workspaceId,
        sessionId,
        ...(threadId === undefined ? [] : [threadId]),
        ...extraParams,
      )
      .all<EventRow>();

    return (rows.results ?? []).map((row) => {
      const seqNum =
        row.event_seq !== undefined && row.event_seq !== null ? Number(row.event_seq) : undefined;
      return {
        event: decodeSessionEventDocument(row.document).event,
        position: {
          processedAtMs: Number(row.processed_at),
          eventId: row.id,
          ...(seqNum !== undefined && Number.isFinite(seqNum) ? { eventSeq: seqNum } : {}),
        },
      };
    });
  }
}
