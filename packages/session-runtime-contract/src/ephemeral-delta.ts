/**
 * Code-owned Ephemeral Delta Pub/Sub contract, coalescing fanout buffer,
 * in-memory reference adapter, and pure stream-frame translators (ADR 0019).
 *
 * Platform-neutral (zero `node:*`, zero `cloudflare:*`, zero SQL).
 */

import type {
  SessionEventDeltaType,
  StreamSessionEvent,
} from "@open-managed-agents/domain/sessions";
import { Effect, Layer } from "effect";
import {
  coalesceTransientFrames,
  EphemeralFanoutPort,
  type EphemeralFanoutPublishResult,
  type EphemeralFanoutService,
  FanoutError,
  isTransientBoundaryFrame,
  type TransientDeltaFrame,
} from "./runtime-kernel";

export { coalesceTransientFrames };

export interface StoredEphemeralDelta {
  readonly seq: number;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly threadId: string | null;
  readonly frames: TransientDeltaFrame[];
  readonly createdAtMs: number;
}

export interface AppendEphemeralDeltaBatchInput {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly threadId?: string | null;
  readonly frames: readonly TransientDeltaFrame[];
  readonly createdAtMs: number;
}

export interface ReadEphemeralDeltasAfterInput {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly afterSeq: number;
  readonly limit?: number;
  readonly threadId?: string;
}

/**
 * Ephemeral Pub/Sub Port for unpersisted token streaming deltas.
 * Backed on PostgreSQL by `UNLOGGED TABLE` and indexed sequence tailing,
 * and on MySQL/SQLite by short-TTL tables or `MemoryEphemeralDeltaStore`.
 */
export interface EphemeralDeltaStorePort {
  appendBatch(input: AppendEphemeralDeltaBatchInput): Promise<{ lastSeq: number }>;
  readAfter(input: ReadEphemeralDeltasAfterInput): Promise<StoredEphemeralDelta[]>;
  latestSeq(input: { workspaceId: string; sessionId: string }): Promise<number>;
  pruneOlderThan(input: { beforeMs: number }): Promise<number>;
}

/** In-memory reference implementation of `EphemeralDeltaStorePort` for tests and local runs. */
export class MemoryEphemeralDeltaStore implements EphemeralDeltaStorePort {
  private nextSeq = 0;
  private readonly rows: StoredEphemeralDelta[] = [];

  async appendBatch(input: AppendEphemeralDeltaBatchInput): Promise<{ lastSeq: number }> {
    const coalesced = coalesceTransientFrames(input.frames);
    if (coalesced.length === 0) {
      return { lastSeq: await this.latestSeq({ workspaceId: input.workspaceId, sessionId: input.sessionId }) };
    }
    this.nextSeq += 1;
    const seq = this.nextSeq;
    this.rows.push({
      seq,
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      threadId: input.threadId ?? null,
      frames: coalesced.map((frame) => ({ ...frame })),
      createdAtMs: input.createdAtMs,
    });
    return { lastSeq: seq };
  }

  async readAfter(input: ReadEphemeralDeltasAfterInput): Promise<StoredEphemeralDelta[]> {
    const limit = Math.max(1, Math.floor(input.limit ?? 100));
    const out: StoredEphemeralDelta[] = [];
    for (const row of this.rows) {
      if (row.workspaceId !== input.workspaceId || row.sessionId !== input.sessionId) continue;
      if (row.seq <= input.afterSeq) continue;
      if (input.threadId !== undefined && row.threadId !== null && row.threadId !== input.threadId) {
        continue;
      }
      out.push({
        ...row,
        frames: row.frames.map((frame) => ({ ...frame })),
      });
      if (out.length >= limit) break;
    }
    return out;
  }

  async latestSeq(input: { workspaceId: string; sessionId: string }): Promise<number> {
    let max = 0;
    for (const row of this.rows) {
      if (row.workspaceId === input.workspaceId && row.sessionId === input.sessionId && row.seq > max) {
        max = row.seq;
      }
    }
    return max;
  }

  async pruneOlderThan(input: { beforeMs: number }): Promise<number> {
    let removed = 0;
    for (let i = this.rows.length - 1; i >= 0; i -= 1) {
      if (this.rows[i]!.createdAtMs < input.beforeMs) {
        this.rows.splice(i, 1);
        removed += 1;
      }
    }
    return removed;
  }
}

/** Extract the stable canonical/block id associated with a transient frame, if any. */
export function transientDeltaFrameEventId(frame: TransientDeltaFrame): string | undefined {
  switch (frame.type) {
    case "message_start":
    case "message_delta":
    case "message_end":
      return frame.messageId;
    case "thinking_start":
    case "thinking_delta":
    case "thinking_end":
      return frame.thinkingId;
    case "tool_input_start":
    case "tool_input_delta":
    case "tool_input_end":
      return frame.toolUseId;
  }
}

/** Extract the Anthropic `eventId` carried on a `StreamSessionEvent` transient frame or block event. */
export function streamEventBlockId(event: StreamSessionEvent): string | undefined {
  if (event.type === "event_start") return event.event.id;
  if (event.type === "event_delta") return event.eventId;
  if ("id" in event && typeof event.id === "string") return event.id;
  return undefined;
}

/**
 * Pure code-owned translation from a `TransientDeltaFrame` to zero or one
 * canonical SSE `StreamSessionEvent` (`event_start` / `event_delta`).
 */
export function decodeTransientDeltaFrame(
  frame: TransientDeltaFrame,
  deltaTypes: ReadonlySet<SessionEventDeltaType>,
  threadFilter?: string,
): StreamSessionEvent[] {
  if (threadFilter !== undefined && frame.threadId !== threadFilter) {
    return [];
  }
  switch (frame.type) {
    case "message_start":
      return deltaTypes.has("agent.message")
        ? [{ type: "event_start", event: { id: frame.messageId, type: "agent.message" } }]
        : [];
    case "message_delta":
      return deltaTypes.has("agent.message")
        ? [
            {
              type: "event_delta",
              eventId: frame.messageId,
              delta: { type: "content_delta", content: { type: "text", text: frame.delta } },
            },
          ]
        : [];
    case "thinking_start":
      return deltaTypes.has("agent.thinking")
        ? [{ type: "event_start", event: { id: frame.thinkingId, type: "agent.thinking" } }]
        : [];
    case "thinking_delta":
      return deltaTypes.has("agent.thinking")
        ? [
            {
              type: "event_delta",
              eventId: frame.thinkingId,
              delta: { type: "content_delta", content: { type: "text", text: frame.delta } },
            },
          ]
        : [];
    case "message_end":
    case "thinking_end":
    case "tool_input_start":
    case "tool_input_delta":
    case "tool_input_end":
      return [];
  }
}

/** Translate a batch of `TransientDeltaFrame`s into `StreamSessionEvent`s. */
export function decodeTransientDeltaFrames(
  frames: readonly TransientDeltaFrame[],
  deltaTypes: ReadonlySet<SessionEventDeltaType>,
  threadFilter?: string,
): StreamSessionEvent[] {
  if (deltaTypes.size === 0 || frames.length === 0) return [];
  const out: StreamSessionEvent[] = [];
  for (const frame of frames) {
    const decoded = decodeTransientDeltaFrame(frame, deltaTypes, threadFilter);
    for (const event of decoded) out.push(event);
  }
  return out;
}

export interface DeliverDeltaBatchInput {
  workspaceId: string;
  sessionId: string;
  frames: readonly TransientDeltaFrame[];
}

export interface CreateBufferedEphemeralFanoutOptions {
  /** Deliver a coalesced batch of transient frames to an external store or subscriber sink. */
  deliver(
    input: DeliverDeltaBatchInput,
  ): Promise<void | EphemeralFanoutPublishResult> | void | EphemeralFanoutPublishResult;
  /** Maximum buffered raw frames per session before an eager flush (default: 32). */
  maxBufferedFrames?: number;
}

export interface BufferedEphemeralFanout {
  readonly service: EphemeralFanoutService;
  readonly layer: Layer.Layer<EphemeralFanoutPort>;
  /** Append frames and flush immediately on boundary (`*_end`) or buffer threshold. */
  publish(input: DeliverDeltaBatchInput): Promise<void | EphemeralFanoutPublishResult>;
  /** Coalesce and flush all buffered frames for one session immediately. */
  flush(workspaceId: string, sessionId: string): Promise<void | EphemeralFanoutPublishResult>;
  /** Coalesce and flush buffered frames for every session touched in this invocation. */
  flushAll(): Promise<void>;
  /** Number of currently buffered raw frames across all sessions. */
  bufferedCount(): number;
}

/** Construct a platform-neutral `EphemeralFanoutPort` with frame coalescing and explicit `flushAll()`. */
export function createBufferedEphemeralFanout(
  options: CreateBufferedEphemeralFanoutOptions,
): BufferedEphemeralFanout {
  const maxBufferedFrames = Math.max(1, options.maxBufferedFrames ?? 32);
  const buffers = new Map<
    string,
    { workspaceId: string; sessionId: string; frames: TransientDeltaFrame[] }
  >();
  const keyOf = (workspaceId: string, sessionId: string) => `${workspaceId}\0${sessionId}`;

  async function deliverCoalesced(
    workspaceId: string,
    sessionId: string,
    rawFrames: readonly TransientDeltaFrame[],
  ): Promise<void | EphemeralFanoutPublishResult> {
    const coalesced = coalesceTransientFrames(rawFrames);
    if (coalesced.length === 0) return undefined;
    try {
      return await options.deliver({
        workspaceId,
        sessionId,
        frames: coalesced,
      });
    } catch (cause) {
      throw new FanoutError({ workspaceId, sessionId, cause });
    }
  }

  async function publish(
    input: DeliverDeltaBatchInput,
  ): Promise<void | EphemeralFanoutPublishResult> {
    if (input.frames.length === 0) return undefined;
    const key = keyOf(input.workspaceId, input.sessionId);
    let entry = buffers.get(key);
    if (!entry) {
      entry = {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        frames: [],
      };
      buffers.set(key, entry);
    }
    entry.frames.push(...input.frames);
    const shouldFlushNow =
      entry.frames.length >= maxBufferedFrames
      || input.frames.some(isTransientBoundaryFrame);
    if (!shouldFlushNow) return undefined;
    buffers.delete(key);
    return deliverCoalesced(entry.workspaceId, entry.sessionId, entry.frames);
  }

  async function flush(
    workspaceId: string,
    sessionId: string,
  ): Promise<void | EphemeralFanoutPublishResult> {
    const key = keyOf(workspaceId, sessionId);
    const entry = buffers.get(key);
    if (!entry || entry.frames.length === 0) {
      buffers.delete(key);
      return undefined;
    }
    buffers.delete(key);
    return deliverCoalesced(entry.workspaceId, entry.sessionId, entry.frames);
  }

  async function flushAll(): Promise<void> {
    const entries = [...buffers.values()];
    buffers.clear();
    for (const entry of entries) {
      if (entry.frames.length === 0) continue;
      await deliverCoalesced(entry.workspaceId, entry.sessionId, entry.frames);
    }
  }

  const service: EphemeralFanoutService = {
    publishBatch: (input) =>
      Effect.tryPromise({
        try: () => publish(input),
        catch: (error) =>
          error instanceof FanoutError
            ? error
            : new FanoutError({
                workspaceId: input.workspaceId,
                sessionId: input.sessionId,
                cause: error,
              }),
      }),
  };

  return {
    service,
    layer: Layer.succeed(EphemeralFanoutPort, service),
    publish,
    flush,
    flushAll,
    bufferedCount: () => {
      let total = 0;
      for (const entry of buffers.values()) total += entry.frames.length;
      return total;
    },
  };
}

/**
 * Compose `createBufferedEphemeralFanout` over any `EphemeralDeltaStorePort`
 * (e.g. Postgres `UNLOGGED TABLE`, MySQL/SQLite table, or `MemoryEphemeralDeltaStore`).
 */
export function createStoreBackedEphemeralFanout(
  store: EphemeralDeltaStorePort,
  options: { maxBufferedFrames?: number; nowMs?: () => number } = {},
): BufferedEphemeralFanout {
  const nowMs = options.nowMs ?? (() => Date.now());
  return createBufferedEphemeralFanout({
    maxBufferedFrames: options.maxBufferedFrames,
    deliver: async ({ workspaceId, sessionId, frames }) => {
      let singleThreadId: string | null | undefined;
      for (const frame of frames) {
        if (singleThreadId === undefined) singleThreadId = frame.threadId;
        else if (singleThreadId !== frame.threadId) {
          singleThreadId = null;
          break;
        }
      }
      await store.appendBatch({
        workspaceId,
        sessionId,
        threadId: singleThreadId ?? null,
        frames,
        createdAtMs: nowMs(),
      });
    },
  });
}
