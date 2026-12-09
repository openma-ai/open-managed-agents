import { describe, expect, it, vi } from "vitest";

import { SessionSandboxFenceLostError } from "@open-managed-agents/session-runtime";
import {
  SessionExecutionLostError,
  type SessionExecution,
  type SessionExecutionFence,
  type SessionExecutionStorePort,
} from "@open-managed-agents/session-runtime-contract/coordination";
import type { SessionEvent } from "@open-managed-agents/shared";

import {
  isSandboxExecutionFenceCurrent,
  type SandboxExecutionFence,
} from "../src/runtime/cloudflare-session-sandbox";
import { drainSessionDoEventQueue, type SessionDoLaneQueuePort } from "../src/runtime/session-host/lane-queue";
import { doWarmUpSessionDoSandbox, type SessionDoSandboxPort } from "../src/runtime/session-host/sandbox-lifecycle";

const makeFence = (id: string, attemptId = `attempt_${id}`): SandboxExecutionFence => ({
  executionId: `exec_${id}`,
  attemptId,
  ownerId: "do_test",
  generation: 1,
});

describe("isSandboxExecutionFenceCurrent", () => {
  it("requires both lane and tool-worker fences to be absent when captured is undefined", () => {
    const turnFence = makeFence("turn1");
    const toolFence = makeFence("tool1", "tool-request-claim:worker:tool1:1");
    expect(isSandboxExecutionFenceCurrent(undefined, {})).toBe(true);
    expect(isSandboxExecutionFenceCurrent(undefined, { fence: turnFence })).toBe(false);
    expect(isSandboxExecutionFenceCurrent(undefined, { toolWorkerFence: toolFence })).toBe(false);
  });

  it("keeps a turn fence current even while a concurrent tool worker holds toolWorkerFence", () => {
    const turnFence = makeFence("turn1");
    const toolFence = makeFence("tool1", "tool-request-claim:worker:tool1:1");
    expect(
      isSandboxExecutionFenceCurrent(turnFence, {
        fence: turnFence,
        toolWorkerFence: toolFence,
      }),
    ).toBe(true);
  });

  it("keeps a tool fence current across holderFence rotation within the same continuous drain and fails closed after drain ends", () => {
    const toolFenceA = makeFence("toolA", "tool-request-claim:worker:toolA:1");
    const toolFenceB = makeFence("toolB", "tool-request-claim:worker:toolB:1");
    const staleToolFence = makeFence("toolOld", "tool-request-claim:worker:toolOld:1");

    // Tool A finished while Tool B is still executing in the same continuous drain.
    expect(
      isSandboxExecutionFenceCurrent(toolFenceA, {
        toolWorkerFence: toolFenceB,
        isToolWorkerFenceCurrent: (candidate) => candidate.attemptId === toolFenceA.attemptId,
      }),
    ).toBe(true);

    // Once the drain empties, previously held tool fences fail closed.
    expect(
      isSandboxExecutionFenceCurrent(toolFenceA, {
        toolWorkerFence: undefined,
        isToolWorkerFenceCurrent: () => false,
      }),
    ).toBe(false);

    // A stale fence from an earlier drain is never accepted by a newer drain.
    expect(
      isSandboxExecutionFenceCurrent(staleToolFence, {
        toolWorkerFence: toolFenceB,
        isToolWorkerFenceCurrent: (candidate) => candidate.attemptId === toolFenceB.attemptId,
      }),
    ).toBe(false);
  });
});

describe("doWarmUpSessionDoSandbox fence-loss error handling", () => {
  function makeSandboxPort(prepareError: unknown) {
    const broadcasted: SessionEvent[] = [];
    const port = {
      state: { session_id: "sess_test", tenant_id: "ws_test", environment_id: "", vault_ids: [] },
      currentWarmupGen: "gen_old",
      hasWritableManagedMemoryMount: true,
      mountedMemoryFacts: [{ storeId: "ms_1" }],
      mountedSessionResources: [{ type: "memory_store" }],
      portsSandbox: {
        prepare: vi.fn(async () => {
          throw prepareError;
        }),
      },
      getRawSandbox: () => ({} as never),
      broadcastEvent: (event: SessionEvent) => {
        broadcasted.push(event);
      },
    } as unknown as SessionDoSandboxPort;
    return { port, broadcasted };
  }

  it.each([
    ["SessionSandboxFenceLostError", new SessionSandboxFenceLostError("The Session execution fence was lost while its sandbox was opened")],
    ["SessionExecutionLostError", new SessionExecutionLostError("session execution lease lost")],
    ["ExecutionFenceLostError", Object.assign(new Error("session execution fence is no longer valid"), { name: "ExecutionFenceLostError" })],
  ])("does not broadcast a canonical session.error when warmup aborts due to %s", async (_label, err) => {
    const { port, broadcasted } = makeSandboxPort(err);
    await expect(doWarmUpSessionDoSandbox(port)).rejects.toBe(err);
    expect(broadcasted).toEqual([]);
    expect(port.currentWarmupGen).toBeNull();
    expect(port.hasWritableManagedMemoryMount).toBe(false);
  });

  it("still broadcasts createSandboxWarmupFailureEvent for genuine operational warmup errors", async () => {
    const err = new Error("mount failed");
    const { port, broadcasted } = makeSandboxPort(err);
    await expect(doWarmUpSessionDoSandbox(port)).rejects.toBe(err);
    expect(broadcasted).toHaveLength(1);
    expect(broadcasted[0]).toMatchObject({
      type: "session.error",
      error: "Sandbox warmup failed: mount failed",
    });
  });
});

describe("drainSessionDoEventQueue post-run fence hygiene", () => {
  it("does not resurrect a finished attempt fence into port.executionFences during pre-settle renewNow", async () => {
    const executionFences = new Map<string, SessionExecutionFence>();
    const fenceObservedAtSettle: Array<SessionExecutionFence | undefined> = [];
    const execution: SessionExecution = {
      id: "exec_1",
      workspaceId: "ws_1",
      sessionId: "sess_1",
      laneId: "sthr_primary",
      state: "running",
      attemptCount: 1,
      generation: 1,
      events: [{ id: "evt_1", type: "user.message", content: [{ type: "text", text: "hi" }] }],
      interruptRequestedAt: null,
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    } as unknown as SessionExecution;

    let claimed = false;
    const store = {
      claim: vi.fn(async (input: { attemptId: string; ownerId: string; leaseTtlMs: number }) => {
        if (claimed) return { type: "empty" as const };
        claimed = true;
        const fence: SessionExecutionFence = {
          workspaceId: "ws_1",
          sessionId: "sess_1",
          laneId: "sthr_primary",
          executionId: execution.id,
          attemptId: input.attemptId,
          ownerId: input.ownerId,
          generation: 1,
          expiresAt: new Date(Date.now() + input.leaseTtlMs).toISOString(),
        };
        return { type: "claimed" as const, execution, fence };
      }),
      renew: vi.fn(async (input: { fence: SessionExecutionFence; leaseTtlMs: number }) => ({
        type: "renewed" as const,
        fence: { ...input.fence, expiresAt: new Date(Date.now() + input.leaseTtlMs).toISOString() },
        interruptRequestedAt: null,
      })),
      settle: vi.fn(async () => {
        // Record whether executionFences was polluted by the pre-settle renewNow().
        fenceObservedAtSettle.push(executionFences.get("sthr_primary"));
        return {
          type: "settled" as const,
          execution: { ...execution, state: "completed" as const },
        };
      }),
    } as unknown as SessionExecutionStorePort;

    const port = {
      env: {},
      state: { tenant_id: "ws_1", session_id: "sess_1" },
      draining: new Set<string>(),
      executionOwnerId: "do_owner",
      executionFences,
      executionActiveLanes: new Set<string>(),
      broadcastedMessageIds: new Set<string>(),
      activeTurnIds: new Set<string>(),
      reportedTurnErrors: new WeakSet<Error>(),
      managedProjectionChain: Promise.resolve(),
      processedClock: { nowIso: () => new Date().toISOString() },
      queue: {
        listQueue: () => [],
        findQueueRow: () => null,
        insertQueueInput: () => false,
      },
      runtimeAdapter: null,
      deriveStatus: () => "idle",
      openHistory: () => ({
        getMessages: () => [],
        getEvents: () => [],
        append: () => {},
      }),
      getExecutionStore: async () => store,
      guardHistoryForExecution: (h: unknown) => h,
      armLeaseWake: async () => {},
      multiplexAlarm: async () => {},
      getPendingToolCalls: () => [],
      consumeAcceptedInputs: async () => new Set<string>(),
      runAcceptedTurn: async () => undefined,
      publishAgentsApiArtifacts: async () => {},
      admitQueueFallback: async () => false,
      broadcastEvent: () => {},
      setState: () => {},
      getWebSockets: () => [],
    } as unknown as SessionDoLaneQueuePort;

    await drainSessionDoEventQueue(port, "sthr_primary");

    expect(store.renew).toHaveBeenCalledTimes(1);
    expect(store.settle).toHaveBeenCalledTimes(1);
    expect(fenceObservedAtSettle).toEqual([undefined]);
    expect(executionFences.size).toBe(0);
  });
});
