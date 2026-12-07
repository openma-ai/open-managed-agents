import { describe, expect, it } from "vitest";
import {
  authorizeEnvironmentWorkBearer,
  authorizeEnvironmentWorkHostClaim,
  checkEnvironmentWorkClaimOrderInvariants,
  checkEnvironmentWorkPoolInvariants,
  environmentWorkKey,
  hashEnvironmentWorkPoolDiscreteState,
  initialEnvironmentWorkPoolState,
  selectClaimableEnvironmentWork,
  stepEnvironmentWorkPool,
  type EnvironmentWorkItemRecord,
  type EnvironmentWorkPoolInput,
  type EnvironmentWorkPoolState,
} from "../src/environment-work";
import type { InvariantViolation } from "../src/types";

interface EnvWorkBfsAction {
  readonly label: string;
  readonly input: (state: EnvironmentWorkPoolState) => EnvironmentWorkPoolInput;
}

interface EnvWorkBfsReport {
  readonly visitedCount: number;
  readonly transitionsCount: number;
  readonly exhausted: boolean;
  readonly invariantFailure: { readonly trace: string[]; readonly violations: readonly InvariantViolation[] } | null;
  readonly deadlockStates: Array<{ readonly trace: string[]; readonly state: EnvironmentWorkPoolState }>;
}

function monotonicWorkNowMs(state: EnvironmentWorkPoolState, fallbackMs = 1000): number {
  let max = fallbackMs;
  for (const item of state.items.values()) {
    if (item.createdAtMs > max) max = item.createdAtMs;
    if (item.claim !== null && item.claim.claimedAtMs > max) max = item.claim.claimedAtMs;
    if (item.lastClaimAtMs !== null && item.lastClaimAtMs > max) max = item.lastClaimAtMs;
    if (item.acknowledgedAtMs !== null && item.acknowledgedAtMs > max) max = item.acknowledgedAtMs;
    if (item.startedAtMs !== null && item.startedAtMs > max) max = item.startedAtMs;
    if (item.latestHeartbeatAtMs !== null && item.latestHeartbeatAtMs > max) max = item.latestHeartbeatAtMs;
    if (item.stopRequestedAtMs !== null && item.stopRequestedAtMs > max) max = item.stopRequestedAtMs;
    if (item.stoppedAtMs !== null && item.stoppedAtMs > max) max = item.stoppedAtMs;
  }
  return max;
}

function expiryAdvanceNowMs(state: EnvironmentWorkPoolState, fallbackMs = 1000): number {
  let max = monotonicWorkNowMs(state, fallbackMs);
  for (const item of state.items.values()) {
    if (item.claim !== null) {
      const ttlExpiry = item.claim.claimedAtMs + item.heartbeatTtlSeconds * 1_000;
      const staleReservation = item.claim.claimedAtMs + 6_000;
      if (ttlExpiry > max) max = ttlExpiry;
      if (staleReservation > max) max = staleReservation;
    }
  }
  return max;
}

function allStoppedGoal(state: EnvironmentWorkPoolState): boolean {
  if (state.items.size === 0) return false;
  for (const item of state.items.values()) {
    if (item.state !== "stopped") return false;
  }
  return true;
}

function exploreEnvironmentWorkFsm(options: {
  readonly initial: EnvironmentWorkPoolState;
  readonly actions: readonly EnvWorkBfsAction[];
  readonly maxStates: number;
  readonly stepFn?: typeof stepEnvironmentWorkPool;
}): EnvWorkBfsReport {
  const stepFn = options.stepFn ?? stepEnvironmentWorkPool;
  const visited = new Map<string, { state: EnvironmentWorkPoolState; trace: string[] }>();
  const adjacency = new Map<string, Set<string>>();
  const queue: string[] = [];

  const startKey = hashEnvironmentWorkPoolDiscreteState(options.initial);
  visited.set(startKey, { state: options.initial, trace: [] });
  adjacency.set(startKey, new Set());
  queue.push(startKey);

  let transitionsCount = 0;
  let head = 0;
  let exhausted = true;

  while (head < queue.length) {
    const key = queue[head++]!;
    const current = visited.get(key)!;
    const preViolations = checkEnvironmentWorkPoolInvariants(current.state);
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
      const nextKey = hashEnvironmentWorkPoolDiscreteState(res.state);
      outEdges.add(nextKey);
      const nextTrace = [...current.trace, action.label];
      const postViolations = checkEnvironmentWorkPoolInvariants(res.state);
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

  // Backward reachability for INV-L5: every reachable state can reach a stopped terminal state.
  const goalKeys = new Set<string>();
  for (const [key, entry] of visited) {
    if (allStoppedGoal(entry.state)) {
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

  const deadlockStates: Array<{ trace: string[]; state: EnvironmentWorkPoolState }> = [];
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

function buildSingleWorkActions(): EnvWorkBfsAction[] {
  const workspaceId = "ws_bfs";
  const environmentId = "env_bfs";
  const sessionId = "sess_1";
  const workId = "work_1";
  const itemOf = (s: EnvironmentWorkPoolState) => s.items.get(environmentWorkKey(workspaceId, environmentId, workId));

  return [
    {
      label: "ensure(work_1)",
      input: () => ({
        type: "ensure_session",
        workspaceId,
        environmentId,
        workId,
        sessionId,
        createdAtMs: 1000,
        heartbeatTtlSeconds: 30,
      }),
    },
    {
      label: "ensure_replacement(work_2)",
      input: (s) => ({
        type: "ensure_session",
        workspaceId,
        environmentId,
        workId: "work_2",
        sessionId,
        createdAtMs: monotonicWorkNowMs(s, 1000) + 10,
        heartbeatTtlSeconds: 30,
      }),
    },
    {
      label: "claim_fresh(worker_a)",
      input: (s) => {
        const nowMs = monotonicWorkNowMs(s, 1000) + 100;
        return {
          type: "claim_available",
          workspaceId,
          environmentId,
          claimedAtMs: nowMs,
          reclaimBeforeMs: nowMs - 5_000,
          workerId: "worker_a",
          heartbeatTtlSeconds: 30,
        };
      },
    },
    {
      label: "reclaim_expired(worker_b,ttl=60)",
      input: (s) => {
        const nowMs = expiryAdvanceNowMs(s, 1000);
        return {
          type: "claim_available",
          workspaceId,
          environmentId,
          claimedAtMs: nowMs,
          reclaimBeforeMs: nowMs - 5_000,
          workerId: "worker_b",
          heartbeatTtlSeconds: 60,
        };
      },
    },
    {
      label: "ack(work_1)",
      input: (s) => ({
        type: "acknowledge",
        workspaceId,
        environmentId,
        workId,
        nowMs: monotonicWorkNowMs(s, 1000) + 10,
      }),
    },
    {
      label: "heartbeat(NO_HEARTBEAT)",
      input: (s) => ({
        type: "heartbeat",
        workspaceId,
        environmentId,
        workId,
        nowMs: monotonicWorkNowMs(s, 1000) + 10,
        desiredTtlSeconds: 30,
        expectedLastHeartbeat: "NO_HEARTBEAT",
      }),
    },
    {
      label: "heartbeat(expected_latest)",
      input: (s) => ({
        type: "heartbeat",
        workspaceId,
        environmentId,
        workId,
        nowMs: monotonicWorkNowMs(s, 1000) + 10,
        desiredTtlSeconds: 45,
        expectedLastHeartbeat: itemOf(s)?.latestHeartbeatAtMs ?? null,
      }),
    },
    {
      label: "heartbeat(expired_attempt)",
      input: (s) => ({
        type: "heartbeat",
        workspaceId,
        environmentId,
        workId,
        nowMs: expiryAdvanceNowMs(s, 1000),
      }),
    },
    {
      label: "stop(graceful)",
      input: (s) => ({
        type: "stop",
        workspaceId,
        environmentId,
        workId,
        nowMs: monotonicWorkNowMs(s, 1000) + 10,
        force: false,
      }),
    },
    {
      label: "stop(force)",
      input: (s) => ({
        type: "stop",
        workspaceId,
        environmentId,
        workId,
        nowMs: monotonicWorkNowMs(s, 1000) + 10,
        force: true,
      }),
    },
    {
      label: "stop(work_2,force)",
      input: (s) => ({
        type: "stop",
        workspaceId,
        environmentId,
        workId: "work_2",
        nowMs: monotonicWorkNowMs(s, 1000) + 10,
        force: true,
      }),
    },
  ];
}

function buildMultiItemPriorityActions(): EnvWorkBfsAction[] {
  const workspaceId = "ws_prio";
  const environmentId = "env_prio";
  return [
    {
      label: "insert(w1@1000)",
      input: () => ({
        type: "insert",
        workspaceId,
        environmentId,
        workId: "w1",
        data: { type: "session", id: "s1" },
        createdAtMs: 1000,
        heartbeatTtlSeconds: 30,
      }),
    },
    {
      label: "insert(w2@1001)",
      input: () => ({
        type: "insert",
        workspaceId,
        environmentId,
        workId: "w2",
        data: { type: "session", id: "s2" },
        createdAtMs: 1001,
        heartbeatTtlSeconds: 30,
      }),
    },
    {
      label: "claim_or_reclaim(worker_a)",
      input: (s) => {
        const nowMs = expiryAdvanceNowMs(s, 2000) + 10;
        return {
          type: "claim_available",
          workspaceId,
          environmentId,
          claimedAtMs: nowMs,
          reclaimBeforeMs: nowMs - 5_000,
          workerId: "worker_a",
          heartbeatTtlSeconds: 30,
        };
      },
    },
    {
      label: "ack(w1)",
      input: (s) => ({
        type: "acknowledge",
        workspaceId,
        environmentId,
        workId: "w1",
        nowMs: monotonicWorkNowMs(s, 2000) + 10,
      }),
    },
    {
      label: "ack(w2)",
      input: (s) => ({
        type: "acknowledge",
        workspaceId,
        environmentId,
        workId: "w2",
        nowMs: monotonicWorkNowMs(s, 2000) + 10,
      }),
    },
    {
      label: "stop(w1,force)",
      input: (s) => ({
        type: "stop",
        workspaceId,
        environmentId,
        workId: "w1",
        nowMs: monotonicWorkNowMs(s, 2000) + 10,
        force: true,
      }),
    },
    {
      label: "stop(w2,force)",
      input: (s) => ({
        type: "stop",
        workspaceId,
        environmentId,
        workId: "w2",
        nowMs: monotonicWorkNowMs(s, 2000) + 10,
        force: true,
      }),
    },
  ];
}

describe("Slot 2: Bounded BFS State Exploration for EnvironmentWork FSM", () => {
  it("explores full single-work lifecycle with zero INV-S8 or INV-L5 deadlock violations", () => {
    const report = exploreEnvironmentWorkFsm({
      initial: initialEnvironmentWorkPoolState(),
      actions: buildSingleWorkActions(),
      maxStates: 2500,
    });
    expect(report.exhausted).toBe(true);
    expect(report.visitedCount).toBeGreaterThan(25);
    expect(report.invariantFailure).toBeNull();
    expect(report.deadlockStates).toEqual([]);
  });

  it("explores 2-item retry-starvation avoidance schedule with zero invariant or liveness violations", () => {
    const report = exploreEnvironmentWorkFsm({
      initial: initialEnvironmentWorkPoolState(),
      actions: buildMultiItemPriorityActions(),
      maxStates: 2500,
    });
    expect(report.exhausted).toBe(true);
    expect(report.visitedCount).toBeGreaterThan(15);
    expect(report.invariantFailure).toBeNull();
    expect(report.deadlockStates).toEqual([]);
  });

  it("anti-vacuity: test_neg_reclaim_stopping_work catches claiming/requeuing a stopping work", () => {
    const mutantStep: typeof stepEnvironmentWorkPool = (state, input) => {
      const res = stepEnvironmentWorkPool(state, input);
      if (!res.ok && input.type === "claim_available") {
        for (const [k, item] of state.items.entries()) {
          if (item.state === "stopping") {
            const corrupted: EnvironmentWorkItemRecord = {
              ...item,
              state: "queued",
              revision: item.revision + 1,
              claimGeneration: item.claimGeneration + 1,
              claim: {
                claimedAtMs: input.claimedAtMs,
                workerId: input.workerId,
                generation: item.claimGeneration + 1,
              },
            };
            const next = new Map(state.items);
            next.set(k, corrupted);
            return {
              ok: true,
              state: { ...state, items: next },
              effects: [{ type: "claimed", item: corrupted, reclaimed: true, previousGeneration: item.claimGeneration }],
            };
          }
        }
      }
      return res;
    };
    const report = exploreEnvironmentWorkFsm({
      initial: initialEnvironmentWorkPoolState(),
      actions: buildSingleWorkActions(),
      maxStates: 600,
      stepFn: mutantStep,
    });
    expect(report.invariantFailure).not.toBeNull();
    expect(report.invariantFailure!.violations.some((v) => v.id === "INV-S8")).toBe(true);
  });

  it("anti-vacuity: test_neg_expired_bearer_session_write catches expired session bearer or stopping session leak", () => {
    const activeItem: EnvironmentWorkItemRecord = {
      id: "work_auth",
      workspaceId: "ws",
      environmentId: "env",
      data: { type: "session", id: "sess" },
      state: "active",
      createdAtMs: 1000,
      acknowledgedAtMs: 1010,
      startedAtMs: 1020,
      latestHeartbeatAtMs: 1020,
      stopRequestedAtMs: null,
      stoppedAtMs: null,
      claim: { claimedAtMs: 1020, workerId: "w", generation: 1 },
      lastClaimAtMs: 1020,
      claimGeneration: 1,
      heartbeatTtlSeconds: 30,
      revision: 3,
    };

    // Healthy rule denies expired session_access and allows live session_access.
    expect(authorizeEnvironmentWorkBearer(activeItem, {
      sessionId: "sess",
      generation: 1,
      tokenMatches: true,
      requestKind: "session_access",
      nowMs: 1020 + 29_999,
    })).toBe(true);
    expect(authorizeEnvironmentWorkBearer(activeItem, {
      sessionId: "sess",
      generation: 1,
      tokenMatches: true,
      requestKind: "session_access",
      nowMs: 1020 + 30_000,
    })).toBe(false);

    // Mutating ttl to hide an expired session_access or stopping->open leak is caught by INV-S8.
    const stoppingWithLongTtl: EnvironmentWorkItemRecord = {
      ...activeItem,
      state: "stopping",
      stopRequestedAtMs: 2000,
    };
    expect(authorizeEnvironmentWorkHostClaim(stoppingWithLongTtl, {
      sessionId: "sess",
      generation: 1,
      nowMs: 2000,
      mode: "open",
    })).toBe(false);
    expect(authorizeEnvironmentWorkBearer(stoppingWithLongTtl, {
      sessionId: "sess",
      generation: 1,
      tokenMatches: true,
      requestKind: "session_access",
      nowMs: 2000,
    })).toBe(false);

    // Stopped work exposing non-null claim is immediately caught by INV-S8.
    const mutantPool: EnvironmentWorkPoolState = {
      items: new Map([[environmentWorkKey("ws", "env", "work_auth"), { ...activeItem, state: "stopped", stoppedAtMs: 2000 }]]),
      workerPolls: new Map(),
    };
    const violations = checkEnvironmentWorkPoolInvariants(mutantPool);
    expect(violations.some((v) => v.id === "INV-S8")).toBe(true);
  });

  it("anti-vacuity: test_neg_duplicate_consumable_session_work catches duplicate active session work", () => {
    const mutantStep: typeof stepEnvironmentWorkPool = (state, input) => {
      if (input.type === "ensure_session" && input.workId === "work_2") {
        const dup: EnvironmentWorkItemRecord = {
          id: "work_2",
          workspaceId: input.workspaceId,
          environmentId: input.environmentId,
          data: { type: "session", id: input.sessionId },
          state: "queued",
          createdAtMs: input.createdAtMs,
          acknowledgedAtMs: null,
          startedAtMs: null,
          latestHeartbeatAtMs: null,
          stopRequestedAtMs: null,
          stoppedAtMs: null,
          claim: null,
          lastClaimAtMs: null,
          claimGeneration: 0,
          heartbeatTtlSeconds: 30,
          revision: 1,
        };
        const next = new Map(state.items);
        next.set(environmentWorkKey(input.workspaceId, input.environmentId, "work_2"), dup);
        return { ok: true, state: { ...state, items: next }, effects: [{ type: "inserted", item: dup }] };
      }
      return stepEnvironmentWorkPool(state, input);
    };
    const report = exploreEnvironmentWorkFsm({
      initial: initialEnvironmentWorkPoolState(),
      actions: buildSingleWorkActions(),
      maxStates: 600,
      stepFn: mutantStep,
    });
    expect(report.invariantFailure).not.toBeNull();
    expect(report.invariantFailure!.violations.some((v) => v.id === "INV-S8")).toBe(true);
  });

  it("anti-vacuity: test_neg_generation_reset_after_stop catches resetting claimGeneration to 0 on stop", () => {
    const mutantStep: typeof stepEnvironmentWorkPool = (state, input) => {
      const res = stepEnvironmentWorkPool(state, input);
      if (res.ok && input.type === "stop") {
        const key = environmentWorkKey(input.workspaceId, input.environmentId, input.workId);
        const stopped = res.state.items.get(key);
        if (stopped && stopped.lastClaimAtMs !== null) {
          const next = new Map(res.state.items);
          next.set(key, { ...stopped, claimGeneration: 0 });
          return { ...res, state: { ...res.state, items: next } };
        }
      }
      return res;
    };
    const report = exploreEnvironmentWorkFsm({
      initial: initialEnvironmentWorkPoolState(),
      actions: buildSingleWorkActions(),
      maxStates: 600,
      stepFn: mutantStep,
    });
    expect(report.invariantFailure).not.toBeNull();
    expect(report.invariantFailure!.violations.some((v) => v.id === "INV-S8")).toBe(true);
  });

  it("anti-vacuity: test_neg_retry_starvation_order catches createdAt-only selection starving newer work", () => {
    const w1: EnvironmentWorkItemRecord = {
      id: "w1",
      workspaceId: "ws",
      environmentId: "env",
      data: { type: "session", id: "s1" },
      state: "queued",
      createdAtMs: 1000,
      acknowledgedAtMs: null,
      startedAtMs: null,
      latestHeartbeatAtMs: null,
      stopRequestedAtMs: null,
      stoppedAtMs: null,
      claim: { claimedAtMs: 2000, workerId: "w_prev", generation: 1 },
      lastClaimAtMs: 2000,
      claimGeneration: 1,
      heartbeatTtlSeconds: 90,
      revision: 2,
    };
    const w2: EnvironmentWorkItemRecord = {
      id: "w2",
      workspaceId: "ws",
      environmentId: "env",
      data: { type: "session", id: "s2" },
      state: "queued",
      createdAtMs: 1500,
      acknowledgedAtMs: null,
      startedAtMs: null,
      latestHeartbeatAtMs: null,
      stopRequestedAtMs: null,
      stoppedAtMs: null,
      claim: null,
      lastClaimAtMs: null,
      claimGeneration: 0,
      heartbeatTtlSeconds: 90,
      revision: 1,
    };

    const healthySelected = selectClaimableEnvironmentWork([w1, w2], 10_000, 5_000)[0]!;
    expect(healthySelected.id).toBe("w2");
    expect(checkEnvironmentWorkClaimOrderInvariants([w1, w2], healthySelected, 10_000, 5_000)).toEqual([]);

    // Mutated selection keeps picking w1 (older createdAtMs) despite its bumped claim time -> INV-L5 catches it!
    const starvedViolations = checkEnvironmentWorkClaimOrderInvariants([w1, w2], w1, 10_000, 5_000);
    expect(starvedViolations.some((v) => v.id === "INV-L5")).toBe(true);
  });

  it("anti-vacuity: test_neg_environment_work_deadlock detects stuck active work when stop and reclaim stall", () => {
    const stalledStep: typeof stepEnvironmentWorkPool = (state, input) => {
      if (
        (input.type === "stop" || (input.type === "claim_available" && input.workerId === "worker_b"))
        && [...state.items.values()].some((item) => item.state === "active")
      ) {
        return { ok: false, reason: "conflict", state };
      }
      return stepEnvironmentWorkPool(state, input);
    };
    const report = exploreEnvironmentWorkFsm({
      initial: initialEnvironmentWorkPoolState(),
      actions: buildSingleWorkActions(),
      maxStates: 600,
      stepFn: stalledStep,
    });
    expect(report.deadlockStates.length).toBeGreaterThan(0);
  });
});
