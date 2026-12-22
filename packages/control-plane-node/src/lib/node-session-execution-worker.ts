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
  sessionExecutionEventBatches,
  sessionExecutionEvents,
  takeQueuedSteeringInputs,
} from "@open-managed-agents/session-runtime-contract/coordination";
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
  promise: Promise<void>;
  lastProgressAtMs: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Durable Node execution scheduler. Only in-flight cancellation handles live
 * in this process; admission, ordering, ownership and recovery live behind the
 * coordinator Port.
 */
export class NodeSessionExecutionWorker implements SessionEventDispatchPort {
  readonly #leaseTtlMs: number;
  readonly #heartbeatIntervalMs: number;
  readonly #progressTimeoutMs: number;
  readonly #pollIntervalMs: number;
  readonly #maxConcurrent: number;
  readonly #active = new Map<string, ActiveExecution>();
  #polling: Promise<void> | null = null;
  #pollFiber: Fiber.RuntimeFiber<void, never> | null = null;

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

  stop(): void {
    const fiber = this.#pollFiber;
    if (fiber === null) return;
    this.#pollFiber = null;
    void interruptFiber(fiber);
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
      if (admitted.type === "conflict" &&
        admitted.execution.sessionId === input.sessionId &&
        admitted.execution.laneId === batch.laneId &&
        samePayloadIgnoringProcessedAt(admitted.execution.events, batch.events)) {
        continue;
      }
      if (admitted.type === "conflict") {
        throw new Error(
          `Session Execution ${batch.id} conflicts with an existing admission`,
        );
      }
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
        promise: Promise.resolve(),
        lastProgressAtMs: this.dependencies.clock.now().getTime(),
      };
      this.#active.set(key, active);
      const fiber = runSupervised(
        this.#run(key, active).pipe(
          Effect.catchAll((error) => Effect.sync(() => {
            this.#reportError(error);
          })),
        ),
        (error) => this.#reportError(error),
      );
      active.promise = Effect.runPromise(Fiber.join(fiber)).then(
        () => undefined,
        (error: unknown) => {
          this.#reportError(error);
        },
      );
    }
  }

  /**
   * Attempt-scoped lifecycle (`Effect.scoped`): every per-attempt in-process
   * binding (`#active`, runtime/runner/budget-gate attempt entries, heartbeat
   * fiber) is acquired via `Effect.acquireRelease` so closing the scope clears
   * it deterministically on ANY exit (normal completion, throw, abort, defect,
   * or fiber interruption).
   */
  #run(key: string, active: ActiveExecution): Effect.Effect<void, unknown> {
    return Effect.scoped(
      Effect.gen(this, function* () {
        let skipImmediateRepoll = false;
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

        if (executionLost || active.leaseLost) return;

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
