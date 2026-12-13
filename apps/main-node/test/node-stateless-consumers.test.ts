import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  Environment,
  Session,
  SessionRuntimeHistoryApplicationPort,
  SessionRuntimeProjectionApplicationPort,
} from "@open-managed-agents/managed-agents-application";
import type { SandboxExecutor, SandboxHandle } from "@open-managed-agents/sandbox";
import { MemorySessionRealtimeHub } from "@open-managed-agents/session-realtime-memory";
import {
  ensureSessionExecutionCoordinatorSchema,
  SqlSessionExecutionCoordinator,
} from "@open-managed-agents/session-runtime-sql/coordination";
import { encodeSessionEventDocument } from "@open-managed-agents/session-runtime-contract/history";
import { createBetterSqlite3SqlClient, type SqlClient } from "@open-managed-agents/sql-client";
import { createSessionClockRegistry, type SessionEvent } from "@open-managed-agents/shared";
import {
  createSessionBudgetGate,
  memoryListCostPicoStore,
} from "../../../packages/managed-agents-domain/src/sessions/index.js";
import {
  ApplicationBackedNodeManagedSessionRuntimeEngine,
  createNodeSessionExecutionRuntime,
  DefaultNodeManagedSessionRuntimeDriver,
} from "../../../packages/control-plane-node/src/lib/node-managed-session-runtime.js";
import { DefaultNodeManagedSessionRunner } from "../../../packages/control-plane-node/src/lib/node-managed-session-runner.js";
import {
  clearNodeSessionBudgetGate,
  listNodeSessionBudgetGateEntries,
  nodeSessionModelEgress,
  registerNodeSessionBudgetGate,
} from "../../../packages/control-plane-node/src/lib/node-session-budget-gates.js";
import { NodeSessionExecutionWorker } from "../../../packages/control-plane-node/src/lib/node-session-execution-worker.js";
import { createNodeExecutionRedeliveryDecider } from "../../../packages/control-plane-node/src/lib/node-execution-redelivery-decider.js";
import { NodeExecutionReconciler } from "../../../packages/control-plane-node/src/lib/node-execution-reconciler.js";

const WORKSPACE_ID = "workspace_525";

function makeSession(id = "session_525"): Session {
  return {
    id,
    agent: {
      id: "agent_525",
      description: null,
      mcpServers: [],
      model: { id: "claude-sonnet-4-6" },
      multiagent: null,
      name: "Agent",
      skills: [],
      system: null,
      tools: [],
      version: 1,
    },
    archivedAt: null,
    budget: { amount: "100", currency: "USD" },
    createdAt: "2026-12-01T00:00:00.000Z",
    environmentId: "env_525",
    metadata: {},
    outcomeEvaluations: [],
    resources: [],
    stats: {},
    status: "idle",
    title: "Stateless consumer test",
    updatedAt: "2026-12-01T00:00:00.000Z",
    usage: {},
    vaultIds: [],
  };
}

const environment: Environment = {
  id: "env_525",
  archivedAt: null,
  config: {
    type: "cloud",
    networking: { type: "unrestricted" },
    packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
  },
  createdAt: "2026-12-01T00:00:00.000Z",
  description: null,
  metadata: {},
  name: "Env",
  updatedAt: "2026-12-01T00:00:00.000Z",
};

function makeMessageBatch(session: Session, id: string, text = id, at = "2026-12-01T00:00:01.000Z") {
  return {
    workspaceId: WORKSPACE_ID,
    sessionId: session.id,
    session,
    environment,
    events: [{
      id,
      type: "user.message" as const,
      content: [{ type: "text" as const, text }],
      processedAt: at,
    }],
  };
}

function makeBudgetGate(amount = "100") {
  return createSessionBudgetGate(
    { amount, currency: "USD" },
    { version: 1, currency: "USD", input_per_mtok: "3", output_per_mtok: "15" },
    memoryListCostPicoStore("0"),
  )!;
}

describe("Issue #525: stateless Node execution consumers", () => {
  let sql: SqlClient;
  let nowMs: number;

  beforeEach(async () => {
    nowMs = Date.parse("2026-12-01T00:00:00.000Z");
    sql = await createBetterSqlite3SqlClient(":memory:");
    await ensureSessionExecutionCoordinatorSchema(sql);
    await sql.exec(`
      CREATE TABLE IF NOT EXISTS managed_sessions (
        workspace_id TEXT NOT NULL,
        id TEXT NOT NULL,
        status TEXT NOT NULL,
        PRIMARY KEY (workspace_id, id)
      );
      CREATE TABLE IF NOT EXISTS managed_session_events (
        workspace_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        id TEXT NOT NULL,
        processed_at BIGINT,
        document TEXT NOT NULL,
        PRIMARY KEY (workspace_id, session_id, id)
      );
    `);
  });

  afterEach(async () => {
    for (const entry of listNodeSessionBudgetGateEntries()) {
      clearNodeSessionBudgetGate(entry.sessionId, entry.attemptId);
    }
    await sql.close?.();
  });

  function makeStack(options: {
    session?: Session;
    ownerId?: string;
    coordinator?: SqlSessionExecutionCoordinator;
    harnessRun?: (ctx: { runtime: { broadcast(e: SessionEvent): void; abortSignal?: AbortSignal }; sandbox: SandboxExecutor }) => Promise<void>;
    buildSandbox?: () => Promise<SandboxExecutor>;
    buildModel?: () => Promise<unknown>;
    afterExecution?: () => Promise<void>;
    onProjectionRecord?: (event: unknown) => Promise<{ type: "recorded"; session: Session }>;
    contextFind?: () => Promise<{ session: Session; environment: Environment; revision: number } | null>;
    leaseTtlMs?: number;
    heartbeatIntervalMs?: number;
    progressTimeoutMs?: number;
    pendingCancelTtlMs?: number;
  } = {}) {
    const session = options.session ?? makeSession();
    const coordinator = options.coordinator ?? new SqlSessionExecutionCoordinator(sql);
    const clock = { now: () => new Date(nowMs) };
    let nextEvent = 0;
    let nextAttempt = 0;
    const recordedEvents: unknown[] = [];

    const runner = new DefaultNodeManagedSessionRunner({
      sessionClocks: createSessionClockRegistry(),
      clock,
      ids: { nextEventId: () => `sevt_${++nextEvent}` },
      confirmedTools: { execute: async () => ({ content: [{ type: "text", text: "ok" }] }) },
      outcomes: {
        evaluate: async () => ({
          result: "satisfied",
          explanation: "ok",
          usage: { cacheCreationInputTokens: 0, cacheReadInputTokens: 0, inputTokens: 0, outputTokens: 0 },
        }),
      },
      resolveModelPricing: async () => ({
        version: 1,
        currency: "USD",
        input_per_mtok: "3",
        output_per_mtok: "15",
      }),
      buildSandbox: options.buildSandbox ?? (async () => ({
        exec: async () => "ok",
        readFile: async () => "",
        writeFile: async () => undefined,
        destroy: async () => undefined,
      })),
      buildModel: options.buildModel ?? (async () => ({})),
      buildTools: async () => ({}),
      buildHarness: () => ({
        run: async (ctx) => {
          if (options.harnessRun) {
            await options.harnessRun(ctx as never);
          } else {
            (ctx as { runtime: { broadcast(e: SessionEvent): void } }).runtime.broadcast({
              type: "agent.message",
              content: [{ type: "text", text: "done" }],
            } as SessionEvent);
          }
        },
      }),
      buildHarnessContext: async (input) => input as never,
      harnessRetry: { attempts: 1, delayMs: () => 0 },
      ...(options.afterExecution !== undefined ? { afterExecution: options.afterExecution } : {}),
    });

    const historyFor = (): SessionRuntimeHistoryApplicationPort => ({
      loadSessionRuntimeHistory: async () => ({
        type: "found",
        revision: 1,
        initialEvents: [],
        events: [],
      }),
    });
    const engine = new ApplicationBackedNodeManagedSessionRuntimeEngine({ historyFor, runner });
    const projectionFor = (): SessionRuntimeProjectionApplicationPort => ({
      recordSessionRuntimeEvents: async (command) => {
        for (const ev of command.events) {
          recordedEvents.push(ev);
          if (options.onProjectionRecord) {
            await options.onProjectionRecord(ev);
          }
        }
        return { type: "recorded", session };
      },
    });
    const driver = new DefaultNodeManagedSessionRuntimeDriver({
      engine,
      realtime: new MemorySessionRealtimeHub(),
      projectionFor,
      clock,
      ids: { nextEventId: () => `devt_${++nextEvent}` },
      startRetry: { attempts: 1, delayMs: () => 0 },
      ...(options.pendingCancelTtlMs !== undefined ? { pendingCancelTtlMs: options.pendingCancelTtlMs } : {}),
    });
    const errors: Error[] = [];
    const ownerId = options.ownerId ?? "owner_a";
    const worker = new NodeSessionExecutionWorker({
      coordinator,
      context: {
        find: options.contextFind ?? (async () => ({ session, environment, revision: 1 })),
      },
      runtime: createNodeSessionExecutionRuntime(
        driver,
        (input) => runner.cancel(input),
        (input) => runner.cleanupAttempt(input),
      ),
      ownerId,
      clock,
      ids: { nextAttemptId: () => `${ownerId}_att_${++nextAttempt}` },
      leaseTtlMs: options.leaseTtlMs ?? 30_000,
      heartbeatIntervalMs: options.heartbeatIntervalMs ?? 5_000,
      ...(options.progressTimeoutMs !== undefined ? { progressTimeoutMs: options.progressTimeoutMs } : {}),
      sessionClocks: createSessionClockRegistry(),
      onError: (err) => errors.push(err),
    });

    return { session, coordinator, runner, driver, worker, errors, recordedEvents };
  }

  // ── 1. Fault injection at pre-harness, mid-harness, drain/publish ──────────

  describe("P0: attempt-scoped state and Scope cleanup under fault injection", () => {
    it.each(["pre-harness", "mid-harness", "drain-publish"] as const)(
      "leaves zero attempt-keyed entries in GATES, runtime maps, runner maps, and pendingCancels when %s throws",
      async (stage) => {
        const session = makeSession(`session_fault_${stage}`);
        let cancelInjected = false;
        let driverRef!: DefaultNodeManagedSessionRuntimeDriver;
        const stack = makeStack({
          session,
          contextFind: stage === "pre-harness"
            ? async () => {
                // Simulate an early cancel arriving in the claim -> context -> accept race
                // BEFORE context.find fails, seeding pendingCancels for this attempt.
                if (!cancelInjected) {
                  cancelInjected = true;
                  driverRef.cancel({
                    workspaceId: WORKSPACE_ID,
                    sessionId: session.id,
                    attemptId: "owner_a_att_1",
                    reason: "interrupt_requested",
                  });
                }
                throw new Error("fault at pre-harness");
              }
            : undefined,
          harnessRun: stage === "mid-harness"
            ? async () => {
                // Verify gate IS registered while mid-harness is running, keyed to this attempt.
                expect(listNodeSessionBudgetGateEntries()).toContainEqual(
                  expect.objectContaining({ sessionId: session.id, attemptId: "owner_a_att_1" }),
                );
                throw new Error("fault at mid-harness");
              }
            : undefined,
          afterExecution: stage === "drain-publish"
            ? async () => { throw new Error("fault at drain/publish"); }
            : undefined,
        });
        driverRef = stack.driver;

        await stack.worker.sessionEventsAccepted(makeMessageBatch(session, `evt_${stage}`));
        await stack.worker.waitForIdle();

        expect(stack.worker.activeAttemptIds().size).toBe(0);
        expect(listNodeSessionBudgetGateEntries().filter((e) => e.attemptId === "owner_a_att_1")).toEqual([]);
        expect(nodeSessionModelEgress(session.id)).toBeNull();

        const driverState = stack.driver.inspectState();
        expect(driverState.executionFences).toEqual([]);
        expect(driverState.starts).toEqual([]);
        expect(driverState.startAborts).toEqual([]);
        expect(driverState.outputChains).toEqual([]);
        expect(driverState.pendingCancels).toEqual([]);

        const runnerState = stack.runner.inspectState();
        expect(runnerState.abortControllers).toEqual([]);
        expect(runnerState.startupAborts).toEqual([]);
        expect(runnerState.subagentExecutions).toEqual([]);
        expect(runnerState.activeToolFences).toEqual([]);
      },
    );

    it("prevents a stale attempt from clearing a newer attempt's budget gate", () => {
      const gate1 = makeBudgetGate("100");
      const gate2 = makeBudgetGate("200");
      registerNodeSessionBudgetGate("session_overlap", gate1, "attempt_1", 1_000);
      registerNodeSessionBudgetGate("session_overlap", gate2, "attempt_2", 2_000);

      // Stale attempt 1 finishes and cleans up its own attemptId.
      clearNodeSessionBudgetGate("session_overlap", "attempt_1");

      // Attempt 2's gate must remain intact!
      expect(nodeSessionModelEgress("session_overlap")).not.toBeNull();
      expect(listNodeSessionBudgetGateEntries().map((e) => e.attemptId)).toEqual(["attempt_2"]);

      clearNodeSessionBudgetGate("session_overlap", "attempt_2");
      expect(nodeSessionModelEgress("session_overlap")).toBeNull();
    });

    it("expires unclaimed pendingCancels entries after pendingCancelTtlMs", () => {
      const { driver, session } = makeStack({ pendingCancelTtlMs: 1_000 });
      driver.cancel({
        workspaceId: WORKSPACE_ID,
        sessionId: session.id,
        attemptId: "orphan_attempt",
        reason: "lease_lost",
      });
      expect(driver.inspectState().pendingCancels).toHaveLength(1);

      // Advance clock past TTL; next cancel or reconcile prunes it automatically.
      nowMs += 1_500;
      const dropped = driver.reconcileOwnedAttempts(new Set(["orphan_attempt"]), nowMs);
      expect(dropped.pendingCancels).toBe(1);
      expect(driver.inspectState().pendingCancels).toEqual([]);
    });
  });

  // ── 2. Stuck attempt stops renewing and redelivers promptly ────────────────

  describe("P0: progress-bound heartbeat / idle watchdog", () => {
    it("stops renewing a stuck attempt and redelivers to another owner within idleTimeout + leaseTtl + sweepInterval (not 1h)", async () => {
      const session = makeSession("session_stuck");
      const coordinator = new SqlSessionExecutionCoordinator(sql, { sweepIntervalMs: 0 });
      let unblockStuck!: () => void;
      const stuckBarrier = new Promise<void>((resolve) => { unblockStuck = resolve; });
      let ownerARuns = 0;
      let ownerBRuns = 0;

      const ownerA = makeStack({
        session,
        ownerId: "owner_a",
        coordinator,
        leaseTtlMs: 60,
        heartbeatIntervalMs: 5,
        progressTimeoutMs: 20,
        harnessRun: async () => {
          ownerARuns += 1;
          // Stuck attempt: alive, ignores abort, makes zero progress.
          await stuckBarrier;
        },
      });
      const ownerB = makeStack({
        session,
        ownerId: "owner_b",
        coordinator,
        leaseTtlMs: 60,
        heartbeatIntervalMs: 5,
        progressTimeoutMs: 20,
        harnessRun: async (ctx) => {
          ownerBRuns += 1;
          ctx.runtime.broadcast({
            type: "agent.message",
            content: [{ type: "text", text: "recovered by owner_b" }],
          } as SessionEvent);
        },
      });

      // Default 1h absolute deadline (3_600_000ms).
      await ownerA.worker.sessionEventsAccepted(makeMessageBatch(session, "evt_stuck"));
      await vi.waitFor(() => expect(ownerARuns).toBe(1));

      // Advance clock past progressTimeoutMs (20ms) so watchdog fires on next 5ms tick.
      nowMs += 25;
      await vi.waitFor(() => {
        expect(ownerA.errors.some((e) => e.message.includes("no progress"))).toBe(true);
      });

      // Owner A stopped renewing; advance clock past leaseTtlMs (60ms) — total elapsed 90ms << 1h!
      nowMs += 65;
      await ownerB.worker.poll();
      await ownerB.worker.waitForIdle();

      expect(ownerBRuns).toBe(1);
      await expect(coordinator.find({
        workspaceId: WORKSPACE_ID,
        executionId: "evt_stuck",
      })).resolves.toMatchObject({
        state: "completed",
        attempt: { ownerId: "owner_b", generation: 2 },
      });

      unblockStuck();
      await ownerA.worker.waitForIdle();
    });

    it("keeps renewing past progressTimeoutMs while real progress ticks arrive and completes cleanly", async () => {
      const session = makeSession("session_progressing");
      const coordinator = new SqlSessionExecutionCoordinator(sql, { sweepIntervalMs: 0 });
      let renewCalls = 0;
      const wrappedCoordinator = Object.assign(Object.create(coordinator), {
        admit: coordinator.admit.bind(coordinator),
        claim: coordinator.claim.bind(coordinator),
        settle: coordinator.settle.bind(coordinator),
        release: coordinator.release.bind(coordinator),
        find: coordinator.find.bind(coordinator),
        requestInterrupt: coordinator.requestInterrupt.bind(coordinator),
        cancelSession: coordinator.cancelSession.bind(coordinator),
        renew: async (input: Parameters<typeof coordinator.renew>[0]) => {
          renewCalls += 1;
          return coordinator.renew(input);
        },
      });

      let continueStep1!: () => void;
      const step1 = new Promise<void>((resolve) => { continueStep1 = resolve; });
      let continueStep2!: () => void;
      const step2 = new Promise<void>((resolve) => { continueStep2 = resolve; });
      let startedTurn!: () => void;
      const turnStarted = new Promise<void>((resolve) => { startedTurn = resolve; });

      const ownerA = makeStack({
        session,
        ownerId: "owner_a",
        coordinator: wrappedCoordinator,
        leaseTtlMs: 60,
        heartbeatIntervalMs: 5,
        progressTimeoutMs: 25,
        harnessRun: async (ctx) => {
          startedTurn();
          await step1;
          // Emit real progress (agent event write) before progressTimeoutMs elapses.
          ctx.runtime.broadcast({
            type: "agent.thinking",
            thinking: "still working",
          } as SessionEvent);
          await step2;
          ctx.runtime.broadcast({
            type: "agent.message",
            content: [{ type: "text", text: "finished after progress" }],
          } as SessionEvent);
        },
      });

      await ownerA.worker.sessionEventsAccepted(makeMessageBatch(session, "evt_progressing"));
      await turnStarted;

      // Advance 15ms (< 25ms timeout), let heartbeat renew, then emit progress.
      nowMs += 15;
      await vi.waitFor(() => expect(renewCalls).toBeGreaterThanOrEqual(1));
      continueStep1();
      await vi.waitFor(() => expect(ownerA.recordedEvents.length).toBeGreaterThanOrEqual(1));

      // Advance another 15ms (total 30ms > 25ms progressTimeoutMs from start, but only 15ms since last progress).
      const renewsBefore = renewCalls;
      nowMs += 15;
      await vi.waitFor(() => expect(renewCalls).toBeGreaterThan(renewsBefore));
      expect(ownerA.errors).toEqual([]);

      continueStep2();
      await ownerA.worker.waitForIdle();

      await expect(coordinator.find({
        workspaceId: WORKSPACE_ID,
        executionId: "evt_progressing",
      })).resolves.toMatchObject({
        state: "completed",
        attempt: { ownerId: "owner_a", generation: 1 },
      });
    });
  });

  // ── 3. lease_lost tears down/unbinds local sandbox; single sandbox after takeover ─

  describe("P1: proactive sandbox release on lease_lost", () => {
    it("tears down the stale owner's local sandbox on lease_lost so only one sandbox exists after takeover", async () => {
      const session = makeSession("session_takeover");
      const coordinator = new SqlSessionExecutionCoordinator(sql);
      const liveSandboxes = new Set<string>();
      let sandboxSeq = 0;

      const buildTrackedSandbox = (ownerTag: string) => async (): Promise<SandboxExecutor> => {
        const id = `${ownerTag}_sbx_${++sandboxSeq}`;
        liveSandboxes.add(id);
        return {
          exec: async () => id,
          readFile: async () => "",
          writeFile: async () => undefined,
          destroy: async () => { liveSandboxes.delete(id); },
        };
      };

      let turnAStarted!: () => void;
      const startedA = new Promise<void>((resolve) => { turnAStarted = resolve; });

      const ownerA = makeStack({
        session,
        ownerId: "owner_a",
        coordinator,
        leaseTtlMs: 50,
        heartbeatIntervalMs: 5,
        progressTimeoutMs: 10_000,
        buildSandbox: buildTrackedSandbox("owner_a"),
        harnessRun: async (ctx) => {
          turnAStarted();
          await new Promise<void>((_, reject) => {
            ctx.runtime.abortSignal?.addEventListener("abort", () => {
              reject(new Error("aborted on lease_lost"));
            }, { once: true });
          });
        },
      });
      const ownerB = makeStack({
        session,
        ownerId: "owner_b",
        coordinator,
        leaseTtlMs: 30_000,
        heartbeatIntervalMs: 5_000,
        buildSandbox: buildTrackedSandbox("owner_b"),
      });

      await ownerA.worker.sessionEventsAccepted(makeMessageBatch(session, "evt_takeover"));
      await startedA;
      expect(liveSandboxes.size).toBe(1);
      expect(ownerA.runner.connectedSandbox({ workspaceId: WORKSPACE_ID, sessionId: session.id })).not.toBeNull();

      // Expire Owner A's lease and let Owner B take over.
      nowMs += 100;
      await ownerB.worker.poll();
      await ownerB.worker.waitForIdle();
      await ownerA.worker.waitForIdle();

      // Owner A discarded its local sandbox; only Owner B's sandbox remains live.
      expect(ownerA.runner.connectedSandbox({ workspaceId: WORKSPACE_ID, sessionId: session.id })).toBeNull();
      expect(ownerB.runner.connectedSandbox({ workspaceId: WORKSPACE_ID, sessionId: session.id })).not.toBeNull();
      expect(liveSandboxes.size).toBe(1);
      expect([...liveSandboxes][0]).toMatch(/^owner_b_sbx_/u);
    });

    it("unbinds local sandbox when settle() returns lost after accept() has already returned", async () => {
      const session = makeSession("session_settle_lost_sbx");
      const coordinator = new SqlSessionExecutionCoordinator(sql);
      const liveSandboxes = new Set<string>();
      const ownerA = makeStack({
        session,
        ownerId: "owner_a",
        coordinator: Object.assign(Object.create(coordinator), {
          admit: coordinator.admit.bind(coordinator),
          claim: coordinator.claim.bind(coordinator),
          renew: coordinator.renew.bind(coordinator),
          release: coordinator.release.bind(coordinator),
          find: coordinator.find.bind(coordinator),
          requestInterrupt: coordinator.requestInterrupt.bind(coordinator),
          cancelSession: coordinator.cancelSession.bind(coordinator),
          settle: async () => ({ type: "lost" as const }),
        }),
        buildSandbox: async () => {
          liveSandboxes.add("sbx_settle_lost");
          return {
            exec: async () => "ok",
            readFile: async () => "",
            writeFile: async () => undefined,
            destroy: async () => { liveSandboxes.delete("sbx_settle_lost"); },
          };
        },
      });

      await ownerA.worker.sessionEventsAccepted(makeMessageBatch(session, "evt_settle_lost_sbx"));
      await ownerA.worker.waitForIdle();

      expect(ownerA.runner.connectedSandbox({ workspaceId: WORKSPACE_ID, sessionId: session.id })).toBeNull();
      expect(liveSandboxes.size).toBe(0);
    });
  });

  // ── 4. Settle failure calls release and makes row immediately claimable ────

  describe("P1: proactive release on settle failure", () => {
    it("releases the lease immediately when settle throws so another owner claims without waiting for TTL", async () => {
      const session = makeSession("session_settle_fail");
      const coordinator = new SqlSessionExecutionCoordinator(sql);
      let releaseCalls = 0;

      const failingSettleCoordinator = Object.assign(Object.create(coordinator), {
        admit: coordinator.admit.bind(coordinator),
        claim: coordinator.claim.bind(coordinator),
        renew: coordinator.renew.bind(coordinator),
        find: coordinator.find.bind(coordinator),
        requestInterrupt: coordinator.requestInterrupt.bind(coordinator),
        cancelSession: coordinator.cancelSession.bind(coordinator),
        settle: async () => {
          throw new Error("settle transaction rolled back");
        },
        release: async (input: Parameters<typeof coordinator.release>[0]) => {
          releaseCalls += 1;
          return coordinator.release(input);
        },
      });

      const ownerA = makeStack({
        session,
        ownerId: "owner_a",
        coordinator: failingSettleCoordinator,
        leaseTtlMs: 60_000,
        heartbeatIntervalMs: 20_000,
      });

      await ownerA.worker.sessionEventsAccepted(makeMessageBatch(session, "evt_settle_fail"));
      await vi.waitFor(() => {
        expect(releaseCalls).toBe(1);
        expect(ownerA.worker.activeAttemptIds().size).toBe(0);
      });

      expect(ownerA.errors.some((e) => e.message.includes("rolled back"))).toBe(true);

      // Clock has NOT moved at all (0ms elapsed out of 60_000ms lease TTL),
      // yet Owner B can claim immediately!
      const claimedByB = await coordinator.claim({
        ownerId: "owner_b",
        attemptId: "owner_b_att_1",
        claimedAt: new Date(nowMs).toISOString(),
        leaseTtlMs: 30_000,
      });
      expect(claimedByB).toMatchObject({
        type: "claimed",
        execution: { id: "evt_settle_fail" },
        fence: { ownerId: "owner_b", generation: 2 },
      });
    });
  });

  // ── 5. Periodic reconciler ─────────────────────────────────────────────────

  describe("P1: periodic reconciler", () => {
    it("reaps orphan map entries and provider sandboxes, and retries failed disposals until gate clears", async () => {
      const sessionOrphan = makeSession("session_orphan");
      const sessionOwned = makeSession("session_owned");
      const sessionDisposal = makeSession("session_disposal");
      const coordinator = new SqlSessionExecutionCoordinator(sql);
      const clock = { now: () => new Date(nowMs) };

      // Admit and claim ONLY session_owned for owner_a.
      await coordinator.admit({
        execution: {
          id: "exec_owned",
          workspaceId: WORKSPACE_ID,
          sessionId: sessionOwned.id,
          admittedAt: new Date(nowMs).toISOString(),
          events: makeMessageBatch(sessionOwned, "exec_owned").events,
        },
      });
      const ownedClaim = await coordinator.claim({
        ownerId: "owner_a",
        attemptId: "owned_attempt",
        claimedAt: new Date(nowMs).toISOString(),
        leaseTtlMs: 60_000,
      });
      expect(ownedClaim.type).toBe("claimed");

      // Seed an orphan budget gate and an owned budget gate.
      registerNodeSessionBudgetGate(sessionOrphan.id, makeBudgetGate("100"), "stale_attempt", nowMs);
      registerNodeSessionBudgetGate(sessionOwned.id, makeBudgetGate("100"), "owned_attempt", nowMs);

      let destroyFailuresLeft = 2;
      let destroyAttempts = 0;
      const disposedSandboxes: string[] = [];
      let orphanLocalDestroyed = false;
      const stack = makeStack({
        session: sessionDisposal,
        ownerId: "owner_a",
        coordinator,
        buildSandbox: async () => {
          const isDisposalSandbox = destroyAttempts === 0 && !orphanLocalDestroyed && stack.runner.connectedSandbox({ workspaceId: WORKSPACE_ID, sessionId: sessionDisposal.id }) === null;
          if (!isDisposalSandbox) {
            return {
              exec: async () => "ok",
              readFile: async () => "",
              writeFile: async () => undefined,
              destroy: async () => {
                orphanLocalDestroyed = true;
              },
            };
          }
          return {
            exec: async () => "ok",
            readFile: async () => "",
            writeFile: async () => undefined,
            destroy: async () => {
              destroyAttempts += 1;
              if (destroyFailuresLeft > 0) {
                destroyFailuresLeft -= 1;
                throw new Error("transient provider delete failure");
              }
              disposedSandboxes.push("disposed_ok");
            },
          };
        },
      });

      // Seed orphan pendingCancel on driver for stale_attempt + owned pendingCancel for owned_attempt.
      stack.driver.cancel({
        workspaceId: WORKSPACE_ID,
        sessionId: sessionOrphan.id,
        attemptId: "stale_attempt",
        reason: "lease_lost",
      });
      stack.driver.cancel({
        workspaceId: WORKSPACE_ID,
        sessionId: sessionOwned.id,
        attemptId: "owned_attempt",
        reason: "interrupt_requested",
      });

      // Trigger a failed sandbox disposal so pendingSandboxDisposals keeps the gate closed.
      await stack.runner.start({
        workspaceId: WORKSPACE_ID,
        sessionId: sessionDisposal.id,
        session: sessionDisposal,
        environment,
        initialEvents: [],
      });
      await expect(stack.runner.stop({
        workspaceId: WORKSPACE_ID,
        sessionId: sessionDisposal.id,
        session: sessionDisposal,
        reason: "archived",
      })).rejects.toThrow("transient provider delete failure");
      // Gate must block reacquisition while disposal is pending/failed!
      await expect(stack.runner.start({
        workspaceId: WORKSPACE_ID,
        sessionId: sessionDisposal.id,
        session: sessionDisposal,
        environment,
        initialEvents: [],
      })).rejects.toThrow("Sandbox cleanup is incomplete");

      // Also start a local cached sandbox for sessionOrphan (no running row in DB) so
      // reconciler verifies it drops ownerless local sandboxes too.
      await stack.runner.start({
        workspaceId: WORKSPACE_ID,
        sessionId: sessionOrphan.id,
        session: sessionOrphan,
        environment,
        initialEvents: [],
      });
      expect(stack.runner.connectedSandbox({ workspaceId: WORKSPACE_ID, sessionId: sessionOrphan.id })).not.toBeNull();

      // Track provider sandboxes: one for sessionOwned (must be kept), one for sessionOrphan (must be reaped).
      const reapedProviderHandles: string[] = [];
      const providerSandboxes = {
        handle: "changes" as const,
        minAgeMs: 1_000,
        list: async () => [
          {
            handle: { provider: "e2b", runtimeId: "sbx_provider_owned" } as SandboxHandle,
            labels: { workspaceId: WORKSPACE_ID, sessionId: sessionOwned.id },
            createdAt: new Date(nowMs - 10_000).toISOString(),
          },
          {
            handle: { provider: "e2b", runtimeId: "sbx_provider_orphan" } as SandboxHandle,
            labels: { workspaceId: WORKSPACE_ID, sessionId: sessionOrphan.id },
            createdAt: new Date(nowMs - 10_000).toISOString(),
          },
          {
            handle: { provider: "e2b", runtimeId: "sbx_provider_too_fresh" } as SandboxHandle,
            labels: { workspaceId: WORKSPACE_ID, sessionId: "session_fresh" },
            createdAt: new Date(nowMs - 100).toISOString(),
          },
        ],
        release: async ({ handle }: { handle: SandboxHandle }) => {
          reapedProviderHandles.push(handle.runtimeId);
        },
      };

      const reconciler = new NodeExecutionReconciler({
        ownerId: "owner_a",
        coordinator,
        driver: stack.driver,
        runner: stack.runner,
        providerSandboxes,
        clock,
        intervalMs: 30_000,
      });

      // Tick 1: drops orphan gate & pendingCancel, reaps provider orphan, retries disposal (still fails: 2nd failure).
      const report1 = await reconciler.reconcileOnce();
      expect(report1.ownedRunningCount).toBe(1);
      expect(report1.budgetGatesDropped).toBe(1);
      expect(report1.driverDropped.pendingCancels).toBe(1);
      expect(report1.runnerResult.disposalsAttempted).toBe(1);
      expect(report1.runnerResult.disposalsCleared).toBe(0);
      expect(report1.runnerResult.disposalsRemaining).toBe(1);
      expect(report1.providerSandboxesReaped).toBe(1);
      expect(reapedProviderHandles).toEqual(["sbx_provider_orphan"]);
      expect(report1.runnerResult.orphanSandboxes).toBe(1);
      expect(orphanLocalDestroyed).toBe(true);
      expect(stack.runner.connectedSandbox({ workspaceId: WORKSPACE_ID, sessionId: sessionOrphan.id })).toBeNull();

      // Owned entries survived reconciliation.
      expect(listNodeSessionBudgetGateEntries().map((e) => e.attemptId)).toEqual(["owned_attempt"]);
      expect(stack.driver.inspectState().pendingCancels.map((e) => e.attemptId)).toEqual(["owned_attempt"]);

      // Gate is STILL closed after tick 1 failed disposal retry.
      await expect(stack.runner.start({
        workspaceId: WORKSPACE_ID,
        sessionId: sessionDisposal.id,
        session: sessionDisposal,
        environment,
        initialEvents: [],
      })).rejects.toThrow("Sandbox cleanup is incomplete");

      // Tick 2: retry succeeds -> disposal gate clears!
      const report2 = await reconciler.reconcileOnce();
      expect(report2.runnerResult.disposalsAttempted).toBe(1);
      expect(report2.runnerResult.disposalsCleared).toBe(1);
      expect(report2.runnerResult.disposalsRemaining).toBe(0);
      expect(destroyAttempts).toBe(3);
      expect(disposedSandboxes).toEqual(["disposed_ok"]);

      // Now session_disposal can cleanly acquire a fresh sandbox again!
      await expect(stack.runner.start({
        workspaceId: WORKSPACE_ID,
        sessionId: sessionDisposal.id,
        session: sessionDisposal,
        environment,
        initialEvents: [],
      })).resolves.toBeUndefined();
    });

    it("starts and stops its periodic timer cleanly without hanging", async () => {
      vi.useFakeTimers();
      try {
        const coordinator = new SqlSessionExecutionCoordinator(sql);
        const stack = makeStack({ coordinator });
        let ticks = 0;
        const reconciler = new NodeExecutionReconciler({
          ownerId: "owner_timer",
          coordinator: {
            listOwnedRunning: async (input) => {
              ticks += 1;
              return coordinator.listOwnedRunning(input);
            },
            listRunningSessionKeys: coordinator.listRunningSessionKeys.bind(coordinator),
          },
          driver: stack.driver,
          runner: stack.runner,
          intervalMs: 1_000,
        });

        reconciler.start();
        reconciler.start(); // idempotent
        await vi.advanceTimersByTimeAsync(2_500);
        expect(ticks).toBe(2);

        await reconciler.stop();
        await vi.advanceTimersByTimeAsync(5_000);
        expect(ticks).toBe(2);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // ── 6. Side-effect check before redelivery (P2) ────────────────────────────

  describe("P2: side-effect check before redelivery (decideForRecord)", () => {
    it("finalizes an expired turn with emitted tool side effects as interrupted and does not re-run the tool", async () => {
      const session = makeSession("session_side_effect");
      await sql.prepare("INSERT INTO managed_sessions (workspace_id, id, status) VALUES (?, ?, 'running')")
        .bind(WORKSPACE_ID, session.id)
        .run();

      const finalizedDead: string[] = [];
      const coordinator = new SqlSessionExecutionCoordinator(sql, {
        // Use a large sweepIntervalMs to verify claim() ALSO checks decideForRecord
        // directly when sweepExpired is throttled!
        sweepIntervalMs: 60_000,
        decideForRecord: createNodeExecutionRedeliveryDecider({ sql }),
        onFailedExecution: async (execution) => {
          finalizedDead.push(execution.id);
        },
      });

      await coordinator.admit({
        execution: {
          id: "exec_tool_effect",
          workspaceId: WORKSPACE_ID,
          sessionId: session.id,
          admittedAt: new Date(nowMs).toISOString(),
          events: makeMessageBatch(session, "exec_tool_effect").events,
        },
      });

      // Attempt 1 claims and persists user.message + agent.tool_use (side effect!) into managed_session_events.
      const claim1 = await coordinator.claim({
        ownerId: "owner_a",
        attemptId: "att_1",
        claimedAt: new Date(nowMs + 100).toISOString(),
        leaseTtlMs: 1_000,
      });
      expect(claim1.type).toBe("claimed");

      const insertEvent = async (id: string, doc: Record<string, unknown>, revision: number, index: number, executionId: string) => {
        const encoded = encodeSessionEventDocument(
          doc as never,
          { revision, index },
          executionId,
        );
        await sql.prepare(`
          INSERT INTO managed_session_events (workspace_id, session_id, id, processed_at, document)
          VALUES (?, ?, ?, ?, ?)
        `).bind(WORKSPACE_ID, session.id, id, nowMs + 100 + index, encoded).run();
      };

      await insertEvent("exec_tool_effect", {
        id: "exec_tool_effect",
        type: "user.message",
        content: [{ type: "text", text: "deploy prod" }],
        processedAt: new Date(nowMs + 100).toISOString(),
      }, 1, 0, "exec_tool_effect");
      await insertEvent("sevt_tool_1", {
        id: "sevt_tool_1",
        type: "agent.tool_use",
        name: "bash",
        input: { command: "deploy.sh" },
        processedAt: new Date(nowMs + 200).toISOString(),
      }, 2, 0, "exec_tool_effect");

      // Owner A crashes; lease expires. Owner B tries to claim!
      let toolRuns = 0;
      const ownerB = makeStack({
        session,
        ownerId: "owner_b",
        coordinator,
        harnessRun: async () => {
          toolRuns += 1;
        },
      });

      nowMs += 5_000;
      await ownerB.worker.poll();
      await ownerB.worker.waitForIdle();

      // Tool was NEVER re-run; execution was finalized as interrupted (failed)!
      expect(toolRuns).toBe(0);
      await expect(coordinator.find({
        workspaceId: WORKSPACE_ID,
        executionId: "exec_tool_effect",
      })).resolves.toMatchObject({
        state: "failed",
        failure: "execution interrupted on unpaired tool call",
      });
      expect(finalizedDead).toEqual(["exec_tool_effect"]);
    });

    it("still requeues an expired turn that emitted no side effects (only session.status_running)", async () => {
      const session = makeSession("session_no_effect");
      const coordinator = new SqlSessionExecutionCoordinator(sql, {
        decideForRecord: createNodeExecutionRedeliveryDecider({ sql }),
      });

      await coordinator.admit({
        execution: {
          id: "exec_clean",
          workspaceId: WORKSPACE_ID,
          sessionId: session.id,
          admittedAt: new Date(nowMs).toISOString(),
          events: makeMessageBatch(session, "exec_clean").events,
        },
      });
      const claim1 = await coordinator.claim({
        ownerId: "owner_a",
        attemptId: "att_1",
        claimedAt: new Date(nowMs + 100).toISOString(),
        leaseTtlMs: 1_000,
      });
      expect(claim1.type).toBe("claimed");

      // Only lifecycle event persisted — no agent side effects.
      const encoded = encodeSessionEventDocument(
        {
          id: "sevt_running",
          type: "session.status_running",
          processedAt: new Date(nowMs + 150).toISOString(),
        } as never,
        { revision: 2, index: 0 },
        "exec_clean",
      );
      await sql.prepare(`
        INSERT INTO managed_session_events (workspace_id, session_id, id, processed_at, document)
        VALUES (?, ?, ?, ?, ?)
      `).bind(WORKSPACE_ID, session.id, "sevt_running", nowMs + 150, encoded).run();

      nowMs += 5_000;
      const claim2 = await coordinator.claim({
        ownerId: "owner_b",
        attemptId: "att_2",
        claimedAt: new Date(nowMs).toISOString(),
        leaseTtlMs: 30_000,
      });
      expect(claim2).toMatchObject({
        type: "claimed",
        execution: { id: "exec_clean" },
        fence: { ownerId: "owner_b", generation: 2 },
      });
    });

    it("preserves redelivery when terminal session.status_idle already committed so idempotent post-terminal publication can finish", async () => {
      const session = makeSession("session_committed_terminal");
      const coordinator = new SqlSessionExecutionCoordinator(sql, {
        decideForRecord: createNodeExecutionRedeliveryDecider({ sql }),
      });

      await coordinator.admit({
        execution: {
          id: "exec_committed",
          workspaceId: WORKSPACE_ID,
          sessionId: session.id,
          admittedAt: new Date(nowMs).toISOString(),
          events: makeMessageBatch(session, "exec_committed").events,
        },
      });
      await coordinator.claim({
        ownerId: "owner_a",
        attemptId: "att_1",
        claimedAt: new Date(nowMs + 100).toISOString(),
        leaseTtlMs: 1_000,
      });

      const rows = [
        { id: "sevt_msg", doc: { id: "sevt_msg", type: "agent.message", content: [{ type: "text", text: "done" }], processedAt: new Date(nowMs + 200).toISOString() }, rev: 2 },
        { id: "sevt_idle", doc: { id: "sevt_idle", type: "session.status_idle", stopReason: { type: "end_turn" }, processedAt: new Date(nowMs + 300).toISOString() }, rev: 3 },
      ];
      for (const row of rows) {
        await sql.prepare(`
          INSERT INTO managed_session_events (workspace_id, session_id, id, processed_at, document)
          VALUES (?, ?, ?, ?, ?)
        `).bind(
          WORKSPACE_ID,
          session.id,
          row.id,
          nowMs + row.rev * 100,
          encodeSessionEventDocument(row.doc as never, { revision: row.rev, index: 0 }, "exec_committed"),
        ).run();
      }

      nowMs += 5_000;
      const claim2 = await coordinator.claim({
        ownerId: "owner_b",
        attemptId: "att_2",
        claimedAt: new Date(nowMs).toISOString(),
        leaseTtlMs: 30_000,
      });
      expect(claim2).toMatchObject({
        type: "claimed",
        execution: { id: "exec_committed" },
        fence: { ownerId: "owner_b", generation: 2 },
      });
    });
  });
});
