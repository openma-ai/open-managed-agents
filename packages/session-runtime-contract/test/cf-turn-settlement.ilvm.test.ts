import { describe, expect, it } from "vitest";
import {
  checkInvariants,
  initialMachine,
  initialState,
  observe,
  step,
  tryStep,
  type CfTurnSettlement,
  type EffectOutcome,
  type Input,
  type Machine,
} from "../src/ilvm/cf_turn_settlement_v1";

function runObserved(machine: Machine, input: Input): { machine: Machine; effects: { kind: "DisposeTools" }[] } {
  const res = observe(machine, input, "FailFast");
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(res.message);
  return { machine: res.machine, effects: res.effects };
}

function disposeAndSettle(
  machine: Machine,
  disposeOutcome: EffectOutcome = { kind: "DisposeToolsOk" },
): Machine {
  let cur = machine;
  if (cur.state.tools === "Open") {
    const start = runObserved(cur, { kind: "StartDisposeTools" });
    expect(start.effects).toEqual([{ kind: "DisposeTools" }]);
    expect(start.machine.activeFrame).toEqual({ step: "v1_dispose_tools" });
    const resumed = runObserved(start.machine, { kind: "Resume", outcome: disposeOutcome });
    expect(resumed.machine.activeFrame).toBeNull();
    cur = resumed.machine;
  }
  const settled = runObserved(cur, { kind: "StartFinishSettlement" });
  expect(settled.machine.activeFrame).toBeNull();
  return settled.machine;
}

describe("cf_turn_settlement_v1 (ILVM compiled core)", () => {
  it("completes a normal end_turn / budget_reached / requires_action settlement with memory sync, single tool disposal, and single idle", () => {
    let m = initialMachine();
    expect(checkInvariants(m.state)).toBeNull();

    m = runObserved(m, { kind: "StartRecordMemorySynchronized" }).machine;
    m = runObserved(m, { kind: "StartBeginCompleted" }).machine;

    // Cannot emit idle or finish settlement before tools are disposed.
    expect(tryStep(m, { kind: "StartEmitIdle" })).toMatchObject({ ok: false, code: "PRECONDITION_FAILED" });
    expect(tryStep(m, { kind: "StartFinishSettlement" })).toMatchObject({ ok: false, code: "PRECONDITION_FAILED" });

    // While at @dispose_tools checkpoint, no concurrent flow may start.
    const disposing = runObserved(m, { kind: "StartDisposeTools" });
    expect(disposing.effects).toEqual([{ kind: "DisposeTools" }]);
    expect(tryStep(disposing.machine, { kind: "StartEmitIdle" })).toMatchObject({
      ok: false,
      code: "FLOW_IN_PROGRESS",
    });

    m = runObserved(disposing.machine, { kind: "Resume", outcome: { kind: "DisposeToolsOk" } }).machine;
    m = runObserved(m, { kind: "StartEmitIdle" }).machine;
    expect(tryStep(m, { kind: "StartEmitIdle" })).toMatchObject({ ok: false, code: "PRECONDITION_FAILED" });
    m = runObserved(m, { kind: "StartFinishSettlement" }).machine;

    expect(m.state).toMatchObject({
      phase: "Settled",
      disposition: "Completed",
      memory_sync: "Synchronized",
      tools: "Disposed",
      idle_emitted: true,
      terminal_reported: false,
      phase_rank: 2,
      memory_rank: 1,
      tools_rank: 1,
    });
    expect(checkInvariants(m.state)).toBeNull();
  });

  it("records non-lease memory sync failure monotonically and forbids reverting or switching to Synchronized", () => {
    let m = initialMachine();
    m = runObserved(m, { kind: "StartRecordMemoryFailed" }).machine;

    expect(tryStep(m, { kind: "StartRecordMemorySynchronized" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });
    expect(tryStep(m, { kind: "StartRecordMemoryFailed" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });

    m = runObserved(m, { kind: "StartBeginCompleted" }).machine;
    const disposing = runObserved(m, { kind: "StartDisposeTools" });
    m = runObserved(disposing.machine, { kind: "Resume", outcome: { kind: "DisposeToolsOk" } }).machine;
    m = runObserved(m, { kind: "StartEmitIdle" }).machine;
    m = runObserved(m, { kind: "StartFinishSettlement" }).machine;

    expect(m.state).toMatchObject({
      phase: "Settled",
      disposition: "Completed",
      memory_sync: "Failed",
      tools: "Disposed",
      idle_emitted: true,
      memory_rank: 1,
    });
  });

  it("escalates Completed to Failed when tool disposal rejects/ambiguous, reports terminal failure once, and emits retries_exhausted idle", () => {
    let m = initialMachine();
    m = runObserved(m, { kind: "StartRecordMemorySynchronized" }).machine;
    m = runObserved(m, { kind: "StartBeginCompleted" }).machine;

    const disposing = runObserved(m, { kind: "StartDisposeTools" });
    m = runObserved(disposing.machine, { kind: "Resume", outcome: { kind: "Rejected" } }).machine;
    expect(m.state.tools).toBe("Disposed");

    // Completed cannot report a terminal failure before escalating to Failed.
    expect(tryStep(m, { kind: "StartReportTerminalFailure" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });

    m = runObserved(m, { kind: "StartEscalateToFailed" }).machine;
    m = runObserved(m, { kind: "StartReportTerminalFailure" }).machine;
    expect(tryStep(m, { kind: "StartReportTerminalFailure" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });
    m = runObserved(m, { kind: "StartEmitIdle" }).machine;
    m = runObserved(m, { kind: "StartFinishSettlement" }).machine;

    expect(m.state).toMatchObject({
      phase: "Settled",
      disposition: "Failed",
      memory_sync: "Synchronized",
      tools: "Disposed",
      idle_emitted: true,
      terminal_reported: true,
    });
  });

  it("supports retries_exhausted Failed, ParkedWorker, Cancelled, and Terminated dispositions cleanly", () => {
    // retries_exhausted (Failed)
    let failed = initialMachine();
    failed = runObserved(failed, { kind: "StartReportTerminalFailure" }).machine;
    expect(tryStep(failed, { kind: "StartBeginCompleted" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });
    failed = runObserved(failed, { kind: "StartBeginFailed" }).machine;
    failed = runObserved(failed, { kind: "StartRecordMemorySynchronized" }).machine;
    const failedDisposing = runObserved(failed, { kind: "StartDisposeTools" });
    failed = runObserved(failedDisposing.machine, { kind: "Resume", outcome: { kind: "DisposeToolsOk" } }).machine;
    failed = runObserved(failed, { kind: "StartEmitIdle" }).machine;
    failed = runObserved(failed, { kind: "StartFinishSettlement" }).machine;
    expect(failed.state).toMatchObject({
      phase: "Settled",
      disposition: "Failed",
      memory_sync: "Synchronized",
      tools: "Disposed",
      idle_emitted: true,
      terminal_reported: true,
    });

    // ParkedWorker: skips memory sync and idle, disposes tools
    let parked = initialMachine();
    parked = runObserved(parked, { kind: "StartParkWorker" }).machine;
    expect(tryStep(parked, { kind: "StartRecordMemorySynchronized" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });
    const parkedSettled = disposeAndSettle(parked);
    expect(parkedSettled.state).toMatchObject({
      phase: "Settled",
      disposition: "ParkedWorker",
      memory_sync: "Untouched",
      tools: "Disposed",
      idle_emitted: false,
    });

    // Cancelled (even after memory sync started during persistEvents before abort)
    let cancelled = initialMachine();
    cancelled = runObserved(cancelled, { kind: "StartRecordMemorySynchronized" }).machine;
    cancelled = runObserved(cancelled, { kind: "StartBeginCancelled" }).machine;
    const cancelledSettled = disposeAndSettle(cancelled, { kind: "Ambiguous" });
    expect(cancelledSettled.state).toMatchObject({
      phase: "Settled",
      disposition: "Cancelled",
      memory_sync: "Synchronized",
      tools: "Disposed",
      idle_emitted: false,
    });

    // Terminated (e.g. auth failure reported terminal error while Active)
    let terminated = initialMachine();
    terminated = runObserved(terminated, { kind: "StartReportTerminalFailure" }).machine;
    terminated = runObserved(terminated, { kind: "StartBeginTerminated" }).machine;
    const terminatedSettled = disposeAndSettle(terminated);
    expect(terminatedSettled.state).toMatchObject({
      phase: "Settled",
      disposition: "Terminated",
      memory_sync: "Untouched",
      tools: "Disposed",
      idle_emitted: false,
      terminal_reported: true,
    });
  });

  it("allows LeaseLost preemption from Active or Settling (before idle) and suppresses memory sync, terminal report, and idle", () => {
    // Preempt from Active
    let activeLost = initialMachine();
    activeLost = runObserved(activeLost, { kind: "StartLoseLease" }).machine;
    expect(tryStep(activeLost, { kind: "StartRecordMemorySynchronized" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });
    expect(tryStep(activeLost, { kind: "StartRecordMemoryFailed" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });
    expect(tryStep(activeLost, { kind: "StartReportTerminalFailure" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });
    const activeLostDisposing = runObserved(activeLost, { kind: "StartDisposeTools" });
    activeLost = runObserved(activeLostDisposing.machine, { kind: "Resume", outcome: { kind: "Rejected" } }).machine;
    expect(tryStep(activeLost, { kind: "StartEmitIdle" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });
    activeLost = runObserved(activeLost, { kind: "StartFinishSettlement" }).machine;
    expect(activeLost.state).toMatchObject({
      phase: "Settled",
      disposition: "LeaseLost",
      memory_sync: "Untouched",
      tools: "Disposed",
      idle_emitted: false,
    });

    // Preempt during Settling (e.g., history.append(idle) throws ExecutionFenceLostError after disposeTools)
    let settlingLost = initialMachine();
    settlingLost = runObserved(settlingLost, { kind: "StartRecordMemorySynchronized" }).machine;
    settlingLost = runObserved(settlingLost, { kind: "StartBeginCompleted" }).machine;
    const disposing = runObserved(settlingLost, { kind: "StartDisposeTools" });
    settlingLost = runObserved(disposing.machine, { kind: "Resume", outcome: { kind: "DisposeToolsOk" } }).machine;
    settlingLost = runObserved(settlingLost, { kind: "StartLoseLease" }).machine;
    expect(tryStep(settlingLost, { kind: "StartEmitIdle" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });
    settlingLost = runObserved(settlingLost, { kind: "StartFinishSettlement" }).machine;
    expect(settlingLost.state).toMatchObject({
      phase: "Settled",
      disposition: "LeaseLost",
      memory_sync: "Synchronized",
      tools: "Disposed",
      idle_emitted: false,
    });
  });

  it("makes Settled strictly absorbing against every lifecycle flow", () => {
    let m = initialMachine();
    m = runObserved(m, { kind: "StartBeginCompleted" }).machine;
    const settled = disposeAndSettle(m);

    const allStartInputs: Input[] = [
      { kind: "StartRecordMemorySynchronized" },
      { kind: "StartRecordMemoryFailed" },
      { kind: "StartReportTerminalFailure" },
      { kind: "StartBeginCompleted" },
      { kind: "StartParkWorker" },
      { kind: "StartBeginCancelled" },
      { kind: "StartBeginTerminated" },
      { kind: "StartBeginFailed" },
      { kind: "StartEscalateToFailed" },
      { kind: "StartLoseLease" },
      { kind: "StartDisposeTools" },
      { kind: "StartEmitIdle" },
      { kind: "StartFinishSettlement" },
    ];
    for (const input of allStartInputs) {
      expect(tryStep(settled, input)).toMatchObject({
        ok: false,
        code: "PRECONDITION_FAILED",
      });
    }
    expect(() => step(settled, { kind: "StartEmitIdle" })).toThrow("precondition not satisfied");
  });

  it("anti-vacuity: test_neg_cf_turn_double_idle_or_lease_loss_side_effect rejects forbidden idle, lease-loss side effects, and state tears", () => {
    // 1. Idle emitted under LeaseLost, ParkedWorker, Cancelled, or Terminated violates INV_S14_IDLE_ONLY_ON_SETTLEABLE_DISPOSITION.
    for (const disposition of ["LeaseLost", "ParkedWorker", "Cancelled", "Terminated"] as const) {
      const illegalIdle: CfTurnSettlement = {
        ...initialState(),
        phase: "Settling",
        disposition,
        tools: "Disposed",
        idle_emitted: true,
        phase_rank: 1,
        tools_rank: 1,
      };
      expect(checkInvariants(illegalIdle)).toMatchObject({
        id: "INV_S14_IDLE_ONLY_ON_SETTLEABLE_DISPOSITION",
      });
    }

    // 2. Idle emitted before tools are disposed violates INV_S14_IDLE_REQUIRES_TOOLS_DISPOSED.
    const idleWithOpenTools: CfTurnSettlement = {
      ...initialState(),
      phase: "Settling",
      disposition: "Completed",
      tools: "Open",
      idle_emitted: true,
      phase_rank: 1,
      tools_rank: 0,
    };
    expect(checkInvariants(idleWithOpenTools)).toMatchObject({
      id: "INV_S14_IDLE_REQUIRES_TOOLS_DISPOSED",
    });

    // 3. Settled with Open tools violates INV_S14_SETTLED_TOOLS_DISPOSED.
    const settledWithOpenTools: CfTurnSettlement = {
      ...initialState(),
      phase: "Settled",
      disposition: "Completed",
      tools: "Open",
      phase_rank: 2,
      tools_rank: 0,
    };
    expect(checkInvariants(settledWithOpenTools)).toMatchObject({
      id: "INV_S14_SETTLED_TOOLS_DISPOSED",
    });

    // 4. Completed with terminal_reported == true violates INV_S14_COMPLETED_NO_TERMINAL_REPORT.
    const completedWithError: CfTurnSettlement = {
      ...initialState(),
      phase: "Settling",
      disposition: "Completed",
      terminal_reported: true,
      phase_rank: 1,
    };
    expect(checkInvariants(completedWithError)).toMatchObject({
      id: "INV_S14_COMPLETED_NO_TERMINAL_REPORT",
    });

    // 5. ParkedWorker with memory sync violates INV_S14_PARKED_WORKER_NO_MEMORY_SYNC.
    const parkedWithMemorySync: CfTurnSettlement = {
      ...initialState(),
      phase: "Settling",
      disposition: "ParkedWorker",
      memory_sync: "Synchronized",
      phase_rank: 1,
      memory_rank: 1,
    };
    expect(checkInvariants(parkedWithMemorySync)).toMatchObject({
      id: "INV_S14_PARKED_WORKER_NO_MEMORY_SYNC",
    });

    // 6. Memory sync rank tear violates INV_S14_MEMORY_SYNC_MONOTONIC.
    const memoryRankTear: CfTurnSettlement = {
      ...initialState(),
      memory_sync: "Untouched",
      memory_rank: 1,
    };
    expect(checkInvariants(memoryRankTear)).toMatchObject({
      id: "INV_S14_MEMORY_SYNC_MONOTONIC",
    });

    // 7. Runtime stepper rejects duplicate idle, post-idle LeaseLost, and post-LeaseLost memory/idle/error side effects.
    let m = runObserved(initialMachine(), { kind: "StartBeginCompleted" }).machine;
    const disposing = runObserved(m, { kind: "StartDisposeTools" });
    m = runObserved(disposing.machine, { kind: "Resume", outcome: { kind: "DisposeToolsOk" } }).machine;
    m = runObserved(m, { kind: "StartEmitIdle" }).machine;
    expect(tryStep(m, { kind: "StartEmitIdle" })).toMatchObject({ ok: false, code: "PRECONDITION_FAILED" });
    expect(tryStep(m, { kind: "StartLoseLease" })).toMatchObject({ ok: false, code: "PRECONDITION_FAILED" });

    let lost = runObserved(initialMachine(), { kind: "StartLoseLease" }).machine;
    expect(tryStep(lost, { kind: "StartRecordMemorySynchronized" })).toMatchObject({ ok: false, code: "PRECONDITION_FAILED" });
    expect(tryStep(lost, { kind: "StartRecordMemoryFailed" })).toMatchObject({ ok: false, code: "PRECONDITION_FAILED" });
    expect(tryStep(lost, { kind: "StartReportTerminalFailure" })).toMatchObject({ ok: false, code: "PRECONDITION_FAILED" });
    const lostDisposing = runObserved(lost, { kind: "StartDisposeTools" });
    lost = runObserved(lostDisposing.machine, { kind: "Resume", outcome: { kind: "DisposeToolsOk" } }).machine;
    expect(tryStep(lost, { kind: "StartEmitIdle" })).toMatchObject({ ok: false, code: "PRECONDITION_FAILED" });
  });

  it("anti-vacuity: test_neg_cf_turn_settle_deadlock verifies exhaustive BFS convergence to Settled and catches stuck mutants", () => {
    const allInputs: Input[] = [
      { kind: "StartRecordMemorySynchronized" },
      { kind: "StartRecordMemoryFailed" },
      { kind: "StartReportTerminalFailure" },
      { kind: "StartBeginCompleted" },
      { kind: "StartParkWorker" },
      { kind: "StartBeginCancelled" },
      { kind: "StartBeginTerminated" },
      { kind: "StartBeginFailed" },
      { kind: "StartEscalateToFailed" },
      { kind: "StartLoseLease" },
      { kind: "StartDisposeTools" },
      { kind: "StartEmitIdle" },
      { kind: "StartFinishSettlement" },
      { kind: "Resume", outcome: { kind: "DisposeToolsOk" } },
      { kind: "Resume", outcome: { kind: "Rejected" } },
      { kind: "Resume", outcome: { kind: "Ambiguous" } },
    ];

    const keyOf = (m: Machine): string => JSON.stringify(m);

    const explore = (stepper: (m: Machine, input: Input) => ReturnType<typeof tryStep>) => {
      const init = initialMachine();
      const visited = new Map<string, Machine>([[keyOf(init), init]]);
      const edges = new Map<string, string[]>();
      const queue: Machine[] = [init];

      while (queue.length > 0) {
        const cur = queue.shift()!;
        const curKey = keyOf(cur);
        expect(checkInvariants(cur.state)).toBeNull();
        const nextKeys: string[] = [];
        for (const input of allInputs) {
          const res = stepper(cur, input);
          if (!res.ok) continue;
          const nextKey = keyOf(res.machine);
          nextKeys.push(nextKey);
          if (!visited.has(nextKey)) {
            visited.set(nextKey, res.machine);
            queue.push(res.machine);
          }
        }
        edges.set(curKey, nextKeys);
      }

      // Reverse BFS from Settled && Disposed && activeFrame === null
      const rev = new Map<string, string[]>();
      for (const [u, vs] of edges) {
        for (const v of vs) {
          const list = rev.get(v) ?? [];
          list.push(u);
          rev.set(v, list);
        }
      }
      const canSettle = new Set<string>();
      const rqueue: string[] = [];
      for (const [k, m] of visited) {
        if (m.state.phase === "Settled" && m.state.tools === "Disposed" && m.activeFrame === null) {
          canSettle.add(k);
          rqueue.push(k);
        }
      }
      while (rqueue.length > 0) {
        const v = rqueue.shift()!;
        for (const u of rev.get(v) ?? []) {
          if (!canSettle.has(u)) {
            canSettle.add(u);
            rqueue.push(u);
          }
        }
      }
      const stuck = [...visited.keys()].filter((k) => !canSettle.has(k));
      return { totalStates: visited.size, stuckCount: stuck.length };
    };

    // Real verified core: every reachable state converges to Settled with tools Disposed.
    const clean = explore(tryStep);
    expect(clean.totalStates).toBe(140);
    expect(clean.stuckCount).toBe(0);

    // Anti-vacuity mutant 1: dropping finish_settlement leaves Settling states deadlocked.
    const brokenFinish = explore((m, input) =>
      input.kind === "StartFinishSettlement"
        ? { ok: false, code: "PRECONDITION_FAILED", message: "mutant disabled finish_settlement" }
        : tryStep(m, input),
    );
    expect(brokenFinish.stuckCount).toBeGreaterThan(0);

    // Anti-vacuity mutant 2: dropping dispose_tools leaves Settling(Open) states deadlocked.
    const brokenDispose = explore((m, input) =>
      input.kind === "StartDisposeTools"
        ? { ok: false, code: "PRECONDITION_FAILED", message: "mutant disabled dispose_tools" }
        : tryStep(m, input),
    );
    expect(brokenDispose.stuckCount).toBeGreaterThan(0);
  });
});
