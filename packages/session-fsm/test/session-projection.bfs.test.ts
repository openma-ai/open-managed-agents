import { describe, expect, it } from "vitest";
import {
  checkSessionProjectionFsmInvariants,
  hashSessionProjectionDiscreteState,
  initialSessionProjectionFsmState,
  stepSessionProjection,
  type SessionProjectionFsmInput,
  type SessionProjectionFsmState,
} from "../src/session-projection";
import type { InvariantViolation } from "../src/types";

interface BfsTransition<S, I> {
  readonly label: string;
  readonly input: (state: S) => I;
}

interface BfsReport<S> {
  readonly visitedCount: number;
  readonly transitionsCount: number;
  readonly invariantFailure: { readonly trace: string[]; readonly violations: readonly InvariantViolation[] } | null;
  readonly deadlockStates: Array<{ readonly trace: string[]; readonly state: S }>;
}

function exploreProjectionFsm(options: {
  maxStates: number;
  stepFn?: typeof stepSessionProjection;
}): BfsReport<SessionProjectionFsmState> {
  const stepFn = options.stepFn ?? stepSessionProjection;
  const scope = { workspaceId: "ws_bfs", sessionId: "sess_bfs", threadId: "sthr_primary" };
  const initial = initialSessionProjectionFsmState(scope);

  const visited = new Map<string, { state: SessionProjectionFsmState; trace: string[]; depth: number }>();
  const adjacency = new Map<string, Set<string>>();
  const queue: string[] = [];

  const startKey = hashSessionProjectionDiscreteState(initial);
  visited.set(startKey, { state: initial, trace: [], depth: 0 });
  adjacency.set(startKey, new Set());
  queue.push(startKey);

  const nextSeq = (s: SessionProjectionFsmState) => s.projection.thread.appliedSeq + 1;
  const activeGen = (s: SessionProjectionFsmState) => s.claim?.generation ?? s.claimGeneration;

  const actions: Array<BfsTransition<SessionProjectionFsmState, SessionProjectionFsmInput>> = [
    {
      label: "user.message",
      input: (s) => ({ type: "event_committed", event: { seq: nextSeq(s), type: "user.message", processedAtMs: 100 } }),
    },
    {
      label: "user.define_outcome",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), id: "out_ev", type: "user.define_outcome", outcome_id: "out_1", defineOutcomeTriggersTurn: true, processedAtMs: 100 },
      }),
    },
    {
      label: "status.running",
      input: (s) => ({ type: "event_committed", event: { seq: nextSeq(s), type: "session.status_running" } }),
    },
    {
      label: "tool_use(c1,allow)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), id: "c1", type: "agent.tool_use", name: "bash", evaluated_permission: "allow" },
      }),
    },
    {
      label: "tool_use(c1,ask)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), id: "c1", type: "agent.tool_use", name: "bash", evaluated_permission: "ask" },
      }),
    },
    {
      label: "mcp_tool_use(c2,ask)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), id: "c2", type: "agent.mcp_tool_use", name: "mcp_x", evaluated_permission: "ask" },
      }),
    },
    {
      label: "custom_tool_use(c2)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), id: "c2", type: "agent.custom_tool_use", name: "ask_user" },
      }),
    },
    {
      label: "tool_held(c1)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), type: "agent.tool_held", tool_use_id: "c1", external_handle: "job_1" },
      }),
    },
    {
      label: "confirm(c1,allow)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), type: "user.tool_confirmation", tool_use_id: "c1", result: "allow" },
      }),
    },
    {
      label: "confirm(c1,deny)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), type: "user.tool_confirmation", tool_use_id: "c1", result: "deny", processedAtMs: 100 },
      }),
    },
    {
      label: "confirm(c2,allow)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), type: "user.tool_confirmation", tool_use_id: "c2", result: "allow" },
      }),
    },
    {
      label: "user_tool_result(c1)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), type: "user.tool_result", tool_use_id: "c1", processedAtMs: 100 },
      }),
    },
    {
      label: "tool_result(c1)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), type: "agent.tool_result", tool_use_id: "c1", processedAtMs: 100 },
      }),
    },
    {
      label: "mcp_result(c2)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), type: "agent.mcp_tool_result", mcp_tool_use_id: "c2", processedAtMs: 100 },
      }),
    },
    {
      label: "custom_result(c2)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), type: "user.custom_tool_result", custom_tool_use_id: "c2", processedAtMs: 100 },
      }),
    },
    {
      label: "warning_unknown(c1)",
      input: (s) => ({
        type: "event_committed",
        event: {
          seq: nextSeq(s),
          type: "session.warning",
          source: "tool_outcome_unknown",
          details: { tool_use_id: "c1", retry_request_id: "c1", outcome: "dispatched_unknown" },
        },
      }),
    },
    {
      label: "outcome_eval(needs_revision)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), type: "span.outcome_evaluation_end", outcome_id: "out_1", result: "needs_revision", processedAtMs: 100 },
      }),
    },
    {
      label: "outcome_eval(satisfied)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), type: "span.outcome_evaluation_end", outcome_id: "out_1", result: "satisfied" },
      }),
    },
    {
      label: "user.interrupt",
      input: (s) => ({ type: "event_committed", event: { seq: nextSeq(s), type: "user.interrupt" } }),
    },
    {
      label: "idle(end_turn)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), type: "session.status_idle", stop_reason: { type: "end_turn" } },
      }),
    },
    {
      label: "idle(requires_action)",
      input: (s) => ({
        type: "event_committed",
        event: { seq: nextSeq(s), type: "session.status_idle", stop_reason: { type: "requires_action" } },
      }),
    },
    {
      label: "terminated",
      input: (s) => ({ type: "event_committed", event: { seq: nextSeq(s), type: "session.status_terminated" } }),
    },
    {
      label: "claim(ownerA)",
      input: () => ({ type: "claim_requested", ownerId: "ownerA", attemptId: "att_a", nowMs: 100, leaseTtlMs: 50 }),
    },
    {
      label: "claim_after_expiry(ownerB)",
      input: () => ({ type: "claim_requested", ownerId: "ownerB", attemptId: "att_b", nowMs: 200, leaseTtlMs: 50 }),
    },
    {
      label: "renew(ownerA)",
      input: (s) => ({ type: "lease_renewed", ownerId: "ownerA", attemptId: "att_a", generation: activeGen(s), nowMs: 120, leaseTtlMs: 50 }),
    },
    {
      label: "lease_expired",
      input: () => ({ type: "lease_expired", nowMs: 200 }),
    },
    {
      label: "settle(ownerA,none)",
      input: (s) => ({ type: "claim_settled", ownerId: "ownerA", attemptId: "att_a", generation: activeGen(s), nextReadyKind: "none" }),
    },
    {
      label: "settle(ownerA,model)",
      input: (s) => ({ type: "claim_settled", ownerId: "ownerA", attemptId: "att_a", generation: activeGen(s), nextReadyKind: "model", nextReadyAtMs: 100 }),
    },
    {
      label: "settle(ownerB,none)",
      input: (s) => ({ type: "claim_settled", ownerId: "ownerB", attemptId: "att_b", generation: activeGen(s), nextReadyKind: "none" }),
    },
    {
      label: "stale_seq_event",
      input: (s) => ({ type: "event_committed", event: { seq: Math.max(0, s.projection.thread.appliedSeq), type: "user.message" } }),
    },
    {
      label: "stale_fence_settle",
      input: (s) => ({ type: "claim_settled", ownerId: "ownerA", attemptId: "att_a", generation: Math.max(0, activeGen(s) - 1), nextReadyKind: "none" }),
    },
  ];

  let transitionsCount = 0;
  let head = 0;
  while (head < queue.length) {
    const key = queue[head++]!;
    const current = visited.get(key)!;
    const violations = checkSessionProjectionFsmInvariants(current.state);
    if (violations.length > 0) {
      return {
        visitedCount: visited.size,
        transitionsCount,
        invariantFailure: { trace: current.trace, violations },
        deadlockStates: [],
      };
    }

    const outEdges = adjacency.get(key)!;
    for (const action of actions) {
      const res = stepFn(current.state, action.input(current.state));
      if (!res.ok) continue;
      transitionsCount += 1;
      const nextKey = hashSessionProjectionDiscreteState(res.state);
      outEdges.add(nextKey);
      const nextTrace = [...current.trace, action.label];
      const postViolations = checkSessionProjectionFsmInvariants(res.state);
      if (postViolations.length > 0) {
        return {
          visitedCount: visited.size,
          transitionsCount,
          invariantFailure: { trace: nextTrace, violations: postViolations },
          deadlockStates: [],
        };
      }
      if (!visited.has(nextKey) && visited.size < options.maxStates) {
        visited.set(nextKey, { state: res.state, trace: nextTrace, depth: current.depth + 1 });
        adjacency.set(nextKey, new Set());
        queue.push(nextKey);
      }
    }
  }

  // Backward reachability check for INV-L1 / INV-L2 deadlock freedom:
  // Every explored state with un-saturated queue budget must be able to reach an unclaimed
  // quiescent state (`idle` or `terminated` with `claim === null` and `readyKind === 'none'`).
  const goalKeys = new Set<string>();
  for (const [key, entry] of visited) {
    const t = entry.state.projection.thread;
    if ((t.phase === "idle" || t.phase === "terminated") && entry.state.claim === null && t.readyKind === "none") {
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
  const deadlockStates: Array<{ trace: string[]; state: SessionProjectionFsmState }> = [];
  for (const [key, entry] of visited) {
    if (!canReachGoal.has(key)) {
      deadlockStates.push({ trace: entry.trace, state: entry.state });
    }
  }

  return {
    visitedCount: visited.size,
    transitionsCount,
    invariantFailure: null,
    deadlockStates,
  };
}

describe("Slot 2: Bounded BFS State Exploration for SessionProjection FSM", () => {
  it("explores reachable discrete state graph with zero invariant or liveness violations", () => {
    const report = exploreProjectionFsm({ maxStates: 2500 });
    expect(report.visitedCount).toBeGreaterThan(150);
    expect(report.invariantFailure).toBeNull();
    expect(report.deadlockStates).toEqual([]);
  });

  it("anti-vacuity: test_neg_resurrect_terminated detects resurrecting a terminated thread", () => {
    const mutantStep: typeof stepSessionProjection = (state, input) => {
      const res = stepSessionProjection(state, input);
      if (
        res.ok
        && input.type === "event_committed"
        && input.event.type === "agent.tool_use"
        && state.projection.thread.phase === "terminated"
      ) {
        return {
          ...res,
          state: {
            ...res.state,
            projection: {
              ...res.state.projection,
              thread: {
                ...res.state.projection.thread,
                readyKind: "model",
              },
            },
          },
        };
      }
      return res;
    };
    const report = exploreProjectionFsm({ maxStates: 600, stepFn: mutantStep });
    expect(report.invariantFailure).not.toBeNull();
    expect(report.invariantFailure!.violations.some((v) => v.id === "INV-S4")).toBe(true);
    expect(report.invariantFailure!.trace.length).toBeGreaterThan(0);
  });

  it("anti-vacuity: test_neg_open_call_phase_drift detects missing parked_worker reconciliation", () => {
    const mutantStep: typeof stepSessionProjection = (state, input) => {
      const res = stepSessionProjection(state, input);
      if (res.ok && input.type === "event_committed" && input.event.type === "agent.tool_use") {
        // Inject drift: open worker count incremented, but phase left as running
        if (res.state.projection.thread.openWorkerCount > 0) {
          res.state.projection.thread.phase = "running";
        }
      }
      return res;
    };
    const report = exploreProjectionFsm({ maxStates: 600, stepFn: mutantStep });
    expect(report.invariantFailure).not.toBeNull();
    expect(report.invariantFailure!.violations.some((v) => v.id === "INV-S2")).toBe(true);
  });

  it("anti-vacuity: test_neg_stale_fence_settle catches stale fence settlement bypassing generation check", () => {
    const mutantStep: typeof stepSessionProjection = (state, input) => {
      if (input.type === "claim_settled" && state.claim !== null && input.generation !== state.claim.generation) {
        // Corrupt: allow stale generation to wipe active claim
        return {
          ok: true,
          state: { ...state, claim: { ...state.claim, generation: state.claim.generation + 1 } },
          effects: [],
        };
      }
      return stepSessionProjection(state, input);
    };
    const report = exploreProjectionFsm({ maxStates: 600, stepFn: mutantStep });
    expect(report.invariantFailure).not.toBeNull();
    expect(report.invariantFailure!.violations.some((v) => v.id === "INV-S3")).toBe(true);
  });

  it("anti-vacuity: test_neg_seq_regression catches monotonic appliedSeq regression", () => {
    const mutantStep: typeof stepSessionProjection = (state, input) => {
      const res = stepSessionProjection(state, input);
      if (res.ok && input.type === "event_committed" && res.state.projection.thread.lastStatusSeq > 0) {
        res.state.projection.thread.appliedSeq = res.state.projection.thread.lastStatusSeq - 1;
      }
      return res;
    };
    const report = exploreProjectionFsm({ maxStates: 600, stepFn: mutantStep });
    expect(report.invariantFailure).not.toBeNull();
    expect(report.invariantFailure!.violations.some((v) => v.id === "INV-S1")).toBe(true);
  });
});
