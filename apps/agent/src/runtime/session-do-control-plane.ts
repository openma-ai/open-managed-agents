/**
 * 0-Hold Cloudflare SessionDO Control Plane Helpers (ADR 0019).
 *
 * Isolates the Control Plane concerns inside `SessionDO` so the DO never holds
 * wall-clock GB-s across slow LLM streaming or sandbox tool waits:
 * 1. `SessionDoProjectionCache`: short-lived single-threaded in-memory projection
 *    cache backed by DO SQLite (`CfDoSqlClient` / `SessionProjectionDoIndex`).
 * 2. `applyTransientDeltaBatch`: ingests coalesced `TransientDeltaFrame[]` batches
 *    pushed by the stateless Queue Consumer Worker and fans them out immediately
 *    to Hibernatable WebSocket subscribers in ~1-2ms.
 * 3. `enqueueSessionWork`: ~2ms non-blocking enqueue onto `SESSION_WORK_QUEUE`
 *    so `SessionDO` returns immediately and hibernates at $0 wall-clock cost.
 */

import type { CfSessionWorkQueueMessage } from "@open-managed-agents/shared";
import type {
  SessionProjectionState,
  SessionThreadReadyKind,
} from "@open-managed-agents/session-runtime-contract/projection";
import { PRIMARY_SESSION_THREAD_ID } from "@open-managed-agents/session-runtime-contract/projection";
import type { TransientDeltaFrame } from "@open-managed-agents/session-runtime-contract/effect-kernel";
import { sqlClientFromDurableObjectStorage } from "@open-managed-agents/sql-client/adapters/cf-do";
import type { SqlClient } from "@open-managed-agents/sql-client";
import type { SessionProjectionDoIndex } from "./session-projection-do";

export const CF_DO_TRANSIENT_DELTAS_PATH = "/__internal/transient-deltas";
export const CF_DO_QUEUE_STEP_PATH = "/__internal/queue-step";
export const CF_DO_QUEUE_TOOL_DRAIN_PATH = "/__internal/queue-tool-drain";

export interface TransientDeltaStreamSink {
  broadcastStreamStart(messageId: string): Promise<void>;
  broadcastChunk(messageId: string, delta: string): Promise<void>;
  broadcastStreamEnd(
    messageId: string,
    status: "completed" | "aborted",
    errorText?: string,
  ): Promise<void>;
  broadcastThinkingStart(thinkingId: string): Promise<void>;
  broadcastThinkingChunk(thinkingId: string, delta: string): Promise<void>;
  broadcastThinkingEnd(thinkingId: string, status: "completed" | "aborted"): Promise<void>;
  broadcastToolInputStart(toolUseId: string, toolName?: string): Promise<void>;
  broadcastToolInputChunk(toolUseId: string, delta: string): Promise<void>;
  broadcastToolInputEnd(toolUseId: string, status: "completed" | "aborted"): Promise<void>;
}

/**
 * Apply one coalesced batch of transient delta frames inside `SessionDO`.
 * Each frame fans out immediately to Hibernatable WebSockets; returns applied count.
 */
export async function applyTransientDeltaBatch(
  frames: readonly TransientDeltaFrame[],
  sinkForThread: (threadId: string) => TransientDeltaStreamSink,
): Promise<number> {
  let applied = 0;
  for (const frame of frames) {
    const sink = sinkForThread(frame.threadId || PRIMARY_SESSION_THREAD_ID);
    switch (frame.type) {
      case "message_start":
        await sink.broadcastStreamStart(frame.messageId);
        break;
      case "message_delta":
        await sink.broadcastChunk(frame.messageId, frame.delta);
        break;
      case "message_end":
        await sink.broadcastStreamEnd(frame.messageId, frame.status, frame.errorText);
        break;
      case "thinking_start":
        await sink.broadcastThinkingStart(frame.thinkingId);
        break;
      case "thinking_delta":
        await sink.broadcastThinkingChunk(frame.thinkingId, frame.delta);
        break;
      case "thinking_end":
        await sink.broadcastThinkingEnd(frame.thinkingId, frame.status);
        break;
      case "tool_input_start":
        await sink.broadcastToolInputStart(frame.toolUseId, frame.toolName);
        break;
      case "tool_input_delta":
        await sink.broadcastToolInputChunk(frame.toolUseId, frame.delta);
        break;
      case "tool_input_end":
        await sink.broadcastToolInputEnd(frame.toolUseId, frame.status);
        break;
    }
    applied += 1;
  }
  return applied;
}

/**
 * Short-lived single-threaded hot projection cache inside a 0-hold DO.
 *
 * Because a Durable Object is strictly single-threaded per session, an in-memory
 * cache invalidated on every event write gives <0.1ms reads during bursts with
 * zero cross-node cache coherence overhead, and safely rebuilds from DO SQLite
 * (`CfDoSqlClient`) after eviction/hibernation.
 */
export class SessionDoProjectionCache {
  private readonly entries = new Map<string, { state: SessionProjectionState; cachedAtMs: number }>();
  private readonly ttlMs: number;
  private readonly nowMs: () => number;
  private readonly doSql: SqlClient | null;
  private hits = 0;
  private misses = 0;

  constructor(
    private readonly index: SessionProjectionDoIndex,
    options: {
      storage?: DurableObjectStorage;
      ttlMs?: number;
      nowMs?: () => number;
    } = {},
  ) {
    this.ttlMs = Math.max(50, options.ttlMs ?? 5_000);
    this.nowMs = options.nowMs ?? (() => Date.now());
    this.doSql = options.storage ? sqlClientFromDurableObjectStorage(options.storage) : null;
  }

  /** Underlying runtime-agnostic `SqlClient` over this DO's embedded SQLite. */
  sqlClient(): SqlClient | null {
    return this.doSql;
  }

  get(threadId = PRIMARY_SESSION_THREAD_ID): SessionProjectionState {
    const now = this.nowMs();
    const cached = this.entries.get(threadId);
    if (cached && now - cached.cachedAtMs <= this.ttlMs) {
      this.hits += 1;
      return cached.state;
    }
    this.misses += 1;
    const fresh = this.index.getThreadProjection(threadId);
    this.entries.set(threadId, { state: fresh, cachedAtMs: now });
    return fresh;
  }

  invalidate(threadId?: string): void {
    if (threadId === undefined) {
      this.entries.clear();
    } else {
      this.entries.delete(threadId);
    }
  }

  stats(): { hits: number; misses: number; size: number } {
    return { hits: this.hits, misses: this.misses, size: this.entries.size };
  }
}

/**
 * Enqueue a stateless Brain step or Tool drain onto Cloudflare Queues in ~2ms
 * so `SessionDO` immediately finishes its handler and hibernates at $0 GB-s.
 *
 * Returns `true` if dispatched to `SESSION_WORK_QUEUE`, or `false` when the
 * queue binding is absent (preserving local dev / single-DO test fallback).
 */
export async function enqueueSessionWork(
  queue: Queue<CfSessionWorkQueueMessage> | undefined,
  message: CfSessionWorkQueueMessage,
): Promise<boolean> {
  if (!queue) return false;
  await queue.send(message);
  return true;
}

export function buildSessionStepQueueMessage(input: {
  workspaceId: string;
  sessionId: string;
  threadId?: string;
  readyKind?: SessionThreadReadyKind;
  triggeredAtMs?: number;
  appliedSeq?: number;
}): CfSessionWorkQueueMessage {
  const threadId = input.threadId ?? PRIMARY_SESSION_THREAD_ID;
  const readyKind = input.readyKind ?? "model";
  const triggeredAtMs = input.triggeredAtMs ?? Date.now();
  return {
    kind: "session_step",
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    threadId,
    readyKind,
    triggeredAtMs,
    dedupeKey: `step:${input.workspaceId}:${input.sessionId}:${threadId}:${readyKind}:${input.appliedSeq ?? 0}`,
  };
}

export function buildToolDrainQueueMessage(input: {
  workspaceId: string;
  sessionId: string;
  triggeredAtMs?: number;
}): CfSessionWorkQueueMessage {
  const triggeredAtMs = input.triggeredAtMs ?? Date.now();
  return {
    kind: "tool_drain",
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    triggeredAtMs,
    dedupeKey: `tool:${input.workspaceId}:${input.sessionId}`,
  };
}
