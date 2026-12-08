import { describe, expect, it } from "vitest";
import type { SqlClient } from "@open-managed-agents/sql-client";
import type { SqlEventLog } from "@open-managed-agents/event-log/sql";
import type { SandboxPort } from "@open-managed-agents/sandbox";
import type { SandboxOrchestrator } from "@open-managed-agents/sandbox/orchestrator";
import type { AgentStore } from "@open-managed-agents/agent-store";
import type { MemoryStoreService } from "@open-managed-agents/memory-store";
import type { EventStreamHub } from "./lib/event-stream-hub.js";
import {
  SessionRegistry,
  SessionRegistryClosedError,
  type SessionRegistryDeps,
} from "./registry.js";
import {
  checkSessionRegistryInvariants,
  checkSessionRegistryTransitionInvariants,
  hashSessionRegistryDiscreteState,
  initialSessionRegistryFsmState,
  stepSessionRegistry,
  type SessionRegistryFsmState,
  type SessionRegistryInput,
  type SessionRegistryStepResult,
} from "./session-registry-fsm.js";

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFakeSql(options?: {
  memoryBindings?: Array<{ store_id: string; access: string }>;
  memoryQueryError?: Error;
}): SqlClient {
  return {
    prepare(sql: string) {
      const bound = {
        bind() {
          return bound;
        },
        async all<T>() {
          if (sql.includes("session_memory_stores") && options?.memoryQueryError) {
            throw options.memoryQueryError;
          }
          if (sql.includes("session_memory_stores")) {
            return { results: (options?.memoryBindings ?? []) as T[] };
          }
          return { results: [] as T[] };
        },
        async first<T>() {
          return null as T | null;
        },
        async run() {
          return { success: true };
        },
      };
      return bound;
    },
    async batch() {
      return [];
    },
    async exec() {
      return { count: 0, duration: 0 };
    },
  } as unknown as SqlClient;
}

interface FakeSandbox {
  readonly id: number;
  readonly port: SandboxPort;
  destroyedCount: number;
}

function makeRegistryHarness(overrides?: {
  buildSandbox?: (sessionId: string, workdir: string, id: number) => Promise<SandboxPort>;
  provision?: (sandbox: SandboxPort, attempt: number) => Promise<void>;
  snapshotWorkspaceNow?: () => Promise<void>;
  sql?: SqlClient;
  memoryService?: MemoryStoreService;
  onDestroy?: (id: number) => Promise<void>;
}) {
  let sandboxCounter = 0;
  let provisionCounter = 0;
  const sandboxes: FakeSandbox[] = [];

  const createSandboxRecord = (id: number): FakeSandbox => {
    const rec: FakeSandbox = {
      id,
      destroyedCount: 0,
      port: {
        async exec() {
          return "exit=0\n";
        },
        async readFile() {
          return "";
        },
        async writeFile() {
          return "";
        },
        async destroy() {
          rec.destroyedCount += 1;
          if (overrides?.onDestroy) {
            await overrides.onDestroy(id);
          }
        },
      },
    };
    sandboxes.push(rec);
    return rec;
  };

  const deps: SessionRegistryDeps = {
    sql: overrides?.sql ?? makeFakeSql(),
    hub: {
      publish() {},
      attach() {
        return () => {};
      },
    } as unknown as EventStreamHub,
    agentStore: {} as unknown as AgentStore,
    memoryService:
      overrides?.memoryService
      ?? ({
        async getStore() {
          return null;
        },
      } as unknown as MemoryStoreService),
    sandboxOrchestrator: {
      async provision(sandbox: SandboxPort) {
        const attempt = ++provisionCounter;
        if (overrides?.provision) {
          await overrides.provision(sandbox, attempt);
        }
      },
      async snapshotWorkspaceNow() {
        if (overrides?.snapshotWorkspaceNow) {
          await overrides.snapshotWorkspaceNow();
        }
      },
    } as unknown as SandboxOrchestrator,
    newEventLog() {
      return {
        append() {},
        getEvents() {
          return [];
        },
        async appendAsync() {},
        async getEventsAsync() {
          return [];
        },
      } as unknown as SqlEventLog;
    },
    async buildSandbox(sessionId, workdir) {
      const id = ++sandboxCounter;
      if (overrides?.buildSandbox) {
        return overrides.buildSandbox(sessionId, workdir, id);
      }
      return createSandboxRecord(id).port;
    },
    buildModel() {
      return {} as ReturnType<SessionRegistryDeps["buildModel"]>;
    },
    async buildTools() {
      return {};
    },
    buildHarness() {
      return {
        async run() {},
      };
    },
    async buildHarnessContext() {
      return {};
    },
    sandboxWorkdirRoot: "/tmp/oma-test-sandboxes",
    sqlDialect: "sqlite",
  };

  return {
    registry: new SessionRegistry(deps),
    sandboxes,
    createSandboxRecord,
    get buildSandboxCalls() {
      return sandboxCounter;
    },
    get provisionCalls() {
      return provisionCounter;
    },
  };
}

describe("SessionRegistry explicit FSM (pure Sans-I/O)", () => {
  it("satisfies every state and transition invariant across exhaustive state × event matrix", () => {
    const sampleStates: Array<{ label: string; state: SessionRegistryFsmState }> = [
      { label: "open/empty", state: initialSessionRegistryFsmState() },
      {
        label: "open/building(unallocated)",
        state: {
          phase: "open",
          nextBuildId: 2,
          slots: { s1: { phase: "building", buildId: 1, sandboxAllocated: false } },
        },
      },
      {
        label: "open/building(allocated)",
        state: {
          phase: "open",
          nextBuildId: 2,
          slots: { s1: { phase: "building", buildId: 1, sandboxAllocated: true } },
        },
      },
      {
        label: "open/rolling_back",
        state: {
          phase: "open",
          nextBuildId: 2,
          slots: { s1: { phase: "rolling_back", buildId: 1 } },
        },
      },
      {
        label: "open/ready",
        state: {
          phase: "open",
          nextBuildId: 2,
          slots: { s1: { phase: "ready", buildId: 1 } },
        },
      },
      {
        label: "shutting_down/building(unallocated)",
        state: {
          phase: "shutting_down",
          nextBuildId: 2,
          slots: { s1: { phase: "building", buildId: 1, sandboxAllocated: false } },
        },
      },
      {
        label: "shutting_down/building(allocated)",
        state: {
          phase: "shutting_down",
          nextBuildId: 2,
          slots: { s1: { phase: "building", buildId: 1, sandboxAllocated: true } },
        },
      },
      {
        label: "shutting_down/rolling_back",
        state: {
          phase: "shutting_down",
          nextBuildId: 2,
          slots: { s1: { phase: "rolling_back", buildId: 1 } },
        },
      },
      {
        label: "shutting_down/tearing_down",
        state: {
          phase: "shutting_down",
          nextBuildId: 2,
          slots: { s1: { phase: "tearing_down", buildId: 1 } },
        },
      },
      {
        label: "closed/empty",
        state: { phase: "closed", nextBuildId: 2, slots: {} },
      },
    ];

    const inputs: readonly SessionRegistryInput[] = [
      { type: "get_or_create", sessionId: "s1" },
      { type: "get_or_create", sessionId: "s2" },
      { type: "sandbox_acquired", sessionId: "s1", buildId: 1 },
      { type: "sandbox_acquired", sessionId: "s1", buildId: 99 },
      { type: "build_succeeded", sessionId: "s1", buildId: 1 },
      { type: "build_succeeded", sessionId: "s1", buildId: 99 },
      { type: "build_failed", sessionId: "s1", buildId: 1 },
      { type: "build_failed", sessionId: "s1", buildId: 99 },
      { type: "rollback_completed", sessionId: "s1", buildId: 1 },
      { type: "rollback_completed", sessionId: "s1", buildId: 99 },
      { type: "begin_shutdown" },
      { type: "teardown_completed", sessionId: "s1", buildId: 1 },
      { type: "teardown_completed", sessionId: "s1", buildId: 99 },
    ];

    for (const { label, state } of sampleStates) {
      expect(checkSessionRegistryInvariants(state), `pre-invariants for ${label}`).toEqual([]);
      for (const input of inputs) {
        const result = stepSessionRegistry(state, input);
        expect(
          checkSessionRegistryTransitionInvariants(state, input, result),
          `transition ${label} + ${JSON.stringify(input)}`,
        ).toEqual([]);
      }
    }
  });

  it("explores full discrete state space via BFS and proves safety + liveness convergence", () => {
    const sessions = ["s1", "s2"] as const;
    const initial = initialSessionRegistryFsmState();
    const visited = new Map<string, SessionRegistryFsmState>();
    const adjacency = new Map<string, Set<string>>();
    const reachedPhases = new Set<string>();
    const reachedSlotPhases = new Set<string>();
    const queue: string[] = [];

    const startKey = hashSessionRegistryDiscreteState(initial);
    visited.set(startKey, initial);
    adjacency.set(startKey, new Set());
    queue.push(startKey);

    let transitions = 0;
    for (let head = 0; head < queue.length; head += 1) {
      const key = queue[head]!;
      const current = visited.get(key)!;
      expect(checkSessionRegistryInvariants(current)).toEqual([]);
      reachedPhases.add(current.phase);
      for (const slot of Object.values(current.slots)) {
        reachedSlotPhases.add(slot.phase);
      }

      const actions: SessionRegistryInput[] = [{ type: "begin_shutdown" }];
      for (const sessionId of sessions) {
        actions.push({ type: "get_or_create", sessionId });
        const buildId = current.slots[sessionId]?.buildId ?? 1;
        actions.push(
          { type: "sandbox_acquired", sessionId, buildId },
          { type: "sandbox_acquired", sessionId, buildId: buildId + 1 },
          { type: "build_succeeded", sessionId, buildId },
          { type: "build_failed", sessionId, buildId },
          { type: "rollback_completed", sessionId, buildId },
          { type: "teardown_completed", sessionId, buildId },
        );
      }

      const out = adjacency.get(key)!;
      for (const action of actions) {
        const result = stepSessionRegistry(current, action);
        transitions += 1;
        expect(checkSessionRegistryTransitionInvariants(current, action, result)).toEqual([]);

        const nextKey = hashSessionRegistryDiscreteState(result.state);
        out.add(nextKey);
        if (!visited.has(nextKey)) {
          visited.set(nextKey, result.state);
          adjacency.set(nextKey, new Set());
          queue.push(nextKey);
        }
      }
    }

    expect(transitions).toBeGreaterThan(200);
    expect(reachedPhases).toEqual(new Set(["open", "shutting_down", "closed"]));
    expect(reachedSlotPhases).toEqual(new Set(["building", "rolling_back", "ready", "tearing_down"]));

    // Liveness: reverse BFS from closed|[] proves every reachable state can converge cleanly to closed.
    const reverseAdj = new Map<string, Set<string>>();
    for (const key of visited.keys()) reverseAdj.set(key, new Set());
    for (const [from, targets] of adjacency.entries()) {
      for (const to of targets) {
        reverseAdj.get(to)?.add(from);
      }
    }

    const closedKey = "closed|[]";
    expect(visited.has(closedKey)).toBe(true);
    const canClose = new Set<string>([closedKey]);
    const backQueue = [closedKey];
    for (let head = 0; head < backQueue.length; head += 1) {
      const target = backQueue[head]!;
      for (const prev of reverseAdj.get(target) ?? []) {
        if (!canClose.has(prev)) {
          canClose.add(prev);
          backQueue.push(prev);
        }
      }
    }
    expect(canClose.size).toBe(visited.size);
  });

  it("anti-vacuity: transition invariant checker catches sandbox leak, closed admission, and shutdown race mutants", () => {
    const buildingWithSandbox: SessionRegistryFsmState = {
      phase: "open",
      nextBuildId: 2,
      slots: { s1: { phase: "building", buildId: 1, sandboxAllocated: true } },
    };

    // Mutant 1: build_failed evicts without destroying allocated sandbox.
    const leakedResult: SessionRegistryStepResult = {
      ok: true,
      state: { phase: "open", nextBuildId: 2, slots: {} },
      effects: [{ type: "evict_slot", sessionId: "s1", buildId: 1 }],
    };
    const leakViolations = checkSessionRegistryTransitionInvariants(
      buildingWithSandbox,
      { type: "build_failed", sessionId: "s1", buildId: 1 },
      leakedResult,
    );
    expect(leakViolations.some((v) => v.code === "REG-INV-NO-SANDBOX-LEAK")).toBe(true);

    // Mutant 2: get_or_create admitted after registry closed.
    const closedState: SessionRegistryFsmState = { phase: "closed", nextBuildId: 2, slots: {} };
    const badAdmitResult: SessionRegistryStepResult = {
      ok: true,
      state: {
        phase: "closed",
        nextBuildId: 3,
        slots: { s2: { phase: "building", buildId: 2, sandboxAllocated: false } },
      },
      effects: [{ type: "start_build", sessionId: "s2", buildId: 2 }],
    };
    const admitViolations = checkSessionRegistryTransitionInvariants(
      closedState,
      { type: "get_or_create", sessionId: "s2" },
      badAdmitResult,
    );
    expect(admitViolations.some((v) => v.code === "REG-INV-ADMISSION-CLOSED")).toBe(true);
    expect(admitViolations.some((v) => v.code === "REG-INV-CLOSED-EMPTY")).toBe(true);

    // Mutant 3: build_succeeded installs ready slot during shutting_down.
    const shuttingDownBuilding: SessionRegistryFsmState = {
      phase: "shutting_down",
      nextBuildId: 2,
      slots: { s1: { phase: "building", buildId: 1, sandboxAllocated: true } },
    };
    const badReadyResult: SessionRegistryStepResult = {
      ok: true,
      state: {
        phase: "shutting_down",
        nextBuildId: 2,
        slots: { s1: { phase: "ready", buildId: 1 } },
      },
      effects: [{ type: "commit_ready", sessionId: "s1", buildId: 1 }],
    };
    const shutdownViolations = checkSessionRegistryTransitionInvariants(
      shuttingDownBuilding,
      { type: "build_succeeded", sessionId: "s1", buildId: 1 },
      badReadyResult,
    );
    expect(shutdownViolations.some((v) => v.code === "REG-INV-SHUTDOWN-NO-READY")).toBe(true);
    expect(shutdownViolations.some((v) => v.code === "REG-INV-SHUTDOWN-ABORT-BUILD")).toBe(true);
  });
});

describe("SessionRegistry runtime rollback and shutdown races (issue #674 5A)", () => {
  it("destroys sandbox and evicts slot on provision failure so subsequent getOrCreate succeeds", async () => {
    const h = makeRegistryHarness({
      async provision(_sandbox, attempt) {
        if (attempt === 1) {
          throw new Error("transient provision error");
        }
      },
    });

    await expect(h.registry.getOrCreate("sess_5a", "tenant_1")).rejects.toThrow(
      "transient provision error",
    );

    expect(h.buildSandboxCalls).toBe(1);
    expect(h.sandboxes[0]?.destroyedCount).toBe(1);
    expect(h.registry.state.slots["sess_5a"]).toBeUndefined();
    expect(await h.registry.getApiTokenUsage("sess_5a")).toBeNull();

    // Retry must succeed cleanly instead of returning the poisoned rejection.
    const entry = await h.registry.getOrCreate("sess_5a", "tenant_1");
    expect(h.buildSandboxCalls).toBe(2);
    expect(h.sandboxes[1]?.destroyedCount).toBe(0);
    expect(entry.sandbox).toBe(h.sandboxes[1]?.port);
    expect(h.registry.state.slots["sess_5a"]?.phase).toBe("ready");
    expect(await h.registry.getApiTokenUsage("sess_5a")).not.toBeNull();
  });

  it("preserves original provision error and still evicts slot when rollback sandbox.destroy() throws", async () => {
    const h = makeRegistryHarness({
      async provision(_sandbox, attempt) {
        if (attempt === 1) throw new Error("root provision failure");
      },
      async onDestroy(id) {
        if (id === 1) throw new Error("destroy transport failure");
      },
    });

    await expect(h.registry.getOrCreate("sess_destroy_err", "tenant_1")).rejects.toThrow(
      "root provision failure",
    );
    expect(h.sandboxes[0]?.destroyedCount).toBe(1);
    expect(h.registry.state.slots["sess_destroy_err"]).toBeUndefined();

    const entry = await h.registry.getOrCreate("sess_destroy_err", "tenant_1");
    expect(entry.sandbox).toBe(h.sandboxes[1]?.port);
  });

  it("evicts slot without calling destroy when buildSandbox rejects or throws synchronously", async () => {
    let calls = 0;
    const h = makeRegistryHarness({
      buildSandbox(_sessionId, _workdir, id) {
        calls += 1;
        if (calls === 1) {
          throw new Error("sync buildSandbox failure");
        }
        if (calls === 2) {
          return Promise.reject(new Error("async buildSandbox failure"));
        }
        return Promise.resolve(h.createSandboxRecord(id).port);
      },
    });

    await expect(h.registry.getOrCreate("sess_build_err", "tenant_1")).rejects.toThrow(
      "sync buildSandbox failure",
    );
    expect(h.registry.state.slots["sess_build_err"]).toBeUndefined();

    await expect(h.registry.getOrCreate("sess_build_err", "tenant_1")).rejects.toThrow(
      "async buildSandbox failure",
    );
    expect(h.registry.state.slots["sess_build_err"]).toBeUndefined();

    const entry = await h.registry.getOrCreate("sess_build_err", "tenant_1");
    expect(entry.sandbox).toBe(h.sandboxes[0]?.port);
  });

  it("destroys sandbox and evicts slot when SQL query fails after buildSandbox", async () => {
    let failSql = true;
    const sql: SqlClient = {
      prepare(query: string) {
        const stmt = {
          bind() {
            return stmt;
          },
          async all<T>() {
            if (query.includes("session_memory_stores") && failSql) {
              throw new Error("sql connection lost");
            }
            return { results: [] as T[] };
          },
          async first<T>() {
            return null as T | null;
          },
          async run() {
            return { success: true };
          },
        };
        return stmt;
      },
      async batch() {
        return [];
      },
      async exec() {
        return { count: 0, duration: 0 };
      },
    } as unknown as SqlClient;

    const h = makeRegistryHarness({ sql });

    await expect(h.registry.getOrCreate("sess_sql_err", "tenant_1")).rejects.toThrow(
      "sql connection lost",
    );
    expect(h.sandboxes[0]?.destroyedCount).toBe(1);
    expect(h.provisionCalls).toBe(0);

    failSql = false;
    const entry = await h.registry.getOrCreate("sess_sql_err", "tenant_1");
    expect(entry.sandbox).toBe(h.sandboxes[1]?.port);
  });

  it("coalesces concurrent getOrCreate calls for the same session onto one build", async () => {
    const provisionGate = createDeferred<void>();
    const h = makeRegistryHarness({
      async provision() {
        await provisionGate.promise;
      },
    });

    const p1 = h.registry.getOrCreate("sess_shared", "tenant_1");
    const p2 = h.registry.getOrCreate("sess_shared", "tenant_1");
    expect(h.registry.state.slots["sess_shared"]?.phase).toBe("building");

    provisionGate.resolve();
    const [e1, e2] = await Promise.all([p1, p2]);
    expect(e1).toBe(e2);
    expect(h.buildSandboxCalls).toBe(1);
    expect(h.provisionCalls).toBe(1);
  });

  it("rejects getOrCreate during and after shutdown and tears down ready sessions cleanly", async () => {
    const h = makeRegistryHarness();
    await h.registry.getOrCreate("sess_ready", "tenant_1");
    expect(h.registry.phase).toBe("open");

    await Promise.all([h.registry.shutdown(), h.registry.shutdown()]);
    expect(h.registry.phase).toBe("closed");
    expect(h.sandboxes[0]?.destroyedCount).toBe(1);
    expect(Object.keys(h.registry.state.slots)).toEqual([]);

    await expect(h.registry.getOrCreate("sess_after_close", "tenant_1")).rejects.toBeInstanceOf(
      SessionRegistryClosedError,
    );
    expect(h.buildSandboxCalls).toBe(1);
  });

  it("aborts in-flight buildSandbox during shutdown, destroys sandbox without provisioning, and waits before closing", async () => {
    const buildGate = createDeferred<void>();
    const destroyGate = createDeferred<void>();
    let shutdownResolved = false;

    const h = makeRegistryHarness({
      async buildSandbox(_sessionId, _workdir, id) {
        await buildGate.promise;
        return h.createSandboxRecord(id).port;
      },
      async onDestroy() {
        await destroyGate.promise;
      },
    });

    const pBuild = h.registry.getOrCreate("sess_inflight_build", "tenant_1");
    const pShutdown = h.registry.shutdown().then(() => {
      shutdownResolved = true;
    });

    expect(h.registry.phase).toBe("shutting_down");
    // New getOrCreate while shutting_down is rejected immediately.
    await expect(h.registry.getOrCreate("sess_new", "tenant_1")).rejects.toBeInstanceOf(
      SessionRegistryClosedError,
    );

    // Sandbox finishes allocating after shutdown started.
    buildGate.resolve();
    await Promise.resolve();
    await Promise.resolve();

    // Shutdown must wait for rollback sandbox.destroy() to complete before resolving.
    expect(shutdownResolved).toBe(false);
    expect(h.provisionCalls).toBe(0);

    destroyGate.resolve();
    await expect(pBuild).rejects.toBeInstanceOf(SessionRegistryClosedError);
    await pShutdown;

    expect(shutdownResolved).toBe(true);
    expect(h.registry.phase).toBe("closed");
    expect(h.sandboxes[0]?.destroyedCount).toBe(1);
    expect(Object.keys(h.registry.state.slots)).toEqual([]);
  });

  it("destroys sandbox and rejects build if shutdown begins while provision() is in flight", async () => {
    const provisionStarted = createDeferred<void>();
    const provisionGate = createDeferred<void>();

    const h = makeRegistryHarness({
      async provision() {
        provisionStarted.resolve();
        await provisionGate.promise;
      },
    });

    const pBuild = h.registry.getOrCreate("sess_inflight_prov", "tenant_1");
    await provisionStarted.promise;

    const pShutdown = h.registry.shutdown();
    expect(h.registry.phase).toBe("shutting_down");

    provisionGate.resolve();

    await expect(pBuild).rejects.toBeInstanceOf(SessionRegistryClosedError);
    await pShutdown;

    expect(h.registry.phase).toBe("closed");
    expect(h.sandboxes[0]?.destroyedCount).toBe(1);
    expect(Object.keys(h.registry.state.slots)).toEqual([]);
  });

  it("completes shutdown cleanly when an in-flight provision fails during shutting_down", async () => {
    const provisionStarted = createDeferred<void>();
    const provisionGate = createDeferred<void>();

    const h = makeRegistryHarness({
      async provision() {
        provisionStarted.resolve();
        await provisionGate.promise;
      },
    });

    const pBuild = h.registry.getOrCreate("sess_fail_during_shutdown", "tenant_1");
    await provisionStarted.promise;

    const pShutdown = h.registry.shutdown();
    expect(h.registry.phase).toBe("shutting_down");

    provisionGate.reject(new Error("provision failed mid-shutdown"));

    await expect(pBuild).rejects.toThrow("provision failed mid-shutdown");
    await pShutdown;

    expect(h.registry.phase).toBe("closed");
    expect(h.sandboxes[0]?.destroyedCount).toBe(1);
    expect(Object.keys(h.registry.state.slots)).toEqual([]);
  });
});
