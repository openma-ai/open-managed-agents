import type { ToolExecutionConcurrency } from "../types";

export const PRIMARY_SESSION_THREAD_ID = "sthr_primary";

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

export interface SessionThreadClaimFence {
  workspaceId: string;
  sessionId: string;
  threadId: string;
  ownerId: string;
  attemptId: string;
  generation: number;
  leaseExpiresAtMs: number;
}

export interface SessionProjectionClaimState {
  readonly ownerId: string;
  readonly attemptId: string;
  readonly generation: number;
  readonly leaseExpiresAtMs: number;
}

export interface SessionProjectionFsmState {
  readonly projection: SessionProjectionState;
  readonly claim: SessionProjectionClaimState | null;
  readonly claimGeneration: number;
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

export function initialSessionProjectionFsmState(scope: {
  workspaceId: string;
  sessionId: string;
  threadId?: string;
}): SessionProjectionFsmState {
  return {
    projection: emptySessionProjectionState(scope),
    claim: null,
    claimGeneration: 0,
  };
}

/**
 * Canonical discrete key for BFS state exploration: encodes only branch-controlling
 * fields (`phase`, `readyKind`, active outcome presence, open call states/lanes/kinds,
 * claim active/owner flag), ignoring monotonic sequence numbers, usage counters, and timestamps.
 */
export function hashSessionProjectionDiscreteState(fsm: SessionProjectionFsmState): string {
  const t = fsm.projection.thread;
  const calls = [...fsm.projection.openCalls.values()]
    .sort((a, b) => (a.callId < b.callId ? -1 : a.callId > b.callId ? 1 : 0))
    .map((c) => `${c.callId}:${c.callKind}:${c.lane}:${c.state}:${c.hasUserToolResult ? 1 : 0}:${c.requiresApproval ? 1 : 0}`);
  const claimKey = fsm.claim ? `${fsm.claim.ownerId}:${fsm.claim.leaseExpiresAtMs > 0 ? 1 : 0}` : "none";
  return JSON.stringify([
    t.phase,
    t.readyKind,
    t.activeOutcomeId !== null ? 1 : 0,
    t.openWorkerCount,
    t.openClientCount,
    t.openUnknownCount,
    t.lastStatusType ?? "none",
    t.lastIdleStopReasonType ?? "none",
    calls,
    claimKey,
    fsm.claimGeneration > 0 ? 1 : 0,
  ]);
}
