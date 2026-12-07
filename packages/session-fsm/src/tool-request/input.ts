import type { ToolExecutionConcurrency } from "../types";
import type {
  ToolRequestExecutionStatus,
  ToolRequestFenceRecord,
} from "./state";

export interface EnqueueToolRequestPoolInput {
  readonly type: "enqueue";
  readonly id: string;
  readonly idempotencyKey: string;
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly sessionThreadId?: string;
  readonly toolUseId: string;
  readonly toolName: string;
  readonly payloadFingerprint: string;
  readonly concurrency: ToolExecutionConcurrency;
  readonly resourceKey?: string;
  readonly createdAtMs: number;
  readonly availableAtMs?: number;
}

export interface ReclaimExpiredToolRequestPoolInput {
  readonly type: "reclaim_expired";
  readonly nowMs: number;
  readonly maxAttempts?: number;
  readonly workspaceId?: string;
  readonly sessionId?: string;
}

export interface PollToolRequestPoolInput {
  readonly type: "poll";
  readonly workerId: string;
  readonly nowMs: number;
  readonly leaseTtlMs: number;
  readonly limit?: number;
  readonly maxSessionConcurrency?: number;
  readonly maxAttempts?: number;
  readonly workspaceId?: string;
  readonly sessionId?: string;
  readonly toolNames?: readonly string[];
  readonly excludeToolNames?: readonly string[];
  readonly toolNamePrefixes?: readonly string[];
  readonly excludeToolNamePrefixes?: readonly string[];
  readonly skipReclaim?: boolean;
}

export interface RenewToolRequestPoolInput {
  readonly type: "renew";
  readonly fence: ToolRequestFenceRecord;
  readonly renewedAtMs: number;
  readonly leaseTtlMs: number;
}

export interface CompleteToolRequestPoolInput {
  readonly type: "complete";
  readonly fence: ToolRequestFenceRecord;
  readonly status: ToolRequestExecutionStatus;
  readonly isError: boolean;
  readonly completedAtMs: number;
  readonly outcome?: "dispatched_unknown";
  readonly exhausted?: boolean;
}

export interface CancelToolRequestPoolInput {
  readonly type: "cancel";
  readonly requestId: string;
  readonly cancelledAtMs: number;
  readonly fence?: ToolRequestFenceRecord;
}

export interface CancelSessionToolRequestPoolInput {
  readonly type: "cancel_session";
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly sessionThreadId?: string;
  readonly cancelledAtMs: number;
}

export interface MarkPublishedToolRequestPoolInput {
  readonly type: "mark_published";
  readonly requestId: string;
  readonly publishedAtMs: number;
}

export type ToolRequestPoolInput =
  | EnqueueToolRequestPoolInput
  | ReclaimExpiredToolRequestPoolInput
  | PollToolRequestPoolInput
  | RenewToolRequestPoolInput
  | CompleteToolRequestPoolInput
  | CancelToolRequestPoolInput
  | CancelSessionToolRequestPoolInput
  | MarkPublishedToolRequestPoolInput;
