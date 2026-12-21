export type ManagedDeltaStream = "agent.message" | "agent.thinking";

export const PRIMARY_THREAD_ID = "sthr_primary";

export interface ManagedDeltaState {
  /** Open preview stream kind keyed by event / message / thinking id. */
  kinds: Map<string, ManagedDeltaStream>;
  /** Materialized preview text per open id (blocks joined in ascending index order). */
  text: Map<string, string>;
  /** Content blocks per open id keyed by CMA `delta.index` (default `0`). */
  blocks?: Map<string, Map<number, string>>;
  /** Normalized thread id per open preview id (default `"sthr_primary"`). */
  threads?: Map<string, string>;
  /** Producing `span.model_request_start` id bound to each open preview when observed. */
  requests?: Map<string, string>;
  /** Active (unclosed) `span.model_request_start` ids per thread, in start order. */
  activeRequestsByThread?: Map<string, string[]>;
  /** Thread lookup for observed `span.model_request_start` ids. */
  requestThreads?: Map<string, string>;
  /** Closed or canonicalized event ids — late deltas or duplicate starts cannot resurrect them. */
  closed?: Set<string>;
}

export interface ManagedDeltaClosedEntry {
  stream: ManagedDeltaStream;
  id: string;
  threadId: string;
}

export type ManagedDeltaAction =
  | { type: "open"; stream: ManagedDeltaStream; id: string; threadId: string }
  | {
      type: "append";
      stream: ManagedDeltaStream;
      id: string;
      index: number;
      text: string;
      content: string;
      threadId: string;
    }
  | { type: "close"; stream: ManagedDeltaStream; id: string; threadId: string }
  | { type: "close_many"; closed: ManagedDeltaClosedEntry[] };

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

/** True for ephemeral preview frames that must never be appended to canonical event history. */
export function isEphemeralDeltaFrameType(type: string): boolean {
  return (
    type === "event_start"
    || type === "event_delta"
    || type === "event_end"
    || type === "agent.message_stream_start"
    || type === "agent.message_chunk"
    || type === "agent.message_stream_end"
    || type === "agent.thinking_stream_start"
    || type === "agent.thinking_chunk"
    || type === "agent.thinking_stream_end"
  );
}

export function reduceManagedDeltaFrame(
  current: ManagedDeltaState,
  frame: Record<string, unknown>,
): { state: ManagedDeltaState; action?: ManagedDeltaAction } {
  const frameType = typeof frame.type === "string" ? frame.type : "";
  if (!frameType) return { state: current };

  const kinds = new Map(current.kinds);
  const text = new Map(current.text);
  const blocks = cloneBlocks(current.blocks, current.text);
  const threads = new Map(current.threads ?? []);
  const requests = new Map(current.requests ?? []);
  const activeRequestsByThread = cloneActiveRequests(current.activeRequestsByThread);
  const requestThreads = new Map(current.requestThreads ?? []);
  const closed = new Set(current.closed ?? []);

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
  ): { state: ManagedDeltaState; action?: ManagedDeltaAction } => {
    const closedEntries: ManagedDeltaClosedEntry[] = [];
    let mutated = false;
    for (const id of ids) {
      if (!closed.has(id)) {
        closed.add(id);
        mutated = true;
      }
      const stream = kinds.get(id);
      if (stream !== undefined && (expectedStream === undefined || stream === expectedStream)) {
        const threadId = threads.get(id) ?? PRIMARY_THREAD_ID;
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
    predicate: (id: string, stream: ManagedDeltaStream, threadId: string, requestId: string | undefined) => boolean,
    alwaysMarkMutated = false,
  ): { state: ManagedDeltaState; action?: ManagedDeltaAction } => {
    const matched: string[] = [];
    for (const [id, stream] of kinds) {
      const threadId = threads.get(id) ?? PRIMARY_THREAD_ID;
      const requestId = requests.get(id);
      if (predicate(id, stream, threadId, requestId)) matched.push(id);
    }
    if (matched.length === 0) {
      return alwaysMarkMutated ? { state: nextState() } : { state: current };
    }
    return closeIds(matched);
  };

  // 1. Model request span tracking (enables request-scoped and thread-scoped cleanup).
  if (frameType === "span.model_request_start") {
    const requestId = readNonEmptyString(frame.id);
    if (!requestId) return { state: current };
    const threadId = readThreadId(frame);
    const active = activeRequestsByThread.get(threadId) ?? [];
    if (!active.includes(requestId)) {
      active.push(requestId);
      activeRequestsByThread.set(threadId, active);
    }
    requestThreads.set(requestId, threadId);
    return { state: nextState() };
  }

  // Per CMA contract: a model request that ends early (error or interrupt)
  // produces no buffered agent.message/agent.thinking — its terminal
  // span.model_request_end closes any preview belonging to that request
  // without clobbering sibling threads or concurrent model requests.
  if (frameType === "span.model_request_end") {
    const explicitRequestId = readModelRequestStartId(frame);
    const explicitThreadId = readExplicitThreadId(frame);
    const threadId =
      explicitThreadId
      ?? (explicitRequestId ? requestThreads.get(explicitRequestId) : undefined)
      ?? PRIMARY_THREAD_ID;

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
      // Mid-stream join before span.model_request_start was seen: only close
      // untagged previews on the same thread; never touch previews bound to
      // another tracked request or another thread.
      return previewReq === undefined && previewThread === threadId;
    }, spanMutated);
  }

  // 2. CMA official v2 streaming preview: event_start / event_delta.
  if (frameType === "event_start" && isRecord(frame.event)) {
    const id = readNonEmptyString(frame.event.id);
    const stream = frame.event.type;
    if (id && (stream === "agent.message" || stream === "agent.thinking")) {
      if (closed.has(id) || kinds.has(id)) return { state: current };
      const threadId = readThreadId(frame, frame.event);
      const requestId =
        readModelRequestStartId(frame, frame.event)
        ?? activeRequestsByThread.get(threadId)?.at(-1);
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
    frameType === "event_delta"
    && typeof frame.event_id === "string"
    && isRecord(frame.delta)
    && isRecord(frame.delta.content)
    && frame.delta.type === "content_delta"
    && frame.delta.content.type === "text"
    && typeof frame.delta.content.text === "string"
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
    const threadId = threads.get(id) ?? PRIMARY_THREAD_ID;
    return {
      state: nextState(),
      action: { type: "append", stream, id, index, text: delta, content, threadId },
    };
  }

  // 3. Legacy OpenMA chunk streams: unify under the same block/closed/thread state.
  if (
    frameType === "agent.message_stream_start"
    || frameType === "agent.thinking_stream_start"
  ) {
    const stream: ManagedDeltaStream =
      frameType === "agent.message_stream_start" ? "agent.message" : "agent.thinking";
    const id =
      stream === "agent.message"
        ? readNonEmptyString(frame.message_id, frame.messageId)
        : readNonEmptyString(frame.thinking_id, frame.thinkingId);
    if (!id || closed.has(id) || kinds.has(id)) return { state: current };
    const threadId = readThreadId(frame);
    const requestId =
      readModelRequestStartId(frame) ?? activeRequestsByThread.get(threadId)?.at(-1);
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

  if (
    (frameType === "agent.message_chunk" || frameType === "agent.thinking_chunk")
    && typeof frame.delta === "string"
  ) {
    const stream: ManagedDeltaStream =
      frameType === "agent.message_chunk" ? "agent.message" : "agent.thinking";
    const id =
      stream === "agent.message"
        ? readNonEmptyString(frame.message_id, frame.messageId)
        : readNonEmptyString(frame.thinking_id, frame.thinkingId);
    if (!id || closed.has(id)) return { state: current };
    let threadId = threads.get(id);
    if (!kinds.has(id)) {
      threadId = readThreadId(frame);
      const requestId =
        readModelRequestStartId(frame) ?? activeRequestsByThread.get(threadId)?.at(-1);
      kinds.set(id, stream);
      blocks.set(id, new Map());
      threads.set(id, threadId);
      if (requestId !== undefined) requests.set(id, requestId);
    }
    const index = normalizeBlockIndex(frame.index);
    const delta = frame.delta;
    const eventBlocks = new Map(blocks.get(id) ?? []);
    eventBlocks.set(index, `${eventBlocks.get(index) ?? ""}${delta}`);
    blocks.set(id, eventBlocks);
    const content = materializeBlocks(eventBlocks);
    text.set(id, content);
    return {
      state: nextState(),
      action: {
        type: "append",
        stream,
        id,
        index,
        text: delta,
        content,
        threadId: threadId ?? PRIMARY_THREAD_ID,
      },
    };
  }

  if (
    frameType === "agent.message_stream_end"
    || frameType === "agent.thinking_stream_end"
  ) {
    const stream: ManagedDeltaStream =
      frameType === "agent.message_stream_end" ? "agent.message" : "agent.thinking";
    const id =
      stream === "agent.message"
        ? readNonEmptyString(frame.message_id, frame.messageId)
        : readNonEmptyString(frame.thinking_id, frame.thinkingId);
    if (!id) return { state: current };
    // On aborted/errored stream_end, close immediately — under CMA and failure
    // paths no buffered agent.message/agent.thinking is guaranteed to follow.
    // On normal completion, keep holding briefly until the canonical event (or
    // terminal span.model_request_end) reconciles it cleanly without flashing.
    if (isAbortedOrErroredEnd(frame)) {
      return closeIds([id], stream);
    }
    return { state: current };
  }

  // 4. Canonical buffered events: reconcile and seal ids against late deltas.
  if (frameType === "agent.message" || frameType === "agent.thinking") {
    const stream: ManagedDeltaStream = frameType;
    const ids = collectCandidateIds(
      frame.id,
      frame.event_id,
      stream === "agent.message" ? frame.message_id : frame.thinking_id,
      stream === "agent.message" ? frame.messageId : frame.thinkingId,
    );
    if (ids.length > 0) {
      return closeIds(ids, stream);
    }
    if (stream === "agent.thinking") {
      const threadId = readThreadId(frame);
      return closeOpenWhere(
        (_id, openStream, previewThread) =>
          openStream === "agent.thinking" && previewThread === threadId,
      );
    }
    return { state: current };
  }

  // 5. Fallback lifecycle settlement if a transport omits span.model_request_end.
  if (
    frameType === "session.status_terminated"
    || frameType === "session.terminated"
    || frameType === "session.deleted"
  ) {
    const hadActive = activeRequestsByThread.size > 0 || requestThreads.size > 0;
    activeRequestsByThread.clear();
    requestThreads.clear();
    return closeOpenWhere(() => true, hadActive);
  }

  if (
    frameType === "session.status_idle"
    || frameType === "session.idle"
    || frameType === "session.status_rescheduled"
    || frameType === "session.rescheduled"
  ) {
    const cleared = clearThreadRequests(activeRequestsByThread, requestThreads, PRIMARY_THREAD_ID);
    return closeOpenWhere(
      (_id, _stream, previewThread) => previewThread === PRIMARY_THREAD_ID,
      cleared,
    );
  }

  if (
    frameType === "session.thread_status_idle"
    || frameType === "session.thread_status_rescheduled"
    || frameType === "session.thread_status_terminated"
  ) {
    const threadId = readThreadId(frame);
    const cleared = clearThreadRequests(activeRequestsByThread, requestThreads, threadId);
    return closeOpenWhere(
      (_id, _stream, previewThread) => previewThread === threadId,
      cleared,
    );
  }

  if (frameType === "session.error") {
    const explicitThreadId = readExplicitThreadId(frame);
    const retryStatus = readRetryStatus(frame);
    if (retryStatus === "terminal" && (!explicitThreadId || explicitThreadId === PRIMARY_THREAD_ID)) {
      const hadActive = activeRequestsByThread.size > 0 || requestThreads.size > 0;
      activeRequestsByThread.clear();
      requestThreads.clear();
      return closeOpenWhere(() => true, hadActive);
    }
    const threadId = explicitThreadId ?? PRIMARY_THREAD_ID;
    const cleared = clearThreadRequests(activeRequestsByThread, requestThreads, threadId);
    return closeOpenWhere(
      (_id, _stream, previewThread) => previewThread === threadId,
      cleared,
    );
  }

  return { state: current };
}

function cloneBlocks(
  blocks: Map<string, Map<number, string>> | undefined,
  fallbackText: Map<string, string>,
): Map<string, Map<number, string>> {
  const next = new Map<string, Map<number, string>>();
  if (blocks) {
    for (const [id, inner] of blocks) {
      next.set(id, new Map(inner));
    }
    return next;
  }
  for (const [id, value] of fallbackText) {
    const inner = new Map<number, string>();
    if (value.length > 0) inner.set(0, value);
    next.set(id, inner);
  }
  return next;
}

function cloneActiveRequests(
  active: Map<string, string[]> | undefined,
): Map<string, string[]> {
  const next = new Map<string, string[]>();
  if (!active) return next;
  for (const [threadId, ids] of active) {
    next.set(threadId, [...ids]);
  }
  return next;
}

function clearThreadRequests(
  activeRequestsByThread: Map<string, string[]>,
  requestThreads: Map<string, string>,
  threadId: string,
): boolean {
  const active = activeRequestsByThread.get(threadId);
  if (!active) return false;
  for (const reqId of active) requestThreads.delete(reqId);
  activeRequestsByThread.delete(threadId);
  return true;
}

function materializeBlocks(eventBlocks: ReadonlyMap<number, string>): string {
  return [...eventBlocks.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, value]) => value)
    .filter((value) => value.length > 0)
    .join("\n");
}

function normalizeBlockIndex(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : 0;
}

function readNonEmptyString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

function collectCandidateIds(...values: unknown[]): string[] {
  const ids: string[] = [];
  for (const value of values) {
    if (typeof value === "string" && value.length > 0 && !ids.includes(value)) {
      ids.push(value);
    }
  }
  return ids;
}

function readExplicitThreadId(
  frame: Record<string, unknown>,
  nested?: Record<string, unknown>,
): string | undefined {
  const data = isRecord(frame.data) ? frame.data : undefined;
  return readNonEmptyString(
    frame.session_thread_id,
    frame.sessionThreadId,
    nested?.session_thread_id,
    nested?.sessionThreadId,
    data?.session_thread_id,
    data?.sessionThreadId,
  );
}

function readThreadId(
  frame: Record<string, unknown>,
  nested?: Record<string, unknown>,
): string {
  return readExplicitThreadId(frame, nested) ?? PRIMARY_THREAD_ID;
}

function readModelRequestStartId(
  frame: Record<string, unknown>,
  nested?: Record<string, unknown>,
): string | undefined {
  const data = isRecord(frame.data) ? frame.data : undefined;
  return readNonEmptyString(
    frame.model_request_start_id,
    frame.modelRequestStartId,
    nested?.model_request_start_id,
    nested?.modelRequestStartId,
    data?.model_request_start_id,
    data?.modelRequestStartId,
  );
}

function isAbortedOrErroredEnd(frame: Record<string, unknown>): boolean {
  return (
    frame.status === "aborted"
    || frame.status === "error"
    || frame.status === "failed"
    || frame.status === "interrupted"
    || frame.aborted === true
    || frame.is_error === true
    || frame.isError === true
  );
}

function readRetryStatus(frame: Record<string, unknown>): string | undefined {
  const errorObj = isRecord(frame.error) ? frame.error : undefined;
  const dataObj = isRecord(frame.data) ? frame.data : undefined;
  const dataErrorObj = dataObj && isRecord(dataObj.error) ? dataObj.error : undefined;
  const raw =
    errorObj?.retry_status
    ?? errorObj?.retryStatus
    ?? dataObj?.retry_status
    ?? dataErrorObj?.retry_status
    ?? frame.retry_status;
  return isRecord(raw) && typeof raw.type === "string"
    ? raw.type
    : typeof raw === "string"
      ? raw
      : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
