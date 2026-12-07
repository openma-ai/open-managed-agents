export type SessionTurnInput =
  | {
      readonly type: "turn_begin";
      readonly fenceGeneration: number;
      readonly outcomeActive?: boolean;
    }
  | {
      readonly type: "persist_committed";
      readonly opId: number;
      readonly fenceGeneration: number;
    }
  | {
      readonly type: "preflight_outcome";
      readonly opId: number;
      readonly fenceGeneration: number;
      readonly outcome: "ready" | "parked_worker" | "client_action" | "budget_exhausted" | "fatal_error";
      readonly workerCallCount?: number;
      readonly clientCallCount?: number;
    }
  | {
      readonly type: "model_outcome";
      readonly opId: number;
      readonly fenceGeneration: number;
      readonly outcome: "end_turn" | "tool_calls" | "client_action" | "retryable_error" | "fatal_error" | "session_terminal";
      readonly workerCallCount?: number;
      readonly clientCallCount?: number;
    }
  | {
      readonly type: "tools_dispatched";
      readonly opId: number;
      readonly fenceGeneration: number;
      readonly parkedWorkerCount: number;
      readonly clientActionCount: number;
    }
  | {
      readonly type: "tools_resolved";
      readonly fenceGeneration: number;
      readonly remainingWorkerCalls: number;
      readonly remainingClientCalls: number;
    }
  | {
      readonly type: "client_resolved";
      readonly fenceGeneration: number;
      readonly remainingClientCalls: number;
      readonly remainingWorkerCalls: number;
    }
  | {
      readonly type: "outcome_evaluated";
      readonly opId: number;
      readonly fenceGeneration: number;
      readonly result: "satisfied" | "needs_revision" | "failed" | "interrupted" | "parked_worker";
      readonly parkedWorkerCount?: number;
      readonly clientActionCount?: number;
    }
  | {
      readonly type: "claim_settled";
      readonly opId: number;
      readonly fenceGeneration: number;
    }
  | { readonly type: "interrupt_requested" }
  | { readonly type: "budget_exhausted" }
  | { readonly type: "lease_lost"; readonly fenceGeneration: number }
  | { readonly type: "terminate_requested" };
