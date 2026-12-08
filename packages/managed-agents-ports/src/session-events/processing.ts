import type { SessionEventView } from "@open-managed-agents/domain/sessions";

export interface MarkSessionEventsProcessedCommand {
  workspaceId: string;
  sessionId: string;
  eventIds: string[];
  processedAt: string;
  consumedByExecutionId?: string;
}

export interface SessionEventsProcessedSink {
  /** Re-emit the stamped events (same ids) on the live Session stream. */
  emit(events: SessionEventView[]): void | Promise<void>;
}
