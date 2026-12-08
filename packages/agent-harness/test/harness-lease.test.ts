import { describe, expect, it } from "vitest";
import type { HarnessDisposeReason, HarnessInterface } from "../src/interface";
import {
  HarnessLease,
  HarnessLeaseDisposedError,
  HarnessLeaseSupersededError,
  registerHarness,
} from "../src/registry";
import {
  checkHarnessLeaseInvariants,
  checkHarnessLeaseTransitionInvariants,
  hashHarnessLeaseDiscreteState,
  initialHarnessLeaseFsmState,
  stepHarnessLease,
  type HarnessLeaseFsmState,
  type HarnessLeaseInput,
  type HarnessLeaseStepResult,
} from "../src/harness-lease-fsm";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("HarnessLease explicit FSM (pure Sans-I/O)", () => {
  it("satisfies every state and transition invariant across exhaustive state × event matrix", () => {
    const sampleStates: Array<{ label: string; state: HarnessLeaseFsmState }> = [
      { label: "empty(0)", state: initialHarnessLeaseFsmState() },
      { label: "empty(3)", state: { phase: "empty", generation: 3 } },
      { label: "active(1,k1)", state: { phase: "active", generation: 1, key: "k1" } },
      {
        label: "replacing(2,k1,disposing_old)",
        state: { phase: "replacing", generation: 2, targetKey: "k1", stage: "disposing_old" },
      },
      {
        label: "replacing(2,k1,creating)",
        state: { phase: "replacing", generation: 2, targetKey: "k1", stage: "creating" },
      },
      { label: "disposed(4)", state: { phase: "disposed", generation: 4 } },
    ];

    const inputs: readonly HarnessLeaseInput[] = [
      { type: "begin_resolve", key: "k1" },
      { type: "begin_resolve", key: "k2" },
      { type: "old_disposed", generation: 1 },
      { type: "old_disposed", generation: 2 },
      { type: "old_disposed", generation: 99 },
      { type: "commit_resolve", generation: 1, key: "k1" },
      { type: "commit_resolve", generation: 2, key: "k1" },
      { type: "commit_resolve", generation: 2, key: "k2" },
      { type: "commit_resolve", generation: 99, key: "k1" },
      { type: "resolve_failed", generation: 1 },
      { type: "resolve_failed", generation: 2 },
      { type: "resolve_failed", generation: 99 },
      { type: "begin_dispose", reason: "replace" },
      { type: "begin_dispose", reason: "shutdown" },
      { type: "begin_dispose", reason: "destroy" },
    ];

    for (const { label, state } of sampleStates) {
      expect(checkHarnessLeaseInvariants(state), `pre-invariants for ${label}`).toEqual([]);
      for (const input of inputs) {
        const result = stepHarnessLease(state, input);
        expect(
          checkHarnessLeaseTransitionInvariants(state, input, result),
          `transition ${label} + ${JSON.stringify(input)}`,
        ).toEqual([]);
      }
    }
  });

  it("explores full discrete state space via BFS and proves safety + liveness", () => {
    const keys = ["k1", "k2"] as const;
    const initial = initialHarnessLeaseFsmState();
    const visited = new Map<string, HarnessLeaseFsmState>();
    const adjacency = new Map<string, Set<string>>();
    const queue: string[] = [];

    const startKey = hashHarnessLeaseDiscreteState(initial);
    visited.set(startKey, initial);
    adjacency.set(startKey, new Set());
    queue.push(startKey);

    let transitions = 0;
    for (let head = 0; head < queue.length; head += 1) {
      const discreteKey = queue[head]!;
      const current = visited.get(discreteKey)!;
      expect(checkHarnessLeaseInvariants(current)).toEqual([]);

      const actions: HarnessLeaseInput[] = [
        { type: "begin_dispose", reason: "replace" },
        { type: "begin_dispose", reason: "shutdown" },
        { type: "begin_dispose", reason: "destroy" },
      ];
      for (const key of keys) {
        actions.push({ type: "begin_resolve", key });
        actions.push(
          { type: "commit_resolve", generation: current.generation, key },
          { type: "commit_resolve", generation: current.generation + 1, key },
        );
      }
      actions.push(
        { type: "old_disposed", generation: current.generation },
        { type: "old_disposed", generation: current.generation + 1 },
        { type: "resolve_failed", generation: current.generation },
        { type: "resolve_failed", generation: current.generation + 1 },
      );

      const out = adjacency.get(discreteKey)!;
      for (const action of actions) {
        const result = stepHarnessLease(current, action);
        transitions += 1;
        expect(checkHarnessLeaseTransitionInvariants(current, action, result)).toEqual([]);

        const nextDiscreteKey = hashHarnessLeaseDiscreteState(result.state);
        out.add(nextDiscreteKey);
        if (!visited.has(nextDiscreteKey)) {
          visited.set(nextDiscreteKey, result.state);
          adjacency.set(nextDiscreteKey, new Set());
          queue.push(nextDiscreteKey);
        }
      }
    }

    expect(transitions).toBeGreaterThan(80);
    expect(new Set(visited.keys())).toEqual(
      new Set([
        "empty",
        "active:k1",
        "active:k2",
        "replacing:k1:disposing_old",
        "replacing:k1:creating",
        "replacing:k2:disposing_old",
        "replacing:k2:creating",
        "disposed",
      ]),
    );

    // Every reachable state can reach disposed in 1 step; disposed only self-loops.
    for (const [stateKey, targets] of adjacency.entries()) {
      expect(targets.has("disposed"), `${stateKey} must reach disposed`).toBe(true);
      if (stateKey === "disposed") {
        expect(targets).toEqual(new Set(["disposed"]));
      }
    }
  });

  it("anti-vacuity: invariant checker catches zombie install, post-dispose resolve, and generation regression mutants", () => {
    const disposed: HarnessLeaseFsmState = { phase: "disposed", generation: 3 };

    // Mutant 1: late commit_resolve resurrects active harness after dispose("destroy").
    const zombieInstall: HarnessLeaseStepResult = {
      ok: true,
      state: { phase: "active", generation: 2, key: "k2" },
      effects: [{ type: "install_active", generation: 2, key: "k2" }],
    };
    const zombieViolations = checkHarnessLeaseTransitionInvariants(
      disposed,
      { type: "commit_resolve", generation: 2, key: "k2" },
      zombieInstall,
    );
    expect(zombieViolations.some((v) => v.code === "LEASE-INV-DISPOSED-ABSORBING")).toBe(true);
    expect(zombieViolations.some((v) => v.code === "LEASE-INV-INSTALL-GUARD")).toBe(true);
    expect(zombieViolations.some((v) => v.code === "LEASE-INV-GEN-MONOTONIC")).toBe(true);

    // Mutant 2: rejected commit_resolve drops harness without emitting dispose_obsolete.
    const leakedObsolete: HarnessLeaseStepResult = {
      ok: false,
      reason: "disposed",
      state: disposed,
      effects: [],
    };
    const leakViolations = checkHarnessLeaseTransitionInvariants(
      disposed,
      { type: "commit_resolve", generation: 2, key: "k2" },
      leakedObsolete,
    );
    expect(leakViolations.some((v) => v.code === "LEASE-INV-NO-ZOMBIE-LEAK")).toBe(true);

    // Mutant 3: begin_resolve succeeds after dispose("destroy").
    const badResolveAfterDispose: HarnessLeaseStepResult = {
      ok: true,
      state: { phase: "replacing", generation: 4, targetKey: "k1", stage: "disposing_old" },
      effects: [{ type: "start_replace", generation: 4, key: "k1", disposeActive: false }],
    };
    const resolveViolations = checkHarnessLeaseTransitionInvariants(
      disposed,
      { type: "begin_resolve", key: "k1" },
      badResolveAfterDispose,
    );
    expect(resolveViolations.some((v) => v.code === "LEASE-INV-NO-RESOLVE-AFTER-DISPOSE")).toBe(true);
  });
});

describe("HarnessLease async concurrency and disposal races (issue #674 6A)", () => {
  it("prevents zombie harness installation when resolve() races dispose('destroy') during old harness disposal", async () => {
    const disposeStarted = createDeferred<void>();
    const disposeGate = createDeferred<void>();
    const disposedLog: Array<{ id: number; reason: HarnessDisposeReason | undefined }> = [];
    let createdCount = 0;

    registerHarness("lease-race-6a", () => {
      const id = ++createdCount;
      return {
        run: async () => {},
        dispose: async (reason) => {
          disposedLog.push({ id, reason });
          if (id === 1) {
            disposeStarted.resolve();
            await disposeGate.promise;
          }
        },
      };
    });

    const lease = new HarnessLease();
    const first = await lease.resolve("agent:v1", "lease-race-6a");
    expect(createdCount).toBe(1);
    expect(lease.state).toEqual({ phase: "active", generation: 1, key: "agent:v1" });

    // Start replacing v1 -> v2; pauses inside H1.dispose("replace").
    const pResolve = lease.resolve("agent:v2", "lease-race-6a");
    await disposeStarted.promise;

    // External destroy races while H1.dispose("replace") is pending.
    let destroySettled = false;
    const pDestroy = lease.dispose("destroy").then(() => {
      destroySettled = true;
    });

    // dispose("destroy") must wait for H1's in-flight disposal to finish.
    await Promise.resolve();
    expect(destroySettled).toBe(false);
    expect(lease.state.phase).toBe("disposed");

    disposeGate.resolve();

    await expect(pResolve).rejects.toBeInstanceOf(HarnessLeaseDisposedError);
    await pDestroy;

    expect(destroySettled).toBe(true);
    expect(createdCount).toBe(1);
    expect(disposedLog).toEqual([{ id: 1, reason: "replace" }]);
    expect(lease.state.phase).toBe("disposed");

    // Verify no zombie harness is active and subsequent resolve() rejects cleanly.
    await expect(lease.resolve("agent:v2", "lease-race-6a")).rejects.toBeInstanceOf(
      HarnessLeaseDisposedError,
    );
    await expect(lease.resolve("agent:v1", "lease-race-6a")).rejects.toBeInstanceOf(
      HarnessLeaseDisposedError,
    );
    expect(createdCount).toBe(1);
    expect(first).toBeDefined();
  });

  it("disposes newly created harness and rejects if dispose('destroy') happens while awaiting async create()", async () => {
    const createGate = createDeferred<HarnessInterface>();
    const disposedLog: Array<{ id: number; reason: HarnessDisposeReason | undefined }> = [];
    let createdCount = 0;

    const lease = new HarnessLease({
      async create() {
        return createGate.promise;
      },
    });

    const pResolve = lease.resolve("agent:v1", "async-harness");
    await Promise.resolve();
    expect(lease.state).toEqual({
      phase: "replacing",
      generation: 1,
      targetKey: "agent:v1",
      stage: "creating",
    });

    // dispose("destroy") settles immediately without deadlocking on createGate.
    await lease.dispose("destroy");
    expect(lease.state).toEqual({ phase: "disposed", generation: 2 });

    const lateId = ++createdCount;
    createGate.resolve({
      run: async () => {},
      dispose: async (reason) => {
        disposedLog.push({ id: lateId, reason });
      },
    });

    await expect(pResolve).rejects.toBeInstanceOf(HarnessLeaseDisposedError);
    expect(disposedLog).toEqual([{ id: 1, reason: "destroy" }]);
    expect(lease.state).toEqual({ phase: "disposed", generation: 2 });
  });

  it("rejects resolve() immediately after dispose('destroy') and keeps repeated dispose idempotent", async () => {
    let createdCount = 0;
    const disposedLog: string[] = [];

    const lease = new HarnessLease({
      create() {
        const id = ++createdCount;
        return {
          run: async () => {},
          dispose: async (reason) => {
            disposedLog.push(`${id}:${reason}`);
          },
        };
      },
    });

    await lease.resolve("k1");
    await Promise.all([lease.dispose("destroy"), lease.dispose("destroy")]);
    await lease.dispose("shutdown");

    expect(disposedLog).toEqual(["1:destroy"]);
    expect(lease.state.phase).toBe("disposed");

    await expect(lease.resolve("k1")).rejects.toBeInstanceOf(HarnessLeaseDisposedError);
    await expect(lease.resolve("k2")).rejects.toBeInstanceOf(HarnessLeaseDisposedError);
    expect(createdCount).toBe(1);
  });

  it("handles concurrent resolve(keyA) vs resolve(keyB) during old disposal without creating obsolete keyA", async () => {
    const h0DisposeGate = createDeferred<void>();
    const disposedLog: string[] = [];
    const createdNames: string[] = [];

    const lease = new HarnessLease({
      create(name = "default") {
        createdNames.push(name);
        return {
          run: async () => {},
          dispose: async (reason) => {
            disposedLog.push(`${name}:${reason}`);
            if (name === "h0") {
              await h0DisposeGate.promise;
            }
          },
        };
      },
    });

    await lease.resolve("k0", "h0");
    const p1 = lease.resolve("k1", "h1");
    const p2 = lease.resolve("k2", "h2");

    // Neither h1 nor h2 may be created before h0 finishes disposing.
    await Promise.resolve();
    expect(createdNames).toEqual(["h0"]);

    h0DisposeGate.resolve();

    await expect(p1).rejects.toBeInstanceOf(HarnessLeaseSupersededError);
    const winner = await p2;

    expect(createdNames).toEqual(["h0", "h2"]);
    expect(disposedLog).toEqual(["h0:replace"]);
    expect(lease.state).toEqual({ phase: "active", generation: 3, key: "k2" });
    expect(await lease.resolve("k2", "h2")).toBe(winner);

    await lease.dispose("destroy");
    expect(disposedLog).toEqual(["h0:replace", "h2:destroy"]);
  });

  it("disposes obsolete harness when a slower async create(keyA) finishes after faster resolve(keyB)", async () => {
    const createH1Gate = createDeferred<HarnessInterface>();
    const disposedLog: string[] = [];

    const lease = new HarnessLease({
      create(name = "default") {
        if (name === "h1") return createH1Gate.promise;
        return {
          run: async () => {},
          dispose: async (reason) => {
            disposedLog.push(`${name}:${reason}`);
          },
        };
      },
    });

    const p1 = lease.resolve("k1", "h1");
    await Promise.resolve();

    // Newer resolve("k2") supersedes "k1" and completes first.
    const h2 = await lease.resolve("k2", "h2");
    expect(lease.state).toEqual({ phase: "active", generation: 2, key: "k2" });

    // Slower h1 finishes creating after h2 is already active -> must dispose h1 and not clobber h2.
    createH1Gate.resolve({
      run: async () => {},
      dispose: async (reason) => {
        disposedLog.push(`h1:${reason}`);
      },
    });

    await expect(p1).rejects.toBeInstanceOf(HarnessLeaseSupersededError);
    expect(disposedLog).toEqual(["h1:replace"]);
    expect(lease.state).toEqual({ phase: "active", generation: 2, key: "k2" });
    expect(await lease.resolve("k2", "h2")).toBe(h2);

    await lease.dispose("destroy");
    expect(disposedLog).toEqual(["h1:replace", "h2:destroy"]);
  });

  it("coalesces concurrent resolve() calls for the same key onto one created instance", async () => {
    const createGate = createDeferred<HarnessInterface>();
    let createCalls = 0;

    const lease = new HarnessLease({
      create() {
        createCalls += 1;
        return createGate.promise;
      },
    });

    const p1 = lease.resolve("same-key", "h");
    const p2 = lease.resolve("same-key", "h");
    expect(createCalls).toBe(1);

    const instance: HarnessInterface = { run: async () => {} };
    createGate.resolve(instance);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(instance);
    expect(r2).toBe(instance);
    expect(createCalls).toBe(1);
    expect(lease.state).toEqual({ phase: "active", generation: 1, key: "same-key" });
  });

  it("recovers cleanly to empty when create() or old.dispose() throws, allowing fallback resolve", async () => {
    let failCreate = true;
    const lease = new HarnessLease({
      create(name) {
        if (failCreate) throw new Error(`Unknown harness: "${name}"`);
        return { run: async () => {} };
      },
    });

    await expect(lease.resolve("agent:v1:missing", "missing")).rejects.toThrow(
      'Unknown harness: "missing"',
    );
    expect(lease.state).toEqual({ phase: "empty", generation: 1 });

    failCreate = false;
    const fallback = await lease.resolve("agent:v1:default", "default");
    expect(fallback).toBeDefined();
    expect(lease.state).toEqual({ phase: "active", generation: 2, key: "agent:v1:default" });

    // Also verify recovery when old.dispose("replace") throws during replacement.
    let created = 0;
    const leaseWithFailingDispose = new HarnessLease({
      create() {
        const id = ++created;
        return {
          run: async () => {},
          dispose: async () => {
            if (id === 1) throw new Error("old harness dispose boom");
          },
        };
      },
    });
    await leaseWithFailingDispose.resolve("k1");
    await expect(leaseWithFailingDispose.resolve("k2")).rejects.toThrow("old harness dispose boom");
    expect(leaseWithFailingDispose.state).toEqual({ phase: "empty", generation: 2 });

    const recovered = await leaseWithFailingDispose.resolve("k2");
    expect(recovered).toBeDefined();
    expect(leaseWithFailingDispose.state).toEqual({ phase: "active", generation: 3, key: "k2" });
  });

  it("disposes newly created harness if factory re-entrantly triggers dispose('destroy')", async () => {
    const disposedLog: string[] = [];
    const lease = new HarnessLease({
      create() {
        void lease.dispose("destroy");
        return {
          run: async () => {},
          dispose: async (reason) => {
            disposedLog.push(`reentrant:${reason}`);
          },
        };
      },
    });

    await expect(lease.resolve("k1")).rejects.toBeInstanceOf(HarnessLeaseDisposedError);
    expect(disposedLog).toEqual(["reentrant:destroy"]);
    expect(lease.state.phase).toBe("disposed");
  });
});
