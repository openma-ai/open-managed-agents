export type SessionTurnEffect =
  | {
      readonly type: "persist_events";
      readonly opId: number;
      readonly fenceGeneration: number;
      readonly reason:
        | "turn_start"
        | "model_output"
        | "tool_dispatch"
        | "outcome_eval"
        | "turn_idle"
        | "turn_terminated";
    }
  | { readonly type: "run_preflight"; readonly opId: number; readonly fenceGeneration: number }
  | { readonly type: "call_model"; readonly opId: number; readonly fenceGeneration: number }
  | {
      readonly type: "dispatch_tools";
      readonly opId: number;
      readonly fenceGeneration: number;
      readonly workerCallCount: number;
      readonly clientCallCount: number;
    }
  | {
      readonly type: "evaluate_outcome";
      readonly opId: number;
      readonly fenceGeneration: number;
      readonly iteration: number;
    }
  | {
      readonly type: "settle_claim";
      readonly opId: number;
      readonly fenceGeneration: number;
      readonly nextReadyKind: "none" | "model";
    };
