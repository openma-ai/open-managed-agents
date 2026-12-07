export type EvalTrialInput =
  | { readonly type: "start_provisioning"; readonly sessionId: string; readonly nowMs: number }
  | { readonly type: "enter_agent"; readonly nowMs: number; readonly messageEventId?: string }
  | { readonly type: "advance_message"; readonly messageEventId: string }
  | { readonly type: "interrupt_agent"; readonly nowMs: number }
  | { readonly type: "enter_verifying"; readonly nowMs: number; readonly agentTimedOut?: boolean }
  | { readonly type: "complete"; readonly nowMs: number; readonly reward: number }
  | { readonly type: "transient_phase_error"; readonly nowMs: number; readonly error: string }
  | { readonly type: "transient_finalize_error"; readonly nowMs: number; readonly error: string }
  | { readonly type: "fail"; readonly nowMs: number; readonly error: string }
  | { readonly type: "cancel"; readonly nowMs: number };
