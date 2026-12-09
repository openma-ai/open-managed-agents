import type {
  SentSessionEvent,
  SessionEventView,
} from "../domain/session-event";
import type { Session } from "../domain/session";
import type { SessionBootstrapEvent } from "../domain/session-bootstrap";
import type { ProjectionEventIdCollision } from "./projection-persistence";

/**
 * Application-owned projection proof. It is deliberately structural so the
 * execution coordinator can provide its fence without making this inbound
 * port depend on a runtime/storage package.
 */
export interface SessionExecutionFence {
  executionId: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
  ownerId: string;
  generation: number;
  expiresAt: string;
  /** Recover only this failed attempt; persistence must reject newer work atomically. */
  settlement?: "failed" | "failed_unclaimed";
}

/**
 * Ownership proof carried by a self-hosted Environment Work executor.
 * `generation` changes only when Work is claimed or reclaimed; heartbeats
 * extend the lease without changing it. Persistence validates this proof in
 * the same transaction that appends runtime events.
 */
export interface EnvironmentWorkExecutionFence {
  workspaceId: string;
  environmentId: string;
  sessionId: string;
  workId: string;
  generation: number;
}

export type RuntimeProducedSessionEvent = Exclude<
  SessionEventView,
  SentSessionEvent
>;

/** Client supplies exact consumed root bytes, never a trusted execution id.
 * Persistence proves current claim/holder, root and open-turn state under CAS. */
export interface WorkRuntimeRootProof {
  inputId: string;
  turnId: string;
  expectedDocument: string;
}

/** Opaque Core receipt paired with its observed native call ID. Never an RPC ID. */
export interface WorkCustomInvocationBinding { receipt: string; nativeCallId: string }

export interface RecordSessionRuntimeEventsCommand {
  customInvocations?: WorkCustomInvocationBinding[];
  workRoot?: WorkRuntimeRootProof;
  workRootDialect?: "sqlite" | "postgres" | "mysql";
  sessionId: string;
  events: RuntimeProducedSessionEvent[];
  executionFence?: SessionExecutionFence;
  environmentWorkFence?: EnvironmentWorkExecutionFence;
}

export type RecordSessionRuntimeEventsResult =
  | { type: "recorded"; session: Session }
  | { type: "not_found" }
  | { type: "execution_fence_lost"; reason?: string }
  | { type: "version_conflict"; message: string }
  | ProjectionEventIdCollision;

export interface SessionRuntimeProjectionApplicationPort {
  recordSessionRuntimeEvents(
    command: RecordSessionRuntimeEventsCommand,
  ): Promise<RecordSessionRuntimeEventsResult>;
}

export interface LoadSessionRuntimeHistoryQuery {
  sessionId: string;
}

/** Application view of an event's stable place in the Session history. */
export interface SessionRuntimeHistoryEventView {
  event: SessionEventView;
  position: {
    revision: number;
    index: number;
  };
  executionId?: string;
  consumedByExecutionId?: string;
}

export type LoadSessionRuntimeHistoryResult =
  | {
      type: "found";
      /** Native Session revision from the same history snapshot. */
      revision?: number;
      initialEvents: SessionBootstrapEvent[];
      orderedInitialEvents?: SessionRuntimeHistoryEventView[];
      events: SessionEventView[];
      orderedEvents?: SessionRuntimeHistoryEventView[];
    }
  | { type: "not_found" };

export interface SessionRuntimeHistoryApplicationPort {
  loadSessionRuntimeHistory(
    query: LoadSessionRuntimeHistoryQuery,
  ): Promise<LoadSessionRuntimeHistoryResult>;
}
