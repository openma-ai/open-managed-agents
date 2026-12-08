import type { RuntimeProducedSessionEvent } from "@open-managed-agents/managed-agents-ports/session-execution/port";
import type {
  SettleWorkStartupFailure,
  WorkStartupFailurePersistencePort,
  WorkStartupFailureReason,
} from "@open-managed-agents/managed-agents-ports/session-execution/work-startup-failure";

export type {
  SettleWorkStartupFailure,
  WorkStartupFailurePersistencePort,
  WorkStartupFailureReason,
} from "@open-managed-agents/managed-agents-ports/session-execution/work-startup-failure";

const startupMessages: Record<WorkStartupFailureReason, string> = {
  model_unavailable: "ACP startup requires an active workspace model card",
  anthropic_protocol_required: "ACP harness requires [anthropic-messages] on the configured model card",
  preparation_failed: "ACP session preparation failed",
};

/** Same exhausted startup outcome as the managed Node runtime. No provider
 * exception text crosses the persistence boundary. IDs/body are stable on retry. */
export function workStartupFailureEvents(input: SettleWorkStartupFailure): RuntimeProducedSessionEvent[] {
  const id = "work-startup:" + input.claim.workId + ":" + input.claim.generation + ":" + input.revision;
  return [
    { id: id + ":0", type: "session.error", processedAt: input.processedAt,
      error: { type: "unknown_error", message: input.reason && Object.hasOwn(startupMessages,input.reason) ? startupMessages[input.reason] : "ACP startup failed", retryStatus: "exhausted" } },
    { id: id + ":1", type: "session.status_idle", processedAt: input.processedAt,
      stopReason: { type: "retries_exhausted" } },
  ];
}
