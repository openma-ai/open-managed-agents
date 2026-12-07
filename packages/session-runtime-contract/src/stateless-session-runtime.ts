/**
 * Code-owned Stateless Session Runtime Adapter (ADR 0018 / ADR 0019).
 *
 * Implements the 5 inbound session runtime ports (`SessionLifecycleCommandPort`,
 * `SessionEventDispatchPort`, `SessionThreadLifecycleCommandPort`,
 * `SessionEventStreamPort`, `SessionThreadEventStreamPort`) purely in TypeScript
 * over `EventProjectionStorePort`, `decideSessionStep`, and a stream adapter —
 * zero Durable Objects and zero database-specific SQL.
 */

import type {
  SentSessionEvent,
  Session,
  SessionBootstrapEvent,
  SessionEventDeltaType,
  StreamSessionEvent,
} from "@open-managed-agents/domain/sessions";
import type { SessionStepDecision } from "@open-managed-agents/session-fsm/session-projection";
import type { AcceptedSessionEvents, SessionEventDispatchPort } from "./dispatch";
import type {
  SessionLifecycleCommandPort,
  StartSessionExecution,
  StopSessionExecution,
} from "./lifecycle";
import {
  decideSessionStep,
  PRIMARY_SESSION_THREAD_ID,
  projectionEventThreadId,
  type EventProjectionStorePort,
  type SessionProjectionEvent,
  type SessionProjectionState,
} from "./projection";
import type { SessionEventStreamPort, SubscribeSessionEvents } from "./stream";

export interface ArchivedSessionThreadInput {
  workspaceId: string;
  sessionId: string;
  threadId: string;
  session: Session;
  thread: { id: string };
}

export interface SubscribeSessionThreadEventsInput {
  workspaceId: string;
  sessionId: string;
  threadId: string;
  session: Session;
  thread: { id: string };
  deltaEventTypes?: SessionEventDeltaType[];
}

export interface StatelessSessionWakeHint {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly threadId: string;
  readonly reason: "session_started" | "events_accepted";
  readonly decision: SessionStepDecision;
}

export type StatelessSessionStreamAdapter = SessionEventStreamPort & {
  subscribe(
    input: SubscribeSessionEvents | SubscribeSessionThreadEventsInput,
  ): AsyncIterable<StreamSessionEvent>;
};

export interface StatelessSessionRuntimeAdapterOptions {
  projectionStore: EventProjectionStorePort;
  eventStream: StatelessSessionStreamAdapter;
  /**
   * When `true` (default), `sessionEventsAccepted` directly folds accepted events into
   * `projectionStore` (for standalone hosts / in-memory tests). Set to `false` when paired
   * with `SqlSessionEventStore({ onEventsAppended: createSqlSessionProjectionEventSync(...) })`
   * so canonical committed events are caught up strictly via `event_seq` rather than
   * synthesizing synthetic sequence numbers.
   */
  foldOnAccept?: boolean;
  /** Synchronize projection from canonical committed `managed_session_events` (recommended when `foldOnAccept: false`). */
  syncProjection?: (scope: {
    workspaceId: string;
    sessionId: string;
    threadId: string;
  }) => Promise<SessionProjectionState>;
  /** Persist initial bootstrap events into canonical `managed_session_events` with real monotonic `event_seq`. */
  appendCanonicalBootstrapEvents?: (input: StartSessionExecution) => Promise<void>;
  /** Persist canonical terminal lifecycle event (`session.status_terminated` / `session.thread_status_terminated`). */
  appendCanonicalTerminalEvent?: (input: {
    workspaceId: string;
    sessionId: string;
    threadId: string;
    type: "session.status_terminated" | "session.thread_status_terminated";
    processedAtMs: number;
  }) => Promise<void>;
  onWake?: (hint: StatelessSessionWakeHint) => Promise<void> | void;
  onSessionStopped?: (input: StopSessionExecution) => Promise<void> | void;
  nowMs?: () => number;
}

function isRunnableStepDecision(decision: SessionStepDecision): boolean {
  return (
    decision.type === "call_model"
    || decision.type === "evaluate_outcome"
    || decision.type === "compact"
  );
}

function parseTimestampOrFallback(raw: string | null | undefined, fallbackMs: number): number {
  if (typeof raw === "string" && raw.length > 0) {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallbackMs;
}

/** Convert a canonical bootstrap or sent domain event into a Ring-1 `SessionProjectionEvent`. */
export function toSessionProjectionEvent(
  event: SessionBootstrapEvent | SentSessionEvent,
  seq: number,
  fallbackNowMs: number,
): SessionProjectionEvent {
  const id = "id" in event && typeof event.id === "string" ? event.id : undefined;
  const sessionThreadId =
    "sessionThreadId" in event && typeof event.sessionThreadId === "string"
      ? event.sessionThreadId
      : undefined;
  const toolUseId =
    "toolUseId" in event && typeof event.toolUseId === "string"
      ? event.toolUseId
      : undefined;
  const customToolUseId =
    "customToolUseId" in event && typeof event.customToolUseId === "string"
      ? event.customToolUseId
      : undefined;
  const outcomeId =
    "outcomeId" in event && typeof event.outcomeId === "string"
      ? event.outcomeId
      : undefined;
  const processedAt =
    "processedAt" in event && (typeof event.processedAt === "string" || event.processedAt === null)
      ? event.processedAt
      : undefined;

  return {
    seq,
    type: event.type,
    ...(id !== undefined ? { id } : {}),
    ...(sessionThreadId !== undefined ? { session_thread_id: sessionThreadId } : {}),
    ...(toolUseId !== undefined ? { tool_use_id: toolUseId } : {}),
    ...(customToolUseId !== undefined ? { custom_tool_use_id: customToolUseId } : {}),
    ...(outcomeId !== undefined ? { outcome_id: outcomeId } : {}),
    processedAtMs: parseTimestampOrFallback(processedAt, fallbackNowMs),
  };
}

/**
 * Pure code-owned stateless implementation of all 5 session runtime ports.
 */
export class StatelessSessionRuntimeAdapter
  implements SessionLifecycleCommandPort, SessionEventDispatchPort, SessionEventStreamPort
{
  private readonly foldOnAccept: boolean;
  private readonly nowMs: () => number;

  constructor(private readonly options: StatelessSessionRuntimeAdapterOptions) {
    this.foldOnAccept = options.foldOnAccept ?? true;
    this.nowMs = options.nowMs ?? (() => Date.now());
  }

  async sessionStarted(input: StartSessionExecution): Promise<void> {
    const scope = {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      threadId: PRIMARY_SESSION_THREAD_ID,
    };
    const now = this.nowMs();
    let state: SessionProjectionState | null;
    if (this.foldOnAccept) {
      const existing = await this.options.projectionStore.load(scope);
      const baseSeq = existing?.thread.appliedSeq ?? 0;
      const projectionEvents = input.initialEvents.map((event, index) =>
        toSessionProjectionEvent(
          event,
          baseSeq + index + 1,
          parseTimestampOrFallback(input.session.createdAt, now),
        ),
      );
      state =
        projectionEvents.length > 0 || existing === null
          ? await this.options.projectionStore.applyEvents(scope, projectionEvents)
          : existing;
    } else {
      if (input.initialEvents.length > 0 && this.options.appendCanonicalBootstrapEvents) {
        await this.options.appendCanonicalBootstrapEvents(input);
      }
      const loaded = this.options.syncProjection
        ? await this.options.syncProjection(scope)
        : await this.options.projectionStore.load(scope);
      state = loaded ?? (await this.options.projectionStore.applyEvents(scope, []));
    }

    const decision = decideSessionStep(state);
    if (isRunnableStepDecision(decision) && this.options.onWake) {
      await this.options.onWake({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        threadId: PRIMARY_SESSION_THREAD_ID,
        reason: "session_started",
        decision,
      });
    }
  }

  async sessionEventsAccepted(input: AcceptedSessionEvents): Promise<void> {
    if (input.events.length === 0) return;
    const now = this.nowMs();
    const byThread = new Map<string, SentSessionEvent[]>();
    for (const event of input.events) {
      const tid = projectionEventThreadId({
        sessionThreadId: "sessionThreadId" in event ? (event.sessionThreadId ?? undefined) : undefined,
      });
      const list = byThread.get(tid);
      if (list) list.push(event);
      else byThread.set(tid, [event]);
    }

    for (const [threadId, threadEvents] of byThread) {
      const scope = {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        threadId,
      };
      let state: SessionProjectionState | null;
      if (this.foldOnAccept) {
        const existing = await this.options.projectionStore.load(scope);
        const baseSeq = existing?.thread.appliedSeq ?? 0;
        const projEvents = threadEvents.map((event, index) =>
          toSessionProjectionEvent(event, baseSeq + index + 1, now),
        );
        state = await this.options.projectionStore.applyEvents(scope, projEvents);
      } else {
        const loaded = this.options.syncProjection
          ? await this.options.syncProjection(scope)
          : await this.options.projectionStore.load(scope);
        state = loaded ?? (await this.options.projectionStore.applyEvents(scope, []));
      }
      const decision = decideSessionStep(state);
      const hasInterrupt = threadEvents.some((event) => event.type === "user.interrupt");
      if ((isRunnableStepDecision(decision) || hasInterrupt) && this.options.onWake) {
        await this.options.onWake({
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          threadId,
          reason: "events_accepted",
          decision,
        });
      }
    }
  }

  async sessionStopped(input: StopSessionExecution): Promise<void> {
    const scope = {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      threadId: PRIMARY_SESSION_THREAD_ID,
    };
    const processedAtMs = this.nowMs();
    if (this.foldOnAccept && !this.options.syncProjection) {
      const existing = await this.options.projectionStore.load(scope);
      const baseSeq = existing?.thread.appliedSeq ?? 0;
      await this.options.projectionStore.applyEvents(scope, [
        {
          seq: baseSeq + 1,
          type: "session.status_terminated",
          processedAtMs,
        },
      ]);
    } else {
      if (this.options.appendCanonicalTerminalEvent) {
        await this.options.appendCanonicalTerminalEvent({
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          threadId: PRIMARY_SESSION_THREAD_ID,
          type: "session.status_terminated",
          processedAtMs,
        });
      }
      if (this.options.syncProjection) {
        await this.options.syncProjection(scope);
      }
    }
    await this.options.onSessionStopped?.(input);
  }

  async sessionThreadArchived(input: ArchivedSessionThreadInput): Promise<void> {
    const scope = {
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      threadId: input.threadId,
    };
    const processedAtMs = this.nowMs();
    if (this.foldOnAccept && !this.options.syncProjection) {
      const existing = await this.options.projectionStore.load(scope);
      const baseSeq = existing?.thread.appliedSeq ?? 0;
      await this.options.projectionStore.applyEvents(scope, [
        {
          seq: baseSeq + 1,
          type: "session.thread_status_terminated",
          session_thread_id: input.threadId,
          processedAtMs,
        },
      ]);
    } else {
      if (this.options.appendCanonicalTerminalEvent) {
        await this.options.appendCanonicalTerminalEvent({
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          threadId: input.threadId,
          type: "session.thread_status_terminated",
          processedAtMs,
        });
      }
      if (this.options.syncProjection) {
        await this.options.syncProjection(scope);
      }
    }
  }

  subscribe(
    input: SubscribeSessionEvents | SubscribeSessionThreadEventsInput,
  ): AsyncIterable<StreamSessionEvent> {
    return this.options.eventStream.subscribe(input);
  }
}
