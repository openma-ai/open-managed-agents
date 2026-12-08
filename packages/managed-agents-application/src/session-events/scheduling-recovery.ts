import { sessionExecutionPlacement } from "@open-managed-agents/domain/environment-work";
import { sessionExecutionEvents } from "@open-managed-agents/session-runtime-contract/coordination";
import { settleOnlyReason } from "@open-managed-agents/session-runtime-contract";
import type { SessionEventDispatchPort } from "@open-managed-agents/session-runtime-contract/dispatch";
import type { SessionExecutionContextSourcePort } from "@open-managed-agents/session-runtime-contract/context";
import type { SentSessionEvent } from "../ports/session-events";
import type { SessionRuntimeHistoryApplicationPort, SessionRuntimeHistoryEventView } from "@open-managed-agents/managed-agents-ports/session-execution/port";

const RUNNABLE_EVENT_TYPES = new Set([
  "user.message",
  "system.message",
  "user.tool_confirmation",
  "user.custom_tool_result",
  "user.tool_result",
  "user.define_outcome",
  "session.updated",
]);

function lastRetriesExhaustedIndex(rows: readonly SessionRuntimeHistoryEventView[]): number {
  let lastIdle = -1;
  rows.forEach((row, index) => {
    if (
      row.event.type === "session.status_idle"
      && "stopReason" in row.event
      && row.event.stopReason?.type === "retries_exhausted"
    ) {
      lastIdle = index;
    }
  });
  return lastIdle;
}

function pendingRunnableEvents(rows: readonly SessionRuntimeHistoryEventView[]): SentSessionEvent[] {
  // main's retries_exhausted hold: old queued inputs do not independently
  // start another turn. A fresh round after the terminal may wake a consumer.
  const lastIdle = lastRetriesExhaustedIndex(rows);
  const reason = settleOnlyReason(rows.map(row => row.event) as Array<{ type?: string; [key: string]: unknown }>);
  const candidates = rows.slice(lastIdle + 1).filter(row => {
    const event = row.event as SentSessionEvent;
    if (row.consumedByExecutionId || event.cancelled_at_ms != null
      || ("deferredUntilToolResults" in event && event.deferredUntilToolResults?.length)) return false;
    if (!RUNNABLE_EVENT_TYPES.has(event.type)) return false;
    if (["user.message", "system.message", "user.tool_confirmation"].includes(event.type) && event.processedAt !== null) return false;
    // A receipt-stamped result is not consumption: use consumedByExecutionId.
    if (reason !== null && (event.type === "user.message" || event.type === "system.message")) return false;
    return true;
  }).map(row => row.event as SentSessionEvent);
  return sessionExecutionEvents(candidates);
}

/** Returns true when a session has unconsumed runnable input OR an uncommitted
 * consumed turn (missing completion idle or resumed past a requires_action pause). */
export function sessionHasPendingWork(rows: readonly SessionRuntimeHistoryEventView[]): boolean {
  if (pendingRunnableEvents(rows).length > 0) return true;
  const lastIdle = lastRetriesExhaustedIndex(rows);
  const tail = rows.slice(lastIdle + 1);
  for (let idx = 0; idx < tail.length; idx++) {
    const row = tail[idx]!;
    const turnId = row.consumedByExecutionId;
    if (!turnId || !RUNNABLE_EVENT_TYPES.has(row.event.type)) continue;
    if (row.event.type === "session.updated" && (row.event as { resume?: boolean }).resume !== true) continue;
    const after = tail.slice(idx + 1).filter(r => r.executionId === turnId);
    const hasCompletion = after.some(
      r => r.event.type === "session.status_idle"
        && "stopReason" in r.event
        && r.event.stopReason?.type !== "requires_action",
    );
    if (hasCompletion) continue;
    let lastPauseIdx = -1;
    for (let i = after.length - 1; i >= 0; i--) {
      const ev = after[i]!.event;
      if (ev.type === "session.status_idle" && "stopReason" in ev && ev.stopReason?.type === "requires_action") {
        lastPauseIdx = i;
        break;
      }
    }
    if (lastPauseIdx === -1) return true;
    if (after.slice(lastPauseIdx + 1).some(r => r.event.type === "session.status_running")) return true;
  }
  return false;
}

export interface SessionSchedulingRecoveryDependencies {
  workspaceId: string;
  execution: SessionExecutionContextSourcePort;
  history: SessionRuntimeHistoryApplicationPort;
  dispatch: SessionEventDispatchPort;
}

/** Recovers admission-to-consumer delivery, not an execution. Ownership and
 * consumption remain in Work/the canonical log; this creates no new ledger. */
export class SessionSchedulingRecoveryService {
  constructor(private readonly dependencies: SessionSchedulingRecoveryDependencies) {}

  private async loadOrderedHistory(input: { sessionId: string }) {
    const scope = { workspaceId: this.dependencies.workspaceId, sessionId: input.sessionId };
    const context = await this.dependencies.execution.find(scope);
    if (!context) return { type: "not_found" as const };
    if (context.session.archivedAt !== null || context.environment.archivedAt !== null
      || sessionExecutionPlacement(context.environment, context.session).authority !== "environment_work") {
      return { type: "idle" as const };
    }
    const history = await this.dependencies.history.loadSessionRuntimeHistory(input);
    if (history.type === "not_found") return { type: "not_found" as const };
    if (history.revision !== context.revision) return { type: "stale" as const };
    if (!history.orderedEvents) throw new Error("Scheduling recovery requires canonical source positions");
    const rows = [...(history.orderedInitialEvents ?? []), ...history.orderedEvents]
      .sort((a, b) => a.position.revision - b.position.revision || a.position.index - b.position.index);
    return { type: "loaded" as const, scope, context, revision: history.revision!, rows };
  }

  async hasPendingWork(input: { sessionId: string }): Promise<boolean> {
    const loaded = await this.loadOrderedHistory(input);
    if (loaded.type !== "loaded") return false;
    return sessionHasPendingWork(loaded.rows);
  }

  async recoverSessionScheduling(input: { sessionId: string }): Promise<{ type: "scheduled" | "idle" | "stale" | "not_found" }> {
    const loaded = await this.loadOrderedHistory(input);
    if (loaded.type !== "loaded") return { type: loaded.type };
    const events = pendingRunnableEvents(loaded.rows);
    if (!events.length) return { type: "idle" };
    if (!this.dependencies.dispatch.recoverSessionScheduling) throw new Error("Scheduling recovery dispatch is not configured");
    await this.dependencies.dispatch.recoverSessionScheduling({
      ...loaded.scope,
      session: loaded.context.session,
      environment: loaded.context.environment,
      events,
      expectedSessionRevision: loaded.revision,
    });
    return { type: "scheduled" };
  }
}
