import { answeredToolCallIds, requiresActionStopReason, toolResultIds, type WireEvent } from "./requires-action";

export interface WorkerPendingCall {
  toolCallId: string;
  execution?: "worker" | "client";
}

export interface EarlyCustomToolResultEvent {
  type: "user.custom_tool_result";
  custom_tool_use_id: string;
  content?: readonly { type: string; text?: string }[];
}

export interface WorkerToolResultEvent {
  type: "user.tool_result";
  tool_use_id: string;
  content?: unknown;
  is_error?: boolean;
  session_thread_id?: string;
}

/** Build the model-facing result for a durable public worker receipt. */
export function workerToolResultTranscript(
  result: WorkerToolResultEvent,
  options: { mcp?: boolean } = {},
): Record<string, unknown> {
  if (options.mcp) {
    return {
      type: "agent.mcp_tool_result",
      mcp_tool_use_id: result.tool_use_id,
      content: result.content,
      parent_event_id: result.tool_use_id,
      ...(result.is_error === true ? { is_error: true } : {}),
      ...(result.session_thread_id !== undefined && result.session_thread_id !== "sthr_primary"
        ? { session_thread_id: result.session_thread_id }
        : {}),
    };
  }
  return {
    type: "agent.tool_result",
    tool_use_id: result.tool_use_id,
    content: result.content,
    parent_event_id: result.tool_use_id,
    ...(result.is_error === true ? { is_error: true } : {}),
    ...(result.session_thread_id !== undefined && result.session_thread_id !== "sthr_primary"
      ? { session_thread_id: result.session_thread_id }
      : {}),
  };
}

export function customToolResultTranscript(result: {
  custom_tool_use_id: string;
  content?: readonly { type: string; text?: string }[];
}): Record<string, unknown> {
  return {
    type: "agent.tool_result",
    tool_use_id: result.custom_tool_use_id,
    content: (result.content ?? []).map((block) => block.type === "text" ? block.text ?? "" : "").join(""),
    parent_event_id: result.custom_tool_use_id,
    transcript_only: true,
  };
}

/** Select custom answers accepted while a durable worker is still running. */
export function acceptedEarlyCustomToolResults(
  events: readonly WireEvent[],
  batch: readonly WireEvent[],
  pendingCustomIds: ReadonlySet<string>,
  pending: readonly WorkerPendingCall[],
  answerRemaining: readonly string[] | null,
): EarlyCustomToolResultEvent[] {
  const knownCustomIds = new Set(events
    .filter((event) => event.type === "agent.custom_tool_use")
    .map((event) => event.id)
    .filter((id): id is string => typeof id === "string"));
  const hasPendingWorker = pending.some((call) => call.execution === "worker");
  if (answerRemaining !== null && !hasPendingWorker) return [];
  return batch.filter((event): event is WireEvent & EarlyCustomToolResultEvent =>
    event.type === "user.custom_tool_result" &&
    typeof event.custom_tool_use_id === "string" &&
    knownCustomIds.has(event.custom_tool_use_id) &&
    (pendingCustomIds.has(event.custom_tool_use_id) || hasPendingWorker));
}

export interface EarlyCustomContinuationPlan<T extends WorkerPendingCall = WorkerPendingCall> {
  transcripts: WireEvent[];
  pending: T[];
}

export function planEarlyCustomContinuation<T extends WorkerPendingCall>(
  events: readonly WireEvent[],
  batch: readonly WireEvent[],
  pendingCustomIds: ReadonlySet<string>,
  pending: readonly T[],
  answerRemaining: readonly string[] | null,
): EarlyCustomContinuationPlan<T> | null {
  const accepted = acceptedEarlyCustomToolResults(events, batch, pendingCustomIds, pending, answerRemaining);
  if (accepted.length === 0) return null;
  const answered = new Set(accepted.map((event) => event.custom_tool_use_id));
  return {
    transcripts: accepted.filter((event) => !toolUseIsAnswered(event.custom_tool_use_id, events))
      .map(customToolResultTranscript),
    pending: pending.filter((call) => !answered.has(call.toolCallId)),
  };
}

/** Model history filter for a custom answer admitted in the current batch. */
export function historyForRequiresAction(
  events: readonly WireEvent[],
  batch: readonly WireEvent[],
): WireEvent[] {
  const currentEventIds = new Set(batch
    .map((event) => event.id)
    .filter((id): id is string => typeof id === "string"));
  const currentCustomIds = new Set(batch
    .filter((event) => event.type === "user.custom_tool_result")
    .map((event) => event.custom_tool_use_id)
    .filter((id): id is string => typeof id === "string"));
  const priorCustomIds = new Set(events
    .filter((event) => event.type === "user.custom_tool_result" && !currentEventIds.has(event.id as string))
    .map((event) => event.custom_tool_use_id)
    .filter((id): id is string => typeof id === "string"));
  return events.filter((event) =>
    !(event.type === "user.tool_result" && currentEventIds.has(event.id as string)) &&
    !(event.type === "user.custom_tool_result" && currentEventIds.has(event.id as string)) &&
    !(event.type === "agent.tool_result" &&
      event.transcript_only === true &&
      typeof event.tool_use_id === "string" &&
      currentCustomIds.has(event.tool_use_id) &&
      !priorCustomIds.has(event.tool_use_id)),
  );
}

export function shouldAppendWorkerAgentResult(toolUseId: string, events: readonly WireEvent[]): boolean {
  const hasTranscript = events.some((event) =>
    (event.type === "agent.tool_result" && event.tool_use_id === toolUseId)
    || (event.type === "agent.mcp_tool_result" && event.mcp_tool_use_id === toolUseId));
  const hasWorkerAnswer = events.some((event) =>
    event.type === "user.tool_result" && event.tool_use_id === toolUseId);
  return !hasTranscript && hasWorkerAnswer;
}

export function missingWorkerToolResultTranscripts(
  batch: readonly WireEvent[],
  events: readonly WireEvent[],
): Record<string, unknown>[] {
  const existing = new Set<string>();
  const mcpUseIds = new Set<string>();
  for (const event of events) {
    if (event.type === "agent.tool_result" && typeof event.tool_use_id === "string") {
      existing.add(event.tool_use_id);
    } else if (event.type === "agent.mcp_tool_result" && typeof event.mcp_tool_use_id === "string") {
      existing.add(event.mcp_tool_use_id);
    } else if (event.type === "agent.mcp_tool_use" && typeof event.id === "string") {
      mcpUseIds.add(event.id);
    }
  }
  return batch
    .filter((event): event is WireEvent & WorkerToolResultEvent =>
      event.type === "user.tool_result" && typeof event.tool_use_id === "string")
    .filter((event) => !existing.has(event.tool_use_id))
    .map((event) => workerToolResultTranscript(event, { mcp: mcpUseIds.has(event.tool_use_id) }));
}

/** Whether an answer or custom receipt already closes a tool call. */
export function toolUseIsAnswered(toolUseId: string, events: readonly WireEvent[]): boolean {
  return toolResultIds(events).has(toolUseId) || events.some((event) =>
    event.type === "user.custom_tool_result" && event.custom_tool_use_id === toolUseId,
  );
}

/** Resolve pending worker/client calls after a durable worker result arrives. */
export function workerContinuationAction(
  events: readonly WireEvent[],
  pending: readonly WorkerPendingCall[],
): "waiting" | string[] | null {
  const answeredIds = answeredToolCallIds(events);
  const pendingWorkerCalls = pending.filter((call) => call.execution === "worker");
  if (pendingWorkerCalls.length > 0) return "waiting";

  const openMcpWorkerCall = events.some((event) =>
    event.type === "agent.mcp_tool_use" &&
    typeof event.id === "string" &&
    !answeredIds.has(event.id),
  );
  if (openMcpWorkerCall) return "waiting";

  const answeredCustomIds = new Set(events
    .filter((event) => event.type === "user.custom_tool_result")
    .map((event) => event.custom_tool_use_id)
    .filter((id): id is string => typeof id === "string"));
  const openCustomCalls = events
    .filter((event) => event.type === "agent.custom_tool_use")
    .map((event) => event.id)
    .filter((id): id is string => typeof id === "string")
    .filter((id) => !answeredIds.has(id) && !answeredCustomIds.has(id));
  const pendingClientCalls = pending
    .filter((call) => call.execution !== "worker")
    .map((call) => call.toolCallId);
  const clientCallIds = pendingClientCalls.length > 0 ? pendingClientCalls : openCustomCalls;
  return clientCallIds.length > 0 ? clientCallIds : null;
}

export interface WorkerContinuationPlan<T extends WorkerPendingCall = WorkerPendingCall> {
  pending: T[];
  action: "waiting" | string[] | null;
  customCallIds: string[];
  stopIds: "waiting" | string[] | null;
}

/** Resolve a batch of durable worker results without mutating session state. */
export function planWorkerContinuation<T extends WorkerPendingCall>(
  events: readonly WireEvent[],
  batch: readonly WireEvent[],
  pending: readonly T[],
): WorkerContinuationPlan<T> {
  const answered = new Set(batch
    .filter((event) => event.type === "user.tool_result")
    .map((event) => event.tool_use_id)
    .filter((id): id is string => typeof id === "string"));
  const pendingAfter = pending.filter((call) => !answered.has(call.toolCallId));
  const action = workerContinuationAction(events, pendingAfter);
  let turnStart = 0;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const candidate = events[index];
    if (
      candidate?.type === "session.status_idle" ||
      candidate?.type === "session.status_terminated"
    ) {
      turnStart = index + 1;
      break;
    }
  }
  const currentTurnEvents = events.slice(turnStart);
  const plan = {
    pending: pendingAfter,
    action,
    customCallIds: currentTurnEvents
      .filter((event) => event.type === "agent.custom_tool_use")
      .map((event) => event.id)
      .filter((id): id is string => typeof id === "string"),
  };
  return { ...plan, stopIds: workerContinuationStopIds(plan) };
}

export function workerContinuationStopIds<T extends WorkerPendingCall>(
  plan: Omit<WorkerContinuationPlan<T>, "stopIds">,
): "waiting" | string[] | null {
  if (plan.action === "waiting") return "waiting";
  if (plan.action !== null) return plan.action;
  return plan.customCallIds.length > 0 ? plan.customCallIds : null;
}

export interface WorkerContinuationIdleEvent {
  type: "session.status_idle";
  stop_reason: { type: "requires_action"; event_ids: string[] };
}

export function workerContinuationIdleEvent(stopIds: readonly string[]): WorkerContinuationIdleEvent {
  return { type: "session.status_idle", stop_reason: requiresActionStopReason(stopIds) };
}

export interface AcceptedWorkerBatchPlan<T extends WorkerPendingCall = WorkerPendingCall> {
  hasWorkerResult: boolean;
  earlyCustom: EarlyCustomContinuationPlan<T> | null;
  worker: WorkerContinuationPlan<T> | null;
}

export function planAcceptedWorkerBatch<T extends WorkerPendingCall>(
  events: readonly WireEvent[],
  batch: readonly WireEvent[],
  pendingCustomIds: ReadonlySet<string>,
  pending: readonly T[],
  answerRemaining: readonly string[] | null,
): AcceptedWorkerBatchPlan<T> {
  const hasWorkerResult = batch.some((event) => event.type === "user.tool_result");
  return {
    hasWorkerResult,
    earlyCustom: planEarlyCustomContinuation(events, batch, pendingCustomIds, pending, answerRemaining),
    worker: hasWorkerResult ? planWorkerContinuation(events, batch, pending) : null,
  };
}

export interface PendingWorkerCallEvent {
  type?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
}

/** Convert a harness tool-use event into the durable pending-call shape. */
export function pendingCallFromEvent(
  event: PendingWorkerCallEvent,
  pendingDispatches: ReadonlySet<string>,
): (WorkerPendingCall & { toolName: string; args: Record<string, unknown> }) | null {
  if ((event.type !== "agent.tool_use" && event.type !== "agent.custom_tool_use" && event.type !== "agent.mcp_tool_use") ||
      typeof event.id !== "string" || typeof event.name !== "string") return null;
  return {
    toolCallId: event.id,
    toolName: event.name,
    args: event.input ?? {},
    execution: pendingDispatches.has(event.id) ? "worker" : "client",
  };
}

function eventThreadId(event: WireEvent): string {
  const camel = event.sessionThreadId;
  const snake = event.session_thread_id;
  if (typeof camel === "string" && camel.length > 0) return camel;
  if (typeof snake === "string" && snake.length > 0) return snake;
  return "sthr_primary";
}

function stopReasonType(event: WireEvent): string | undefined {
  const stop = (event.stop_reason ?? event.stopReason) as { type?: unknown } | undefined;
  return typeof stop?.type === "string" ? stop.type : undefined;
}

export interface OpenBatchToolCalls {
  /** Built-in tool calls currently awaiting a durable worker `user.tool_result`. */
  workerIds: string[];
  /** Custom tools or unconfirmed `ask` calls awaiting client input. */
  clientIds: string[];
  /** All custom tool call ids emitted in the current open turn (for CMA requires_action parity). */
  turnCustomIds: string[];
}

/**
 * Derive open worker and client tool calls purely from canonical Session events
 * for `threadId`. Survives control-plane restarts without in-memory pending maps.
 */
export function openBatchToolCalls(
  events: readonly WireEvent[],
  threadId = "sthr_primary",
): OpenBatchToolCalls {
  const lane = events.filter((event) => eventThreadId(event) === threadId);
  let startIndex = 0;
  for (let index = lane.length - 1; index >= 0; index -= 1) {
    const event = lane[index]!;
    if (event.type === "session.status_idle" || event.type === "session.thread_status_idle") {
      const stopType = stopReasonType(event);
      if (stopType !== "requires_action") {
        startIndex = index + 1;
        break;
      }
    }
    if (event.type === "session.status_terminated" || event.type === "session.thread_status_terminated") {
      startIndex = index + 1;
      break;
    }
  }
  const active = lane.slice(startIndex);
  const closedByResult = new Set<string>();
  const confirmedAllow = new Set<string>();
  const confirmedDeny = new Set<string>();
  const unknownRetryIds = new Set<string>();
  const turnCustomIds: string[] = [];
  const calls: Array<{ id: string; kind: "tool" | "custom" | "mcp"; ask: boolean }> = [];
  const seenIds = new Set<string>();

  for (const event of active) {
    if (event.type === "session.warning" && event.source === "tool_outcome_unknown") {
      const details = event.details as Record<string, unknown> | undefined;
      const retryId = details?.retry_request_id ?? details?.retryRequestId;
      if (typeof retryId === "string" && details?.outcome === "dispatched_unknown") {
        unknownRetryIds.add(retryId);
      }
      continue;
    }
    if (event.type === "agent.tool_result" || event.type === "user.tool_result") {
      const id = event.tool_use_id ?? event.toolUseId;
      if (typeof id === "string") closedByResult.add(id);
    } else if (event.type === "agent.mcp_tool_result") {
      const id = event.mcp_tool_use_id ?? event.mcpToolUseId;
      if (typeof id === "string") closedByResult.add(id);
    } else if (event.type === "user.custom_tool_result") {
      const id = event.custom_tool_use_id ?? event.customToolUseId;
      if (typeof id === "string") closedByResult.add(id);
    } else if (event.type === "user.tool_confirmation") {
      const id = event.tool_use_id ?? event.toolUseId;
      if (typeof id === "string") {
        if (event.result === "allow") confirmedAllow.add(id);
        else if (event.result === "deny") confirmedDeny.add(id);
      }
    } else if (event.type === "agent.tool_use" && typeof event.id === "string") {
      if (!seenIds.has(event.id)) {
        seenIds.add(event.id);
        const perm = event.evaluated_permission ?? event.evaluatedPermission;
        calls.push({ id: event.id, kind: "tool", ask: perm === "ask" });
      }
    } else if (event.type === "agent.custom_tool_use" && typeof event.id === "string") {
      if (!seenIds.has(event.id)) {
        seenIds.add(event.id);
        turnCustomIds.push(event.id);
        calls.push({ id: event.id, kind: "custom", ask: true });
      }
    } else if (event.type === "agent.mcp_tool_use" && typeof event.id === "string") {
      if (!seenIds.has(event.id)) {
        seenIds.add(event.id);
        const perm = event.evaluated_permission ?? event.evaluatedPermission;
        calls.push({ id: event.id, kind: "mcp", ask: perm === "ask" });
      }
    }
  }

  const workerIds: string[] = [];
  const clientIds: string[] = [];
  for (const call of calls) {
    if (closedByResult.has(call.id) || confirmedDeny.has(call.id)) continue;
    const requiresClientApproval = call.ask || unknownRetryIds.has(call.id);
    if (call.kind === "custom") {
      clientIds.push(call.id);
    } else if (call.kind === "tool") {
      if (requiresClientApproval && !confirmedAllow.has(call.id)) clientIds.push(call.id);
      else workerIds.push(call.id);
    } else if (call.kind === "mcp") {
      if (requiresClientApproval && !confirmedAllow.has(call.id)) clientIds.push(call.id);
      else workerIds.push(call.id);
    }
  }
  return { workerIds, clientIds, turnCustomIds };
}

/** Open built-in / approved tool calls waiting on a durable worker result. */
export function openWorkerToolCallIds(
  events: readonly WireEvent[],
  threadId = "sthr_primary",
): string[] {
  return openBatchToolCalls(events, threadId).workerIds;
}

/** Open client-owned tool calls (custom tools or unconfirmed `ask` calls). */
export function openClientActionIds(
  events: readonly WireEvent[],
  threadId = "sthr_primary",
): string[] {
  return openBatchToolCalls(events, threadId).clientIds;
}
