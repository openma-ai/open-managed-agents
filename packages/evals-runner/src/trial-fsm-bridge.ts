import {
  DEFAULT_EVAL_MAX_ATTEMPTS,
  DEFAULT_EVAL_MAX_FINALIZE_RETRIES,
  stepEvalTrial,
  type EvalTrialEffect,
  type EvalTrialFsmState,
  type EvalTrialInput,
  type EvalTrialKind,
  type EvalTrialMode,
} from "@open-managed-agents/session-fsm/eval-trial";
import type { EvalTrialResult } from "./types";

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function parseIsoMs(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export function trialToFsmState(
  kind: EvalTrialKind,
  mode: EvalTrialMode,
  totalMessages: number,
  trial: EvalTrialResult,
): EvalTrialFsmState {
  const startedAtMs = parseIsoMs(trial.started_at);
  const endedAtMs = parseIsoMs(trial.ended_at);
  const agentStartedAtMs = parseIsoMs(trial.agent_started_at);
  const interruptedAtMs = parseIsoMs(trial.interrupted_at);
  const verifyStartedAtMs = parseIsoMs(trial.verify_started_at);

  return {
    kind,
    mode,
    status: trial.status,
    ...(trial.phase !== undefined ? { phase: trial.phase } : {}),
    ...(trial.session_id !== undefined ? { sessionId: trial.session_id } : {}),
    ...(startedAtMs !== undefined ? { startedAtMs } : {}),
    ...(endedAtMs !== undefined ? { endedAtMs } : {}),
    ...(agentStartedAtMs !== undefined ? { agentStartedAtMs } : {}),
    ...(interruptedAtMs !== undefined ? { interruptedAtMs } : {}),
    ...(verifyStartedAtMs !== undefined ? { verifyStartedAtMs } : {}),
    currentMessageIndex: trial.current_message_index ?? 0,
    totalMessages: kind === "messages" ? Math.max(1, totalMessages) : 1,
    ...(trial.message_event_id !== undefined ? { messageEventId: trial.message_event_id } : {}),
    agentTimedOut: Boolean(trial.agent_timed_out),
    attempts: trial.attempts ?? 0,
    maxAttempts: DEFAULT_EVAL_MAX_ATTEMPTS,
    finalizeRetryCount: trial.finalize_retry_count ?? 0,
    maxFinalizeRetries: DEFAULT_EVAL_MAX_FINALIZE_RETRIES,
    ...(trial.reward !== undefined ? { reward: trial.reward } : {}),
    ...(trial.error !== undefined ? { error: trial.error } : {}),
  };
}

export function applyFsmStateToTrial(
  kind: EvalTrialKind,
  trial: EvalTrialResult,
  next: EvalTrialFsmState,
): void {
  trial.status = next.status;
  if (next.phase !== undefined) trial.phase = next.phase;
  else delete trial.phase;

  if (next.sessionId !== undefined) trial.session_id = next.sessionId;
  if (next.startedAtMs !== undefined) trial.started_at = iso(next.startedAtMs);
  if (next.endedAtMs !== undefined) trial.ended_at = iso(next.endedAtMs);
  if (next.agentStartedAtMs !== undefined) trial.agent_started_at = iso(next.agentStartedAtMs);
  if (next.interruptedAtMs !== undefined) trial.interrupted_at = iso(next.interruptedAtMs);
  if (next.verifyStartedAtMs !== undefined) trial.verify_started_at = iso(next.verifyStartedAtMs);
  if (next.messageEventId !== undefined) trial.message_event_id = next.messageEventId;

  if (kind === "messages" && next.status !== "pending") {
    trial.current_message_index = next.currentMessageIndex;
  }
  if (next.agentTimedOut) {
    trial.agent_timed_out = true;
  }
  if (kind === "harbor" && (next.attempts > 0 || trial.attempts !== undefined || next.status === "running")) {
    trial.attempts = next.attempts;
  }
  if (next.finalizeRetryCount > 0 || trial.finalize_retry_count !== undefined) {
    trial.finalize_retry_count = next.finalizeRetryCount;
  }
  if (next.reward !== undefined) {
    trial.reward = next.reward;
  }
  if (next.error !== undefined) {
    trial.error = next.error;
  } else {
    delete trial.error;
  }
}

export function stepTrialRecord(
  kind: EvalTrialKind,
  mode: EvalTrialMode,
  totalMessages: number,
  trial: EvalTrialResult,
  input: EvalTrialInput,
): readonly EvalTrialEffect[] {
  const fsmState = trialToFsmState(kind, mode, totalMessages, trial);
  const res = stepEvalTrial(fsmState, input);
  if (!res.ok) {
    throw new Error(`Invalid EvalTrial transition ${input.type} from ${fsmState.status}/${String(fsmState.phase)}: ${res.reason}`);
  }
  applyFsmStateToTrial(kind, trial, res.state);
  return res.effects;
}
