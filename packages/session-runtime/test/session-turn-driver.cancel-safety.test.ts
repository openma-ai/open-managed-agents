import { describe, expect, it } from "vitest";
import {
  checkSessionTurnInvariants,
  type SessionTurnState,
} from "@open-managed-agents/session-runtime-contract/session-turn";
import { SessionExecutionLostError } from "@open-managed-agents/session-runtime-contract/coordination";
import {
  runSessionTurn,
  type SessionTurnDriverPorts,
  type SessionTurnDriverResult,
  type TurnModelResult,
  type TurnOutcomeEvaluationResult,
  type TurnPreflightResult,
} from "../src/session-turn-driver";

interface RecordedTraceStep {
  readonly index: number;
  readonly port: string;
  readonly detail: string;
  readonly pendingPersistAtEntry: boolean;
  readonly phaseAtEntry: SessionTurnState["phase"];
}

function assertCausalPersistOrder(trace: readonly RecordedTraceStep[]): void {
  for (const entry of trace) {
    if (entry.port !== "persistEvents" && entry.pendingPersistAtEntry) {
      throw new Error(
        `Persist-Before-Effect violation (INV-S4): ${entry.port}(${entry.detail}) fired at step ${entry.index} while pendingPersist=true`,
      );
    }
  }
}

function assertZeroCallsAfterCutoff(trace: readonly RecordedTraceStep[], cutoffIndex: number): void {
  const stray = trace.slice(cutoffIndex + 1);
  if (stray.length > 0) {
    throw new Error(
      `Lease-loss fence violation (INV-S4): ${stray.map((s) => `${s.port}(${s.detail})`).join(", ")} ran after step ${cutoffIndex}`,
    );
  }
}

interface ScenarioConfig {
  readonly injectStep?: number;
  readonly injectMode?: "abort_lease" | "throw_lease" | "abort_interrupt" | "throw_abort";
  readonly controller: AbortController;
  readonly isLeaseLost?: (error?: unknown) => boolean;
  readonly failPersistReason?: string;
}

function createScenarioPorts(cfg: ScenarioConfig): {
  ports: SessionTurnDriverPorts;
  trace: RecordedTraceStep[];
} {
  const trace: RecordedTraceStep[] = [];
  let modelCallCount = 0;
  let evalCallCount = 0;
  let revisionPrepDone = false;

  const recordAndMaybeInject = async (
    port: string,
    detail: string,
    state: SessionTurnState,
  ): Promise<void> => {
    const idx = trace.length;
    trace.push({
      index: idx,
      port,
      detail,
      pendingPersistAtEntry: state.pendingPersist,
      phaseAtEntry: state.phase,
    });
    if (cfg.injectStep === idx) {
      await Promise.resolve();
      if (cfg.injectMode === "abort_lease") {
        cfg.controller.abort("lease_lost");
      } else if (cfg.injectMode === "throw_lease") {
        throw new SessionExecutionLostError("fenced_mid_await");
      } else if (cfg.injectMode === "abort_interrupt") {
        cfg.controller.abort("user_interrupt");
      } else if (cfg.injectMode === "throw_abort") {
        cfg.controller.abort("user_interrupt");
        const err = new Error("Aborted");
        err.name = "AbortError";
        throw err;
      }
    }
  };

  const ports: SessionTurnDriverPorts = {
    fenceGeneration: 1,
    signal: cfg.controller.signal,
    isLeaseLost:
      cfg.isLeaseLost
      ?? ((err) =>
        err instanceof SessionExecutionLostError
        || cfg.controller.signal.reason === "lease_lost"),
    outcome: { active: true, initialIteration: 0, maxIterations: 3 },

    persistEvents: async (effect, ctx) => {
      await recordAndMaybeInject("persistEvents", effect.reason, ctx.state);
      if (cfg.failPersistReason === effect.reason) {
        throw new Error(`simulated persist failure (${effect.reason})`);
      }
    },

    runPreflight: async (_effect, ctx): Promise<TurnPreflightResult> => {
      await recordAndMaybeInject("runPreflight", "ready", ctx.state);
      return { outcome: "ready" };
    },

    callModel: async (_effect, ctx): Promise<TurnModelResult> => {
      modelCallCount += 1;
      const callIdx = modelCallCount;
      await recordAndMaybeInject("callModel", `attempt_${callIdx}`, ctx.state);
      if (callIdx === 1) {
        return { outcome: "tool_calls", workerCallCount: 1, clientCallCount: 0 };
      }
      return { outcome: "end_turn" };
    },

    dispatchTools: async (_effect, ctx) => {
      await recordAndMaybeInject("dispatchTools", "inline_sync", ctx.state);
      return { parkedWorkerCount: 0, clientActionCount: 0 };
    },

    evaluateOutcome: async (_effect, ctx): Promise<TurnOutcomeEvaluationResult> => {
      evalCallCount += 1;
      const idx = evalCallCount;
      await recordAndMaybeInject("evaluateOutcome", `iter_${ctx.state.outcomeIteration}`, ctx.state);
      if (idx === 1) {
        return {
          result: "needs_revision",
          prepareRevision: async () => {
            revisionPrepDone = true;
            await recordAndMaybeInject("prepareRevision", "append_feedback", {
              ...ctx.state,
              pendingPersist: false,
            });
          },
        };
      }
      expect(revisionPrepDone).toBe(true);
      return { result: "satisfied" };
    },

    settleClaim: async (_effect, ctx) => {
      await recordAndMaybeInject("settleClaim", ctx.disposition, ctx.state);
    },
  };

  return { ports, trace };
}

describe("Slot 5: SessionTurnDriver Cancel-Safety, Persist-Before-Effect & Anti-Vacuity", () => {
  it("baseline scenario executes cleanly across all phases and satisfies INV-S4/S6/L3", async () => {
    const controller = new AbortController();
    const { ports, trace } = createScenarioPorts({ controller });
    const result = await runSessionTurn(ports);

    expect(result.disposition).toBe("end_turn");
    expect(result.persisted).toBe(true);
    expect(result.state.phase).toBe("idle");
    expect(checkSessionTurnInvariants(result.state)).toEqual([]);
    assertCausalPersistOrder(trace);
    expect(trace.length).toBeGreaterThanOrEqual(12);
    expect(trace.map((t) => t.port)).toContain("dispatchTools");
    expect(trace.map((t) => t.port)).toContain("prepareRevision");
    expect(trace.at(-1)?.port).toBe("settleClaim");
  });

  it("per-await LeaseLost injection stops immediately at EVERY async suspension point with zero post-loss calls", async () => {
    const baselineCtrl = new AbortController();
    const baseline = createScenarioPorts({ controller: baselineCtrl });
    await runSessionTurn(baseline.ports);
    const totalSteps = baseline.trace.length;

    for (let k = 0; k < totalSteps; k += 1) {
      for (const injectMode of ["abort_lease", "throw_lease"] as const) {
        const controller = new AbortController();
        const { ports, trace } = createScenarioPorts({
          controller,
          injectStep: k,
          injectMode,
        });
        const result = await runSessionTurn(ports);

        expect(result.disposition, `step=${k} mode=${injectMode}`).toBe("lease_lost");
        expect(result.persisted, `step=${k} mode=${injectMode}`).toBe(false);
        expect(result.state.phase, `step=${k} mode=${injectMode}`).toBe("idle");
        expect(result.state.pendingOp).toBeNull();
        expect(result.state.pendingPersist).toBe(false);
        expect(checkSessionTurnInvariants(result.state)).toEqual([]);
        assertCausalPersistOrder(trace);
        assertZeroCallsAfterCutoff(trace, k);
      }
    }
  });

  it("per-await UserInterrupt AbortSignal sweep converges cleanly to idle at EVERY async suspension point", async () => {
    const baselineCtrl = new AbortController();
    const baseline = createScenarioPorts({ controller: baselineCtrl });
    await runSessionTurn(baseline.ports);
    const totalSteps = baseline.trace.length;

    for (let k = 0; k < totalSteps; k += 1) {
      const controller = new AbortController();
      const { ports, trace } = createScenarioPorts({
        controller,
        injectStep: k,
        injectMode: "abort_interrupt",
        isLeaseLost: () => false,
      });
      const result = await runSessionTurn(ports);

      expect(checkSessionTurnInvariants(result.state), `step=${k}`).toEqual([]);
      expect(result.state.phase, `step=${k}`).toBe("idle");
      expect(result.state.pendingOp).toBeNull();
      expect(result.state.pendingPersist).toBe(false);
      assertCausalPersistOrder(trace);

      const lastStep = baseline.trace[k]!;
      if (lastStep.port === "settleClaim") {
        // Abort arrived after turn_idle already committed and settleClaim started.
        expect(["end_turn", "cancelled"]).toContain(result.disposition);
      } else {
        expect(result.disposition, `step=${k} (${lastStep.port}:${lastStep.detail})`).toBe("cancelled");
        expect(trace.some((s) => s.port === "settleClaim" && s.detail === "cancelled")).toBe(true);
      }
    }

    // Also verify AbortError throws mid-await on non-persist/non-settle steps.
    for (let k = 0; k < totalSteps; k += 1) {
      const step = baseline.trace[k]!;
      if (step.port === "persistEvents" || step.port === "settleClaim") continue;
      const controller = new AbortController();
      const { ports, trace } = createScenarioPorts({
        controller,
        injectStep: k,
        injectMode: "throw_abort",
        isLeaseLost: () => false,
      });
      const result = await runSessionTurn(ports);
      expect(result.disposition, `throw_abort step=${k} (${step.port})`).toBe("cancelled");
      expect(result.state.phase).toBe("idle");
      expect(checkSessionTurnInvariants(result.state)).toEqual([]);
      assertCausalPersistOrder(trace);
    }
  });

  it("Persist-Before-Effect barrier failure blocks all downstream effects across every persist reason", async () => {
    const reasonsToFail: Array<{
      reason: "turn_start" | "model_output" | "tool_dispatch" | "outcome_eval" | "turn_idle" | "turn_terminated";
      setup: (controller: AbortController) => { ports: SessionTurnDriverPorts; callsAfterPersist: () => number };
    }> = [
      {
        reason: "turn_start",
        setup: (controller) => {
          let downstream = 0;
          return {
            callsAfterPersist: () => downstream,
            ports: {
              fenceGeneration: 1,
              signal: controller.signal,
              isLeaseLost: () => false,
              persistEvents: async () => { throw new Error("fail turn_start"); },
              runPreflight: async () => { downstream += 1; return { outcome: "ready" }; },
              callModel: async () => { downstream += 1; return { outcome: "end_turn" }; },
              settleClaim: async () => { downstream += 1; },
            },
          };
        },
      },
      {
        reason: "model_output",
        setup: (controller) => {
          let downstream = 0;
          return {
            callsAfterPersist: () => downstream,
            ports: {
              fenceGeneration: 1,
              signal: controller.signal,
              isLeaseLost: () => false,
              persistEvents: async (e) => { if (e.reason === "model_output") throw new Error("fail model_output"); },
              runPreflight: async () => ({ outcome: "ready" }),
              callModel: async () => ({ outcome: "tool_calls", workerCallCount: 1, clientCallCount: 0 }),
              dispatchTools: async () => { downstream += 1; return { parkedWorkerCount: 1, clientActionCount: 0 }; },
              onAwaitingTools: async () => { downstream += 1; },
              settleClaim: async () => { downstream += 1; },
            },
          };
        },
      },
      {
        reason: "tool_dispatch",
        setup: (controller) => {
          let downstream = 0;
          return {
            callsAfterPersist: () => downstream,
            ports: {
              fenceGeneration: 1,
              signal: controller.signal,
              isLeaseLost: () => false,
              persistEvents: async (e) => { if (e.reason === "tool_dispatch") throw new Error("fail tool_dispatch"); },
              runPreflight: async () => ({ outcome: "ready" }),
              callModel: async () => ({ outcome: "tool_calls", workerCallCount: 1, clientCallCount: 0 }),
              onAwaitingTools: async () => { downstream += 1; },
              settleClaim: async () => { downstream += 1; },
            },
          };
        },
      },
      {
        reason: "outcome_eval",
        setup: (controller) => {
          let downstream = 0;
          return {
            callsAfterPersist: () => downstream,
            ports: {
              fenceGeneration: 1,
              signal: controller.signal,
              isLeaseLost: () => false,
              outcome: { active: true, maxIterations: 3 },
              persistEvents: async (e) => { if (e.reason === "outcome_eval") throw new Error("fail outcome_eval"); },
              runPreflight: async () => ({ outcome: "ready" }),
              callModel: async () => ({ outcome: "end_turn" }),
              evaluateOutcome: async () => ({ result: "needs_revision", prepareRevision: () => { downstream += 1; } }),
              settleClaim: async () => { downstream += 1; },
            },
          };
        },
      },
      {
        reason: "turn_idle",
        setup: (controller) => {
          let downstream = 0;
          return {
            callsAfterPersist: () => downstream,
            ports: {
              fenceGeneration: 1,
              signal: controller.signal,
              isLeaseLost: () => false,
              persistEvents: async (e) => { if (e.reason === "turn_idle") throw new Error("fail turn_idle"); },
              runPreflight: async () => ({ outcome: "ready" }),
              callModel: async () => ({ outcome: "end_turn" }),
              settleClaim: async () => { downstream += 1; },
            },
          };
        },
      },
      {
        reason: "turn_terminated",
        setup: (controller) => {
          let downstream = 0;
          return {
            callsAfterPersist: () => downstream,
            ports: {
              fenceGeneration: 1,
              signal: controller.signal,
              isLeaseLost: () => false,
              persistEvents: async (e) => { if (e.reason === "turn_terminated") throw new Error("fail turn_terminated"); },
              runPreflight: async () => ({ outcome: "ready" }),
              callModel: async () => ({ outcome: "session_terminal", error: new Error("auth failed"), terminalReason: "auth" }),
              onTerminated: async () => { downstream += 1; },
              settleClaim: async () => { downstream += 1; },
            },
          };
        },
      },
    ];

    for (const testCase of reasonsToFail) {
      const controller = new AbortController();
      const { ports, callsAfterPersist } = testCase.setup(controller);
      const res = await runSessionTurn(ports);
      expect(res.persisted, testCase.reason).toBe(false);
      expect(res.state.pendingPersist, testCase.reason).toBe(true);
      expect(callsAfterPersist(), testCase.reason).toBe(0);
      expect(checkSessionTurnInvariants(res.state), testCase.reason).toEqual([]);
    }
  });

  it("handles parked_worker, client_action, budget_reached, session_terminal, outcome saturation, and retry backoff abort", async () => {
    // 1. parked_worker: persistEvents("tool_dispatch") completes strictly before onAwaitingTools
    {
      const events: string[] = [];
      const controller = new AbortController();
      const res = await runSessionTurn({
        fenceGeneration: 2,
        signal: controller.signal,
        isLeaseLost: () => false,
        persistEvents: async (e) => { events.push(`persist:${e.reason}`); },
        runPreflight: async () => ({ outcome: "ready" }),
        callModel: async () => ({ outcome: "tool_calls", workerCallCount: 2, clientCallCount: 0 }),
        onAwaitingTools: async ({ workerCallCount }) => { events.push(`await_tools:${workerCallCount}`); },
        settleClaim: async () => { events.push("settle_unexpected"); },
      });
      expect(res.disposition).toBe("parked_worker");
      expect(res.state.phase).toBe("awaiting_tools");
      expect(checkSessionTurnInvariants(res.state)).toEqual([]);
      expect(events).toEqual([
        "persist:turn_start",
        "persist:model_output",
        "persist:tool_dispatch",
        "await_tools:2",
      ]);
    }

    // 2. client_action (requires_action) from model + preflight
    for (const source of ["model", "preflight"] as const) {
      const events: string[] = [];
      const controller = new AbortController();
      const res = await runSessionTurn({
        fenceGeneration: 1,
        signal: controller.signal,
        isLeaseLost: () => false,
        persistEvents: async (e) => { events.push(`persist:${e.reason}:${e.type}`); },
        runPreflight: async () =>
          source === "preflight"
            ? { outcome: "client_action", clientCallCount: 1 }
            : { outcome: "ready" },
        callModel: async () => ({ outcome: "client_action", clientCallCount: 1 }),
        onAwaitingClient: async ({ clientCallCount }) => { events.push(`await_client:${clientCallCount}`); },
        settleClaim: async () => { events.push("settle_unexpected"); },
      });
      expect(res.disposition).toBe("requires_action");
      expect(res.state.phase).toBe("awaiting_client");
      expect(events.at(-1)).toBe("await_client:1");
      expect(checkSessionTurnInvariants(res.state)).toEqual([]);
    }

    // 3. budget_reached via preflight & end_turn(budgetExhausted)
    for (const via of ["preflight", "model"] as const) {
      const controller = new AbortController();
      let settledDisp = "";
      const res = await runSessionTurn({
        fenceGeneration: 1,
        signal: controller.signal,
        isLeaseLost: () => false,
        persistEvents: async () => {},
        runPreflight: async () => (via === "preflight" ? { outcome: "budget_exhausted" } : { outcome: "ready" }),
        callModel: async () => ({ outcome: "end_turn", budgetExhausted: true }),
        settleClaim: async (_e, ctx) => { settledDisp = ctx.disposition; },
      });
      expect(res.disposition).toBe("budget_reached");
      expect(settledDisp).toBe("budget_reached");
      expect(res.state.phase).toBe("idle");
      expect(checkSessionTurnInvariants(res.state)).toEqual([]);
    }

    // 4. session_terminal: persistEvents("turn_terminated") strictly before onTerminated
    {
      const events: string[] = [];
      const controller = new AbortController();
      const res = await runSessionTurn({
        fenceGeneration: 1,
        signal: controller.signal,
        isLeaseLost: () => false,
        persistEvents: async (e, ctx) => { events.push(`persist:${e.reason}:${ctx.terminalReason ?? ""}`); },
        runPreflight: async () => ({ outcome: "ready" }),
        callModel: async () => ({
          outcome: "session_terminal",
          error: new Error("out of credits"),
          terminalReason: "payment_required",
        }),
        onTerminated: async (ctx) => { events.push(`terminated:${ctx.terminalReason}`); },
        settleClaim: async () => { events.push("settle_unexpected"); },
      });
      expect(res.disposition).toBe("terminated");
      expect(res.terminalReason).toBe("payment_required");
      expect(res.state.phase).toBe("terminated");
      expect(res.state.pendingPersist).toBe(false);
      expect(events).toEqual([
        "persist:turn_start:",
        "persist:turn_terminated:payment_required",
        "terminated:payment_required",
      ]);
      expect(checkSessionTurnInvariants(res.state)).toEqual([]);
    }

    // 5. Outcome needs_revision -> parked_worker on revision turn
    {
      let calls = 0;
      const controller = new AbortController();
      const res = await runSessionTurn({
        fenceGeneration: 1,
        signal: controller.signal,
        isLeaseLost: () => false,
        outcome: { active: true, initialIteration: 0, maxIterations: 3 },
        persistEvents: async () => {},
        runPreflight: async () => ({ outcome: "ready" }),
        callModel: async () => { calls += 1; return { outcome: "end_turn" }; },
        evaluateOutcome: async () => ({ result: "parked_worker", parkedWorkerCount: 1, clientActionCount: 0 }),
        settleClaim: async () => {},
      });
      expect(calls).toBe(1);
      expect(res.disposition).toBe("parked_worker");
      expect(res.state.phase).toBe("awaiting_tools");
      expect(checkSessionTurnInvariants(res.state)).toEqual([]);
    }

    // 6. Outcome needs_revision hitting maxOutcomeIterations settles without infinite loop
    {
      let calls = 0;
      const controller = new AbortController();
      const res = await runSessionTurn({
        fenceGeneration: 1,
        signal: controller.signal,
        isLeaseLost: () => false,
        outcome: { active: true, initialIteration: 0, maxIterations: 2 },
        persistEvents: async () => {},
        runPreflight: async () => ({ outcome: "ready" }),
        callModel: async () => { calls += 1; return { outcome: "end_turn" }; },
        evaluateOutcome: async () => ({ result: "needs_revision" }),
        settleClaim: async () => {},
      });
      expect(calls).toBe(2);
      expect(res.disposition).toBe("end_turn");
      expect(res.state.outcomeIteration).toBe(2);
      expect(res.state.phase).toBe("idle");
      expect(checkSessionTurnInvariants(res.state)).toEqual([]);
    }

    // 7. retryable_error succeeds, and abort during retry backoff cancels immediately
    {
      let attempts = 0;
      const controller = new AbortController();
      const res = await runSessionTurn({
        fenceGeneration: 1,
        signal: controller.signal,
        isLeaseLost: () => false,
        persistEvents: async () => {},
        runPreflight: async () => ({ outcome: "ready" }),
        callModel: async () => {
          attempts += 1;
          if (attempts === 1) {
            return { outcome: "retryable_error", error: new Error("429"), delayMs: 5 };
          }
          return { outcome: "end_turn" };
        },
        settleClaim: async () => {},
      });
      expect(attempts).toBe(2);
      expect(res.disposition).toBe("end_turn");
    }
    {
      let attempts = 0;
      const controller = new AbortController();
      setTimeout(() => controller.abort("user_interrupt"), 10);
      const res = await runSessionTurn({
        fenceGeneration: 1,
        signal: controller.signal,
        isLeaseLost: () => false,
        persistEvents: async () => {},
        runPreflight: async () => ({ outcome: "ready" }),
        callModel: async () => {
          attempts += 1;
          return { outcome: "retryable_error", error: new Error("429"), delayMs: 5_000 };
        },
        settleClaim: async () => {},
      });
      expect(attempts).toBe(1);
      expect(res.disposition).toBe("cancelled");
      expect(res.state.phase).toBe("idle");
    }
  });

  it("anti-vacuity: test_neg_driver_settle_after_lease_lost catches phantom settle after fence loss", async () => {
    const buggySettleAfterLoss = async (): Promise<void> => {
      const controller = new AbortController();
      const { ports, trace } = createScenarioPorts({
        controller,
        injectStep: 2,
        injectMode: "abort_lease",
      });
      await runSessionTurn(ports);
      // Simulate a broken driver ignoring lease loss and invoking settleClaim anyway.
      trace.push({
        index: trace.length,
        port: "settleClaim",
        detail: "phantom_end_turn",
        pendingPersistAtEntry: false,
        phaseAtEntry: "settling",
      });
      assertZeroCallsAfterCutoff(trace, 2);
    };

    await expect(buggySettleAfterLoss()).rejects.toThrow(/Lease-loss fence violation \(INV-S4\)/);
  });

  it("anti-vacuity: test_neg_driver_effect_before_persist catches effect firing before persist commits", async () => {
    const buggyEffectBeforePersist = async (): Promise<SessionTurnDriverResult> => {
      const controller = new AbortController();
      const { ports, trace } = createScenarioPorts({ controller });
      // Inject a broken transition order where callModel is recorded while pendingPersist=true.
      trace.push({
        index: 0,
        port: "callModel",
        detail: "unpersisted_call",
        pendingPersistAtEntry: true,
        phaseAtEntry: "preflight",
      });
      assertCausalPersistOrder(trace);
      return runSessionTurn(ports);
    };

    await expect(buggyEffectBeforePersist()).rejects.toThrow(/Persist-Before-Effect violation \(INV-S4\)/);
  });
});
