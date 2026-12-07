import type { SubagentFactRecord, SubagentPendingMessage } from "./state";

export type SubagentPoolInput =
  | { readonly type: "create_begin" }
  | { readonly type: "create_abort" }
  | { readonly type: "create_commit"; readonly threadId: string }
  | { readonly type: "restore"; readonly threadId: string; readonly facts: readonly SubagentFactRecord[] }
  | { readonly type: "send"; readonly threadId: string; readonly message: SubagentPendingMessage }
  | { readonly type: "turn_message_delivered"; readonly threadId: string; readonly messageId: string }
  | {
      readonly type: "turn_completed";
      readonly threadId: string;
      readonly stopReason: "end_turn" | "budget_reached";
      readonly aborted: boolean;
      readonly lastAgentMessage?: string;
      readonly parentAborted?: boolean;
    }
  | {
      readonly type: "turn_failed";
      readonly threadId: string;
      readonly aborted: boolean;
      readonly errorMessage?: string;
      readonly parentAborted?: boolean;
    }
  | {
      readonly type: "turn_yield_paused";
      readonly threadId: string;
      readonly parentAborted?: boolean;
    }
  | { readonly type: "interrupt"; readonly threadId: string }
  | { readonly type: "close"; readonly threadId: string }
  | { readonly type: "resume"; readonly threadId: string; readonly message?: SubagentPendingMessage }
  | { readonly type: "parent_abort" };
