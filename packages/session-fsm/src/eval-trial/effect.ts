export type EvalTrialEffect =
  | { readonly type: "interrupt_session"; readonly sessionId: string }
  | { readonly type: "release_sandbox"; readonly sessionId: string }
  | { readonly type: "trial_completed"; readonly reward: number }
  | { readonly type: "trial_failed"; readonly error: string }
  | { readonly type: "trial_cancelled"; readonly sessionId?: string };

export type EvalTrialRejectionReason =
  | "already_terminal"
  | "illegal_phase_transition"
  | "missing_session_id"
  | "missing_message_event_id"
  | "invalid_reward"
  | "unsupported_for_kind"
  | "no_more_messages"
  | "messages_remaining"
  | "already_interrupted";
