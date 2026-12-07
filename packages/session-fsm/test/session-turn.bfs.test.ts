import { describe, expect, it } from "vitest";
import {
  checkSessionTurnInvariants,
  hashSessionTurnState,
  initialSessionTurnState,
  stepSessionTurn,
  type SessionTurnInput,
  type SessionTurnState,
} from "../src/session-turn";
import type { InvariantViolation } from "../src/types";

interface TurnBfsReport {
  readonly visitedCount: number;
  readonly transitionsCount: number;
  readonly exhausted: boolean;
  readonly invariantFailure: { readonly trace: string[]; readonly violations: readonly InvariantViolation[] } | null;
  readonly deadlockStates: Array<{ readonly trace: string[]; readonly state: SessionTurnState }>;
}

function exploreTurnFsm(options: {
  maxStates: number;
  maxOutcomeIterations?: number;
  stepFn?: typeof stepSessionTurn;
}): TurnBfsReport {
  const stepFn = options.stepFn ?? stepSessionTurn;
  const maxIter = options.maxOutcomeIterations ?? 2;

  const seeds: Array<{ label: string; state: SessionTurnState }> = [
    { label: "init(no_outcome)", state: initialSessionTurnState({ outcomeActive: false, maxOutcomeIterations: maxIter }) },
    { label: "init(with_outcome)", state: initialSessionTurnState({ outcomeActive: true, maxOutcomeIterations: maxIter }) },
  ];

  const visited = new Map<string, { state: SessionTurnState; trace: string[] }>();
  const adjacency = new Map<string, Set<string>>();
  const queue: string[] = [];

  for (const seed of seeds) {
    const key = hashSessionTurnState(seed.state);
    if (!visited.has(key)) {
      visited.set(key, { state: seed.state, trace: [seed.label] });
      adjacency.set(key, new Set());
      queue.push(key);
    }
  }

  const actions: Array<{ label: string; input: (s: SessionTurnState) => SessionTurnInput }> = [
    { label: "turn_begin(no_outcome)", input: (s) => ({ type: "turn_begin", fenceGeneration: s.fenceGeneration + 1, outcomeActive: false }) },
    { label: "turn_begin(outcome)", input: (s) => ({ type: "turn_begin", fenceGeneration: s.fenceGeneration + 1, outcomeActive: true }) },
    { label: "persist_committed", input: (s) => ({ type: "persist_committed", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration }) },
    { label: "preflight(ready)", input: (s) => ({ type: "preflight_outcome", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, outcome: "ready" }) },
    { label: "preflight(parked_worker)", input: (s) => ({ type: "preflight_outcome", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, outcome: "parked_worker", workerCallCount: 1, clientCallCount: 0 }) },
    { label: "preflight(client_action)", input: (s) => ({ type: "preflight_outcome", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, outcome: "client_action", clientCallCount: 1 }) },
    { label: "preflight(budget)", input: (s) => ({ type: "preflight_outcome", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, outcome: "budget_exhausted" }) },
    { label: "preflight(fatal)", input: (s) => ({ type: "preflight_outcome", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, outcome: "fatal_error" }) },
    { label: "model(end_turn)", input: (s) => ({ type: "model_outcome", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, outcome: "end_turn" }) },
    { label: "model(tool_calls:1w+0c)", input: (s) => ({ type: "model_outcome", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, outcome: "tool_calls", workerCallCount: 1, clientCallCount: 0 }) },
    { label: "model(tool_calls:1w+1c)", input: (s) => ({ type: "model_outcome", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, outcome: "tool_calls", workerCallCount: 1, clientCallCount: 1 }) },
    { label: "model(client_action)", input: (s) => ({ type: "model_outcome", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, outcome: "client_action", clientCallCount: 1 }) },
    { label: "model(retryable_err)", input: (s) => ({ type: "model_outcome", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, outcome: "retryable_error" }) },
    { label: "model(fatal_err)", input: (s) => ({ type: "model_outcome", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, outcome: "fatal_error" }) },
    { label: "model(session_terminal)", input: (s) => ({ type: "model_outcome", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, outcome: "session_terminal" }) },
    { label: "dispatched(1w,0c)", input: (s) => ({ type: "tools_dispatched", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, parkedWorkerCount: 1, clientActionCount: 0 }) },
    { label: "dispatched(1w,1c)", input: (s) => ({ type: "tools_dispatched", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, parkedWorkerCount: 1, clientActionCount: 1 }) },
    { label: "dispatched(0w,1c)", input: (s) => ({ type: "tools_dispatched", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, parkedWorkerCount: 0, clientActionCount: 1 }) },
    { label: "dispatched(0w,0c)", input: (s) => ({ type: "tools_dispatched", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, parkedWorkerCount: 0, clientActionCount: 0 }) },
    { label: "tools_resolved(0w,1c)", input: (s) => ({ type: "tools_resolved", fenceGeneration: s.fenceGeneration, remainingWorkerCalls: 0, remainingClientCalls: 1 }) },
    { label: "tools_resolved(0w,0c)", input: (s) => ({ type: "tools_resolved", fenceGeneration: s.fenceGeneration, remainingWorkerCalls: 0, remainingClientCalls: 0 }) },
    { label: "client_resolved(0c,0w)", input: (s) => ({ type: "client_resolved", fenceGeneration: s.fenceGeneration, remainingClientCalls: 0, remainingWorkerCalls: 0 }) },
    { label: "client_resolved(0c,1w)", input: (s) => ({ type: "client_resolved", fenceGeneration: s.fenceGeneration, remainingClientCalls: 0, remainingWorkerCalls: 1 }) },
    { label: "outcome(satisfied)", input: (s) => ({ type: "outcome_evaluated", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, result: "satisfied" }) },
    { label: "outcome(needs_revision)", input: (s) => ({ type: "outcome_evaluated", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, result: "needs_revision" }) },
    { label: "outcome(parked_worker)", input: (s) => ({ type: "outcome_evaluated", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, result: "parked_worker", parkedWorkerCount: 1, clientActionCount: 0 }) },
    { label: "outcome(failed)", input: (s) => ({ type: "outcome_evaluated", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration, result: "failed" }) },
    { label: "claim_settled", input: (s) => ({ type: "claim_settled", opId: s.pendingOp?.opId ?? 0, fenceGeneration: s.fenceGeneration }) },
    { label: "interrupt", input: () => ({ type: "interrupt_requested" }) },
    { label: "budget_exhausted", input: () => ({ type: "budget_exhausted" }) },
    { label: "lease_lost", input: (s) => ({ type: "lease_lost", fenceGeneration: s.fenceGeneration }) },
    { label: "terminate", input: () => ({ type: "terminate_requested" }) },
    // Adversarial stale inputs (must always reject cleanly!)
    { label: "stale_op_persist", input: (s) => ({ type: "persist_committed", opId: Math.max(0, (s.pendingOp?.opId ?? 1) - 1), fenceGeneration: s.fenceGeneration }) },
    { label: "stale_fence_model", input: (s) => ({ type: "model_outcome", opId: s.pendingOp?.opId ?? 0, fenceGeneration: Math.max(0, s.fenceGeneration - 1), outcome: "end_turn" }) },
  ];

  let transitionsCount = 0;
  let head = 0;
  let exhausted = true;
  while (head < queue.length) {
    const key = queue[head++]!;
    const current = visited.get(key)!;
    const violations = checkSessionTurnInvariants(current.state);
    if (violations.length > 0) {
      return {
        visitedCount: visited.size,
        transitionsCount,
        exhausted: false,
        invariantFailure: { trace: current.trace, violations },
        deadlockStates: [],
      };
    }

    const outEdges = adjacency.get(key)!;
    for (const action of actions) {
      const res = stepFn(current.state, action.input(current.state));
      if (!res.ok) continue;
      transitionsCount += 1;
      const nextKey = hashSessionTurnState(res.state);
      outEdges.add(nextKey);
      const nextTrace = [...current.trace, action.label];
      const postViolations = checkSessionTurnInvariants(res.state);
      if (postViolations.length > 0) {
        return {
          visitedCount: visited.size,
          transitionsCount,
          exhausted: false,
          invariantFailure: { trace: nextTrace, violations: postViolations },
          deadlockStates: [],
        };
      }
      if (!visited.has(nextKey)) {
        if (visited.size >= options.maxStates) {
          exhausted = false;
        } else {
          visited.set(nextKey, { state: res.state, trace: nextTrace });
          adjacency.set(nextKey, new Set());
          queue.push(nextKey);
        }
      }
    }
  }

  // Backward reachability for INV-L3 deadlock freedom: every non-terminated state
  // must reach `idle` or `terminated` without getting trapped in an unresolvable phase.
  const goalKeys = new Set<string>();
  for (const [key, entry] of visited) {
    if (entry.state.phase === "idle" || entry.state.phase === "terminated") {
      goalKeys.add(key);
    }
  }
  const reverse = new Map<string, string[]>();
  for (const [fromKey, targets] of adjacency) {
    for (const toKey of targets) {
      const list = reverse.get(toKey);
      if (list) list.push(fromKey);
      else reverse.set(toKey, [fromKey]);
    }
  }
  const canReachGoal = new Set<string>(goalKeys);
  const revQueue = [...goalKeys];
  while (revQueue.length > 0) {
    const target = revQueue.pop()!;
    for (const pred of reverse.get(target) ?? []) {
      if (!canReachGoal.has(pred)) {
        canReachGoal.add(pred);
        revQueue.push(pred);
      }
    }
  }
  const deadlockStates: Array<{ trace: string[]; state: SessionTurnState }> = [];
  if (exhausted) {
    for (const [key, entry] of visited) {
      if (!canReachGoal.has(key)) {
        deadlockStates.push({ trace: entry.trace, state: entry.state });
      }
    }
  }

  return {
    visitedCount: visited.size,
    transitionsCount,
    exhausted,
    invariantFailure: null,
    deadlockStates,
  };
}

describe("Slot 2: Exhaustive Bounded BFS Exploration for SessionTurn FSM", () => {
  it("exhaustively explores the full reachable SessionTurn graph with zero invariant or deadlock violations", () => {
    const report = exploreTurnFsm({ maxStates: 4000, maxOutcomeIterations: 2 });
    expect(report.exhausted).toBe(true);
    expect(report.visitedCount).toBeGreaterThan(20);
    expect(report.invariantFailure).toBeNull();
    expect(report.deadlockStates).toEqual([]);
  });

  it("anti-vacuity: test_neg_effect_before_persist detects skipping pendingPersist barrier", () => {
    const mutantStep: typeof stepSessionTurn = (state, input) => {
      const res = stepSessionTurn(state, input);
      if (res.ok && res.state.pendingPersist && res.state.pendingOp?.kind === "persist") {
        // Corrupt: flip pendingOp to non-persist while pendingPersist=true
        return {
          ...res,
          state: {
            ...res.state,
            pendingOp: { ...res.state.pendingOp, kind: "model" },
          },
        };
      }
      return res;
    };
    const report = exploreTurnFsm({ maxStates: 500, stepFn: mutantStep });
    expect(report.invariantFailure).not.toBeNull();
    expect(report.invariantFailure!.violations.some((v) => v.id === "INV-S4")).toBe(true);
  });

  it("anti-vacuity: test_neg_stale_fence_outcome catches mismatched fence generation on pendingOp", () => {
    const mutantStep: typeof stepSessionTurn = (state, input) => {
      const res = stepSessionTurn(state, input);
      if (res.ok && res.state.pendingOp !== null && input.type === "preflight_outcome") {
        return {
          ...res,
          state: {
            ...res.state,
            pendingOp: { ...res.state.pendingOp, fenceGeneration: res.state.fenceGeneration - 1 },
          },
        };
      }
      return res;
    };
    const report = exploreTurnFsm({ maxStates: 500, stepFn: mutantStep });
    expect(report.invariantFailure).not.toBeNull();
    expect(report.invariantFailure!.violations.some((v) => v.id === "INV-S4")).toBe(true);
  });

  it("anti-vacuity: test_neg_unbounded_outcome_loop detects exceeding maxOutcomeIterations", () => {
    const mutantStep: typeof stepSessionTurn = (state, input) => {
      if (input.type === "outcome_evaluated" && state.phase === "evaluating_outcome") {
        return {
          ok: true,
          state: {
            ...state,
            outcomeIteration: state.maxOutcomeIterations + 1,
          },
          effects: [],
        };
      }
      return stepSessionTurn(state, input);
    };
    const report = exploreTurnFsm({ maxStates: 500, maxOutcomeIterations: 2, stepFn: mutantStep });
    expect(report.invariantFailure).not.toBeNull();
    expect(report.invariantFailure!.violations.some((v) => v.id === "INV-S6")).toBe(true);
  });

  it("anti-vacuity: test_neg_turn_deadlock detects awaiting_tools entered with zero worker calls", () => {
    const mutantStep: typeof stepSessionTurn = (state, input) => {
      const res = stepSessionTurn(state, input);
      if (res.ok && res.state.phase === "awaiting_tools" && !res.state.pendingPersist) {
        return {
          ...res,
          state: {
            ...res.state,
            openWorkerCalls: 0,
          },
        };
      }
      return res;
    };
    const report = exploreTurnFsm({ maxStates: 500, stepFn: mutantStep });
    expect(report.invariantFailure).not.toBeNull();
    expect(report.invariantFailure!.violations.some((v) => v.id === "INV-L3")).toBe(true);
  });
});
