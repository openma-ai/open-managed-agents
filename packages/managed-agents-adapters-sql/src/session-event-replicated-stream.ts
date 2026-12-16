import { decodeSessionEventDocument } from "@open-managed-agents/session-runtime-contract/history";
import type { SqlClient } from "@open-managed-agents/sql-client";
import type {
  SessionEventStreamPort,
  SessionThreadEventStreamPort,
  StreamSessionEvent,
  SubscribeSessionEvents,
  SubscribeSessionThreadEvents,
} from "@open-managed-agents/managed-agents-application";

/**
 * Live Session stream that is correct across replicas.
 *
 * The in-process runtime stream only sees events produced on this replica.
 * With more than one main-node replica, the Session Execution lease may be
 * held by replica A while the client's stream is attached to replica B. This
 * adapter merges:
 *
 *   - the local runtime stream (low latency, includes `event_start` /
 *     `event_delta` token frames that are never persisted), and
 *   - a batched tail of `managed_session_events`, the canonical projection
 *     every replica commits before publishing locally.
 *
 * Canonical events are de-duplicated by id, so the executing replica's
 * subscribers see each event once. Remote subscribers receive canonical
 * events only (no token deltas), within one poll interval.
 *
 * One poll loop serves every subscriber in the process. Each tick takes a
 * bounded snapshot per workspace chunk and shares the page budget across
 * Sessions. A tail ends after draining the snapshot on archive or deletion.
 */

interface Position {
  seq: number;
  // Older writers have no monotone sequence. A processing timestamp can
  // move in either direction, so only identity distinguishes a late insert.
  legacyIds: Set<string>;
}

interface Scan {
  sessionId: string;
  sequenced: boolean;
  through: number;
  cursor: number;
  id: string;
}

interface EventRow {
  lane: number;
  thread_id: string | null;
  id: string;
  sort_key: number | string;
  document: string;
}

interface Tail {
  workspaceId: string;
  sessionId: string;
  threadId: string | undefined;
  position: Position;
  deliver(event: StreamSessionEvent): void;
  /** End the stream after already delivered events (Session removed). */
  end(): void;
}

type LocalStream = SessionEventStreamPort & SessionThreadEventStreamPort;

/** Queue sentinel: the local runtime stream ended. */
const END = { type: "__local_stream_end__" } as unknown as StreamSessionEvent;

export interface SqlReplicatedSessionEventStreamOptions {
  /** Poll interval in ms. Default 300. */
  pollIntervalMs?: number;
  /** Sessions per batched query. Default 50. */
  sessionsPerQuery?: number;
  /** Rows per batched query per tick. Default 500. */
  rowsPerQuery?: number;
  /** Canonical event ids remembered per subscriber for de-duplication. */
  dedupeWindow?: number;
  /** Test hook: replace the interval timer. */
  schedule?: (tick: () => void, intervalMs: number) => { stop(): void };
}

function defaultSchedule(tick: () => void, intervalMs: number): { stop(): void } {
  const timer = setInterval(tick, intervalMs);
  (timer as { unref?: () => void }).unref?.();
  return { stop: () => clearInterval(timer) };
}

function isCanonical(event: StreamSessionEvent): boolean {
  return event.type !== "event_start" && event.type !== "event_delta";
}

function eventId(event: StreamSessionEvent): string | undefined {
  return "id" in event && typeof event.id === "string" ? event.id : undefined;
}

function isTerminal(event: StreamSessionEvent, thread: boolean): boolean {
  return thread
    ? event.type === "session.thread_status_terminated"
    : event.type === "session.status_terminated" || event.type === "session.deleted";
}

class BoundedIdSet {
  readonly #ids = new Set<string>();
  constructor(private readonly capacity: number) {}

  /** Returns false when the id was already present. */
  add(id: string): boolean {
    if (this.#ids.has(id)) return false;
    this.#ids.add(id);
    if (this.#ids.size > this.capacity) {
      const oldest = this.#ids.values().next().value;
      if (oldest !== undefined) this.#ids.delete(oldest);
    }
    return true;
  }
}

export class SqlReplicatedSessionEventStream
  implements SessionEventStreamPort, SessionThreadEventStreamPort
{
  readonly #tails = new Set<Tail>();
  readonly #pollIntervalMs: number;
  readonly #sessionsPerQuery: number;
  readonly #rowsPerQuery: number;
  readonly #dedupeWindow: number;
  readonly #schedule: NonNullable<SqlReplicatedSessionEventStreamOptions["schedule"]>;
  #sequenceColumn?: Promise<boolean>;
  #timer: { stop(): void } | null = null;
  #polling: Promise<void> | null = null;

  constructor(
    private readonly client: SqlClient,
    private readonly local: LocalStream,
    options: SqlReplicatedSessionEventStreamOptions = {},
  ) {
    this.#pollIntervalMs = options.pollIntervalMs ?? 300;
    this.#sessionsPerQuery = options.sessionsPerQuery ?? 50;
    this.#rowsPerQuery = options.rowsPerQuery ?? 500;
    this.#dedupeWindow = options.dedupeWindow ?? 2048;
    this.#schedule = options.schedule ?? defaultSchedule;
    if (![this.#rowsPerQuery, this.#sessionsPerQuery].every((n) => Number.isSafeInteger(n) && n > 0)) {
      throw new Error("Session event query sizes must be positive integers");
    }
    if (!Number.isSafeInteger(this.#pollIntervalMs) || this.#pollIntervalMs < 1) {
      throw new Error("Session event poll interval must be a positive integer");
    }
  }

  subscribe(
    input: SubscribeSessionEvents | SubscribeSessionThreadEvents,
  ): AsyncIterable<StreamSessionEvent> {
    return this.stream(input);
  }

  /** Run one poll cycle. Exposed for tests and for the interval timer. */
  pollOnce(): Promise<void> {
    if (this.#polling) return this.#polling;
    this.#polling = this.poll().finally(() => {
      this.#polling = null;
    });
    return this.#polling;
  }

  stop(): void {
    this.#timer?.stop();
    this.#timer = null;
  }

  private stream(
    input: SubscribeSessionEvents | SubscribeSessionThreadEvents,
  ): AsyncIterable<StreamSessionEvent> {
    return {
      [Symbol.asyncIterator]: () => this.open(input),
    };
  }

  /**
   * Hand-written iterator rather than an async generator: a consumer that
   * disconnects must be able to call return() while next() is still waiting
   * for the next event. An async generator would queue that return() behind
   * the pending next(), leaving the tail registered until another event
   * arrives for the Session.
   */
  private open(
    input: SubscribeSessionEvents | SubscribeSessionThreadEvents,
  ): AsyncIterator<StreamSessionEvent> {
    const threadId = "threadId" in input ? input.threadId : undefined;
    const seen = new BoundedIdSet(this.#dedupeWindow);
    const queue: StreamSessionEvent[] = [];
    let wake: (() => void) | null = null;
    let finished = false;
    let failure: unknown = null;
    let localIterator: AsyncIterator<StreamSessionEvent> | null = null;
    let tail: Tail | null = null;

    const notify = () => {
      const w = wake;
      wake = null;
      w?.();
    };
    const cleanup = () => {
      finished = true;
      if (tail !== null) {
        this.#tails.delete(tail);
        tail = null;
        this.maybeStopTimer();
      }
      // Do not await: a local async generator only honours return() once
      // its pending next() settles.
      void Promise.resolve(localIterator?.return?.()).catch(() => undefined);
      notify();
    };
    const push = (event: StreamSessionEvent) => {
      if (finished) return;
      if (isCanonical(event)) {
        const id = eventId(event);
        if (id !== undefined && !seen.add(id)) return;
      }
      queue.push(event);
      notify();
    };
    const end = () => {
      if (finished || tail === null) return;
      this.#tails.delete(tail);
      tail = null;
      this.maybeStopTimer();
      queue.push(END);
      notify();
    };

    const ready = (async () => {
      // Start the SQL tail at the current end of the log, so the stream stays
      // live-only like the local runtime stream it wraps.
      const position = await this.latestPosition(input.workspaceId, input.sessionId);
      if (finished) return;
      tail = {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        threadId,
        position,
        deliver: push,
        end,
      };
      this.#tails.add(tail);
      this.ensureTimer();
      const iterator = this.local.subscribe(
        input as SubscribeSessionEvents & SubscribeSessionThreadEvents,
      )[Symbol.asyncIterator]();
      localIterator = iterator;
      void (async () => {
        try {
          for (;;) {
            const next = await iterator.next();
            if (next.done || finished) break;
            push(next.value);
          }
        } catch (error) {
          failure = error;
        } finally {
          // The local stream closes when this replica stops the Session.
          if (!finished) {
            queue.push(END);
            notify();
          }
        }
      })();
    })();

    const done = (): IteratorResult<StreamSessionEvent> => ({
      done: true,
      value: undefined,
    });

    return {
      next: async () => {
        try {
          await ready;
        } catch (error) {
          cleanup();
          throw error;
        }
        for (;;) {
          if (finished) return done();
          const event = queue.shift();
          if (event === END) {
            cleanup();
            if (failure !== null) throw failure;
            return done();
          }
          if (event !== undefined) {
            if (isTerminal(event, threadId !== undefined)) cleanup();
            return { done: false, value: event };
          }
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        }
      },
      return: async () => {
        cleanup();
        return done();
      },
    };
  }

  private ensureTimer(): void {
    if (this.#timer) return;
    this.#timer = this.#schedule(() => {
      void this.pollOnce().catch(() => undefined);
    }, this.#pollIntervalMs);
  }

  private maybeStopTimer(): void {
    if (this.#tails.size > 0 || !this.#timer) return;
    this.#timer.stop();
    this.#timer = null;
  }

  private async poll(): Promise<void> {
    const byWorkspace = new Map<string, Tail[]>();
    for (const tail of this.#tails) {
      const list = byWorkspace.get(tail.workspaceId) ?? [];
      list.push(tail);
      byWorkspace.set(tail.workspaceId, list);
    }
    for (const [workspaceId, tails] of byWorkspace) {
      const bySession = new Map<string, Tail[]>();
      for (const tail of tails) {
        const list = bySession.get(tail.sessionId) ?? [];
        list.push(tail);
        bySession.set(tail.sessionId, list);
      }
      const sessionIds = [...bySession.keys()];
      const size = Math.min(this.#sessionsPerQuery, this.#rowsPerQuery);
      for (let i = 0; i < sessionIds.length; i += size) {
        const chunk = sessionIds.slice(i, i + size);
        await this.pollChunk(workspaceId, chunk, bySession);
      }
    }
  }

  private async pollChunk(
    workspaceId: string,
    sessionIds: string[],
    bySession: Map<string, Tail[]>,
  ): Promise<void> {
    // Read state before draining. Stop at this tick's high-water mark even
    // if one producer appends faster than we can deliver its backlog.
    const hasSeq = await this.hasSequenceColumn();
    const scope = "e.workspace_id = s.workspace_id AND e.session_id = s.id";
    const states = await this.client.prepare(
      `SELECT s.id, s.archived_at,
              ${hasSeq ? `(SELECT MAX(e.event_seq) FROM managed_session_events e WHERE ${scope})` : "0"} AS high,
              (SELECT COUNT(*) FROM managed_session_events e WHERE ${scope}
                ${hasSeq ? "AND e.event_seq IS NULL" : ""}) AS legacy_count
         FROM managed_sessions s
        WHERE s.workspace_id = ? AND s.id IN (${sessionIds.map(() => "?").join(", ")})`,
    ).bind(workspaceId, ...sessionIds).all<{
      id: string; archived_at: number | null; high: number | string | null; legacy_count: number | string;
    }>();

    const removed = new Set(sessionIds);
    const scans: Scan[] = [];
    for (const state of states.results ?? []) {
      if (state.archived_at === null) removed.delete(state.id);
      const tails = bySession.get(state.id)!;
      const low = Math.min(...tails.map((tail) => tail.position.seq));
      const high = Number(state.high ?? -1);
      if (hasSeq && high > low) {
        scans.push({ sessionId: state.id, sequenced: true, cursor: low, through: high, id: "" });
      }
      // Legacy rows are append-only. Only revisit them when an ID is missing,
      // never just because markProcessed changed a timestamp.
      const count = Number(state.legacy_count);
      if (tails.some((tail) => tail.position.legacyIds.size < count)) {
        scans.push({ sessionId: state.id, sequenced: false, cursor: -Number.MAX_SAFE_INTEGER, through: count, id: "" });
      }
    }

    await this.drainPages(workspaceId, scans, bySession, hasSeq);
    for (const sessionId of removed) {
      for (const tail of bySession.get(sessionId)!) {
        if (this.#tails.has(tail)) tail.end();
      }
    }
  }

  private async drainPages(
    workspaceId: string,
    scans: Scan[],
    bySession: Map<string, Tail[]>,
    hasSeq: boolean,
  ): Promise<void> {
    while (scans.length) {
      const batch = scans.splice(0, this.#rowsPerQuery);
      const limit = Math.floor(this.#rowsPerQuery / batch.length);
      const params: unknown[] = [];
      // Each arm has its own LIMIT. A single global ORDER BY / LIMIT can
      // keep a quiet Session behind every older row in a busy Session.
      const arms = batch.map((scan, index) => {
        params.push(workspaceId, scan.sessionId);
        const key = scan.sequenced ? "event_seq" : "processed_at";
        const predicate = scan.sequenced
          ? "event_seq > ? AND event_seq <= ?"
          : `${hasSeq ? "event_seq IS NULL AND " : ""}(processed_at > ? OR (processed_at = ? AND id > ?))`;
        if (scan.sequenced) params.push(scan.cursor, scan.through);
        else params.push(scan.cursor, scan.cursor, scan.id);
        params.push(limit);
        return `SELECT ${index} AS lane, page.* FROM (
          SELECT thread_id, id, ${key} AS sort_key, document FROM managed_session_events
           WHERE workspace_id = ? AND session_id = ? AND ${predicate}
           ORDER BY ${key}, id LIMIT ?
        ) AS page`;
      });
      const rows = await this.client.prepare(
        `${arms.join(" UNION ALL ")} ORDER BY lane, sort_key, id`,
      ).bind(...params).all<EventRow>();
      const counts = batch.map(() => 0);
      for (const row of rows.results ?? []) {
        const scan = batch[row.lane]!;
        counts[row.lane] = counts[row.lane]! + 1;
        scan.cursor = Number(row.sort_key);
        scan.id = row.id;
        let event: StreamSessionEvent | undefined;
        for (const tail of bySession.get(scan.sessionId)!) {
          if (!this.#tails.has(tail)) continue;
          const position = tail.position;
          if (scan.sequenced ? scan.cursor <= position.seq : position.legacyIds.has(row.id)) continue;
          if (tail.threadId === undefined || row.thread_id === tail.threadId) {
            event ??= decodeSessionEventDocument(row.document).event;
            tail.deliver(event);
          }
          // Advance over other threads as well, without publishing to them.
          if (scan.sequenced) position.seq = scan.cursor;
          else position.legacyIds.add(row.id);
        }
      }
      batch.forEach((scan, i) => {
        if (counts[i] !== limit) return;
        if (bySession.get(scan.sessionId)!.some((tail) => this.#tails.has(tail) &&
          (scan.sequenced ? tail.position.seq : tail.position.legacyIds.size) < scan.through)) {
          scans.push(scan);
        }
      });
    }
  }

  private async hasSequenceColumn(): Promise<boolean> {
    try {
      this.#sequenceColumn ??= (async () => {
        await this.client.prepare("SELECT event_seq FROM managed_session_events LIMIT 0").all();
        return true;
      })();
      return await this.#sequenceColumn;
    } catch (error) {
      if (/no such column|unknown column|column .* does not exist/i.test(String(error))) {
        this.#sequenceColumn = Promise.resolve(false);
        return false;
      }
      this.#sequenceColumn = undefined;
      throw error;
    }
  }

  private async latestPosition(workspaceId: string, sessionId: string): Promise<Position> {
    const hasSeq = await this.hasSequenceColumn();
    // Capture both lanes in one statement. Do not replay pre-subscription
    // history, including legacy rows with an earlier processing timestamp.
    const rows = await this.client.prepare(
      `SELECT id, ${hasSeq ? "event_seq" : "NULL AS event_seq"}
         FROM managed_session_events
        WHERE workspace_id = ? AND session_id = ?
        ${hasSeq ? `AND (event_seq IS NULL OR event_seq = (
          SELECT MAX(event_seq) FROM managed_session_events WHERE workspace_id = ? AND session_id = ?
        ))` : ""}`,
    ).bind(workspaceId, sessionId, ...(hasSeq ? [workspaceId, sessionId] : []))
      .all<{ id: string; event_seq: number | string | null }>();
    const position: Position = { seq: -1, legacyIds: new Set() };
    for (const row of rows.results ?? []) {
      if (row.event_seq === null) position.legacyIds.add(row.id);
      else position.seq = Number(row.event_seq);
    }
    return position;
  }
}
