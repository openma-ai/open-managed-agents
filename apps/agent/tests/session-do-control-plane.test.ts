import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ensureSchema as ensureEventLogSchema } from "@open-managed-agents/event-log/cf-do";
import { PRIMARY_SESSION_THREAD_ID } from "@open-managed-agents/session-runtime-contract/projection";
import { isSqlClient } from "@open-managed-agents/sql-client";
import type { SessionEvent } from "@open-managed-agents/shared";
import { SessionDO } from "../src/runtime/session-do";
import { SessionProjectionDoIndex } from "../src/runtime/session-projection-do";
import {
  createSessionDoStreamMethods,
  SessionDoProjectionCache,
} from "../src/runtime/session-do-control-plane";

describe("Cloudflare SessionDO Control Plane Helpers (ADR 0019)", () => {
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

  it("enforces execution fence validity and persists aborted partial messages on stream end", async () => {
    const broadcasted: SessionEvent[] = [];
    const abortedPartials: SessionEvent[] = [];
    let fenceValid = true;
    const chunks: string[] = [];

    const methods = createSessionDoStreamMethods(
      {
        isExecutionFenceCurrent: () => fenceValid,
        ensureStreams: () => ({
          start: async () => undefined,
          appendChunk: async (_id, delta) => {
            chunks.push(delta);
          },
          get: async () => ({ chunks }),
          finalize: async () => undefined,
        }),
        broadcastEvent: (event) => broadcasted.push(event),
        fanOutToHooks: () => undefined,
        hasBroadcastedMessage: () => false,
        markBroadcastedMessage: () => undefined,
        appendAbortedPartial: (event) => abortedPartials.push(event),
      },
      "sthr_child",
      { attemptId: "att_1", generation: 1, ownerId: "owner_1", leaseExpiresAtMs: Date.now() + 30_000 } as never,
    );

    await methods.broadcastStreamStart("msg_1");
    await methods.broadcastChunk("msg_1", "Hello ");
    await methods.broadcastChunk("msg_1", "world");
    await methods.broadcastStreamEnd("msg_1", "aborted");

    expect(abortedPartials).toHaveLength(1);
    expect(abortedPartials[0]).toMatchObject({
      type: "agent.message",
      id: "msg_1",
      session_thread_id: "sthr_child",
      content: [{ type: "text", text: "Hello world" }],
    });
    expect(broadcasted.map((e) => e.type)).toEqual([
      "agent.message_stream_start",
      "agent.message_chunk",
      "agent.message_chunk",
      "agent.message",
      "agent.message_stream_end",
    ]);

    // Stale execution fence must fail closed immediately.
    fenceValid = false;
    await expect(methods.broadcastChunk("msg_2", "stale")).rejects.toThrow(/fence is no longer valid/);
  });
});
