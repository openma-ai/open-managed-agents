import { describe, expect, it, vi } from "vitest";
import {
  checkLazySandboxLifecycleInvariants,
  checkLazySandboxLifecycleTransitionInvariants,
  hashLazySandboxDiscreteState,
  initialLazySandboxFsmState,
  isLazySandboxActive,
  isLazySandboxDestroyedOrDestroying,
  LazySandboxDestroyedError,
  LazySandboxLifecycle,
  stepLazySandboxLifecycle,
  type LazySandboxFsmInput,
  type LazySandboxFsmState,
  type LazySandboxFsmStepResult,
} from "../src/index";

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function backwardReachable(
  adjacency: ReadonlyMap<string, ReadonlySet<string>>,
  goals: ReadonlySet<string>,
): Set<string> {
  const reverse = new Map<string, string[]>();
  for (const key of adjacency.keys()) reverse.set(key, []);
  for (const [src, dsts] of adjacency.entries()) {
    for (const dst of dsts) {
      reverse.get(dst)?.push(src);
    }
  }
  const visited = new Set<string>(goals);
  const stack = [...goals];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    for (const prev of reverse.get(curr) ?? []) {
      if (!visited.has(prev)) {
        visited.add(prev);
        stack.push(prev);
      }
    }
  }
  return visited;
}

describe("LazySandboxLifecycle pure Sans-I/O FSM", () => {
  it("covers the exhaustive state x input transition matrix with zero invariant violations", () => {
    const idle: LazySandboxFsmState = initialLazySandboxFsmState();
    const creating: LazySandboxFsmState = { phase: "creating", generation: 1 };
    const ready: LazySandboxFsmState = { phase: "ready", generation: 1 };
    const destroyingAwaiting: LazySandboxFsmState = {
      phase: "destroying",
      generation: 1,
      awaitingCreate: true,
    };
    const destroyingDrained: LazySandboxFsmState = {
      phase: "destroying",
      generation: 1,
      awaitingCreate: false,
    };
    const destroyed: LazySandboxFsmState = { phase: "destroyed", generation: 1 };

    const states: readonly LazySandboxFsmState[] = [
      idle,
      creating,
      ready,
      destroyingAwaiting,
      destroyingDrained,
      destroyed,
    ];

    for (const state of states) {
      expect(checkLazySandboxLifecycleInvariants(state)).toEqual([]);
    }

    expect(isLazySandboxActive(idle)).toBe(false);
    expect(isLazySandboxActive(creating)).toBe(true);
    expect(isLazySandboxActive(ready)).toBe(true);
    expect(isLazySandboxActive(destroyingAwaiting)).toBe(false);
    expect(isLazySandboxActive(destroyingDrained)).toBe(false);
    expect(isLazySandboxActive(destroyed)).toBe(false);

    expect(isLazySandboxDestroyedOrDestroying(idle)).toBe(false);
    expect(isLazySandboxDestroyedOrDestroying(creating)).toBe(false);
    expect(isLazySandboxDestroyedOrDestroying(ready)).toBe(false);
    expect(isLazySandboxDestroyedOrDestroying(destroyingAwaiting)).toBe(true);
    expect(isLazySandboxDestroyedOrDestroying(destroyingDrained)).toBe(true);
    expect(isLazySandboxDestroyedOrDestroying(destroyed)).toBe(true);

    const expectStep = (
      state: LazySandboxFsmState,
      input: LazySandboxFsmInput,
      expected: LazySandboxFsmStepResult,
    ) => {
      const actual = stepLazySandboxLifecycle(state, input);
      expect(actual).toEqual(expected);
      expect(checkLazySandboxLifecycleTransitionInvariants(state, input, actual)).toEqual([]);
    };

    // ── idle ──
    expectStep(idle, { type: "ensure_requested" }, {
      ok: true,
      state: { phase: "creating", generation: 1 },
      effect: { type: "start_create", generation: 1 },
    });
    expectStep(idle, { type: "create_succeeded", generation: 0 }, {
      ok: false,
      reason: "illegal_phase_transition",
      state: idle,
    });
    expectStep(idle, { type: "create_failed", generation: 0 }, {
      ok: false,
      reason: "illegal_phase_transition",
      state: idle,
    });
    expectStep(idle, { type: "destroy_requested" }, {
      ok: true,
      state: { phase: "destroying", generation: 0, awaitingCreate: false },
      effect: { type: "finalize_destroy" },
    });
    expectStep(idle, { type: "destroy_finished" }, {
      ok: false,
      reason: "illegal_phase_transition",
      state: idle,
    });

    // ── creating ──
    expectStep(creating, { type: "ensure_requested" }, {
      ok: true,
      state: creating,
      effect: { type: "join_create", generation: 1 },
    });
    expectStep(creating, { type: "create_succeeded", generation: 1 }, {
      ok: true,
      state: { phase: "ready", generation: 1 },
      effect: { type: "enter_ready", generation: 1 },
    });
    expectStep(creating, { type: "create_succeeded", generation: 0 }, {
      ok: false,
      reason: "stale_generation",
      state: creating,
    });
    expectStep(creating, { type: "create_failed", generation: 1 }, {
      ok: true,
      state: { phase: "idle", generation: 1 },
      effect: { type: "rollback_create", generation: 1 },
    });
    expectStep(creating, { type: "create_failed", generation: 99 }, {
      ok: false,
      reason: "stale_generation",
      state: creating,
    });
    expectStep(creating, { type: "destroy_requested" }, {
      ok: true,
      state: { phase: "destroying", generation: 1, awaitingCreate: true },
      effect: { type: "wait_create_then_destroy", generation: 1 },
    });
    expectStep(creating, { type: "destroy_finished" }, {
      ok: false,
      reason: "illegal_phase_transition",
      state: creating,
    });

    // ── ready ──
    expectStep(ready, { type: "ensure_requested" }, {
      ok: true,
      state: ready,
      effect: { type: "use_ready", generation: 1 },
    });
    expectStep(ready, { type: "create_succeeded", generation: 1 }, {
      ok: false,
      reason: "illegal_phase_transition",
      state: ready,
    });
    expectStep(ready, { type: "create_failed", generation: 1 }, {
      ok: false,
      reason: "illegal_phase_transition",
      state: ready,
    });
    expectStep(ready, { type: "destroy_requested" }, {
      ok: true,
      state: { phase: "destroying", generation: 1, awaitingCreate: false },
      effect: { type: "destroy_instance", generation: 1 },
    });
    expectStep(ready, { type: "destroy_finished" }, {
      ok: false,
      reason: "illegal_phase_transition",
      state: ready,
    });

    // ── destroying (awaitingCreate: true) ──
    expectStep(destroyingAwaiting, { type: "ensure_requested" }, {
      ok: false,
      reason: "sandbox_destroyed",
      state: destroyingAwaiting,
    });
    expectStep(destroyingAwaiting, { type: "create_succeeded", generation: 1 }, {
      ok: true,
      state: { phase: "destroying", generation: 1, awaitingCreate: false },
      effect: { type: "destroy_instance", generation: 1 },
    });
    expectStep(destroyingAwaiting, { type: "create_succeeded", generation: 0 }, {
      ok: false,
      reason: "stale_generation",
      state: destroyingAwaiting,
    });
    expectStep(destroyingAwaiting, { type: "create_failed", generation: 1 }, {
      ok: true,
      state: { phase: "destroying", generation: 1, awaitingCreate: false },
      effect: { type: "finalize_destroy" },
    });
    expectStep(destroyingAwaiting, { type: "create_failed", generation: 2 }, {
      ok: false,
      reason: "stale_generation",
      state: destroyingAwaiting,
    });
    expectStep(destroyingAwaiting, { type: "destroy_requested" }, {
      ok: true,
      state: destroyingAwaiting,
      effect: { type: "join_destroy" },
    });
    expectStep(destroyingAwaiting, { type: "destroy_finished" }, {
      ok: false,
      reason: "create_still_in_flight",
      state: destroyingAwaiting,
    });

    // ── destroying (awaitingCreate: false) ──
    expectStep(destroyingDrained, { type: "ensure_requested" }, {
      ok: false,
      reason: "sandbox_destroyed",
      state: destroyingDrained,
    });
    expectStep(destroyingDrained, { type: "create_succeeded", generation: 1 }, {
      ok: false,
      reason: "illegal_phase_transition",
      state: destroyingDrained,
    });
    expectStep(destroyingDrained, { type: "create_failed", generation: 1 }, {
      ok: false,
      reason: "illegal_phase_transition",
      state: destroyingDrained,
    });
    expectStep(destroyingDrained, { type: "destroy_requested" }, {
      ok: true,
      state: destroyingDrained,
      effect: { type: "join_destroy" },
    });
    expectStep(destroyingDrained, { type: "destroy_finished" }, {
      ok: true,
      state: { phase: "destroyed", generation: 1 },
      effect: { type: "mark_destroyed" },
    });

    // ── destroyed (absorbing terminal state) ──
    expectStep(destroyed, { type: "ensure_requested" }, {
      ok: false,
      reason: "sandbox_destroyed",
      state: destroyed,
    });
    expectStep(destroyed, { type: "create_succeeded", generation: 1 }, {
      ok: false,
      reason: "sandbox_destroyed",
      state: destroyed,
    });
    expectStep(destroyed, { type: "create_failed", generation: 1 }, {
      ok: false,
      reason: "sandbox_destroyed",
      state: destroyed,
    });
    expectStep(destroyed, { type: "destroy_requested" }, {
      ok: true,
      state: destroyed,
      effect: { type: "noop_already_destroyed" },
    });
    expectStep(destroyed, { type: "destroy_finished" }, {
      ok: false,
      reason: "sandbox_destroyed",
      state: destroyed,
    });
  });

  it("exhausts the discrete state graph via BFS and verifies safety and liveness", () => {
    const states = new Map<string, LazySandboxFsmState>();
    const adjacency = new Map<string, Set<string>>();
    const queue: string[] = [];

    const initial = initialLazySandboxFsmState();
    const startKey = hashLazySandboxDiscreteState(initial);
    states.set(startKey, initial);
    adjacency.set(startKey, new Set());
    queue.push(startKey);

    let head = 0;
    while (head < queue.length) {
      const key = queue[head++]!;
      const current = states.get(key)!;
      expect(checkLazySandboxLifecycleInvariants(current)).toEqual([]);

      const inputs: LazySandboxFsmInput[] = [
        { type: "ensure_requested" },
        { type: "create_succeeded", generation: current.generation },
        { type: "create_succeeded", generation: current.generation + 1 },
        { type: "create_failed", generation: current.generation },
        { type: "create_failed", generation: current.generation + 1 },
        { type: "destroy_requested" },
        { type: "destroy_finished" },
      ];

      for (const input of inputs) {
        const res = stepLazySandboxLifecycle(current, input);
        expect(checkLazySandboxLifecycleTransitionInvariants(current, input, res)).toEqual([]);
        if (!res.ok) continue;

        const nextKey = hashLazySandboxDiscreteState(res.state);
        adjacency.get(key)!.add(nextKey);
        if (!states.has(nextKey)) {
          states.set(nextKey, res.state);
          adjacency.set(nextKey, new Set());
          queue.push(nextKey);
        }
      }
    }

    expect([...states.keys()].sort()).toEqual([
      "creating",
      "destroyed",
      "destroying|awaitingCreate=0",
      "destroying|awaitingCreate=1",
      "idle",
      "ready",
    ]);

    // Liveness 1: every reachable state can converge to terminal `destroyed`.
    const reachesDestroyed = backwardReachable(adjacency, new Set(["destroyed"]));
    expect(reachesDestroyed.size).toBe(states.size);

    // Liveness 2: every non-teardown state (`idle`, `creating`, `ready`) can reach `ready`.
    const reachesReady = backwardReachable(adjacency, new Set(["ready"]));
    expect(reachesReady.has("idle")).toBe(true);
    expect(reachesReady.has("creating")).toBe(true);
    expect(reachesReady.has("ready")).toBe(true);

    // Safety: `destroyed` is absorbing and teardown states can never resurrect.
    expect([...adjacency.get("destroyed")!]).toEqual(["destroyed"]);
    expect([...adjacency.get("destroying|awaitingCreate=0")!].sort()).toEqual([
      "destroyed",
      "destroying|awaitingCreate=0",
    ]);
    expect([...adjacency.get("destroying|awaitingCreate=1")!].sort()).toEqual([
      "destroying|awaitingCreate=0",
      "destroying|awaitingCreate=1",
    ]);
  });

  it("anti-vacuity negative fault-injection checks catch corrupted states and forged transitions", () => {
    // Corrupted states
    expect(
      checkLazySandboxLifecycleInvariants({ phase: "idle", generation: -1 }).map((v) => v.code),
    ).toContain("INVALID_GENERATION");
    expect(
      checkLazySandboxLifecycleInvariants({ phase: "creating", generation: 0 }).map((v) => v.code),
    ).toContain("ACTIVE_REQUIRES_GENERATION");
    expect(
      checkLazySandboxLifecycleInvariants({
        phase: "idle",
        generation: 0,
        awaitingCreate: false,
      } as unknown as LazySandboxFsmState).map((v) => v.code),
    ).toContain("UNEXPECTED_AWAITING_CREATE");
    expect(
      checkLazySandboxLifecycleInvariants({
        phase: "ready",
        generation: 1,
        awaitingCreate: true,
      } as unknown as LazySandboxFsmState).map((v) => v.code),
    ).toContain("UNEXPECTED_AWAITING_CREATE");
    expect(
      checkLazySandboxLifecycleInvariants({
        phase: "destroying",
        generation: 1,
      } as unknown as LazySandboxFsmState).map((v) => v.code),
    ).toContain("MISSING_AWAITING_CREATE");
    expect(
      checkLazySandboxLifecycleInvariants({
        phase: "destroying",
        generation: 0,
        awaitingCreate: true,
      }).map((v) => v.code),
    ).toContain("AWAITING_CREATE_REQUIRES_GENERATION");

    // test_neg_poisoned_create_failure
    const creating: LazySandboxFsmState = { phase: "creating", generation: 1 };
    expect(
      checkLazySandboxLifecycleTransitionInvariants(
        creating,
        { type: "create_failed", generation: 1 },
        { ok: true, state: creating, effect: { type: "rollback_create", generation: 1 } },
      ).map((v) => v.code),
    ).toContain("POISONED_AFTER_CREATE_FAILURE");

    // test_neg_resurrect_destroyed
    const destroyed: LazySandboxFsmState = { phase: "destroyed", generation: 1 };
    expect(
      checkLazySandboxLifecycleTransitionInvariants(
        destroyed,
        { type: "ensure_requested" },
        { ok: true, state: { phase: "creating", generation: 2 }, effect: { type: "start_create", generation: 2 } },
      ).map((v) => v.code),
    ).toContain("TERMINAL_RESURRECTION");

    // test_neg_resurrect_destroying
    const destroying: LazySandboxFsmState = { phase: "destroying", generation: 1, awaitingCreate: false };
    expect(
      checkLazySandboxLifecycleTransitionInvariants(
        destroying,
        { type: "ensure_requested" },
        { ok: true, state: { phase: "ready", generation: 1 }, effect: { type: "use_ready", generation: 1 } },
      ).map((v) => v.code),
    ).toContain("DESTROYING_RESURRECTION");

    // test_neg_leak_raced_create
    const destroyingAwaiting: LazySandboxFsmState = { phase: "destroying", generation: 1, awaitingCreate: true };
    expect(
      checkLazySandboxLifecycleTransitionInvariants(
        destroyingAwaiting,
        { type: "create_succeeded", generation: 1 },
        { ok: true, state: { phase: "destroying", generation: 1, awaitingCreate: false }, effect: { type: "enter_ready", generation: 1 } },
      ).map((v) => v.code),
    ).toContain("LEAKED_RACED_INSTANCE");
    expect(
      checkLazySandboxLifecycleTransitionInvariants(
        destroyingAwaiting,
        { type: "destroy_finished" },
        { ok: true, state: { phase: "destroyed", generation: 1 }, effect: { type: "mark_destroyed" } },
      ).map((v) => v.code),
    ).toContain("DESTROYED_BEFORE_CREATE_SETTLED");

    // test_neg_reject_destroy + mutated rejected state + generation regression
    expect(
      checkLazySandboxLifecycleTransitionInvariants(
        destroyed,
        { type: "destroy_requested" },
        { ok: false, reason: "sandbox_destroyed", state: { phase: "destroyed", generation: 1 } },
      ).map((v) => v.code),
    ).toEqual(expect.arrayContaining(["REJECTED_MUTATED_STATE", "DESTROY_MUST_BE_IDEMPOTENT"]));

    expect(
      checkLazySandboxLifecycleTransitionInvariants(
        { phase: "idle", generation: 2 },
        { type: "ensure_requested" },
        { ok: true, state: { phase: "creating", generation: 1 }, effect: { type: "start_create", generation: 1 } },
      ).map((v) => v.code),
    ).toEqual(expect.arrayContaining(["GENERATION_REGRESSION", "GENERATION_DRIFT"]));
  });
});

describe("LazySandboxLifecycle async coordinator", () => {
  it("deduplicates concurrent ensure() calls and caches the ready instance", async () => {
    const gate = deferred<string>();
    const create = vi.fn(() => gate.promise);
    const destroy = vi.fn(async () => {});
    const lifecycle = new LazySandboxLifecycle({ name: "TestSandbox", create, destroy });

    expect(lifecycle.phase).toBe("idle");
    expect(lifecycle.snapshot()).toEqual({ phase: "idle", generation: 0 });
    expect(() => lifecycle.assertNotDestroyed()).not.toThrow();

    const p1 = lifecycle.ensure();
    const p2 = lifecycle.ensure();
    expect(lifecycle.phase).toBe("creating");
    expect(create).toHaveBeenCalledOnce();

    gate.resolve("box-1");
    await expect(Promise.all([p1, p2])).resolves.toEqual(["box-1", "box-1"]);
    expect(lifecycle.phase).toBe("ready");
    await expect(lifecycle.ensure()).resolves.toBe("box-1");
    expect(create).toHaveBeenCalledOnce();
  });

  it("rolls back to idle on async and synchronous create() failures so retries succeed", async () => {
    const create = vi
      .fn<() => Promise<string>>()
      .mockImplementationOnce(() => {
        throw new Error("sync boom");
      })
      .mockRejectedValueOnce(new Error("transient 503"))
      .mockResolvedValueOnce("box-ok");
    const destroy = vi.fn(async () => {});
    const lifecycle = new LazySandboxLifecycle({ name: "TestSandbox", create, destroy });

    await expect(lifecycle.ensure()).rejects.toThrow("sync boom");
    expect(lifecycle.phase).toBe("idle");
    expect(lifecycle.snapshot()).toEqual({ phase: "idle", generation: 1 });

    await expect(lifecycle.ensure()).rejects.toThrow("transient 503");
    expect(lifecycle.phase).toBe("idle");
    expect(lifecycle.snapshot()).toEqual({ phase: "idle", generation: 2 });

    await expect(lifecycle.ensure()).resolves.toBe("box-ok");
    expect(lifecycle.phase).toBe("ready");
    expect(lifecycle.snapshot()).toEqual({ phase: "ready", generation: 3 });
    expect(create).toHaveBeenCalledTimes(3);
  });

  it("destroys from idle without invoking destroy(instance), runs cleanup once, and rejects ensure()", async () => {
    const create = vi.fn(async () => "box-1");
    const destroy = vi.fn(async () => {});
    const cleanup = vi.fn(async () => {});
    const lifecycle = new LazySandboxLifecycle({ name: "TestSandbox", create, destroy, cleanup });

    await lifecycle.destroy();
    await lifecycle.destroy();

    expect(lifecycle.phase).toBe("destroyed");
    expect(lifecycle.isDestroyedOrDestroying()).toBe(true);
    expect(() => lifecycle.assertNotDestroyed()).toThrow(LazySandboxDestroyedError);
    expect(create).not.toHaveBeenCalled();
    expect(destroy).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
    await expect(lifecycle.ensure()).rejects.toThrow("TestSandbox has been destroyed");
  });

  it("shares in-flight destroy(), rejects concurrent/post-destroy ensure(), and stays idempotent", async () => {
    const destroyGate = deferred<void>();
    const create = vi.fn(async () => "box-1");
    const destroy = vi.fn(() => destroyGate.promise);
    const cleanup = vi.fn();
    const lifecycle = new LazySandboxLifecycle({ name: "TestSandbox", create, destroy, cleanup });

    await expect(lifecycle.ensure()).resolves.toBe("box-1");
    const d1 = lifecycle.destroy();
    const d2 = lifecycle.destroy();
    expect(lifecycle.phase).toBe("destroying");

    await expect(lifecycle.ensure()).rejects.toThrow(LazySandboxDestroyedError);
    destroyGate.resolve();
    await Promise.all([d1, d2]);

    expect(lifecycle.phase).toBe("destroyed");
    expect(destroy).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledWith("box-1");
    expect(cleanup).toHaveBeenCalledOnce();

    await lifecycle.destroy();
    expect(destroy).toHaveBeenCalledOnce();
    expect(cleanup).toHaveBeenCalledOnce();
    await expect(lifecycle.ensure()).rejects.toThrow(LazySandboxDestroyedError);
    expect(create).toHaveBeenCalledOnce();
  });

  it("waits for in-flight create() during destroy() and destroys the newly created instance instead of leaking it", async () => {
    const createGate = deferred<string>();
    const create = vi.fn(() => createGate.promise);
    const destroy = vi.fn(async () => {});
    const cleanup = vi.fn();
    const lifecycle = new LazySandboxLifecycle({ name: "TestSandbox", create, destroy, cleanup });

    const pendingEnsure = lifecycle.ensure();
    expect(lifecycle.phase).toBe("creating");

    const d1 = lifecycle.destroy();
    const d2 = lifecycle.destroy();
    expect(lifecycle.phase).toBe("destroying");
    expect(lifecycle.snapshot()).toEqual({
      phase: "destroying",
      generation: 1,
      awaitingCreate: true,
    });

    // Any new ensure() during destroying fails immediately.
    await expect(lifecycle.ensure()).rejects.toThrow(LazySandboxDestroyedError);

    // Creation now succeeds while destroying is waiting: destroy() must tear it down.
    createGate.resolve("raced-box");
    await expect(pendingEnsure).rejects.toThrow(LazySandboxDestroyedError);
    await Promise.all([d1, d2]);

    expect(lifecycle.phase).toBe("destroyed");
    expect(destroy).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledWith("raced-box");
    expect(cleanup).toHaveBeenCalledOnce();
    expect(create).toHaveBeenCalledOnce();
  });

  it("converges cleanly to destroyed when destroy() races an in-flight create() that rejects", async () => {
    const createGate = deferred<string>();
    const create = vi.fn(() => createGate.promise);
    const destroy = vi.fn(async () => {});
    const cleanup = vi.fn();
    const lifecycle = new LazySandboxLifecycle({ name: "TestSandbox", create, destroy, cleanup });

    const pendingEnsure = lifecycle.ensure();
    const pendingDestroy = lifecycle.destroy();
    createGate.reject(new Error("boom during create"));

    await expect(pendingEnsure).rejects.toThrow("boom during create");
    await expect(pendingDestroy).resolves.toBeUndefined();
    expect(lifecycle.phase).toBe("destroyed");
    expect(destroy).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledOnce();
    await expect(lifecycle.ensure()).rejects.toThrow(LazySandboxDestroyedError);
  });

  it("fails closed if destroy() runs in the microtask turn between create() settling and ensure() resuming", async () => {
    const createGate = deferred<string>();
    const create = vi.fn(() => createGate.promise);
    const destroy = vi.fn(async () => {});
    const lifecycle = new LazySandboxLifecycle({ name: "TestSandbox", create, destroy });

    const pending = lifecycle.ensure();
    // Runs on the same microtask turn right after `startCreate` transitions `creating -> ready`,
    // before `awaitCreate` resumes to return the instance to the caller.
    const destroyScheduled = createGate.promise.then(() => lifecycle.destroy());

    createGate.resolve("box-1");
    await expect(pending).rejects.toThrow(LazySandboxDestroyedError);
    await destroyScheduled;
    expect(destroy).toHaveBeenCalledOnce();
    expect(destroy).toHaveBeenCalledWith("box-1");
  });

  it("always runs cleanup() and transitions to destroyed even when destroy(instance) or cleanup() throws", async () => {
    const cleanup1 = vi.fn();
    const failingDestroy = new LazySandboxLifecycle<string>({
      name: "TestSandbox",
      create: async () => "box-1",
      destroy: async () => {
        throw new Error("delete failed");
      },
      cleanup: cleanup1,
    });
    await failingDestroy.ensure();
    await expect(failingDestroy.destroy()).rejects.toThrow("delete failed");
    expect(cleanup1).toHaveBeenCalledOnce();
    expect(failingDestroy.phase).toBe("destroyed");
    await expect(failingDestroy.destroy()).resolves.toBeUndefined();

    const failingCleanup = new LazySandboxLifecycle<string>({
      name: "TestSandbox",
      create: async () => "box-2",
      destroy: async () => {},
      cleanup: async () => {
        throw new Error("cleanup failed");
      },
    });
    await failingCleanup.ensure();
    await expect(failingCleanup.destroy()).rejects.toThrow("cleanup failed");
    expect(failingCleanup.phase).toBe("destroyed");
    await expect(failingCleanup.destroy()).resolves.toBeUndefined();

    const bothThrow = new LazySandboxLifecycle<string>({
      name: "TestSandbox",
      create: async () => "box-3",
      destroy: async () => {
        throw new Error("primary destroy failed");
      },
      cleanup: () => {
        throw new Error("secondary cleanup failed");
      },
    });
    await bothThrow.ensure();
    await expect(bothThrow.destroy()).rejects.toThrow("primary destroy failed");
    expect(bothThrow.phase).toBe("destroyed");
  });
});
