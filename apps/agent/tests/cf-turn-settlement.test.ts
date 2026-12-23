import { afterEach, describe, expect, it, vi } from "vitest";
import type { HarnessInterface, HistoryStore, SandboxExecutor } from "@open-managed-agents/agent-harness";
import type { SessionEvent, UserMessageEvent } from "@open-managed-agents/shared";
import {
  SessionExecutionLostError,
  type SessionExecutionFence,
} from "@open-managed-agents/session-runtime-contract/coordination";

const harnessMocks = vi.hoisted(() => ({
  disposeCalls: 0,
  disposeImpl: null as null | (() => Promise<void>),
}));

vi.mock("../../../packages/agent-harness/src/index.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@open-managed-agents/agent-harness")>();
  return {
    ...actual,
    disposeTools: async (tools: Record<string, unknown>) => {
      harnessMocks.disposeCalls += 1;
      if (harnessMocks.disposeImpl) {
        await harnessMocks.disposeImpl();
        return;
      }
      await actual.disposeTools(tools);
    },
  };
});

import {
  processSessionDoUserMessage,
  type SessionDoTurnExecutorPort,
} from "../src/runtime/session-host/turn-executor";

function executionFenceLostError(message = "execution fence lost"): Error {
  const err = new Error(message);
  err.name = "ExecutionFenceLostError";
  return err;
}

function createTurnExecutorHarness(options: {
  harnessRun?: HarnessInterface["run"];
  syncMemory?: (fence?: SessionExecutionFence) => Promise<void>;
  onHistoryAppend?: (event: SessionEvent) => void;
  endExecution?: () => Promise<void>;
} = {}) {
  const events: SessionEvent[] = [];
  const broadcasted: SessionEvent[] = [];
  let syncCalls = 0;
  let endExecutionCalls = 0;

  const fence: SessionExecutionFence = {
    workspaceId: "ws_test",
    sessionId: "sess_test",
    executionId: "exec_1",
    attemptId: "att_1",
    ownerId: "owner_1",
    generation: 1,
    expiresAt: "2099-01-01T00:00:00.000Z",
    settlement: "completed",
  };

  const history: HistoryStore = {
    append(event: SessionEvent) {
      options.onHistoryAppend?.(event);
      events.push(event);
    },
    getEvents() {
      return [...events];
    },
  };

  const sandbox: SandboxExecutor = {
    exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    readFile: async () => "",
    writeFile: async () => undefined,
    listFiles: async () => [],
  };

  const harness: HarnessInterface = {
    run: options.harnessRun ?? (async (ctx) => {
      ctx.runtime.broadcast({
        type: "agent.message",
        content: [{ type: "text", text: "done" }],
      } as SessionEvent);
    }),
  };

  const state = {
    session_id: "sess_test",
    tenant_id: "ws_test",
    agent_id: "agent_1",
    environment_id: undefined,
    session_init_done: true,
    vault_ids: [],
    status: "running" as const,
  };

  const port = {
    env: { LLM_LOGS_DISABLED: "1" },
    sql: {} as SqlStorage,
    state,
    processedClock: {
      nowMs: () => 1_000,
      nowIso: () => "2026-01-01T00:00:00.000Z",
    },
    projectionIndex: undefined,
    portsSandbox: {
      endExecution: async () => {
        endExecutionCalls += 1;
        await options.endExecution?.();
      },
    },
    primaryHarness: {
      resolve: async () => harness,
    },
    mountedMemoryFacts: [],
    mountedSessionResources: [],
    executionFences: new Map([["sthr_primary", fence]]),
    threadAbortControllers: new Map(),
    interruptIdleOwned: new Set(),
    turnSettled: new Map(),
    reportedTurnErrors: new WeakSet<Error>(),
    usageMeter: { creditModelSpan: () => false } as never,
    activeBudgetGate: null,
    managedProjectionChain: Promise.resolve(),
    setState(next: typeof state) {
      Object.assign(state, next);
    },
    ensureProjectionIndex() {
      throw new Error("unexpected ensureProjectionIndex");
    },
    openHistory: () => history as never,
    guardHistoryForExecution: (h: HistoryStore) => h,
    bindSandboxToExecution: (s: SandboxExecutor) => s,
    isExecutionFenceCurrent: () => true,
    getOrCreateSandbox: async () => sandbox,
    warmUpSandbox: async () => undefined,
    getAgentConfig: async () => ({
      id: "agent_1",
      version: 1,
      name: "Test Agent",
      model: "claude-sonnet-4-6",
      system: "You are a test agent.",
      tools: [],
      harness: "default",
    }),
    getThreadAgentConfig: async () => ({
      id: "agent_1",
      version: 1,
      name: "Test Agent",
      model: "claude-sonnet-4-6",
      system: "You are a test agent.",
      tools: [],
      harness: "default",
    }),
    getEnvConfig: async () => null,
    agentModelHandle: () => "claude-sonnet-4-6",
    resolveModelCardCredentials: async () => ({
      model: "claude-sonnet-4-6",
      apiKey: "test-key",
      provider: "anthropic",
    }),
    resolveAuxModel: async () => null,
    resolveBudgetGate: async () => null,
    codemodeRuntime: () => undefined,
    getBrowserHarness: () => null,
    toolDispatcher: () => undefined,
    buildStreamRuntimeMethods: () => ({
      broadcastStreamStart: async () => undefined,
      broadcastChunk: async () => undefined,
      broadcastStreamEnd: async () => undefined,
    }),
    buildFileFetcher: () => undefined,
    persistAndBroadcastEvent: (event: SessionEvent) => {
      history.append(event);
      broadcasted.push(event);
    },
    broadcastEvent: (event: SessionEvent) => {
      broadcasted.push(event);
    },
    broadcastEventIgnoringExecutionFence: (event: SessionEvent) => {
      broadcasted.push(event);
    },
    fanOutToHooks: () => undefined,
    publishSessionUsage: () => undefined,
    scheduleWakeup: async () => ({ id: "wake_1", kind: "one_shot" as const }),
    cancelWakeup: async () => ({ cancelled: true }),
    listWakeups: () => [],
    runSubAgent: async () => "",
    watchBackgroundTask: () => undefined,
    takeSteeringInputs: async () => [],
    synchronizeManagedMemoryStores: async (execFence?: SessionExecutionFence) => {
      syncCalls += 1;
      await options.syncMemory?.(execFence);
    },
    getPendingToolCalls: () => [],
    markParkedWorkerCalls: () => undefined,
    reconcilePendingCalls: () => undefined,
    unparkCall: () => undefined,
    lookupToolUseCall: () => null,
    getActiveOutcome: () => null,
    dismissActiveOutcome: () => undefined,
    cacheOutcomeRubricContent: () => undefined,
    getOutcomeEvaluations: () => [],
    armLeaseWake: async () => undefined,
    terminate: () => undefined,
    describeError: (err: unknown) => (err instanceof Error ? err.message : String(err)),
    processUserMessage: async () => undefined,
  } as unknown as SessionDoTurnExecutorPort;

  const userMessage: UserMessageEvent = {
    type: "user.message",
    content: [{ type: "text", text: "hello" }],
  };

  return {
    port,
    fence,
    userMessage,
    events,
    broadcasted,
    getSyncCalls: () => syncCalls,
    getEndExecutionCalls: () => endExecutionCalls,
  };
}

afterEach(() => {
  harnessMocks.disposeCalls = 0;
  harnessMocks.disposeImpl = null;
});

describe("Cloudflare DO turn settlement (cf_turn_settlement_v1 runtime integration)", () => {
  it("records non-lease memory sync failure without rescue retry, suppresses endExecution, emits warning and one idle", async () => {
    const h = createTurnExecutorHarness({
      syncMemory: async () => {
        throw new Error("r2 memory publication failed");
      },
    });

    await processSessionDoUserMessage(h.port, h.userMessage, true, undefined, h.fence);

    expect(h.getSyncCalls()).toBe(1);
    expect(h.getEndExecutionCalls()).toBe(0);
    expect(harnessMocks.disposeCalls).toBe(1);
    expect(h.events.filter((e) => e.type === "session.error")).toEqual([]);
    expect(h.events.filter((e) => e.type === "session.warning")).toEqual([
      expect.objectContaining({
        type: "session.warning",
        source: "sandbox.persistence",
        message: expect.stringContaining("r2 memory publication failed"),
      }),
    ]);
    expect(h.events.filter((e) => e.type === "session.status_idle")).toEqual([
      { type: "session.status_idle", stop_reason: { type: "end_turn" } },
    ]);
  });

  it.each([
    ["ExecutionFenceLostError in syncMemory", () => executionFenceLostError("sync fence lost")],
    ["SessionExecutionLostError in syncMemory", () => new SessionExecutionLostError("process_exited")],
  ])("transitions to LeaseLost on %s, suppresses rescue sync, catch-all idle, and endExecution while disposing tools once", async (_label, makeErr) => {
    const h = createTurnExecutorHarness({
      syncMemory: async () => {
        throw makeErr();
      },
    });

    await expect(
      processSessionDoUserMessage(h.port, h.userMessage, true, undefined, h.fence),
    ).rejects.toThrow(/fence lost|process_exited/i);

    expect(h.getSyncCalls()).toBe(1);
    expect(h.getEndExecutionCalls()).toBe(0);
    expect(harnessMocks.disposeCalls).toBe(1);
    expect(h.events.filter((e) => e.type === "session.status_idle")).toEqual([]);
    expect(h.events.filter((e) => e.type === "session.error")).toEqual([]);
  });

  it("transitions to LeaseLost when appending the memory sync warning loses the execution fence", async () => {
    const h = createTurnExecutorHarness({
      syncMemory: async () => {
        throw new Error("transient storage failure");
      },
      onHistoryAppend: (event) => {
        if (event.type === "session.warning") {
          throw executionFenceLostError("warning append lost fence");
        }
      },
    });

    await expect(
      processSessionDoUserMessage(h.port, h.userMessage, true, undefined, h.fence),
    ).rejects.toThrow("warning append lost fence");

    expect(h.getSyncCalls()).toBe(1);
    expect(h.getEndExecutionCalls()).toBe(0);
    expect(harnessMocks.disposeCalls).toBe(1);
    expect(h.events.filter((e) => e.type === "session.status_idle")).toEqual([]);
  });

  it("transitions to LeaseLost when appending settled idle loses the execution fence and suppresses catch-all idle and endExecution", async () => {
    const h = createTurnExecutorHarness({
      onHistoryAppend: (event) => {
        if (event.type === "session.status_idle") {
          throw executionFenceLostError("idle append lost fence");
        }
      },
    });

    await expect(
      processSessionDoUserMessage(h.port, h.userMessage, true, undefined, h.fence),
    ).rejects.toThrow("idle append lost fence");

    expect(h.getSyncCalls()).toBe(1);
    expect(h.getEndExecutionCalls()).toBe(0);
    expect(harnessMocks.disposeCalls).toBe(1);
    expect(h.events.filter((e) => e.type === "session.status_idle")).toEqual([]);
  });

  it("disposes tools exactly once and emits exactly one settled idle on normal completion, tool disposal failure, and tool disposal fence loss", async () => {
    // 1. Normal completion
    const normal = createTurnExecutorHarness();
    await processSessionDoUserMessage(normal.port, normal.userMessage, true, undefined, normal.fence);
    expect(harnessMocks.disposeCalls).toBe(1);
    expect(normal.getSyncCalls()).toBe(1);
    expect(normal.getEndExecutionCalls()).toBe(1);
    expect(normal.events.filter((e) => e.type === "session.status_idle")).toEqual([
      { type: "session.status_idle", stop_reason: { type: "end_turn" } },
    ]);

    // 2. Non-lease error during tool disposal escalates to Failed, emits one error + one retries_exhausted idle, skips endExecution
    harnessMocks.disposeCalls = 0;
    harnessMocks.disposeImpl = async () => {
      throw new Error("mcp client close boom");
    };
    const disposeFail = createTurnExecutorHarness();
    await expect(
      processSessionDoUserMessage(disposeFail.port, disposeFail.userMessage, true, undefined, disposeFail.fence),
    ).rejects.toMatchObject({
      message: "mcp client close boom",
      holdQueuedOnLane: true,
    });
    expect(harnessMocks.disposeCalls).toBe(1);
    expect(disposeFail.getSyncCalls()).toBe(1);
    expect(disposeFail.getEndExecutionCalls()).toBe(0);
    expect(disposeFail.events.filter((e) => e.type === "session.error")).toHaveLength(1);
    expect(disposeFail.events.filter((e) => e.type === "session.status_idle")).toEqual([
      { type: "session.status_idle", stop_reason: { type: "retries_exhausted" } },
    ]);

    // 3. Fence loss during tool disposal transitions to LeaseLost with zero error/idle/endExecution
    harnessMocks.disposeCalls = 0;
    harnessMocks.disposeImpl = async () => {
      throw executionFenceLostError("dispose lost fence");
    };
    const disposeLost = createTurnExecutorHarness();
    await expect(
      processSessionDoUserMessage(disposeLost.port, disposeLost.userMessage, true, undefined, disposeLost.fence),
    ).rejects.toThrow("dispose lost fence");
    expect(harnessMocks.disposeCalls).toBe(1);
    expect(disposeLost.getSyncCalls()).toBe(1);
    expect(disposeLost.getEndExecutionCalls()).toBe(0);
    expect(disposeLost.events.filter((e) => e.type === "session.error")).toEqual([]);
    expect(disposeLost.events.filter((e) => e.type === "session.status_idle")).toEqual([]);
  });

  it("suppresses memory sync, catch-all idle, and endExecution for ParkedWorker and Terminated while disposing tools once", async () => {
    // 1. ParkedWorker (pendingDispatches.length > 0)
    const parked = createTurnExecutorHarness({
      harnessRun: async (ctx) => {
        ctx.runtime.pendingDispatches?.push("call_worker_1");
      },
    });
    await processSessionDoUserMessage(parked.port, parked.userMessage, true, undefined, parked.fence);
    expect(harnessMocks.disposeCalls).toBe(1);
    expect(parked.getSyncCalls()).toBe(0);
    expect(parked.getEndExecutionCalls()).toBe(0);
    expect(parked.events.filter((e) => e.type === "session.status_idle")).toEqual([]);

    // 2. Terminated (auth failure -> terminal session error -> port.terminate)
    harnessMocks.disposeCalls = 0;
    const terminatedReasons: string[] = [];
    const terminated = createTurnExecutorHarness({
      harnessRun: async () => {
        throw new Error("401 unauthorized");
      },
    });
    terminated.port.terminate = (reason: string) => {
      terminatedReasons.push(reason);
    };
    await processSessionDoUserMessage(terminated.port, terminated.userMessage, true, undefined, terminated.fence);
    expect(terminatedReasons).toHaveLength(1);
    expect(harnessMocks.disposeCalls).toBe(1);
    expect(terminated.getSyncCalls()).toBe(0);
    expect(terminated.getEndExecutionCalls()).toBe(0);
    expect(terminated.events.filter((e) => e.type === "session.status_idle")).toEqual([]);
    expect(terminated.events.filter((e) => e.type === "session.error")).toHaveLength(1);
  });
});
