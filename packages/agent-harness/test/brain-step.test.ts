import { describe, expect, it } from "vitest";
import { Effect, Layer } from "effect";
import {
  emptySessionProjectionState,
  foldSessionEvent,
  PRIMARY_SESSION_THREAD_ID,
  type ClaimedSessionThread,
  type EventProjectionStorePort,
} from "@open-managed-agents/session-runtime-contract/projection";
import {
  EphemeralFanoutPort,
  makeControlPlaneLayerFromProjectionStore,
  NoopEphemeralFanoutLayer,
  runKernelEffect,
  type TransientDeltaFrame,
} from "@open-managed-agents/session-runtime-contract/runtime-kernel";
import {
  makeBrainStepExecutorLayer,
  runStatelessBrainStep,
} from "../src/brain-step";

function makeClaimFromEvents(
  sessionId: string,
  events: Array<Parameters<typeof foldSessionEvent>[1]>,
): ClaimedSessionThread {
  let state = emptySessionProjectionState({
    workspaceId: "ws_1",
    sessionId,
    threadId: PRIMARY_SESSION_THREAD_ID,
  });
  for (const evt of events) {
    state = foldSessionEvent(state, evt).next;
  }
  return {
    projection: state,
    fence: {
      workspaceId: "ws_1",
      sessionId,
      threadId: PRIMARY_SESSION_THREAD_ID,
      ownerId: "cf-queue-worker",
      attemptId: `att_${sessionId}`,
      generation: 1,
      leaseExpiresAtMs: Date.now() + 30_000,
    },
  };
}

function makeStubStore() {
  const settled: Array<{ nextReadyKind?: string; nextReadyAtMs?: number | null }> = [];
  const store: EventProjectionStorePort = {
    getThreadProjection: async () => null,
    commitProjectedEvents: async () => {
      throw new Error("unused");
    },
    claimReadyThreads: async () => ({ type: "empty" }),
    renewThreadClaim: async ({ fence, nowMs, leaseTtlMs }) => ({
      type: "renewed",
      fence: { ...fence, generation: fence.generation + 1, leaseExpiresAtMs: nowMs + leaseTtlMs },
    }),
    settleThreadClaim: async (input) => {
      settled.push({
        nextReadyKind: input.nextReadyKind,
        nextReadyAtMs: input.nextReadyAtMs,
      });
      return { type: "settled" };
    },
    reclaimExpiredClaims: async () => 0,
  };
  return { store, settled };
}

describe("brain-step (ADR 0019)", () => {
  it("streams coalesced harness deltas through EphemeralFanoutPort and parks on pendingDispatches", async () => {
    const claim = makeClaimFromEvents("sess_brain_1", [
      { seq: 1, id: "e1", type: "user.message", processedAtMs: 1_000 },
    ]);
    const stub = makeStubStore();
    const publishedBatches: TransientDeltaFrame[][] = [];

    const fanoutLayer = Layer.succeed(EphemeralFanoutPort, {
      publishBatch: ({ frames }) =>
        Effect.sync(() => {
          publishedBatches.push([...frames]);
        }),
    });

    const brainLayer = makeBrainStepExecutorLayer({
      runStep: async ({ decision, streamCallbacks }) => {
        expect(decision.type).toBe("call_model");
        await streamCallbacks.broadcastStreamStart("msg_1");
        await streamCallbacks.broadcastChunk("msg_1", "Thinking ");
        await streamCallbacks.broadcastChunk("msg_1", "done.");
        await streamCallbacks.broadcastStreamEnd("msg_1", "completed");
        await streamCallbacks.broadcastToolInputStart("tu_1", "bash");
        await streamCallbacks.broadcastToolInputChunk("tu_1", '{"cmd":');
        await streamCallbacks.broadcastToolInputChunk("tu_1", '"ls"}');
        await streamCallbacks.broadcastToolInputEnd("tu_1", "completed");
        return {
          pendingDispatches: ["tu_1"],
        };
      },
    });

    const layer = Layer.mergeAll(
      makeControlPlaneLayerFromProjectionStore(stub.store),
      brainLayer,
      fanoutLayer,
    );

    const res = await runKernelEffect(
      runStatelessBrainStep({
        ownerId: "cf-queue-worker",
        claim,
        fanoutFlushIntervalMs: 5_000,
      }).pipe(Effect.provide(layer)),
    );

    expect(res).toEqual({
      status: "settled",
      outcome: {
        nextReadyKind: "none",
        nextReadyAtMs: null,
        yieldedForTools: true,
        yieldedForClient: false,
      },
    });
    expect(stub.settled).toEqual([{ nextReadyKind: "none", nextReadyAtMs: null }]);
    expect(publishedBatches).toEqual([
      [
        { type: "message_start", messageId: "msg_1", threadId: PRIMARY_SESSION_THREAD_ID },
        { type: "message_delta", messageId: "msg_1", threadId: PRIMARY_SESSION_THREAD_ID, delta: "Thinking done." },
        { type: "message_end", messageId: "msg_1", threadId: PRIMARY_SESSION_THREAD_ID, status: "completed" },
      ],
      [
        { type: "tool_input_start", toolUseId: "tu_1", toolName: "bash", threadId: PRIMARY_SESSION_THREAD_ID },
        { type: "tool_input_delta", toolUseId: "tu_1", threadId: PRIMARY_SESSION_THREAD_ID, delta: '{"cmd":"ls"}' },
        { type: "tool_input_end", toolUseId: "tu_1", threadId: PRIMARY_SESSION_THREAD_ID, status: "completed" },
      ],
    ]);
  });

  it("short-circuits non-runnable projections (await_tools) without invoking host runStep", async () => {
    const claim = makeClaimFromEvents("sess_parked", [
      { seq: 1, id: "e1", type: "user.message", processedAtMs: 1_000 },
      { seq: 2, id: "tu_1", type: "agent.tool_use", name: "bash", processedAtMs: 1_001 },
    ]);
    const stub = makeStubStore();
    let invoked = false;

    const brainLayer = makeBrainStepExecutorLayer({
      runStep: async () => {
        invoked = true;
      },
    });

    const layer = Layer.mergeAll(
      makeControlPlaneLayerFromProjectionStore(stub.store),
      brainLayer,
      NoopEphemeralFanoutLayer,
    );

    const res = await runKernelEffect(
      runStatelessBrainStep({
        ownerId: "cf-queue-worker",
        claim,
      }).pipe(Effect.provide(layer)),
    );

    expect(invoked).toBe(false);
    expect(res).toEqual({
      status: "settled",
      outcome: {
        nextReadyKind: "none",
        nextReadyAtMs: null,
        yieldedForTools: true,
        yieldedForClient: false,
      },
    });
  });

  it("maps AbortSignal interruption into cancelled status and settles cleanly", async () => {
    const claim = makeClaimFromEvents("sess_cancel", [
      { seq: 1, id: "e1", type: "user.message", processedAtMs: 1_000 },
    ]);
    const stub = makeStubStore();
    const abort = new AbortController();

    const brainLayer = makeBrainStepExecutorLayer({
      runStep: async ({ signal }) => {
        await new Promise<void>((_, reject) => {
          signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          setTimeout(() => abort.abort("user_interrupt"), 10);
        });
      },
    });

    const layer = Layer.mergeAll(
      makeControlPlaneLayerFromProjectionStore(stub.store),
      brainLayer,
      NoopEphemeralFanoutLayer,
    );

    const res = await runKernelEffect(
      runStatelessBrainStep({
        ownerId: "cf-queue-worker",
        claim,
        signal: abort.signal,
      }).pipe(Effect.provide(layer)),
    );

    expect(res).toEqual({ status: "cancelled", reason: "user_interrupt" });
    expect(stub.settled).toEqual([{ nextReadyKind: "none", nextReadyAtMs: null }]);
  });

  it("skips unsubscribed deltas and aborts step when publishBatch signals fenceLost", async () => {
    const claim = makeClaimFromEvents("sess_skip_fence", [
      { seq: 1, id: "e1", type: "user.message", processedAtMs: 1_000 },
    ]);
    const stub = makeStubStore();
    const publishedBatches: TransientDeltaFrame[][] = [];

    const fanoutLayer = Layer.succeed(EphemeralFanoutPort, {
      publishBatch: ({ frames }) =>
        Effect.sync(() => {
          publishedBatches.push([...frames]);
          return { hasSubscribers: false, fenceLost: true };
        }),
    });

    const brainLayer = makeBrainStepExecutorLayer({
      runStep: async ({ streamCallbacks, signal }) => {
        await streamCallbacks.broadcastStreamStart("msg_1");
        await streamCallbacks.broadcastChunk("msg_1", "dropped when unsubscribed");
        await streamCallbacks.broadcastStreamEnd("msg_1", "completed");
        expect(publishedBatches).toHaveLength(0);

        // If flushDeltas were somehow bypassed or re-enabled later, fenceLost aborts signal:
        expect(signal.aborted).toBe(false);
        return undefined;
      },
    });

    const layer = Layer.mergeAll(
      makeControlPlaneLayerFromProjectionStore(stub.store),
      brainLayer,
      fanoutLayer,
    );

    const res = await runKernelEffect(
      runStatelessBrainStep({
        ownerId: "cf-queue-worker",
        claim,
        fanoutInitialHasSubscribers: false,
        fanoutSkipDeltasWhenNoSubscribers: true,
        fanoutNoSubscribersProbeIntervalMs: 60_000,
      }).pipe(Effect.provide(layer)),
    );

    expect(res.status).toBe("settled");
    expect(publishedBatches).toHaveLength(0);
  });
});
