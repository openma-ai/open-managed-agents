import type { Event } from "../../lib/events";

export type SessionRetryStatus = "retrying" | "exhausted" | "terminal";
export type ManagedSessionStatus = "idle" | "running" | "rescheduling" | "terminated";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeRetryStatus(raw: unknown): SessionRetryStatus | undefined {
  const value = isRecord(raw) ? raw.type : raw;
  return value === "retrying" || value === "exhausted" || value === "terminal"
    ? value
    : undefined;
}

/**
 * Extract CMA / OpenMA `retry_status` from a `session.error` event.
 * Supports both the official CMA object shape (`{ type: "retrying" | "exhausted" | "terminal" }`)
 * and the flat string shape (`"retrying" | "exhausted" | "terminal"`), whether located on
 * `event.error`, `event.data`, `event.data.error`, or top-level `event.retry_status`.
 */
export function readSessionErrorRetryStatus(ev: Event): SessionRetryStatus | undefined {
  const record = ev as Record<string, unknown>;
  const errorObj = isRecord(record.error) ? record.error : undefined;
  const dataObj = isRecord(record.data) ? record.data : undefined;
  const dataErrorObj = dataObj && isRecord(dataObj.error) ? dataObj.error : undefined;
  return (
    normalizeRetryStatus(errorObj?.retry_status)
    ?? normalizeRetryStatus(dataObj?.retry_status)
    ?? normalizeRetryStatus(dataErrorObj?.retry_status)
    ?? normalizeRetryStatus(record.retry_status)
  );
}

/**
 * Compute the next live session header status from a canonical GUI event.
 * Returns `null` when the event does not change the session's lifecycle status.
 */
export function nextSessionStatusFromEvent(ev: Event): ManagedSessionStatus | null {
  switch (ev.type) {
    case "session.running":
    case "session.status_running":
      return "running";
    case "session.rescheduled":
    case "session.status_rescheduled":
      return "rescheduling";
    case "session.idle":
    case "session.status_idle":
      return "idle";
    case "session.terminated":
    case "session.status_terminated":
      return "terminated";
    case "session.error": {
      const threadId =
        typeof ev.session_thread_id === "string" && ev.session_thread_id.length > 0
          ? ev.session_thread_id
          : undefined;
      if (threadId !== undefined && threadId !== "sthr_primary") return null;
      const retryStatus = readSessionErrorRetryStatus(ev);
      if (retryStatus === "retrying") return "rescheduling";
      if (retryStatus === "terminal") return "terminated";
      // `exhausted` settles the turn back to idle per CMA contract; untyped
      // legacy `session.error` keeps the defense-in-depth fallback to idle.
      return "idle";
    }
    default:
      return null;
  }
}

/**
 * True while the server is actively executing or automatically retrying a turn.
 */
export function isSessionActiveStatus(status: string): boolean {
  return status === "running" || status === "rescheduling";
}
