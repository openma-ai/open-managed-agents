import { describe, expect, it } from "vitest";
import type { LanguageModel } from "ai";
import type { AgentConfig, SessionEvent, UserMessageEvent } from "@open-managed-agents/shared";
import type { SandboxPort } from "@open-managed-agents/sandbox";
import { createBetterSqlite3SqlClient } from "@open-managed-agents/sql-client";
import {
  ensureSchema as ensureEventLogSchema,
  SqlEventLog,
  SqlStreamRepo,
} from "@open-managed-agents/event-log/sql";
import {
  RuntimeAdapterImpl,
  SessionMachineTransitionError,
  SessionStateMachine,
  type RuntimeAdapter,
  type SessionHarness,
  type SessionHarnessDisposeReason,
  type SessionMachineDeps,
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

const baseAgent: AgentConfig = {
  id: "agent_fsm",
  name: "FSM Agent",
  model: "model_fsm",
  system: "",
  tools: [],
  harness: "default",
  version: 1,
  created_at: "2026-09-01T00:00:00.000Z",
};

const userMessage = {
  type: "user.message",
  content: [{ type: "text", text: "hello" }],
} as UserMessageEvent;

interface HarnessCounters {
  beginTurnCalls: Array<{ sessionId: string; turnId: string }>;
  endTurns: Array<{ sessionId: string; turnId: string; status: "idle" | "destroyed" }>;
  hintInFlightCalls: Array<{ sessionId: string; turnId: string }>;
  loadAgentCalls: number;
  mountMemoryCalls: number;
  mountOutputsCalls: number;
  buildToolsCalls: number;
  buildModelCalls: number;
  buildContextCalls: number;
  harnessBuilds: number;
  harnessRuns: number;
  harnessDisposes: SessionHarnessDisposeReason[];
  beforeSandboxDestroyCalls: number;
  sandboxDestroyCalls: number;
  sandboxDestroyed: boolean;
}

function createHarnessFixture(overrides: {
  loadAgent?: (agentId: string) => Promise<AgentConfig | null>;
  beginTurn?: (sessionId: string, turnId: string) => Promise<void>;
  endTurn?: (sessionId: string, turnId: string, status: "idle" | "destroyed") => Promise<void>;
  listOrphanTurns?: RuntimeAdapter["listOrphanTurns"];
  eventLog?: RuntimeAdapter["eventLog"];
  streams?: RuntimeAdapter["streams"];
  mountMemoryStores?: SessionMachineDeps["mountMemoryStores"];
  mountSessionOutputs?: SessionMachineDeps["mountSessionOutputs"];
  buildTools?: SessionMachineDeps["buildTools"];
  buildModel?: SessionMachineDeps["buildModel"];
  buildHarnessContext?: SessionMachineDeps["buildHarnessContext"];
  buildHarness?: (agent: AgentConfig, counters: HarnessCounters) => SessionHarness;
  beforeSandboxDestroy?: () => Promise<void>;
  sandboxDestroy?: () => Promise<void>;
} = {}) {
  const counters: HarnessCounters = {
    beginTurnCalls: [],
    endTurns: [],
    hintInFlightCalls: [],
    loadAgentCalls: 0,
    mountMemoryCalls: 0,
    mountOutputsCalls: 0,
    buildToolsCalls: 0,
    buildModelCalls: 0,
    buildContextCalls: 0,
    harnessBuilds: 0,
    harnessRuns: 0,
    harnessDisposes: [],
    beforeSandboxDestroyCalls: 0,
    sandboxDestroyCalls: 0,
    sandboxDestroyed: false,
  };

  const adapter = {
    eventLog: overrides.eventLog ?? {
      append: async () => {},
      getEvents: () => [],
      getEventsAsync: async () => [],
    },
    streams: overrides.streams ?? {
      listByStatus: async () => [],
      end: async () => {},
    },
    beginTurn: async (sessionId: string, turnId: string) => {
      counters.beginTurnCalls.push({ sessionId, turnId });
      if (overrides.beginTurn) {
        await overrides.beginTurn(sessionId, turnId);
      }
    },
    endTurn: async (sessionId: string, turnId: string, status: "idle" | "destroyed") => {
      counters.endTurns.push({ sessionId, turnId, status });
      if (overrides.endTurn) {
        await overrides.endTurn(sessionId, turnId, status);
      }
    },
    listOrphanTurns: overrides.listOrphanTurns ?? (async () => []),
    hintTurnInFlight: (sessionId: string, turnId: string) => {
      counters.hintInFlightCalls.push({ sessionId, turnId });
    },
  } as unknown as RuntimeAdapter;

  const sandbox: SandboxPort = {
    exec: async () => "",
    readFile: async () => "",
    writeFile: async (path: string) => path,
    destroy: async () => {
      counters.sandboxDestroyCalls += 1;
      if (overrides.sandboxDestroy) {
        await overrides.sandboxDestroy();
      }
      counters.sandboxDestroyed = true;
    },
  };

  const machine = new SessionStateMachine({
    sessionId: "sess_fsm",
    tenantId: "tenant_fsm",
    adapter,
    sandbox,
    loadAgent: async (agentId) => {
      counters.loadAgentCalls += 1;
      if (overrides.loadAgent) return overrides.loadAgent(agentId);
      return baseAgent;
    },
    mountMemoryStores: async (opts) => {
      counters.mountMemoryCalls += 1;
      await overrides.mountMemoryStores?.(opts);
    },
    mountSessionOutputs: async (opts) => {
      counters.mountOutputsCalls += 1;
      await overrides.mountSessionOutputs?.(opts);
    },
    buildTools: async (agent, sb) => {
      counters.buildToolsCalls += 1;
      if (overrides.buildTools) return overrides.buildTools(agent, sb);
      return {};
    },
    buildModel: async (agent) => {
      counters.buildModelCalls += 1;
      if (overrides.buildModel) return overrides.buildModel(agent);
      return {} as LanguageModel;
    },
    buildHarnessContext: async (input) => {
      counters.buildContextCalls += 1;
      if (overrides.buildHarnessContext) return overrides.buildHarnessContext(input);
      return input;
    },
    buildHarness: (agent) => {
      counters.harnessBuilds += 1;
      if (overrides.buildHarness) return overrides.buildHarness(agent, counters);
      return {
        run: async () => {
          counters.harnessRuns += 1;
        },
        dispose: async (reason) => {
          counters.harnessDisposes.push(reason);
        },
      };
    },
    beforeSandboxDestroy: async () => {
      counters.beforeSandboxDestroyCalls += 1;
      await overrides.beforeSandboxDestroy?.();
    },
    publish: () => {},
    logger: { warn: () => {}, log: () => {} },
  });

  return { machine, counters };
}

describe("SessionStateMachine lifecycle concurrency & regression suite (#671)", () => {
  it("1A: destroy() racing loadAgent() does not resurrect session, build/run harness, or overwrite destroyed -> idle", async () => {
    const loadGate = deferred<AgentConfig | null>();
    const { machine, counters } = createHarnessFixture({
      loadAgent: () => loadGate.promise,
    });

    const turnPromise = machine.runHarnessTurn(baseAgent.id, userMessage);
    expect(machine.getState().phase).toBe("loading_agent");
    expect(machine.hasInflightTurn()).toBe(true);

    await machine.destroy();
    expect(counters.sandboxDestroyed).toBe(true);
    expect(machine.getState().phase).toBe("destroyed");
    expect(machine.hasInflightTurn()).toBe(false);
    expect(counters.endTurns).toEqual([
      { sessionId: "sess_fsm", turnId: "", status: "destroyed" },
    ]);

    loadGate.resolve(baseAgent);
    await turnPromise;

    expect(counters.beginTurnCalls).toHaveLength(0);
    expect(counters.hintInFlightCalls).toHaveLength(0);
    expect(counters.mountMemoryCalls).toBe(0);
    expect(counters.mountOutputsCalls).toBe(0);
    expect(counters.buildToolsCalls).toBe(0);
    expect(counters.buildModelCalls).toBe(0);
    expect(counters.buildContextCalls).toBe(0);
    expect(counters.harnessBuilds).toBe(0);
    expect(counters.harnessRuns).toBe(0);
    expect(counters.harnessDisposes).toEqual([]);
    expect(counters.endTurns).toEqual([
      { sessionId: "sess_fsm", turnId: "", status: "destroyed" },
    ]);
    expect(machine.getState().phase).toBe("destroyed");
    expect(machine.hasInflightTurn()).toBe(false);
  });

  it("1A variant: destroy() while loadAgent() resolves null or rejects keeps state destroyed", async () => {
    const nullGate = deferred<AgentConfig | null>();
    const nullFixture = createHarnessFixture({ loadAgent: () => nullGate.promise });
    const nullTurn = nullFixture.machine.runHarnessTurn(baseAgent.id, userMessage);
    await nullFixture.machine.destroy();
    nullGate.resolve(null);
    await nullTurn;
    expect(nullFixture.machine.getState().phase).toBe("destroyed");
    expect(nullFixture.counters.endTurns).toEqual([
      { sessionId: "sess_fsm", turnId: "", status: "destroyed" },
    ]);

    const errGate = deferred<AgentConfig | null>();
    const errFixture = createHarnessFixture({ loadAgent: () => errGate.promise });
    const errTurn = errFixture.machine.runHarnessTurn(baseAgent.id, userMessage);
    await errFixture.machine.destroy();
    errGate.reject(new Error("agent store offline"));
    await expect(errTurn).rejects.toThrow("agent store offline");
    expect(errFixture.machine.getState().phase).toBe("destroyed");
    expect(errFixture.counters.endTurns).toEqual([
      { sessionId: "sess_fsm", turnId: "", status: "destroyed" },
    ]);
  });

  it("1A variant: destroy() racing disposeHarness('replace') never builds or leaks a replacement activeHarness", async () => {
    const replaceDisposeGate = deferred<void>();
    let currentAgent = baseAgent;
    let buildIdx = 0;
    const { machine, counters } = createHarnessFixture({
      loadAgent: async () => currentAgent,
      buildHarness: () => {
        const id = ++buildIdx;
        return {
          run: async () => {
            counters.harnessRuns += 1;
          },
          dispose: async (reason) => {
            counters.harnessDisposes.push(reason);
            if (id === 1 && reason === "replace") {
              await replaceDisposeGate.promise;
            }
          },
        };
      },
    });

    // Turn 1 attaches harness #1.
    await machine.runHarnessTurn(baseAgent.id, userMessage);
    expect(counters.harnessBuilds).toBe(1);
    expect(counters.harnessRuns).toBe(1);

    // Turn 2 bumps agent version so resolveHarness awaits dispose("replace").
    currentAgent = { ...baseAgent, version: 2 };
    const turn2 = machine.runHarnessTurn(baseAgent.id, userMessage);
    // Let turn 2 reach dispose("replace").
    await new Promise((r) => setTimeout(r, 0));
    expect(counters.harnessDisposes).toEqual(["replace"]);

    await machine.destroy();
    replaceDisposeGate.resolve();
    await turn2;

    expect(counters.harnessBuilds).toBe(1);
    expect(counters.harnessRuns).toBe(1);
    expect(machine.getState().phase).toBe("destroyed");
    expect(counters.endTurns.at(-1)?.status).toBe("destroyed");
  });

  it("1B: destroy() racing harness.run() (throwing) never allows finally to overwrite destroyed -> idle", async () => {
    const runStarted = deferred<void>();
    const runGate = deferred<void>();
    const { machine, counters } = createHarnessFixture({
      buildHarness: () => ({
        run: async () => {
          counters.harnessRuns += 1;
          runStarted.resolve();
          await runGate.promise;
        },
        dispose: async (reason) => {
          counters.harnessDisposes.push(reason);
          runGate.reject(new Error("sandbox destroyed"));
        },
      }),
    });

    const turnPromise = machine.runHarnessTurn(baseAgent.id, userMessage);
    await runStarted.promise;
    expect(machine.getState().phase).toBe("running");
    expect(machine.hasInflightTurn()).toBe(true);
    const activeTurnId = counters.beginTurnCalls[0]!.turnId;

    await machine.destroy();
    await expect(turnPromise).rejects.toThrow("sandbox destroyed");

    expect(counters.harnessDisposes).toEqual(["destroy"]);
    expect(counters.endTurns).toEqual([
      { sessionId: "sess_fsm", turnId: activeTurnId, status: "destroyed" },
    ]);
    expect(machine.getState().phase).toBe("destroyed");
    expect(machine.hasInflightTurn()).toBe(false);
  });

  it("1B variant: destroy() racing harness.run() (resolving cleanly or settling mid-destroying) skips endTurn('idle')", async () => {
    const runStarted = deferred<void>();
    const runGate = deferred<void>();
    const checkpointGate = deferred<void>();

    const { machine, counters } = createHarnessFixture({
      buildHarness: () => ({
        run: async () => {
          counters.harnessRuns += 1;
          runStarted.resolve();
          await runGate.promise;
        },
        dispose: async (reason) => {
          counters.harnessDisposes.push(reason);
        },
      }),
      beforeSandboxDestroy: async () => {
        await checkpointGate.promise;
      },
    });

    const turnPromise = machine.runHarnessTurn(baseAgent.id, userMessage);
    await runStarted.promise;
    const activeTurnId = counters.beginTurnCalls[0]!.turnId;

    // Start destroy, paused inside beforeSandboxDestroy (`phase === "destroying"`).
    const destroyPromise = machine.destroy();
    await new Promise((r) => setTimeout(r, 0));
    expect(machine.getState().phase).toBe("destroying");

    // Harness completes while machine is in `destroying`: finally MUST NOT emit endTurn("idle").
    runGate.resolve();
    await turnPromise;
    expect(counters.endTurns).toEqual([]);
    expect(machine.getState().phase).toBe("destroying");

    checkpointGate.resolve();
    await destroyPromise;

    expect(counters.endTurns).toEqual([
      { sessionId: "sess_fsm", turnId: activeTurnId, status: "destroyed" },
    ]);
    expect(machine.getState().phase).toBe("destroyed");
  });

  it("1C: beginTurn() rejecting rolls back starting_turn -> idle so hasInflightTurn() never gets stuck true", async () => {
    let shouldFail = true;
    const { machine, counters } = createHarnessFixture({
      beginTurn: async () => {
        if (shouldFail) {
          shouldFail = false;
          throw new Error("SQLITE_BUSY");
        }
      },
    });

    await expect(machine.runHarnessTurn(baseAgent.id, userMessage)).rejects.toThrow("SQLITE_BUSY");

    expect(machine.hasInflightTurn()).toBe(false);
    expect(machine.getState().phase).toBe("idle");
    expect(counters.harnessBuilds).toBe(0);
    expect(counters.harnessRuns).toBe(0);
    expect(counters.endTurns).toEqual([]);

    // Machine recovers cleanly and can run the next turn.
    await machine.runHarnessTurn(baseAgent.id, userMessage);
    expect(counters.harnessRuns).toBe(1);
    expect(machine.hasInflightTurn()).toBe(false);
    expect(machine.getState().phase).toBe("idle");
    expect(counters.endTurns).toHaveLength(1);
    expect(counters.endTurns[0]!.status).toBe("idle");
  });

  it("destroy() racing in-flight beginTurn() never runs harness and leaves real SQLite row destroyed", async () => {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    await sql.exec(`
      CREATE TABLE sessions (
        id              TEXT PRIMARY KEY NOT NULL,
        tenant_id       TEXT NOT NULL,
        agent_id        TEXT,
        status          TEXT NOT NULL,
        title           TEXT,
        turn_id         TEXT,
        turn_started_at INTEGER,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL
      );
    `);
    await ensureEventLogSchema(sql);
    const now = Date.now();
    await sql
      .prepare(
        `INSERT INTO sessions (id, tenant_id, agent_id, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind("sess_sqlite", "tn_sqlite", baseAgent.id, "idle", now, now)
      .run();

    const eventLog = new SqlEventLog(sql, "sess_sqlite", () => {});
    const streams = new SqlStreamRepo(sql, "sess_sqlite");
    const realAdapter = new RuntimeAdapterImpl({ sql, eventLog, streams });

    const beginTurnEntered = deferred<void>();
    const beginTurnGate = deferred<void>();
    let harnessRuns = 0;

    const adapter: RuntimeAdapter = {
      sql,
      eventLog,
      streams,
      beginTurn: async (sid, tid) => {
        beginTurnEntered.resolve();
        await beginTurnGate.promise;
        // Write to SQLite AFTER destroy()'s initial endTurn already ran!
        await realAdapter.beginTurn(sid, tid);
      },
      endTurn: (sid, tid, status) => realAdapter.endTurn(sid, tid, status),
      terminate: (sid, reason) => realAdapter.terminate(sid, reason),
      listOrphanTurns: (sid) => realAdapter.listOrphanTurns(sid),
    };

    const machine = new SessionStateMachine({
      sessionId: "sess_sqlite",
      tenantId: "tn_sqlite",
      adapter,
      sandbox: {
        exec: async () => "",
        readFile: async () => "",
        writeFile: async (path) => path,
        destroy: async () => {},
      },
      loadAgent: async () => baseAgent,
      buildModel: () => ({}) as LanguageModel,
      buildTools: async () => ({}),
      buildHarness: () => ({
        run: async () => {
          harnessRuns += 1;
        },
      }),
      buildHarnessContext: async (input) => input,
      publish: () => {},
      logger: { warn: () => {}, log: () => {} },
    });

    const turnPromise = machine.runHarnessTurn(baseAgent.id, userMessage);
    await beginTurnEntered.promise;
    expect(machine.getState().phase).toBe("starting_turn");

    await machine.destroy();
    expect(machine.getState().phase).toBe("destroyed");

    // Now let the racing beginTurn write to SQLite and resolve.
    beginTurnGate.resolve();
    await turnPromise;

    const row = await sql
      .prepare(`SELECT status, turn_id FROM sessions WHERE id = ?`)
      .bind("sess_sqlite")
      .first<{ status: string; turn_id: string | null }>();

    expect(harnessRuns).toBe(0);
    expect(row).toEqual({ status: "destroyed", turn_id: null });
    expect(machine.getState().phase).toBe("destroyed");
  });

  it("double destroy() is idempotent both concurrently and sequentially", async () => {
    const checkpointGate = deferred<void>();
    const { machine, counters } = createHarnessFixture({
      beforeSandboxDestroy: async () => {
        await checkpointGate.promise;
      },
    });

    const d1 = machine.destroy();
    const d2 = machine.destroy();
    let d1Settled = false;
    let d2Settled = false;
    void d1.then(() => {
      d1Settled = true;
    });
    void d2.then(() => {
      d2Settled = true;
    });

    await new Promise((r) => setTimeout(r, 0));
    expect(machine.getState().phase).toBe("destroying");
    expect(d1Settled).toBe(false);
    expect(d2Settled).toBe(false);

    checkpointGate.resolve();
    await Promise.all([d1, d2]);

    expect(d1Settled).toBe(true);
    expect(d2Settled).toBe(true);
    expect(counters.beforeSandboxDestroyCalls).toBe(1);
    expect(counters.sandboxDestroyCalls).toBe(1);
    expect(counters.endTurns).toEqual([
      { sessionId: "sess_fsm", turnId: "", status: "destroyed" },
    ]);

    const destroyedEpoch = machine.getState().epoch;
    await machine.destroy();
    expect(machine.getState()).toEqual({ phase: "destroyed", epoch: destroyedEpoch });
    expect(counters.beforeSandboxDestroyCalls).toBe(1);
    expect(counters.sandboxDestroyCalls).toBe(1);
    expect(counters.endTurns).toHaveLength(1);
  });

  it("rejects runHarnessTurn() (dispatch) while destroying and after destroy() without running any I/O", async () => {
    const checkpointGate = deferred<void>();
    const { machine, counters } = createHarnessFixture({
      beforeSandboxDestroy: async () => {
        await checkpointGate.promise;
      },
    });

    const destroyPromise = machine.destroy();
    await new Promise((r) => setTimeout(r, 0));
    expect(machine.getState().phase).toBe("destroying");

    await expect(
      machine.runHarnessTurn(baseAgent.id, userMessage),
    ).rejects.toThrow(SessionMachineTransitionError);

    checkpointGate.resolve();
    await destroyPromise;

    let caught: unknown;
    try {
      await machine.runHarnessTurn(baseAgent.id, userMessage);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(SessionMachineTransitionError);
    expect((caught as SessionMachineTransitionError).from).toBe("destroyed");
    expect((caught as SessionMachineTransitionError).reason).toBe("session_destroyed");

    expect(counters.loadAgentCalls).toBe(0);
    expect(counters.beginTurnCalls).toHaveLength(0);
    expect(counters.harnessBuilds).toBe(0);
    expect(counters.harnessRuns).toBe(0);
    expect(counters.endTurns).toEqual([
      { sessionId: "sess_fsm", turnId: "", status: "destroyed" },
    ]);
  });

  it("rejects overlapping concurrent runHarnessTurn() without clobbering the active turn", async () => {
    const runStarted = deferred<void>();
    const runGate = deferred<void>();
    const { machine, counters } = createHarnessFixture({
      buildHarness: () => ({
        run: async () => {
          counters.harnessRuns += 1;
          runStarted.resolve();
          await runGate.promise;
        },
      }),
    });

    const firstTurn = machine.runHarnessTurn(baseAgent.id, userMessage);
    await runStarted.promise;

    await expect(
      machine.runHarnessTurn(baseAgent.id, userMessage),
    ).rejects.toThrow(SessionMachineTransitionError);

    expect(machine.getState().phase).toBe("running");
    expect(machine.hasInflightTurn()).toBe(true);

    runGate.resolve();
    await firstTurn;

    expect(counters.harnessRuns).toBe(1);
    expect(machine.getState().phase).toBe("idle");
    expect(machine.hasInflightTurn()).toBe(false);
  });

  it("onWake() and shutdown() are safe no-ops after destroy() and never overwrite destroyed -> idle", async () => {
    const orphanGate = deferred<Array<{ session_id: string; turn_id: string; turn_started_at: number }>>();
    const { machine, counters } = createHarnessFixture({
      listOrphanTurns: () => orphanGate.promise,
    });

    const wakePromise = machine.onWake();
    await machine.destroy();

    orphanGate.resolve([
      { session_id: "sess_fsm", turn_id: "orphan_turn", turn_started_at: Date.now() - 5000 },
    ]);
    await wakePromise;

    // Subsequent onWake() and shutdown() after destroyed perform zero extra work.
    await machine.onWake();
    await machine.shutdown();

    expect(counters.sandboxDestroyCalls).toBe(1);
    expect(counters.endTurns).toEqual([
      { sessionId: "sess_fsm", turnId: "", status: "destroyed" },
    ]);
    expect(machine.getState().phase).toBe("destroyed");
  });

  it.each([
    "mountMemoryStores",
    "mountSessionOutputs",
    "buildTools",
    "buildModel",
    "buildHarnessContext",
  ] as const)("destroy() racing %s never builds/runs harness or overwrites destroyed -> idle", async (hookName) => {
    const hookEntered = deferred<void>();
    const hookGate = deferred<void>();
    const hook = async () => {
      hookEntered.resolve();
      await hookGate.promise;
    };

    const { machine, counters } = createHarnessFixture({
      ...(hookName === "mountMemoryStores" ? { mountMemoryStores: hook } : {}),
      ...(hookName === "mountSessionOutputs" ? { mountSessionOutputs: hook } : {}),
      ...(hookName === "buildTools" ? { buildTools: async () => { await hook(); return {}; } } : {}),
      ...(hookName === "buildModel" ? { buildModel: async () => { await hook(); return {} as LanguageModel; } } : {}),
      ...(hookName === "buildHarnessContext" ? { buildHarnessContext: async (input) => { await hook(); return input; } } : {}),
    });

    const turnPromise = machine.runHarnessTurn(baseAgent.id, userMessage);
    await hookEntered.promise;
    const activeTurnId = counters.beginTurnCalls[0]!.turnId;

    await machine.destroy();
    hookGate.resolve();
    await turnPromise;

    expect(counters.harnessBuilds).toBe(0);
    expect(counters.harnessRuns).toBe(0);
    expect(counters.endTurns).toEqual([
      { sessionId: "sess_fsm", turnId: activeTurnId, status: "destroyed" },
    ]);
    expect(machine.getState().phase).toBe("destroyed");
    expect(machine.hasInflightTurn()).toBe(false);
  });

  it("loadAgent() returning null or rejecting rolls back loading_agent -> idle", async () => {
    const missing = createHarnessFixture({ loadAgent: async () => null });
    await expect(missing.machine.runHarnessTurn(baseAgent.id, userMessage)).rejects.toThrow(
      `agent ${baseAgent.id} not found`,
    );
    expect(missing.machine.getState().phase).toBe("idle");
    expect(missing.machine.hasInflightTurn()).toBe(false);

    let failOnce = true;
    const flaky = createHarnessFixture({
      loadAgent: async () => {
        if (failOnce) {
          failOnce = false;
          throw new Error("transient load failure");
        }
        return baseAgent;
      },
    });
    await expect(flaky.machine.runHarnessTurn(baseAgent.id, userMessage)).rejects.toThrow(
      "transient load failure",
    );
    expect(flaky.machine.getState().phase).toBe("idle");
    expect(flaky.machine.hasInflightTurn()).toBe(false);

    await flaky.machine.runHarnessTurn(baseAgent.id, userMessage);
    expect(flaky.counters.harnessRuns).toBe(1);
    expect(flaky.machine.getState().phase).toBe("idle");
  });

  it("destroy() still converges to absorbing destroyed even if adapter.endTurn throws", async () => {
    const { machine } = createHarnessFixture({
      endTurn: async () => {
        throw new Error("db unavailable during destroy");
      },
    });

    await expect(machine.destroy()).rejects.toThrow("db unavailable during destroy");
    expect(machine.getState().phase).toBe("destroyed");
    expect(machine.hasInflightTurn()).toBe(false);

    await expect(machine.runHarnessTurn(baseAgent.id, userMessage)).rejects.toThrow(
      SessionMachineTransitionError,
    );
  });

  it("onWake() is not blocked after a failed beginTurn() (1C follow-up)", async () => {
    const { machine, counters } = createHarnessFixture({
      beginTurn: async () => {
        throw new Error("SQLITE_BUSY");
      },
      listOrphanTurns: async () => [
        { session_id: "sess_fsm", turn_id: "prior_crashed_turn", turn_started_at: Date.now() - 10_000 },
      ],
    });

    await expect(machine.runHarnessTurn(baseAgent.id, userMessage)).rejects.toThrow("SQLITE_BUSY");
    expect(machine.hasInflightTurn()).toBe(false);

    await machine.onWake();
    expect(counters.endTurns).toEqual([
      { sessionId: "sess_fsm", turnId: "prior_crashed_turn", status: "idle" },
    ]);
  });
});
