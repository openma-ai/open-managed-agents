import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { Effect, Exit } from "effect";
import type { SessionProjectionState } from "@open-managed-agents/session-runtime-contract/projection";
import { FanoutError } from "@open-managed-agents/session-runtime-contract/runtime-kernel";
import { createSessionWakeups } from "@open-managed-agents/session-wakeup";
import { SQL_CLIENT_BRAND, type SqlClient, type SqlRunResult, type SqlStatement } from "@open-managed-agents/sql-client";
import {
  composeVercelHandlers,
  createVercelApiHandler,
  createVercelBrainHandler,
  createVercelControlPlaneHandler,
  createVercelEnvironmentHandler,
  createVercelEphemeralFanout,
  createVercelRunnerHandler,
  createVercelRuntimeHost,
  createVercelToolHandler,
  ensureSessionWakeupSchema,
  MemorySessionWakeupStore,
  sessionWakeupSchemaSql,
  SqlSessionWakeupStore,
  VercelSessionWakeupScheduler,
  type VercelProjectionStore,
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

function createProjectionStoreFixture() {
  const states = new Map<string, SessionProjectionState>();
  let generation = 0;

  const keyOf = (s: { workspaceId: string; sessionId: string; threadId?: string }) =>
    `${s.workspaceId}:${s.sessionId}:${s.threadId ?? "sthr_primary"}`;

  const store: VercelProjectionStore = {
    async load(scope) {
      return states.get(keyOf(scope)) ?? null;
    },
    async applyEvents(scope, events) {
      const threadId = scope.threadId ?? "sthr_primary";
      const key = keyOf({ ...scope, threadId });
      const cur: SessionProjectionState = states.get(key) ?? {
        thread: {
          workspaceId: scope.workspaceId,
          sessionId: scope.sessionId,
          threadId,
          appliedSeq: 0,
          phase: "idle",
          lastCompactedSeq: 0,
          activeOutcomeId: null,
          activeOutcomeEventId: null,
          activeOutcomeSeq: null,
          activeOutcomeIteration: 0,
          openWorkerCount: 0,
          openClientCount: 0,
          openUnknownCount: 0,
          lastStatusType: null,
          lastStatusSeq: 0,
          lastIdleStopReasonType: null,
          turnCustomIds: [],
          unknownWarningToolIds: [],
          readyKind: "none",
          readyAtMs: null,
          interruptRequestedSeq: null,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        },
        openCalls: new Map(),
      };
      for (const event of events) {
        if (event.seq <= cur.thread.appliedSeq) continue;
        cur.thread.appliedSeq = event.seq;
        if (event.type === "user.message") {
          cur.thread.phase = "running";
          cur.thread.readyKind = "model";
          cur.thread.readyAtMs = event.processedAtMs ?? 0;
        } else if (event.type === "agent.tool_use" && event.id) {
          cur.openCalls.set(event.id, {
            workspaceId: scope.workspaceId,
            sessionId: scope.sessionId,
            threadId,
            callId: event.id,
            callKind: "tool",
            lane: "worker",
            state: "queued",
            toolName: event.name ?? "job",
            toolUseSeq: event.seq,
            batchSeq: 1,
            concurrency: "exclusive",
          });
          cur.thread.openWorkerCount = cur.openCalls.size;
          cur.thread.phase = "parked_worker";
          cur.thread.readyKind = "none";
        } else if (event.type === "agent.tool_held" && event.tool_use_id) {
          const call = cur.openCalls.get(event.tool_use_id);
          if (call) {
            cur.openCalls.set(event.tool_use_id, {
              ...call,
              state: "held",
              externalHandle: event.external_handle,
            });
          }
          cur.thread.phase = "parked_worker";
          cur.thread.readyKind = "none";
        } else if (event.type === "agent.tool_result" && event.tool_use_id) {
          cur.openCalls.delete(event.tool_use_id);
          cur.thread.openWorkerCount = cur.openCalls.size;
          if (cur.openCalls.size === 0) {
            cur.thread.phase = "running";
            cur.thread.readyKind = "model";
            cur.thread.readyAtMs = event.processedAtMs ?? 0;
          }
        } else if (event.type === "session.status_idle") {
          cur.thread.phase = "idle";
          cur.thread.readyKind = "none";
          cur.thread.lastIdleStopReasonType = event.stop_reason?.type ?? "end_turn";
        }
      }
      states.set(key, cur);
      return cur;
    },
    async claimReadyThreads(input) {
      const claims = [];
      for (const state of states.values()) {
        if (state.thread.readyKind === "none") continue;
        if (claims.length >= (input.limit ?? 1)) break;
        generation += 1;
        state.thread.readyKind = "none";
        claims.push({
          projection: { ...state, thread: { ...state.thread }, openCalls: new Map(state.openCalls) },
          fence: {
            workspaceId: state.thread.workspaceId,
            sessionId: state.thread.sessionId,
            threadId: state.thread.threadId,
            ownerId: input.ownerId,
            attemptId: `att_${generation}`,
            generation,
            leaseExpiresAtMs: input.nowMs + input.leaseTtlMs,
          },
        });
      }
      return { type: "claimed", claims };
    },
    async renewThreadClaim(input) {
      return {
        type: "renewed",
        fence: { ...input.fence, leaseExpiresAtMs: input.nowMs + input.leaseTtlMs },
      };
    },
    async settleThreadClaim(input) {
      const cur = states.get(keyOf(input.fence));
      if (!cur) return { type: "lost" };
      cur.thread.readyKind = input.nextReadyKind ?? "none";
      cur.thread.readyAtMs = input.nextReadyAtMs ?? null;
      return { type: "settled" };
    },
    async reclaimExpiredClaims() {
      return 0;
    },
    async clearSession() {
      return undefined;
    },
  };

  return { store, states };
}

describe("@open-managed-agents/platform-vercel", () => {
  it("coalesces deltas, flushes immediately on *_end boundary, and wraps delivery errors in FanoutError", async () => {
    const delivered: Array<{ workspaceId: string; sessionId: string; frames: readonly unknown[] }> = [];
    const fanout = createVercelEphemeralFanout({
      maxBufferedFrames: 32,
      deliver: async (batch) => {
        delivered.push(batch);
      },
    });

    await fanout.publish({
      workspaceId: "ws_1",
      sessionId: "sess_1",
      frames: [
        { type: "message_start", messageId: "m1", threadId: "sthr_primary" },
        { type: "message_delta", messageId: "m1", threadId: "sthr_primary", delta: "Hel" },
        { type: "message_delta", messageId: "m1", threadId: "sthr_primary", delta: "lo!" },
      ],
    });
    expect(delivered).toHaveLength(0);
    expect(fanout.bufferedCount()).toBe(3);

    await fanout.publish({
      workspaceId: "ws_1",
      sessionId: "sess_1",
      frames: [
        { type: "message_end", messageId: "m1", threadId: "sthr_primary", status: "completed" },
      ],
    });
    expect(fanout.bufferedCount()).toBe(0);
    expect(delivered).toEqual([
      {
        workspaceId: "ws_1",
        sessionId: "sess_1",
        frames: [
          { type: "message_start", messageId: "m1", threadId: "sthr_primary" },
          { type: "message_delta", messageId: "m1", threadId: "sthr_primary", delta: "Hello!" },
          { type: "message_end", messageId: "m1", threadId: "sthr_primary", status: "completed" },
        ],
      },
    ]);

    const failing = createVercelEphemeralFanout({
      deliver: async () => {
        throw new Error("boom");
      },
    });
    const exit = await Effect.runPromiseExit(
      failing.service.publishBatch({
        workspaceId: "ws_1",
        sessionId: "sess_1",
        frames: [{ type: "message_end", messageId: "m2", threadId: "sthr_primary", status: "completed" }],
      }),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit) && exit.cause._tag === "Fail") {
      expect(exit.cause.error).toBeInstanceOf(FanoutError);
    }
  });

  it("createVercelRuntimeHost executes steps, flushes trailing deltas, aborts on deadline, completes held tools, and schedules waitUntil", async () => {
    const { store } = createProjectionStoreFixture();
    await store.applyEvents({ workspaceId: "ws_1", sessionId: "sess_1" }, [
      { seq: 1, type: "user.message", processedAtMs: 100 },
    ]);
    await store.applyEvents({ workspaceId: "ws_1", sessionId: "sess_2" }, [
      { seq: 1, type: "user.message", processedAtMs: 100 },
    ]);

    const delivered: Array<{ sessionId: string; frames: unknown[] }> = [];
    const scheduled: Promise<unknown>[] = [];
    const onHasMore = vi.fn(async () => undefined);

    const host = createVercelRuntimeHost({
      ownerId: "vercel-fn",
      maxSlots: 1,
      projectionStore: store,
      waitUntil: (promise) => scheduled.push(promise),
      onHasMore,
      deliverDeltas: (batch) => {
        delivered.push({ sessionId: batch.sessionId, frames: [...batch.frames] });
      },
      executeStep: async (projection, ctx) => {
        await ctx.emitDelta({ type: "message_delta", messageId: "m1", threadId: "sthr_primary", delta: "A" });
        await ctx.emitDelta({ type: "message_delta", messageId: "m1", threadId: "sthr_primary", delta: "B" });
        await store.applyEvents(
          { workspaceId: projection.thread.workspaceId, sessionId: projection.thread.sessionId },
          [{ seq: 2, type: "session.status_idle", stop_reason: { type: "end_turn" } }],
        );
        return { nextReadyKind: "none", nextReadyAtMs: null };
      },
    });

    const pass = await host.drainOnce();
    expect(pass).toEqual({ claimed: 1, failed: 0, hasMoreHint: true });
    expect(delivered).toHaveLength(1);
    expect(delivered[0].frames).toEqual([
      { type: "message_delta", messageId: "m1", threadId: "sthr_primary", delta: "AB" },
    ]);
    expect(scheduled).toHaveLength(1);
    await Promise.all(scheduled);
    expect(onHasMore).toHaveBeenCalledWith({ claimed: 1, hasMoreHint: true });

    const metrics = await host.getMetrics();
    expect(metrics.claimedTotal).toBe(1);
    expect(metrics.completedTotal).toBe(1);

    await store.applyEvents({ workspaceId: "ws_1", sessionId: "sess_held" }, [
      { seq: 1, type: "agent.tool_use", id: "tool_1", name: "deploy" },
      { seq: 2, type: "agent.tool_held", tool_use_id: "tool_1", external_handle: "ext_1" },
    ]);
    expect(
      await host.completeHeldTool({
        workspaceId: "ws_1",
        sessionId: "sess_held",
        toolUseId: "tool_1",
        externalHandle: "wrong",
        content: "ok",
      }),
    ).toEqual({ status: "handle_mismatch", resumed: false });
    expect(
      await host.completeHeldTool({
        workspaceId: "ws_1",
        sessionId: "sess_held",
        toolUseId: "tool_1",
        externalHandle: "ext_1",
        content: "ok",
      }),
    ).toEqual({ status: "resumed", resumed: true, appliedSeq: 3 });

    let aborted = false;
    const timeoutScheduled: Promise<unknown>[] = [];
    const onTimeoutHasMore = vi.fn(async () => undefined);
    const timeoutHost = createVercelRuntimeHost({
      ownerId: "vercel-timeout",
      maxSlots: 1,
      invocationTimeoutMs: 25,
      readyKinds: ["model"],
      projectionStore: store,
      waitUntil: (p) => timeoutScheduled.push(p),
      onHasMore: onTimeoutHasMore,
      executeStep: async (_projection, ctx) => {
        await new Promise<void>((resolve) => {
          ctx.signal.addEventListener("abort", () => {
            aborted = true;
            resolve();
          }, { once: true });
        });
        return { nextReadyKind: "none", nextReadyAtMs: null };
      },
    });
    const timed = await timeoutHost.drainOnce();
    expect(timed).toEqual({ claimed: 1, failed: 0, hasMoreHint: true, timedOut: true });
    expect(aborted).toBe(true);
    await Promise.all(timeoutScheduled);
    expect(onTimeoutHasMore).toHaveBeenCalledWith({ claimed: 1, hasMoreHint: true });
  });

  it("supports MemorySessionWakeupStore and SqlSessionWakeupStore across SQLite/Postgres/MySQL DDL", async () => {
    let now = new Date("2026-12-06T00:00:00.000Z");
    const firedPrompts: string[] = [];
    let status: "idle" | "terminated" = "idle";

    const runSchedulerSuite = async (store: MemorySessionWakeupStore | SqlSessionWakeupStore) => {
      firedPrompts.length = 0;
      status = "idle";
      now = new Date("2026-12-06T00:00:00.000Z");
      let seq = 0;

      const scheduler = new VercelSessionWakeupScheduler({
        store,
        nowMs: () => now.getTime(),
        nextWakeupId: () => `wk_${++seq}`,
      });
      const app = createSessionWakeups({
        sessions: {
          find: async (scope) => ({ type: "found", session: { id: scope.sessionId, status } }),
        },
        scheduler,
        events: {
          wakeupScheduled: async () => undefined,
          wakeupFired: async ({ wakeup }) => {
            firedPrompts.push(wakeup.prompt);
          },
        },
        clock: { now: () => now },
        ids: { nextEventId: () => `ev_${++seq}` },
        maxPending: 2,
      });

      const oneShot = await app.schedule({
        workspaceId: "ws_1",
        sessionId: "sess_1",
        prompt: "ping once",
        delaySeconds: 10,
      });
      const cron = await app.schedule({
        workspaceId: "ws_1",
        sessionId: "sess_1",
        prompt: "every minute",
        cron: "* * * * *",
      });
      expect(oneShot.type).toBe("scheduled");
      expect(cron.type).toBe("scheduled");

      const capped = await app.schedule({
        workspaceId: "ws_1",
        sessionId: "sess_1",
        prompt: "over cap",
        delaySeconds: 30,
      });
      expect(capped).toEqual({ type: "capacity_reached", pending: 2, limit: 2 });

      now = new Date("2026-12-06T00:00:05.000Z");
      expect(await scheduler.drainDueWakeups({ application: app })).toEqual({ fired: 0, remaining: 0 });

      now = new Date("2026-12-06T00:00:15.000Z");
      expect(await scheduler.drainDueWakeups({ application: app })).toEqual({ fired: 1, remaining: 0 });
      expect(firedPrompts).toEqual(["ping once"]);
      const afterOneShot = await app.list({ workspaceId: "ws_1", sessionId: "sess_1" });
      expect(afterOneShot).toMatchObject({
        type: "listed",
        wakeups: [{ id: cron.type === "scheduled" ? cron.wakeup.id : "", kind: "cron" }],
      });

      now = new Date("2026-12-06T00:01:05.000Z");
      expect(await scheduler.drainDueWakeups({ application: app })).toEqual({ fired: 1, remaining: 0 });
      expect(firedPrompts).toEqual(["ping once", "every minute"]);

      status = "terminated";
      now = new Date("2026-12-06T00:02:05.000Z");
      expect(await scheduler.drainDueWakeups({ application: app })).toEqual({ fired: 0, remaining: 0 });
      expect(await scheduler.list({ workspaceId: "ws_1", sessionId: "sess_1" })).toEqual([]);
    };

    await runSchedulerSuite(new MemorySessionWakeupStore());

    const db = new DatabaseSync(":memory:");
    const sql = nodeSqliteClient(db);
    await runSchedulerSuite(new SqlSessionWakeupStore(sql, "sqlite"));
    db.close();

    const sqliteDdl = sessionWakeupSchemaSql("sqlite").join("\n");
    const pgDdl = sessionWakeupSchemaSql("postgres").join("\n");
    const mysqlDdl = sessionWakeupSchemaSql("mysql").join("\n");
    expect(sqliteDdl).toContain("CREATE INDEX IF NOT EXISTS");
    expect(pgDdl).toContain("BIGINT NOT NULL");
    expect(mysqlDdl).toContain("id VARCHAR(255) PRIMARY KEY");
    expect(mysqlDdl).not.toContain("CREATE INDEX IF NOT EXISTS");

    const calls: string[] = [];
    const mockMysql: SqlClient = {
      [SQL_CLIENT_BRAND]: true,
      prepare: (statement) => ({
        bind() { return this; },
        async run() {
          calls.push(statement);
          if (statement.startsWith("CREATE INDEX")) {
            throw Object.assign(new Error("Duplicate key name 'idx_session_scheduled_wakeups_scope'"), {
              errno: 1061,
              code: "ER_DUP_KEYNAME",
            });
          }
          return { meta: { changes: 0 } };
        },
        async first() { return null; },
        async all() { return { results: [] }; },
      }),
      batch: async <T = unknown>() => [] as SqlRunResult<T>[],
      exec: async () => undefined,
    };
    await ensureSessionWakeupSchema(mockMysql, "mysql");
    expect(calls).toHaveLength(3);
  });

  it("supports separated Runner-only, separated Control-Plane-only, and co-located deployments", async () => {
    // 1. Separated Runner-only function (no loadApi dependency at all)
    const runnerOnly = createVercelRunnerHandler({
      loadWakeupDrainer: async () => ({
        drainDueWakeups: async () => ({ fired: 1, remaining: 0 }),
      }),
      loadProjectionDrainer: async () => ({
        drainOnce: async () => ({ claimed: 2, failed: 0, hasMoreHint: true }),
        completeHeldTool: async () => ({ status: "resumed", resumed: true, appliedSeq: 9 }),
      }),
      waitUntil: vi.fn(),
      cronSecret: "cron_1",
    });

    const apiMissOnRunner = await runnerOnly.fetch(
      new Request("https://runner.example.test/v1/sessions"),
    );
    expect(apiMissOnRunner.status).toBe(404);

    const runnerPoll = await runnerOnly.fetch(
      new Request("https://runner.example.test/api/openma/environment/poll", {
        headers: { authorization: "Bearer cron_1" },
      }),
    );
    expect(runnerPoll.status).toBe(200);
    expect(await runnerPoll.json()).toEqual({
      ok: true,
      projection: { claimed: 2, has_more: true },
      wakeups: { fired: 1, remaining: 0 },
    });

    // 2. Separated Control-Plane-only function (forwards all routes straight to loadApi)
    const apiFetch = vi.fn(async (req: Request) =>
      Response.json({ path: new URL(req.url).pathname }));
    const controlPlaneOnly = createVercelControlPlaneHandler({
      loadApi: async () => ({ fetch: apiFetch }),
      waitUntil: vi.fn(),
    });

    const cpApi = await controlPlaneOnly.fetch(
      new Request("https://cp.example.test/v1/sessions"),
    );
    expect(await cpApi.json()).toEqual({ path: "/v1/sessions" });

    // Even poll path is forwarded untouched if runner is omitted on Control-Plane-only deploy
    const cpForwardPoll = await controlPlaneOnly.fetch(
      new Request("https://cp.example.test/api/openma/environment/poll"),
    );
    expect(await cpForwardPoll.json()).toEqual({ path: "/api/openma/environment/poll" });

    // 3. Co-located Control Plane + Runner function (worker -> wakeups -> projection order)
    const order: string[] = [];
    const scheduled: Promise<unknown>[] = [];
    const colocated = createVercelControlPlaneHandler({
      loadApi: async () => ({ fetch: apiFetch }),
      loadEnvironmentWorker: async () => ({
        drain: async () => {
          order.push("worker");
        },
        handleWebhook: () => ({ type: "triggered", eventId: "ev_1" }),
        run: vi.fn(),
      }),
      loadWakeupDrainer: async () => ({
        drainDueWakeups: async () => {
          order.push("wakeups");
          return { fired: 1, remaining: 0 };
        },
      }),
      loadProjectionDrainer: async () => ({
        drainOnce: async () => {
          order.push("projection");
          return { claimed: 1, failed: 0, hasMoreHint: false };
        },
        completeHeldTool: async () => ({ status: "resumed", resumed: true, appliedSeq: 7 }),
      }),
      waitUntil: (p) => scheduled.push(p),
      cronSecret: "cron_1",
    });

    const colocatedPoll = await colocated.fetch(
      new Request("https://both.example.test/api/openma/environment/poll", {
        headers: { authorization: "Bearer cron_1" },
      }),
    );
    expect(colocatedPoll.status).toBe(200);
    expect(await colocatedPoll.json()).toEqual({
      ok: true,
      projection: { claimed: 1, has_more: false },
      wakeups: { fired: 1, remaining: 0 },
    });
    expect(order).toEqual(["worker", "wakeups", "projection"]);

    const heldRes = await colocated.fetch(
      new Request("https://both.example.test/api/openma/tools/held/complete", {
        method: "POST",
        headers: {
          authorization: "Bearer cron_1",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          workspace_id: "ws_1",
          session_id: "sess_1",
          tool_use_id: "tool_1",
          content: "done",
        }),
      }),
    );
    expect(heldRes.status).toBe(202);
    expect(await heldRes.json()).toEqual({ status: "resumed", applied_seq: 7 });
    await Promise.all(scheduled);
  });

  it("supports independent per-plane handlers (Brain, Tool, Environment, API) and composeVercelHandlers", async () => {
    const waitUntilPromises: Promise<unknown>[] = [];
    const onEventAccepted = vi.fn(async () => undefined);
    const onBrainHasMore = vi.fn(async () => undefined);

    const brainPlane = createVercelBrainHandler({
      loadProjectionDrainer: async () => ({
        drainOnce: async () => ({ claimed: 1, failed: 0, hasMoreHint: true, timedOut: true }),
      }),
      waitUntil: (p) => waitUntilPromises.push(p),
      secret: "brain_secret",
      onHasMore: onBrainHasMore,
    });
    const toolPlane = createVercelToolHandler({
      loadToolDrainer: async () => ({
        drainTools: async () => ({ drained: 3, hasMoreHint: false }),
      }),
      loadProjectionDrainer: async () => ({
        drainOnce: async () => ({ claimed: 0, failed: 0, hasMoreHint: false }),
        completeHeldTool: async () => ({ status: "already_closed", resumed: false }),
      }),
      waitUntil: (p) => waitUntilPromises.push(p),
      cronSecret: "tool_secret",
    });
    const envPlane = createVercelEnvironmentHandler({
      loadEnvironmentWorker: async () => ({
        drain: async () => undefined,
        handleWebhook: () => ({ type: "triggered", eventId: "ev_env" }),
        run: vi.fn(),
      }),
      waitUntil: (p) => waitUntilPromises.push(p),
      cronSecret: "cron_secret",
    });
    const apiPlane = createVercelApiHandler({
      loadApi: async () => ({
        fetch: async (req) => Response.json({ ok: true, path: new URL(req.url).pathname }, { status: 201 }),
      }),
      waitUntil: (p) => waitUntilPromises.push(p),
      onEventAccepted,
    });

    const composed = composeVercelHandlers(envPlane, toolPlane, brainPlane, apiPlane);

    const brainRes = await composed.fetch(
      new Request("https://fn.example.test/api/openma/brain/step", {
        method: "POST",
        headers: { authorization: "Bearer brain_secret" },
      }),
    );
    expect(brainRes.status).toBe(200);
    expect(await brainRes.json()).toEqual({
      ok: true,
      claimed: 1,
      has_more: true,
      timed_out: true,
    });

    const toolDrainRes = await composed.fetch(
      new Request("https://fn.example.test/api/openma/tools/drain", {
        method: "POST",
        headers: { authorization: "Bearer tool_secret" },
      }),
    );
    expect(toolDrainRes.status).toBe(200);
    expect(await toolDrainRes.json()).toEqual({ ok: true, drained: 3, has_more: false });

    const webhookRes = await composed.fetch(
      new Request("https://fn.example.test/api/openma/environment/webhook", {
        method: "POST",
        body: "{}",
      }),
    );
    expect(webhookRes.status).toBe(202);
    expect(await webhookRes.json()).toEqual({ type: "triggered", event_id: "ev_env" });

    const postEventRes = await composed.fetch(
      new Request("https://fn.example.test/v1/sessions/sess_1/events", {
        method: "POST",
        body: "{}",
      }),
    );
    expect(postEventRes.status).toBe(201);
    await Promise.all(waitUntilPromises);
    expect(onBrainHasMore).toHaveBeenCalledTimes(1);
    expect(onEventAccepted).toHaveBeenCalledTimes(1);
  });
});
