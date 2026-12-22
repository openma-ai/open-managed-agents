import { sessionErrorMessage } from "@open-managed-agents/session-runtime";
import type {
  ArchivedSessionThread,
  SessionThreadEventStreamPort,
  SessionThreadLifecycleCommandPort,
  StreamSessionEvent,
  SubscribeSessionThreadEvents,
  SessionBootstrapEvent,
  SessionEventView,
  SessionRuntimeHistoryApplicationPort,
  SessionRuntimeHistoryEventView,
} from "@open-managed-agents/managed-agents-application";
import type {
  AcceptedSessionEvents,
  SessionEventDispatchPort,
} from "@open-managed-agents/session-runtime-contract/dispatch";
import type { SessionExecutionFence } from "@open-managed-agents/session-runtime-contract/coordination";
import { consumeSessionInputs, SessionRetriesExhaustedError } from "@open-managed-agents/session-runtime-contract/coordination";
import {
  settleOnlyReason,
} from "@open-managed-agents/session-runtime-contract";
import type {
  SessionLifecycleCommandPort,
  StartSessionExecution,
  StopSessionExecution,
} from "@open-managed-agents/session-runtime-contract/lifecycle";
import type {
  SessionEventStreamPort,
  SubscribeSessionEvents,
} from "@open-managed-agents/session-runtime-contract/stream";
import {
  decodeRuntimeEvent,
  decodeRuntimeProducedSessionEvent,
  RuntimeEventStreamDecoder,
} from "@open-managed-agents/managed-agents-adapters-runtime";
import type {
  SessionRuntimeProjectionApplicationPort,
} from "@open-managed-agents/managed-agents-application";
import type { SessionEventProcessingStore } from "@open-managed-agents/session-event-store";
import type {
  SessionRealtimeHub,
  SessionRealtimeWriter,
} from "@open-managed-agents/session-realtime";
import { executionContinuationEvents, settleDeadExecutionFailure, failedExecutionSettlementFence } from "@open-managed-agents/session-runtime";
import type { SessionExecution } from "@open-managed-agents/session-runtime-contract/coordination";
import { randomUUID } from "node:crypto";
import { Cause, Effect, Exit, Option } from "effect";
import {
  abortableDelay,
  abortedError,
  cancellationError,
  idleStopReasonForCancelledTurn,
  isAbortError,
} from "@open-managed-agents/session-runtime-contract";
import { processSessionClocks, type SessionClockRegistry } from "./session-clocks.js";
import { AttemptScopedSessionMap, ScopedSessionMap } from "./scoped-session-map.js";
import { managedEventThread } from "./node-managed-subagents.js";
import { outstandingRequiresAction, rejectMessageForRequiresActionBatch } from "@open-managed-agents/session-runtime-contract/requires-action";
import { openBatchToolCalls } from "@open-managed-agents/session-runtime-contract/worker-continuation";
import { encodeRuntimeHistoryEvent } from "@open-managed-agents/managed-agents-adapters-runtime";
import type { NodeSessionExecutionRuntime } from "./node-session-execution-worker.js";

export type StartNodeManagedSessionRuntime = StartSessionExecution & {
  executionFence?: SessionExecutionFence;
  /** Aborted when the user interrupts, the session stops, or the lease is lost.
   * Startup (sandbox acquisition, checkpoint restore, input staging) must stop
   * instead of continuing a retry. */
  signal?: AbortSignal;
};

export type StopNodeManagedSessionRuntime = StopSessionExecution;

export type AcceptNodeManagedSessionEvents = AcceptedSessionEvents;

export interface ExecuteNodeManagedSessionEvents
  extends AcceptNodeManagedSessionEvents {
  executionFence?: SessionExecutionFence;
  /** CMA coherent-turn steering source (after-call). The driver wraps it so
   *  absorbed inputs are stamped (processed_at, seq) at consume before the
   *  harness sees them. See docs/implementation/cma-steer-coherent-turn.md. */
  takeSteeringInputs?: () => Promise<AcceptNodeManagedSessionEvents["events"]>;
  /** Marks observable harness progress for the owning execution lease. */
  markProgress?: () => void;
}

export type ArchiveNodeManagedSessionThread = ArchivedSessionThread;

export type SubscribeNodeManagedSessionRuntime =
  | SubscribeSessionEvents
  | SubscribeSessionThreadEvents;

export interface NodeManagedSessionRuntimeDriver {
  start(input: StartNodeManagedSessionRuntime): Promise<void>;
  stop(input: StopNodeManagedSessionRuntime): Promise<void>;
  accept(input: ExecuteNodeManagedSessionEvents): Promise<void>;
  archiveThread(input: ArchiveNodeManagedSessionThread): Promise<void>;
  subscribe(input: SubscribeNodeManagedSessionRuntime): AsyncIterable<unknown>;
}

export function createNodeSessionExecutionRuntime(
  driver: Pick<DefaultNodeManagedSessionRuntimeDriver, "accept" | "cancel"> & {
    cleanupAttempt?: DefaultNodeManagedSessionRuntimeDriver["cleanupAttempt"];
  },
  cancelRunner: (input: {
    workspaceId: string;
    sessionId: string;
    reason: string;
    attemptId?: string;
  }) => void | Promise<void>,
  cleanupRunnerAttempt?: (input: {
    workspaceId: string;
    sessionId: string;
    attemptId: string;
  }) => void | Promise<void>,
): NodeSessionExecutionRuntime {
  return {
    run: async ({ executionId: _executionId, fence, ...input }, hooks) => {
      await driver.accept({
        ...input,
        executionFence: fence,
        ...(hooks !== undefined && {
          markProgress: hooks.markProgress,
          takeSteeringInputs: hooks.takeSteeringInputs,
        }),
      });
    },
    cancel: async (input) => {
      driver.cancel({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        reason: input.reason,
        attemptId: input.fence.attemptId,
      });
      await cancelRunner({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        reason: input.reason,
        attemptId: input.fence.attemptId,
      });
    },
    cleanupAttempt: async (input) => {
      driver.cleanupAttempt?.(input);
      await cleanupRunnerAttempt?.(input);
    },
  };
}

export interface NodeManagedSessionRuntimeCoordination
  extends SessionEventDispatchPort
{
  sessionStarted?(input: StartSessionExecution): Promise<void>;
  cancelSession(input: {
    workspaceId: string;
    sessionId: string;
    reason: string;
  }): Promise<void>;
}

export interface NodeManagedSessionRuntimeEngine {
  start(
    input: StartNodeManagedSessionRuntime,
    output: (frame: unknown) => Promise<void>,
  ): Promise<void>;
  stop(input: StopNodeManagedSessionRuntime): Promise<void>;
  accept(input: ExecuteNodeManagedSessionEvents): Promise<void>;
  archiveThread(input: ArchiveNodeManagedSessionThread): Promise<void>;
  /** requires_action settle window (CMA): reject user.message while parked;
   * settle answers may release earlier queued messages once the park clears. */
  planQueuedInputs?(input: AcceptNodeManagedSessionEvents): Promise<QueuedInputPlan>;
}

export interface QueuedInputPlan {
  defer: string[];
  release: AcceptNodeManagedSessionEvents["events"];
  /** Official CMA: user.message while requires_action is a 400. */
  reject?: string;
}

export interface DefaultNodeManagedSessionRuntimeDriverDependencies {
  /** Shared per-session processed_at clocks (#398); defaults to process-wide. */
  sessionClocks?: SessionClockRegistry;
  engine: NodeManagedSessionRuntimeEngine;
  realtime: SessionRealtimeHub;
  projectionFor(
    workspaceId: string,
  ): SessionRuntimeProjectionApplicationPort;
  clock?: { now(): Date };
  ids?: { nextEventId(): string };
  /** Like Claude Managed Agents, startup failures (sandbox acquisition,
   * workspace restore, input staging) are retried by the server while the
   * execution lease is held: `session.error` with retry_status `retrying`
   * plus `session.status_rescheduled`, then `exhausted` and an idle session
   * with `retries_exhausted`. During retrying/rescheduled: do not flush
   * or delete unstamped mid-turn inputs and do not start a new agent turn
   * from them; hold until the next consume boundary after resume
   * (coherent turn). On retries_exhausted: do **not** delete those rows
   * and do **not** auto-run them as the next turn alone — they remain and
   * advance into context with the next round of events; user cannot
   * withdraw; client may reconcile. Startup has produced no agent side
   * effects. `cancel` aborts the backoff and the in-flight attempt.
   * See docs/implementation/cma-steer-coherent-turn.md. */
  startRetry?: { attempts: number; delayMs(attempt: number): number };
  /** Stamps queued accepted inputs when this host starts processing them. */
  eventProcessing?: {
    storeFor(workspaceId: string): SessionEventProcessingStore;
  };
  /** TTL for unclaimed `pendingCancels` entries (claim -> accept race). Default: 5 minutes. */
  pendingCancelTtlMs?: number;
}

export interface NodeManagedSessionRunnerAcceptInput
  extends AcceptNodeManagedSessionEvents {
  executionFence?: SessionExecutionFence;
  /** Already-stamped mid-run inputs to steer into the running turn at the
   *  next LLM/tool-call boundary (after-call). */
  takeSteeringInputs?: () => Promise<AcceptNodeManagedSessionEvents["events"]>;
  markProgress?: () => void;
  initialEvents: SessionBootstrapEvent[];
  historyEvents: SessionEventView[];
  /** Answer inputs (custom results, tool results, confirmations) admitted
   *  after this batch. They are queued behind it on the lane and have not
   *  been applied yet, so they cannot close a call for this batch. */
  laterAnswerEventIds?: ReadonlySet<string>;
  /** This execution already committed its terminal idle (a crash landed
   *  between terminal persistence and settle): never re-run the turn. */
  committedTerminal?: CommittedExecutionTerminal;
  output(frame: unknown): Promise<void>;
}

export type CommittedExecutionTerminal = Extract<SessionEventView, { type: "session.status_idle" }>;

/** The terminal idle the execution committed as its last fact, if any.
 *  Inputs it consumed after an earlier idle (an interrupt draining queued
 *  messages) mean the execution still has a turn to run. */
export function committedExecutionTerminal(
  orderedEvents: readonly SessionRuntimeHistoryEventView[] | undefined,
  executionId: string,
): CommittedExecutionTerminal | null {
  let last: SessionEventView | undefined;
  let isInterruptExecution = false;
  let latestMessageAt: string | undefined;
  for (const row of orderedEvents ?? []) {
    const { event, consumedByExecutionId } = row;
    if (event.type === "user.interrupt" && event.id === executionId) isInterruptExecution = true;
    if (row.executionId === executionId || consumedByExecutionId === executionId) last = event;
    if (consumedByExecutionId === executionId && event.type === "user.message" &&
        event.processedAt && (!latestMessageAt || event.processedAt > latestMessageAt)) {
      latestMessageAt = event.processedAt;
    }
  }
  if (last?.type !== "session.status_idle") return null;
  // An interrupt writes idle before draining queued messages. Their admission
  // positions stay earlier, but the same session clock stamps consumption
  // after idle. A later idle from the drained turn is still terminal.
  if (isInterruptExecution && latestMessageAt && last.processedAt && latestMessageAt > last.processedAt) return null;
  return last;
}

const ANSWER_TYPES = new Set(["user.custom_tool_result", "user.tool_result", "user.tool_confirmation"]);

/** Answer inputs whose admission position is after every event of `batch`.
 *  Lane executions run in admission order; an early answer is written to the
 *  log when accepted, long before its own execution consumes it. */
export function answersAdmittedAfter(
  orderedEvents: readonly SessionRuntimeHistoryEventView[] | undefined,
  batch: readonly { id?: unknown }[],
): ReadonlySet<string> {
  const batchIds = new Set(batch.map(event => event.id).filter((id): id is string => typeof id === "string"));
  const rows = orderedEvents ?? [];
  const batchRevisions = rows.filter(row => batchIds.has(row.event.id)).map(row => row.position.revision);
  if (batchRevisions.length === 0) return new Set();
  const last = Math.max(...batchRevisions);
  return new Set(rows.filter(row => ANSWER_TYPES.has(row.event.type) && !batchIds.has(row.event.id) && row.position.revision > last)
    .map(row => row.event.id));
}

export interface NodeManagedSessionRunner {
  start(input: StartNodeManagedSessionRuntime): Promise<void>;
  stop(input: StopNodeManagedSessionRuntime): Promise<void>;
  accept(input: NodeManagedSessionRunnerAcceptInput): Promise<void>;
  archiveThread(input: ArchiveNodeManagedSessionThread): Promise<void>;
}

export interface ApplicationBackedNodeManagedSessionRuntimeEngineDependencies {
  historyFor(workspaceId: string): SessionRuntimeHistoryApplicationPort;
  runner: NodeManagedSessionRunner;
}

export class ApplicationBackedNodeManagedSessionRuntimeEngine
  implements NodeManagedSessionRuntimeEngine
{
  private readonly outputs = new ScopedSessionMap<
    (frame: unknown) => Promise<void>
  >();

  constructor(
    private readonly dependencies: ApplicationBackedNodeManagedSessionRuntimeEngineDependencies,
  ) {}

  async start(
    input: StartNodeManagedSessionRuntime,
    output: (frame: unknown) => Promise<void>,
  ): Promise<void> {
    await this.dependencies.runner.start(input);
    this.outputs.set(input, output);
  }

  async stop(input: StopNodeManagedSessionRuntime): Promise<void> {
    try {
      await this.dependencies.runner.stop(input);
    } finally {
      this.outputs.delete(input);
    }
  }

  async planQueuedInputs(input: AcceptNodeManagedSessionEvents): Promise<QueuedInputPlan> {
    const history = await this.dependencies
      .historyFor(input.workspaceId)
      .loadSessionRuntimeHistory({ sessionId: input.sessionId });
    if (history.type === "not_found") return { defer: [], release: [] };
    const plan = planRequiresActionQueue(history.events, input.events);
    if (plan.release.length < 2 || !history.orderedEvents || !input.events.some(e => e.type === "user.interrupt")) {
      return plan;
    }
    // Unprocessed rows tie on processed_at. Use their original admission
    // positions, not random event IDs, for the post-interrupt turn.
    const pending = new Map(plan.release.map(event => [event.id, event]));
    return { ...plan, release: history.orderedEvents.flatMap(({ event }) => pending.get(event.id) ?? []) };
  }

  async accept(input: ExecuteNodeManagedSessionEvents): Promise<void> {
    const output = this.outputs.get(input);
    if (output === undefined) {
      throw new Error(
        `Session ${input.workspaceId}/${input.sessionId} runtime was not started`,
      );
    }
    const history = await this.dependencies
      .historyFor(input.workspaceId)
      .loadSessionRuntimeHistory({ sessionId: input.sessionId });
    if (history.type === "not_found") {
      throw new Error(`Session ${input.sessionId} history was not found`);
    }
    const executionFence = "executionFence" in input && input.executionFence !== null &&
      typeof input.executionFence === "object"
      ? input.executionFence as SessionExecutionFence
      : undefined;
    const committedTerminal = executionFence === undefined
      ? null
      : committedExecutionTerminal(history.orderedEvents, executionFence.executionId);
    if (executionFence !== undefined && executionFence.generation > 1 && committedTerminal === null) {
      const resumed = executionContinuationEvents(history.events.map(event => encodeRuntimeHistoryEvent(event as never)) as never,
        { executionId: executionFence.executionId, attempt: executionFence.generation, laneId: managedEventThread(input.events[0] as never) });
      for (const event of resumed) await output({ ...event, processed_at: new Date().toISOString() });
      // Reload the canonical log after the fenced writes; never rebuild from
      // a stale local snapshot or replay an unfinished tool operation.
      const refreshed = await this.dependencies.historyFor(input.workspaceId).loadSessionRuntimeHistory({ sessionId: input.sessionId });
      if (refreshed.type !== "not_found") history.events = refreshed.events;
    }
    const laterAnswerEventIds = answersAdmittedAfter(history.orderedEvents, input.events);
    await this.dependencies.runner.accept({
      ...input,
      ...(executionFence !== undefined ? { executionFence } : {}),
      ...(committedTerminal !== null ? { committedTerminal } : {}),
      initialEvents: history.initialEvents,
      historyEvents: history.events,
      ...(laterAnswerEventIds.size === 0 ? {} : { laterAnswerEventIds }),
      ...(input.markProgress !== undefined ? { markProgress: input.markProgress } : {}),
      output,
    });
  }

  archiveThread(input: ArchiveNodeManagedSessionThread): Promise<void> {
    return this.dependencies.runner.archiveThread(input);
  }
}

interface LiveSubscription extends AsyncIterableIterator<unknown> {
  publish(frame: unknown): void;
  close(): void;
}

function createLiveSubscription(onClose: () => void): LiveSubscription {
  const queued: unknown[] = [];
  let pending: ((result: IteratorResult<unknown>) => void) | null = null;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    onClose();
    pending?.({ value: undefined, done: true });
    pending = null;
  };
  return {
    [Symbol.asyncIterator]() { return this; },
    next() {
      const frame = queued.shift();
      if (frame !== undefined) {
        return Promise.resolve({ value: frame, done: false });
      }
      if (closed) return Promise.resolve({ value: undefined, done: true });
      return new Promise<IteratorResult<unknown>>((resolve) => {
        pending = resolve;
      });
    },
    return() {
      close();
      return Promise.resolve({ value: undefined, done: true });
    },
    publish(frame) {
      if (closed) return;
      if (pending !== null) {
        const resolve = pending;
        pending = null;
        resolve({ value: frame, done: false });
        return;
      }
      queued.push(frame);
    },
    close,
  };
}

const UNSCOPED_ATTEMPT_KEY = "__unscoped__";
const DEFAULT_PENDING_CANCEL_TTL_MS = 5 * 60_000;

export interface NodeManagedSessionRuntimeDriverStateSnapshot {
  executionFences: Array<{ workspaceId: string; sessionId: string; attemptId: string }>;
  starts: Array<{ workspaceId: string; sessionId: string; attemptId: string }>;
  startAborts: Array<{ workspaceId: string; sessionId: string; attemptId: string }>;
  outputChains: Array<{ workspaceId: string; sessionId: string; attemptId: string }>;
  pendingCancels: Array<{ workspaceId: string; sessionId: string; attemptId: string; createdAtMs: number }>;
}

export class DefaultNodeManagedSessionRuntimeDriver
  implements NodeManagedSessionRuntimeDriver
{
  private readonly outputChains = new AttemptScopedSessionMap<Promise<void>>();
  private readonly starts = new AttemptScopedSessionMap<Promise<void>>();
  private readonly executionFences = new AttemptScopedSessionMap<SessionExecutionFence>();
  private readonly startAborts = new AttemptScopedSessionMap<{
    controller: AbortController;
    attemptId: string;
  }>();
  /** Cancels that named an execution attempt before its accept registered an
   *  abort controller (claim -> context lookup -> accept race). Bounded by TTL
   *  and cleared on attempt scope exit so an unaccepted attempt never leaks. */
  private readonly pendingCancels = new AttemptScopedSessionMap<{
    reason: string;
    createdAtMs: number;
  }>();
  private readonly pendingCancelTtlMs: number;
  private readonly realtime: SessionRealtimeHub;

  constructor(
    private readonly dependencies: DefaultNodeManagedSessionRuntimeDriverDependencies,
  ) {
    this.realtime = dependencies.realtime;
    this.pendingCancelTtlMs = dependencies.pendingCancelTtlMs ?? DEFAULT_PENDING_CANCEL_TTL_MS;
  }

  private nowMs(): number {
    return (this.dependencies.clock ?? { now: () => new Date() }).now().getTime();
  }

  private currentExecutionFence(
    scope: { workspaceId: string; sessionId: string },
    attemptId?: string,
  ): SessionExecutionFence | undefined {
    if (attemptId !== undefined) {
      const bound = this.executionFences.get(scope, attemptId);
      if (bound !== undefined) return bound;
    }
    return this.executionFences.latest(scope);
  }

  async start(input: StartNodeManagedSessionRuntime): Promise<void> {
    const attemptKey = input.executionFence?.attemptId ?? UNSCOPED_ATTEMPT_KEY;
    const boundAttemptId = input.executionFence?.attemptId;
    const previous = this.starts.latest(input);
    const start = (previous ?? Promise.resolve())
      .catch(() => undefined)
      .then(() =>
        this.dependencies.engine.start(input, (frame) =>
          this.enqueueOutput(
            input.workspaceId,
            input.sessionId,
            frame,
            this.currentExecutionFence(input, boundAttemptId),
          )),
      );
    this.starts.set(input, attemptKey, start);
    try {
      await start;
    } finally {
      this.starts.deleteIf(input, attemptKey, start);
    }
  }

  /** Stops an in-flight (or not-yet-accepted) startup. What the session
   * reports afterwards is the shared cancellation semantics
   * (`idleStopReasonForCancelledTurn`): interrupt -> idle end_turn,
   * lease_lost / session_* -> silent. */
  cancel(input: {
    workspaceId: string;
    sessionId: string;
    reason?: string;
    attemptId?: string;
  }): void {
    const reason = input.reason ?? "cancelled";
    const nowMs = this.nowMs();
    this.pruneExpiredPendingCancels(nowMs);
    if (input.attemptId === undefined) {
      const activeForSession = this.startAborts.forSession(input);
      if (activeForSession !== undefined) {
        for (const active of activeForSession.values()) {
          active.controller.abort(cancellationError(reason));
        }
      }
      return;
    }
    const active = this.startAborts.get(input, input.attemptId);
    if (active !== undefined) {
      active.controller.abort(cancellationError(reason));
      return;
    }
    if (!this.pendingCancels.has(input, input.attemptId)) {
      this.pendingCancels.set(input, input.attemptId, { reason, createdAtMs: nowMs });
    }
    // Bounded: an attempt the worker never runs leaves no unbounded residue.
    const pendingForSession = this.pendingCancels.forSession(input);
    if (pendingForSession !== undefined && pendingForSession.size > 16) {
      const oldestKey = pendingForSession.keys().next().value as string | undefined;
      if (oldestKey !== undefined) this.pendingCancels.delete(input, oldestKey);
    }
  }

  private pruneExpiredPendingCancels(nowMs: number): number {
    let pruned = 0;
    for (const [key, entry] of [...this.pendingCancels.entries()]) {
      if (nowMs - entry.createdAtMs >= this.pendingCancelTtlMs) {
        if (this.pendingCancels.deleteIf(key, key.attemptId, entry)) pruned += 1;
      }
    }
    return pruned;
  }

  private takePendingCancel(
    input: { workspaceId: string; sessionId: string },
    attemptId: string | undefined,
  ): string | undefined {
    if (attemptId === undefined) return undefined;
    const nowMs = this.nowMs();
    const entry = this.pendingCancels.get(input, attemptId);
    if (entry === undefined) return undefined;
    this.pendingCancels.delete(input, attemptId);
    if (nowMs - entry.createdAtMs >= this.pendingCancelTtlMs) return undefined;
    return entry.reason;
  }

  /** Deterministically drop all in-process entries keyed to `attemptId`. */
  cleanupAttempt(input: {
    workspaceId: string;
    sessionId: string;
    attemptId: string;
  }): void {
    this.executionFences.delete(input, input.attemptId);
    this.startAborts.delete(input, input.attemptId);
    this.starts.delete(input, input.attemptId);
    this.outputChains.delete(input, input.attemptId);
    this.pendingCancels.delete(input, input.attemptId);
  }

  /** Snapshot of all attempt-scoped driver maps (reconciler & fault-injection tests). */
  inspectState(): NodeManagedSessionRuntimeDriverStateSnapshot {
    return {
      executionFences: [...this.executionFences.entries()].map(([key]) => key),
      starts: [...this.starts.entries()].map(([key]) => key),
      startAborts: [...this.startAborts.entries()].map(([key]) => key),
      outputChains: [...this.outputChains.entries()].map(([key]) => key),
      pendingCancels: [...this.pendingCancels.entries()].map(([key, value]) => ({
        ...key,
        createdAtMs: value.createdAtMs,
      })),
    };
  }

  /** Drop in-process map entries whose attemptId is no longer owned in DB. */
  reconcileOwnedAttempts(
    ownedAttemptIds: ReadonlySet<string>,
    nowMs: number = this.nowMs(),
  ): {
    executionFences: number;
    starts: number;
    startAborts: number;
    outputChains: number;
    pendingCancels: number;
  } {
    let executionFences = 0;
    let starts = 0;
    let startAborts = 0;
    let outputChains = 0;
    let pendingCancels = this.pruneExpiredPendingCancels(nowMs);

    for (const [key, fence] of [...this.executionFences.entries()]) {
      if (!ownedAttemptIds.has(key.attemptId)) {
        if (this.executionFences.deleteIf(key, key.attemptId, fence)) executionFences += 1;
      }
    }
    for (const [key, start] of [...this.starts.entries()]) {
      if (!ownedAttemptIds.has(key.attemptId)) {
        if (this.starts.deleteIf(key, key.attemptId, start)) starts += 1;
      }
    }
    for (const [key, abort] of [...this.startAborts.entries()]) {
      if (!ownedAttemptIds.has(key.attemptId)) {
        abort.controller.abort(cancellationError("lease_lost"));
        if (this.startAborts.deleteIf(key, key.attemptId, abort)) startAborts += 1;
      }
    }
    for (const [key, chain] of [...this.outputChains.entries()]) {
      if (!ownedAttemptIds.has(key.attemptId)) {
        if (this.outputChains.deleteIf(key, key.attemptId, chain)) outputChains += 1;
      }
    }
    for (const [key, entry] of [...this.pendingCancels.entries()]) {
      if (!ownedAttemptIds.has(key.attemptId)) {
        if (this.pendingCancels.deleteIf(key, key.attemptId, entry)) pendingCancels += 1;
      }
    }
    return { executionFences, starts, startAborts, outputChains, pendingCancels };
  }

  async stop(input: StopNodeManagedSessionRuntime): Promise<void> {
    this.cancel({
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      reason: `session_${input.reason}`,
    });
    try {
      await this.dependencies.engine.stop(input);
      const chains = this.outputChains.forSession(input);
      if (chains !== undefined) {
        for (const chain of [...chains.values()]) {
          await chain;
        }
      }
    } finally {
      this.starts.deleteSession(input);
      this.startAborts.deleteSession(input);
      this.executionFences.deleteSession(input);
      this.outputChains.deleteSession(input);
      this.pendingCancels.deleteSession(input);
      this.closeSession(input);
    }
  }

  async accept(input: ExecuteNodeManagedSessionEvents): Promise<void> {
    const fence = input.executionFence;
    if (
      fence !== undefined &&
      (fence.workspaceId !== input.workspaceId ||
        fence.sessionId !== input.sessionId)
    ) {
      throw new Error("Session execution fence scope does not match runtime input");
    }
    const attemptKey = fence?.attemptId ?? `local_${randomUUID()}`;
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(this, function* () {
          if (fence !== undefined) {
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                this.executionFences.set(input, attemptKey, fence);
              }),
              () => Effect.sync(() => {
                this.executionFences.deleteIf(input, attemptKey, fence);
              }),
            );
          }
          const abortController = new AbortController();
          const startAbort = { controller: abortController, attemptId: attemptKey };
          yield* Effect.acquireRelease(
            Effect.sync(() => {
              this.startAborts.set(input, attemptKey, startAbort);
              const earlyCancel = this.takePendingCancel(input, fence?.attemptId);
              if (earlyCancel !== undefined) {
                abortController.abort(cancellationError(earlyCancel));
              }
            }),
            () => Effect.sync(() => {
              this.startAborts.deleteIf(input, attemptKey, startAbort);
              if (fence !== undefined) {
                this.pendingCancels.delete(input, fence.attemptId);
              }
              this.starts.delete(input, attemptKey);
              this.outputChains.delete(input, attemptKey);
            }),
          );
          yield* Effect.tryPromise({
            try: () => this.runAccepted(input, attemptKey, abortController.signal, fence),
            catch: (error: unknown) => error,
          });
        }),
      ),
    );
    if (Exit.isSuccess(exit)) return;
    const failure = Cause.failureOption(exit.cause);
    if (Option.isSome(failure)) throw failure.value;
    throw Cause.squash(exit.cause);
  }

  private async runAccepted(
    input: ExecuteNodeManagedSessionEvents,
    attemptKey: string,
    signal: AbortSignal,
    fence: SessionExecutionFence | undefined,
  ): Promise<void> {
    if (signal.aborted) {
      await this.finishCancelledStart(input, signal);
      throw abortedError(signal);
    }
    const plan = await this.dependencies.engine.planQueuedInputs?.(input) ??
      { defer: [], release: [] };
    if (plan.reject) {
      throw Object.assign(new Error(plan.reject), {
        name: "RequiresActionSettleOnlyError",
        status: 400,
      });
    }
    const deferred = new Set(plan.defer);
    const interrupting = input.events.some((event) => event.type === "user.interrupt");
    // Answers that unpark the thread carry queued messages into the
    // resumed run (steer / consume at its next LLM call — coherent turn).
    // user.interrupt is separate: it ends the turn first; following
    // messages then drain as the next turn (not mid-turn steer).
    const runEvents = [
      ...input.events.filter((event) => !deferred.has(event.id)),
      ...(interrupting ? [] : plan.release),
    ];
    const run = { ...input, events: runEvents };
    await this.markQueuedInputsProcessed(run);
    if (!runEvents.some((event) => event.type !== "system.message")) return;
    const retry = this.dependencies.startRetry ?? {
      attempts: 3,
      delayMs: (attempt: number) => Math.min(30_000, 2_000 * 2 ** (attempt - 1)),
    };
    for (let attempt = 1; ; attempt++) {
      if (signal.aborted) {
        await this.finishCancelledStart(input, signal);
        throw abortedError(signal);
      }
      try {
        await this.start({
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          session: input.session,
          environment: input.environment,
          initialEvents: [],
          ...(fence !== undefined && { executionFence: fence }),
          signal,
        });
        input.markProgress?.();
        break;
      } catch (error) {
        if (signal.aborted || isAbortError(error)) {
          await this.finishCancelledStart(input, signal);
          throw signal.aborted ? abortedError(signal) : error;
        }
        if (attempt >= Math.max(1, retry.attempts) || isNonRetryableStartError(error)) {
          await this.projectStartFailure(input, error, "exhausted");
          throw new SessionRetriesExhaustedError(
            error instanceof Error ? error.message : String(error),
          );
        }
        await this.projectStartFailure(input, error, "retrying");
        if (signal.aborted) {
          await this.finishCancelledStart(input, signal);
          throw abortedError(signal);
        }
        await abortableDelay(retry.delayMs(attempt), signal);
        if (signal.aborted) {
          await this.finishCancelledStart(input, signal);
          throw abortedError(signal);
        }
      }
    }
    if (signal.aborted) {
      await this.finishCancelledStart(input, signal);
      throw abortedError(signal);
    }
    const {
      executionFence: _executionFence,
      takeSteeringInputs: rawTakeSteering,
      markProgress,
      ...accepted
    } = run;
    // After-call steer: mid-run inputs are taken only once the harness is
    // running (never during start retry: retrying/rescheduled holds them
    // unstamped) and are stamped at consume, so processed_at + seq land
    // inside the continuing turn.
    const takeSteeringInputs = rawTakeSteering === undefined
      ? undefined
      : async () => {
          if (signal.aborted) return [];
          const steered = await rawTakeSteering();
          if (steered.length === 0) return steered;
          const stamp = { ...accepted, events: steered };
          await this.markQueuedInputsProcessed({ ...stamp, executionFence: fence });
          markProgress?.();
          return steered;
        };
    await this.dependencies.engine.accept({
      ...accepted,
      ...(fence !== undefined && { executionFence: fence }),
      ...(takeSteeringInputs !== undefined && { takeSteeringInputs }),
      ...(markProgress !== undefined && { markProgress }),
    });
    await this.drainOutputChain(input, fence?.attemptId ?? UNSCOPED_ATTEMPT_KEY);
    if (interrupting && plan.release.length > 0 && !signal.aborted) {
      const drain = { ...accepted, events: plan.release };
      // Distinct stamps preserve that order when the runner reloads history.
      for (const event of plan.release) {
        await this.markQueuedInputsProcessed({ ...drain, events: [event], executionFence: fence });
      }
      await this.dependencies.engine.accept({
        ...drain,
        ...(fence !== undefined && { executionFence: fence }),
        ...(markProgress !== undefined && { markProgress }),
      });
      await this.drainOutputChain(input, fence?.attemptId ?? UNSCOPED_ATTEMPT_KEY);
    }
    void attemptKey;
  }

  private async drainOutputChain(
    scope: { workspaceId: string; sessionId: string },
    attemptKey: string,
  ): Promise<void> {
    await this.outputChains.get(scope, attemptKey);
  }

  /** Serialize durable warnings with Session output. Turn-owned finalization
   * must supply its fence; only independent background warnings are unfenced. */
  publishSessionWarning(input: {
    workspaceId: string;
    sessionId: string;
    source: string;
    message: string;
    executionFence?: SessionExecutionFence;
  }): Promise<void> {
    return this.enqueueOutput(input.workspaceId, input.sessionId, {
      id: this.dependencies.ids?.nextEventId() ?? `event_${randomUUID()}`,
      type: "session.warning",
      source: input.source,
      message: input.message,
      processed_at: this.nextEventStamp(input),
    }, input.executionFence);
  }

  private async finishCancelledStart(
    input: ExecuteNodeManagedSessionEvents,
    signal: AbortSignal,
  ): Promise<void> {
    // Shared semantics: an interrupt ends the turn with idle end_turn even
    // before the first start attempt returns (or before accept); lease_lost
    // and session_* stay silent so this attempt never races the owner that
    // still holds (or is deleting) the session.
    const stopReason = idleStopReasonForCancelledTurn(cancellationReason(signal));
    if (stopReason === null) return;
    const nextEventId = () => this.dependencies.ids?.nextEventId()
      ?? `event_${randomUUID()}`;
    await this.enqueueOutput(
      input.workspaceId,
      input.sessionId,
      {
        id: nextEventId(),
        type: "session.status_idle",
        stop_reason: stopReason,
        processed_at: this.nextEventStamp(input),
      },
      input.executionFence,
    );
  }

  private async projectStartFailure(
    input: ExecuteNodeManagedSessionEvents,
    error: unknown,
    retryStatus: "retrying" | "exhausted",
  ): Promise<void> {
    const nextEventId = () => this.dependencies.ids?.nextEventId()
      ?? `event_${randomUUID()}`;
    await this.enqueueOutput(
      input.workspaceId,
      input.sessionId,
      {
        id: nextEventId(),
        type: "session.error",
        error: {
          type: "unknown_error",
          message: error instanceof Error && error.message.trim() !== "" && error.cause === undefined
            ? error.message : sessionErrorMessage(error, "sandbox.start"),
          retry_status: retryStatus,
        },
        processed_at: this.nextEventStamp(input),
      },
      input.executionFence,
    );
    await this.enqueueOutput(
      input.workspaceId,
      input.sessionId,
      retryStatus === "retrying"
        ? {
            id: nextEventId(),
            type: "session.status_rescheduled",
            processed_at: this.nextEventStamp(input),
          }
        : {
            id: nextEventId(),
            type: "session.status_idle",
            stop_reason: { type: "retries_exhausted" },
            processed_at: this.nextEventStamp(input),
          },
      input.executionFence,
    );
  }

  /** Stamp the queued inputs this accept delivers (official MA: queued
   * `processed_at: null` -> stamped when the runtime starts processing them),
   * then re-emit them with the same id on the live stream. */
  private async markQueuedInputsProcessed(
    input: ExecuteNodeManagedSessionEvents,
  ): Promise<void> {
    const processing = this.dependencies.eventProcessing;
    if (processing === undefined) return;
    const inputs = input.events.filter(event => event.type !== "user.interrupt");
    if (inputs.length === 0) return;
    await consumeSessionInputs(
      processing.storeFor(input.workspaceId),
      {
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        inputs,
        consumingExecutionId: input.executionFence?.executionId ?? inputs[0]!.id,
        processedAt: this.nextEventStamp(input),
      },
      (events) => {
          for (const event of events) {
            this.realtime.publish({
              workspaceId: input.workspaceId,
              sessionId: input.sessionId,
              frame: { event: event as unknown as StreamSessionEvent },
            });
          }
      },
    );
  }

  private nextEventStamp(scope: { workspaceId: string; sessionId: string }): string {
    const reading = (this.dependencies.clock ?? { now: () => new Date() }).now().getTime();
    return (this.dependencies.sessionClocks ?? processSessionClocks).forSession(scope.workspaceId, scope.sessionId).stampIso(reading);
  }

  archiveThread(input: ArchiveNodeManagedSessionThread): Promise<void> {
    return this.dependencies.engine.archiveThread(input);
  }

  subscribe(input: SubscribeNodeManagedSessionRuntime): AsyncIterable<unknown> {
    let writerClosed = false;
    let detach = () => {};
    const subscription = createLiveSubscription(() => {
      writerClosed = true;
      detach();
    });
    const writer: SessionRealtimeWriter = {
      get closed() { return writerClosed; },
      write: (frame) => { subscription.publish(frame.event); },
      close: () => {
        writerClosed = true;
        subscription.close();
      },
    };
    detach = this.realtime.attach({
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      writer,
    });
    return subscription;
  }

  /** Dead-owner recovery uses the same business settlement as CF. The SQL
   * projection owns CAS + event-id uniqueness; publish only after durability. */
  async finalizeDeadExecution(execution: SessionExecution): Promise<void> {
    await settleDeadExecutionFailure({
      executionId: execution.id, attempt: execution.attemptCount,
      message: execution.failure ?? "execution failed", fence: failedExecutionSettlementFence(execution),
    }, {
      // The projection's event-id collision path is the indexed keep-first CAS.
      hasEvent: () => false,
      append: async (event, fence) => {
        try { await this.enqueueOutput(execution.workspaceId, execution.sessionId, {
          ...event, session_thread_id: execution.laneId, processed_at: this.nextEventStamp(execution),
        }, fence); }
        catch (error) { if (error instanceof Error && error.name === "ExecutionFenceLostError") return false; throw error; }
      },
      broadcast: () => {}, // enqueueOutput publishes only a successful projection.
    });
  }

  private async handleOutput(
    workspaceId: string,
    sessionId: string,
    frame: unknown,
    executionFence?: SessionExecutionFence,
  ): Promise<void> {
    const event = decodeRuntimeProducedSessionEvent(frame);
    if (event !== null) {
      const projection = this.dependencies.projectionFor(workspaceId);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const projected = await projection.recordSessionRuntimeEvents({
          sessionId,
          events: [event],
          ...(executionFence !== undefined && { executionFence }),
        });
        if (projected.type === "recorded") break;
        if (projected.type === "not_found") return;
        // Keep-first: the original event is already recorded and published.
        if (projected.type === "event_id_collision") return;
        if (projected.type === "execution_fence_lost") {
          if (executionFence?.settlement !== undefined) throw Object.assign(new Error("Dead execution settlement superseded"), { name: "ExecutionFenceLostError" });
          throw new Error(
            `Session ${workspaceId}/${sessionId} execution fence was lost`,
          );
        }
        if (attempt === 2) throw new Error(projected.message);
      }
    }
    const decoded = decodeRuntimeEvent(
      frame,
      new Set(["agent.message", "agent.thinking"]),
    );
    const sequence = frame !== null && typeof frame === "object" &&
        "seq" in frame && typeof frame.seq === "number"
      ? frame.seq
      : undefined;
    for (const event of decoded) {
      this.realtime.publish({
        workspaceId,
        sessionId,
        frame: { event, ...(sequence !== undefined && { sequence }) },
      });
    }
  }

  private enqueueOutput(
    workspaceId: string,
    sessionId: string,
    frame: unknown,
    executionFence?: SessionExecutionFence,
  ): Promise<void> {
    const scope = { workspaceId, sessionId };
    const attemptKey = executionFence?.attemptId ?? UNSCOPED_ATTEMPT_KEY;
    const previous = this.outputChains.get(scope, attemptKey) ?? Promise.resolve();
    const current = previous
      .catch(() => undefined)
      .then(() => this.handleOutput(
        workspaceId,
        sessionId,
        frame,
        executionFence,
      ));
    this.outputChains.set(scope, attemptKey, current);
    current.then(
      () => this.removeOutputChain(scope, attemptKey, current),
      () => this.removeOutputChain(scope, attemptKey, current),
    );
    return current;
  }

  private removeOutputChain(
    scope: { workspaceId: string; sessionId: string },
    attemptKey: string,
    chain: Promise<void>,
  ): void {
    this.outputChains.deleteIf(scope, attemptKey, chain);
  }

  private closeSession(scope: { workspaceId: string; sessionId: string }): void {
    this.realtime.closeSession(scope);
  }
}

export class NodeManagedSessionRuntimeAdapter
  implements
    SessionLifecycleCommandPort,
    SessionEventDispatchPort,
    SessionThreadLifecycleCommandPort,
    SessionEventStreamPort,
    SessionThreadEventStreamPort
{
  constructor(
    private readonly driver: NodeManagedSessionRuntimeDriver,
    private readonly coordination?: NodeManagedSessionRuntimeCoordination,
  ) {}

  async sessionStarted(input: StartSessionExecution): Promise<void> {
    if (this.coordination !== undefined) {
      await this.coordination.sessionStarted?.(input);
      return;
    }
    await this.driver.start(input);
  }

  async sessionStopped(input: StopSessionExecution): Promise<void> {
    if (this.coordination !== undefined) {
      await this.coordination.cancelSession({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        reason: `session_${input.reason}`,
      });
    }
    await this.driver.stop(input);
  }

  async sessionEventsAccepted(input: AcceptedSessionEvents): Promise<void> {
    await (this.coordination ?? {
      sessionEventsAccepted: (accepted: AcceptedSessionEvents) =>
        this.driver.accept(accepted),
    }).sessionEventsAccepted(input);
  }

  async sessionThreadArchived(input: ArchivedSessionThread): Promise<void> {
    await this.driver.archiveThread(input);
  }

  subscribe(
    input: SubscribeSessionEvents | SubscribeSessionThreadEvents,
  ): AsyncIterable<StreamSessionEvent> {
    const source = this.driver.subscribe(input)[Symbol.asyncIterator]();
    const events = this.stream(input, source);
    return {
      [Symbol.asyncIterator]() {
        return {
          next: () => events.next(),
          // An async generator waiting for its next frame queues return()
          // until a frame arrives, so a disconnected reader would stay
          // attached to an idle session. Closing the source ends that wait.
          return: async (value?: unknown) => {
            await source.return?.();
            return events.return(value as never);
          },
        };
      },
    };
  }

  private async *stream(
    input: SubscribeSessionEvents | SubscribeSessionThreadEvents,
    source: AsyncIterator<unknown>,
  ): AsyncGenerator<StreamSessionEvent, void, undefined> {
    const deltaTypes = new Set(input.deltaEventTypes ?? []);
    const decoder = new RuntimeEventStreamDecoder(deltaTypes);
    const deltaEventIds = new Set<string>();
    for await (const raw of { [Symbol.asyncIterator]: () => source }) {
      if (
        "threadId" in input &&
        (
          raw === null ||
          typeof raw !== "object" ||
          (!(("sessionThreadId" in raw && raw.sessionThreadId === input.threadId) ||
            ("session_thread_id" in raw && raw.session_thread_id === input.threadId)))
        )
      ) continue;
      if (
        raw !== null && typeof raw === "object" &&
        "type" in raw && raw.type === "event_start" &&
        "event" in raw && raw.event !== null && typeof raw.event === "object" &&
        "id" in raw.event && typeof raw.event.id === "string" &&
        "type" in raw.event &&
        (raw.event.type === "agent.message" || raw.event.type === "agent.thinking")
      ) {
        if (deltaTypes.has(raw.event.type)) {
          deltaEventIds.add(raw.event.id);
          yield raw as StreamSessionEvent;
        }
        continue;
      }
      if (
        raw !== null && typeof raw === "object" &&
        "type" in raw && raw.type === "event_delta" &&
        "eventId" in raw && typeof raw.eventId === "string"
      ) {
        if (deltaEventIds.has(raw.eventId)) yield raw as StreamSessionEvent;
        continue;
      }
      for (const event of decoder.decode(raw)) yield event;
    }
  }
}

function cancellationReason(signal: AbortSignal): string | undefined {
  const reason = signal.reason;
  if (reason instanceof Error && reason.message.length > 0) return reason.message;
  if (typeof reason === "string" && reason.length > 0) return reason;
  return undefined;
}

/** Startup failures a retry cannot fix, detected by error.name like the
 * harness's ConfigError: an Environment selecting a sandbox image the
 * operator removed from SANDBOX_IMAGES stays broken until it is edited. */
function isNonRetryableStartError(error: unknown): boolean {
  return error instanceof Error && error.name === "SandboxImageUnavailableError";
}

type PlanWireEvent = { type?: string; id?: string; [key: string]: unknown };

/** Pure planner for requires_action settle window and active durable-worker
 * tool batches over the primary thread.
 * - While a durable worker tool batch is open (Session still `running`), new
 *   `user.message` inputs are deferred until the open batch settles.
 * - While parked in `requires_action` idle, `user.message` is rejected (400). */
export function planRequiresActionQueue(
  history: readonly unknown[],
  batch: AcceptNodeManagedSessionEvents["events"],
): QueuedInputPlan {
  const batchIds = new Set(batch.map((event) => event.id));
  const primary = (history as Array<{ id: string; type: string; processedAt?: string | null }>)
    .filter((event) => managedEventThread(event as never) === "sthr_primary");
  const prior = primary
    .filter((event) => !batchIds.has(event.id))
    .map((event) => encodeRuntimeHistoryEvent(event as never) as unknown as PlanWireEvent);
  // t307u settle-only: budget_reached or requires_action with outstanding ids.
  const settleReason = settleOnlyReason(prior);
  if (settleReason === "budget_reached") {
    const reject = rejectMessageForRequiresActionBatch(prior, batch as PlanWireEvent[]);
    if (reject !== null) return { defer: [], release: [], reject };
    return { defer: [], release: [] };
  }

  const builtInToolUseIds = new Set(
    prior
      .filter((event) => event.type === "agent.tool_use" && typeof event.id === "string")
      .map((event) => event.id as string),
  );
  const openPrior = openBatchToolCalls(prior, "sthr_primary");
  if (openPrior.workerIds.length > 0) {
    const interrupting = batch.some((event) => event.type === "user.interrupt");
    if (interrupting) {
      const release = primary.filter((event) =>
        event.type === "user.message" && !("deferredUntilToolResults" in event) && !("cancelled_at_ms" in event) && !batchIds.has(event.id) &&
        (event.processedAt === null || event.processedAt === undefined));
      return { defer: [], release: release as unknown as AcceptNodeManagedSessionEvents["events"] };
    }
    const workerAnswered = new Set(batch.flatMap((event) => {
      const e = event as { type: string; toolUseId?: string };
      return e.type === "user.tool_result" && e.toolUseId ? [e.toolUseId] : [];
    }));
    const clientAnswered = new Set(batch.flatMap((event) => {
      const e = event as { type: string; customToolUseId?: string; toolUseId?: string };
      return e.type === "user.custom_tool_result" && e.customToolUseId ? [e.customToolUseId]
        : e.type === "user.tool_confirmation" && e.toolUseId ? [e.toolUseId] : [];
    }));
    const newlyDispatchedWorker = batch.some((event) => {
      const e = event as { type: string; result?: string; toolUseId?: string };
      return e.type === "user.tool_confirmation" && e.result === "allow" &&
        typeof e.toolUseId === "string" && builtInToolUseIds.has(e.toolUseId);
    });
    const remainingWorker = openPrior.workerIds.filter((id) => !workerAnswered.has(id));
    const remainingClient = openPrior.clientIds.filter((id) => !clientAnswered.has(id));
    if (remainingWorker.length > 0 || remainingClient.length > 0 || newlyDispatchedWorker) {
      const defer = batch
        .filter((event) => event.type === "user.message")
        .map((event) => event.id);
      return { defer, release: [] };
    }
    const release = primary.filter((event) =>
      event.type === "user.message" && !("deferredUntilToolResults" in event) && !("cancelled_at_ms" in event) && !batchIds.has(event.id) &&
      (event.processedAt === null || event.processedAt === undefined));
    return { defer: [], release: release as unknown as AcceptNodeManagedSessionEvents["events"] };
  }

  const before = outstandingRequiresAction(prior);
  if (before === null) return { defer: [], release: [] };
  const answered = new Set(batch.flatMap((event) => {
    const e = event as { type: string; customToolUseId?: string; toolUseId?: string };
    return e.type === "user.custom_tool_result" && e.customToolUseId ? [e.customToolUseId]
      : e.type === "user.tool_confirmation" && e.toolUseId ? [e.toolUseId]
      : e.type === "user.tool_result" && e.toolUseId ? [e.toolUseId] : [];
  }));
  const remaining = before.filter((id) => !answered.has(id));
  // Official CMA: an interrupt against an already-idle session is normally a
  // no-op, so it does not clear requires_action for a user.message in the
  // same batch; the whole batch is a 400 (all-or-nothing).
  if (remaining.length > 0) {
    const reject = rejectMessageForRequiresActionBatch(prior, batch as PlanWireEvent[]);
    if (reject !== null) {
      return {
        defer: [],
        release: [],
        reject,
      };
    }
    // Settle-only answers: do not release earlier queued messages (none should
    // exist under the 400 gate). Keep release empty until the park clears.
    return { defer: [], release: [] };
  }
  const newlyDispatchedWorker = batch.some((event) => {
    const e = event as { type: string; result?: string; toolUseId?: string };
    return e.type === "user.tool_confirmation" && e.result === "allow" &&
      typeof e.toolUseId === "string" && builtInToolUseIds.has(e.toolUseId);
  });
  if (newlyDispatchedWorker) {
    return { defer: [], release: [] };
  }
  const release = primary.filter((event) =>
    event.type === "user.message" && !("deferredUntilToolResults" in event) && !("cancelled_at_ms" in event) && !batchIds.has(event.id) &&
    (event.processedAt === null || event.processedAt === undefined));
  return { defer: [], release: release as unknown as AcceptNodeManagedSessionEvents["events"] };
}
