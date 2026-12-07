import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import type {
  Environment,
  Session,
  SessionEventView,
  StreamSessionEvent,
} from "@open-managed-agents/managed-agents-application";
import {
  createSqlSessionProjectionEventSync,
  SqlEphemeralDeltaStore,
  SqlSessionEventPersistence,
  sessionProjectionSchema,
  SqlSessionProjectionStore,
} from "@open-managed-agents/managed-agents-adapters-sql";
import { encodeSessionEventDocument } from "@open-managed-agents/session-runtime-contract/history";
import { InMemoryEventProjectionStore, PRIMARY_SESSION_THREAD_ID } from "@open-managed-agents/session-runtime-contract/projection";
import { createSessionWakeups } from "@open-managed-agents/session-wakeup";
import {
  createHyperdrivePostgresSqlClient,
  SQL_CLIENT_BRAND,
  type SqlClient,
  type SqlRunResult,
  type SqlStatement,
} from "@open-managed-agents/sql-client";
import {
  CF_STATELESS_BRAIN_STEP_PATH,
  CF_STATELESS_HELD_TOOL_COMPLETE_PATH,
  CF_STATELESS_WAKEUPS_DRAIN_PATH,
  createCfSessionRuntimeBackend,
  createCfStatelessHttpHandler,
  createCfStatelessRuntimeHost,
  createLazyCfStatelessSqlClient,
  handleCfStatelessBrainQueueBatch,
  handleCfStatelessScheduled,
  isCfStatelessBrainQueueMessage,
  parseCfSessionBackendMode,
  resolveCfStatelessSqlDialect,
  type CfSessionRuntimeBackend,
  type CfStatelessRuntimeHost,
} from "../src/index";

function nodeSqliteClient(db: DatabaseSync): SqlClient {
  const bindStatement = (sqlText: string, bound: unknown[] = []): SqlStatement => ({
    bind: (...params: unknown[]) => bindStatement(sqlText, params),
    run: async <T = unknown>() => {
      const result = db.prepare(sqlText).run(...(bound as never[]));
      return {
        results: [] as T[],
        meta: {
          changes: Number(result.changes),
          last_row_id: result.lastInsertRowid !== undefined ? Number(result.lastInsertRowid) : undefined,
        },
        success: true,
      };
    },
    first: async <T = unknown>() => {
      const row = db.prepare(sqlText).get(...(bound as never[])) as T | undefined;
      return row ?? null;
    },
    all: async <T = unknown>() => {
      const rows = db.prepare(sqlText).all(...(bound as never[])) as T[];
      return {
        results: rows,
        meta: { changes: 0 },
      };
    },
  });

  return {
    [SQL_CLIENT_BRAND]: true,
    prepare: (sqlText: string) => bindStatement(sqlText),
    batch: async <T = unknown>(statements: SqlStatement[]) => {
      const out: SqlRunResult<T>[] = [];
      for (const stmt of statements) {
        out.push(await stmt.run<T>());
      }
      return out;
    },
    exec: async (sqlText: string) => {
      db.exec(sqlText);
    },
  };
}

function setupStatelessDb(): { db: DatabaseSync; sql: SqlClient } {
  const db = new DatabaseSync(":memory:");
  const sql = nodeSqliteClient(db);
  db.exec(`
    CREATE TABLE managed_sessions (
      id TEXT PRIMARY KEY,
      workspace_id TEXT NOT NULL,
      document TEXT NOT NULL DEFAULT '{}',
      revision INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'idle',
      updated_at INTEGER NOT NULL DEFAULT 0,
      archived_at INTEGER
    );
    CREATE TABLE managed_session_events (
      workspace_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      thread_id TEXT,
      id TEXT NOT NULL,
      type TEXT NOT NULL,
      document TEXT NOT NULL,
      processed_at INTEGER NOT NULL,
      event_seq INTEGER,
      PRIMARY KEY (workspace_id, session_id, id)
    );
  `);
  db.exec(sessionProjectionSchema);
  return { db, sql };
}

function fixtureSession(id = "sess_cf_1"): Session {
  return {
    id,
    agent: {
      id: "agent_cf",
      version: 1,
      name: "CF Agent",
      description: null,
      model: { id: "claude-sonnet-4-6" },
      multiagent: null,
      system: null,
      tools: [],
      mcpServers: [],
      skills: [],
      metadata: {},
    },
    environmentId: "env_cf",
    deploymentId: null,
    title: null,
    metadata: {},
    budget: null,
    outcomeEvaluations: [],
    resources: [],
    vaultIds: [],
    status: "running",
    stats: { activeSeconds: 0, durationSeconds: 0 },
    usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0 },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
  };
}

function fixtureEnvironment(): Environment {
  return {
    id: "env_cf",
    name: "Cloud CF",
    description: null,
    metadata: {},
    config: {
      type: "cloud",
      networking: { type: "unrestricted" },
      packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
    },
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    archivedAt: null,
  };
}

/** In-memory DO fake implementing the exact same 5-port runtime contract as SessionDO + WS. */
function makeDoBackendHarness(): {
  backend: CfSessionRuntimeBackend;
  emitStreamingTurn(input: { workspaceId: string; sessionId: string; messageId: string; text: string }): Promise<void>;
  getArchivedThreads(): string[];
  getStoppedSessions(): Array<{ sessionId: string; reason: string }>;
} {
  const archivedThreads: string[] = [];
  const stoppedSessions: Array<{ sessionId: string; reason: string }> = [];
  const listeners = new Set<(event: StreamSessionEvent) => void>();

  const doRuntime: CfSessionRuntimeBackend = {
    async sessionStarted() {},
    async sessionStopped(input) {
      stoppedSessions.push({ sessionId: input.sessionId, reason: input.reason });
      const term: SessionEventView = {
        id: `term_${input.sessionId}`,
        type: "session.status_terminated",
        processedAt: "2026-01-01T00:01:00.000Z",
      };
      for (const listener of listeners) listener(term);
    },
    async sessionEventsAccepted() {},
    async sessionThreadArchived(input) {
      archivedThreads.push(input.threadId);
    },
    subscribe(input): AsyncIterable<StreamSessionEvent> {
      const allowDelta = new Set(input.deltaEventTypes ?? []);
      return (async function* () {
        const queue: StreamSessionEvent[] = [];
        let wake: (() => void) | null = null;
        const onEvent = (ev: StreamSessionEvent) => {
          if ((ev.type === "event_start" || ev.type === "event_delta") && !allowDelta.has("agent.message")) {
            return;
          }
          queue.push(ev);
          wake?.();
          wake = null;
        };
        listeners.add(onEvent);
        try {
          for (;;) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
            const next = queue.shift()!;
            yield next;
            if (next.type === "session.status_terminated") return;
          }
        } finally {
          listeners.delete(onEvent);
        }
      })();
    },
  };

  return {
    backend: createCfSessionRuntimeBackend({ mode: "do", doRuntime }),
    async emitStreamingTurn({ messageId, text }) {
      const frames: StreamSessionEvent[] = [
        { type: "event_start", event: { id: messageId, type: "agent.message" } },
        { type: "event_delta", eventId: messageId, delta: { type: "content_delta", content: { type: "text", text } } },
        {
          id: messageId,
          type: "agent.message",
          content: [{ type: "text", text }],
          processedAt: "2026-01-01T00:00:05.000Z",
        },
      ];
      for (const frame of frames) {
        for (const listener of listeners) listener(frame);
      }
    },
    getArchivedThreads: () => archivedThreads,
    getStoppedSessions: () => stoppedSessions,
  };
}

describe("Cloudflare Dual Backend Conformance (do vs stateless)", () => {
  const modes = ["do", "stateless"] as const;

  for (const mode of modes) {
    it(`executes uniform 5-port lifecycle, events, deltas, and SSE termination (${mode})`, async () => {
      const session = fixtureSession(`sess_${mode}`);
      const environment = fixtureEnvironment();
      const workspaceId = "ws_dual";

      let backend: CfSessionRuntimeBackend;
      let emitTurn: () => Promise<void>;
      let assertCleanedUp: () => Promise<void>;
      const cleanupCallbacks: Array<() => void> = [];

      if (mode === "do") {
        const harness = makeDoBackendHarness();
        backend = harness.backend;
        emitTurn = () =>
          harness.emitStreamingTurn({
            workspaceId,
            sessionId: session.id,
            messageId: "msg_dual_1",
            text: "hello dual backend",
          });
        assertCleanedUp = async () => {
          expect(harness.getArchivedThreads()).toEqual(["sthr_sub_1"]);
          expect(harness.getStoppedSessions()).toEqual([{ sessionId: session.id, reason: "archived" }]);
        };
      } else {
        const canonical = setupStatelessDb();
        cleanupCallbacks.push(() => canonical.db.close());

        canonical.db
          .prepare("INSERT INTO managed_sessions (id, workspace_id, archived_at) VALUES (?, ?, NULL)")
          .run(session.id, workspaceId);

        const projectionStore = new SqlSessionProjectionStore(canonical.sql, { dialect: "sqlite" });
        const ephemeralDeltas = new SqlEphemeralDeltaStore(canonical.sql, "sqlite");
        const wokeReasons: string[] = [];

        const host: CfStatelessRuntimeHost = createCfStatelessRuntimeHost({
          ownerId: "cf-test-runner",
          sql: canonical.sql,
          dialect: "sqlite",
          projectionStore,
          ephemeralDeltas,
          executeStep: async (_proj, ctx) => {
            await ctx.emitDelta({ type: "message_start", messageId: "msg_dual_1", threadId: PRIMARY_SESSION_THREAD_ID });
            await ctx.emitDelta({ type: "message_delta", messageId: "msg_dual_1", threadId: PRIMARY_SESSION_THREAD_ID, delta: "hello " });
            await ctx.emitDelta({ type: "message_delta", messageId: "msg_dual_1", threadId: PRIMARY_SESSION_THREAD_ID, delta: "dual backend" });
            await ctx.emitDelta({ type: "message_end", messageId: "msg_dual_1", threadId: PRIMARY_SESSION_THREAD_ID, status: "completed" });

            const canonicalMsg: SessionEventView = {
              id: "msg_dual_1",
              type: "agent.message",
              content: [{ type: "text", text: "hello dual backend" }],
              processedAt: "2026-01-01T00:00:05.000Z",
            };
            await canonical.sql
              .prepare(
                `INSERT INTO managed_session_events
                  (workspace_id, session_id, thread_id, id, type, document, processed_at, event_seq)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .bind(
                workspaceId,
                session.id,
                null,
                canonicalMsg.id,
                canonicalMsg.type,
                encodeSessionEventDocument(canonicalMsg, { revision: 2, index: 0 }),
                Date.parse(canonicalMsg.processedAt),
                2,
              )
              .run();

            return { nextReadyKind: "none" };
          },
        });

        backend = createCfSessionRuntimeBackend({
          mode: "stateless",
          sql: canonical.sql,
          dialect: "sqlite",
          projectionStore,
          ephemeralDeltas,
          foldOnAccept: true,
          pollIntervalMs: 5,
          onWake: (hint) => {
            wokeReasons.push(`${hint.reason}:${hint.decision.type}`);
          },
          onSessionStopped: async () => {},
        });

        emitTurn = async () => {
          expect(wokeReasons).toEqual(["events_accepted:call_model"]);
          const res = await host.drainOnce();
          expect(res.claimed).toBe(1);
        };
        assertCleanedUp = async () => {
          const primary = await projectionStore.load({ workspaceId, sessionId: session.id });
          const sub = await projectionStore.load({ workspaceId, sessionId: session.id, threadId: "sthr_sub_1" });
          expect(primary?.thread.phase).toBe("terminated");
          expect(sub?.thread.phase).toBe("terminated");
        };
      }

      try {
        await backend.sessionStarted({
          workspaceId,
          sessionId: session.id,
          session,
          environment,
          initialEvents: [],
        });

        const received: StreamSessionEvent[] = [];
        const iter = backend
          .subscribe({
            workspaceId,
            sessionId: session.id,
            session,
            deltaEventTypes: ["agent.message"],
          })
          [Symbol.asyncIterator]();

        const consumer = (async () => {
          for (;;) {
            const next = await iter.next();
            if (next.done) break;
            received.push(next.value);
          }
        })();

        await new Promise((r) => setTimeout(r, 15));

        await backend.sessionEventsAccepted({
          workspaceId,
          sessionId: session.id,
          session,
          environment,
          events: [
            {
              id: "evt_user_1",
              type: "user.message",
              content: [{ type: "text", text: "hi" }],
              processedAt: "2026-01-01T00:00:01.000Z",
            },
          ],
        });

        await emitTurn();
        await new Promise((r) => setTimeout(r, 30));

        await backend.sessionThreadArchived({
          workspaceId,
          sessionId: session.id,
          threadId: "sthr_sub_1",
          session,
          thread: { id: "sthr_sub_1" } as never,
        });

        await backend.sessionStopped({
          workspaceId,
          sessionId: session.id,
          session,
          reason: "archived",
        });

        await consumer;

        expect(received.filter((e) => e.type !== "session.thread_status_terminated")).toEqual([
          { type: "event_start", event: { id: "msg_dual_1", type: "agent.message" } },
          {
            type: "event_delta",
            eventId: "msg_dual_1",
            delta: { type: "content_delta", content: { type: "text", text: "hello dual backend" } },
          },
          expect.objectContaining({ id: "msg_dual_1", type: "agent.message" }),
          expect.objectContaining({ type: "session.status_terminated" }),
        ]);
        if (mode === "stateless") {
          expect(received).toContainEqual(
            expect.objectContaining({
              type: "session.thread_status_terminated",
              sessionThreadId: "sthr_sub_1",
            }),
          );
        }

        await assertCleanedUp();
      } finally {
        for (const fn of cleanupCallbacks) fn();
      }
    });
  }
});

describe("Cloudflare Stateless Config, Planes, Wakeups, and Hyperdrive", () => {
  it("parses OMA_CF_SESSION_BACKEND and resolves SQL dialects strictly", () => {
    expect(parseCfSessionBackendMode(undefined)).toBe("do");
    expect(parseCfSessionBackendMode("")).toBe("do");
    expect(parseCfSessionBackendMode("DO")).toBe("do");
    expect(parseCfSessionBackendMode("stateless")).toBe("stateless");
    expect(() => parseCfSessionBackendMode("invalid")).toThrow(TypeError);

    expect(resolveCfStatelessSqlDialect({})).toBe("sqlite");
    expect(resolveCfStatelessSqlDialect({ HYPERDRIVE: { connectionString: "postgres://hd" } })).toBe("postgres");
    expect(resolveCfStatelessSqlDialect({ STATELESS_DATABASE_URL: "postgres://pg" })).toBe("postgres");

    expect(isCfStatelessBrainQueueMessage({ kind: "stateless_brain", sessionId: "s1" })).toBe(true);
    expect(isCfStatelessBrainQueueMessage({ kind: "host_brain", doNameKind: "scoped", workspaceId: "w", sessionId: "s", threadId: "t" })).toBe(false);
  });

  it("handles queue batches, scheduled cron maintenance (wakeups + claim reclaim + delta pruning), and HTTP planes", async () => {
    const { db, sql } = setupStatelessDb();
    try {
      let nowMs = 50_000;
      const projectionStore = new SqlSessionProjectionStore(sql, { dialect: "sqlite", nowMs: () => nowMs });
      const ephemeralDeltas = new SqlEphemeralDeltaStore(sql, "sqlite");
      await ephemeralDeltas.appendBatch({
        workspaceId: "ws_1",
        sessionId: "sess_old",
        frames: [{ type: "message_delta", messageId: "m_old", threadId: PRIMARY_SESSION_THREAD_ID, delta: "stale" }],
        createdAtMs: 1_000,
      });

      // Simulate an expired claim that scheduled() should reclaim.
      await projectionStore.applyEvents({ workspaceId: "ws_1", sessionId: "sess_claim" }, [
        { seq: 1, type: "user.message", processedAtMs: 10_000 },
      ]);
      const claimed = await projectionStore.claimReadyThreads({
        ownerId: "dead-worker",
        nowMs: 10_000,
        leaseTtlMs: 5_000,
      });
      expect(claimed.type).toBe("claimed");

      let stepCalls = 0;
      const host = createCfStatelessRuntimeHost({
        ownerId: "cf-plane-host",
        sql,
        dialect: "sqlite",
        projectionStore,
        ephemeralDeltas,
        nowMs: () => nowMs,
        executeStep: async (proj) => {
          stepCalls += 1;
          if (proj.openCalls.size > 0) {
            return { nextReadyKind: "none" };
          }
          return { nextReadyKind: "none" };
        },
      });

      const wakeApp = createSessionWakeups({
        sessions: {
          find: async ({ sessionId }) => ({
            type: "found",
            session: { id: sessionId, status: "idle" },
          }),
        },
        scheduler: host.wakeupScheduler,
        events: {
          wakeupScheduled: async () => {},
          wakeupFired: async () => {},
        },
        clock: { now: () => new Date(nowMs) },
        ids: { nextEventId: () => "evt_wk_1" },
      });

      await wakeApp.schedule({
        workspaceId: "ws_1",
        sessionId: "sess_wk",
        prompt: "resume!",
        delaySeconds: 1,
      });

      nowMs = 100_000;

      // 1. HTTP planes auth + routing
      const httpHandler = createCfStatelessHttpHandler({
        host,
        internalSecret: "top-secret-cf",
        wakeupApplication: wakeApp,
      });
      expect(
        await httpHandler.tryFetch(new Request("https://agent.invalid/health", { method: "POST" })),
      ).toBeNull();
      const unauth = await httpHandler.fetch(
        new Request(`https://agent.invalid${CF_STATELESS_BRAIN_STEP_PATH}`, { method: "POST" }),
      );
      expect(unauth.status).toBe(401);
      const wrongMethod = await httpHandler.fetch(
        new Request(`https://agent.invalid${CF_STATELESS_BRAIN_STEP_PATH}`, { method: "GET" }),
      );
      expect(wrongMethod.status).toBe(405);

      // 2. Scheduled maintenance: drains due wakeup + reclaims expired claim + prunes old delta!
      nowMs = 200_000;
      const scheduledResult = await handleCfStatelessScheduled({
        host,
        wakeupApplication: wakeApp,
        nowMs: () => nowMs,
        deltaRetentionMs: 60_000,
      });
      expect(scheduledResult).toEqual({
        wakeupsFired: 1,
        wakeupsRemaining: 0,
        reclaimedClaims: 1,
        prunedDeltas: 1,
      });
      expect(await ephemeralDeltas.latestSeq({ workspaceId: "ws_1", sessionId: "sess_old" })).toBe(0);

      // 3. Queue batch consumes the reclaimed claim + tests ack/retry
      const ack1 = vi.fn();
      const retry1 = vi.fn();
      const queueRes = await handleCfStatelessBrainQueueBatch(
        {
          messages: [
            { body: { kind: "stateless_brain", workspaceId: "ws_1", sessionId: "sess_claim" }, ack: ack1, retry: retry1 },
          ],
        },
        { host },
      );
      expect(queueRes).toEqual({ acked: 1, retried: 0, claimedTotal: 1 });
      expect(ack1).toHaveBeenCalledTimes(1);
      expect(retry1).not.toHaveBeenCalled();
      expect(stepCalls).toBe(1);

      // 4. Held tool resume via HTTP plane
      await projectionStore.applyEvents({ workspaceId: "ws_1", sessionId: "sess_held" }, [
        { seq: 1, type: "user.message", processedAtMs: 200_001 },
        { seq: 2, type: "session.status_running" },
        { seq: 3, id: "tu_h1", type: "agent.tool_use", name: "deploy", concurrency: "exclusive" },
        { seq: 4, type: "agent.tool_held", tool_use_id: "tu_h1", external_handle: "ext_9" },
      ]);
      const heldRes = await httpHandler.fetch(
        new Request(`https://agent.invalid${CF_STATELESS_HELD_TOOL_COMPLETE_PATH}`, {
          method: "POST",
          headers: {
            authorization: "Bearer top-secret-cf",
            "content-type": "application/json",
          },
          body: JSON.stringify({
            workspaceId: "ws_1",
            sessionId: "sess_held",
            toolUseId: "tu_h1",
            externalHandle: "ext_9",
            content: { ok: true },
          }),
        }),
      );
      expect(heldRes.status).toBe(200);
      expect(await heldRes.json()).toEqual({ ok: true, status: "resumed", resumed: true, appliedSeq: 5 });

      const drainWakeRes = await httpHandler.fetch(
        new Request(`https://agent.invalid${CF_STATELESS_WAKEUPS_DRAIN_PATH}`, {
          method: "POST",
          headers: { authorization: "Bearer top-secret-cf" },
        }),
      );
      expect(drainWakeRes.status).toBe(200);
    } finally {
      db.close();
    }
  });

  it("provides synchronous lazy SqlClient proxy in sqlite fallback mode and exposes Hyperdrive helper", async () => {
    const mockFallback = {
      [SQL_CLIENT_BRAND]: true as const,
      prepare: vi.fn(),
      batch: vi.fn(),
      exec: vi.fn(),
    };
    const lazySqlite = createLazyCfStatelessSqlClient({}, mockFallback);
    expect(lazySqlite.dialect).toBe("sqlite");
    expect(lazySqlite.sql).toBe(mockFallback);
    await lazySqlite.close();

    const lazyPg = createLazyCfStatelessSqlClient({
      HYPERDRIVE: { connectionString: "postgres://invalid-local:5432/oma" },
    });
    expect(lazyPg.dialect).toBe("postgres");
    expect(lazyPg.sql[SQL_CLIENT_BRAND]).toBe(true);
    await lazyPg.close();

    expect(typeof createHyperdrivePostgresSqlClient).toBe("function");
    expect(InMemoryEventProjectionStore).toBeDefined();
  });

  it("synchronizes single-DB canonical event_seq without synthetic seq collisions when foldOnAccept is false", async () => {
    const { db, sql } = setupStatelessDb();
    try {
      const workspaceId = "ws_canon";
      const session = fixtureSession("sess_canon_1");
      const environment = fixtureEnvironment();

      db.prepare(
        `INSERT INTO managed_sessions (id, workspace_id, document, revision, status, updated_at, archived_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL)`,
      ).run(
        session.id,
        workspaceId,
        JSON.stringify(session),
        1,
        session.status,
        Date.parse(session.updatedAt),
      );

      const projectionStore = new SqlSessionProjectionStore(sql, { dialect: "sqlite" });
      const eventPersistence = new SqlSessionEventPersistence(sql, {
        dialect: "sqlite",
        onEventsAppended: createSqlSessionProjectionEventSync(sql, { dialect: "sqlite", store: projectionStore }),
      });

      const wokeReasons: string[] = [];
      const backend = createCfSessionRuntimeBackend({
        mode: "stateless",
        sql,
        dialect: "sqlite",
        projectionStore,
        onWake: (hint) => {
          wokeReasons.push(`${hint.reason}:${hint.decision.type}`);
        },
        onSessionStopped: async () => {},
      });

      const host = createCfStatelessRuntimeHost({
        ownerId: "cf-canon-host",
        sql,
        dialect: "sqlite",
        projectionStore,
        executeStep: async () => {
          const msg: SessionEventView = {
            id: "evt_agent_3",
            type: "agent.message",
            content: [{ type: "text", text: "done" }],
            processedAt: "2026-01-01T00:00:05.000Z",
          };
          await sql
            .prepare(
              `INSERT INTO managed_session_events
                (workspace_id, session_id, thread_id, id, type, document, processed_at, event_seq)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              workspaceId,
              session.id,
              null,
              msg.id,
              msg.type,
              encodeSessionEventDocument(msg, { revision: 2, index: 0 }),
              Date.parse(msg.processedAt),
              3,
            )
            .run();
          await projectionStore.catchUpFromEventLog({ workspaceId, sessionId: session.id });
          return { nextReadyKind: "none" };
        },
      });

      await backend.sessionStarted({
        workspaceId,
        sessionId: session.id,
        session,
        environment,
        initialEvents: [
          {
            type: "system.message",
            content: [{ type: "text", text: "boot system" }],
          },
        ],
      });

      const appended = await eventPersistence.append({
        workspaceId,
        sessionId: session.id,
        expectedRevision: 1,
        events: [
          {
            id: "evt_user_2",
            type: "user.message",
            content: [{ type: "text", text: "hello" }],
            processedAt: "2026-01-01T00:00:02.000Z",
          },
        ],
        nextSession: {
          ...session,
          status: "running",
          updatedAt: "2026-01-01T00:00:02.000Z",
        },
      });
      expect(appended.type).toBe("appended");

      await backend.sessionEventsAccepted({
        workspaceId,
        sessionId: session.id,
        session,
        environment,
        events: [
          {
            id: "evt_user_2",
            type: "user.message",
            content: [{ type: "text", text: "hello" }],
            processedAt: "2026-01-01T00:00:02.000Z",
          },
        ],
      });
      expect(wokeReasons).toEqual(["events_accepted:call_model"]);

      const drainRes = await host.drainOnce();
      expect(drainRes).toMatchObject({ claimed: 1, failed: 0 });

      await backend.sessionStopped({
        workspaceId,
        sessionId: session.id,
        session,
        reason: "archived",
      });

      const seqRows = await sql
        .prepare(
          `SELECT id, event_seq FROM managed_session_events
           WHERE workspace_id = ? AND session_id = ?
           ORDER BY event_seq ASC`,
        )
        .bind(workspaceId, session.id)
        .all<{ id: string; event_seq: number }>();
      expect(seqRows.results).toEqual([
        { id: `bootstrap_${session.id}:0`, event_seq: 1 },
        { id: "evt_user_2", event_seq: 2 },
        { id: "evt_agent_3", event_seq: 3 },
        { id: `term_${session.id}`, event_seq: 4 },
      ]);

      const beforeRebuild = await projectionStore.load({ workspaceId, sessionId: session.id });
      const rebuilt = await projectionStore.rebuildFromEventLog({ workspaceId, sessionId: session.id });
      expect(beforeRebuild?.thread.appliedSeq).toBe(4);
      expect(beforeRebuild?.thread.phase).toBe("terminated");
      expect(rebuilt.thread.appliedSeq).toBe(beforeRebuild?.thread.appliedSeq);
      expect(rebuilt.thread.phase).toBe(beforeRebuild?.thread.phase);
      expect(rebuilt.thread.readyKind).toBe(beforeRebuild?.thread.readyKind);
      expect([...rebuilt.openCalls.entries()]).toEqual([...beforeRebuild!.openCalls.entries()]);
    } finally {
      db.close();
    }
  });

  it("retries queue messages when executeStep fails and tags has_more re-enqueues with kind=stateless_brain", async () => {
    const { db, sql } = setupStatelessDb();
    try {
      const projectionStore = new SqlSessionProjectionStore(sql, { dialect: "sqlite" });
      await projectionStore.applyEvents({ workspaceId: "ws_q", sessionId: "sess_q_fail" }, [
        { seq: 1, type: "user.message", processedAtMs: 1_000 },
      ]);

      const failingHost = createCfStatelessRuntimeHost({
        ownerId: "cf-fail-host",
        sql,
        dialect: "sqlite",
        projectionStore,
        executeStep: async () => {
          throw new Error("boom step failed");
        },
      });

      const ackFail = vi.fn();
      const retryFail = vi.fn();
      const onError = vi.fn();
      const failBatchRes = await handleCfStatelessBrainQueueBatch(
        {
          messages: [
            {
              body: { kind: "stateless_brain", workspaceId: "ws_q", sessionId: "sess_q_fail" },
              ack: ackFail,
              retry: retryFail,
            },
          ],
        },
        { host: failingHost, onError },
      );
      expect(failBatchRes).toEqual({ acked: 0, retried: 1, claimedTotal: 1 });
      expect(retryFail).toHaveBeenCalledTimes(1);
      expect(ackFail).not.toHaveBeenCalled();
      expect(onError).toHaveBeenCalledTimes(1);

      const sentQueueMessages: unknown[] = [];
      await projectionStore.applyEvents({ workspaceId: "ws_q", sessionId: "sess_q_more" }, [
        { seq: 1, type: "user.message", processedAtMs: 2_000 },
      ]);
      const moreHost = createCfStatelessRuntimeHost({
        ownerId: "cf-more-host",
        sql,
        dialect: "sqlite",
        projectionStore,
        maxSlots: 1,
        brainQueue: {
          send: async (msg) => {
            sentQueueMessages.push(msg);
          },
        },
        executeStep: async () => ({ nextReadyKind: "model" }),
      });

      const moreRes = await moreHost.drainOnce();
      expect(moreRes.claimed).toBeGreaterThanOrEqual(1);
      expect(sentQueueMessages).toEqual([{ kind: "stateless_brain", reason: "has_more" }]);
    } finally {
      db.close();
    }
  });

  it("retains and releases stream SQL leases cleanly via onRetainStream, streamSignal, and onStreamClose", async () => {
    const { db, sql } = setupStatelessDb();
    try {
      db.prepare("INSERT INTO managed_sessions (id, workspace_id, archived_at) VALUES (?, ?, NULL)").run(
        "sess_lease_sse",
        "ws_sse",
      );

      let retains = 0;
      let releases = 0;
      let closes = 0;
      const ac = new AbortController();

      const backend = createCfSessionRuntimeBackend({
        mode: "stateless",
        sql,
        dialect: "sqlite",
        pollIntervalMs: 250,
        streamSignal: ac.signal,
        onRetainStream: () => {
          retains += 1;
          return () => {
            releases += 1;
          };
        },
        onStreamClose: () => {
          closes += 1;
        },
      });

      const iterable = backend.subscribe({
        workspaceId: "ws_sse",
        sessionId: "sess_lease_sse",
        session: fixtureSession("sess_lease_sse"),
      });
      expect(retains).toBe(1);
      expect(releases).toBe(0);

      const iter = iterable[Symbol.asyncIterator]();
      const nextPromise = iter.next();
      await new Promise((r) => setTimeout(r, 10));
      ac.abort();
      const step = await nextPromise;
      expect(step.done).toBe(true);
      expect(releases).toBe(1);
      expect(closes).toBe(1);
    } finally {
      db.close();
    }
  });
});
