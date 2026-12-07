import { describe, expect, it } from "vitest";
import {
  checkSubagentPoolInvariants,
  checkSubagentTransitionInvariants,
  hashSubagentPoolDiscreteState,
  initialSubagentPoolState,
  isSubagentPoolDrainedAndClosed,
  restoreSubagentFromFacts,
  stepSubagentPool,
  type SubagentFactRecord,
  type SubagentPendingMessage,
  type SubagentPoolInput,
  type SubagentPoolState,
} from "../src/subagent";
import type { InvariantViolation } from "../src/types";

const defaultThreadIds = ["c1", "c2"] as const;
const defaultMsgIds = ["m1"] as const;

interface SubagentBfsReport {
  readonly visitedCount: number;
  readonly transitionsCount: number;
  readonly exhausted: boolean;
  readonly states: ReadonlyMap<string, { readonly state: SubagentPoolState; readonly trace: readonly string[] }>;
  readonly adjacency: ReadonlyMap<string, ReadonlySet<string>>;
  readonly invariantFailure: { readonly trace: readonly string[]; readonly violations: readonly InvariantViolation[] } | null;
}

function nextEnqueueMessage(
  state: SubagentPoolState,
  threadId: string,
  domainMsgIds: readonly string[],
): SubagentPendingMessage | null {
  const child = state.children.get(threadId);
  if (!child || child.pending.length >= domainMsgIds.length) return null;
  const used = new Set(child.pending.map((m) => m.id));
  const id = domainMsgIds.find((candidate) => !used.has(candidate));
  return id ? { id, text: `work_${id}` } : null;
}

function buildDomainInputs(
  state: SubagentPoolState,
  domainThreadIds: readonly string[],
  domainMsgIds: readonly string[],
): Array<{ label: string; input: SubagentPoolInput }> {
  const inputs: Array<{ label: string; input: SubagentPoolInput }> = [
    { label: "create_begin", input: { type: "create_begin" } },
    { label: "create_abort", input: { type: "create_abort" } },
    { label: "parent_abort", input: { type: "parent_abort" } },
  ];

  for (const threadId of domainThreadIds) {
    inputs.push({ label: `create_commit(${threadId})`, input: { type: "create_commit", threadId } });

    const msg = nextEnqueueMessage(state, threadId, domainMsgIds);
    if (msg) {
      inputs.push({ label: `send(${threadId},${msg.id})`, input: { type: "send", threadId, message: msg } });
      inputs.push({ label: `resume(${threadId},${msg.id})`, input: { type: "resume", threadId, message: msg } });
    }
    inputs.push({ label: `resume(${threadId})`, input: { type: "resume", threadId } });
    inputs.push({ label: `interrupt(${threadId})`, input: { type: "interrupt", threadId } });
    inputs.push({ label: `close(${threadId})`, input: { type: "close", threadId } });

    const child = state.children.get(threadId);
    if (child?.activeTurn) {
      const head = child.pending[0];
      if (head) {
        inputs.push({
          label: `deliver(${threadId},${head.id})`,
          input: { type: "turn_message_delivered", threadId, messageId: head.id },
        });
      }
      inputs.push({
        label: `turn_completed(${threadId},ok)`,
        input: {
          type: "turn_completed",
          threadId,
          stopReason: "end_turn",
          aborted: false,
          lastAgentMessage: "done",
        },
      });
      inputs.push({
        label: `turn_completed(${threadId},aborted)`,
        input: {
          type: "turn_completed",
          threadId,
          stopReason: "budget_reached",
          aborted: true,
        },
      });
      inputs.push({
        label: `turn_failed(${threadId},err)`,
        input: {
          type: "turn_failed",
          threadId,
          aborted: false,
          errorMessage: "boom",
        },
      });
      inputs.push({
        label: `turn_failed(${threadId},aborted)`,
        input: {
          type: "turn_failed",
          threadId,
          aborted: true,
        },
      });
      inputs.push({
        label: `turn_yield_paused(${threadId})`,
        input: { type: "turn_yield_paused", threadId },
      });
    }
  }

  return inputs;
}

function exploreSubagentBfs(options: {
  readonly initial: SubagentPoolState;
  readonly maxStates: number;
  readonly threadIds?: readonly string[];
  readonly msgIds?: readonly string[];
  readonly stepFn?: typeof stepSubagentPool;
}): SubagentBfsReport {
  const domainThreadIds = options.threadIds ?? defaultThreadIds;
  const domainMsgIds = options.msgIds ?? defaultMsgIds;
  const stepFn = options.stepFn ?? stepSubagentPool;
  const states = new Map<string, { state: SubagentPoolState; trace: string[] }>();
  const adjacency = new Map<string, Set<string>>();
  const queue: string[] = [];

  const startKey = hashSubagentPoolDiscreteState(options.initial);
  states.set(startKey, { state: options.initial, trace: [] });
  adjacency.set(startKey, new Set());
  queue.push(startKey);

  let transitionsCount = 0;
  let head = 0;
  let exhausted = true;

  while (head < queue.length) {
    const key = queue[head++]!;
    const current = states.get(key)!;
    const preViolations = checkSubagentPoolInvariants(current.state);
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
    for (const action of buildDomainInputs(current.state, domainThreadIds, domainMsgIds)) {
      const res = stepFn(current.state, action.input);
      const transViolations = checkSubagentTransitionInvariants(current.state, action.input, res);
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
      const nextKey = hashSubagentPoolDiscreteState(res.state);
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

describe("Slot 2: SubagentPool bounded BFS explorer & INV-L7 liveness", () => {
  it("exhausts bounded 2-child maxConcurrent=1 pool and preserves INV-S10 and INV-L7", () => {
    const report = exploreSubagentBfs({
      initial: initialSubagentPoolState(1),
      maxStates: 25_000,
    });

    expect(report.invariantFailure).toBeNull();
    expect(report.exhausted).toBe(true);
    expect(report.visitedCount).toBeGreaterThan(200);

    // Liveness 1: every reachable state can quiesce and close all children cleanly (INV-L7).
    const drainedGoals = new Set<string>();
    for (const [key, node] of report.states.entries()) {
      if (isSubagentPoolDrainedAndClosed(node.state)) {
        drainedGoals.add(key);
      }
    }
    expect(drainedGoals.size).toBeGreaterThan(0);
    const reachesDrain = backwardReachable(report.adjacency, drainedGoals);
    expect(reachesDrain.size).toBe(report.visitedCount);

    // Liveness 2: every child that still has pending messages and is not closed/aborted can reach an empty pending queue.
    const emptyPendingGoals = new Set<string>();
    for (const [key, node] of report.states.entries()) {
      const allQueuesDrained = [...node.state.children.values()].every((c) => c.pending.length === 0);
      if (allQueuesDrained && node.state.pendingCreates === 0) {
        emptyPendingGoals.add(key);
      }
    }
    const reachesQueueDrain = backwardReachable(report.adjacency, emptyPendingGoals);
    for (const [key, node] of report.states.entries()) {
      if (node.state.parentAborted) continue;
      expect(reachesQueueDrain.has(key), `state failed queue drain: ${node.trace.join(" -> ")}`).toBe(true);
    }
  });

  it("exhausts single-child 2-message FIFO queue state space and preserves INV-S10 and INV-L7", () => {
    const report = exploreSubagentBfs({
      initial: initialSubagentPoolState(1),
      maxStates: 5_000,
      threadIds: ["c1"],
      msgIds: ["m1", "m2"],
    });

    expect(report.invariantFailure).toBeNull();
    expect(report.exhausted).toBe(true);
    expect(report.visitedCount).toBeGreaterThan(50);

    const drainedGoals = new Set<string>();
    for (const [key, node] of report.states.entries()) {
      if (isSubagentPoolDrainedAndClosed(node.state)) drainedGoals.add(key);
    }
    expect(backwardReachable(report.adjacency, drainedGoals).size).toBe(report.visitedCount);
  });
});

describe("Stage 4 Anti-Vacuity Negative Fault-Injection Tests (Subagent)", () => {
  it("test_neg_subagent_over_capacity: catches capacity overflow on create/send and rejects in transition [INV-S10]", () => {
    const base = initialSubagentPoolState(1);
    const b1 = stepSubagentPool(base, { type: "create_begin" });
    expect(b1.ok).toBe(true);
    if (!b1.ok) return;

    // A second concurrent create_begin fails closed.
    expect(stepSubagentPool(b1.state, { type: "create_begin" })).toMatchObject({
      ok: false,
      reason: "concurrency_limit_reached",
    });

    const c1 = stepSubagentPool(b1.state, { type: "create_commit", threadId: "c1" });
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;

    // Inject two active children with maxConcurrent=1 -> trips INV-S10.
    const overCapacity: SubagentPoolState = {
      maxConcurrent: 1,
      pendingCreates: 0,
      parentAborted: false,
      children: new Map([
        ["c1", { threadId: "c1", status: "running", activeTurn: true, paused: false, pending: [] }],
        ["c2", { threadId: "c2", status: "running", activeTurn: true, paused: false, pending: [] }],
      ]),
    };
    expect(checkSubagentPoolInvariants(overCapacity).some((v) => v.id === "INV-S10")).toBe(true);
  });

  it("test_neg_send_to_closed_subagent: rejects send to closed child and catches mutant bypass [INV-S10]", () => {
    const closedPool: SubagentPoolState = {
      maxConcurrent: 4,
      pendingCreates: 0,
      parentAborted: false,
      children: new Map([
        ["c1", { threadId: "c1", status: "closed", activeTurn: false, paused: true, pending: [] }],
      ]),
    };

    const res = stepSubagentPool(closedPool, {
      type: "send",
      threadId: "c1",
      message: { id: "m1", text: "hi" },
    });
    expect(res).toMatchObject({ ok: false, reason: "closed" });

    // Fault-inject send succeeding on a closed child.
    const violations = checkSubagentTransitionInvariants(
      closedPool,
      { type: "send", threadId: "c1", message: { id: "m1", text: "hi" } },
      {
        ok: true,
        state: {
          ...closedPool,
          children: new Map([
            ["c1", { threadId: "c1", status: "running", activeTurn: true, paused: false, pending: [{ id: "m1", text: "hi" }] }],
          ]),
        },
        effects: [{ type: "start_turn", threadId: "c1" }],
      },
    );
    expect(violations.some((v) => v.id === "INV-S10")).toBe(true);
  });

  it("test_neg_restored_running_active_turn: restores stale running fact as interrupted inactive and detects corrupted activeTurn [INV-S10]", () => {
    const facts: SubagentFactRecord[] = [
      { type: "message_sent", id: "m1", toThreadId: "c1", text: "old" },
      { type: "message_received", threadId: "c1", fromMessageId: "m1" },
      { type: "running", threadId: "c1" },
    ];
    const restored = restoreSubagentFromFacts("c1", facts);
    expect(restored.status).toBe("interrupted");
    expect(restored.activeTurn).toBe(false);
    expect(restored.pending).toEqual([]);

    // Injecting activeTurn=true after restore (or activeTurn !== status === "running") fails INV-S10.
    const corrupted: SubagentPoolState = {
      maxConcurrent: 2,
      pendingCreates: 0,
      parentAborted: false,
      children: new Map([
        ["c1", { ...restored, activeTurn: true }],
      ]),
    };
    expect(checkSubagentPoolInvariants(corrupted).some((v) => v.id === "INV-S10")).toBe(true);
  });

  it("test_neg_failed_subagent_infinite_loop: non-aborted turn_failed stops active loop while retaining queued input [INV-S10]", () => {
    const runningWithQueue: SubagentPoolState = {
      maxConcurrent: 2,
      pendingCreates: 0,
      parentAborted: false,
      children: new Map([
        ["c1", { threadId: "c1", status: "running", activeTurn: true, paused: false, pending: [{ id: "m2", text: "next" }] }],
      ]),
    };

    const res = stepSubagentPool(runningWithQueue, {
      type: "turn_failed",
      threadId: "c1",
      aborted: false,
      errorMessage: "boom",
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.state.children.get("c1")).toMatchObject({
        status: "failed",
        activeTurn: false,
        pending: [{ id: "m2", text: "next" }],
      });
    }

    // Mutant that keeps activeTurn=true on failure trips INV-S10.
    const badResult = checkSubagentTransitionInvariants(
      runningWithQueue,
      { type: "turn_failed", threadId: "c1", aborted: false, errorMessage: "boom" },
      {
        ok: true,
        state: runningWithQueue,
        effects: [],
      },
    );
    expect(badResult.some((v) => v.id === "INV-S10")).toBe(true);
  });

  it("test_neg_subagent_drain_deadlock: detects active unpaused child after parent_abort and unreachable close mutant [INV-L7]", () => {
    const unpausedAfterParentAbort: SubagentPoolState = {
      maxConcurrent: 2,
      pendingCreates: 0,
      parentAborted: true,
      children: new Map([
        ["c1", { threadId: "c1", status: "running", activeTurn: true, paused: false, pending: [{ id: "m1", text: "stuck" }] }],
      ]),
    };
    expect(checkSubagentPoolInvariants(unpausedAfterParentAbort).some((v) => v.id === "INV-L7")).toBe(true);

    // Mutant BFS where `close` is disabled cannot converge to drained-closed state.
    const buggyStep: typeof stepSubagentPool = (state, input) => {
      if (input.type === "close") {
        return { ok: false, reason: "closed", state };
      }
      return stepSubagentPool(state, input);
    };
    const report = exploreSubagentBfs({
      initial: initialSubagentPoolState(1),
      maxStates: 25_000,
      stepFn: buggyStep,
    });
    const drainedGoals = new Set<string>();
    for (const [key, node] of report.states.entries()) {
      if (isSubagentPoolDrainedAndClosed(node.state)) {
        drainedGoals.add(key);
      }
    }
    const reachesDrain = backwardReachable(report.adjacency, drainedGoals);
    expect(reachesDrain.size).toBeLessThan(report.visitedCount);
  });
});
