import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ensureSchema as ensureEventLogSchema } from "@open-managed-agents/event-log/cf-do";
import { PRIMARY_SESSION_THREAD_ID } from "@open-managed-agents/session-runtime-contract/projection";
import { isSqlClient } from "@open-managed-agents/sql-client";
import type { CfSessionWorkQueueMessage, Env } from "@open-managed-agents/shared";
import { SessionDO } from "../src/runtime/session-do";
import { SessionProjectionDoIndex } from "../src/runtime/session-projection-do";
import {
  applyTransientDeltaBatch,
  buildSessionStepQueueMessage,
  buildToolDrainQueueMessage,
  CF_DO_TRANSIENT_DELTAS_PATH,
  enqueueSessionWork,
  SessionDoProjectionCache,
} from "../src/runtime/session-do-control-plane";
import {
  createCfSessionWorkQueueConsumer,
  deduplicateQueueMessages,
} from "../src/runtime/cf-work-queue-consumer";

function fakeMessage<T>(body: T) {
  let acked = false;
  let retried = false;
  return {
    msg: {
      id: crypto.randomUUID(),
      timestamp: new Date(),
      attempts: 1,
      body,
      ack() {
        acked = true;
      },
      retry() {
        retried = true;
      },
    } as unknown as Message<T>,
    status: () => ({ acked, retried }),
  };
}

describe("Cloudflare 0-Hold SessionDO Control Plane & Stateless Queue Consumer (ADR 0019)", () => {
  it("caches hot projections over CfDoSqlClient and invalidates cleanly on event commit", async () => {
    const id = env.SESSION_DO.idFromName(`ctrl-cache-${crypto.randomUUID()}`);
    const stub = env.SESSION_DO.get(id);

    await runInDurableObject(stub, async (_instance: SessionDO, state) => {
      ensureEventLogSchema(state.storage.sql);
      const index = new SessionProjectionDoIndex(state.storage.sql, {
        workspaceId: "ws_cf",
        sessionId: "sess_cache_1",
      });
      index.ensureSchema();

      let now = 1_000;
      const cache = new SessionDoProjectionCache(index, {
        storage: state.storage,
        ttlMs: 5_000,
        nowMs: () => now,
      });

      expect(isSqlClient(cache.sqlClient())).toBe(true);

      const p1 = cache.get();
      const p2 = cache.get();
      expect(p1.thread.appliedSeq).toBe(0);
      expect(p2.thread.appliedSeq).toBe(0);
      expect(cache.stats()).toEqual({ hits: 1, misses: 1, size: 1 });

      state.storage.sql.exec(
        "INSERT INTO events (type, data, ts, processed_at, session_thread_id) VALUES (?, ?, ?, ?, ?)",
        "user.message",
        JSON.stringify({ id: "ev_1", type: "user.message", content: [{ type: "text", text: "hi" }] }),
        now,
        now,
        PRIMARY_SESSION_THREAD_ID,
      );
      cache.invalidate(PRIMARY_SESSION_THREAD_ID);

      const p3 = cache.get();
      expect(p3.thread.appliedSeq).toBe(1);
      expect(p3.thread.readyKind).toBe("model");
      expect(cache.stats()).toEqual({ hits: 1, misses: 2, size: 1 });

      // TTL expiry forces refresh even without explicit invalidate.
      now += 6_000;
      cache.get();
      expect(cache.stats()).toEqual({ hits: 1, misses: 3, size: 1 });
    });
  });

  it("ingests coalesced transient deltas via POST /__internal/transient-deltas on real SessionDO with zero cold-start overhead", async () => {
    const id = env.SESSION_DO.idFromName(`transient-deltas-${crypto.randomUUID()}`);
    const stub = env.SESSION_DO.get(id);

    const deltaRes = await stub.fetch(`http://internal${CF_DO_TRANSIENT_DELTAS_PATH}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        frames: [
          { type: "message_start", messageId: "msg_1", threadId: PRIMARY_SESSION_THREAD_ID },
          { type: "message_delta", messageId: "msg_1", threadId: PRIMARY_SESSION_THREAD_ID, delta: "Hello world!" },
          { type: "message_end", messageId: "msg_1", threadId: PRIMARY_SESSION_THREAD_ID, status: "completed" },
        ],
      }),
    });
    expect(deltaRes.status).toBe(200);
    expect(await deltaRes.json()).toEqual({ applied: 3 });

    // Verify applyTransientDeltaBatch routes all 9 frame kinds accurately.
    const calls: string[] = [];
    const applied = await applyTransientDeltaBatch(
      [
        { type: "thinking_start", thinkingId: "th_1", threadId: "t1" },
        { type: "thinking_delta", thinkingId: "th_1", threadId: "t1", delta: "plan" },
        { type: "thinking_end", thinkingId: "th_1", threadId: "t1", status: "completed" },
        { type: "tool_input_start", toolUseId: "tu_1", toolName: "bash", threadId: "t1" },
        { type: "tool_input_delta", toolUseId: "tu_1", threadId: "t1", delta: '{"cmd":"ls"}' },
        { type: "tool_input_end", toolUseId: "tu_1", threadId: "t1", status: "completed" },
      ],
      (threadId) => ({
        broadcastStreamStart: async (m) => { calls.push(`${threadId}:ms:${m}`); },
        broadcastChunk: async (m, d) => { calls.push(`${threadId}:md:${m}:${d}`); },
        broadcastStreamEnd: async (m, s) => { calls.push(`${threadId}:me:${m}:${s}`); },
        broadcastThinkingStart: async (t) => { calls.push(`${threadId}:ts:${t}`); },
        broadcastThinkingChunk: async (t, d) => { calls.push(`${threadId}:td:${t}:${d}`); },
        broadcastThinkingEnd: async (t, s) => { calls.push(`${threadId}:te:${t}:${s}`); },
        broadcastToolInputStart: async (u, n) => { calls.push(`${threadId}:us:${u}:${n}`); },
        broadcastToolInputChunk: async (u, d) => { calls.push(`${threadId}:ud:${u}:${d}`); },
        broadcastToolInputEnd: async (u, s) => { calls.push(`${threadId}:ue:${u}:${s}`); },
      }),
    );
    expect(applied).toBe(6);
    expect(calls).toEqual([
      "t1:ts:th_1",
      "t1:td:th_1:plan",
      "t1:te:th_1:completed",
      "t1:us:tu_1:bash",
      't1:ud:tu_1:{"cmd":"ls"}',
      "t1:ue:tu_1:completed",
    ]);
  });

  it("enqueues 0-hold session_step and tool_drain messages onto SESSION_WORK_QUEUE", async () => {
    const sent: CfSessionWorkQueueMessage[] = [];
    const fakeQueue = {
      send: async (msg: CfSessionWorkQueueMessage) => {
        sent.push(msg);
      },
    } as unknown as Queue<CfSessionWorkQueueMessage>;

    expect(
      await enqueueSessionWork(
        undefined,
        buildSessionStepQueueMessage({ workspaceId: "ws_1", sessionId: "s_1" }),
      ),
    ).toBe(false);

    expect(
      await enqueueSessionWork(
        fakeQueue,
        buildSessionStepQueueMessage({ workspaceId: "ws_1", sessionId: "s_1", appliedSeq: 4 }),
      ),
    ).toBe(true);
    expect(
      await enqueueSessionWork(
        fakeQueue,
        buildToolDrainQueueMessage({ workspaceId: "ws_1", sessionId: "s_1" }),
      ),
    ).toBe(true);

    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({
      kind: "session_step",
      workspaceId: "ws_1",
      sessionId: "s_1",
      threadId: PRIMARY_SESSION_THREAD_ID,
      readyKind: "model",
      dedupeKey: "step:ws_1:s_1:sthr_primary:model:4",
    });
    expect(sent[1]).toMatchObject({
      kind: "tool_drain",
      workspaceId: "ws_1",
      sessionId: "s_1",
      dedupeKey: "tool:ws_1:s_1",
    });
  });

  it("deduplicates batch messages, coalesces 10 token chunks into 1 DO RPC, and retries failures", async () => {
    const stepMsg = buildSessionStepQueueMessage({
      workspaceId: "ws_1",
      sessionId: "sess_q_1",
      appliedSeq: 7,
    });
    const toolMsg = buildToolDrainQueueMessage({
      workspaceId: "ws_1",
      sessionId: "sess_q_2",
    });

    const m1 = fakeMessage(stepMsg);
    const m1Dup = fakeMessage(stepMsg);
    const m2 = fakeMessage(toolMsg);

    const { unique, duplicates } = deduplicateQueueMessages([m1.msg, m1Dup.msg, m2.msg]);
    expect(unique).toHaveLength(2);
    expect(duplicates).toHaveLength(1);

    const doRpcPayloads: Array<{ path: string; body: unknown }> = [];
    const fakeDoStub = {
      fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        doRpcPayloads.push({
          path: url.pathname,
          body: init?.body ? JSON.parse(String(init.body)) : null,
        });
        return new Response(JSON.stringify({ applied: 1 }), { status: 200 });
      },
    };

    const consumer = createCfSessionWorkQueueConsumer({
      fanoutFlushIntervalMs: 5_000,
      resolveSessionDo: () => fakeDoStub,
      runStatelessBrainStep: async ({ fanout }) => {
        // Emit 10 rapid token deltas -> must coalesce into ONE SessionDO RPC!
        const { Effect } = await import("effect");
        await Effect.runPromise(
          Effect.gen(function* () {
            yield* fanout.emit({ type: "message_start", messageId: "m1", threadId: PRIMARY_SESSION_THREAD_ID });
            for (const ch of ["A", "B", "C", "D", "E", "F", "G", "H", "I", "J"]) {
              yield* fanout.emit({ type: "message_delta", messageId: "m1", threadId: PRIMARY_SESSION_THREAD_ID, delta: ch });
            }
            yield* fanout.emit({ type: "message_end", messageId: "m1", threadId: PRIMARY_SESSION_THREAD_ID, status: "completed" });
          }),
        );
      },
      runStatelessToolDrain: async () => {
        throw new Error("transient_d1_error");
      },
    });

    const summary = await consumer.handleBatch(
      { messages: [m1.msg, m1Dup.msg, m2.msg] },
      env as unknown as Env,
    );

    expect(summary).toEqual({
      received: 3,
      deduplicated: 1,
      succeeded: 1,
      retried: 1,
    });
    expect(m1.status()).toEqual({ acked: true, retried: false });
    expect(m1Dup.status()).toEqual({ acked: true, retried: false });
    expect(m2.status()).toEqual({ acked: false, retried: true });

    // All 12 frames (start + 10 deltas + end) coalesced into a SINGLE 3-frame DO RPC!
    expect(doRpcPayloads).toHaveLength(1);
    expect(doRpcPayloads[0]).toEqual({
      path: CF_DO_TRANSIENT_DELTAS_PATH,
      body: {
        frames: [
          { type: "message_start", messageId: "m1", threadId: PRIMARY_SESSION_THREAD_ID },
          { type: "message_delta", messageId: "m1", threadId: PRIMARY_SESSION_THREAD_ID, delta: "ABCDEFGHIJ" },
          { type: "message_end", messageId: "m1", threadId: PRIMARY_SESSION_THREAD_ID, status: "completed" },
        ],
      },
    });
  });
});
