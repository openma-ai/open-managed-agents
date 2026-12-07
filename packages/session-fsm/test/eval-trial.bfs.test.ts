import { describe, expect, it } from "vitest";
import {
  checkEvalTrialInvariants,
  checkEvalTrialScheduleInvariants,
  checkEvalTrialTransitionInvariants,
  hashEvalTrialDiscreteState,
  initialEvalTrialFsmState,
  isEvalTerminalStatus,
  selectNextEvalTrialSlots,
  stepEvalTrial,
  type EvalRunStatus,
  type EvalTrialFsmState,
  type EvalTrialInput,
} from "../src/eval-trial";
import type { InvariantViolation } from "../src/types";

interface EvalBfsReport {
  readonly visitedCount: number;
  readonly transitionsCount: number;
  readonly exhausted: boolean;
  readonly states: ReadonlyMap<string, { readonly state: EvalTrialFsmState; readonly trace: readonly string[] }>;
  readonly adjacency: ReadonlyMap<string, ReadonlySet<string>>;
  readonly invariantFailure: { readonly trace: readonly string[]; readonly violations: readonly InvariantViolation[] } | null;
}

function buildTrialInputs(state: EvalTrialFsmState): Array<{ label: string; input: EvalTrialInput }> {
  const nowMs = state.attempts * 1000 + state.finalizeRetryCount * 100 + 10_000;
  return [
    { label: "start_provisioning", input: { type: "start_provisioning", sessionId: "sess_1", nowMs } },
    { label: "enter_agent(msg)", input: { type: "enter_agent", nowMs, messageEventId: "ev_0" } },
    { label: "enter_agent(oracle)", input: { type: "enter_agent", nowMs } },
    { label: "advance_message", input: { type: "advance_message", messageEventId: `ev_${state.currentMessageIndex + 1}` } },
    { label: "interrupt_agent", input: { type: "interrupt_agent", nowMs } },
    { label: "enter_verifying", input: { type: "enter_verifying", nowMs } },
    { label: "complete(1)", input: { type: "complete", nowMs, reward: 1 } },
    { label: "transient_phase_error", input: { type: "transient_phase_error", nowMs, error: "transient" } },
    { label: "transient_finalize_error", input: { type: "transient_finalize_error", nowMs, error: "kv unavailable" } },
    { label: "fail", input: { type: "fail", nowMs, error: "fatal" } },
    { label: "cancel", input: { type: "cancel", nowMs } },
  ];
}

function exploreEvalTrialBfs(options: {
  readonly initial: EvalTrialFsmState;
  readonly maxStates: number;
  readonly stepFn?: typeof stepEvalTrial;
}): EvalBfsReport {
  const stepFn = options.stepFn ?? stepEvalTrial;
  const states = new Map<string, { state: EvalTrialFsmState; trace: string[] }>();
  const adjacency = new Map<string, Set<string>>();
  const queue: string[] = [];

  const startKey = hashEvalTrialDiscreteState(options.initial);
  states.set(startKey, { state: options.initial, trace: [] });
  adjacency.set(startKey, new Set());
  queue.push(startKey);

  let transitionsCount = 0;
  let head = 0;
  let exhausted = true;

  while (head < queue.length) {
    const key = queue[head++]!;
    const current = states.get(key)!;
    const preViolations = checkEvalTrialInvariants(current.state);
    if (preViolations.length > 0) {
      return {
        visitedCount: states.size,
        transitionsCount,
        exhausted: false,
        states,
        adjacency,
        invariantFailure: { trace: current.trace, violations: preViolations },
      };
    }

    const outEdges = adjacency.get(key)!;
    for (const action of buildTrialInputs(current.state)) {
      const res = stepFn(current.state, action.input);
      const transViolations = checkEvalTrialTransitionInvariants(current.state, action.input, res);
      if (transViolations.length > 0) {
        return {
          visitedCount: states.size,
          transitionsCount,
          exhausted: false,
          states,
          adjacency,
          invariantFailure: { trace: [...current.trace, action.label], violations: transViolations },
        };
      }
      if (!res.ok) continue;

      transitionsCount += 1;
      const nextKey = hashEvalTrialDiscreteState(res.state);
      outEdges.add(nextKey);
      if (!states.has(nextKey)) {
        if (states.size >= options.maxStates) {
          exhausted = false;
          continue;
        }
        states.set(nextKey, { state: res.state, trace: [...current.trace, action.label] });
        adjacency.set(nextKey, new Set());
        queue.push(nextKey);
      }
    }
  }

  return {
    visitedCount: states.size,
    transitionsCount,
    exhausted,
    states,
    adjacency,
    invariantFailure: null,
  };
}

function backwardReachable(
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  goalKeys: ReadonlySet<string>,
): Set<string> {
  const reverse = new Map<string, string[]>();
  for (const key of adjacency.keys()) reverse.set(key, []);
  for (const [src, dsts] of adjacency.entries()) {
    for (const dst of dsts) {
      reverse.get(dst)?.push(src);
    }
  }
  const canReach = new Set<string>(goalKeys);
  const stack = [...goalKeys];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    for (const prev of reverse.get(curr) ?? []) {
      if (!canReach.has(prev)) {
        canReach.add(prev);
        stack.push(prev);
      }
    }
  }
  return canReach;
}

describe("Slot 2: EvalTrial bounded BFS explorer & INV-L8 liveness", () => {
  for (const profile of [
    {
      name: "messages (2 turns)",
      initial: initialEvalTrialFsmState({ kind: "messages", totalMessages: 2, maxFinalizeRetries: 3 }),
    },
    {
      name: "harbor agent",
      initial: initialEvalTrialFsmState({ kind: "harbor", mode: "agent", maxAttempts: 3 }),
    },
    {
      name: "harbor oracle",
      initial: initialEvalTrialFsmState({ kind: "harbor", mode: "oracle", maxAttempts: 3 }),
    },
  ]) {
    it(`exhausts ${profile.name} state space and preserves INV-S11 and INV-L8`, () => {
      const report = exploreEvalTrialBfs({
        initial: profile.initial,
        maxStates: 2_000,
      });

      expect(report.invariantFailure).toBeNull();
      expect(report.exhausted).toBe(true);
      expect(report.visitedCount).toBeGreaterThan(5);

      const doneGoals = new Set<string>();
      const completedGoals = new Set<string>();
      for (const [key, node] of report.states.entries()) {
        if (isEvalTerminalStatus(node.state.status) && node.state.phase === "done") {
          doneGoals.add(key);
        }
        if (node.state.status === "completed" && node.state.phase === "done") {
          completedGoals.add(key);
        }
      }
      expect(doneGoals.size).toBeGreaterThanOrEqual(3);
      expect(completedGoals.size).toBeGreaterThanOrEqual(1);

      const reachesDone = backwardReachable(report.adjacency, doneGoals);
      expect(reachesDone.size).toBe(report.visitedCount);

      const reachesCompleted = backwardReachable(report.adjacency, completedGoals);
      for (const [key, node] of report.states.entries()) {
        if (!isEvalTerminalStatus(node.state.status)) {
          expect(reachesCompleted.has(key), `non-terminal state cannot complete: ${node.trace.join(" -> ")}`).toBe(true);
        }
      }
    });
  }

  it("exhaustively verifies trial-index-major concurrency scheduling over 2x2 status matrices", () => {
    const statuses: readonly EvalRunStatus[] = ["pending", "running", "completed"];
    for (const s00 of statuses) {
      for (const s01 of statuses) {
        for (const s10 of statuses) {
          for (const s11 of statuses) {
            const tasks = [
              { trials: [{ status: s00 }, { status: s01 }] },
              { trials: [{ status: s10 }, { status: s11 }] },
            ];
            for (const limit of [1, 2, 4, undefined]) {
              const selected = selectNextEvalTrialSlots(tasks, limit);
              expect(checkEvalTrialScheduleInvariants(tasks, limit, selected)).toEqual([]);
            }
          }
        }
      }
    }
  });
});

describe("Stage 4 Anti-Vacuity Negative Fault-Injection Tests (EvalTrial)", () => {
  it("test_neg_eval_terminal_reopen: rejects transitions after terminal state and flags mutant transition [INV-S11]", () => {
    const completed: EvalTrialFsmState = {
      ...initialEvalTrialFsmState({ kind: "messages", totalMessages: 1 }),
      status: "completed",
      phase: "done",
      sessionId: "sess_1",
      startedAtMs: 1_000,
      endedAtMs: 2_000,
      reward: 1,
    };

    for (const input of [
      { type: "start_provisioning", sessionId: "sess_2", nowMs: 3_000 },
      { type: "enter_agent", nowMs: 3_000, messageEventId: "ev_1" },
      { type: "fail", nowMs: 3_000, error: "late error" },
      { type: "cancel", nowMs: 3_000 },
    ] satisfies EvalTrialInput[]) {
      expect(stepEvalTrial(completed, input)).toMatchObject({ ok: false, reason: "already_terminal" });
    }

    const forged = checkEvalTrialTransitionInvariants(
      completed,
      { type: "start_provisioning", sessionId: "sess_2", nowMs: 3_000 },
      {
        ok: true,
        state: {
          ...initialEvalTrialFsmState({ kind: "messages", totalMessages: 1 }),
          status: "running",
          phase: "provisioning",
          sessionId: "sess_2",
          startedAtMs: 3_000,
        },
        effects: [],
      },
    );
    expect(forged.some((v) => v.id === "INV-S11")).toBe(true);
  });

  it("test_neg_eval_failed_missing_done_phase: catches terminal failed trial without phase=done [INV-S11]", () => {
    const failedWithoutDone: EvalTrialFsmState = {
      ...initialEvalTrialFsmState({ kind: "messages", totalMessages: 1 }),
      status: "failed",
      phase: "agent",
      endedAtMs: 5_000,
      error: "boom",
    };
    expect(checkEvalTrialInvariants(failedWithoutDone).some((v) => v.id === "INV-S11")).toBe(true);
  });

  it("test_neg_eval_unbounded_retries: catches running trial exceeding maxAttempts or maxFinalizeRetries [INV-S11/INV-L8]", () => {
    const overAttempts: EvalTrialFsmState = {
      ...initialEvalTrialFsmState({ kind: "harbor", mode: "oracle", maxAttempts: 5 }),
      status: "running",
      phase: "agent",
      sessionId: "sess_1",
      attempts: 5,
    };
    expect(checkEvalTrialInvariants(overAttempts).some((v) => v.id === "INV-L8")).toBe(true);

    const overFinalize: EvalTrialFsmState = {
      ...initialEvalTrialFsmState({ kind: "messages", totalMessages: 1, maxFinalizeRetries: 3 }),
      status: "running",
      phase: "agent",
      sessionId: "sess_1",
      messageEventId: "ev_0",
      finalizeRetryCount: 3,
    };
    expect(checkEvalTrialInvariants(overFinalize).some((v) => v.id === "INV-L8")).toBe(true);
  });

  it("test_neg_eval_concurrency_overflow: catches limit overflow, task-major starvation, and skipped eligible slot [INV-S11/INV-L8]", () => {
    const tasks = [
      { trials: [{ status: "running" as const }, { status: "pending" as const }] },
      { trials: [{ status: "pending" as const }, { status: "pending" as const }] },
    ];
    // Over limit (active=1, limit=2, selecting 2 exceeds limit).
    const overflow = checkEvalTrialScheduleInvariants(tasks, 2, [
      { taskIndex: 1, trialIndex: 0 },
      { taskIndex: 0, trialIndex: 1 },
    ]);
    expect(overflow.some((v) => v.id === "INV-S11" && v.message.includes("exceeds concurrencyLimit"))).toBe(true);

    // Task-major violation: selecting (0, 1) before (1, 0).
    const wrongOrder = checkEvalTrialScheduleInvariants(tasks, 3, [
      { taskIndex: 0, trialIndex: 1 },
      { taskIndex: 1, trialIndex: 0 },
    ]);
    expect(wrongOrder.some((v) => v.id === "INV-S11" && v.message.includes("trial-index-major"))).toBe(true);

    // Starvation: returning [] while capacity remains and pending slots exist.
    const starved = checkEvalTrialScheduleInvariants(tasks, 3, []);
    expect(starved.some((v) => v.id === "INV-L8" && v.message.includes("starved"))).toBe(true);
  });

  it("test_neg_eval_trial_deadlock: detects unreachable done states in mutant trial FSM without terminal transitions [INV-L8]", () => {
    const buggyStep: typeof stepEvalTrial = (state, input) => {
      if (
        input.type === "complete"
        || input.type === "fail"
        || input.type === "cancel"
        || input.type === "transient_finalize_error"
      ) {
        return { ok: false, reason: "illegal_phase_transition", state };
      }
      return stepEvalTrial(state, input);
    };
    const report = exploreEvalTrialBfs({
      initial: initialEvalTrialFsmState({ kind: "messages", totalMessages: 1 }),
      maxStates: 500,
      stepFn: buggyStep,
    });
    const doneGoals = new Set<string>();
    for (const [key, node] of report.states.entries()) {
      if (isEvalTerminalStatus(node.state.status) && node.state.phase === "done") {
        doneGoals.add(key);
      }
    }
    expect(doneGoals.size).toBe(0);
    const reachesDone = backwardReachable(report.adjacency, doneGoals);
    expect(reachesDone.size).toBeLessThan(report.visitedCount);
  });
});
