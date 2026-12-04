/**
 * Pure, storage-independent Event-Sourced Session Projection & Decision Kernel (ADR 0018).
 *
 * Zero I/O, zero platform imports (`node:*`, `cloudflare:*`, SQL). Directly portable
 * to a Sans-I/O Rust -> WASM (`wasm32-unknown-unknown`) kernel.
 *
 * Invariant: Event Log is the sole Ground Truth. Truncating all projection tables
 * and replaying committed events `seq = 1..N` through `foldSessionEvent` produces
 * byte-identical projection state and scheduling decisions.
 */

import type { ToolExecutionConcurrency } from "./tool-dispatch";

export type SessionThreadPhase =
  | "idle"
  | "running"
  | "parked_worker"
  | "requires_action"
  | "terminated";

export type SessionThreadReadyKind =
  | "none"
  | "model"
  | "outcome"
  | "compact";

export type SessionOpenCallKind = "tool" | "custom" | "mcp" | "host_orch";

export type SessionOpenCallLane = "worker" | "client" | "confirm";

export type SessionOpenCallState =
  | "pending_confirm"
  | "queued"
  | "claimed"
  | "held"
  | "completed_unpublished"
  | "unknown_outcome";

export interface SessionUsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
}

export interface SessionThreadProjection {
  workspaceId: string;
  sessionId: string;
  threadId: string;
  /** Highest committed event `seq` folded into this row. */
  appliedSeq: number;
  phase: SessionThreadPhase;
  /** Latest `agent.thread_context_compacted` event `seq`; prompt assembly reads `seq >= lastCompactedSeq`. */
  lastCompactedSeq: number;
  activeOutcomeId: string | null;
  activeOutcomeEventId: string | null;
  activeOutcomeSeq: number | null;
  activeOutcomeIteration: number;
  openWorkerCount: number;
  openClientCount: number;
  openUnknownCount: number;
  lastStatusType: "running" | "idle" | "rescheduled" | "terminated" | null;
  lastStatusSeq: number;
  lastIdleStopReasonType: string | null;
  /** Custom tool call IDs emitted in the current open turn (cleared on terminal idle/terminated). */
  turnCustomIds: string[];
  /** `tool_use_id`s with a `tool_outcome_unknown` warning emitted in the current open turn. */
  unknownWarningToolIds: string[];
  /** Next runnable single-lane work item for Model/Outcome/Compaction slot runners. */
  readyKind: SessionThreadReadyKind;
  readyAtMs: number | null;
  interruptRequestedSeq: number | null;
  usage: SessionUsageTotals;
}

export interface SessionOpenCall {
  workspaceId: string;
  sessionId: string;
  threadId: string;
  callId: string;
  callKind: SessionOpenCallKind;
  lane: SessionOpenCallLane;
  state: SessionOpenCallState;
  toolName: string;
  toolUseSeq: number;
  batchSeq: number;
  concurrency: ToolExecutionConcurrency;
  resourceKey?: string;
  externalHandle?: string;
  /** True once a public `user.tool_result` receipt has been appended before canonical `agent.tool_result`. */
  hasUserToolResult?: boolean;
  /** True if the call requires client approval (`ask` or `dispatched_unknown` retry) and has not been allowed yet. */
  requiresApproval?: boolean;
}

export interface SessionProjectionState {
  thread: SessionThreadProjection;
  /** Currently open calls keyed by `callId`, kept in admission order (`toolUseSeq ASC`). */
  openCalls: Map<string, SessionOpenCall>;
}

/** Normalized event shape accepted by `foldSessionEvent` (works for both wire snake_case and application camelCase events). */
export interface SessionProjectionEvent {
  seq: number;
  id?: string;
  type: string;
  threadId?: string;
  session_thread_id?: string;
  sessionThreadId?: string;
  processedAtMs?: number;
  /** Tool call / result identifiers. */
  name?: string;
  tool_use_id?: string;
  toolUseId?: string;
  custom_tool_use_id?: string;
  customToolUseId?: string;
  mcp_tool_use_id?: string;
  mcpToolUseId?: string;
  /** Permission & confirmation fields. */
  evaluated_permission?: string;
  evaluatedPermission?: string;
  result?: string;
  /** Tool dispatch hints optionally carried on tool events. */
  concurrency?: ToolExecutionConcurrency;
  resource_key?: string;
  resourceKey?: string;
  call_kind?: SessionOpenCallKind;
  callKind?: SessionOpenCallKind;
  external_handle?: string;
  externalHandle?: string;
  /** Outcome fields. */
  outcome_id?: string;
  outcomeId?: string;
  iteration?: number;
  /** Status / stop reason / warning / usage fields. */
  stop_reason?: { type?: string };
  stopReason?: { type?: string };
  source?: string;
  details?: Record<string, unknown>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
  };
  /** When true on `user.define_outcome`, immediately marks `readyKind = 'model'` (Node semantics); false leaves readyKind unchanged until `user.message` (CF OMA semantics). */
  defineOutcomeTriggersTurn?: boolean;
}

export interface SessionProjectionDelta {
  applied: boolean;
  thread: SessionThreadProjection;
  upsertedCalls: SessionOpenCall[];
  deletedCallIds: string[];
  wakeTargets: Array<"model" | "tool" | "outcome" | "env_dispatcher">;
}

export type SessionStepDecision =
  | { type: "call_model"; threadId: string; fromSeq: number }
  | { type: "evaluate_outcome"; threadId: string; outcomeId: string; iteration: number }
  | { type: "compact"; threadId: string; fromSeq: number }
  | { type: "await_tools"; threadId: string; workerCallIds: string[]; heldCallIds: string[] }
  | { type: "await_client"; threadId: string; clientCallIds: string[] }
  | { type: "idle"; threadId: string }
  | { type: "terminated"; threadId: string };

export const PRIMARY_SESSION_THREAD_ID = "sthr_primary";

const TERMINAL_OUTCOME_RESULTS = new Set([
  "satisfied",
  "max_iterations_reached",
  "failed",
  "interrupted",
]);

export function projectionEventThreadId(event: {
  threadId?: string;
  sessionThreadId?: string;
  session_thread_id?: string;
}): string {
  if (typeof event.threadId === "string" && event.threadId.length > 0) return event.threadId;
  if (typeof event.sessionThreadId === "string" && event.sessionThreadId.length > 0) return event.sessionThreadId;
  if (typeof event.session_thread_id === "string" && event.session_thread_id.length > 0) return event.session_thread_id;
  return PRIMARY_SESSION_THREAD_ID;
}

export function emptySessionThreadProjection(scope: {
  workspaceId: string;
  sessionId: string;
  threadId?: string;
}): SessionThreadProjection {
  return {
    workspaceId: scope.workspaceId,
    sessionId: scope.sessionId,
    threadId: scope.threadId ?? PRIMARY_SESSION_THREAD_ID,
    appliedSeq: 0,
    phase: "idle",
    lastCompactedSeq: 0,
    activeOutcomeId: null,
    activeOutcomeEventId: null,
    activeOutcomeSeq: null,
    activeOutcomeIteration: 0,
    openWorkerCount: 0,
    openClientCount: 0,
    openUnknownCount: 0,
    lastStatusType: null,
    lastStatusSeq: 0,
    lastIdleStopReasonType: null,
    turnCustomIds: [],
    unknownWarningToolIds: [],
    readyKind: "none",
    readyAtMs: null,
    interruptRequestedSeq: null,
    usage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    },
  };
}

export function emptySessionProjectionState(scope: {
  workspaceId: string;
  sessionId: string;
  threadId?: string;
}): SessionProjectionState {
  return {
    thread: emptySessionThreadProjection(scope),
    openCalls: new Map(),
  };
}

export function cloneSessionProjectionState(state: SessionProjectionState): SessionProjectionState {
  const openCalls = new Map<string, SessionOpenCall>();
  for (const [id, call] of state.openCalls) {
    openCalls.set(id, { ...call });
  }
  return {
    thread: {
      ...state.thread,
      turnCustomIds: [...state.thread.turnCustomIds],
      unknownWarningToolIds: [...state.thread.unknownWarningToolIds],
      usage: { ...state.thread.usage },
    },
    openCalls,
  };
}

function recomputeOpenCounts(thread: SessionThreadProjection, openCalls: ReadonlyMap<string, SessionOpenCall>): void {
  let openWorker = 0;
  let openClient = 0;
  let openUnknown = 0;
  for (const call of openCalls.values()) {
    if (call.state === "unknown_outcome") {
      openUnknown += 1;
    }
    if (call.hasUserToolResult) continue;
    if (call.callKind === "custom") {
      openClient += 1;
    } else if (call.callKind === "tool") {
      if (call.requiresApproval || call.lane === "confirm" || call.lane === "client") {
        openClient += 1;
      } else {
        openWorker += 1;
      }
    } else if (call.callKind === "mcp") {
      if (call.requiresApproval || call.lane === "confirm" || call.lane === "client") {
        openClient += 1;
      }
    } else if (call.callKind === "host_orch") {
      if (call.requiresApproval || call.lane === "confirm" || call.lane === "client") {
        openClient += 1;
      }
    }
  }
  thread.openWorkerCount = openWorker;
  thread.openClientCount = openClient;
  thread.openUnknownCount = openUnknown;
}

function stopReasonTypeOf(event: SessionProjectionEvent): string | null {
  const stop = event.stop_reason ?? event.stopReason;
  return typeof stop?.type === "string" ? stop.type : null;
}

function toolUseIdOf(event: SessionProjectionEvent): string | null {
  const id = event.tool_use_id ?? event.toolUseId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

function customToolUseIdOf(event: SessionProjectionEvent): string | null {
  const id = event.custom_tool_use_id ?? event.customToolUseId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

function mcpToolUseIdOf(event: SessionProjectionEvent): string | null {
  const id = event.mcp_tool_use_id ?? event.mcpToolUseId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

function outcomeIdOf(event: SessionProjectionEvent): string | null {
  const id = event.outcome_id ?? event.outcomeId;
  return typeof id === "string" && id.length > 0 ? id : null;
}

/**
 * Pure deterministic reducer: fold one committed Event Log event into a
 * thread's projection state. Idempotent on `event.seq <= state.thread.appliedSeq`.
 */
export function foldSessionEvent(
  state: SessionProjectionState,
  event: SessionProjectionEvent,
): { next: SessionProjectionState; delta: SessionProjectionDelta } {
  const eventThread = projectionEventThreadId(event);
  if (eventThread !== state.thread.threadId || event.seq <= state.thread.appliedSeq) {
    return {
      next: state,
      delta: {
        applied: false,
        thread: state.thread,
        upsertedCalls: [],
        deletedCallIds: [],
        wakeTargets: [],
      },
    };
  }

  const next = cloneSessionProjectionState(state);
  const { thread, openCalls } = next;
  const upsertedCalls: SessionOpenCall[] = [];
  const deletedCallIds: string[] = [];
  const wakeTargets = new Set<"model" | "tool" | "outcome" | "env_dispatcher">();
  const nowMs = event.processedAtMs ?? null;

  thread.appliedSeq = event.seq;

  switch (event.type) {
    case "user.message": {
      if (thread.phase !== "terminated") {
        // A new user message supersedes any earlier active outcome.
        thread.activeOutcomeId = null;
        thread.activeOutcomeEventId = null;
        thread.activeOutcomeSeq = null;
        thread.activeOutcomeIteration = 0;
        if (thread.openWorkerCount === 0 && thread.openClientCount === 0) {
          thread.phase = "running";
          thread.readyKind = "model";
          thread.readyAtMs = nowMs;
          wakeTargets.add("model");
        }
      }
      break;
    }

    case "user.define_outcome": {
      if (thread.phase !== "terminated") {
        const outcomeId = outcomeIdOf(event);
        if (outcomeId !== null) {
          thread.activeOutcomeId = outcomeId;
          thread.activeOutcomeEventId = event.id ?? null;
          thread.activeOutcomeSeq = event.seq;
          thread.activeOutcomeIteration = 0;
          if (event.defineOutcomeTriggersTurn !== false && thread.openWorkerCount === 0 && thread.openClientCount === 0) {
            thread.phase = "running";
            thread.readyKind = "model";
            thread.readyAtMs = nowMs;
            wakeTargets.add("model");
          }
        }
      }
      break;
    }

    case "agent.tool_use": {
      if (typeof event.id === "string" && event.id.length > 0 && !openCalls.has(event.id)) {
        const perm = event.evaluated_permission ?? event.evaluatedPermission;
        const requiresApproval = perm === "ask";
        const kind = event.call_kind ?? event.callKind ?? "tool";
        const lane: SessionOpenCallLane = requiresApproval
          ? "confirm"
          : kind === "host_orch"
            ? "client"
            : "worker";
        const call: SessionOpenCall = {
          workspaceId: thread.workspaceId,
          sessionId: thread.sessionId,
          threadId: thread.threadId,
          callId: event.id,
          callKind: kind,
          lane,
          state: requiresApproval ? "pending_confirm" : "queued",
          toolName: event.name ?? "unknown",
          toolUseSeq: event.seq,
          batchSeq: thread.lastStatusSeq + 1,
          concurrency: event.concurrency ?? "exclusive",
          ...((event.resource_key ?? event.resourceKey) !== undefined
            ? { resourceKey: event.resource_key ?? event.resourceKey }
            : {}),
          requiresApproval,
        };
        openCalls.set(call.callId, call);
        upsertedCalls.push(call);
        recomputeOpenCounts(thread, openCalls);
        if (lane === "worker") {
          thread.phase = "parked_worker";
          thread.readyKind = "none";
          wakeTargets.add("tool");
          wakeTargets.add("env_dispatcher");
        }
      }
      break;
    }

    case "agent.custom_tool_use": {
      if (typeof event.id === "string" && event.id.length > 0) {
        if (!thread.turnCustomIds.includes(event.id)) {
          thread.turnCustomIds.push(event.id);
        }
        if (!openCalls.has(event.id)) {
          const call: SessionOpenCall = {
            workspaceId: thread.workspaceId,
            sessionId: thread.sessionId,
            threadId: thread.threadId,
            callId: event.id,
            callKind: "custom",
            lane: "client",
            state: "pending_confirm",
            toolName: event.name ?? "custom",
            toolUseSeq: event.seq,
            batchSeq: thread.lastStatusSeq + 1,
            concurrency: "exclusive",
            requiresApproval: true,
          };
          openCalls.set(call.callId, call);
          upsertedCalls.push(call);
          recomputeOpenCounts(thread, openCalls);
          if (thread.openWorkerCount === 0) {
            thread.phase = "requires_action";
            thread.readyKind = "none";
          }
        }
      }
      break;
    }

    case "agent.mcp_tool_use": {
      if (typeof event.id === "string" && event.id.length > 0 && !openCalls.has(event.id)) {
        const perm = event.evaluated_permission ?? event.evaluatedPermission;
        const requiresApproval = perm === "ask";
        const call: SessionOpenCall = {
          workspaceId: thread.workspaceId,
          sessionId: thread.sessionId,
          threadId: thread.threadId,
          callId: event.id,
          callKind: "mcp",
          lane: requiresApproval ? "confirm" : "worker",
          state: requiresApproval ? "pending_confirm" : "queued",
          toolName: event.name ?? "mcp",
          toolUseSeq: event.seq,
          batchSeq: thread.lastStatusSeq + 1,
          concurrency: event.concurrency ?? "exclusive",
          requiresApproval,
        };
        openCalls.set(call.callId, call);
        upsertedCalls.push(call);
        recomputeOpenCounts(thread, openCalls);
      }
      break;
    }

    case "agent.tool_held": {
      const id = toolUseIdOf(event);
      if (id !== null) {
        const existing = openCalls.get(id);
        if (existing) {
          const updated: SessionOpenCall = {
            ...existing,
            state: "held",
            ...((event.external_handle ?? event.externalHandle) !== undefined
              ? { externalHandle: event.external_handle ?? event.externalHandle }
              : {}),
          };
          openCalls.set(id, updated);
          upsertedCalls.push(updated);
          recomputeOpenCounts(thread, openCalls);
          thread.phase = "parked_worker";
          thread.readyKind = "none";
        }
      }
      break;
    }

    case "user.tool_confirmation": {
      const id = toolUseIdOf(event);
      if (id !== null) {
        const existing = openCalls.get(id);
        if (existing) {
          if (event.result === "deny") {
            openCalls.delete(id);
            deletedCallIds.push(id);
            recomputeOpenCounts(thread, openCalls);
            if (thread.openWorkerCount === 0 && thread.openClientCount === 0 && thread.openUnknownCount === 0 && thread.phase !== "terminated") {
              thread.phase = "running";
              thread.readyKind = "model";
              thread.readyAtMs = nowMs;
              wakeTargets.add("model");
            }
          } else if (event.result === "allow") {
            const isMcp = existing.callKind === "mcp";
            const updated: SessionOpenCall = {
              ...existing,
              lane: "worker",
              state: isMcp ? "claimed" : "queued",
              requiresApproval: false,
            };
            openCalls.set(id, updated);
            upsertedCalls.push(updated);
            recomputeOpenCounts(thread, openCalls);
            if (!isMcp) {
              thread.phase = "parked_worker";
              thread.readyKind = "none";
              wakeTargets.add("tool");
              wakeTargets.add("env_dispatcher");
            } else if (thread.openWorkerCount === 0 && thread.openClientCount === 0 && thread.openUnknownCount === 0 && thread.phase !== "terminated") {
              thread.phase = "running";
              thread.readyKind = "model";
              thread.readyAtMs = nowMs;
              wakeTargets.add("model");
            }
          }
        }
      }
      break;
    }

    case "user.tool_result": {
      const id = toolUseIdOf(event);
      if (id !== null) {
        const existing = openCalls.get(id);
        if (existing) {
          const updated: SessionOpenCall = {
            ...existing,
            state: "completed_unpublished",
            hasUserToolResult: true,
          };
          openCalls.set(id, updated);
          upsertedCalls.push(updated);
          recomputeOpenCounts(thread, openCalls);
          if (thread.openWorkerCount === 0 && thread.openClientCount === 0 && thread.openUnknownCount === 0 && thread.phase !== "terminated") {
            thread.phase = "running";
            thread.readyKind = "model";
            thread.readyAtMs = nowMs;
            wakeTargets.add("model");
          } else if (thread.openWorkerCount === 0 && thread.openClientCount > 0 && thread.phase !== "terminated") {
            thread.phase = "requires_action";
            thread.readyKind = "none";
          }
        }
      }
      break;
    }

    case "agent.tool_result": {
      const id = toolUseIdOf(event);
      if (id !== null && openCalls.has(id)) {
        openCalls.delete(id);
        deletedCallIds.push(id);
        recomputeOpenCounts(thread, openCalls);
        if (thread.openWorkerCount === 0 && thread.openClientCount === 0 && thread.openUnknownCount === 0 && thread.phase !== "terminated") {
          thread.phase = "running";
          thread.readyKind = "model";
          thread.readyAtMs = nowMs;
          wakeTargets.add("model");
        } else if (thread.openWorkerCount === 0 && thread.openClientCount > 0 && thread.phase !== "terminated") {
          thread.phase = "requires_action";
          thread.readyKind = "none";
        }
      }
      break;
    }

    case "agent.mcp_tool_result": {
      const id = mcpToolUseIdOf(event);
      if (id !== null && openCalls.has(id)) {
        openCalls.delete(id);
        deletedCallIds.push(id);
        recomputeOpenCounts(thread, openCalls);
        if (thread.openWorkerCount === 0 && thread.openClientCount === 0 && thread.openUnknownCount === 0 && thread.phase !== "terminated") {
          thread.phase = "running";
          thread.readyKind = "model";
          thread.readyAtMs = nowMs;
          wakeTargets.add("model");
        }
      }
      break;
    }

    case "user.custom_tool_result": {
      const id = customToolUseIdOf(event);
      if (id !== null && openCalls.has(id)) {
        openCalls.delete(id);
        deletedCallIds.push(id);
        recomputeOpenCounts(thread, openCalls);
        if (thread.openWorkerCount === 0 && thread.openClientCount === 0 && thread.openUnknownCount === 0 && thread.phase !== "terminated") {
          thread.phase = "running";
          thread.readyKind = "model";
          thread.readyAtMs = nowMs;
          wakeTargets.add("model");
        }
      }
      break;
    }

    case "session.warning": {
      if (event.source === "tool_outcome_unknown") {
        const details = event.details;
        const toolId = typeof details?.tool_use_id === "string"
          ? details.tool_use_id
          : typeof details?.toolUseId === "string"
            ? details.toolUseId
            : null;
        if (toolId !== null && !thread.unknownWarningToolIds.includes(toolId)) {
          thread.unknownWarningToolIds.push(toolId);
        }
        const retryId = typeof details?.retry_request_id === "string"
          ? details.retry_request_id
          : typeof details?.retryRequestId === "string"
            ? details.retryRequestId
            : null;
        if (retryId !== null && details?.outcome === "dispatched_unknown") {
          const existing = openCalls.get(retryId);
          if (existing) {
            const updated: SessionOpenCall = {
              ...existing,
              lane: "confirm",
              state: "unknown_outcome",
              requiresApproval: true,
            };
            openCalls.set(retryId, updated);
            upsertedCalls.push(updated);
            recomputeOpenCounts(thread, openCalls);
          }
        }
      }
      break;
    }

    case "agent.thread_context_compacted": {
      thread.lastCompactedSeq = event.seq;
      if (thread.readyKind === "compact") {
        thread.readyKind = "none";
        thread.readyAtMs = null;
      }
      break;
    }

    case "session.compaction_requested": {
      if (
        thread.phase !== "terminated"
        && thread.openWorkerCount === 0
        && thread.openClientCount === 0
        && thread.readyKind === "none"
      ) {
        thread.readyKind = "compact";
        thread.readyAtMs = nowMs;
        wakeTargets.add("model");
      }
      break;
    }

    case "span.outcome_evaluation_end": {
      const outcomeId = outcomeIdOf(event);
      if (outcomeId !== null && outcomeId === thread.activeOutcomeId) {
        if (event.result === "needs_revision") {
          thread.activeOutcomeIteration += 1;
          if (thread.openWorkerCount === 0 && thread.openClientCount === 0 && thread.phase !== "terminated") {
            thread.phase = "running";
            thread.readyKind = "model";
            thread.readyAtMs = nowMs;
            wakeTargets.add("model");
          }
        } else if (typeof event.result === "string" && TERMINAL_OUTCOME_RESULTS.has(event.result)) {
          thread.activeOutcomeId = null;
          thread.activeOutcomeEventId = null;
          thread.activeOutcomeSeq = null;
          thread.activeOutcomeIteration = 0;
        }
      }
      break;
    }

    case "session.usage": {
      const u = event.usage;
      if (u) {
        thread.usage = {
          inputTokens: u.inputTokens ?? u.input_tokens ?? thread.usage.inputTokens,
          outputTokens: u.outputTokens ?? u.output_tokens ?? thread.usage.outputTokens,
          cacheReadInputTokens: u.cacheReadInputTokens ?? u.cache_read_input_tokens ?? thread.usage.cacheReadInputTokens,
          cacheCreationInputTokens:
            u.cacheCreationInputTokens ?? u.cache_creation_input_tokens ?? thread.usage.cacheCreationInputTokens,
        };
      }
      break;
    }

    case "user.interrupt": {
      thread.interruptRequestedSeq = event.seq;
      for (const [id, call] of openCalls) {
        if (call.lane === "worker") {
          openCalls.delete(id);
          deletedCallIds.push(id);
        }
      }
      recomputeOpenCounts(thread, openCalls);
      if (thread.phase !== "terminated") {
        thread.readyKind = "none";
        thread.readyAtMs = null;
        if (thread.openClientCount === 0) {
          thread.phase = "idle";
        }
      }
      break;
    }

    case "session.status_running":
    case "session.thread_status_running": {
      thread.lastStatusType = "running";
      thread.lastStatusSeq = event.seq;
      thread.lastIdleStopReasonType = null;
      if (thread.phase !== "terminated" && thread.openWorkerCount === 0) {
        thread.phase = "running";
      }
      break;
    }

    case "session.status_rescheduled": {
      thread.lastStatusType = "rescheduled";
      thread.lastStatusSeq = event.seq;
      break;
    }

    case "session.status_idle":
    case "session.thread_status_idle": {
      const stopType = stopReasonTypeOf(event);
      thread.lastStatusType = "idle";
      thread.lastStatusSeq = event.seq;
      thread.lastIdleStopReasonType = stopType;
      if (stopType === "requires_action") {
        thread.phase = "requires_action";
        thread.readyKind = "none";
      } else {
        // Non-requires_action idle closes the turn boundary.
        for (const id of openCalls.keys()) {
          deletedCallIds.push(id);
        }
        openCalls.clear();
        thread.turnCustomIds = [];
        thread.unknownWarningToolIds = [];
        recomputeOpenCounts(thread, openCalls);
        thread.phase = "idle";
        thread.readyKind = "none";
        thread.readyAtMs = null;
      }
      break;
    }

    case "session.status_terminated":
    case "session.thread_status_terminated": {
      thread.lastStatusType = "terminated";
      thread.lastStatusSeq = event.seq;
      thread.lastIdleStopReasonType = null;
      for (const id of openCalls.keys()) {
        deletedCallIds.push(id);
      }
      openCalls.clear();
      thread.turnCustomIds = [];
      thread.unknownWarningToolIds = [];
      thread.activeOutcomeId = null;
      thread.activeOutcomeEventId = null;
      thread.activeOutcomeSeq = null;
      thread.activeOutcomeIteration = 0;
      recomputeOpenCounts(thread, openCalls);
      thread.phase = "terminated";
      thread.readyKind = "none";
      thread.readyAtMs = null;
      break;
    }

    default:
      break;
  }

  return {
    next,
    delta: {
      applied: true,
      thread: next.thread,
      upsertedCalls,
      deletedCallIds,
      wakeTargets: [...wakeTargets],
    },
  };
}

/** Fold an ordered slice of events sequentially. */
export function foldSessionEvents(
  initial: SessionProjectionState,
  events: readonly SessionProjectionEvent[],
): { state: SessionProjectionState; wakeTargets: Array<"model" | "tool" | "outcome" | "env_dispatcher"> } {
  let state = initial;
  const wakes = new Set<"model" | "tool" | "outcome" | "env_dispatcher">();
  for (const event of events) {
    const folded = foldSessionEvent(state, event);
    state = folded.next;
    for (const target of folded.delta.wakeTargets) wakes.add(target);
  }
  return { state, wakeTargets: [...wakes] };
}

/**
 * Rebuild a thread's projection strictly from scratch by replaying committed Event Log events.
 * Proves ADR 0018's rebuildability invariant: projection tables are pure disposable accelerators.
 */
export function rebuildSessionProjection(
  scope: { workspaceId: string; sessionId: string; threadId?: string },
  events: readonly SessionProjectionEvent[],
): SessionProjectionState {
  return foldSessionEvents(emptySessionProjectionState(scope), events).state;
}

/** Pure O(1) decision of the thread's next single-step runtime action. */
export function decideSessionStep(state: SessionProjectionState): SessionStepDecision {
  const { thread, openCalls } = state;
  if (thread.phase === "terminated") {
    return { type: "terminated", threadId: thread.threadId };
  }
  const workerCallIds: string[] = [];
  const heldCallIds: string[] = [];
  const clientCallIds: string[] = [];
  for (const call of openCalls.values()) {
    if (call.hasUserToolResult) continue;
    if (call.callKind === "custom" || call.requiresApproval || call.lane === "confirm" || call.lane === "client") {
      clientCallIds.push(call.callId);
    } else if (call.lane === "worker" && !(call.callKind === "mcp" && call.state === "claimed")) {
      if (call.state === "held") heldCallIds.push(call.callId);
      else workerCallIds.push(call.callId);
    }
  }
  if (workerCallIds.length > 0 || heldCallIds.length > 0) {
    return { type: "await_tools", threadId: thread.threadId, workerCallIds, heldCallIds };
  }
  if (clientCallIds.length > 0) {
    return { type: "await_client", threadId: thread.threadId, clientCallIds };
  }
  if (thread.readyKind === "compact") {
    return { type: "compact", threadId: thread.threadId, fromSeq: thread.lastCompactedSeq };
  }
  if (thread.readyKind === "outcome" && thread.activeOutcomeId !== null) {
    return {
      type: "evaluate_outcome",
      threadId: thread.threadId,
      outcomeId: thread.activeOutcomeId,
      iteration: thread.activeOutcomeIteration,
    };
  }
  if (thread.readyKind === "model") {
    return { type: "call_model", threadId: thread.threadId, fromSeq: thread.lastCompactedSeq };
  }
  return { type: "idle", threadId: thread.threadId };
}

/** O(1) projection view matching `openBatchToolCalls()` without scanning full history. */
export function openBatchToolCallsFromProjection(state: SessionProjectionState): {
  workerIds: string[];
  clientIds: string[];
  turnCustomIds: string[];
} {
  const workerIds: string[] = [];
  const clientIds: string[] = [];
  for (const call of state.openCalls.values()) {
    if (call.hasUserToolResult) continue;
    if (call.callKind === "custom") {
      clientIds.push(call.callId);
    } else if (call.callKind === "tool") {
      if (call.requiresApproval || call.lane === "confirm" || call.lane === "client") {
        clientIds.push(call.callId);
      } else {
        workerIds.push(call.callId);
      }
    } else if (call.callKind === "mcp") {
      if (call.requiresApproval || call.lane === "confirm" || call.lane === "client") {
        clientIds.push(call.callId);
      }
    }
  }
  return {
    workerIds,
    clientIds,
    turnCustomIds: [...state.thread.turnCustomIds],
  };
}

/** O(1) lookup of active unterminated outcome metadata from projection. */
export function activeOutcomeFromProjection(state: SessionProjectionState): {
  outcomeId: string;
  eventId: string | null;
  eventSeq: number;
  initialIteration: number;
} | null {
  const { thread } = state;
  if (thread.activeOutcomeId === null || thread.activeOutcomeSeq === null) return null;
  return {
    outcomeId: thread.activeOutcomeId,
    eventId: thread.activeOutcomeEventId,
    eventSeq: thread.activeOutcomeSeq,
    initialIteration: thread.activeOutcomeIteration,
  };
}

/** O(1) check whether a tool call has received a `user.tool_result` receipt pending canonical `agent.tool_result`. */
export function shouldAppendWorkerAgentResultFromProjection(
  callId: string,
  state: SessionProjectionState,
): boolean {
  return state.openCalls.get(callId)?.hasUserToolResult === true;
}

// ============================================================================
// Minimal 3 Core Platform Ports (+ Optional StreamFanoutPort) — ADR 0018 §7
// ============================================================================

export interface SessionThreadClaimFence {
  workspaceId: string;
  sessionId: string;
  threadId: string;
  ownerId: string;
  attemptId: string;
  generation: number;
  leaseExpiresAtMs: number;
}

export interface ClaimedSessionThread {
  projection: SessionProjectionState;
  fence: SessionThreadClaimFence;
}

export type ClaimReadyThreadResult =
  | { type: "empty" }
  | { type: "claimed"; claims: ClaimedSessionThread[] };

export type RenewThreadClaimResult =
  | { type: "renewed"; fence: SessionThreadClaimFence }
  | { type: "lost" };

export type SettleThreadClaimResult =
  | { type: "settled" }
  | { type: "lost" };

/**
 * Core Port 1: Storage boundary for Event Log + Projection Index Tables.
 * Implemented identically across Cloudflare D1, Node SQLite, PostgreSQL, and MySQL.
 */
export interface EventProjectionStorePort {
  /** Load the projection for one thread, or null if not yet materialized. */
  load(scope: {
    workspaceId: string;
    sessionId: string;
    threadId?: string;
  }): Promise<SessionProjectionState | null>;

  /** Fold newly committed events into the projection tables atomically (idempotent by `appliedSeq`). */
  applyEvents(
    scope: { workspaceId: string; sessionId: string; threadId?: string },
    events: readonly SessionProjectionEvent[],
  ): Promise<SessionProjectionState>;

  /** Claim up to `limit` runnable thread projections (`ready_kind != 'none'`). */
  claimReadyThreads(input: {
    ownerId: string;
    nowMs: number;
    leaseTtlMs: number;
    limit?: number;
    readyKinds?: readonly SessionThreadReadyKind[];
    workspaceId?: string;
    sessionId?: string;
  }): Promise<ClaimReadyThreadResult>;

  /** Extend the active lease on a claimed thread projection. */
  renewThreadClaim(input: {
    fence: SessionThreadClaimFence;
    nowMs: number;
    leaseTtlMs: number;
  }): Promise<RenewThreadClaimResult>;

  /** Release/settle a claimed thread projection after committing output events. */
  settleThreadClaim(input: {
    fence: SessionThreadClaimFence;
    nextReadyKind?: SessionThreadReadyKind;
    nextReadyAtMs?: number | null;
  }): Promise<SettleThreadClaimResult>;

  /** Reclaim expired leases so another runner slot can pick them up. */
  reclaimExpiredClaims(input: {
    nowMs: number;
    workspaceId?: string;
    sessionId?: string;
  }): Promise<number>;

  /** Drop projection rows for a session (used for rebuild verification and cleanup). */
  clearSession(scope: { workspaceId: string; sessionId: string }): Promise<void>;
}

/** Core Port 2: Best-effort push wake + steady-state polling driver. */
export interface WakeSchedulerPort {
  wake(target: "model" | "tool" | "outcome" | "env_dispatcher", scope?: {
    workspaceId: string;
    sessionId: string;
    threadId?: string;
  }): Promise<void> | void;
}

/** Core Port 3: Single-step streaming model execution boundary. */
export interface ModelStreamPort<Request = unknown, Chunk = unknown> {
  stream(request: Request, signal: AbortSignal): AsyncIterable<Chunk>;
}

/** Optional ephemeral UI fanout port (non-authoritative live token chunks). */
export interface StreamFanoutPort {
  emit(scope: { workspaceId: string; sessionId: string; threadId?: string }, frame: unknown): Promise<void> | void;
}

// ============================================================================
// Reference In-Memory / In-Process Port Implementations (Local Agent & Tests)
// ============================================================================

export type WakeTarget = "model" | "tool" | "outcome" | "env_dispatcher";

export type WakeScope = {
  workspaceId: string;
  sessionId: string;
  threadId?: string;
};

interface StoredThreadProjectionRow {
  state: SessionProjectionState;
  claimOwnerId: string | null;
  claimAttemptId: string | null;
  claimGeneration: number;
  claimExpiresAtMs: number | null;
}

function threadScopeKey(workspaceId: string, sessionId: string, threadId: string): string {
  return `${workspaceId}\0${sessionId}\0${threadId}`;
}

/**
 * Zero-dependency in-memory `EventProjectionStorePort`.
 * Used by unit tests AND zero-DB local agent / embedded `pi-bot` sessions.
 */
export class InMemoryEventProjectionStore implements EventProjectionStorePort {
  private readonly rows = new Map<string, StoredThreadProjectionRow>();
  private attemptCounter = 0;

  async load(scope: {
    workspaceId: string;
    sessionId: string;
    threadId?: string;
  }): Promise<SessionProjectionState | null> {
    const key = threadScopeKey(scope.workspaceId, scope.sessionId, scope.threadId ?? PRIMARY_SESSION_THREAD_ID);
    const row = this.rows.get(key);
    return row ? cloneSessionProjectionState(row.state) : null;
  }

  async applyEvents(
    scope: { workspaceId: string; sessionId: string; threadId?: string },
    events: readonly SessionProjectionEvent[],
  ): Promise<SessionProjectionState> {
    const threadId = scope.threadId ?? PRIMARY_SESSION_THREAD_ID;
    const key = threadScopeKey(scope.workspaceId, scope.sessionId, threadId);
    let row = this.rows.get(key);
    if (!row) {
      row = {
        state: emptySessionProjectionState({
          workspaceId: scope.workspaceId,
          sessionId: scope.sessionId,
          threadId,
        }),
        claimOwnerId: null,
        claimAttemptId: null,
        claimGeneration: 0,
        claimExpiresAtMs: null,
      };
      this.rows.set(key, row);
    }
    const folded = foldSessionEvents(row.state, events);
    row.state = folded.state;
    return cloneSessionProjectionState(row.state);
  }

  async claimReadyThreads(input: {
    ownerId: string;
    nowMs: number;
    leaseTtlMs: number;
    limit?: number;
    readyKinds?: readonly SessionThreadReadyKind[];
    workspaceId?: string;
    sessionId?: string;
  }): Promise<ClaimReadyThreadResult> {
    const limit = Math.max(1, input.limit ?? 1);
    const allowedKinds = input.readyKinds ? new Set(input.readyKinds) : null;
    const candidates: StoredThreadProjectionRow[] = [];

    for (const row of this.rows.values()) {
      const t = row.state.thread;
      if (input.workspaceId !== undefined && t.workspaceId !== input.workspaceId) continue;
      if (input.sessionId !== undefined && t.sessionId !== input.sessionId) continue;
      if (t.readyKind === "none") continue;
      if (allowedKinds && !allowedKinds.has(t.readyKind)) continue;
      if (t.readyAtMs !== null && t.readyAtMs > input.nowMs) continue;
      const leaseActive = row.claimOwnerId !== null
        && row.claimExpiresAtMs !== null
        && row.claimExpiresAtMs > input.nowMs;
      if (leaseActive) continue;
      candidates.push(row);
    }

    candidates.sort((a, b) => (a.state.thread.readyAtMs ?? 0) - (b.state.thread.readyAtMs ?? 0));
    const claimed: ClaimedSessionThread[] = [];
    for (const row of candidates.slice(0, limit)) {
      this.attemptCounter += 1;
      row.claimGeneration += 1;
      row.claimOwnerId = input.ownerId;
      row.claimAttemptId = `att_${this.attemptCounter}`;
      row.claimExpiresAtMs = input.nowMs + Math.max(1, input.leaseTtlMs);
      claimed.push({
        projection: cloneSessionProjectionState(row.state),
        fence: {
          workspaceId: row.state.thread.workspaceId,
          sessionId: row.state.thread.sessionId,
          threadId: row.state.thread.threadId,
          ownerId: row.claimOwnerId,
          attemptId: row.claimAttemptId,
          generation: row.claimGeneration,
          leaseExpiresAtMs: row.claimExpiresAtMs,
        },
      });
    }

    return claimed.length === 0 ? { type: "empty" } : { type: "claimed", claims: claimed };
  }

  async renewThreadClaim(input: {
    fence: SessionThreadClaimFence;
    nowMs: number;
    leaseTtlMs: number;
  }): Promise<RenewThreadClaimResult> {
    const key = threadScopeKey(input.fence.workspaceId, input.fence.sessionId, input.fence.threadId);
    const row = this.rows.get(key);
    if (
      !row
      || row.claimOwnerId !== input.fence.ownerId
      || row.claimAttemptId !== input.fence.attemptId
      || row.claimGeneration !== input.fence.generation
      || row.claimExpiresAtMs === null
      || row.claimExpiresAtMs <= input.nowMs
    ) {
      return { type: "lost" };
    }
    row.claimExpiresAtMs = input.nowMs + Math.max(1, input.leaseTtlMs);
    return {
      type: "renewed",
      fence: {
        ...input.fence,
        leaseExpiresAtMs: row.claimExpiresAtMs,
      },
    };
  }

  async settleThreadClaim(input: {
    fence: SessionThreadClaimFence;
    nextReadyKind?: SessionThreadReadyKind;
    nextReadyAtMs?: number | null;
  }): Promise<SettleThreadClaimResult> {
    const key = threadScopeKey(input.fence.workspaceId, input.fence.sessionId, input.fence.threadId);
    const row = this.rows.get(key);
    if (
      !row
      || row.claimOwnerId !== input.fence.ownerId
      || row.claimAttemptId !== input.fence.attemptId
      || row.claimGeneration !== input.fence.generation
    ) {
      return { type: "lost" };
    }
    row.claimOwnerId = null;
    row.claimAttemptId = null;
    row.claimExpiresAtMs = null;
    if (input.nextReadyKind !== undefined) {
      row.state.thread.readyKind = input.nextReadyKind;
    }
    if (input.nextReadyAtMs !== undefined) {
      row.state.thread.readyAtMs = input.nextReadyAtMs;
    }
    return { type: "settled" };
  }

  async reclaimExpiredClaims(input: {
    nowMs: number;
    workspaceId?: string;
    sessionId?: string;
  }): Promise<number> {
    let reclaimed = 0;
    for (const row of this.rows.values()) {
      const t = row.state.thread;
      if (input.workspaceId !== undefined && t.workspaceId !== input.workspaceId) continue;
      if (input.sessionId !== undefined && t.sessionId !== input.sessionId) continue;
      if (row.claimOwnerId !== null && row.claimExpiresAtMs !== null && row.claimExpiresAtMs <= input.nowMs) {
        row.claimOwnerId = null;
        row.claimAttemptId = null;
        row.claimExpiresAtMs = null;
        reclaimed += 1;
      }
    }
    return reclaimed;
  }

  async clearSession(scope: { workspaceId: string; sessionId: string }): Promise<void> {
    for (const [key, row] of this.rows) {
      if (row.state.thread.workspaceId === scope.workspaceId && row.state.thread.sessionId === scope.sessionId) {
        this.rows.delete(key);
      }
    }
  }

  /** Inspect all open calls across a session or thread (useful for local tool workers and tests). */
  listOpenCalls(filter?: {
    workspaceId?: string;
    sessionId?: string;
    threadId?: string;
    lane?: SessionOpenCallLane;
    state?: SessionOpenCallState;
  }): SessionOpenCall[] {
    const out: SessionOpenCall[] = [];
    for (const row of this.rows.values()) {
      const t = row.state.thread;
      if (filter?.workspaceId !== undefined && t.workspaceId !== filter.workspaceId) continue;
      if (filter?.sessionId !== undefined && t.sessionId !== filter.sessionId) continue;
      if (filter?.threadId !== undefined && t.threadId !== filter.threadId) continue;
      for (const call of row.state.openCalls.values()) {
        if (filter?.lane !== undefined && call.lane !== filter.lane) continue;
        if (filter?.state !== undefined && call.state !== filter.state) continue;
        out.push({ ...call });
      }
    }
    return out;
  }
}

/**
 * In-process `WakeSchedulerPort` for single-process local agents, `pi-bot`,
 * and Node hosts: fans out wake hints directly to subscribed `SessionSlotRunner`s.
 */
export class InProcessWakeScheduler implements WakeSchedulerPort {
  private readonly listeners = new Set<(target: WakeTarget, scope?: WakeScope) => void>();

  wake(target: WakeTarget, scope?: WakeScope): void {
    for (const listener of this.listeners) {
      try {
        listener(target, scope);
      } catch {
        // Wake listeners are best-effort hints; polling remains the safety net.
      }
    }
  }

  subscribe(listener: (target: WakeTarget, scope?: WakeScope) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  onTarget(target: WakeTarget, listener: (scope?: WakeScope) => void): () => void {
    return this.subscribe((fired, scope) => {
      if (fired === target) listener(scope);
    });
  }
}

/**
 * In-process `StreamFanoutPort` for live UI / CLI / `pi-bot` event streaming.
 */
export class InProcessStreamFanout implements StreamFanoutPort {
  private readonly listeners = new Set<(scope: WakeScope, frame: unknown) => void>();

  emit(scope: WakeScope, frame: unknown): void {
    for (const listener of this.listeners) {
      try {
        listener(scope, frame);
      } catch {
        // Ephemeral UI listeners cannot fail harness execution.
      }
    }
  }

  subscribe(listener: (scope: WakeScope, frame: unknown) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
