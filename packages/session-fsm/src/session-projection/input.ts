import type { ToolExecutionConcurrency } from "../types";
import {
  PRIMARY_SESSION_THREAD_ID,
  type SessionOpenCallKind,
  type SessionThreadReadyKind,
} from "./state";

/** Normalized event shape accepted by `foldSessionEvent` (works for both wire snake_case and application camelCase events). */
export interface SessionProjectionEvent {
  seq: number;
  id?: string;
  type: string;
  threadId?: string;
  session_thread_id?: string;
  sessionThreadId?: string;
  processedAtMs?: number;
  /** Tool call / result identifiers. */
  name?: string;
  tool_use_id?: string;
  toolUseId?: string;
  custom_tool_use_id?: string;
  customToolUseId?: string;
  mcp_tool_use_id?: string;
  mcpToolUseId?: string;
  /** Permission & confirmation fields. */
  evaluated_permission?: string;
  evaluatedPermission?: string;
  result?: string;
  /** Tool dispatch hints optionally carried on tool events. */
  concurrency?: ToolExecutionConcurrency;
  resource_key?: string;
  resourceKey?: string;
  call_kind?: SessionOpenCallKind;
  callKind?: SessionOpenCallKind;
  external_handle?: string;
  externalHandle?: string;
  /** Outcome fields. */
  outcome_id?: string;
  outcomeId?: string;
  iteration?: number;
  /** Status / stop reason / warning / usage fields. */
  stop_reason?: { type?: string };
  stopReason?: { type?: string };
  source?: string;
  details?: Record<string, unknown>;
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheReadInputTokens?: number;
    cacheCreationInputTokens?: number;
  };
  /** When true on `user.define_outcome`, immediately marks `readyKind = 'model'` (Node semantics); false leaves readyKind unchanged until `user.message` (CF OMA semantics). */
  defineOutcomeTriggersTurn?: boolean;
}

export function projectionEventThreadId(event: {
  threadId?: string;
  sessionThreadId?: string;
  session_thread_id?: string;
}): string {
  if (typeof event.threadId === "string" && event.threadId.length > 0) return event.threadId;
  if (typeof event.sessionThreadId === "string" && event.sessionThreadId.length > 0) return event.sessionThreadId;
  if (typeof event.session_thread_id === "string" && event.session_thread_id.length > 0) return event.session_thread_id;
  return PRIMARY_SESSION_THREAD_ID;
}

export type SessionProjectionFsmInput =
  | { readonly type: "event_committed"; readonly event: SessionProjectionEvent }
  | {
      readonly type: "claim_requested";
      readonly ownerId: string;
      readonly attemptId: string;
      readonly nowMs: number;
      readonly leaseTtlMs: number;
      readonly allowedReadyKinds?: readonly SessionThreadReadyKind[];
    }
  | {
      readonly type: "lease_renewed";
      readonly ownerId: string;
      readonly attemptId: string;
      readonly generation: number;
      readonly nowMs: number;
      readonly leaseTtlMs: number;
    }
  | { readonly type: "lease_expired"; readonly nowMs: number }
  | {
      readonly type: "claim_settled";
      readonly ownerId: string;
      readonly attemptId: string;
      readonly generation: number;
      readonly nextReadyKind?: SessionThreadReadyKind;
      readonly nextReadyAtMs?: number | null;
    };
