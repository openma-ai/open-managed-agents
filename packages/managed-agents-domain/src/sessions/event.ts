import type { JsonObject } from "../json";
import type {
  MonetaryAmount,
  SessionAgent,
  SessionUsage,
} from "./session";

type SessionAgentView = SessionAgent;
type SessionUsageView = SessionUsage;
type SpendLimit = MonetaryAmount;

export interface TextContentBlock {
  type: "text";
  text: string;
}

export type ImageSource =
  | { type: "base64"; data: string; mediaType: string }
  | { type: "url"; url: string }
  | { type: "file"; fileId: string };

export interface ImageContentBlock {
  type: "image";
  source: ImageSource;
}

export type DocumentSource =
  | { type: "base64"; data: string; mediaType: string }
  | { type: "text"; data: string; mediaType: "text/plain" }
  | { type: "url"; url: string }
  | { type: "file"; fileId: string };

export interface DocumentContentBlock {
  type: "document";
  source: DocumentSource;
  context?: string | null;
  title?: string | null;
}

export interface RedactedContentBlock {
  type: "redacted";
}

export interface SearchResultContentBlock {
  type: "search_result";
  citations: { enabled: boolean };
  content: TextContentBlock[];
  source: string;
  title: string;
}

export type UserMessageContentBlock =
  | TextContentBlock
  | ImageContentBlock
  | DocumentContentBlock
  | RedactedContentBlock;

export type ToolResultContentBlock =
  | TextContentBlock
  | ImageContentBlock
  | DocumentContentBlock
  | SearchResultContentBlock;

export interface CompactionCoverageProvenance {
  sessionThreadId: string;
  fromRevision: number;
  fromIndex: number;
  throughRevision: number;
  throughIndex: number;
  throughEventId: string;
  snapshotRevision: number;
  snapshotIndex: number;
}

export type OutcomeRubric =
  | { type: "text"; content: string }
  | { type: "file"; fileId: string };

export type SendableSessionEvent =
  | { type: "user.message"; content: UserMessageContentBlock[] }
  | { type: "user.interrupt"; sessionThreadId?: string | null }
  | {
      type: "user.tool_confirmation";
      result: "allow" | "deny";
      toolUseId: string;
      denyMessage?: string | null;
    }
  | {
      type: "user.custom_tool_result";
      customToolUseId: string;
      content?: ToolResultContentBlock[];
      isError?: boolean | null;
    }
  | {
      type: "user.define_outcome";
      description: string;
      rubric: OutcomeRubric;
      maxIterations?: number | null;
    }
  | {
      type: "user.tool_result";
      toolUseId: string;
      content?: ToolResultContentBlock[];
      isError?: boolean | null;
    }
  | { type: "system.message"; content: TextContentBlock[] };

interface SentEventBase {
  /** Internal OAI RA input binding; not a public SDK field. */
  deferredUntilToolResults?: string[];
  /** Original call provenance after atomic release, preserving source order. */
  continuationToolUseIds?: string[];
  cancelled_at_ms?: number;
  id: string;
  processedAt?: string | null;
  /** Exhausted hold: unprocessed mid-run input retained; not withdrawable;
   *  advances with the next round of events. */
  heldAfterExhausted?: boolean;
}

export type SentSessionEvent =
  | (SentEventBase & {
      type: "user.message";
      content: UserMessageContentBlock[];
      sessionThreadId?: string | null;
    })
  | (SentEventBase & {
      type: "user.interrupt";
      /** Internal cancellation intent, atomically persisted with accepted input. */
      environmentWorkId?: string | null;
      sessionThreadId?: string | null;
    })
  | (SentEventBase & {
      type: "user.tool_confirmation";
      result: "allow" | "deny";
      toolUseId: string;
      denyMessage?: string | null;
      sessionThreadId?: string | null;
    })
  | (SentEventBase & {
      type: "user.custom_tool_result";
      customToolUseId: string;
      content?: ToolResultContentBlock[];
      isError?: boolean | null;
      sessionThreadId?: string | null;
    })
  | (SentEventBase & {
      type: "user.define_outcome";
      description: string;
      rubric: OutcomeRubric;
      maxIterations: number | null;
      outcomeId: string;
      processedAt: string;
    })
  | (SentEventBase & {
      type: "user.tool_result";
      toolUseId: string;
      content?: ToolResultContentBlock[];
      isError?: boolean | null;
      sessionThreadId?: string | null;
    })
  | (SentEventBase & {
      type: "system.message";
      content: TextContentBlock[];
    })
  /** Control-plane `session.updated` for a budget change. `resume` marks the
   * update that lifted a budget_reached pause: it admits a continuation
   * execution (no user input) on the primary thread. */
  | (SentEventBase & {
      type: "session.updated";
      budget: SpendLimit | null;
      resume?: boolean;
      agent?: undefined;
      metadata?: undefined;
      title?: undefined;
    });

export interface SessionUsageEventView {
  id: string;
  type: "session.usage";
  processedAt: string;
  usage: SessionUsageView;
  budget?: SpendLimit | null;
}

export type AgentMessageContentBlock = TextContentBlock | RedactedContentBlock;

export type SessionStopReason =
  | { type: "end_turn" }
  | { type: "requires_action"; eventIds: string[] }
  | { type: "retries_exhausted" }
  | { type: "budget_reached" };

export type SessionEventRetryStatus = "retrying" | "exhausted" | "terminal";

interface SessionExecutionErrorBase {
  message: string;
  retryStatus: SessionEventRetryStatus;
}

export type SessionExecutionError =
  | (SessionExecutionErrorBase & { type: "unknown_error" })
  | (SessionExecutionErrorBase & { type: "model_overloaded_error" })
  | (SessionExecutionErrorBase & { type: "model_rate_limited_error" })
  | (SessionExecutionErrorBase & { type: "model_request_failed_error" })
  | (SessionExecutionErrorBase & {
      type: "mcp_connection_failed_error";
      mcpServerName: string;
    })
  | (SessionExecutionErrorBase & {
      type: "mcp_authentication_failed_error";
      mcpServerName: string;
    })
  | (SessionExecutionErrorBase & { type: "billing_error" })
  | (SessionExecutionErrorBase & {
      type: "credential_host_unreachable_error";
      credentialId: string;
      vaultId: string;
    });

export interface SpanModelUsageView {
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
  inputTokens: number;
  outputTokens: number;
  speed?: "standard" | "fast" | null;
}

export interface AuxModelCallEventView {
  id: string;
  type: "aux.model_call";
  modelId: string;
  modelRole?: "aux" | "main";
  task: string;
  parentToolUseId?: string;
  durationMs: number;
  tokens: { input: number; output: number; cacheRead?: number };
  status: "ok" | "failed";
  error?: string;
  processedAt: string;
  sessionThreadId?: string | null;
}

export type HistorySessionEvent =
  | {
      id: string;
      type: "agent.custom_tool_use";
      input: JsonObject;
      name: string;
      processedAt: string;
      sessionThreadId?: string | null;
    }
  | {
      id: string;
      type: "agent.mcp_tool_result";
      sessionThreadId?: string | null;
      mcpToolUseId: string;
      processedAt: string;
      content?: ToolResultContentBlock[];
      isError?: boolean | null;
    }
  | {
      id: string;
      type: "agent.mcp_tool_use";
      input: JsonObject;
      mcpServerName: string;
      name: string;
      processedAt: string;
      evaluatedPermission?: "allow" | "ask" | "deny";
      sessionThreadId?: string | null;
    }
  | {
      id: string;
      type: "agent.message";
      sessionThreadId?: string | null;
      content: AgentMessageContentBlock[];
      processedAt: string;
    }
  | { id: string; type: "agent.thinking"; processedAt: string; sessionThreadId?: string | null }
  | {
      id: string;
      type: "agent.thread_context_compacted";
      processedAt: string;
      sessionThreadId?: string | null;
      summary?: UserMessageContentBlock[];
      originalMessageCount?: number;
      compactedMessageCount?: number;
      preTokens?: number;
      trigger?: "auto" | "manual";
      policy?: "summary" | "window_reset";
      windowIndex?: number;
      replacedRange?: { startSeq: number; endSeq: number };
      coverage?: CompactionCoverageProvenance;
    }
  | {
      id: string;
      type: "agent.thread_message_received";
      fromMessageId?: string;
      sessionThreadId?: string | null;
      content: UserMessageContentBlock[];
      fromSessionThreadId: string;
      processedAt: string;
      fromAgentName?: string | null;
    }
  | {
      id: string;
      type: "agent.thread_message_sent";
      sessionThreadId?: string | null;
      content: UserMessageContentBlock[];
      processedAt: string;
      toSessionThreadId: string;
      toAgentName?: string | null;
    }
  | {
      id: string;
      type: "agent.tool_result";
      sessionThreadId?: string | null;
      processedAt: string;
      toolUseId: string;
      content?: ToolResultContentBlock[];
      isError?: boolean | null;
    }
  | {
      id: string;
      type: "agent.tool_use";
      input: JsonObject;
      name: string;
      processedAt: string;
      evaluatedPermission?: "allow" | "ask" | "deny";
      sessionThreadId?: string | null;
    }
  | {
      id: string;
      type: "session.warning";
      source: string;
      message: string;
      processedAt: string;
      sessionThreadId?: string | null;
      details?: Record<string, unknown>;
    }
  | {
      id: string;
      type: "session.error";
      sessionThreadId?: string | null;
      error: SessionExecutionError;
      processedAt: string;
    }
  | {
      id: string;
      type: "session.status_idle";
      processedAt: string;
      stopReason: SessionStopReason;
    }
  | { id: string; type: "session.status_rescheduled"; processedAt: string }
  | { id: string; type: "session.status_running"; processedAt: string }
  | { id: string; type: "session.status_terminated"; processedAt: string }
  | {
      id: string;
      type: "session.thread_created";
      content?: TextContentBlock[];
      parentThreadId?: string;
      parentToolUseId?: string;
      agentName: string;
      processedAt: string;
      sessionThreadId: string;
    }
  | {
      id: string;
      type: "session.thread_status_idle";
      interrupted?: boolean;
      agentName: string;
      processedAt: string;
      sessionThreadId: string;
      stopReason: SessionStopReason;
    }
  | {
      id: string;
      type: "session.thread_status_rescheduled";
      agentName: string;
      processedAt: string;
      sessionThreadId: string;
    }
  | {
      id: string;
      type: "session.thread_status_running";
      agentName: string;
      processedAt: string;
      sessionThreadId: string;
    }
  | {
      id: string;
      type: "session.thread_status_terminated";
      agentName: string;
      processedAt: string;
      sessionThreadId: string;
    }
  | { id: string; type: "span.model_request_start"; processedAt: string; sessionThreadId?: string | null }
  | {
      id: string;
      type: "span.model_request_end";
      sessionThreadId?: string | null;
      isError: boolean | null;
      modelRequestStartId: string;
      modelUsage: SpanModelUsageView;
      processedAt: string;
    }
  | {
      id: string;
      type: "span.outcome_evaluation_start";
      iteration: number;
      outcomeId: string;
      processedAt: string;
    }
  | {
      id: string;
      type: "span.outcome_evaluation_ongoing";
      iteration: number;
      outcomeId: string;
      processedAt: string;
    }
  | {
      id: string;
      type: "span.outcome_evaluation_end";
      explanation: string;
      iteration: number;
      outcomeEvaluationStartId: string;
      outcomeId: string;
      processedAt: string;
      result: string;
      usage: SpanModelUsageView;
    }
  | AuxModelCallEventView
  | { id: string; type: "session.deleted"; processedAt: string }
  | {
      id: string;
      type: "session.updated";
      processedAt: string;
      agent?: SessionAgentView | null;
      budget?: SpendLimit | null;
      metadata?: Record<string, string>;
      title?: string | null;
    };

export type SessionEventView =
  | SentSessionEvent
  | SessionUsageEventView
  | HistorySessionEvent;

export type SessionEventDeltaType = "agent.message" | "agent.thinking";

/**
 * OMA extension (live stream only, never persisted in history): lifecycle of
 * one server-queued user.message absorbed into the running turn (`steered`).
 * Serialized as `system.user_message_steered`; openma-common decodes it into
 * OpenMA `turn.steered`.
 */
export interface OmaQueueLifecycleStreamEvent {
  type: "oma.queue_lifecycle";
  kind: "steered";
  eventId: string;
  sessionThreadId?: string;
  occurredAt: string;
}

export type StreamSessionEvent =
  | SessionEventView
  | OmaQueueLifecycleStreamEvent
  | {
      type: "event_start";
      event: { id: string; type: SessionEventDeltaType };
    }
  | {
      type: "event_delta";
      eventId: string;
      delta: {
        type: "content_delta";
        content: TextContentBlock;
        index?: number;
      };
    };
