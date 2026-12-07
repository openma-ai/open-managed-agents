import type { SubagentStopReason } from "./state";

export type SubagentPoolEffect =
  | { readonly type: "start_turn"; readonly threadId: string }
  | { readonly type: "abort_turn"; readonly threadId: string }
  | { readonly type: "emit_thread_error"; readonly threadId: string; readonly message: string }
  | {
      readonly type: "emit_thread_idle";
      readonly threadId: string;
      readonly stopReason: SubagentStopReason;
      readonly interrupted: boolean;
    }
  | { readonly type: "emit_thread_terminated"; readonly threadId: string };

export type SubagentPoolRejectionReason =
  | "parent_aborted"
  | "concurrency_limit_reached"
  | "no_pending_create"
  | "already_exists"
  | "not_found"
  | "closed"
  | "not_running"
  | "turn_still_active"
  | "message_mismatch"
  | "duplicate_message_id";
