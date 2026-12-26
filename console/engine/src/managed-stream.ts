/**
 * Pure CMA (`managed-agents-2026-04-01`, Issue #585) streaming preview & reconciliation reducer.
 *
 * Implements the exact official Anthropic CMA streaming contract (verified in v1 against
 * `@anthropic-ai/sdk@1.17.0`):
 * - `event_start` / `event_delta` are best-effort ephemeral previews (never persisted to EventLog).
 * - `delta.index` addresses content blocks (`new index` inserts, `existing index` appends; never a
 *   chunk sequence number or reset signal).
 * - Canonical `agent.message` / `agent.thinking` with matching `id === event_id` atomically
 *   replaces & seals the preview (`closed` set prevents late deltas or duplicate starts from
 *   resurrecting ghost previews).
 * - Terminal `span.model_request_end` closes previews scoped to `(threadId, model_request_start_id)`
 *   when a model request aborts or errors early with no buffered canonical message, without
 *   clobbering sibling threads or concurrent model requests.
 */

import type { LiveEventRecord } from "./http-transport.ts";

export type ManagedDeltaStream = "agent.message" | "agent.thinking";

export const DEFAULT_THREAD_ID = "main";

export interface ManagedDeltaState {
  readonly kinds: ReadonlyMap<string, ManagedDeltaStream>;
  readonly text: ReadonlyMap<string, string>;
  readonly blocks: ReadonlyMap<string, ReadonlyMap<number, string>>;
  readonly threads: ReadonlyMap<string, string>;
  readonly requests: ReadonlyMap<string, string>;
  readonly activeRequestsByThread: ReadonlyMap<string, ReadonlyArray<string>>;
  readonly requestThreads: ReadonlyMap<string, string>;
  readonly closed: ReadonlySet<string>;
}

export interface ManagedDeltaClosedEntry {
  readonly stream: ManagedDeltaStream;
  readonly id: string;
  readonly threadId: string;
}

export type ManagedDeltaAction =
  | { readonly type: "open"; readonly stream: ManagedDeltaStream; readonly id: string; readonly threadId: string }
  | {
      readonly type: "append";
      readonly stream: ManagedDeltaStream;
      readonly id: string;
      readonly index: number;
      readonly text: string;
      readonly content: string;
      readonly threadId: string;
    }
  | { readonly type: "close"; readonly stream: ManagedDeltaStream; readonly id: string; readonly threadId: string }
  | { readonly type: "close_many"; readonly closed: ReadonlyArray<ManagedDeltaClosedEntry> };

export function createManagedDeltaState(): ManagedDeltaState {
  return {
    kinds: new Map(),
    text: new Map(),
    blocks: new Map(),
    threads: new Map(),
    requests: new Map(),
    activeRequestsByThread: new Map(),
    requestThreads: new Map(),
    closed: new Set(),
  };
}

export function isEphemeralDeltaFrameType(type: string): boolean {
  return type === "event_start" || type === "event_delta" || type === "event_end";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readNonEmptyString(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

function normalizeBlockIndex(raw: unknown): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 0;
}

function materializeBlocks(blocks: ReadonlyMap<number, string>): string {
  return [...blocks.entries()]
    .sort(([a], [b]) => a - b)
    .map(([, chunk]) => chunk)
    .join("");
}

/**
 * Normalizes a v2 canonical `LiveEventRecord` into the flat CMA frame shape accepted by
 * `reduceManagedDeltaFrame`.
 */
export function liveEventToManagedFrame(ev: LiveEventRecord): Record<string, unknown> {
  const payload = isRecord(ev.payload) ? ev.payload : {};
  return {
    ...payload,
    id: ev.event_id,
    type: ev.event_type,
    session_thread_id: ev.thread_id,
  };
}

export function reduceManagedDeltaFrame(
  current: ManagedDeltaState,
  frame: Record<string, unknown>,
): { readonly state: ManagedDeltaState; readonly action?: ManagedDeltaAction } {
  const frameType = readNonEmptyString(frame.type, frame.event_type) ?? "";
  if (!frameType) return { state: current };

  const kinds = new Map(current.kinds);
  const text = new Map(current.text);
  const blocks = new Map<string, Map<number, string>>();
  for (const [k, m] of current.blocks) blocks.set(k, new Map(m));
  const threads = new Map(current.threads);
  const requests = new Map(current.requests);
  const activeRequestsByThread = new Map<string, string[]>();
  for (const [t, arr] of current.activeRequestsByThread) {
    activeRequestsByThread.set(t, [...arr]);
  }
  const requestThreads = new Map(current.requestThreads);
  const closed = new Set(current.closed);

  const nextState = (): ManagedDeltaState => ({
    kinds,
    text,
    blocks,
    threads,
    requests,
    activeRequestsByThread,
    requestThreads,
    closed,
  });

  const closeIds = (
    ids: readonly string[],
    expectedStream?: ManagedDeltaStream,
  ): { readonly state: ManagedDeltaState; readonly action?: ManagedDeltaAction } => {
    const closedEntries: ManagedDeltaClosedEntry[] = [];
    let mutated = false;
    for (const id of ids) {
      if (!closed.has(id)) {
        closed.add(id);
        mutated = true;
      }
      const stream = kinds.get(id);
      if (stream !== undefined && (expectedStream === undefined || stream === expectedStream)) {
        const threadId = threads.get(id) ?? DEFAULT_THREAD_ID;
        kinds.delete(id);
        text.delete(id);
        blocks.delete(id);
        threads.delete(id);
        requests.delete(id);
        closedEntries.push({ stream, id, threadId });
        mutated = true;
      }
    }
    if (!mutated) return { state: current };
    if (closedEntries.length === 1) {
      return { state: nextState(), action: { type: "close", ...closedEntries[0]! } };
    }
    if (closedEntries.length > 1) {
      return { state: nextState(), action: { type: "close_many", closed: closedEntries } };
    }
    return { state: nextState() };
  };

  const closeOpenWhere = (
    predicate: (
      id: string,
      stream: ManagedDeltaStream,
      threadId: string,
      requestId: string | undefined,
    ) => boolean,
    alwaysMarkMutated = false,
  ): { readonly state: ManagedDeltaState; readonly action?: ManagedDeltaAction } => {
    const matched: string[] = [];
    for (const [id, stream] of kinds.entries()) {
      const threadId = threads.get(id) ?? DEFAULT_THREAD_ID;
      const reqId = requests.get(id);
      if (predicate(id, stream, threadId, reqId)) {
        matched.push(id);
      }
    }
    if (matched.length > 0) {
      return closeIds(matched);
    }
    return alwaysMarkMutated ? { state: nextState() } : { state: current };
  };

  // 1. Model request spans (`span.model_request_start` / `span.model_request_end`)
  if (frameType === "span.model_request_start") {
    const requestId = readNonEmptyString(frame.id, frame.model_request_start_id);
    if (!requestId) return { state: current };
    const threadId = readNonEmptyString(frame.session_thread_id, frame.thread_id) ?? DEFAULT_THREAD_ID;
    const active = activeRequestsByThread.get(threadId) ?? [];
    if (!active.includes(requestId)) {
      active.push(requestId);
      activeRequestsByThread.set(threadId, active);
    }
    requestThreads.set(requestId, threadId);
    return { state: nextState() };
  }

  if (frameType === "span.model_request_end") {
    const explicitRequestId = readNonEmptyString(
      frame.model_request_start_id,
      frame.modelRequestStartId,
    );
    const explicitThreadId = readNonEmptyString(frame.session_thread_id, frame.thread_id);
    const threadId =
      explicitThreadId ??
      (explicitRequestId ? requestThreads.get(explicitRequestId) : undefined) ??
      DEFAULT_THREAD_ID;

    let targetRequestId = explicitRequestId;
    let spanMutated = false;
    const active = activeRequestsByThread.get(threadId);
    if (explicitRequestId !== undefined) {
      if (active) {
        const idx = active.indexOf(explicitRequestId);
        if (idx >= 0) {
          active.splice(idx, 1);
          spanMutated = true;
        }
        if (active.length === 0) activeRequestsByThread.delete(threadId);
      }
      if (requestThreads.delete(explicitRequestId)) spanMutated = true;
    } else if (active && active.length > 0) {
      targetRequestId = active.shift();
      spanMutated = true;
      if (active.length === 0) activeRequestsByThread.delete(threadId);
      if (targetRequestId) requestThreads.delete(targetRequestId);
    }

    return closeOpenWhere((_id, _stream, previewThread, previewReq) => {
      if (targetRequestId !== undefined && previewReq !== undefined) {
        return previewReq === targetRequestId;
      }
      return previewReq === undefined && previewThread === threadId;
    }, spanMutated);
  }

  // 2. Official CMA ephemeral previews (`event_start` / `event_delta`)
  if (frameType === "event_start" && isRecord(frame.event)) {
    const id = readNonEmptyString(frame.event.id);
    const stream = frame.event.type;
    if (id && (stream === "agent.message" || stream === "agent.thinking")) {
      if (closed.has(id) || kinds.has(id)) return { state: current };
      const threadId =
        readNonEmptyString(frame.session_thread_id, frame.thread_id, frame.event.session_thread_id) ??
        DEFAULT_THREAD_ID;
      const activeForThread = activeRequestsByThread.get(threadId);
      const requestId =
        readNonEmptyString(frame.model_request_start_id, frame.event.model_request_start_id) ??
        (activeForThread && activeForThread.length > 0
          ? activeForThread[activeForThread.length - 1]
          : undefined);
      kinds.set(id, stream);
      blocks.set(id, new Map());
      text.set(id, "");
      threads.set(id, threadId);
      if (requestId !== undefined) requests.set(id, requestId);
      return {
        state: nextState(),
        action: { type: "open", stream, id, threadId },
      };
    }
    return { state: current };
  }

  if (
    frameType === "event_delta" &&
    typeof frame.event_id === "string" &&
    isRecord(frame.delta) &&
    isRecord(frame.delta.content) &&
    frame.delta.type === "content_delta" &&
    frame.delta.content.type === "text" &&
    typeof frame.delta.content.text === "string"
  ) {
    const id = frame.event_id;
    if (closed.has(id)) return { state: current };
    const stream = kinds.get(id);
    if (stream === undefined) return { state: current };
    const index = normalizeBlockIndex(frame.delta.index);
    const delta = frame.delta.content.text;
    const eventBlocks = new Map(blocks.get(id) ?? []);
    eventBlocks.set(index, `${eventBlocks.get(index) ?? ""}${delta}`);
    blocks.set(id, eventBlocks);
    const content = materializeBlocks(eventBlocks);
    text.set(id, content);
    const threadId = threads.get(id) ?? DEFAULT_THREAD_ID;
    return {
      state: nextState(),
      action: { type: "append", stream, id, index, text: delta, content, threadId },
    };
  }

  // 3. Canonical reconciliation (`agent.message` / `agent.thinking` with matching `id`)
  if (frameType === "agent.message" || frameType === "agent.thinking") {
    const id = readNonEmptyString(frame.id, frame.event_id);
    if (!id) return { state: current };
    return closeIds([id], frameType);
  }

  // 4. Terminal session/turn settlement closes any lingering previews on the thread
  if (
    frameType === "session.status_idle" ||
    frameType === "session.status_terminated" ||
    frameType === "session.error"
  ) {
    const threadId = readNonEmptyString(frame.session_thread_id, frame.thread_id);
    return closeOpenWhere(
      (_id, _stream, previewThread) => threadId === undefined || previewThread === threadId,
    );
  }

  return { state: current };
}
