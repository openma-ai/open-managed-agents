import type { StepResult } from "../types";
import type { EvalTrialEffect, EvalTrialRejectionReason } from "./effect";
import type { EvalTrialInput } from "./input";
import { isEvalTerminalStatus, type EvalTrialFsmState } from "./state";

function omitErrorAndReward(state: EvalTrialFsmState): Omit<EvalTrialFsmState, "error" | "reward"> {
  const { error: _err, reward: _rew, ...rest } = state;
  return rest;
}

/** Pure deterministic transition function for `EvalTrial` lifecycle (`INV-S11`, `INV-L8`). */
export function stepEvalTrial(
  state: EvalTrialFsmState,
  input: EvalTrialInput,
): StepResult<EvalTrialFsmState, EvalTrialEffect, EvalTrialRejectionReason> {
  if (isEvalTerminalStatus(state.status)) {
    return { ok: false, reason: "already_terminal", state };
  }

  switch (input.type) {
    case "start_provisioning": {
      if (state.status !== "pending") {
        return { ok: false, reason: "illegal_phase_transition", state };
      }
      if (!input.sessionId) {
        return { ok: false, reason: "missing_session_id", state };
      }
      const { error: _err, reward: _rew, endedAtMs: _end, ...base } = state;
      return {
        ok: true,
        state: {
          ...base,
          status: "running",
          phase: "provisioning",
          sessionId: input.sessionId,
          startedAtMs: input.nowMs,
          currentMessageIndex: 0,
          agentTimedOut: false,
          attempts: 0,
          finalizeRetryCount: 0,
        },
        effects: [],
      };
    }

    case "enter_agent": {
      if (state.status !== "running" || state.phase !== "provisioning") {
        return { ok: false, reason: "illegal_phase_transition", state };
      }
      const needsMessageId = state.kind === "messages" || state.mode === "agent";
      if (needsMessageId && !input.messageEventId) {
        return { ok: false, reason: "missing_message_event_id", state };
      }
      const { error: _err, ...base } = state;
      return {
        ok: true,
        state: {
          ...base,
          phase: "agent",
          agentStartedAtMs: input.nowMs,
          attempts: 0,
          ...(input.messageEventId !== undefined ? { messageEventId: input.messageEventId } : {}),
        },
        effects: [],
      };
    }

    case "advance_message": {
      if (state.kind !== "messages") {
        return { ok: false, reason: "unsupported_for_kind", state };
      }
      if (state.status !== "running" || state.phase !== "agent") {
        return { ok: false, reason: "illegal_phase_transition", state };
      }
      const nextIndex = state.currentMessageIndex + 1;
      if (nextIndex >= state.totalMessages) {
        return { ok: false, reason: "no_more_messages", state };
      }
      if (!input.messageEventId) {
        return { ok: false, reason: "missing_message_event_id", state };
      }
      return {
        ok: true,
        state: {
          ...state,
          currentMessageIndex: nextIndex,
          messageEventId: input.messageEventId,
          finalizeRetryCount: 0,
        },
        effects: [],
      };
    }

    case "interrupt_agent": {
      if (state.status !== "running" || state.phase !== "agent") {
        return { ok: false, reason: "illegal_phase_transition", state };
      }
      if (state.interruptedAtMs !== undefined) {
        return { ok: false, reason: "already_interrupted", state };
      }
      return {
        ok: true,
        state: {
          ...state,
          agentTimedOut: true,
          interruptedAtMs: input.nowMs,
        },
        effects: state.sessionId ? [{ type: "interrupt_session", sessionId: state.sessionId }] : [],
      };
    }

    case "enter_verifying": {
      if (state.kind !== "harbor") {
        return { ok: false, reason: "unsupported_for_kind", state };
      }
      if (state.status !== "running" || state.phase !== "agent") {
        return { ok: false, reason: "illegal_phase_transition", state };
      }
      const { error: _err, ...base } = state;
      return {
        ok: true,
        state: {
          ...base,
          phase: "verifying",
          verifyStartedAtMs: input.nowMs,
          attempts: 0,
          agentTimedOut: state.agentTimedOut || Boolean(input.agentTimedOut),
        },
        effects: [],
      };
    }

    case "complete": {
      if (!Number.isFinite(input.reward)) {
        return { ok: false, reason: "invalid_reward", state };
      }
      if (state.status !== "running") {
        return { ok: false, reason: "illegal_phase_transition", state };
      }
      if (state.kind === "messages") {
        if (state.phase !== "agent") {
          return { ok: false, reason: "illegal_phase_transition", state };
        }
        if (state.currentMessageIndex + 1 < state.totalMessages) {
          return { ok: false, reason: "messages_remaining", state };
        }
      } else if (state.phase !== "verifying") {
        return { ok: false, reason: "illegal_phase_transition", state };
      }

      const effects: EvalTrialEffect[] = [{ type: "trial_completed", reward: input.reward }];
      if (state.kind === "harbor" && state.sessionId) {
        effects.push({ type: "release_sandbox", sessionId: state.sessionId });
      }

      return {
        ok: true,
        state: {
          ...omitErrorAndReward(state),
          status: "completed",
          phase: "done",
          endedAtMs: input.nowMs,
          reward: input.reward,
        },
        effects,
      };
    }

    case "transient_phase_error": {
      if (state.kind !== "harbor") {
        return { ok: false, reason: "unsupported_for_kind", state };
      }
      if (state.status !== "running") {
        return { ok: false, reason: "illegal_phase_transition", state };
      }
      const nextAttempts = state.attempts + 1;
      if (nextAttempts >= state.maxAttempts) {
        const error = `${input.error} (after ${nextAttempts} attempts)`;
        return {
          ok: true,
          state: {
            ...state,
            status: "failed",
            phase: "done",
            endedAtMs: input.nowMs,
            attempts: nextAttempts,
            error,
          },
          effects: [{ type: "trial_failed", error }],
        };
      }
      return {
        ok: true,
        state: {
          ...state,
          attempts: nextAttempts,
          error: input.error,
        },
        effects: [],
      };
    }

    case "transient_finalize_error": {
      if (state.kind !== "messages") {
        return { ok: false, reason: "unsupported_for_kind", state };
      }
      if (state.status !== "running" || state.phase !== "agent") {
        return { ok: false, reason: "illegal_phase_transition", state };
      }
      if (state.currentMessageIndex + 1 < state.totalMessages) {
        return { ok: false, reason: "messages_remaining", state };
      }
      const nextRetries = state.finalizeRetryCount + 1;
      if (nextRetries >= state.maxFinalizeRetries) {
        const error = `events_unavailable_during_finalize (${nextRetries} attempts): ${input.error.slice(0, 200)}`;
        return {
          ok: true,
          state: {
            ...state,
            status: "failed",
            phase: "done",
            endedAtMs: input.nowMs,
            finalizeRetryCount: nextRetries,
            error,
          },
          effects: [{ type: "trial_failed", error }],
        };
      }
      return {
        ok: true,
        state: {
          ...state,
          finalizeRetryCount: nextRetries,
        },
        effects: [],
      };
    }

    case "fail": {
      const effects: EvalTrialEffect[] = [{ type: "trial_failed", error: input.error }];
      if (state.kind === "harbor" && state.phase === "verifying" && state.sessionId) {
        effects.push({ type: "release_sandbox", sessionId: state.sessionId });
      }
      return {
        ok: true,
        state: {
          ...state,
          status: "failed",
          phase: "done",
          endedAtMs: input.nowMs,
          error: input.error,
        },
        effects,
      };
    }

    case "cancel": {
      const effects: EvalTrialEffect[] = [
        { type: "trial_cancelled", ...(state.sessionId ? { sessionId: state.sessionId } : {}) },
      ];
      if (state.sessionId) {
        effects.unshift(
          { type: "interrupt_session", sessionId: state.sessionId },
          { type: "release_sandbox", sessionId: state.sessionId },
        );
      }
      return {
        ok: true,
        state: {
          ...state,
          status: "cancelled",
          phase: "done",
          endedAtMs: input.nowMs,
        },
        effects,
      };
    }
  }
}
