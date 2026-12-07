import type { StepResult } from "../types";
import type { SubagentPoolEffect, SubagentPoolRejectionReason } from "./effect";
import type { SubagentPoolInput } from "./input";
import {
  hasSubagentCapacity,
  restoreSubagentFromFacts,
  type SubagentChildRecord,
  type SubagentPoolState,
} from "./state";

function withChild(
  state: SubagentPoolState,
  child: SubagentChildRecord,
): SubagentPoolState {
  const children = new Map(state.children);
  children.set(child.threadId, child);
  return { ...state, children };
}

/** Pre-admission check before emitting `message_sent` on a `send` call. */
export function canSendSubagentMessage(
  state: SubagentPoolState,
  threadId: string,
): { readonly ok: true } | { readonly ok: false; readonly reason: SubagentPoolRejectionReason } {
  if (state.parentAborted) return { ok: false, reason: "parent_aborted" };
  const child = state.children.get(threadId);
  if (!child) return { ok: false, reason: "not_found" };
  if (child.status === "closed") return { ok: false, reason: "closed" };
  if (!child.activeTurn && !hasSubagentCapacity(state)) {
    return { ok: false, reason: "concurrency_limit_reached" };
  }
  return { ok: true };
}

/** Pre-admission check before emitting `message_sent` on a `resume` call. */
export function canResumeSubagent(
  state: SubagentPoolState,
  threadId: string,
  hasMessage: boolean,
): { readonly ok: true } | { readonly ok: false; readonly reason: SubagentPoolRejectionReason } {
  if (state.parentAborted) return { ok: false, reason: "parent_aborted" };
  const child = state.children.get(threadId);
  if (!child) return { ok: false, reason: "not_found" };
  if (!child.activeTurn && (hasMessage || child.pending.length > 0) && !hasSubagentCapacity(state)) {
    return { ok: false, reason: "concurrency_limit_reached" };
  }
  return { ok: true };
}

/** Pure deterministic transition function for `SubagentPool`. */
export function stepSubagentPool(
  state: SubagentPoolState,
  input: SubagentPoolInput,
): StepResult<SubagentPoolState, SubagentPoolEffect, SubagentPoolRejectionReason> {
  switch (input.type) {
    case "create_begin": {
      if (state.parentAborted) {
        return { ok: false, reason: "parent_aborted", state };
      }
      if (!hasSubagentCapacity(state)) {
        return { ok: false, reason: "concurrency_limit_reached", state };
      }
      return {
        ok: true,
        state: { ...state, pendingCreates: state.pendingCreates + 1 },
        effects: [],
      };
    }

    case "create_abort": {
      if (state.pendingCreates <= 0) {
        return { ok: false, reason: "no_pending_create", state };
      }
      return {
        ok: true,
        state: { ...state, pendingCreates: state.pendingCreates - 1 },
        effects: [],
      };
    }

    case "create_commit": {
      if (state.pendingCreates <= 0) {
        return { ok: false, reason: "no_pending_create", state };
      }
      if (!input.threadId || state.children.has(input.threadId)) {
        return { ok: false, reason: "already_exists", state };
      }
      const nextChild: SubagentChildRecord = {
        threadId: input.threadId,
        status: "idle",
        activeTurn: false,
        paused: false,
        pending: [],
      };
      const children = new Map(state.children);
      children.set(input.threadId, nextChild);
      return {
        ok: true,
        state: {
          ...state,
          pendingCreates: state.pendingCreates - 1,
          children,
        },
        effects: [],
      };
    }

    case "restore": {
      if (state.children.has(input.threadId)) {
        return { ok: true, state, effects: [] };
      }
      const restored = restoreSubagentFromFacts(input.threadId, input.facts);
      return {
        ok: true,
        state: withChild(state, restored),
        effects: [],
      };
    }

    case "send": {
      const check = canSendSubagentMessage(state, input.threadId);
      if (!check.ok) {
        return { ok: false, reason: check.reason, state };
      }
      const child = state.children.get(input.threadId)!;
      if (child.pending.some((m) => m.id === input.message.id)) {
        return { ok: false, reason: "duplicate_message_id", state };
      }
      const pending = [...child.pending, input.message];
      if (!child.activeTurn) {
        const nextChild: SubagentChildRecord = {
          ...child,
          status: "running",
          activeTurn: true,
          paused: false,
          pending,
        };
        return {
          ok: true,
          state: withChild(state, nextChild),
          effects: [{ type: "start_turn", threadId: input.threadId }],
        };
      }
      return {
        ok: true,
        state: withChild(state, { ...child, pending }),
        effects: [],
      };
    }

    case "turn_message_delivered": {
      const child = state.children.get(input.threadId);
      if (!child) return { ok: false, reason: "not_found", state };
      if (!child.activeTurn) return { ok: false, reason: "not_running", state };
      const head = child.pending[0];
      if (!head || head.id !== input.messageId) {
        return { ok: false, reason: "message_mismatch", state };
      }
      return {
        ok: true,
        state: withChild(state, { ...child, pending: child.pending.slice(1) }),
        effects: [],
      };
    }

    case "turn_completed": {
      const child = state.children.get(input.threadId);
      if (!child) return { ok: false, reason: "not_found", state };
      if (!child.activeTurn) return { ok: false, reason: "not_running", state };

      const parentAborted = state.parentAborted || Boolean(input.parentAborted);
      const nextOutput = input.lastAgentMessage !== undefined ? input.lastAgentMessage : child.output;
      const shouldContinue = !input.aborted && !child.paused && !parentAborted && child.pending.length > 0;
      const idleEffect: SubagentPoolEffect = {
        type: "emit_thread_idle",
        threadId: input.threadId,
        stopReason: input.aborted ? "end_turn" : input.stopReason,
        interrupted: input.aborted,
      };

      const nextChild: SubagentChildRecord = {
        threadId: child.threadId,
        pending: child.pending,
        paused: parentAborted ? true : child.paused,
        status: shouldContinue ? "running" : input.aborted ? "interrupted" : "completed",
        activeTurn: shouldContinue,
        ...(nextOutput !== undefined ? { output: nextOutput } : {}),
        ...(child.error !== undefined ? { error: child.error } : {}),
      };

      return {
        ok: true,
        state: {
          ...withChild(state, nextChild),
          parentAborted,
        },
        effects: [idleEffect],
      };
    }

    case "turn_failed": {
      const child = state.children.get(input.threadId);
      if (!child) return { ok: false, reason: "not_found", state };
      if (!child.activeTurn) return { ok: false, reason: "not_running", state };

      const parentAborted = state.parentAborted || Boolean(input.parentAborted);
      const effects: SubagentPoolEffect[] = [];
      let nextError = child.error;

      if (!input.aborted) {
        nextError = input.errorMessage ?? "Subagent turn failed";
        effects.push({
          type: "emit_thread_error",
          threadId: input.threadId,
          message: nextError,
        });
      }

      effects.push({
        type: "emit_thread_idle",
        threadId: input.threadId,
        stopReason: input.aborted ? "end_turn" : "retries_exhausted",
        interrupted: input.aborted,
      });

      const nextChild: SubagentChildRecord = {
        threadId: child.threadId,
        pending: child.pending,
        paused: parentAborted ? true : child.paused,
        status: input.aborted ? "interrupted" : "failed",
        activeTurn: false,
        ...(child.output !== undefined ? { output: child.output } : {}),
        ...(nextError !== undefined ? { error: nextError } : {}),
      };

      return {
        ok: true,
        state: {
          ...withChild(state, nextChild),
          parentAborted,
        },
        effects,
      };
    }

    case "turn_yield_paused": {
      const child = state.children.get(input.threadId);
      if (!child) return { ok: false, reason: "not_found", state };
      if (!child.activeTurn) return { ok: false, reason: "not_running", state };
      const parentAborted = state.parentAborted || Boolean(input.parentAborted);
      if (!child.paused && !parentAborted) {
        return { ok: true, state, effects: [] };
      }
      const nextChild: SubagentChildRecord = {
        ...child,
        paused: true,
        status: "interrupted",
        activeTurn: false,
      };
      return {
        ok: true,
        state: {
          ...withChild(state, nextChild),
          parentAborted,
        },
        effects: [],
      };
    }

    case "interrupt": {
      const child = state.children.get(input.threadId);
      if (!child) return { ok: false, reason: "not_found", state };
      const nextChild: SubagentChildRecord = { ...child, paused: true };
      return {
        ok: true,
        state: withChild(state, nextChild),
        effects: child.activeTurn ? [{ type: "abort_turn", threadId: input.threadId }] : [],
      };
    }

    case "close": {
      const child = state.children.get(input.threadId);
      if (!child) return { ok: false, reason: "not_found", state };
      if (child.activeTurn) {
        return { ok: false, reason: "turn_still_active", state };
      }
      const wasClosed = child.status === "closed";
      const nextChild: SubagentChildRecord = {
        ...child,
        paused: true,
        status: "closed",
      };
      return {
        ok: true,
        state: withChild(state, nextChild),
        effects: wasClosed ? [] : [{ type: "emit_thread_terminated", threadId: input.threadId }],
      };
    }

    case "resume": {
      const check = canResumeSubagent(state, input.threadId, input.message !== undefined);
      if (!check.ok) {
        return { ok: false, reason: check.reason, state };
      }
      const child = state.children.get(input.threadId)!;
      if (input.message && child.pending.some((m) => m.id === input.message!.id)) {
        return { ok: false, reason: "duplicate_message_id", state };
      }
      const pending = input.message ? [...child.pending, input.message] : child.pending;

      if (child.activeTurn) {
        return {
          ok: true,
          state: withChild(state, { ...child, paused: false, pending }),
          effects: [],
        };
      }

      if (input.message !== undefined || child.pending.length > 0) {
        const nextChild: SubagentChildRecord = {
          ...child,
          paused: false,
          status: "running",
          activeTurn: true,
          pending,
        };
        return {
          ok: true,
          state: withChild(state, nextChild),
          effects: [{ type: "start_turn", threadId: input.threadId }],
        };
      }

      const nextChild: SubagentChildRecord = {
        ...child,
        paused: false,
        status: "idle",
        activeTurn: false,
      };
      return {
        ok: true,
        state: withChild(state, nextChild),
        effects: [
          {
            type: "emit_thread_idle",
            threadId: input.threadId,
            stopReason: "end_turn",
            interrupted: false,
          },
        ],
      };
    }

    case "parent_abort": {
      if (state.parentAborted && activeTurnExistsOnlyPaused(state)) {
        return { ok: true, state, effects: [] };
      }
      const children = new Map(state.children);
      const effects: SubagentPoolEffect[] = [];
      for (const [id, child] of children.entries()) {
        if (child.activeTurn) {
          children.set(id, { ...child, paused: true });
          effects.push({ type: "abort_turn", threadId: id });
        }
      }
      return {
        ok: true,
        state: { ...state, parentAborted: true, children },
        effects,
      };
    }
  }
}

function activeTurnExistsOnlyPaused(state: SubagentPoolState): boolean {
  for (const child of state.children.values()) {
    if (child.activeTurn && !child.paused) return false;
  }
  return true;
}
