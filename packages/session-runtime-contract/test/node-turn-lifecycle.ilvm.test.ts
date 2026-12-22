import { describe, expect, it } from "vitest";
import {
  checkInvariants,
  initialMachine,
  initialState,
  observe,
  step,
  tryStep,
  type Input,
  type Machine,
  type NodeTurnLifecycle,
} from "../src/ilvm/node_turn_lifecycle_v1";

function runObserved(machine: Machine, input: Input): { machine: Machine; effects: { kind: "StopHeartbeat" }[] } {
  const res = observe(machine, input, "FailFast");
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(res.message);
  return { machine: res.machine, effects: res.effects };
}

function closeMachine(
  machine: Machine,
  stopOutcome: { kind: "StopHeartbeatOk" } | { kind: "Rejected" } | { kind: "Ambiguous" } = { kind: "StopHeartbeatOk" },
): Machine {
  const start = runObserved(machine, { kind: "StartCloseTurn" });
  if (start.effects.length === 0) {
    expect(start.machine.activeFrame).toBeNull();
    return start.machine;
  }
  expect(start.effects).toEqual([{ kind: "StopHeartbeat" }]);
  expect(start.machine.activeFrame).toEqual({ step: "v1_stop_heartbeat" });
  const resumed = runObserved(start.machine, { kind: "Resume", outcome: stopOutcome });
  expect(resumed.machine.activeFrame).toBeNull();
  return resumed.machine;
}

describe("node_turn_lifecycle_v1 (ILVM compiled core)", () => {
  it("completes a normal eager-sandbox turn with heartbeat start and fail-closed stop", () => {
    let m = initialMachine();
    expect(checkInvariants(m.state)).toBeNull();

    m = runObserved(m, { kind: "StartMarkSandboxReady" }).machine;
    m = runObserved(m, { kind: "StartStartHeartbeat" }).machine;
    m = runObserved(m, { kind: "StartEmitRunning" }).machine;
    m = runObserved(m, { kind: "StartRecordConfirmedWorkerDispatch" }).machine;
    m = runObserved(m, { kind: "StartCompleteTurn" }).machine;

    expect(m.state).toMatchObject({
      phase: "Finalizing",
      outcome: "Completed",
      sandbox_state: "Ready",
      heartbeat: "Running",
      running_emitted: true,
      dispatched_confirmed_worker: true,
      failure_reported: false,
      phase_rank: 1,
      sandbox_rank: 1,
    });

    // While stopping heartbeat at @stop_heartbeat, no concurrent lifecycle flow may start.
    const closing = runObserved(m, { kind: "StartCloseTurn" });
    expect(closing.effects).toEqual([{ kind: "StopHeartbeat" }]);
    expect(tryStep(closing.machine, { kind: "StartStartHeartbeat" })).toMatchObject({
      ok: false,
      code: "FLOW_IN_PROGRESS",
    });

    const closed = runObserved(closing.machine, {
      kind: "Resume",
      outcome: { kind: "StopHeartbeatOk" },
    }).machine;
    expect(closed.state).toMatchObject({
      phase: "Closed",
      outcome: "Completed",
      sandbox_state: "Ready",
      heartbeat: "Stopped",
      phase_rank: 2,
      sandbox_rank: 1,
    });
    expect(checkInvariants(closed.state)).toBeNull();
  });

  it("supports deferred sandbox readiness both while Active and while Finalizing Completed", () => {
    // Path 1: deferred turn stays Deferred all the way to Closed (no heartbeat effect).
    let deferredOnly = initialMachine();
    deferredOnly = runObserved(deferredOnly, { kind: "StartEmitRunning" }).machine;
    deferredOnly = runObserved(deferredOnly, { kind: "StartCompleteTurn" }).machine;
    const closedDeferred = closeMachine(deferredOnly);
    expect(closedDeferred.state.sandbox_state).toBe("Deferred");
    expect(closedDeferred.state.heartbeat).toBe("Stopped");
    expect(closedDeferred.state.phase).toBe("Closed");

    // Path 2: deferred turn becomes Ready during Finalizing (worker-result turn_end ensureSandbox).
    let finalizingReady = initialMachine();
    finalizingReady = runObserved(finalizingReady, { kind: "StartCompleteTurn" }).machine;
    finalizingReady = runObserved(finalizingReady, { kind: "StartMarkSandboxReady" }).machine;
    finalizingReady = runObserved(finalizingReady, { kind: "StartStartHeartbeat" }).machine;
    const closedReady = closeMachine(finalizingReady, { kind: "Ambiguous" });
    expect(closedReady.state.sandbox_state).toBe("Ready");
    expect(closedReady.state.heartbeat).toBe("Stopped");
    expect(closedReady.state.phase).toBe("Closed");
  });

  it("keeps sandbox Lost absorbing while still closing cleanly when heartbeat was running", () => {
    let m = initialMachine();
    m = runObserved(m, { kind: "StartMarkSandboxReady" }).machine;
    m = runObserved(m, { kind: "StartStartHeartbeat" }).machine;
    m = runObserved(m, { kind: "StartMarkSandboxLost" }).machine;

    expect(m.state.sandbox_state).toBe("Lost");
    expect(m.state.heartbeat).toBe("Running");
    expect(tryStep(m, { kind: "StartMarkSandboxReady" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });
    expect(tryStep(m, { kind: "StartMarkSandboxLost" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });

    m = runObserved(m, { kind: "StartCompleteTurn" }).machine;
    const closed = closeMachine(m, { kind: "Rejected" });
    expect(closed.state).toMatchObject({
      phase: "Closed",
      outcome: "Completed",
      sandbox_state: "Lost",
      heartbeat: "Stopped",
    });
  });

  it("supports interrupt, retries exhausted with single-entry failure reporting, and lease lost", () => {
    // Interrupt path
    let interrupted = initialMachine();
    interrupted = runObserved(interrupted, { kind: "StartMarkSandboxReady" }).machine;
    interrupted = runObserved(interrupted, { kind: "StartStartHeartbeat" }).machine;
    interrupted = runObserved(interrupted, { kind: "StartInterruptTurn" }).machine;
    const closedInterrupted = closeMachine(interrupted);
    expect(closedInterrupted.state.outcome).toBe("Interrupted");
    expect(closedInterrupted.state.phase).toBe("Closed");
    expect(closedInterrupted.state.heartbeat).toBe("Stopped");

    // Failed path with single-entry failure_reported latch
    let failed = initialMachine();
    failed = runObserved(failed, { kind: "StartReportFailure" }).machine;
    expect(tryStep(failed, { kind: "StartReportFailure" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });
    expect(tryStep(failed, { kind: "StartCompleteTurn" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });
    failed = runObserved(failed, { kind: "StartFailTurn" }).machine;
    const closedFailed = closeMachine(failed);
    expect(closedFailed.state.outcome).toBe("Failed");
    expect(closedFailed.state.failure_reported).toBe(true);
    expect(closedFailed.state.phase).toBe("Closed");

    // LeaseLost forces sandbox_state = Lost from Deferred, Ready, or Lost
    let leaseLostDeferred = initialMachine();
    leaseLostDeferred = runObserved(leaseLostDeferred, { kind: "StartLoseLease" }).machine;
    expect(leaseLostDeferred.state.outcome).toBe("LeaseLost");
    expect(leaseLostDeferred.state.sandbox_state).toBe("Lost");
    const closedLeaseLost = closeMachine(leaseLostDeferred);
    expect(closedLeaseLost.state.phase).toBe("Closed");
    expect(closedLeaseLost.state.sandbox_state).toBe("Lost");
  });

  it("makes Closed strictly absorbing against every lifecycle flow", () => {
    let m = initialMachine();
    m = runObserved(m, { kind: "StartCompleteTurn" }).machine;
    const closed = closeMachine(m);

    const allStartInputs: Input[] = [
      { kind: "StartMarkSandboxReady" },
      { kind: "StartStartHeartbeat" },
      { kind: "StartMarkSandboxLost" },
      { kind: "StartEmitRunning" },
      { kind: "StartRecordConfirmedWorkerDispatch" },
      { kind: "StartReportFailure" },
      { kind: "StartCompleteTurn" },
      { kind: "StartInterruptTurn" },
      { kind: "StartFailTurn" },
      { kind: "StartLoseLease" },
      { kind: "StartCloseTurn" },
    ];
    for (const input of allStartInputs) {
      expect(tryStep(closed, input)).toMatchObject({
        ok: false,
        code: "PRECONDITION_FAILED",
      });
    }
    expect(() => step(closed, { kind: "StartStartHeartbeat" })).toThrow("precondition not satisfied");
  });

  it("anti-vacuity: test_neg_node_turn_heartbeat_after_close rejects Closed + Running heartbeat", () => {
    const mutated: NodeTurnLifecycle = {
      ...initialState(),
      phase: "Closed",
      outcome: "Completed",
      sandbox_state: "Ready",
      heartbeat: "Running",
      phase_rank: 2,
      sandbox_rank: 1,
    };
    expect(checkInvariants(mutated)).toMatchObject({
      id: "INV_S13_CLOSED_NO_HEARTBEAT",
    });

    // And a deferred heartbeat without sandbox readiness fails INV_S13_HEARTBEAT_REQUIRES_READY.
    const deferredHeartbeat: NodeTurnLifecycle = {
      ...initialState(),
      heartbeat: "Running",
    };
    expect(checkInvariants(deferredHeartbeat)).toMatchObject({
      id: "INV_S13_HEARTBEAT_REQUIRES_READY",
    });

    // Runtime core also refuses starting a heartbeat while Deferred or after Closed.
    expect(tryStep(initialMachine(), { kind: "StartStartHeartbeat" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });
    let closed = runObserved(initialMachine(), { kind: "StartMarkSandboxReady" }).machine;
    closed = runObserved(closed, { kind: "StartCompleteTurn" }).machine;
    closed = closeMachine(closed);
    expect(tryStep(closed, { kind: "StartStartHeartbeat" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });
  });

  it("anti-vacuity: test_neg_node_turn_sandbox_lost_resurrection rejects Lost -> Ready and LeaseLost without Lost", () => {
    const leaseLostWithReady: NodeTurnLifecycle = {
      ...initialState(),
      phase: "Finalizing",
      outcome: "LeaseLost",
      sandbox_state: "Ready",
      phase_rank: 1,
      sandbox_rank: 1,
    };
    expect(checkInvariants(leaseLostWithReady)).toMatchObject({
      id: "INV_S13_LEASE_LOST_SANDBOX_LOST",
    });

    const rankRegression: NodeTurnLifecycle = {
      ...initialState(),
      sandbox_state: "Ready",
      sandbox_rank: 2,
    };
    expect(checkInvariants(rankRegression)).toMatchObject({
      id: "INV_S13_SANDBOX_MONOTONIC",
    });

    const completedWithFailureReport: NodeTurnLifecycle = {
      ...initialState(),
      phase: "Finalizing",
      outcome: "Completed",
      failure_reported: true,
      phase_rank: 1,
    };
    expect(checkInvariants(completedWithFailureReport)).toMatchObject({
      id: "INV_S13_COMPLETED_NO_FAILURE_REPORT",
    });

    let lost = runObserved(initialMachine(), { kind: "StartMarkSandboxReady" }).machine;
    lost = runObserved(lost, { kind: "StartMarkSandboxLost" }).machine;
    expect(tryStep(lost, { kind: "StartMarkSandboxReady" })).toMatchObject({
      ok: false,
      code: "PRECONDITION_FAILED",
    });
  });

  it("anti-vacuity: test_neg_node_turn_close_deadlock verifies exhaustive BFS convergence to Closed and catches a stuck mutant", () => {
    const allInputs: Input[] = [
      { kind: "StartMarkSandboxReady" },
      { kind: "StartStartHeartbeat" },
      { kind: "StartMarkSandboxLost" },
      { kind: "StartEmitRunning" },
      { kind: "StartRecordConfirmedWorkerDispatch" },
      { kind: "StartReportFailure" },
      { kind: "StartCompleteTurn" },
      { kind: "StartInterruptTurn" },
      { kind: "StartFailTurn" },
      { kind: "StartLoseLease" },
      { kind: "StartCloseTurn" },
      { kind: "Resume", outcome: { kind: "StopHeartbeatOk" } },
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

      // Reverse BFS from Closed && Stopped && activeFrame === null
      const rev = new Map<string, string[]>();
      for (const [u, vs] of edges) {
        for (const v of vs) {
          const list = rev.get(v) ?? [];
          list.push(u);
          rev.set(v, list);
        }
      }
      const canClose = new Set<string>();
      const rqueue: string[] = [];
      for (const [k, m] of visited) {
        if (m.state.phase === "Closed" && m.state.heartbeat === "Stopped" && m.activeFrame === null) {
          canClose.add(k);
          rqueue.push(k);
        }
      }
      while (rqueue.length > 0) {
        const v = rqueue.shift()!;
        for (const u of rev.get(v) ?? []) {
          if (!canClose.has(u)) {
            canClose.add(u);
            rqueue.push(u);
          }
        }
      }
      const stuck = [...visited.keys()].filter((k) => !canClose.has(k));
      return { totalStates: visited.size, stuckCount: stuck.length };
    };

    // Real verified core: every reachable state can converge to Closed with heartbeat Stopped.
    const clean = explore(tryStep);
    expect(clean.totalStates).toBeGreaterThan(100);
    expect(clean.stuckCount).toBe(0);

    // Anti-vacuity mutant: dropping close_turn leaves Finalizing states deadlocked without reaching Closed.
    const broken = explore((m, input) =>
      input.kind === "StartCloseTurn"
        ? { ok: false, code: "PRECONDITION_FAILED", message: "mutant disabled close_turn" }
        : tryStep(m, input),
    );
    expect(broken.stuckCount).toBeGreaterThan(0);
  });
});
