import type { StepResult } from "../types";
import type {
  SessionProjectionDelta,
  SessionProjectionEffect,
  SessionStepDecision,
  WakeTarget,
} from "./effect";
import {
  projectionEventThreadId,
  type SessionProjectionEvent,
  type SessionProjectionFsmInput,
} from "./input";
import {
  cloneSessionProjectionState,
  emptySessionProjectionState,
  type SessionOpenCall,
  type SessionOpenCallLane,
  type SessionProjectionFsmState,
  type SessionProjectionState,
  type SessionThreadProjection,
  type SessionThreadReadyKind,
} from "./state";

const TERMINAL_OUTCOME_RESULTS = new Set([
  "satisfied",
  "max_iterations_reached",
  "failed",
  "interrupted",
]);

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
    } else if (call.callKind === "tool" || call.callKind === "mcp") {
      if (call.requiresApproval || call.lane === "confirm" || call.lane === "client") {
        openClient += 1;
      } else {
        openWorker += 1;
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
 * Centralized phase/readiness reconciliation after open calls are added or resolved.
 * Maintains INV-S2 (`openWorkerCount > 0 <=> parked_worker`, `requires_action => readyKind = none`)
 * and INV-L2 (wakes model iff all worker/client/unknown blockers clear).
 */
function reconcileOpenCallPhase(
  thread: SessionThreadProjection,
  nowMs: number | null,
  wakeTargets: Set<WakeTarget>,
  options: { wakeModelOnClear: boolean },
): void {
  if (thread.phase === "terminated") return;
  if (thread.openWorkerCount > 0) {
    thread.phase = "parked_worker";
    thread.readyKind = "none";
    thread.readyAtMs = null;
    return;
  }
  if (thread.openClientCount > 0 || thread.openUnknownCount > 0) {
    thread.phase = "requires_action";
    thread.readyKind = "none";
    thread.readyAtMs = null;
    return;
  }
  if (thread.phase === "parked_worker") {
    thread.phase = options.wakeModelOnClear ? "running" : "idle";
  }
  if (options.wakeModelOnClear) {
    thread.phase = "running";
    thread.readyKind = "model";
    thread.readyAtMs = nowMs;
    wakeTargets.add("model");
  }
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
  const wakeTargets = new Set<WakeTarget>();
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
      if (thread.phase !== "terminated" && typeof event.id === "string" && event.id.length > 0 && !openCalls.has(event.id)) {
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
          hasUserToolResult: false,
          requiresApproval,
        };
        openCalls.set(call.callId, call);
        upsertedCalls.push(call);
        recomputeOpenCounts(thread, openCalls);
        reconcileOpenCallPhase(thread, nowMs, wakeTargets, { wakeModelOnClear: false });
        if (lane === "worker") {
          wakeTargets.add("tool");
          wakeTargets.add("env_dispatcher");
        }
      }
      break;
    }

    case "agent.custom_tool_use": {
      if (thread.phase !== "terminated" && typeof event.id === "string" && event.id.length > 0) {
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
            hasUserToolResult: false,
            requiresApproval: true,
          };
          openCalls.set(call.callId, call);
          upsertedCalls.push(call);
          recomputeOpenCounts(thread, openCalls);
          reconcileOpenCallPhase(thread, nowMs, wakeTargets, { wakeModelOnClear: false });
        }
      }
      break;
    }

    case "agent.mcp_tool_use": {
      if (thread.phase !== "terminated" && typeof event.id === "string" && event.id.length > 0 && !openCalls.has(event.id)) {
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
          hasUserToolResult: false,
          requiresApproval,
        };
        openCalls.set(call.callId, call);
        upsertedCalls.push(call);
        recomputeOpenCounts(thread, openCalls);
        reconcileOpenCallPhase(thread, nowMs, wakeTargets, { wakeModelOnClear: false });
        if (!requiresApproval) {
          wakeTargets.add("tool");
          wakeTargets.add("env_dispatcher");
        }
      }
      break;
    }

    case "agent.tool_held": {
      if (thread.phase !== "terminated") {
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
            reconcileOpenCallPhase(thread, nowMs, wakeTargets, { wakeModelOnClear: false });
          }
        }
      }
      break;
    }

    case "user.tool_confirmation": {
      if (thread.phase !== "terminated") {
        const id = toolUseIdOf(event);
        if (id !== null) {
          const existing = openCalls.get(id);
          if (existing) {
            if (event.result === "deny") {
              openCalls.delete(id);
              deletedCallIds.push(id);
              recomputeOpenCounts(thread, openCalls);
              reconcileOpenCallPhase(thread, nowMs, wakeTargets, { wakeModelOnClear: true });
            } else if (event.result === "allow") {
              const updated: SessionOpenCall = {
                ...existing,
                lane: "worker",
                state: "queued",
                requiresApproval: false,
              };
              openCalls.set(id, updated);
              upsertedCalls.push(updated);
              recomputeOpenCounts(thread, openCalls);
              reconcileOpenCallPhase(thread, nowMs, wakeTargets, { wakeModelOnClear: false });
              wakeTargets.add("tool");
              wakeTargets.add("env_dispatcher");
            }
          }
        }
      }
      break;
    }

    case "user.tool_result": {
      if (thread.phase !== "terminated") {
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
            reconcileOpenCallPhase(thread, nowMs, wakeTargets, { wakeModelOnClear: true });
          }
        }
      }
      break;
    }

    case "agent.tool_result": {
      if (thread.phase !== "terminated") {
        const id = toolUseIdOf(event);
        if (id !== null && openCalls.has(id)) {
          openCalls.delete(id);
          deletedCallIds.push(id);
          recomputeOpenCounts(thread, openCalls);
          reconcileOpenCallPhase(thread, nowMs, wakeTargets, { wakeModelOnClear: true });
        }
      }
      break;
    }

    case "agent.mcp_tool_result": {
      if (thread.phase !== "terminated") {
        const id = mcpToolUseIdOf(event);
        if (id !== null && openCalls.has(id)) {
          openCalls.delete(id);
          deletedCallIds.push(id);
          recomputeOpenCounts(thread, openCalls);
          reconcileOpenCallPhase(thread, nowMs, wakeTargets, { wakeModelOnClear: true });
        }
      }
      break;
    }

    case "user.custom_tool_result": {
      if (thread.phase !== "terminated") {
        const id = customToolUseIdOf(event);
        if (id !== null && openCalls.has(id)) {
          openCalls.delete(id);
          deletedCallIds.push(id);
          recomputeOpenCounts(thread, openCalls);
          reconcileOpenCallPhase(thread, nowMs, wakeTargets, { wakeModelOnClear: true });
        }
      }
      break;
    }

    case "session.warning": {
      if (thread.phase !== "terminated" && event.source === "tool_outcome_unknown") {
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
            reconcileOpenCallPhase(thread, nowMs, wakeTargets, { wakeModelOnClear: false });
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
        && thread.phase !== "requires_action"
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
      if (thread.phase !== "terminated") {
        const outcomeId = outcomeIdOf(event);
        if (outcomeId !== null && outcomeId === thread.activeOutcomeId) {
          if (event.result === "needs_revision") {
            thread.activeOutcomeIteration += 1;
            if (thread.openWorkerCount === 0 && thread.openClientCount === 0) {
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
      if (thread.phase !== "terminated") {
        for (const [id, call] of openCalls) {
          if (call.lane === "worker") {
            openCalls.delete(id);
            deletedCallIds.push(id);
          }
        }
        recomputeOpenCounts(thread, openCalls);
        thread.readyKind = "none";
        thread.readyAtMs = null;
        thread.phase = thread.openClientCount > 0 ? "requires_action" : "idle";
      }
      break;
    }

    case "session.status_running":
    case "session.thread_status_running": {
      if (thread.phase !== "terminated") {
        thread.lastStatusType = "running";
        thread.lastStatusSeq = event.seq;
        thread.lastIdleStopReasonType = null;
        if (thread.openWorkerCount === 0 && thread.openClientCount === 0) {
          thread.phase = "running";
        }
      }
      break;
    }

    case "session.status_rescheduled": {
      if (thread.phase !== "terminated") {
        thread.lastStatusType = "rescheduled";
        thread.lastStatusSeq = event.seq;
      }
      break;
    }

    case "session.status_idle":
    case "session.thread_status_idle": {
      if (thread.phase !== "terminated") {
        const stopType = stopReasonTypeOf(event);
        thread.lastStatusType = "idle";
        thread.lastStatusSeq = event.seq;
        thread.lastIdleStopReasonType = stopType;
        if (stopType === "requires_action") {
          thread.phase = thread.openWorkerCount > 0 ? "parked_worker" : "requires_action";
          thread.readyKind = "none";
          thread.readyAtMs = null;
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
): { state: SessionProjectionState; wakeTargets: WakeTarget[] } {
  let state = initial;
  const wakes = new Set<WakeTarget>();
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
    } else if (call.lane === "worker") {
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
    } else if (call.callKind === "tool" || call.callKind === "mcp") {
      if (call.requiresApproval || call.lane === "confirm" || call.lane === "client") {
        clientIds.push(call.callId);
      } else {
        workerIds.push(call.callId);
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

export type SessionProjectionRejectionReason =
  | "stale_or_wrong_thread"
  | "terminated"
  | "not_ready"
  | "already_claimed"
  | "lease_lost"
  | "not_expired";

function clampNextReadyKind(
  thread: SessionThreadProjection,
  requested: SessionThreadReadyKind | undefined,
): SessionThreadReadyKind {
  if (requested === undefined) return thread.readyKind;
  if (thread.phase === "terminated" || thread.phase === "requires_action") return "none";
  if (thread.openWorkerCount > 0 || thread.openClientCount > 0) return "none";
  if (requested === "outcome" && thread.activeOutcomeId === null) return "none";
  return requested;
}

/**
 * Unified pure FSM step combining event log commits with lease claim/renew/expire/settle.
 * Guarantees INV-S1, INV-S2, INV-S3, INV-S4, INV-L1, and INV-L2 across all callers.
 */
export function stepSessionProjection(
  state: SessionProjectionFsmState,
  input: SessionProjectionFsmInput,
): StepResult<SessionProjectionFsmState, SessionProjectionEffect, SessionProjectionRejectionReason> {
  const threadId = state.projection.thread.threadId;

  switch (input.type) {
    case "event_committed": {
      const folded = foldSessionEvent(state.projection, input.event);
      if (!folded.delta.applied) {
        return { ok: false, reason: "stale_or_wrong_thread", state };
      }
      const effects: SessionProjectionEffect[] = folded.delta.wakeTargets.map((target) => ({
        type: "wake",
        target,
        threadId,
      }));
      if (folded.next.thread.phase === "terminated" && state.claim !== null) {
        effects.push({
          type: "revoke_sandbox_token",
          threadId,
          fenceGeneration: state.claimGeneration,
        });
      }
      return {
        ok: true,
        state: {
          projection: folded.next,
          claim: state.claim,
          claimGeneration: state.claimGeneration,
        },
        effects,
      };
    }

    case "claim_requested": {
      const t = state.projection.thread;
      if (t.phase === "terminated") {
        return { ok: false, reason: "terminated", state };
      }
      if (t.readyKind === "none") {
        return { ok: false, reason: "not_ready", state };
      }
      if (input.allowedReadyKinds && !input.allowedReadyKinds.includes(t.readyKind)) {
        return { ok: false, reason: "not_ready", state };
      }
      if (t.readyAtMs !== null && t.readyAtMs > input.nowMs) {
        return { ok: false, reason: "not_ready", state };
      }
      if (state.claim !== null && state.claim.leaseExpiresAtMs > input.nowMs) {
        return { ok: false, reason: "already_claimed", state };
      }
      const preemptingExpired = state.claim !== null;
      const nextGen = state.claimGeneration + 1;
      const ttl = Math.max(1, input.leaseTtlMs);
      const expiresAtMs = input.nowMs + ttl;
      const effects: SessionProjectionEffect[] = [];
      if (preemptingExpired) {
        effects.push({
          type: "revoke_sandbox_token",
          threadId,
          fenceGeneration: state.claimGeneration,
        });
      }
      effects.push({
        type: "schedule_reclaim",
        threadId,
        fenceGeneration: nextGen,
        expiresAtMs,
      });
      return {
        ok: true,
        state: {
          projection: cloneSessionProjectionState(state.projection),
          claim: {
            ownerId: input.ownerId,
            attemptId: input.attemptId,
            generation: nextGen,
            leaseExpiresAtMs: expiresAtMs,
          },
          claimGeneration: nextGen,
        },
        effects,
      };
    }

    case "lease_renewed": {
      const claim = state.claim;
      if (
        claim === null
        || claim.ownerId !== input.ownerId
        || claim.attemptId !== input.attemptId
        || claim.generation !== input.generation
        || claim.leaseExpiresAtMs <= input.nowMs
      ) {
        return { ok: false, reason: "lease_lost", state };
      }
      const nextExpiresAtMs = input.nowMs + Math.max(1, input.leaseTtlMs);
      return {
        ok: true,
        state: {
          projection: cloneSessionProjectionState(state.projection),
          claim: {
            ...claim,
            leaseExpiresAtMs: nextExpiresAtMs,
          },
          claimGeneration: state.claimGeneration,
        },
        effects: [
          {
            type: "schedule_reclaim",
            threadId,
            fenceGeneration: claim.generation,
            expiresAtMs: nextExpiresAtMs,
          },
        ],
      };
    }

    case "lease_expired": {
      if (state.claim === null || state.claim.leaseExpiresAtMs > input.nowMs) {
        return { ok: false, reason: "not_expired", state };
      }
      return {
        ok: true,
        state: {
          projection: cloneSessionProjectionState(state.projection),
          claim: null,
          claimGeneration: state.claimGeneration,
        },
        effects: [
          {
            type: "revoke_sandbox_token",
            threadId,
            fenceGeneration: state.claimGeneration,
          },
        ],
      };
    }

    case "claim_settled": {
      const claim = state.claim;
      if (
        claim === null
        || claim.ownerId !== input.ownerId
        || claim.attemptId !== input.attemptId
        || claim.generation !== input.generation
      ) {
        return { ok: false, reason: "lease_lost", state };
      }
      const nextProjection = cloneSessionProjectionState(state.projection);
      const t = nextProjection.thread;
      const clampedReadyKind = clampNextReadyKind(t, input.nextReadyKind);
      t.readyKind = clampedReadyKind;
      if (t.phase === "terminated" || clampedReadyKind === "none") {
        t.readyAtMs = null;
      } else if (input.nextReadyAtMs !== undefined) {
        t.readyAtMs = input.nextReadyAtMs;
      }
      return {
        ok: true,
        state: {
          projection: nextProjection,
          claim: null,
          claimGeneration: state.claimGeneration,
        },
        effects: [
          {
            type: "revoke_sandbox_token",
            threadId,
            fenceGeneration: claim.generation,
          },
        ],
      };
    }
  }
}
