import type { SessionOpenCall, SessionThreadProjection } from "./state";

export type WakeTarget = "model" | "tool" | "outcome" | "env_dispatcher";

export interface SessionProjectionDelta {
  applied: boolean;
  thread: SessionThreadProjection;
  upsertedCalls: SessionOpenCall[];
  deletedCallIds: string[];
  wakeTargets: WakeTarget[];
}

export type SessionStepDecision =
  | { type: "call_model"; threadId: string; fromSeq: number }
  | { type: "evaluate_outcome"; threadId: string; outcomeId: string; iteration: number }
  | { type: "compact"; threadId: string; fromSeq: number }
  | { type: "await_tools"; threadId: string; workerCallIds: string[]; heldCallIds: string[] }
  | { type: "await_client"; threadId: string; clientCallIds: string[] }
  | { type: "idle"; threadId: string }
  | { type: "terminated"; threadId: string };

export type SessionProjectionEffect =
  | { readonly type: "wake"; readonly target: WakeTarget; readonly threadId: string }
  | { readonly type: "revoke_sandbox_token"; readonly threadId: string; readonly fenceGeneration: number }
  | {
      readonly type: "schedule_reclaim";
      readonly threadId: string;
      readonly fenceGeneration: number;
      readonly expiresAtMs: number;
    };
