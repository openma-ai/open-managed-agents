import { sessionExecutionLeaseTtlMs } from "@open-managed-agents/session-runtime";
import type {
  AcceptedSessionEvents,
  SessionEventDispatchPort,
} from "@open-managed-agents/session-runtime-contract/dispatch";
import type {
  SessionExecution,
  SessionExecutionCoordinatorPort,
  SessionExecutionFence,
} from "@open-managed-agents/session-runtime-contract/coordination";
import {
  SessionExecutionLostError,
  errorHoldsQueuedOnLane,
  sessionBootstrapExecutionEvents,
  sessionExecutionEventBatches,
  sessionExecutionEvents,
  takeQueuedSteeringInputs,
} from "@open-managed-agents/session-runtime-contract/coordination";
import type { StartSessionExecution } from "@open-managed-agents/session-runtime-contract/lifecycle";
import {
  computeLeaseRetryDelaySec,
  createSessionExecutionWakeupMessage,
  QueueRetryError,
  type Queue,
  type QueueMessage,
  type SessionExecutionWakeupMessage,
  type SessionExecutionWakeupReason,
  type SessionWakeupMetrics,
  type SessionWakeupOutboxStorePort,
} from "@open-managed-agents/queue";
import type {
  SessionExecutionContext,
  SessionExecutionContextSourcePort,
} from "@open-managed-agents/session-runtime-contract/context";
import {
  emitDbBoundaryLog,
  withDbBoundary,
} from "@open-managed-agents/sql-client";
import { markSessionEventsProcessed } from "@open-managed-agents/managed-agents-application";
import type { SessionRealtimeHub } from "@open-managed-agents/session-realtime";
import type { SessionEventProcessingStore } from "@open-managed-agents/session-event-store";
import { processSessionClocks, type SessionClockRegistry } from "@open-managed-agents/shared";
import { Effect, Fiber } from "effect";
import { interruptFiber, runSupervised } from "./supervised-fiber.js";

export interface RunNodeSessionExecution extends AcceptedSessionEvents {
  executionId: string;
  fence: SessionExecutionFence;
}

export interface CancelNodeSessionExecution {
  workspaceId: string;
  sessionId: string;
  executionId: string;
  fence: SessionExecutionFence;
  reason: "interrupt_requested" | "lease_lost" | "session_stopped";
}

/** Live per-run hooks kept out of the (cloneable) run input. */
export interface NodeSessionExecutionRunHooks {
  /** CMA coherent-turn steering (after-call): absorbs mid-run queued
   *  `user.message` executions on this lane into the running turn. The
   *  harness polls this at LLM/tool-call boundaries; returned events are not
   *  yet stamped (the caller stamps processed_at at consume). Harnesses that
   *  never poll leave the rows queued: drain-after-idle fallback. */
  takeSteeringInputs(): Promise<AcceptedSessionEvents["events"]>;
  /** Mark observable forward progress for the attempt lease watchdog. */
  markProgress(): void;
}

export interface NodeSessionExecutionRuntime {
  run(input: RunNodeSessionExecution, hooks?: NodeSessionExecutionRunHooks): Promise<void>;
  cancel(input: CancelNodeSessionExecution): Promise<void>;
  /** Deterministically clear all in-process state keyed to this attemptId on scope close. */
  cleanupAttempt?(input: {
    workspaceId: string;
    sessionId: string;
    executionId: string;
    attemptId: string;
  }): Promise<void> | void;
}

export interface NodeSessionExecutionWorkerDependencies {
  /** Shared per-session processed_at clocks (#398); defaults to process-wide. */
  sessionClocks?: SessionClockRegistry;
  coordinator: SessionExecutionCoordinatorPort;
  context: SessionExecutionContextSourcePort;
  runtime: NodeSessionExecutionRuntime;
  ownerId: string;
  clock: { now(): Date };
  ids: { nextAttemptId(): string };
  leaseTtlMs?: number;
  heartbeatIntervalMs?: number;
  /** Abort a live attempt that has made no observable progress for this long. */
  progressTimeoutMs?: number;
  pollIntervalMs?: number;
  maxConcurrent?: number;
  /** Optional wakeup queue (#589). When supplied, idle workers wait on
   *  `Queue.subscribe` instead of running a 1s global execution-table poll loop. */
  wakeupQueue?: Queue<SessionExecutionWakeupMessage>;
  /** Optional dispatch ledger updated after immediate wakeup publication. */
  wakeupOutbox?: Pick<SessionWakeupOutboxStorePort, "markPublished">;
  /** Optional structured telemetry sink for wakeup queue metrics. */
  wakeupMetrics?: SessionWakeupMetrics;
  /** Compute delaySec when redelivery arrives while another owner holds an
   *  unexpired DB lease. Defaults to whole seconds >= 1 aligned to lease TTL. */
  leaseRetryDelaySec?: (remainingMs: number) => number;
  /** Delay (seconds) used when handing off work because local maxConcurrent is full. */
  capacityRetryDelaySec?: number;
  onError?(error: Error): void;
  /** Invoked on user.interrupt or cancelSession so durable tool requests cancel immediately. */
  onSessionCancelled?(scope: { workspaceId: string; sessionId: string; laneId?: string }): Promise<void> | void;
  eventProcessing?: {
    realtime: Pick<SessionRealtimeHub, "publish">;
    storeFor(workspaceId: string): SessionEventProcessingStore;
  };
}

interface ActiveExecution {
  execution: SessionExecution;
  fence: SessionExecutionFence;
  context: SessionExecutionContext | null;
  cancelled: boolean;
  leaseLost: boolean;
  leaseLostCancelled: boolean;
  promise: Promise<ExecutionRunOutcome>;
  lastProgressAtMs: number;
}

type ExecutionRunOutcome =
  | { kind: "settled"; outcome: "completed" | "failed" | "cancelled" }
  | { kind: "lease_lost" }
  | { kind: "execution_lost" }
  | { kind: "released_after_settle_error" };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function wakeupReasonForEvents(
  events: readonly { type: string }[],
): SessionExecutionWakeupReason {
  if (events.some((event) => event.type === "user.custom_tool_result")) {
    return "custom_tool_result";
  }
  if (events.some((event) => event.type === "user.tool_confirmation")) {
    return "tool_confirmation";
  }
  if (events.every((event) => event.type === "user.interrupt")) {
    return "interrupt";
  }
  return "event_admitted";
}

function listActiveExecutions(
  coordinator: SessionExecutionCoordinatorPort,
  scope: { workspaceId: string; sessionId: string },
): Promise<SessionExecution[] | null> {
  const candidate = coordinator as SessionExecutionCoordinatorPort & {
    listActive?(input: { workspaceId: string; sessionId: string }): Promise<SessionExecution[]>;
  };
  if (typeof candidate.listActive !== "function") return Promise.resolve(null);
  return candidate.listActive(scope);
}

/**
 * Durable Node execution scheduler. Only in-flight cancellation handles live
 * in this process; admission, ordering, ownership and recovery live behind the
 * coordinator Port.
 *
 * When `wakeupQueue` is configured (#589), idle workers subscribe to the queue
 * and perform ZERO normal-path execution-table polling while idle. Without
 * `wakeupQueue`, the legacy polling loop remains active.
 */
export class NodeSessionExecutionWorker implements SessionEventDispatchPort {
  readonly #leaseTtlMs: number;
  readonly #heartbeatIntervalMs: number;
  readonly #progressTimeoutMs: number;
  readonly #pollIntervalMs: number;
  readonly #maxConcurrent: number;
  readonly #active = new Map<string, ActiveExecution>();
  readonly #inFlightDeliveries = new Set<Promise<void>>();
  #polling: Promise<void> | null = null;
  #pollFiber: Fiber.RuntimeFiber<void, never> | null = null;
  #unsubscribeWakeup: (() => void | Promise<void>) | null = null;

  constructor(
    private readonly dependencies: NodeSessionExecutionWorkerDependencies,
  ) {
    this.#leaseTtlMs = sessionExecutionLeaseTtlMs(dependencies.leaseTtlMs);
    this.#heartbeatIntervalMs = dependencies.heartbeatIntervalMs ?? Math.floor(this.#leaseTtlMs / 3);
    this.#progressTimeoutMs = dependencies.progressTimeoutMs ?? this.#leaseTtlMs;
    this.#pollIntervalMs = dependencies.pollIntervalMs ?? 1_000;
    this.#maxConcurrent = dependencies.maxConcurrent ?? 8;
    if (this.#heartbeatIntervalMs >= this.#leaseTtlMs) {
      throw new Error("Session Execution heartbeat must be shorter than its lease");
    }
    if (!Number.isFinite(this.#progressTimeoutMs) || this.#progressTimeoutMs <= 0) {
      throw new Error("Session Execution progress timeout must be positive");
    }
    if (this.#maxConcurrent < 1 || !Number.isInteger(this.#maxConcurrent)) {
      throw new Error("Session Execution maxConcurrent must be a positive integer");
    }
  }

  start(): void {
    const wakeupQueue = this.dependencies.wakeupQueue;
    if (wakeupQueue !== undefined) {
      if (this.#unsubscribeWakeup !== null) return;
      this.#unsubscribeWakeup = wakeupQueue.subscribe((msg) => {
        const delivery = this.#handleWakeupDelivery(msg);
        this.#inFlightDeliveries.add(delivery);
        const cleanup = () => {
          this.#inFlightDeliveries.delete(delivery);
        };
        void delivery.then(cleanup, cleanup);
        return delivery;
      });
      return;
    }
    if (this.#pollFiber !== null) return;
    this.#pollFiber = runSupervised(
      Effect.gen(this, function* () {
        while (true) {
          yield* Effect.tryPromise({
            try: () => this.poll(),
            catch: (error: unknown) => error,
          }).pipe(Effect.catchAll((error) => Effect.sync(() => {
            this.#reportError(error);
          })));
          yield* Effect.sleep(this.#pollIntervalMs);
        }
      }),
      (error) => this.#reportError(error),
    );
  }

  stop(): void | Promise<void> {
    const unsubscribe = this.#unsubscribeWakeup;
    if (unsubscribe !== null) {
      this.#unsubscribeWakeup = null;
      return Promise.resolve(unsubscribe()).catch((error) => {
        this.#reportError(error);
      });
    }
    const fiber = this.#pollFiber;
    if (fiber === null) return;
    this.#pollFiber = null;
    void interruptFiber(fiber);
  }

  /** Publish immediate wakeups for bootstrap executions admitted on session create. */
  async sessionStarted(input: StartSessionExecution): Promise<void> {
    if (this.dependencies.wakeupQueue === undefined) return;
    if (input.initialEvents.length === 0) return;
    const batches = sessionExecutionEventBatches(
      sessionBootstrapExecutionEvents({
        sessionId: input.sessionId,
        createdAt: input.session.createdAt,
        initialEvents: input.initialEvents,
      }),
    );
    for (const batch of batches) {
      const existing = await this.dependencies.coordinator.find({
        workspaceId: input.workspaceId,
        executionId: batch.id,
      });
      if (existing === null || existing.state !== "queued" || existing.heldAfterExhaustedAt !== null) {
        continue;
      }
      await this.#publishWakeupBestEffort({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        executionId: existing.id,
        laneId: existing.laneId,
        reason: "bootstrap",
        revision: existing.revision,
        source: "immediate",
      });
    }
  }

  /** Per-session monotonic clock shared with the managed runtime (#398):
   * interrupt and idle stamps never tie or regress; fake clocks still drive it. */
  #sessionClock(workspaceId: string, sessionId: string): { nowIso(): string } {
    const clock = (this.dependencies.sessionClocks ?? processSessionClocks).forSession(workspaceId, sessionId);
    return { nowIso: () => clock.stampIso(this.dependencies.clock.now().getTime()) };
  }

  async sessionEventsAccepted(input: AcceptedSessionEvents): Promise<void> {
    if (input.events.length === 0) return;
    const sessionClock = this.#sessionClock(input.workspaceId, input.sessionId);
    const interruptEvents = input.events.filter(
      (event) => event.type === "user.interrupt",
    );
    if (
      interruptEvents.length > 0 &&
      this.dependencies.eventProcessing !== undefined
    ) {
      const processedAt = sessionClock.nowIso();
      const processed = await markSessionEventsProcessed(
        this.dependencies.eventProcessing.storeFor(input.workspaceId),
        {
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          eventIds: interruptEvents.map((event) => event.id),
          processedAt,
        },
      );
      // Cancellation can emit idle immediately. Publish only newly stamped
      // inputs, with their persisted IDs and processing times, before it.
      for (const event of processed) {
        this.dependencies.eventProcessing.realtime.publish({
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          frame: { event },
        });
      }
    }
    for (const interrupt of interruptEvents) {
      const requestedAt = interrupt.processedAt ?? sessionClock.nowIso();
      const laneId = interrupt.sessionThreadId ?? undefined;
      await this.dependencies.coordinator.requestInterrupt({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        ...(laneId !== undefined && { laneId }),
        requestedAt,
      });
      await this.dependencies.onSessionCancelled?.({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        ...(laneId !== undefined && { laneId }),
      });
      for (const active of this.#active.values()) {
        if (
          active.execution.workspaceId === input.workspaceId &&
          active.execution.sessionId === input.sessionId &&
          (laneId === undefined || active.execution.laneId === laneId)
        ) {
          await this.#cancel(active, "interrupt_requested");
        }
      }
    }

    // An interrupt with no turn running here (session parked idle, including
    // requires_action) still reaches the runner so the interrupt is observed;
    // the runner treats it as a no-op and leaves outstanding event_ids alone
    // (official CMA: interrupt against already-idle is normally a no-op).
    const idleInterrupts = interruptEvents.filter((interrupt) => {
      const laneId = interrupt.sessionThreadId ?? "sthr_primary";
      return ![...this.#active.values()].some((active) =>
        active.execution.workspaceId === input.workspaceId &&
        active.execution.sessionId === input.sessionId &&
        active.execution.laneId === laneId);
    });
    const executionEvents = sessionExecutionEvents(input.events);
    if (executionEvents.length === 0 && idleInterrupts.length === 0) return;
    const batches = [
      ...idleInterrupts.map((interrupt) => ({
        id: interrupt.id,
        laneId: interrupt.sessionThreadId ?? "sthr_primary",
        events: [interrupt],
      })),
      ...(executionEvents.length === 0 ? [] : sessionExecutionEventBatches(input.events)),
    ];
    const wakeupsToPublish: Array<{
      executionId: string;
      laneId: string;
      revision: number;
      reason: SessionExecutionWakeupReason;
    }> = [];
    for (const batch of batches) {
      const admitted = await this.dependencies.coordinator.admit({
        execution: {
        id: batch.id,
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
        laneId: batch.laneId,
        admittedAt: batch.events.find((event) => event.type !== "system.message")
          ?.processedAt ??
          this.dependencies.clock.now().toISOString(),
        events: batch.events,
        },
      });
      // Re-delivery of the same accepted batch (queued inputs have no
      // processedAt, so admittedAt falls back to the clock and differs):
      // same session, lane and payload (processedAt aside) is a replay, not a conflict (#398).
      const isEquivalentReplay =
        admitted.type === "admitted" ||
        admitted.type === "replayed" ||
        (admitted.type === "conflict" &&
          admitted.execution.sessionId === input.sessionId &&
          admitted.execution.laneId === batch.laneId &&
          samePayloadIgnoringProcessedAt(admitted.execution.events, batch.events));
      if (!isEquivalentReplay) {
        throw new Error(
          `Session Execution ${batch.id} conflicts with an existing admission`,
        );
      }
      if (
        admitted.execution.state === "queued" &&
        admitted.execution.heldAfterExhaustedAt === null
      ) {
        wakeupsToPublish.push({
          executionId: admitted.execution.id,
          laneId: admitted.execution.laneId,
          revision: admitted.execution.revision,
          reason: wakeupReasonForEvents(batch.events),
        });
      }
    }
    if (this.dependencies.wakeupQueue !== undefined) {
      for (const wakeup of wakeupsToPublish) {
        await this.#publishWakeupBestEffort({
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          executionId: wakeup.executionId,
          laneId: wakeup.laneId,
          reason: wakeup.reason,
          revision: wakeup.revision,
          source: "immediate",
        });
      }
      return;
    }
    await this.poll();
  }

  async cancelSession(input: {
    workspaceId: string;
    sessionId: string;
    reason: string;
  }): Promise<void> {
    await this.dependencies.coordinator.cancelSession({
      ...input,
      cancelledAt: this.dependencies.clock.now().toISOString(),
    });
    await this.dependencies.onSessionCancelled?.({
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
    });
    for (const active of this.#active.values()) {
      if (
        active.execution.workspaceId === input.workspaceId &&
        active.execution.sessionId === input.sessionId
      ) {
        await this.#cancel(active, "session_stopped");
      }
    }
  }

  poll(): Promise<void> {
    if (this.#polling !== null) return this.#polling;
    const polling = this.#fillCapacity();
    this.#polling = polling;
    const clear = () => {
      this.#polling = null;
    };
    // `finally()` would create a second rejected Promise when polling fails.
    // Observe both branches explicitly so the background caller owns the only
    // rejection and can report it through onError.
    void polling.then(clear, clear);
    return polling;
  }

  async waitForIdle(): Promise<void> {
    if (this.dependencies.wakeupQueue !== undefined) {
      while (true) {
        const deliveries = [...this.#inFlightDeliveries];
        const active = [...this.#active.values()].map((entry) => entry.promise);
        if (deliveries.length === 0 && active.length === 0) return;
        await Promise.allSettled([...deliveries, ...active]);
      }
    }
    while (true) {
      await this.poll();
      const active = [...this.#active.values()].map((entry) => entry.promise);
      if (active.length === 0) return;
      await Promise.allSettled(active);
    }
  }

  /** Attempt IDs currently running inside this worker process (for diagnostics/reconciler). */
  activeAttemptIds(): Set<string> {
    return new Set([...this.#active.values()].map((entry) => entry.fence.attemptId));
  }

  async #publishWakeupBestEffort(input: {
    workspaceId: string;
    sessionId: string;
    executionId: string;
    laneId?: string;
    reason: SessionExecutionWakeupReason;
    revision: number;
    source: string;
  }): Promise<boolean> {
    const queue = this.dependencies.wakeupQueue;
    if (queue === undefined) return false;
    const nowMs = this.dependencies.clock.now().getTime();
    const message = createSessionExecutionWakeupMessage({
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      executionId: input.executionId,
      laneId: input.laneId,
      reason: input.reason,
      enqueuedAt: new Date(nowMs).toISOString(),
    });
    try {
      await queue.enqueue(message);
    } catch (error) {
      this.dependencies.wakeupMetrics?.incPublishFailure?.({
        source: input.source,
        reason: input.reason,
      });
      this.#reportError(error);
      return false;
    }
    if (this.dependencies.wakeupOutbox !== undefined) {
      try {
        await this.dependencies.wakeupOutbox.markPublished({
          workspaceId: input.workspaceId,
          executionId: input.executionId,
          revision: input.revision,
          publishedAtMs: nowMs,
        });
      } catch (error) {
        this.#reportError(error);
      }
    }
    return true;
  }

  /**
   * Establish a successor wakeup BEFORE acknowledging the current delivery.
   * Throws `QueueRetryError` if publication fails so the broker retains and
   * redelivers the current message instead of dropping responsibility.
   */
  async #transferWakeupResponsibility(input: {
    workspaceId: string;
    sessionId: string;
    executionId?: string;
    laneId?: string;
    reason: SessionExecutionWakeupReason;
    revision?: number;
    delaySec?: number;
    source: string;
  }): Promise<void> {
    const queue = this.dependencies.wakeupQueue;
    const delaySec =
      input.delaySec !== undefined && Number.isFinite(input.delaySec) && input.delaySec > 0
        ? input.delaySec
        : undefined;
    if (queue === undefined) {
      throw new QueueRetryError(
        `Session execution wakeup (${input.reason}) requires retry without producer queue`,
        { ...(delaySec !== undefined ? { retryDelaySec: delaySec } : {}) },
      );
    }
    const nowMs = this.dependencies.clock.now().getTime();
    const message = createSessionExecutionWakeupMessage({
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
      executionId: input.executionId,
      laneId: input.laneId,
      reason: input.reason,
      enqueuedAt: new Date(nowMs).toISOString(),
    });
    try {
      await queue.enqueue(
        message,
        delaySec !== undefined ? { delaySec } : undefined,
      );
    } catch (error) {
      this.dependencies.wakeupMetrics?.incPublishFailure?.({
        source: input.source,
        reason: input.reason,
      });
      throw new QueueRetryError(
        `Failed to publish successor wakeup (${input.reason}) before ACK`,
        {
          ...(delaySec !== undefined ? { retryDelaySec: delaySec } : {}),
          cause: error,
        },
      );
    }
    if (
      this.dependencies.wakeupOutbox !== undefined
      && input.executionId !== undefined
      && input.revision !== undefined
    ) {
      try {
        await this.dependencies.wakeupOutbox.markPublished({
          workspaceId: input.workspaceId,
          executionId: input.executionId,
          revision: input.revision,
          publishedAtMs: nowMs,
        });
      } catch (error) {
        this.#reportError(error);
      }
    }
  }

  #leaseRetryDelaySec(leaseExpiresAtMs: number, nowMs: number): number {
    const remainingMs = Math.max(0, leaseExpiresAtMs - nowMs);
    if (this.dependencies.leaseRetryDelaySec !== undefined) {
      return this.dependencies.leaseRetryDelaySec(remainingMs);
    }
    return computeLeaseRetryDelaySec(leaseExpiresAtMs, nowMs);
  }

  async #handleWakeupDelivery(
    msg: QueueMessage<SessionExecutionWakeupMessage>,
  ): Promise<void> {
    const body = msg.body;
    const nowMs = this.dependencies.clock.now().getTime();
    const parsedEnqueuedAt = Date.parse(body.enqueuedAt);
    const enqueuedAtMs = Number.isFinite(parsedEnqueuedAt)
      ? parsedEnqueuedAt
      : msg.enqueuedAt;
    this.dependencies.wakeupMetrics?.observeQueueAgeMs?.(
      Math.max(0, nowMs - enqueuedAtMs),
      { reason: body.reason, mode: "queue" },
    );
    if (
      msg.attempts > 1
      || body.reason === "redelivery"
      || body.reason === "lease_retry"
    ) {
      this.dependencies.wakeupMetrics?.incRedelivery?.({ reason: body.reason });
    }

    // Fast path for already-terminal target execution when local capacity is full:
    // avoid unnecessary handoff hops for duplicate deliveries of completed work.
    if (this.#active.size >= this.#maxConcurrent) {
      if (body.executionId !== undefined) {
        const existing = await this.dependencies.coordinator.find({
          workspaceId: body.workspaceId,
          executionId: body.executionId,
        });
        if (
          existing === null
          || existing.state === "completed"
          || existing.state === "failed"
          || existing.state === "cancelled"
          || existing.heldAfterExhaustedAt !== null
        ) {
          this.dependencies.wakeupMetrics?.incDeliveryOutcome?.("noop", { reason: body.reason });
          return;
        }
      }
      const capacityDelay = this.dependencies.capacityRetryDelaySec ?? 1;
      await this.#transferWakeupResponsibility({
        workspaceId: body.workspaceId,
        sessionId: body.sessionId,
        executionId: body.executionId,
        laneId: body.laneId,
        reason: "handoff",
        delaySec: capacityDelay,
        source: "capacity_yield",
      });
      this.dependencies.wakeupMetrics?.incDeliveryOutcome?.("handoff_capacity", { reason: body.reason });
      return;
    }

    const claimedAt = this.dependencies.clock.now().toISOString();
    const claimed = await this.dependencies.coordinator.claim({
      workspaceId: body.workspaceId,
      sessionId: body.sessionId,
      ...(body.laneId !== undefined ? { laneId: body.laneId } : {}),
      ownerId: this.dependencies.ownerId,
      excludeAttemptIds: [...this.#active.values()].map((active) => active.fence.attemptId),
      attemptId: this.dependencies.ids.nextAttemptId(),
      claimedAt,
      leaseTtlMs: this.#leaseTtlMs,
    });

    if (claimed.type === "empty") {
      await this.#handleEmptyClaimWakeup(body);
      return;
    }

    const active = this.#startClaimedExecution(claimed);
    const result = await active.promise;

    if (result.kind === "settled") {
      // Before ACKing this delivery, check for the next unheld queued execution
      // on the same lane and establish its successor wakeup first.
      const remaining = await this.dependencies.coordinator.listQueued({
        workspaceId: claimed.execution.workspaceId,
        sessionId: claimed.execution.sessionId,
        laneId: claimed.execution.laneId,
      });
      const next = remaining.find((entry) => entry.heldAfterExhaustedAt === null);
      if (next !== undefined) {
        await this.#transferWakeupResponsibility({
          workspaceId: next.workspaceId,
          sessionId: next.sessionId,
          executionId: next.id,
          laneId: next.laneId,
          reason: "handoff",
          revision: next.revision,
          source: "post_settle_handoff",
        });
        this.dependencies.wakeupMetrics?.incDeliveryOutcome?.("claimed_handoff", { reason: body.reason });
        return;
      }
      this.dependencies.wakeupMetrics?.incDeliveryOutcome?.("claimed", { reason: body.reason });
      return;
    }

    if (result.kind === "released_after_settle_error") {
      const current = await this.dependencies.coordinator.find({
        workspaceId: claimed.execution.workspaceId,
        executionId: claimed.execution.id,
      });
      if (
        current !== null
        && (current.state === "queued" || current.state === "running")
        && current.heldAfterExhaustedAt === null
      ) {
        await this.#transferWakeupResponsibility({
          workspaceId: current.workspaceId,
          sessionId: current.sessionId,
          executionId: current.id,
          laneId: current.laneId,
          reason: "redelivery",
          revision: current.revision,
          source: "settle_release_handoff",
        });
      }
      this.dependencies.wakeupMetrics?.incDeliveryOutcome?.("released_handoff", { reason: body.reason });
      return;
    }

    // `execution_lost` or `lease_lost`: re-read authoritative state so an
    // unexpired lease gets a delayed `lease_retry` (never permanent dormancy).
    await this.#handleEmptyClaimWakeup({
      ...body,
      executionId: claimed.execution.id,
      laneId: claimed.execution.laneId,
    });
  }

  /**
   * Authoritative empty-claim classifier (#589): distinguishes safe terminal/
   * blocked no-ops from active-owner timing mismatches so a premature delivery
   * is NEVER ACKed into permanent dormancy while an active lease is unexpired.
   */
  async #handleEmptyClaimWakeup(
    body: SessionExecutionWakeupMessage,
  ): Promise<void> {
    const nowMs = this.dependencies.clock.now().getTime();
    const target = body.executionId !== undefined
      ? await this.dependencies.coordinator.find({
          workspaceId: body.workspaceId,
          executionId: body.executionId,
        })
      : null;

    if (body.executionId !== undefined) {
      if (
        target === null
        || target.state === "completed"
        || target.state === "failed"
        || target.state === "cancelled"
        || target.heldAfterExhaustedAt !== null
      ) {
        this.dependencies.wakeupMetrics?.incDeliveryOutcome?.("noop", { reason: body.reason });
        return;
      }
      const deadlineMs = Date.parse(target.deadlineAt);
      if (target.attemptCount >= target.maxAttempts || (Number.isFinite(deadlineMs) && deadlineMs <= nowMs)) {
        this.dependencies.wakeupMetrics?.incDeliveryOutcome?.("noop_exhausted", { reason: body.reason });
        return;
      }
      if (target.state === "running") {
        const leaseExpiresAtMs = target.attempt !== null
          ? Date.parse(target.attempt.leaseExpiresAt)
          : NaN;
        if (Number.isFinite(leaseExpiresAtMs) && leaseExpiresAtMs > nowMs) {
          const delaySec = this.#leaseRetryDelaySec(leaseExpiresAtMs, nowMs);
          await this.#transferWakeupResponsibility({
            workspaceId: target.workspaceId,
            sessionId: target.sessionId,
            executionId: target.id,
            laneId: target.laneId,
            reason: "lease_retry",
            revision: target.revision,
            delaySec,
            source: "active_owner_mismatch",
          });
          this.dependencies.wakeupMetrics?.incDeliveryOutcome?.("delayed_active_owner", { reason: body.reason });
          return;
        }
        // Lease already expired between claim and find — hand off immediate redelivery.
        await this.#transferWakeupResponsibility({
          workspaceId: target.workspaceId,
          sessionId: target.sessionId,
          executionId: target.id,
          laneId: target.laneId,
          reason: "redelivery",
          revision: target.revision,
          source: "expired_lease_retry",
        });
        this.dependencies.wakeupMetrics?.incDeliveryOutcome?.("redelivery_scheduled", { reason: body.reason });
        return;
      }
      // `target.state === "queued"` (unheld, within deadline/attempt budget) yet
      // claim returned empty: either an earlier running row owns the lane/session
      // or a transient CAS race occurred. Inspect active rows to align delay.
      const activeRows = await listActiveExecutions(this.dependencies.coordinator, {
        workspaceId: target.workspaceId,
        sessionId: target.sessionId,
      });
      const blockingLeaseMs = this.#earliestActiveLeaseMs(activeRows, target.laneId, nowMs);
      const delaySec = blockingLeaseMs !== null
        ? this.#leaseRetryDelaySec(blockingLeaseMs, nowMs)
        : this.#leaseRetryDelaySec(nowMs, nowMs);
      await this.#transferWakeupResponsibility({
        workspaceId: target.workspaceId,
        sessionId: target.sessionId,
        executionId: target.id,
        laneId: target.laneId,
        reason: "lease_retry",
        revision: target.revision,
        delaySec,
        source: "queued_blocked_by_active_owner",
      });
      this.dependencies.wakeupMetrics?.incDeliveryOutcome?.("delayed_active_owner", { reason: body.reason });
      return;
    }

    // Session-scoped wakeup (no specific executionId).
    const activeRows = await listActiveExecutions(this.dependencies.coordinator, {
      workspaceId: body.workspaceId,
      sessionId: body.sessionId,
    });
    if (activeRows === null || activeRows.length === 0) {
      this.dependencies.wakeupMetrics?.incDeliveryOutcome?.("noop", { reason: body.reason });
      return;
    }
    const blockingLeaseMs = this.#earliestActiveLeaseMs(activeRows, body.laneId, nowMs);
    if (blockingLeaseMs !== null) {
      const delaySec = this.#leaseRetryDelaySec(blockingLeaseMs, nowMs);
      await this.#transferWakeupResponsibility({
        workspaceId: body.workspaceId,
        sessionId: body.sessionId,
        laneId: body.laneId,
        reason: "lease_retry",
        delaySec,
        source: "active_owner_mismatch",
      });
      this.dependencies.wakeupMetrics?.incDeliveryOutcome?.("delayed_active_owner", { reason: body.reason });
      return;
    }
    const nextUnheld = activeRows.find(
      (row) =>
        row.state === "queued"
        && row.heldAfterExhaustedAt === null
        && (body.laneId === undefined || row.laneId === body.laneId),
    );
    if (nextUnheld !== undefined) {
      await this.#transferWakeupResponsibility({
        workspaceId: nextUnheld.workspaceId,
        sessionId: nextUnheld.sessionId,
        executionId: nextUnheld.id,
        laneId: nextUnheld.laneId,
        reason: "redelivery",
        revision: nextUnheld.revision,
        delaySec: this.#leaseRetryDelaySec(nowMs, nowMs),
        source: "unclaimed_retry",
      });
      this.dependencies.wakeupMetrics?.incDeliveryOutcome?.("redelivery_scheduled", { reason: body.reason });
      return;
    }
    this.dependencies.wakeupMetrics?.incDeliveryOutcome?.("noop", { reason: body.reason });
  }

  #earliestActiveLeaseMs(
    rows: readonly SessionExecution[] | null,
    laneId: string | undefined,
    nowMs: number,
  ): number | null {
    if (rows === null) return null;
    let earliest: number | null = null;
    for (const row of rows) {
      if (row.state !== "running" || row.attempt === null) continue;
      if (laneId !== undefined && row.laneId !== laneId) continue;
      const expiresAtMs = Date.parse(row.attempt.leaseExpiresAt);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) continue;
      earliest = earliest === null ? expiresAtMs : Math.min(earliest, expiresAtMs);
    }
    if (earliest !== null) return earliest;
    // Fallback for serialized-session mode where another lane in the same session holds the lock.
    for (const row of rows) {
      if (row.state !== "running" || row.attempt === null) continue;
      const expiresAtMs = Date.parse(row.attempt.leaseExpiresAt);
      if (!Number.isFinite(expiresAtMs) || expiresAtMs <= nowMs) continue;
      earliest = earliest === null ? expiresAtMs : Math.min(earliest, expiresAtMs);
    }
    return earliest;
  }

  #startClaimedExecution(claimed: {
    execution: SessionExecution;
    fence: SessionExecutionFence;
  }): ActiveExecution {
    const key = JSON.stringify([
      claimed.execution.workspaceId,
      claimed.execution.id,
      claimed.fence.attemptId,
    ]);
    const active: ActiveExecution = {
      execution: claimed.execution,
      fence: claimed.fence,
      context: null,
      cancelled: false,
      leaseLost: false,
      leaseLostCancelled: false,
      promise: Promise.resolve({ kind: "settled", outcome: "completed" }),
      lastProgressAtMs: this.dependencies.clock.now().getTime(),
    };
    this.#active.set(key, active);
    let runOutcome: ExecutionRunOutcome = { kind: "execution_lost" };
    const fiber = runSupervised(
      this.#run(key, active).pipe(
        Effect.map((result) => {
          runOutcome = result;
          return result;
        }),
        Effect.catchAll((error) => Effect.sync(() => {
          this.#reportError(error);
          runOutcome = { kind: "execution_lost" };
        })),
      ),
      (error) => {
        this.#reportError(error);
        runOutcome = { kind: "execution_lost" };
      },
    );
    active.promise = Effect.runPromise(Fiber.join(fiber)).then(
      () => runOutcome,
      (error: unknown) => {
        this.#reportError(error);
        return { kind: "execution_lost" } satisfies ExecutionRunOutcome;
      },
    );
    return active;
  }

  async #fillCapacity(): Promise<void> {
    while (this.#active.size < this.#maxConcurrent) {
      const claimedAt = this.dependencies.clock.now().toISOString();
      const claimed = await this.dependencies.coordinator.claim({
        ownerId: this.dependencies.ownerId,
        excludeAttemptIds: [...this.#active.values()].map(active => active.fence.attemptId),
        attemptId: this.dependencies.ids.nextAttemptId(),
        claimedAt,
        leaseTtlMs: this.#leaseTtlMs,
      });
      if (claimed.type === "empty") return;
      this.#startClaimedExecution(claimed);
    }
  }

  /**
   * Attempt-scoped lifecycle (`Effect.scoped`): every per-attempt in-process
   * binding (`#active`, runtime/runner/budget-gate attempt entries, heartbeat
   * fiber) is acquired via `Effect.acquireRelease` so closing the scope clears
   * it deterministically on ANY exit (normal completion, throw, abort, defect,
   * or fiber interruption).
   */
  #run(key: string, active: ActiveExecution): Effect.Effect<ExecutionRunOutcome, unknown> {
    return Effect.scoped(
      Effect.gen(this, function* () {
        let skipImmediateRepoll = this.dependencies.wakeupQueue !== undefined;
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            if (!this.#active.has(key)) this.#active.set(key, active);
          }),
          () => Effect.sync(() => {
            if (this.#active.get(key) === active) this.#active.delete(key);
            if (!skipImmediateRepoll) this.#pollInBackground();
          }),
        );
        yield* Effect.acquireRelease(
          Effect.void,
          () => Effect.tryPromise({
            try: async () => {
              await this.dependencies.runtime.cleanupAttempt?.({
                workspaceId: active.execution.workspaceId,
                sessionId: active.execution.sessionId,
                executionId: active.execution.id,
                attemptId: active.fence.attemptId,
              });
            },
            catch: (error: unknown) => error,
          }).pipe(
            Effect.catchAll((error) => Effect.sync(() => {
              this.#reportError(error);
            })),
          ),
        );

        let outcome: "completed" | "failed" | "cancelled" = "completed";
        let failure: string | undefined;
        let holdQueuedOnLane = false;
        let executionLost = false;

        yield* Effect.scoped(
          Effect.gen(this, function* () {
            yield* Effect.acquireRelease(
              Effect.sync(() => runSupervised(
                Effect.gen(this, function* () {
                  while (!active.leaseLost) {
                    yield* Effect.sleep(this.#heartbeatIntervalMs);
                    if (active.leaseLost) return;
                    yield* Effect.tryPromise({
                      try: () => this.#heartbeat(active),
                      catch: (error: unknown) => error,
                    }).pipe(Effect.catchAll((error) => Effect.tryPromise({
                      try: () => this.#loseLease(active, error),
                      catch: (cancelError: unknown) => cancelError,
                    }).pipe(Effect.catchAll((cancelError) => Effect.sync(() => {
                      this.#reportError(cancelError);
                    })))));
                  }
                }),
                (error) => this.#reportError(error),
              )),
              (heartbeat) => Effect.promise(() => interruptFiber(heartbeat)),
            );

            yield* Effect.tryPromise({
              try: async () => {
                const context = await this.dependencies.context.find({
                  workspaceId: active.execution.workspaceId,
                  sessionId: active.execution.sessionId,
                });
                active.context = context;
                this.#markProgress(active);
                if (context === null) {
                  throw new Error(`Session ${active.execution.sessionId} execution context was not found`);
                }
                // An interrupt (or lease loss) that landed while the context was being
                // loaded already reached the runtime's cancel; never start the turn.
                if (active.cancelled || active.leaseLost) {
                  outcome = "cancelled";
                } else {
                  this.#markProgress(active);
                  await this.dependencies.runtime.run({
                    executionId: active.execution.id,
                    workspaceId: active.execution.workspaceId,
                    sessionId: active.execution.sessionId,
                    session: context.session,
                    environment: context.environment,
                    events: active.execution.events,
                    fence: active.fence,
                  }, {
                    markProgress: () => this.#markProgress(active),
                    takeSteeringInputs: async () => {
                      if (active.cancelled || active.leaseLost) return [];
                      return takeQueuedSteeringInputs(this.dependencies.coordinator, {
                        workspaceId: active.execution.workspaceId,
                        sessionId: active.execution.sessionId,
                        laneId: active.execution.laneId,
                        steeredAt: this.dependencies.clock.now().toISOString(),
                        consumer: active.fence,
                      });
                    },
                  });
                }
                if (active.cancelled) outcome = "cancelled";
              },
              catch: (error: unknown) => error,
            }).pipe(
              Effect.catchAll((error) => Effect.sync(() => {
                if (error instanceof SessionExecutionLostError && !active.cancelled) {
                  executionLost = true;
                  return;
                }
                outcome = active.cancelled ? "cancelled" : "failed";
                failure = errorMessage(error);
                holdQueuedOnLane = errorHoldsQueuedOnLane(error);
              })),
            );
          }),
        );

        if (executionLost) return { kind: "execution_lost" } satisfies ExecutionRunOutcome;
        if (active.leaseLost) return { kind: "lease_lost" } satisfies ExecutionRunOutcome;

        let runResult: ExecutionRunOutcome = { kind: "settled", outcome };
        yield* Effect.tryPromise({
          try: async () => {
            const settled = await this.dependencies.coordinator.settle({
              fence: active.fence,
              settledAt: this.dependencies.clock.now().toISOString(),
              outcome,
              ...(failure !== undefined && { failure }),
              ...(outcome === "failed" && holdQueuedOnLane ? { holdQueuedOnLane: true } : {}),
            });
            if (settled.type === "lost") {
              active.leaseLost = true;
              runResult = { kind: "lease_lost" };
              this.dependencies.wakeupMetrics?.incStaleCompletionRejected?.({ stage: "settle" });
              this.#logLeaseLost(active);
              await this.#cancel(active, "lease_lost");
            }
          },
          catch: (error: unknown) => error,
        }).pipe(
          Effect.catchAll((error) => Effect.tryPromise({
            try: async () => {
              // The settle transaction failed or rolled back. Proactively release
              // the lease (lease_expires_at_ms = now) so another replica can
              // reclaim immediately without waiting for lease TTL. Skip the
              // synchronous self-repoll so this worker does not spin through
              // maxAttempts on the row it just released; the periodic poll or
              // a healthy peer will pick it up.
              skipImmediateRepoll = true;
              runResult = { kind: "released_after_settle_error" };
              this.#reportError(error);
              await this.dependencies.coordinator.release({
                fence: active.fence,
                releasedAt: this.dependencies.clock.now().toISOString(),
              });
              await this.#cancel(active, "lease_lost").catch((cancelError) => {
                this.#reportError(cancelError);
              });
            },
            catch: (releaseError: unknown) => releaseError,
          }).pipe(
            Effect.catchAll((releaseError) => Effect.sync(() => {
              this.#reportError(releaseError);
            })),
          )),
        );
        return runResult;
      }),
    );
  }

  async #heartbeat(active: ActiveExecution): Promise<void> {
    if (active.leaseLost) return;
    if (this.dependencies.clock.now().getTime() - active.lastProgressAtMs >= this.#progressTimeoutMs) {
      await this.#expireStalledAttempt(active);
      return;
    }
    let renewed: Awaited<ReturnType<NodeSessionExecutionWorkerDependencies["coordinator"]["renew"]>>;
    try {
      renewed = await withDbBoundary({
        op: "session_execution.heartbeat",
        sessionId: active.execution.sessionId,
        timeoutMs: this.#heartbeatIntervalMs,
      }, () => this.dependencies.coordinator.renew({
        fence: active.fence,
        renewedAt: this.dependencies.clock.now().toISOString(),
        leaseTtlMs: this.#leaseTtlMs,
      }));
    } catch (error) {
      if (this.#leaseDeadlinePassed(active)) {
        await this.#loseLease(active, error);
      } else {
        this.#reportError(error);
      }
      return;
    }
    if (renewed.type === "lost") {
      active.leaseLost = true;
      this.dependencies.wakeupMetrics?.incStaleCompletionRejected?.({ stage: "renew" });
      this.#logLeaseLost(active);
      await this.#cancel(active, "lease_lost");
      return;
    }
    // The runtime driver keeps the fence reference for the whole stream.
    // Refresh that reference in place so output emitted after a heartbeat is
    // committed with the current lease generation/expiry.
    Object.assign(active.fence, renewed.fence);
    if (renewed.interruptRequestedAt !== null) {
      await this.#cancel(active, "interrupt_requested");
    }
  }

  #leaseDeadlinePassed(active: ActiveExecution): boolean {
    return Date.parse(active.fence.expiresAt) <= this.dependencies.clock.now().getTime();
  }

  #logLeaseLost(active: ActiveExecution): void {
    emitDbBoundaryLog({
      op: "session_execution.lease",
      sessionId: active.execution.sessionId,
      durationMs: 0,
      retryCount: 0,
      outcome: "error",
      errorTag: "LeaseLost",
    });
  }

  async #loseLease(active: ActiveExecution, error: unknown): Promise<void> {
    this.#reportError(error);
    // A thrown renew/heartbeat error is not a confirmed CAS miss. Keep the
    // turn until the lease deadline actually passes.
    if (!this.#leaseDeadlinePassed(active)) return;
    active.leaseLost = true;
    try {
      await this.#cancel(active, "lease_lost");
    } catch (cancelError) {
      this.#reportError(cancelError);
    }
  }

  #markProgress(active: ActiveExecution): void {
    if (!active.leaseLost) active.lastProgressAtMs = this.dependencies.clock.now().getTime();
  }

  async #expireStalledAttempt(active: ActiveExecution): Promise<void> {
    if (active.leaseLost) return;
    active.leaseLost = true;
    this.#reportError(new Error(
      `Session Execution ${active.execution.id} made no progress before its watchdog expired`,
    ));
    try {
      await this.#cancel(active, "lease_lost");
    } catch (error) {
      this.#reportError(error);
    }
  }

  #pollInBackground(): void {
    const polling = this.poll();
    runSupervised(
      Effect.tryPromise({
        try: () => polling,
        catch: (error: unknown) => error,
      }).pipe(Effect.catchAll((error) => Effect.sync(() => {
        this.#reportError(error);
      }))),
      (error) => this.#reportError(error),
    );
  }

  #reportError(error: unknown): void {
    try {
      this.dependencies.onError?.(
        error instanceof Error ? error : new Error(String(error)),
      );
    } catch {
      // Observability hooks must never kill the durable scheduler.
    }
  }

  async #cancel(
    active: ActiveExecution,
    reason: CancelNodeSessionExecution["reason"],
  ): Promise<void> {
    if (reason === "lease_lost") {
      if (active.leaseLostCancelled) return;
      active.leaseLostCancelled = true;
      active.cancelled = true;
    } else {
      if (active.cancelled) return;
      active.cancelled = true;
    }
    await this.dependencies.runtime.cancel({
      workspaceId: active.execution.workspaceId,
      sessionId: active.execution.sessionId,
      executionId: active.execution.id,
      fence: active.fence,
      reason,
    });
  }
}

function samePayloadIgnoringProcessedAt(left: readonly unknown[], right: readonly unknown[]): boolean {
  const canonical = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value === null || typeof value !== "object") return value;
    return Object.fromEntries(Object.keys(value as Record<string, unknown>)
      .filter((key) => key !== "processedAt" && (value as Record<string, unknown>)[key] !== undefined)
      .sort()
      .map((key) => [key, canonical((value as Record<string, unknown>)[key])]));
  };
  return JSON.stringify(left.map(canonical)) === JSON.stringify(right.map(canonical));
}
