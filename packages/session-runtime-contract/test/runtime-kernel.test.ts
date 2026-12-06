import { describe, expect, it } from "vitest";
import { Effect, Fiber, Layer } from "effect";
import {
  emptySessionProjectionState,
  foldSessionEvent,
  PRIMARY_SESSION_THREAD_ID,
  type ClaimedSessionThread,
  type EventProjectionStorePort,
  type SessionThreadClaimFence,
  type SessionThreadReadyKind,
} from "../src/projection";
import {
  BrainCancelledError,
  BrainStepError,
  BrainStepExecutorPort,
  coalesceTransientFrames,
  EphemeralFanoutPort,
  FanoutError,
  LeaseLostError,
  makeCoalescingFanoutHandle,
  makeControlPlaneLayerFromProjectionStore,
  makeRuntimeSlotRunner,
  NoopEphemeralFanoutLayer,
  runKernelEffect,
  type TransientDeltaFrame,
} from "../src/runtime-kernel";

function makeReadyClaim(
  sessionId: string,
  opts: { readyKind?: SessionThreadReadyKind; generation?: number; attemptId?: string } = {},
): ClaimedSessionThread {
  const base = emptySessionProjectionState({
    workspaceId: "ws_1",
    sessionId,
    threadId: PRIMARY_SESSION_THREAD_ID,
  });
  const folded = foldSessionEvent(base, {
    seq: 1,
    id: `evt_${sessionId}_1`,
    type: "user.message",
    processedAtMs: 1_000,
  });
  const projection = {
    ...folded.next,
    thread: {
      ...folded.next.thread,
      readyKind: opts.readyKind ?? "model",
      readyAtMs: 1_000,
    },
  };
  return {
    projection,
    fence: {
      workspaceId: "ws_1",
      sessionId,
      threadId: PRIMARY_SESSION_THREAD_ID,
      ownerId: "worker_1",
      attemptId: opts.attemptId ?? `att_${sessionId}`,
      generation: opts.generation ?? 1,
      leaseExpiresAtMs: 31_000,
    },
  };
}

function makeFakeProjectionStore(claimsQueue: ClaimedSessionThread[]) {
  const renewed: SessionThreadClaimFence[] = [];
  const settled: Array<{
    fence: SessionThreadClaimFence;
    nextReadyKind?: SessionThreadReadyKind;
    nextReadyAtMs?: number | null;
  }> = [];
  let failRenewAfter = Number.POSITIVE_INFINITY;
  let renewCalls = 0;

  const store: EventProjectionStorePort = {
    getThreadProjection: async () => null,
    commitProjectedEvents: async () => {
      throw new Error("not used");
    },
    claimReadyThreads: async ({ limit }) => {
      const taken = claimsQueue.splice(0, limit);
      return taken.length === 0 ? { type: "empty" } : { type: "claimed", claims: taken };
    },
    renewThreadClaim: async ({ fence, nowMs, leaseTtlMs }) => {
      renewCalls += 1;
      if (renewCalls > failRenewAfter) {
        return { type: "lost" };
      }
      const next: SessionThreadClaimFence = {
        ...fence,
        generation: fence.generation + 1,
        leaseExpiresAtMs: nowMs + leaseTtlMs,
      };
      renewed.push(next);
      return { type: "renewed", fence: next };
    },
    settleThreadClaim: async (input) => {
      settled.push(input);
      return { type: "settled" };
    },
    reclaimExpiredClaims: async () => 0,
  };

  return {
    store,
    renewed,
    settled,
    setFailRenewAfter(n: number) {
      failRenewAfter = n;
    },
  };
}

describe("runtime-kernel (ADR 0019)", () => {
  it("coalesces consecutive matching delta frames while preserving lifecycle boundaries", () => {
    const frames: TransientDeltaFrame[] = [
      { type: "message_start", messageId: "m1", threadId: "t1" },
      { type: "message_delta", messageId: "m1", threadId: "t1", delta: "Hel" },
      { type: "message_delta", messageId: "m1", threadId: "t1", delta: "lo " },
      { type: "message_delta", messageId: "m1", threadId: "t1", delta: "world" },
      { type: "thinking_delta", thinkingId: "th1", threadId: "t1", delta: "a" },
      { type: "thinking_delta", thinkingId: "th1", threadId: "t1", delta: "b" },
      { type: "tool_input_delta", toolUseId: "tu1", threadId: "t1", delta: '{"k":' },
      { type: "tool_input_delta", toolUseId: "tu1", threadId: "t1", delta: '1}' },
      { type: "message_end", messageId: "m1", threadId: "t1", status: "completed" },
    ];

    expect(coalesceTransientFrames(frames)).toEqual([
      { type: "message_start", messageId: "m1", threadId: "t1" },
      { type: "message_delta", messageId: "m1", threadId: "t1", delta: "Hello world" },
      { type: "thinking_delta", thinkingId: "th1", threadId: "t1", delta: "ab" },
      { type: "tool_input_delta", toolUseId: "tu1", threadId: "t1", delta: '{"k":1}' },
      { type: "message_end", messageId: "m1", threadId: "t1", status: "completed" },
    ]);
  });

  it("flushes coalesced deltas immediately on boundary end frames and drains on scope close", async () => {
    const batches: TransientDeltaFrame[][] = [];
    const fanoutLayer = Layer.succeed(EphemeralFanoutPort, {
      publishBatch: ({ frames }) =>
        Effect.sync(() => {
          batches.push([...frames]);
        }),
    });

    await runKernelEffect(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* makeCoalescingFanoutHandle({
            workspaceId: "ws_1",
            sessionId: "sess_1",
            flushIntervalMs: 5_000,
          });
          yield* handle.emit({ type: "message_start", messageId: "m1", threadId: "t1" });
          yield* handle.emit({ type: "message_delta", messageId: "m1", threadId: "t1", delta: "foo" });
          yield* handle.emit({ type: "message_delta", messageId: "m1", threadId: "t1", delta: "bar" });
          // Not flushed yet (5s interval).
          expect(batches).toHaveLength(0);

          // Boundary end frame triggers immediate coalesced flush in strict FIFO order.
          yield* handle.emit({ type: "message_end", messageId: "m1", threadId: "t1", status: "completed" });
          expect(batches).toHaveLength(1);
          expect(batches[0]).toEqual([
            { type: "message_start", messageId: "m1", threadId: "t1" },
            { type: "message_delta", messageId: "m1", threadId: "t1", delta: "foobar" },
            { type: "message_end", messageId: "m1", threadId: "t1", status: "completed" },
          ]);

          // Emit another delta without end — must drain on Scope exit.
          yield* handle.emit({ type: "thinking_delta", thinkingId: "th1", threadId: "t1", delta: "tail" });
          expect(batches).toHaveLength(1);
        }),
      ).pipe(Effect.provide(fanoutLayer)),
    );

    expect(batches).toHaveLength(2);
    expect(batches[1]).toEqual([
      { type: "thinking_delta", thinkingId: "th1", threadId: "t1", delta: "tail" },
    ]);
  });

  it("enforces strict maxSlots backpressure via Semaphore in drainOnce", async () => {
    const fake = makeFakeProjectionStore([
      makeReadyClaim("sess_1"),
      makeReadyClaim("sess_2"),
      makeReadyClaim("sess_3"),
      makeReadyClaim("sess_4"),
    ]);

    let inFlight = 0;
    let peakInFlight = 0;
    const executed: string[] = [];

    const brainLayer = Layer.succeed(BrainStepExecutorPort, {
      executeStep: ({ claim }) =>
        Effect.promise(async () => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          executed.push(claim.fence.sessionId);
          await new Promise((r) => setTimeout(r, 25));
          inFlight -= 1;
          return { nextReadyKind: "none" as const, nextReadyAtMs: null };
        }),
    });

    const layer = Layer.mergeAll(
      makeControlPlaneLayerFromProjectionStore(fake.store),
      brainLayer,
      NoopEphemeralFanoutLayer,
    );

    const result = await runKernelEffect(
      Effect.gen(function* () {
        const runner = yield* makeRuntimeSlotRunner({
          ownerId: "worker_1",
          maxSlots: 2,
          leaseTtlMs: 30_000,
        });
        const pass1 = yield* runner.drainOnce();
        const pass2 = yield* runner.drainOnce();
        const pass3 = yield* runner.drainOnce();
        const metrics = yield* runner.getMetrics;
        return { pass1, pass2, pass3, metrics };
      }).pipe(Effect.provide(layer)),
    );

    expect(peakInFlight).toBe(2);
    expect(result.pass1).toEqual({ claimed: 2, hasMoreHint: true });
    expect(result.pass2).toEqual({ claimed: 2, hasMoreHint: true });
    expect(result.pass3).toEqual({ claimed: 0, hasMoreHint: false });
    expect(executed).toEqual(["sess_1", "sess_2", "sess_3", "sess_4"]);
    expect(fake.settled).toHaveLength(4);
    expect(result.metrics.completedTotal).toBe(4);
    expect(result.metrics.inFlight).toBe(0);
  });

  it("aborts step execution immediately on LeaseLostError and skips settle", async () => {
    const claim = makeReadyClaim("sess_lost");
    const fake = makeFakeProjectionStore([]);
    // First heartbeat succeeds (gen -> 2), second heartbeat returns lost.
    fake.setFailRenewAfter(1);

    let sawAbort = false;
    let observedReason: unknown;

    const brainLayer = Layer.succeed(BrainStepExecutorPort, {
      executeStep: ({ signal }) =>
        Effect.async((resume) => {
          const onAbort = () => {
            sawAbort = true;
            observedReason = signal.reason;
            resume(
              Effect.fail(
                new BrainCancelledError({
                  workspaceId: "ws_1",
                  sessionId: "sess_lost",
                  threadId: PRIMARY_SESSION_THREAD_ID,
                  reason: String(signal.reason),
                }),
              ),
            );
          };
          signal.addEventListener("abort", onAbort, { once: true });
          return Effect.sync(() => signal.removeEventListener("abort", onAbort));
        }),
    });

    const layer = Layer.mergeAll(
      makeControlPlaneLayerFromProjectionStore(fake.store),
      brainLayer,
      NoopEphemeralFanoutLayer,
    );

    const outcome = await runKernelEffect(
      Effect.gen(function* () {
        const runner = yield* makeRuntimeSlotRunner({
          ownerId: "worker_1",
          maxSlots: 1,
          // leaseTtlMs=300 => heartbeatIntervalMs=100ms
          leaseTtlMs: 300,
        });
        const res = yield* runner.executeClaim(claim);
        const metrics = yield* runner.getMetrics;
        return { res, metrics };
      }).pipe(Effect.provide(layer)),
    );

    expect(sawAbort).toBe(true);
    expect(observedReason).toBe("lease_lost");
    expect(outcome.res.status).toBe("lease_lost");
    expect(outcome.metrics.leaseLostTotal).toBe(1);
    expect(fake.renewed).toHaveLength(1);
    expect(fake.renewed[0]?.generation).toBe(2);
    // Must NOT settle a claim whose lease was already lost!
    expect(fake.settled).toHaveLength(0);
  });

  it("wakes continuous runLoop immediately via Queue.sliding(1) and drains cleanly on abort", async () => {
    const queue: ClaimedSessionThread[] = [];
    const fake = makeFakeProjectionStore(queue);
    const seen: string[] = [];

    const brainLayer = Layer.succeed(BrainStepExecutorPort, {
      executeStep: ({ claim }) =>
        Effect.sync(() => {
          seen.push(claim.fence.sessionId);
          return { nextReadyKind: "none" as const, nextReadyAtMs: null };
        }),
    });

    const layer = Layer.mergeAll(
      makeControlPlaneLayerFromProjectionStore(fake.store),
      brainLayer,
      NoopEphemeralFanoutLayer,
    );

    await runKernelEffect(
      Effect.gen(function* () {
        const runner = yield* makeRuntimeSlotRunner({
          ownerId: "worker_1",
          maxSlots: 2,
          pollIntervalMs: 5_000,
          maxPollIntervalMs: 10_000,
        });
        const abort = new AbortController();
        const loopFiber = yield* Effect.fork(runner.runLoop(abort.signal));

        // Let the loop settle into waiting on wakeQueue / 5s timer.
        yield* Effect.sleep("25 millis");
        queue.push(makeReadyClaim("sess_woke"));
        yield* runner.wake;

        // Should wake within a few ms instead of waiting 5 seconds.
        yield* Effect.sleep("40 millis");
        abort.abort("shutdown");
        yield* Fiber.join(loopFiber);
      }).pipe(Effect.provide(layer)),
    );

    expect(seen).toEqual(["sess_woke"]);
  });

  it("unwraps typed tagged errors cleanly in runKernelEffect without leaking FiberFailure", async () => {
    const err = new FanoutError({
      workspaceId: "ws_1",
      sessionId: "sess_err",
      cause: new Error("socket closed"),
    });
    await expect(runKernelEffect(Effect.fail(err))).rejects.toBe(err);

    const stepErr = new BrainStepError({
      workspaceId: "ws_1",
      sessionId: "sess_err",
      threadId: "t1",
      reason: "provider_500",
      retryable: true,
    });
    await expect(runKernelEffect(Effect.fail(stepErr))).rejects.toBe(stepErr);

    const leaseErr = new LeaseLostError({
      workspaceId: "ws_1",
      sessionId: "sess_err",
      threadId: "t1",
      attemptId: "att_1",
      generation: 3,
    });
    await expect(runKernelEffect(Effect.fail(leaseErr))).rejects.toBe(leaseErr);
  });

  it("supports adaptive thinking vs message flush windows and silent intervals", async () => {
    const batches: TransientDeltaFrame[][] = [];
    let fakeNow = 1_000;
    const fanoutLayer = Layer.succeed(EphemeralFanoutPort, {
      publishBatch: ({ frames }) =>
        Effect.sync(() => {
          batches.push([...frames]);
        }),
    });

    await runKernelEffect(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* makeCoalescingFanoutHandle({
            workspaceId: "ws_1",
            sessionId: "sess_adaptive",
            messageFlushIntervalMs: 40,
            thinkingFlushIntervalMs: 140,
            nowMs: () => fakeNow,
          });

          // Silent start: 50ms passes with empty buffer -> 0 RPCs.
          yield* Effect.sleep("50 millis");
          expect(batches).toHaveLength(0);

          // Thinking chunks wait for thinkingFlushIntervalMs (140ms).
          yield* handle.emit({ type: "thinking_start", thinkingId: "th_1", threadId: "t1" });
          yield* handle.emit({ type: "thinking_delta", thinkingId: "th_1", threadId: "t1", delta: "step 1 " });
          fakeNow += 60;
          yield* Effect.sleep("50 millis");
          expect(batches).toHaveLength(0);

          fakeNow += 90; // 150ms elapsed >= 140ms
          yield* handle.emit({ type: "thinking_delta", thinkingId: "th_1", threadId: "t1", delta: "step 2" });
          yield* Effect.sleep("40 millis");
          expect(batches).toHaveLength(1);
          expect(batches[0]).toEqual([
            { type: "thinking_start", thinkingId: "th_1", threadId: "t1" },
            { type: "thinking_delta", thinkingId: "th_1", threadId: "t1", delta: "step 1 step 2" },
          ]);

          // Output message deltas flush on faster messageFlushIntervalMs (40ms).
          yield* handle.emit({ type: "message_start", messageId: "m_1", threadId: "t1" });
          yield* handle.emit({ type: "message_delta", messageId: "m_1", threadId: "t1", delta: "hi" });
          fakeNow += 45;
          yield* Effect.sleep("40 millis");
          expect(batches).toHaveLength(2);
          expect(batches[1]).toEqual([
            { type: "message_start", messageId: "m_1", threadId: "t1" },
            { type: "message_delta", messageId: "m_1", threadId: "t1", delta: "hi" },
          ]);
        }),
      ).pipe(Effect.provide(fanoutLayer)),
    );
  });

  it("skips deltas when unsubscribed, resumes via probe when subscribed, and fires onFenceLost", async () => {
    const batches: TransientDeltaFrame[][] = [];
    let fakeNow = 10_000;
    let nextResponse: { hasSubscribers?: boolean; fenceLost?: boolean } = { hasSubscribers: true };
    let fenceLostCalls = 0;

    const fanoutLayer = Layer.succeed(EphemeralFanoutPort, {
      publishBatch: ({ frames }) =>
        Effect.sync(() => {
          batches.push([...frames]);
          return nextResponse;
        }),
    });

    await runKernelEffect(
      Effect.scoped(
        Effect.gen(function* () {
          const handle = yield* makeCoalescingFanoutHandle({
            workspaceId: "ws_1",
            sessionId: "sess_skip",
            flushIntervalMs: 5_000,
            initialHasSubscribers: false,
            skipDeltasWhenNoSubscribers: true,
            noSubscribersProbeIntervalMs: 1_000,
            nowMs: () => fakeNow,
            onFenceLost: () => {
              fenceLostCalls += 1;
            },
          });

          // Before probe interval (1_000ms), all transient deltas are skipped with 0 RPCs.
          yield* handle.emit({ type: "message_start", messageId: "m1", threadId: "t1" });
          yield* handle.emit({ type: "message_delta", messageId: "m1", threadId: "t1", delta: "skip-1" });
          fakeNow += 500;
          yield* handle.emit({ type: "message_delta", messageId: "m1", threadId: "t1", delta: "skip-2" });
          expect(batches).toHaveLength(0);
          expect(yield* handle.hasSubscribers).toBe(false);

          // At t = 11_000ms (1_000ms elapsed), one probe fires and discovers subscriber joined.
          fakeNow += 500;
          nextResponse = { hasSubscribers: true };
          yield* handle.emit({ type: "message_delta", messageId: "m1", threadId: "t1", delta: "probe-hit" });
          expect(batches).toHaveLength(1);
          expect(yield* handle.hasSubscribers).toBe(true);

          // Next boundary flushes normally and learns subscriber left again.
          nextResponse = { hasSubscribers: false };
          yield* handle.emit({ type: "message_delta", messageId: "m1", threadId: "t1", delta: "live" });
          yield* handle.emit({ type: "message_end", messageId: "m1", threadId: "t1", status: "completed" });
          expect(batches).toHaveLength(2);
          expect(yield* handle.hasSubscribers).toBe(false);

          // Explicit setHasSubscribers(true) re-enables immediately, and fenceLost triggers callback.
          yield* handle.setHasSubscribers(true);
          nextResponse = { hasSubscribers: false, fenceLost: true };
          yield* handle.emit({ type: "message_end", messageId: "m2", threadId: "t1", status: "aborted" });
          expect(fenceLostCalls).toBe(1);
        }),
      ).pipe(Effect.provide(fanoutLayer)),
    );
  });
});
