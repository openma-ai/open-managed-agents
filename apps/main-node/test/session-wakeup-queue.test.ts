// Fault-injection & integration acceptance tests for #589:
// queue-backed session wakeup and redelivery instead of worker polling.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  Environment,
  Session,
} from "@open-managed-agents/managed-agents-application";
import type { SessionExecutionContextSourcePort } from "@open-managed-agents/session-runtime-contract/context";
import {
  ensureSessionExecutionCoordinatorSchema,
  SqlSessionExecutionCoordinator,
} from "@open-managed-agents/session-runtime-sql/coordination";
import {
  createInMemoryQueue,
  createInMemorySessionWakeupMetrics,
  createSessionExecutionWakeupMessage,
  createSqlQueue,
  ensureSessionWakeupOutboxSchema,
  ensureSqlQueueSchema,
  QueueRetryError,
  SqlSessionWakeupOutboxStore,
  type EnqueueOptions,
  type Queue,
  type QueueHandler,
  type QueueMessage,
  type SessionExecutionWakeupMessage,
} from "@open-managed-agents/queue";
import { createSessionClockRegistry } from "@open-managed-agents/shared";
import {
  createBetterSqlite3SqlClient,
  Mysql2SqlClient,
  type SqlClient,
  type SqlStatement,
} from "@open-managed-agents/sql-client";
import {
  NodeSessionExecutionWorker,
  type NodeSessionExecutionRuntime,
  type RunNodeSessionExecution,
} from "../../../packages/control-plane-node/src/lib/node-session-execution-worker.js";
import {
  createNodeSessionWakeupMetrics,
  NodeSessionWakeupOutboxPublisher,
} from "../../../packages/control-plane-node/src/lib/node-session-wakeup-queue.js";
import { createNodeMetricsRecorder } from "@open-managed-agents/observability/metrics/node";
import { loadNodeConfig } from "../src/config.js";
import { nodeDefaults } from "../src/components.js";
import { createNodeControlPlane, type NodeControlPlane } from "../src/control-plane.js";
import { createFakeNodeSessionSandboxAdapter } from "./helpers/fake-v2-adapter.js";

const session: Session = {
  id: "session_589",
  agent: {
    id: "agent_589",
    description: null,
    mcpServers: [],
    model: { id: "model_589" },
    multiagent: null,
    name: "Agent 589",
    skills: [],
    system: null,
    tools: [],
    version: 1,
  },
  archivedAt: null,
  budget: null,
  createdAt: "2026-09-04T00:00:00.000Z",
  environmentId: "env_589",
  metadata: {},
  outcomeEvaluations: [],
  resources: [],
  stats: {},
  status: "idle",
  title: "Wakeup Session",
  updatedAt: "2026-09-04T00:00:00.000Z",
  usage: {},
  vaultIds: [],
};

const environment: Environment = {
  id: "env_589",
  archivedAt: null,
  config: {
    type: "cloud",
    networking: { type: "unrestricted" },
    packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
  },
  createdAt: "2026-09-04T00:00:00.000Z",
  description: null,
  metadata: {},
  name: "Env 589",
  updatedAt: "2026-09-04T00:00:00.000Z",
};

function acceptedEvent(
  id: string,
  event:
    | { type: "user.message"; text?: string }
    | { type: "user.custom_tool_result"; customToolUseId: string; text?: string } = {
    type: "user.message",
  },
) {
  const base = {
    workspaceId: "workspace_589",
    sessionId: session.id,
    session,
    environment,
  };
  if (event.type === "user.custom_tool_result") {
    return {
      ...base,
      events: [{
        id,
        type: "user.custom_tool_result" as const,
        customToolUseId: event.customToolUseId,
        content: [{ type: "text" as const, text: event.text ?? "custom-answer" }],
        processedAt: "2026-09-04T00:00:02.000Z",
      }],
    };
  }
  return {
    ...base,
    events: [{
      id,
      type: "user.message" as const,
      content: [{ type: "text" as const, text: event.text ?? id }],
      processedAt: "2026-09-04T00:00:01.000Z",
    }],
  };
}

interface BrokerDelivery<T> {
  id: string;
  body: T;
  attempts: number;
  enqueuedAt: number;
  delaySec?: number;
  acked: boolean;
  nacked: boolean;
  nackError?: unknown;
}

/**
 * Deterministic manual broker queue for fault-injection tests: records every
 * enqueue + `delaySec`, supports simulating lost ACKs, visibility-timeout
 * redeliveries, crash-before-ACK, and explicit delivery ordering.
 */
class ScriptedBrokerQueue<T> implements Queue<T> {
  readonly records: BrokerDelivery<T>[] = [];
  #handlers: QueueHandler<T>[] = [];
  #seq = 0;
  failNextEnqueues = 0;

  async enqueue(message: T, opts?: EnqueueOptions): Promise<void> {
    if (this.failNextEnqueues > 0) {
      this.failNextEnqueues -= 1;
      throw new Error("simulated broker enqueue outage");
    }
    this.records.push({
      id: `brk_${++this.#seq}`,
      body: structuredClone(message),
      attempts: 0,
      enqueuedAt: Date.now(),
      ...(opts?.delaySec !== undefined ? { delaySec: opts.delaySec } : {}),
      acked: false,
      nacked: false,
    });
  }

  async enqueueBatch(messages: T[], opts?: EnqueueOptions): Promise<void> {
    for (const m of messages) await this.enqueue(m, opts);
  }

  subscribe(handler: QueueHandler<T>): () => void {
    this.#handlers.push(handler);
    return () => {
      this.#handlers = this.#handlers.filter((h) => h !== handler);
    };
  }

  async getStats() {
    return {
      inflight: 0,
      pending: this.records.filter((r) => !r.acked).length,
    };
  }

  /** Deliver a specific record to subscriber index `subscriberIndex`. */
  async deliver(
    record: BrokerDelivery<T>,
    opts: { subscriberIndex?: number; loseAck?: boolean } = {},
  ): Promise<{ acked: boolean; error?: unknown }> {
    const handler = this.#handlers[opts.subscriberIndex ?? 0];
    if (!handler) throw new Error("No subscriber attached to ScriptedBrokerQueue");
    record.attempts += 1;
    const msg: QueueMessage<T> = {
      id: record.id,
      body: structuredClone(record.body),
      attempts: record.attempts,
      enqueuedAt: record.enqueuedAt,
    };
    try {
      await handler(msg);
      if (!opts.loseAck) {
        record.acked = true;
      }
      return { acked: !opts.loseAck };
    } catch (error) {
      record.nacked = true;
      record.nackError = error;
      return { acked: false, error };
    }
  }
}

function spySql(client: SqlClient, queries: string[]): SqlClient {
  const wrapStatement = (sqlText: string, delegate: SqlStatement): SqlStatement => {
    let current = delegate;
    const wrapped: SqlStatement = {
      bind(...params) {
        current = current.bind(...params);
        return wrapped;
      },
      run<T>() {
        queries.push(sqlText);
        return current.run<T>();
      },
      first<T>() {
        queries.push(sqlText);
        return current.first<T>();
      },
      all<T>() {
        queries.push(sqlText);
        return current.all<T>();
      },
    };
    return wrapped;
  };
  return {
    prepare(sqlText) {
      return wrapStatement(sqlText, client.prepare(sqlText));
    },
    batch(statements) {
      return client.batch(statements);
    },
    exec(sqlText) {
      queries.push(sqlText);
      return client.exec(sqlText);
    },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

describe("Queue-backed session wakeup & redelivery (#589)", () => {
  let now: Date;
  let sql: SqlClient;
  let coordinator: SqlSessionExecutionCoordinator;
  let outbox: SqlSessionWakeupOutboxStore;
  let context: SessionExecutionContextSourcePort;
  let runs: RunNodeSessionExecution[];
  let cancellations: string[];
  let runtime: NodeSessionExecutionRuntime;
  const controlPlanes: NodeControlPlane[] = [];
  const tempDirs: string[] = [];

  beforeEach(async () => {
    now = new Date("2026-09-04T00:00:02.000Z");
    sql = await createBetterSqlite3SqlClient(":memory:");
    await ensureSessionExecutionCoordinatorSchema(sql, "sqlite");
    outbox = new SqlSessionWakeupOutboxStore(sql, "sqlite");
    await outbox.ensureSchema();
    coordinator = new SqlSessionExecutionCoordinator(sql);
    context = {
      find: async () => ({ session, environment, revision: 1 }),
    };
    runs = [];
    cancellations = [];
    runtime = {
      run: async (input) => {
        runs.push(structuredClone(input));
      },
      cancel: async (input) => {
        cancellations.push(input.reason);
      },
    };
  });

  afterEach(async () => {
    await Promise.all(controlPlanes.splice(0).map((cp) => cp.stop("test")));
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  function createWorker(
    ownerId: string,
    overrides: Partial<ConstructorParameters<typeof NodeSessionExecutionWorker>[0]> = {},
  ) {
    let attempt = 0;
    return new NodeSessionExecutionWorker({
      coordinator,
      context,
      runtime,
      ownerId,
      clock: { now: () => now },
      ids: { nextAttemptId: () => `${ownerId}_attempt_${++attempt}` },
      leaseTtlMs: 30_000,
      heartbeatIntervalMs: 10_000,
      maxConcurrent: 4,
      sessionClocks: createSessionClockRegistry(),
      ...overrides,
    });
  }

  it("Scenario 1: immediate publish fails after admission -> bounded outbox publisher delivers without another user request", async () => {
    const broker = new ScriptedBrokerQueue<SessionExecutionWakeupMessage>();
    broker.failNextEnqueues = 1;
    const metrics = createInMemorySessionWakeupMetrics();
    const errors: Error[] = [];

    const worker = createWorker("worker_s1", {
      wakeupQueue: broker,
      wakeupOutbox: outbox,
      wakeupMetrics: metrics,
      onError: (err) => errors.push(err),
    });
    worker.start();

    await worker.sessionEventsAccepted(acceptedEvent("evt_s1"));
    expect(errors.some((e) => e.message.includes("simulated broker enqueue outage"))).toBe(true);
    expect(metrics.snapshot().publishFailures).toBe(1);
    expect(broker.records).toHaveLength(0);
    // Execution is durably queued in DB despite immediate publish failure.
    await expect(coordinator.find({ workspaceId: "workspace_589", executionId: "evt_s1" }))
      .resolves.toMatchObject({ state: "queued" });

    // Bounded outbox publisher repairs the missed publish with zero extra user requests.
    const publisher = new NodeSessionWakeupOutboxPublisher({
      queue: broker,
      outbox,
      coordinator,
      clock: { now: () => now },
      metrics,
    });
    const report = await publisher.publishPendingOnce();
    expect(report).toMatchObject({ scanned: 1, published: 1, publishFailures: 0 });
    expect(broker.records).toHaveLength(1);
    expect(broker.records[0]!.body).toMatchObject({
      workspaceId: "workspace_589",
      sessionId: "session_589",
      executionId: "evt_s1",
      reason: "reconcile",
    });

    await broker.deliver(broker.records[0]!);
    expect(runs.map((r) => r.executionId)).toEqual(["evt_s1"]);
    expect(broker.records[0]!.acked).toBe(true);
    await expect(coordinator.find({ workspaceId: "workspace_589", executionId: "evt_s1" }))
      .resolves.toMatchObject({ state: "completed" });
    await worker.stop();
  });

  it("Scenario 2: publisher crashes before send and after send/before markPublished -> no lost work and duplicate send is idempotent", async () => {
    const broker = new ScriptedBrokerQueue<SessionExecutionWakeupMessage>();
    const metrics = createInMemorySessionWakeupMetrics();
    await coordinator.admit({
      execution: {
        id: "evt_s2",
        workspaceId: "workspace_589",
        sessionId: "session_589",
        admittedAt: now.toISOString(),
        events: [...acceptedEvent("evt_s2").events],
      },
    });

    // Crash #1: before send (broker throws).
    broker.failNextEnqueues = 1;
    let failMark = true;
    const flakyOutbox: typeof outbox = {
      ensureSchema: () => outbox.ensureSchema(),
      listPending: (input) => outbox.listPending(input),
      pruneTerminal: () => outbox.pruneTerminal(),
      async markPublished(input) {
        if (failMark) {
          failMark = false;
          throw new Error("simulated crash after send before markPublished");
        }
        return outbox.markPublished(input);
      },
    } as typeof outbox;

    const publisher = new NodeSessionWakeupOutboxPublisher({
      queue: broker,
      outbox: flakyOutbox,
      clock: { now: () => now },
      metrics,
    });

    const pass1 = await publisher.publishPendingOnce();
    expect(pass1).toMatchObject({ scanned: 1, published: 0, publishFailures: 1 });
    expect(broker.records).toHaveLength(0);

    // Crash #2: send succeeds, crash before markPublished commits.
    const pass2 = await publisher.publishPendingOnce();
    expect(pass2).toMatchObject({ scanned: 1, published: 1, markFailures: 1 });
    expect(broker.records).toHaveLength(1);

    // Next pass sees it unmarked and sends a duplicate, then marks published.
    const pass3 = await publisher.publishPendingOnce();
    expect(pass3).toMatchObject({ scanned: 1, published: 1, markFailures: 0 });
    expect(broker.records).toHaveLength(2);

    // Pass 4 sees dispatch marker and publishes nothing more.
    const pass4 = await publisher.publishPendingOnce();
    expect(pass4).toMatchObject({ scanned: 0, published: 0 });

    // Both duplicate deliveries hit the worker: execution runs strictly once!
    const worker = createWorker("worker_s2", {
      wakeupQueue: broker,
      wakeupOutbox: outbox,
      wakeupMetrics: metrics,
    });
    worker.start();
    await broker.deliver(broker.records[0]!);
    await broker.deliver(broker.records[1]!);

    expect(runs).toHaveLength(1);
    expect(broker.records[0]!.acked).toBe(true);
    expect(broker.records[1]!.acked).toBe(true);
    await worker.stop();
  });

  it("Scenario 3: consumer crashes before claim, during execution, and after durable settle/before ACK -> redelivery recovers or no-ops safely", async () => {
    const broker = new ScriptedBrokerQueue<SessionExecutionWakeupMessage>();
    const metrics = createInMemorySessionWakeupMetrics();

    // 3a. Consumer crashes BEFORE claim -> message nacked, redelivery claims and completes.
    let failFirstClaim = true;
    const crashingCoordinator = Object.assign(Object.create(coordinator), {
      claim: async (input: Parameters<typeof coordinator.claim>[0]) => {
        if (failFirstClaim) {
          failFirstClaim = false;
          throw new Error("consumer crashed before claim");
        }
        return coordinator.claim(input);
      },
    }) as SqlSessionExecutionCoordinator;

    const workerA = createWorker("worker_3a", {
      coordinator: crashingCoordinator,
      wakeupQueue: broker,
      wakeupMetrics: metrics,
    });
    workerA.start();
    await workerA.sessionEventsAccepted(acceptedEvent("evt_3a"));
    expect(broker.records).toHaveLength(1);

    const firstAttempt = await broker.deliver(broker.records[0]!);
    expect(firstAttempt.acked).toBe(false);
    expect(runs).toHaveLength(0);

    // Redelivery succeeds and increments redelivery metric.
    const secondAttempt = await broker.deliver(broker.records[0]!);
    expect(secondAttempt.acked).toBe(true);
    expect(runs.map((r) => r.executionId)).toEqual(["evt_3a"]);
    expect(metrics.snapshot().redeliveries).toBeGreaterThanOrEqual(1);
    await workerA.stop();

    // 3b. Consumer crashes DURING execution (never settles, never ACKs) -> after lease expiry, redelivery recovers.
    await coordinator.admit({
      execution: {
        id: "evt_3b",
        workspaceId: "workspace_589",
        sessionId: "session_589",
        admittedAt: now.toISOString(),
        events: [...acceptedEvent("evt_3b").events],
      },
    });
    const deadClaim = await coordinator.claim({
      workspaceId: "workspace_589",
      sessionId: "session_589",
      ownerId: "dead_worker",
      attemptId: "dead_attempt_3b",
      claimedAt: now.toISOString(),
      leaseTtlMs: 5_000,
    });
    expect(deadClaim.type).toBe("claimed");
    await broker.enqueue(createSessionExecutionWakeupMessage({
      workspaceId: "workspace_589",
      sessionId: "session_589",
      executionId: "evt_3b",
      reason: "redelivery",
      enqueuedAt: now.toISOString(),
    }));
    // Advance clock past dead owner's DB lease.
    now = new Date(now.getTime() + 6_000);
    const workerB = createWorker("worker_3b", {
      wakeupQueue: broker,
      wakeupMetrics: metrics,
    });
    workerB.start();
    const rec3b = broker.records.at(-1)!;
    await broker.deliver(rec3b);
    expect(rec3b.acked).toBe(true);
    expect(runs.filter((r) => r.executionId === "evt_3b")).toHaveLength(1);
    expect(runs.find((r) => r.executionId === "evt_3b")?.fence.generation).toBe(2);
    await expect(coordinator.find({ workspaceId: "workspace_589", executionId: "evt_3b" }))
      .resolves.toMatchObject({ state: "completed" });

    // 3c. Consumer crashes AFTER durable settle / BEFORE ACK -> redelivery safely no-ops and ACKs.
    await workerB.sessionEventsAccepted(acceptedEvent("evt_3c"));
    const rec3c = broker.records.at(-1)!;
    const lostAck = await broker.deliver(rec3c, { loseAck: true });
    expect(lostAck.acked).toBe(false);
    expect(runs.filter((r) => r.executionId === "evt_3c")).toHaveLength(1);
    await expect(coordinator.find({ workspaceId: "workspace_589", executionId: "evt_3c" }))
      .resolves.toMatchObject({ state: "completed" });

    // Redelivery after lost ACK must NOT run a second turn.
    const redeliver3c = await broker.deliver(rec3c);
    expect(redeliver3c.acked).toBe(true);
    expect(runs.filter((r) => r.executionId === "evt_3c")).toHaveLength(1);
    await workerB.stop();
  });

  it("Scenario 4: delivery visibility expires while previous process is alive -> no double advancement and stale settle rejected", async () => {
    const broker = new ScriptedBrokerQueue<SessionExecutionWakeupMessage>();
    const metrics = createInMemorySessionWakeupMetrics();

    let releaseStale!: () => void;
    const staleGate = new Promise<void>((resolve) => {
      releaseStale = resolve;
    });
    let staleRunning!: () => void;
    const staleStarted = new Promise<void>((resolve) => {
      staleRunning = resolve;
    });

    const staleWorker = createWorker("stale_owner", {
      wakeupQueue: broker,
      wakeupMetrics: metrics,
      leaseTtlMs: 1_000,
      heartbeatIntervalMs: 500,
      runtime: {
        run: async (input) => {
          runs.push(structuredClone(input));
          staleRunning();
          await staleGate;
        },
        cancel: async (input) => {
          cancellations.push(`stale:${input.reason}`);
        },
      },
    });
    const freshWorker = createWorker("fresh_owner", {
      wakeupQueue: broker,
      wakeupMetrics: metrics,
      leaseTtlMs: 30_000,
      heartbeatIntervalMs: 10_000,
      runtime: {
        run: async (input) => {
          runs.push(structuredClone(input));
        },
        cancel: async (input) => {
          cancellations.push(`fresh:${input.reason}`);
        },
      },
    });
    staleWorker.start();
    freshWorker.start();

    await staleWorker.sessionEventsAccepted(acceptedEvent("evt_s4"));
    const delivery = broker.records[0]!;
    const staleDeliveryPromise = broker.deliver(delivery, { subscriberIndex: 0 });
    await staleStarted;

    // Both MQ visibility AND DB lease expire while stale_owner is stalled.
    now = new Date(now.getTime() + 5_000);
    // Broker redelivers to fresh_owner (subscriber 1).
    await broker.deliver(delivery, { subscriberIndex: 1 });
    await expect(coordinator.find({ workspaceId: "workspace_589", executionId: "evt_s4" }))
      .resolves.toMatchObject({
        state: "completed",
        attempt: { ownerId: "fresh_owner", generation: 2 },
      });

    // Now stale_owner wakes up and attempts to settle with generation 1 -> MUST be rejected!
    releaseStale();
    await staleDeliveryPromise;

    expect(cancellations).toContain("stale:lease_lost");
    expect(metrics.snapshot().staleCompletionsRejected).toBeGreaterThanOrEqual(1);
    // Authoritative record remains owned and completed by fresh_owner (generation 2).
    await expect(coordinator.find({ workspaceId: "workspace_589", executionId: "evt_s4" }))
      .resolves.toMatchObject({
        state: "completed",
        attempt: { ownerId: "fresh_owner", generation: 2 },
      });
    await staleWorker.stop();
    await freshWorker.stop();
  });

  it("Scenario 5: redelivery arrives BEFORE previous DB lease expires -> NOT ACKed into dormancy; delayed until lease clears then recovers", async () => {
    const broker = new ScriptedBrokerQueue<SessionExecutionWakeupMessage>();
    const metrics = createInMemorySessionWakeupMetrics();

    await coordinator.admit({
      execution: {
        id: "evt_s5",
        workspaceId: "workspace_589",
        sessionId: "session_589",
        admittedAt: now.toISOString(),
        events: [...acceptedEvent("evt_s5").events],
      },
    });
    // Owner A claims with a 20s lease, then silently dies.
    const claimedByDead = await coordinator.claim({
      workspaceId: "workspace_589",
      sessionId: "session_589",
      ownerId: "silent_dead_owner",
      attemptId: "dead_attempt_s5",
      claimedAt: now.toISOString(),
      leaseTtlMs: 20_000,
    });
    expect(claimedByDead.type).toBe("claimed");

    const workerB = createWorker("worker_s5", {
      wakeupQueue: broker,
      wakeupOutbox: outbox,
      wakeupMetrics: metrics,
    });
    workerB.start();

    // Redelivery arrives at t+5s (15s BEFORE DB lease expires!).
    now = new Date(now.getTime() + 5_000);
    await broker.enqueue(createSessionExecutionWakeupMessage({
      workspaceId: "workspace_589",
      sessionId: "session_589",
      executionId: "evt_s5",
      reason: "redelivery",
      enqueuedAt: now.toISOString(),
    }));

    const premature = broker.records[0]!;
    await broker.deliver(premature);

    // Must NOT run yet, AND must have scheduled a delayed `lease_retry` BEFORE ACKing!
    expect(runs).toHaveLength(0);
    expect(broker.records).toHaveLength(2);
    const delayed = broker.records[1]!;
    expect(delayed.body).toMatchObject({
      workspaceId: "workspace_589",
      sessionId: "session_589",
      executionId: "evt_s5",
      reason: "lease_retry",
    });
    // Remaining lease is 15s (+250ms buffer -> ceil = 16s).
    expect(delayed.delaySec).toBe(16);
    expect(premature.acked).toBe(true);
    expect(metrics.snapshot().deliveryOutcomes.delayed_active_owner).toBe(1);

    // Now advance clock past DB lease expiry (+16s) and deliver the delayed retry.
    now = new Date(now.getTime() + 16_000);
    await broker.deliver(delayed);
    expect(delayed.acked).toBe(true);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.fence).toMatchObject({ ownerId: "worker_s5", generation: 2 });
    await expect(coordinator.find({ workspaceId: "workspace_589", executionId: "evt_s5" }))
      .resolves.toMatchObject({ state: "completed" });

    // Also verify: if successor enqueue fails during active-owner mismatch, original delivery is NACKed with QueueRetryError!
    await coordinator.admit({
      execution: {
        id: "evt_s5_nack",
        workspaceId: "workspace_589",
        sessionId: "session_589",
        admittedAt: now.toISOString(),
        events: [...acceptedEvent("evt_s5_nack").events],
      },
    });
    await coordinator.claim({
      workspaceId: "workspace_589",
      sessionId: "session_589",
      ownerId: "other_owner",
      attemptId: "other_attempt",
      claimedAt: now.toISOString(),
      leaseTtlMs: 10_000,
    });
    await broker.enqueue(createSessionExecutionWakeupMessage({
      workspaceId: "workspace_589",
      sessionId: "session_589",
      executionId: "evt_s5_nack",
      reason: "redelivery",
      enqueuedAt: now.toISOString(),
    }));
    broker.failNextEnqueues = 1;
    const nackOutcome = await broker.deliver(broker.records.at(-1)!);
    expect(nackOutcome.acked).toBe(false);
    expect(nackOutcome.error).toBeInstanceOf(QueueRetryError);
    expect((nackOutcome.error as QueueRetryError).retryDelaySec).toBeGreaterThanOrEqual(10);
    await workerB.stop();
  });

  it("Scenario 6: yield/requeue & successor handoff succeed, old ACK is lost -> duplicate wakeup never creates another turn", async () => {
    const broker = new ScriptedBrokerQueue<SessionExecutionWakeupMessage>();
    const metrics = createInMemorySessionWakeupMetrics();

    // 6a. Post-settle successor handoff with lost ACK on E1.
    const worker = createWorker("worker_s6", {
      wakeupQueue: broker,
      wakeupOutbox: outbox,
      wakeupMetrics: metrics,
      maxConcurrent: 1,
    });
    worker.start();

    await coordinator.admit({
      execution: {
        id: "evt_s6_1",
        workspaceId: "workspace_589",
        sessionId: "session_589",
        admittedAt: "2026-09-04T00:00:01.000Z",
        events: [...acceptedEvent("evt_s6_1").events],
      },
    });
    await coordinator.admit({
      execution: {
        id: "evt_s6_2",
        workspaceId: "workspace_589",
        sessionId: "session_589",
        admittedAt: "2026-09-04T00:00:02.000Z",
        events: [...acceptedEvent("evt_s6_2").events],
      },
    });
    await broker.enqueue(createSessionExecutionWakeupMessage({
      workspaceId: "workspace_589",
      sessionId: "session_589",
      executionId: "evt_s6_1",
      reason: "event_admitted",
      enqueuedAt: now.toISOString(),
    }));

    const first = broker.records[0]!;
    // E1 completes and establishes successor handoff for E2 BEFORE ACK, then old ACK is lost!
    const lost = await broker.deliver(first, { loseAck: true });
    expect(lost.acked).toBe(false);
    expect(runs.map((r) => r.executionId)).toEqual(["evt_s6_1"]);
    expect(broker.records).toHaveLength(2);
    expect(broker.records[1]!.body).toMatchObject({
      executionId: "evt_s6_2",
      reason: "handoff",
    });

    // Deliver successor handoff E2 -> completes E2.
    await broker.deliver(broker.records[1]!);
    expect(runs.map((r) => r.executionId)).toEqual(["evt_s6_1", "evt_s6_2"]);

    // Now redeliver E1 (because its old ACK was lost) -> must safely no-op, ZERO extra turns!
    await broker.deliver(first);
    expect(first.acked).toBe(true);
    expect(runs.map((r) => r.executionId)).toEqual(["evt_s6_1", "evt_s6_2"]);

    // 6b. Capacity yield succeeds, old ACK is lost -> duplicate wakeup runs turn strictly once.
    let releaseBusy!: () => void;
    const busyGate = new Promise<void>((resolve) => {
      releaseBusy = resolve;
    });
    let busyStarted!: () => void;
    const onBusyStarted = new Promise<void>((resolve) => {
      busyStarted = resolve;
    });
    runtime.run = async (input) => {
      runs.push(structuredClone(input));
      if (input.executionId === "evt_s6_busy") {
        busyStarted();
        await busyGate;
      }
    };
    await worker.sessionEventsAccepted(acceptedEvent("evt_s6_busy"));
    const busyRec = broker.records.at(-1)!;
    const busyPromise = broker.deliver(busyRec);
    await onBusyStarted;

    // Enqueue work for another session while maxConcurrent=1 is full -> yields via handoff, lose old ACK.
    await coordinator.admit({
      execution: {
        id: "evt_s6_yield",
        workspaceId: "workspace_589",
        sessionId: "session_other",
        admittedAt: "2026-09-04T00:00:05.000Z",
        events: [...acceptedEvent("evt_s6_yield").events],
      },
    });
    await broker.enqueue(createSessionExecutionWakeupMessage({
      workspaceId: "workspace_589",
      sessionId: "session_other",
      executionId: "evt_s6_yield",
      reason: "event_admitted",
      enqueuedAt: now.toISOString(),
    }));
    const yieldOrig = broker.records.at(-1)!;
    await broker.deliver(yieldOrig, { loseAck: true });
    const yieldHandoff = broker.records.at(-1)!;
    expect(yieldHandoff.body).toMatchObject({ executionId: "evt_s6_yield", reason: "handoff" });

    // Free capacity, then deliver BOTH the handoff AND the lost-ACK original!
    releaseBusy();
    await busyPromise;
    await broker.deliver(yieldHandoff);
    await broker.deliver(yieldOrig);
    expect(runs.filter((r) => r.executionId === "evt_s6_yield")).toHaveLength(1);
    await worker.stop();
  });

  it("Scenario 7: blocked custom-tool / held session does not hot-loop; user.custom_tool_result wakes waiting session", async () => {
    const broker = new ScriptedBrokerQueue<SessionExecutionWakeupMessage>();
    const metrics = createInMemorySessionWakeupMetrics();
    const worker = createWorker("worker_s7", {
      wakeupQueue: broker,
      wakeupOutbox: outbox,
      wakeupMetrics: metrics,
    });
    worker.start();

    // Turn 1 completes and parks session waiting for a custom tool result.
    await worker.sessionEventsAccepted(acceptedEvent("evt_s7_turn1"));
    await broker.deliver(broker.records[0]!);
    expect(runs.map((r) => r.executionId)).toEqual(["evt_s7_turn1"]);

    // While blocked waiting for custom tool result, outbox publisher emits ZERO wakeups (no hot-loop).
    const publisher = new NodeSessionWakeupOutboxPublisher({
      queue: broker,
      outbox,
      coordinator,
      clock: { now: () => now },
      metrics,
    });
    expect(await publisher.publishPendingOnce()).toMatchObject({ scanned: 0, published: 0 });
    expect(broker.records).toHaveLength(1);

    // Even if a held_after_exhausted row exists, outbox + worker never hot-loop on it.
    await coordinator.admit({
      execution: {
        id: "evt_s7_held",
        workspaceId: "workspace_589",
        sessionId: "session_held",
        admittedAt: now.toISOString(),
        events: [...acceptedEvent("evt_s7_held").events],
      },
    });
    await coordinator.markHeldAfterExhausted({
      workspaceId: "workspace_589",
      sessionId: "session_held",
      executionId: "evt_s7_held",
      heldAt: now,
    });
    expect(await publisher.publishPendingOnce()).toMatchObject({ scanned: 0, published: 0 });

    // Accepting user.custom_tool_result reliably publishes a `custom_tool_result` wakeup and runs continuation!
    await worker.sessionEventsAccepted(
      acceptedEvent("evt_s7_custom_result", {
        type: "user.custom_tool_result",
        customToolUseId: "ctu_01",
      }),
    );
    expect(broker.records).toHaveLength(2);
    expect(broker.records[1]!.body).toMatchObject({
      workspaceId: "workspace_589",
      sessionId: "session_589",
      executionId: "evt_s7_custom_result",
      reason: "custom_tool_result",
    });

    await broker.deliver(broker.records[1]!);
    expect(runs.map((r) => r.executionId)).toEqual(["evt_s7_turn1", "evt_s7_custom_result"]);
    await worker.stop();
  });

  it("Scenario 8: native queue mode performs ZERO execution-table polling queries while idle; bounded reconciliation is independent", async () => {
    const queries: string[] = [];
    const observedSql = spySql(sql, queries);
    const observedCoordinator = new SqlSessionExecutionCoordinator(observedSql);
    const queue = createInMemoryQueue<SessionExecutionWakeupMessage>();
    const worker = createWorker("worker_s8_idle", {
      coordinator: observedCoordinator,
      wakeupQueue: queue,
      pollIntervalMs: 10, // Would fire ~10 times in 100ms if legacy polling ran!
    });

    worker.start();
    // Stay idle well past pollIntervalMs.
    await new Promise((resolve) => setTimeout(resolve, 120));
    const idleExecutionQueries = queries.filter((q) => q.includes("managed_session_executions"));
    expect(idleExecutionQueries).toEqual([]);

    // Now test bounded reconciliation independently: admit 5 rows, reconcile with batchSize=2.
    for (let i = 0; i < 5; i += 1) {
      await coordinator.admit({
        execution: {
          id: `evt_s8_${i}`,
          workspaceId: "workspace_589",
          sessionId: `session_s8_${i}`,
          admittedAt: new Date(now.getTime() + i * 1000).toISOString(),
          events: [...acceptedEvent(`evt_s8_${i}`).events],
        },
      });
    }
    const manualBroker = new ScriptedBrokerQueue<SessionExecutionWakeupMessage>();
    const publisher = new NodeSessionWakeupOutboxPublisher({
      queue: manualBroker,
      outbox,
      batchSize: 2,
      clock: { now: () => now },
    });
    const batch1 = await publisher.publishPendingOnce();
    expect(batch1).toMatchObject({ scanned: 2, published: 2 });
    const batch2 = await publisher.publishPendingOnce();
    expect(batch2).toMatchObject({ scanned: 2, published: 2 });
    const batch3 = await publisher.publishPendingOnce();
    expect(batch3).toMatchObject({ scanned: 1, published: 1 });
    expect(manualBroker.records.map((r) => r.body.executionId)).toEqual([
      "evt_s8_0",
      "evt_s8_1",
      "evt_s8_2",
      "evt_s8_3",
      "evt_s8_4",
    ]);

    await worker.stop();
  });

  it("Scenario 9a: real SQLite createSqlQueue + in-memory queue delaySec + MySQL/PG SQL portability", async () => {
    // 1. In-memory queue honors delaySec for active-owner timing mismatch without busy-spinning.
    const inMem = createInMemoryQueue<SessionExecutionWakeupMessage>();
    const deliveredAt: number[] = [];
    const stopInMem = inMem.subscribe(async () => {
      deliveredAt.push(Date.now());
    });
    const startedAt = Date.now();
    await inMem.enqueue(
      createSessionExecutionWakeupMessage({
        workspaceId: "workspace_589",
        sessionId: "session_delay",
        executionId: "evt_delay",
        reason: "lease_retry",
      }),
      { delaySec: 0.06 },
    );
    await waitFor(() => deliveredAt.length === 1);
    expect(deliveredAt[0]! - startedAt).toBeGreaterThanOrEqual(45);
    await Promise.resolve(stopInMem());

    // 2. Real SQLite `createSqlQueue` end-to-end with `NodeSessionExecutionWorker` (concurrent sessions!).
    await ensureSqlQueueSchema(sql, "sqlite");
    const sqlQueue = createSqlQueue<SessionExecutionWakeupMessage>({
      name: "session-wakeup-test",
      sql,
      dialect: "sqlite",
      pollIntervalMs: 10,
      batchSize: 4,
      maxConcurrency: 4,
      visibilityTimeoutMs: 5_000,
    });
    const worker = createWorker("worker_sql_sqlite", {
      wakeupQueue: sqlQueue,
      wakeupOutbox: outbox,
      maxConcurrent: 4,
    });
    worker.start();
    try {
      await worker.sessionEventsAccepted(acceptedEvent("evt_sqlite_q1"));
      await worker.sessionEventsAccepted({
        ...acceptedEvent("evt_sqlite_q2"),
        sessionId: "session_589_b",
      });
      await waitFor(() => runs.length === 2);
      expect(new Set(runs.map((r) => r.executionId))).toEqual(
        new Set(["evt_sqlite_q1", "evt_sqlite_q2"]),
      );
      await waitFor(async () => {
        const stats = await sqlQueue.getStats();
        return stats.pending === 0 && stats.inflight === 0;
      });
    } finally {
      await worker.stop();
    }

    // 3. Verify portable SQL outbox DDL & ON CONFLICT upsert translate cleanly for MySQL and PostgreSQL.
    const capturedMysqlDdl: string[] = [];
    const capturedMysqlQueries: Array<{ sql: string; params: unknown[] | undefined }> = [];
    const mysqlClient = new Mysql2SqlClient({
      query: async (statement: string) => {
        capturedMysqlDdl.push(statement);
        return [{}, []];
      },
      execute: async (statement: string, params?: unknown[]) => {
        capturedMysqlQueries.push({ sql: statement, params });
        if (/^\s*SELECT\b/i.test(statement)) return [[], []];
        return [{ affectedRows: 1 }, []];
      },
      getConnection: async () => {
        throw new Error("getConnection not expected");
      },
      end: async () => undefined,
    });
    await ensureSessionWakeupOutboxSchema(mysqlClient, "mysql");
    await ensureSqlQueueSchema(mysqlClient, "mysql");
    expect(capturedMysqlDdl[0]).toContain("utf8mb4_unicode_ci");
    expect(capturedMysqlDdl[1]).toContain("utf8mb4_unicode_ci");
    const mysqlOutbox = new SqlSessionWakeupOutboxStore(mysqlClient, "mysql");
    await mysqlOutbox.markPublished({
      workspaceId: "w",
      executionId: "e",
      revision: 2,
      publishedAtMs: 1234,
    });
    await mysqlOutbox.listPending({ nowMs: 1234, limit: 10 });
    await mysqlOutbox.pruneTerminal();
    expect(capturedMysqlQueries[0]?.sql).toContain("ON DUPLICATE KEY UPDATE");

    const capturedPgDdl: string[] = [];
    const fakePgSql: SqlClient = {
      exec: async (statement) => {
        capturedPgDdl.push(statement);
      },
      prepare: () => {
        const stmt: SqlStatement = {
          bind: () => stmt,
          run: async () => ({ meta: { changes: 1 } }),
          first: async () => null,
          all: async () => ({ results: [], meta: { changes: 0 } }),
        };
        return stmt;
      },
      batch: async () => [],
    };
    await ensureSessionWakeupOutboxSchema(fakePgSql, "postgres");
    await ensureSqlQueueSchema(fakePgSql, "postgres");
    expect(capturedPgDdl[0]).not.toContain("utf8mb4_unicode_ci");
    expect(capturedPgDdl[0]).toContain("managed_session_wakeup_dispatches");
    expect(capturedPgDdl[1]).not.toContain("utf8mb4_unicode_ci");
  });

  it("Scenario 9b: Prometheus /metrics exposes all 5 session wakeup telemetry series & control plane uses injected Queue", async () => {
    const metricsRecorder = await createNodeMetricsRecorder();
    const wakeupMetrics = createNodeSessionWakeupMetrics(metricsRecorder);
    wakeupMetrics.observeQueueAgeMs?.(250, { reason: "event_admitted", mode: "queue" });
    wakeupMetrics.incRedelivery?.({ reason: "lease_retry" });
    wakeupMetrics.incPublishFailure?.({ source: "immediate", reason: "event_admitted" });
    wakeupMetrics.incStaleCompletionRejected?.({ stage: "settle" });
    wakeupMetrics.incExhaustedWorkRecovery?.({ action: "requeue" });
    wakeupMetrics.incDeliveryOutcome?.("claimed", { reason: "event_admitted" });

    const promText = await metricsRecorder.getPromText();
    expect(promText).toContain("oma_session_wakeup_queue_age_seconds");
    expect(promText).toContain("oma_session_wakeup_redeliveries_total");
    expect(promText).toContain("oma_session_wakeup_publish_failures_total");
    expect(promText).toContain("oma_session_wakeup_stale_completions_rejected_total");
    expect(promText).toContain("oma_session_wakeup_exhausted_recovery_total");
    expect(promText).toContain("oma_session_wakeup_deliveries_total");

    // Full NodeControlPlane composition with custom injected broker queue.
    const dir = mkdtempSync(join(tmpdir(), "oma-wakeup-cp-"));
    tempDirs.push(dir);
    const customQueue = createInMemoryQueue<SessionExecutionWakeupMessage>();
    const enqueued: SessionExecutionWakeupMessage[] = [];
    const wrappedQueue: Queue<SessionExecutionWakeupMessage> = {
      enqueue: async (msg, opts) => {
        enqueued.push(msg);
        await customQueue.enqueue(msg, opts);
      },
      enqueueBatch: (msgs, opts) => customQueue.enqueueBatch(msgs, opts),
      subscribe: (h) => customQueue.subscribe(h),
      getStats: () => customQueue.getStats(),
    };
    const sandboxCalls: string[] = [];
    const config = loadNodeConfig({
      NODE_ENV: "test",
      AUTH_DISABLED: "1",
      SESSION_WAKEUP_QUEUE: "external",
      MEMORY_QUEUE: "disabled",
      DATABASE_PATH: join(dir, "oma.db"),
      AUTH_DATABASE_PATH: join(dir, "auth.db"),
      SANDBOX_WORKDIR: join(dir, "sandboxes"),
      MEMORY_BLOB_DIR: join(dir, "memories"),
      FILES_BLOB_DIR: join(dir, "files"),
      SESSION_OUTPUTS_DIR: join(dir, "outputs"),
    });
    const cp = await createNodeControlPlane(
      await nodeDefaults(config, {
        sessionWakeupQueue: {
          queue: wrappedQueue,
          kind: "native",
          description: "custom-broker",
        },
        sessionSandboxAdapter: createFakeNodeSessionSandboxAdapter({
          create: async ({ scope }) => {
            sandboxCalls.push(scope.sessionId);
            throw new Error("custom broker triggered turn");
          },
        }),
      }),
    );
    controlPlanes.push(cp);
    await cp.start();

    const health = await (await cp.fetch(new Request("http://cp/health"))).json() as {
      backends: { session_wakeup_queue: string };
    };
    expect(health.backends.session_wakeup_queue).toBe("custom-broker");

    const beta = {
      "anthropic-beta": "managed-agents-2026-04-01",
      "content-type": "application/json",
    };
    const envRes = await (await cp.fetch(new Request("http://cp/v1/environments", {
      method: "POST",
      headers: beta,
      body: JSON.stringify({
        name: "e",
        config: { type: "cloud", networking: { type: "unrestricted" } },
      }),
    }))).json() as { id: string };
    const agentRes = await (await cp.fetch(new Request("http://cp/v1/agents", {
      method: "POST",
      headers: beta,
      body: JSON.stringify({ name: "a", model: "claude-sonnet-4-6", system: "hi" }),
    }))).json() as { id: string };
    const sessRes = await (await cp.fetch(new Request("http://cp/v1/sessions", {
      method: "POST",
      headers: beta,
      body: JSON.stringify({ agent: agentRes.id, environment_id: envRes.id }),
    }))).json() as { id: string };

    const postEv = await cp.fetch(new Request(`http://cp/v1/sessions/${sessRes.id}/events`, {
      method: "POST",
      headers: beta,
      body: JSON.stringify({
        events: [{ type: "user.message", content: [{ type: "text", text: "wake via custom broker" }] }],
      }),
    }));
    expect(postEv.status).toBeLessThan(300);

    await waitFor(() => sandboxCalls.includes(sessRes.id));
    expect(enqueued.some((m) => m.sessionId === sessRes.id && m.reason === "event_admitted")).toBe(true);
  });
});
