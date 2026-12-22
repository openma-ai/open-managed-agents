// Cloudflare Queue `dispatchCfBatch` + D1 integration tests for #589:
// queue-backed session wakeup, lost SessionDO notification recovery,
// uninitialized DO re-init, active-owner timing mismatch, and DLQ handling.

import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import {
  ensureSessionExecutionCoordinatorSchema,
  SqlSessionExecutionStore,
} from "@open-managed-agents/session-runtime-sql/coordination";
import {
  createCfQueue,
  createInMemorySessionWakeupMetrics,
  createSessionExecutionWakeupMessage,
  ensureSessionWakeupOutboxSchema,
  type CfBatch,
  type SessionExecutionWakeupMessage,
} from "@open-managed-agents/queue";
import {
  dispatchCfSessionWakeupBatch,
  reconcileCfSessionExecutionWakeups,
} from "../src/lib/cf-session-wakeup-queue";
import { CfManagedSessionRuntimeAdapter } from "../src/lib/cf-managed-session-runtime";
import type { Env } from "@open-managed-agents/shared";

function testD1(): D1Database {
  return (env as unknown as { MAIN_DB: D1Database }).MAIN_DB;
}

interface RecordedCfMessage {
  id: string;
  body: SessionExecutionWakeupMessage;
  attempts: number;
  timestamp: Date;
  acked: boolean;
  retried: boolean;
  retryDelaySeconds?: number;
  ack(): void;
  retry(opts?: { delaySeconds?: number }): void;
}

function makeCfMessage(
  id: string,
  body: SessionExecutionWakeupMessage,
  attempts = 1,
  timestamp = new Date("2026-09-04T00:00:00.000Z"),
): RecordedCfMessage {
  const msg: RecordedCfMessage = {
    id,
    body,
    attempts,
    timestamp,
    acked: false,
    retried: false,
    ack() {
      msg.acked = true;
    },
    retry(opts) {
      msg.retried = true;
      msg.retryDelaySeconds = opts?.delaySeconds;
    },
  };
  return msg;
}

describe("Cloudflare session wakeup queue + D1 recovery (#589)", () => {
  let sql: CfD1SqlClient;
  let store: SqlSessionExecutionStore;

  beforeAll(async () => {
    sql = new CfD1SqlClient(testD1());
    await ensureSessionExecutionCoordinatorSchema(sql, "sqlite");
    await ensureSessionWakeupOutboxSchema(sql, "sqlite");
    await sql.exec(`
      CREATE TABLE IF NOT EXISTS managed_sessions (
        id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        document TEXT NOT NULL,
        revision INTEGER NOT NULL,
        agent_id TEXT NOT NULL,
        agent_version INTEGER NOT NULL,
        environment_id TEXT NOT NULL,
        deployment_id TEXT,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived_at INTEGER,
        PRIMARY KEY (workspace_id, id)
      );
      CREATE TABLE IF NOT EXISTS managed_environments (
        id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        document TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        archived_at INTEGER,
        PRIMARY KEY (workspace_id, id)
      );
      CREATE TABLE IF NOT EXISTS managed_session_initial_events (
        session_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        document TEXT NOT NULL,
        PRIMARY KEY (workspace_id, session_id, sequence)
      );
      CREATE TABLE IF NOT EXISTS managed_session_events (
        workspace_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        thread_id TEXT,
        id TEXT NOT NULL,
        type TEXT NOT NULL,
        document TEXT NOT NULL,
        processed_at INTEGER NOT NULL,
        PRIMARY KEY (workspace_id, session_id, id)
      );
    `);
  });

  beforeEach(async () => {
    store = new SqlSessionExecutionStore(sql);
    await sql.prepare("DELETE FROM managed_session_wakeup_dispatches").run();
    await sql.prepare("DELETE FROM managed_session_executions").run();
    await sql.prepare("DELETE FROM managed_sessions").run();
    await sql.prepare("DELETE FROM managed_environments").run();
    await sql.prepare("DELETE FROM managed_session_initial_events").run();
  });

  it("recovers lost initial SessionDO notification from D1 outbox via CF Queue dispatchCfBatch", async () => {
    const now = new Date("2026-09-04T00:00:10.000Z");
    await store.admit({
      execution: {
        id: "evt_cf_lost_1",
        workspaceId: "ws_cf",
        sessionId: "sess_cf_1",
        admittedAt: now.toISOString(),
        events: [{
          id: "evt_cf_lost_1",
          type: "user.message",
          content: [{ type: "text", text: "lost initial notify" }],
          processedAt: now.toISOString(),
        }],
      },
    });

    const published: Array<{ body: SessionExecutionWakeupMessage; delaySeconds?: number }> = [];
    const producerBinding = {
      send: async (body: SessionExecutionWakeupMessage, opts?: { delaySeconds?: number }) => {
        published.push({ body, ...(opts?.delaySeconds !== undefined ? { delaySeconds: opts.delaySeconds } : {}) });
      },
    };
    const cfEnv = { MAIN_DB: testD1(), SESSION_WAKEUP_QUEUE: producerBinding } as unknown as Env;

    // 1. Bounded D1 reconciler discovers the unpublished execution and publishes to SESSION_WAKEUP_QUEUE.
    const report = await reconcileCfSessionExecutionWakeups({
      env: cfEnv,
      sql,
      clock: { now: () => now },
    });
    expect(report).toMatchObject({ scanned: 1, dispatched: 1, failed: 0 });
    expect(published).toHaveLength(1);
    expect(published[0]!.body).toMatchObject({
      workspaceId: "ws_cf",
      sessionId: "sess_cf_1",
      executionId: "evt_cf_lost_1",
      reason: "reconcile",
    });

    // Second immediate scan does NOT republish already-dispatched execution.
    const repeat = await reconcileCfSessionExecutionWakeups({
      env: cfEnv,
      sql,
      clock: { now: () => now },
    });
    expect(repeat).toMatchObject({ scanned: 0, dispatched: 0 });

    // 2. CF Queue consumer receives the batch and wakes SessionDO via /__internal/execution/wake.
    const wokenPaths: string[] = [];
    const metrics = createInMemorySessionWakeupMetrics();
    const cfMsg = makeCfMessage("cf_msg_1", published[0]!.body, 1, now);
    const batch: CfBatch<SessionExecutionWakeupMessage> = {
      queue: "managed-agents-session-wakeup",
      messages: [cfMsg],
    };
    await dispatchCfSessionWakeupBatch(batch, cfEnv, {
      resolveTenantSql: async () => sql,
      clock: { now: () => now },
      metrics,
      fetcher: {
        fetch: async (input) => {
          wokenPaths.push(new URL(String(input)).pathname);
          return new Response(null, { status: 204 });
        },
      },
    });
    expect(cfMsg.acked).toBe(true);
    expect(cfMsg.retried).toBe(false);
    expect(wokenPaths).toEqual(["/sessions/sess_cf_1/__internal/execution/wake"]);
    expect(metrics.snapshot().deliveryOutcomes.woke_session_do).toBe(1);
  });

  it("handles active-owner timing mismatch on CF Queue without ACKing into permanent dormancy", async () => {
    const now = new Date("2026-09-04T00:01:00.000Z");
    await store.admit({
      execution: {
        id: "evt_cf_active",
        workspaceId: "ws_cf",
        sessionId: "sess_cf_active",
        admittedAt: now.toISOString(),
        events: [{
          id: "evt_cf_active",
          type: "user.message",
          content: [{ type: "text", text: "active lease" }],
          processedAt: now.toISOString(),
        }],
      },
    });
    await store.claim({
      workspaceId: "ws_cf",
      sessionId: "sess_cf_active",
      ownerId: "do_owner_1",
      attemptId: "attempt_do_1",
      claimedAt: now.toISOString(),
      leaseTtlMs: 25_000,
    });

    const msgBody = createSessionExecutionWakeupMessage({
      workspaceId: "ws_cf",
      sessionId: "sess_cf_active",
      executionId: "evt_cf_active",
      reason: "redelivery",
      enqueuedAt: now.toISOString(),
    });
    const wokeCalls: string[] = [];

    // Case A: consumer-only (no producer binding) -> retries via `m.retry({ delaySeconds })`!
    const retryMsg = makeCfMessage("cf_active_retry", msgBody, 2, now);
    await dispatchCfSessionWakeupBatch(
      { queue: "managed-agents-session-wakeup", messages: [retryMsg] },
      { MAIN_DB: testD1() } as unknown as Env,
      {
        resolveTenantSql: async () => sql,
        producer: null,
        clock: { now: () => new Date(now.getTime() + 5_000) },
        fetcher: {
          fetch: async (input) => {
            wokeCalls.push(String(input));
            return new Response(null, { status: 204 });
          },
        },
      },
    );
    expect(retryMsg.acked).toBe(false);
    expect(retryMsg.retried).toBe(true);
    expect(retryMsg.retryDelaySeconds).toBe(21); // 20s remaining + 250ms buffer -> ceil 21s
    expect(wokeCalls).toEqual([]);

    // Case B: with producer binding -> enqueues delayed `lease_retry` BEFORE ACKing!
    const delayedSent: Array<{ body: SessionExecutionWakeupMessage; delaySeconds?: number }> = [];
    const ackAfterDelayMsg = makeCfMessage("cf_active_defer", msgBody, 2, now);
    await dispatchCfSessionWakeupBatch(
      { queue: "managed-agents-session-wakeup", messages: [ackAfterDelayMsg] },
      { MAIN_DB: testD1() } as unknown as Env,
      {
        resolveTenantSql: async () => sql,
        producer: {
          send: async (body, opts) => {
            delayedSent.push({ body, delaySeconds: opts?.delaySeconds });
          },
        },
        clock: { now: () => new Date(now.getTime() + 5_000) },
        fetcher: {
          fetch: async () => new Response(null, { status: 204 }),
        },
      },
    );
    expect(ackAfterDelayMsg.acked).toBe(true);
    expect(delayedSent).toHaveLength(1);
    expect(delayedSent[0]!.body.reason).toBe("lease_retry");
    expect(delayedSent[0]!.delaySeconds).toBe(21);
  });

  it("re-initializes an uninitialized SessionDO (409) from authoritative D1 before waking, and no-ops terminal rows", async () => {
    const now = new Date("2026-09-04T00:02:00.000Z");
    const sessionDoc = {
      id: "sess_cf_uninit",
      agent: {
        id: "agent_cf",
        description: null,
        mcpServers: [],
        model: { id: "claude-sonnet-4-6" },
        multiagent: null,
        name: "CF Agent",
        skills: [],
        system: "hi",
        tools: [],
        version: 1,
      },
      archivedAt: null,
      budget: null,
      createdAt: now.toISOString(),
      environmentId: "env_cf",
      metadata: {},
      outcomeEvaluations: [],
      resources: [],
      stats: {},
      status: "running",
      title: null,
      updatedAt: now.toISOString(),
      usage: {},
      vaultIds: [],
    };
    const envDoc = {
      id: "env_cf",
      archivedAt: null,
      config: {
        type: "cloud",
        networking: { type: "unrestricted" },
        packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
      },
      createdAt: now.toISOString(),
      description: null,
      metadata: {},
      name: "CF Env",
      updatedAt: now.toISOString(),
    };
    await sql.prepare(
      `INSERT INTO managed_sessions
        (id, workspace_id, document, revision, agent_id, agent_version, environment_id, deployment_id, status, created_at, updated_at, archived_at)
       VALUES (?, ?, ?, 1, 'agent_cf', 1, 'env_cf', NULL, 'running', ?, ?, NULL)`,
    ).bind("sess_cf_uninit", "ws_cf", JSON.stringify(sessionDoc), now.getTime(), now.getTime()).run();
    await sql.prepare(
      `INSERT INTO managed_environments
        (id, workspace_id, document, created_at, updated_at, archived_at)
       VALUES (?, ?, ?, ?, ?, NULL)`,
    ).bind("env_cf", "ws_cf", JSON.stringify(envDoc), now.getTime(), now.getTime()).run();
    await store.admit({
      execution: {
        id: "evt_cf_uninit",
        workspaceId: "ws_cf",
        sessionId: "sess_cf_uninit",
        admittedAt: now.toISOString(),
        events: [{
          id: "evt_cf_uninit",
          type: "user.message",
          content: [{ type: "text", text: "boot" }],
          processedAt: now.toISOString(),
        }],
      },
    });

    const calls: string[] = [];
    let initialized = false;
    const directReport = await reconcileCfSessionExecutionWakeups({
      env: { MAIN_DB: testD1() } as unknown as Env,
      sql,
      clock: { now: () => now },
      fetcher: {
        fetch: async (input, init) => {
          const path = new URL(String(input)).pathname;
          calls.push(`${init?.method ?? "GET"} ${path}`);
          if (path.endsWith("/__internal/execution/wake") && !initialized) {
            return Response.json({ error: "session_uninitialized" }, { status: 409 });
          }
          if (path.endsWith("/init")) {
            initialized = true;
            return new Response("ok", { status: 200 });
          }
          return new Response(null, { status: 204 });
        },
      },
    });
    expect(directReport).toMatchObject({ scanned: 1, dispatched: 1, failed: 0 });
    expect(calls).toEqual([
      "POST /sessions/sess_cf_uninit/__internal/execution/wake",
      "PUT /sessions/sess_cf_uninit/init",
      "POST /sessions/sess_cf_uninit/__internal/execution/wake",
    ]);

    // Terminal execution in D1 -> consumer ACKs immediately as no-op without calling SessionDO.
    const claimed = await store.claim({
      workspaceId: "ws_cf",
      sessionId: "sess_cf_uninit",
      ownerId: "do_owner",
      attemptId: "att_done",
      claimedAt: now.toISOString(),
      leaseTtlMs: 30_000,
    });
    expect(claimed.type).toBe("claimed");
    if (claimed.type === "claimed") {
      await store.settle({
        fence: claimed.fence,
        settledAt: now.toISOString(),
        outcome: "completed",
      });
    }
    const noopCalls: string[] = [];
    const doneMsg = makeCfMessage(
      "cf_done",
      createSessionExecutionWakeupMessage({
        workspaceId: "ws_cf",
        sessionId: "sess_cf_uninit",
        executionId: "evt_cf_uninit",
        reason: "reconcile",
        enqueuedAt: now.toISOString(),
      }),
    );
    await dispatchCfSessionWakeupBatch(
      { queue: "managed-agents-session-wakeup", messages: [doneMsg] },
      { MAIN_DB: testD1() } as unknown as Env,
      {
        resolveTenantSql: async () => sql,
        fetcher: {
          fetch: async (input) => {
            noopCalls.push(String(input));
            return new Response(null, { status: 204 });
          },
        },
      },
    );
    expect(doneMsg.acked).toBe(true);
    expect(noopCalls).toEqual([]);
  });

  it("CfManagedSessionRuntimeAdapter falls back to SESSION_WAKEUP_QUEUE when direct SessionDO notify fails, and DLQ always ACKs", async () => {
    const sent: SessionExecutionWakeupMessage[] = [];
    const cfQueue = createCfQueue<SessionExecutionWakeupMessage>({
      binding: {
        send: async (body) => {
          sent.push(body);
        },
      },
    });
    const adapter = new CfManagedSessionRuntimeAdapter(
      {
        fetch: async () => new Response("do unavailable", { status: 503 }),
      },
      undefined,
      { wakeupQueue: cfQueue },
    );

    await adapter.sessionEventsAccepted({
      workspaceId: "ws_cf",
      sessionId: "sess_cf_fallback",
      session: {} as never,
      environment: {} as never,
      events: [{
        id: "evt_cf_ctu",
        type: "user.custom_tool_result",
        customToolUseId: "ctu_1",
        content: [{ type: "text", text: "ok" }],
        processedAt: "2026-09-04T00:00:00.000Z",
      }],
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      workspaceId: "ws_cf",
      sessionId: "sess_cf_fallback",
      executionId: "evt_cf_ctu",
      reason: "custom_tool_result",
    });

    // DLQ batch always ACKs cleanly.
    const dlqMsg = makeCfMessage("cf_dlq_1", sent[0]!, 5);
    await dispatchCfSessionWakeupBatch(
      { queue: "managed-agents-session-wakeup-dlq", messages: [dlqMsg] },
      { MAIN_DB: testD1() } as unknown as Env,
    );
    expect(dlqMsg.acked).toBe(true);
    expect(dlqMsg.retried).toBe(false);
  });
});
