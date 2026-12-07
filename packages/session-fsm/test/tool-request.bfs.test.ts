import { describe, expect, it } from "vitest";
import {
  checkPublishableSelectionInvariants,
  checkToolRequestPoolInvariants,
  hashToolRequestPoolDiscreteState,
  initialToolRequestPoolState,
  selectPublishableItems,
  stepToolRequestPool,
  toolRequestFenceFromClaim,
  type ToolRequestPoolInput,
  type ToolRequestPoolState,
  type ToolRequestRecord,
} from "../src/tool-request";
import type { InvariantViolation } from "../src/types";

interface ToolRequestBfsAction {
  readonly label: string;
  readonly input: (state: ToolRequestPoolState) => ToolRequestPoolInput;
}

interface ToolRequestBfsReport {
  readonly visitedCount: number;
  readonly transitionsCount: number;
  readonly exhausted: boolean;
  readonly invariantFailure: { readonly trace: string[]; readonly violations: readonly InvariantViolation[] } | null;
  readonly deadlockStates: Array<{ readonly trace: string[]; readonly state: ToolRequestPoolState }>;
}

function monotonicNowMs(state: ToolRequestPoolState, fallbackMs = 100): number {
  let max = fallbackMs;
  for (const req of state.requests.values()) {
    if (req.createdAtMs > max) max = req.createdAtMs;
    if (req.availableAtMs > max) max = req.availableAtMs;
    if (req.claim !== null && req.claim.claimedAtMs > max) max = req.claim.claimedAtMs;
    if (req.result !== null && req.result.completedAtMs > max) max = req.result.completedAtMs;
  }
  return max;
}

function maxClaimExpiryMs(state: ToolRequestPoolState, fallbackMs = 100): number {
  let max = monotonicNowMs(state, fallbackMs);
  for (const req of state.requests.values()) {
    if (req.claim !== null && req.claim.leaseExpiresAtMs > max) {
      max = req.claim.leaseExpiresAtMs;
    }
  }
  return max;
}

function isTerminalQuiescent(state: ToolRequestPoolState): boolean {
  for (const req of state.requests.values()) {
    if (req.state === "queued" || req.state === "claimed") return false;
    if (req.state === "completed" && (req.result === null || req.result.publishedAtMs === null)) {
      return false;
    }
  }
  return true;
}

function exploreToolRequestFsm(options: {
  readonly initial: ToolRequestPoolState;
  readonly actions: readonly ToolRequestBfsAction[];
  readonly maxStates: number;
  readonly stepFn?: typeof stepToolRequestPool;
}): ToolRequestBfsReport {
  const stepFn = options.stepFn ?? stepToolRequestPool;
  const visited = new Map<string, { state: ToolRequestPoolState; trace: string[] }>();
  const adjacency = new Map<string, Set<string>>();
  const queue: string[] = [];

  const startKey = hashToolRequestPoolDiscreteState(options.initial);
  visited.set(startKey, { state: options.initial, trace: [] });
  adjacency.set(startKey, new Set());
  queue.push(startKey);

  let transitionsCount = 0;
  let head = 0;
  let exhausted = true;

  while (head < queue.length) {
    const key = queue[head++]!;
    const current = visited.get(key)!;
    const preViolations = checkToolRequestPoolInvariants(current.state);
    if (preViolations.length > 0) {
      return {
        visitedCount: visited.size,
        transitionsCount,
        exhausted: false,
        invariantFailure: { trace: current.trace, violations: preViolations },
        deadlockStates: [],
      };
    }

    const outEdges = adjacency.get(key)!;
    for (const action of options.actions) {
      const res = stepFn(current.state, action.input(current.state));
      if (!res.ok) continue;
      transitionsCount += 1;
      const nextKey = hashToolRequestPoolDiscreteState(res.state);
      outEdges.add(nextKey);
      const nextTrace = [...current.trace, action.label];
      const postViolations = checkToolRequestPoolInvariants(res.state);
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
          continue;
        }
        visited.set(nextKey, { state: res.state, trace: nextTrace });
        adjacency.set(nextKey, new Set());
        queue.push(nextKey);
      }
    }
  }

  // Backward reachability for INV-L4: every visited state must reach a terminal quiescent state
  // where all enqueued requests are cancelled or completed+published.
  const goalKeys = new Set<string>();
  for (const [key, entry] of visited) {
    if (isTerminalQuiescent(entry.state)) {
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

  const deadlockStates: Array<{ trace: string[]; state: ToolRequestPoolState }> = [];
  for (const [key, entry] of visited) {
    if (!canReachGoal.has(key)) {
      deadlockStates.push({ trace: entry.trace, state: entry.state });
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

function buildMixedExclusiveScenarioActions(): ToolRequestBfsAction[] {
  const scope = { workspaceId: "ws_bfs", sessionId: "sess_bfs" };
  const fakeFence = (requestId: string) => ({
    requestId,
    workspaceId: scope.workspaceId,
    sessionId: scope.sessionId,
    attemptId: "stale-att",
    ownerId: "w_stale",
    generation: 1,
    leaseExpiresAtMs: 150,
  });

  return [
    {
      label: "enqueue(r_mut:exclusive)",
      input: () => ({
        type: "enqueue",
        id: "r_mut",
        idempotencyKey: "k_mut",
        ...scope,
        sessionThreadId: "sthr_primary",
        toolUseId: "tu_mut",
        toolName: "bash",
        payloadFingerprint: "fp_mut",
        concurrency: "exclusive",
        createdAtMs: 100,
      }),
    },
    {
      label: "enqueue(r_read:parallel_safe)",
      input: () => ({
        type: "enqueue",
        id: "r_read",
        idempotencyKey: "k_read",
        ...scope,
        sessionThreadId: "sthr_primary",
        toolUseId: "tu_read",
        toolName: "read",
        payloadFingerprint: "fp_read",
        concurrency: "parallel_safe",
        resourceKey: "file:/workspace/a.txt",
        createdAtMs: 101,
      }),
    },
    {
      label: "poll(w1,limit=2)",
      input: (s) => ({
        type: "poll",
        workerId: "w1",
        nowMs: monotonicNowMs(s, 100),
        leaseTtlMs: 50,
        limit: 2,
      }),
    },
    {
      label: "poll_after_expiry(w2,limit=2)",
      input: (s) => ({
        type: "poll",
        workerId: "w2",
        nowMs: maxClaimExpiryMs(s, 100),
        leaseTtlMs: 50,
        limit: 2,
      }),
    },
    {
      label: "reclaim_expired",
      input: (s) => ({
        type: "reclaim_expired",
        nowMs: maxClaimExpiryMs(s, 100),
      }),
    },
    {
      label: "renew(r_mut)",
      input: (s) => {
        const req = s.requests.get("r_mut");
        const fence = req ? toolRequestFenceFromClaim(req) : null;
        return {
          type: "renew",
          fence: fence ?? fakeFence("r_mut"),
          renewedAtMs: (req?.claim?.claimedAtMs ?? 100) + 20,
          leaseTtlMs: 50,
        };
      },
    },
    {
      label: "renew(r_read)",
      input: (s) => {
        const req = s.requests.get("r_read");
        const fence = req ? toolRequestFenceFromClaim(req) : null;
        return {
          type: "renew",
          fence: fence ?? fakeFence("r_read"),
          renewedAtMs: (req?.claim?.claimedAtMs ?? 100) + 20,
          leaseTtlMs: 50,
        };
      },
    },
    {
      label: "complete(r_mut)",
      input: (s) => {
        const req = s.requests.get("r_mut");
        const fence = req ? toolRequestFenceFromClaim(req) : null;
        return {
          type: "complete",
          fence: fence ?? fakeFence("r_mut"),
          status: "succeeded",
          isError: false,
          completedAtMs: (req?.claim?.claimedAtMs ?? 100) + 30,
        };
      },
    },
    {
      label: "complete(r_read)",
      input: (s) => {
        const req = s.requests.get("r_read");
        const fence = req ? toolRequestFenceFromClaim(req) : null;
        return {
          type: "complete",
          fence: fence ?? fakeFence("r_read"),
          status: "succeeded",
          isError: false,
          completedAtMs: (req?.claim?.claimedAtMs ?? 100) + 30,
        };
      },
    },
    {
      label: "stale_complete(r_read)",
      input: (s) => {
        const req = s.requests.get("r_read");
        const fence = req ? toolRequestFenceFromClaim(req) : null;
        return {
          type: "complete",
          fence: fence
            ? { ...fence, generation: Math.max(0, fence.generation - 1) }
            : fakeFence("r_read"),
          status: "succeeded",
          isError: false,
          completedAtMs: (req?.claim?.claimedAtMs ?? 100) + 30,
        };
      },
    },
    {
      label: "cancel(r_read)",
      input: (s) => {
        const req = s.requests.get("r_read");
        const fence = req ? toolRequestFenceFromClaim(req) : null;
        return {
          type: "cancel",
          requestId: "r_read",
          cancelledAtMs: (req?.claim?.claimedAtMs ?? 100) + 10,
          ...(fence ? { fence } : {}),
        };
      },
    },
    {
      label: "cancel_session",
      input: (s) => ({
        type: "cancel_session",
        ...scope,
        cancelledAtMs: monotonicNowMs(s, 100) + 40,
      }),
    },
    {
      label: "mark_published(publishable)",
      input: (s) => {
        const next = selectPublishableItems(
          [...s.requests.values()],
          (r) => r.state === "completed" && r.result !== null && r.result.publishedAtMs === null,
          { limit: 1 },
        )[0];
        return {
          type: "mark_published",
          requestId: next?.id ?? "nonexistent",
          publishedAtMs: 1000,
        };
      },
    },
  ];
}

function buildResourceContainmentScenarioActions(): ToolRequestBfsAction[] {
  const scope = { workspaceId: "ws_bfs2", sessionId: "sess_bfs2" };
  const fakeFence = (requestId: string) => ({
    requestId,
    workspaceId: scope.workspaceId,
    sessionId: scope.sessionId,
    attemptId: "stale-att",
    ownerId: "w_stale",
    generation: 1,
    leaseExpiresAtMs: 150,
  });

  const completeAction = (id: string): ToolRequestBfsAction => ({
    label: `complete(${id})`,
    input: (s) => {
      const req = s.requests.get(id);
      const fence = req ? toolRequestFenceFromClaim(req) : null;
      return {
        type: "complete",
        fence: fence ?? fakeFence(id),
        status: "succeeded",
        isError: false,
        completedAtMs: (req?.claim?.claimedAtMs ?? 100) + 25,
      };
    },
  });

  return [
    {
      label: "enqueue(wa:resource_serial/a)",
      input: () => ({
        type: "enqueue",
        id: "wa",
        idempotencyKey: "k_wa",
        ...scope,
        toolUseId: "tu_wa",
        toolName: "write",
        payloadFingerprint: "fp_wa",
        concurrency: "resource_serial",
        resourceKey: "file:/workspace/a.txt",
        createdAtMs: 100,
      }),
    },
    {
      label: "enqueue(wb:resource_serial/b)",
      input: () => ({
        type: "enqueue",
        id: "wb",
        idempotencyKey: "k_wb",
        ...scope,
        toolUseId: "tu_wb",
        toolName: "write",
        payloadFingerprint: "fp_wb",
        concurrency: "resource_serial",
        resourceKey: "file:/workspace/b.txt",
        createdAtMs: 101,
      }),
    },
    {
      label: "enqueue(gdir:parallel_safe/dir)",
      input: () => ({
        type: "enqueue",
        id: "gdir",
        idempotencyKey: "k_gdir",
        ...scope,
        toolUseId: "tu_gdir",
        toolName: "grep",
        payloadFingerprint: "fp_gdir",
        concurrency: "parallel_safe",
        resourceKey: "dir:/workspace",
        createdAtMs: 102,
      }),
    },
    {
      label: "poll(w1,limit=3)",
      input: (s) => ({
        type: "poll",
        workerId: "w1",
        nowMs: monotonicNowMs(s, 100),
        leaseTtlMs: 50,
        limit: 3,
      }),
    },
    {
      label: "poll_after_expiry(w2,limit=3)",
      input: (s) => ({
        type: "poll",
        workerId: "w2",
        nowMs: maxClaimExpiryMs(s, 100),
        leaseTtlMs: 50,
        limit: 3,
      }),
    },
    completeAction("wa"),
    completeAction("wb"),
    completeAction("gdir"),
    {
      label: "reclaim_expired",
      input: (s) => ({
        type: "reclaim_expired",
        nowMs: maxClaimExpiryMs(s, 100),
      }),
    },
    {
      label: "mark_published(publishable)",
      input: (s) => {
        const next = selectPublishableItems(
          [...s.requests.values()],
          (r) => r.state === "completed" && r.result !== null && r.result.publishedAtMs === null,
          { limit: 1 },
        )[0];
        return {
          type: "mark_published",
          requestId: next?.id ?? "nonexistent",
          publishedAtMs: 1000,
        };
      },
    },
  ];
}

describe("Slot 2: Bounded BFS State Exploration for ToolRequest FSM", () => {
  it("explores mixed exclusive + parallel_safe lifecycle with zero INV-S5, INV-S7, or INV-L4 deadlock violations", () => {
    const report = exploreToolRequestFsm({
      initial: initialToolRequestPoolState({ maxAttempts: 2, maxSessionConcurrency: 2 }),
      actions: buildMixedExclusiveScenarioActions(),
      maxStates: 2500,
    });
    expect(report.exhausted).toBe(true);
    expect(report.visitedCount).toBeGreaterThan(25);
    expect(report.invariantFailure).toBeNull();
    expect(report.deadlockStates).toEqual([]);
  });

  it("explores disjoint resource_serial + overlapping dir containment with maxSessionConcurrency=2", () => {
    const report = exploreToolRequestFsm({
      initial: initialToolRequestPoolState({ maxAttempts: 2, maxSessionConcurrency: 2 }),
      actions: buildResourceContainmentScenarioActions(),
      maxStates: 2500,
    });
    expect(report.exhausted).toBe(true);
    expect(report.visitedCount).toBeGreaterThan(20);
    expect(report.invariantFailure).toBeNull();
    expect(report.deadlockStates).toEqual([]);
  });

  it("anti-vacuity: test_neg_mutating_requeue_on_expiry catches mutating request returning to queued", () => {
    const mutantStep: typeof stepToolRequestPool = (state, input) => {
      const res = stepToolRequestPool(state, input);
      if (res.ok && (input.type === "reclaim_expired" || input.type === "poll")) {
        const mut = res.state.requests.get("r_mut");
        if (mut && mut.state === "completed" && mut.result?.outcome === "dispatched_unknown") {
          const corrupted: ToolRequestRecord = {
            ...mut,
            state: "queued",
            result: null,
            claim: null,
            availableAtMs: mut.createdAtMs,
          };
          const next = new Map(res.state.requests);
          next.set(corrupted.id, corrupted);
          return { ...res, state: { ...res.state, requests: next } };
        }
      }
      return res;
    };
    const report = exploreToolRequestFsm({
      initial: initialToolRequestPoolState({ maxAttempts: 2 }),
      actions: buildMixedExclusiveScenarioActions(),
      maxStates: 600,
      stepFn: mutantStep,
    });
    expect(report.invariantFailure).not.toBeNull();
    expect(report.invariantFailure!.violations.some((v) => v.id === "INV-S7")).toBe(true);
  });

  it("anti-vacuity: test_neg_overlapping_exclusive_claim catches claiming while exclusive request is active", () => {
    const mutantStep: typeof stepToolRequestPool = (state, input) => {
      const res = stepToolRequestPool(state, input);
      if (res.ok && input.type === "poll") {
        const mut = res.state.requests.get("r_mut");
        const read = res.state.requests.get("r_read");
        if (mut?.state === "claimed" && read?.state === "queued") {
          const next = new Map(res.state.requests);
          next.set("r_read", {
            ...read,
            state: "claimed",
            attemptCount: read.attemptCount + 1,
            revision: read.revision + 1,
            claim: {
              ownerId: "w_rogue",
              attemptId: `w_rogue:r_read:${read.attemptCount + 1}`,
              generation: read.attemptCount + 1,
              claimedAtMs: input.nowMs,
              leaseExpiresAtMs: input.nowMs + input.leaseTtlMs,
            },
          });
          return { ...res, state: { ...res.state, requests: next } };
        }
      }
      return res;
    };
    const report = exploreToolRequestFsm({
      initial: initialToolRequestPoolState({ maxAttempts: 2 }),
      actions: buildMixedExclusiveScenarioActions(),
      maxStates: 600,
      stepFn: mutantStep,
    });
    expect(report.invariantFailure).not.toBeNull();
    expect(report.invariantFailure!.violations.some((v) => v.id === "INV-S5")).toBe(true);
  });

  it("anti-vacuity: test_neg_stale_fence_complete catches stale generation completion bypassing fence check", () => {
    const mutantStep: typeof stepToolRequestPool = (state, input) => {
      if (input.type === "complete") {
        const existing = state.requests.get(input.fence.requestId);
        if (existing?.state === "claimed" && existing.claim && input.fence.generation !== existing.claim.generation) {
          const corrupted: ToolRequestRecord = {
            ...existing,
            state: "completed",
            claim: null,
            revision: existing.revision + 1,
            result: {
              status: input.status,
              isError: input.isError,
              completedAtMs: input.completedAtMs,
              idempotencyKey: existing.idempotencyKey,
              completedByAttemptId: input.fence.attemptId,
              completedByGeneration: input.fence.generation,
              publishedAtMs: null,
            },
          };
          const next = new Map(state.requests);
          next.set(corrupted.id, corrupted);
          return {
            ok: true,
            state: { ...state, requests: next },
            effects: [{ type: "completed", request: corrupted }],
          };
        }
      }
      return stepToolRequestPool(state, input);
    };
    const report = exploreToolRequestFsm({
      initial: initialToolRequestPoolState({ maxAttempts: 2 }),
      actions: buildMixedExclusiveScenarioActions(),
      maxStates: 600,
      stepFn: mutantStep,
    });
    expect(report.invariantFailure).not.toBeNull();
    expect(report.invariantFailure!.violations.some((v) => v.id === "INV-S7")).toBe(true);
  });

  it("anti-vacuity: test_neg_out_of_order_publish catches publishing past an earlier queued/claimed barrier", () => {
    let pool = initialToolRequestPoolState();
    pool = (stepToolRequestPool(pool, {
      type: "enqueue",
      id: "r1",
      idempotencyKey: "k1",
      workspaceId: "w",
      sessionId: "s",
      sessionThreadId: "sthr_primary",
      toolUseId: "tu1",
      toolName: "read",
      payloadFingerprint: "fp1",
      concurrency: "parallel_safe",
      createdAtMs: 100,
    }) as { ok: true; state: ToolRequestPoolState }).state;
    pool = (stepToolRequestPool(pool, {
      type: "enqueue",
      id: "r2",
      idempotencyKey: "k2",
      workspaceId: "w",
      sessionId: "s",
      sessionThreadId: "sthr_primary",
      toolUseId: "tu2",
      toolName: "read",
      payloadFingerprint: "fp2",
      concurrency: "parallel_safe",
      createdAtMs: 101,
    }) as { ok: true; state: ToolRequestPoolState }).state;
    const polled = stepToolRequestPool(pool, {
      type: "poll",
      workerId: "w1",
      nowMs: 102,
      leaseTtlMs: 50,
      limit: 2,
    });
    expect(polled.ok).toBe(true);
    if (!polled.ok) return;
    const f2 = toolRequestFenceFromClaim(polled.state.requests.get("r2")!)!;
    const comp2 = stepToolRequestPool(polled.state, {
      type: "complete",
      fence: f2,
      status: "succeeded",
      isError: false,
      completedAtMs: 110,
    });
    expect(comp2.ok).toBe(true);
    if (!comp2.ok) return;

    // Healthy selector blocks r2 behind claimed r1.
    const healthy = selectPublishableItems(
      [...comp2.state.requests.values()],
      (r) => r.state === "completed" && r.result !== null && r.result.publishedAtMs === null,
    );
    expect(healthy).toEqual([]);

    // Mutated selection emits r2 anyway -> caught by INV-L4!
    const violations = checkPublishableSelectionInvariants(
      [...comp2.state.requests.values()],
      [comp2.state.requests.get("r2")!],
    );
    expect(violations.some((v) => v.id === "INV-L4")).toBe(true);
  });

  it("anti-vacuity: test_neg_tool_request_deadlock detects non-convergent claimed state when reclaim/complete/cancel stall", () => {
    const stalledStep: typeof stepToolRequestPool = (state, input) => {
      if (
        (input.type === "reclaim_expired"
          || input.type === "complete"
          || input.type === "cancel"
          || input.type === "cancel_session"
          || (input.type === "poll" && input.workerId === "w2"))
        && [...state.requests.values()].some((r) => r.state === "claimed")
      ) {
        return { ok: false, reason: "empty", state };
      }
      return stepToolRequestPool(state, input);
    };
    const report = exploreToolRequestFsm({
      initial: initialToolRequestPoolState({ maxAttempts: 2 }),
      actions: buildMixedExclusiveScenarioActions(),
      maxStates: 600,
      stepFn: stalledStep,
    });
    expect(report.deadlockStates.length).toBeGreaterThan(0);
  });
});
