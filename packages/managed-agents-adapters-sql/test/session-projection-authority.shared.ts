import { describe, expect, it } from "vitest";
import type { SqlClient } from "@open-managed-agents/sql-client";
import {
  PRIMARY_SESSION_THREAD_ID,
  decideSessionStep,
  type SessionProjectionEvent,
} from "@open-managed-agents/session-runtime-contract/projection";
import {
  SqlSessionProjectionStore,
  type SqlSessionProjectionDialect,
} from "../src/session-projection-sql";

/**
 * Shared dialect conformance suite for `SqlSessionProjectionStore` (ADR 0018).
 * Runs identically against SQLite/D1, PostgreSQL, and MySQL.
 */
export function sessionProjectionSqlAuthorityConformance(
  dialect: SqlSessionProjectionDialect,
  withSql: (run: (sql: SqlClient) => Promise<void>) => Promise<void>,
): void {
  describe(`SqlSessionProjectionStore authority conformance (${dialect})`, () => {
    it("folds events monotonically, tracks open & held calls, and deletes closed calls", async () => {
      await withSql(async (sql) => {
        const store = new SqlSessionProjectionStore(sql, { dialect });
        const scope = { workspaceId: `ws_proj_${dialect}_1`, sessionId: "sess_1" };

        const events1: SessionProjectionEvent[] = [
          { seq: 1, type: "user.message", processedAtMs: 1000 },
          { seq: 2, type: "session.status_running" },
          { seq: 3, id: "tu_w1", type: "agent.tool_use", name: "bash", concurrency: "exclusive" },
          { seq: 4, id: "ct_1", type: "agent.custom_tool_use", name: "ask_user" },
          { seq: 5, type: "agent.tool_held", tool_use_id: "tu_w1", external_handle: "job_77" },
        ];
        const s1 = await store.applyEvents(scope, events1);
        expect(s1.thread.appliedSeq).toBe(5);
        expect(s1.thread.phase).toBe("parked_worker");
        expect(s1.openCalls.get("tu_w1")?.state).toBe("held");
        expect(s1.openCalls.get("tu_w1")?.externalHandle).toBe("job_77");
        expect(s1.openCalls.get("ct_1")?.lane).toBe("client");

        // Idempotent replay of seq <= 5 changes nothing.
        const s1Dup = await store.applyEvents(scope, events1);
        expect(s1Dup.thread.appliedSeq).toBe(5);
        expect(s1Dup.openCalls.size).toBe(2);

        // Indexed listOpenCalls matches state.
        const heldCalls = await store.listOpenCalls({
          workspaceId: scope.workspaceId,
          sessionId: scope.sessionId,
          state: "held",
        });
        expect(heldCalls.map((c) => c.callId)).toEqual(["tu_w1"]);

        // Complete held call + custom tool call -> deletes both rows, wakes model!
        const s2 = await store.applyEvents(scope, [
          { seq: 6, type: "agent.tool_result", tool_use_id: "tu_w1", processedAtMs: 2000 },
          { seq: 7, type: "user.custom_tool_result", custom_tool_use_id: "ct_1", processedAtMs: 2100 },
        ]);
        expect(s2.thread.appliedSeq).toBe(7);
        expect(s2.openCalls.size).toBe(0);
        expect(s2.thread.readyKind).toBe("model");
        expect(decideSessionStep(s2)).toEqual({
          type: "call_model",
          threadId: PRIMARY_SESSION_THREAD_ID,
          fromSeq: 0,
        });
        expect(await store.listOpenCalls({ workspaceId: scope.workspaceId, sessionId: scope.sessionId })).toEqual([]);
      });
    });

    it("enforces fenced claimReadyThreads, concurrent non-duplication, renewal, reclaim, and settle", async () => {
      await withSql(async (sql) => {
        const store = new SqlSessionProjectionStore(sql, { dialect });
        const ws = `ws_claim_${dialect}_${Date.now()}`;
        await store.applyEvents({ workspaceId: ws, sessionId: "sess_a" }, [
          { seq: 1, type: "user.message", processedAtMs: 1000 },
        ]);
        await store.applyEvents({ workspaceId: ws, sessionId: "sess_b" }, [
          { seq: 1, type: "user.message", processedAtMs: 1001 },
        ]);

        // Two concurrent runners racing for limit=1 must claim distinct sessions (zero double-claim!).
        const [r1, r2] = await Promise.all([
          store.claimReadyThreads({ ownerId: "runner_1", nowMs: 2000, leaseTtlMs: 5000, limit: 1, workspaceId: ws }),
          store.claimReadyThreads({ ownerId: "runner_2", nowMs: 2000, leaseTtlMs: 5000, limit: 1, workspaceId: ws }),
        ]);
        expect(r1.type).toBe("claimed");
        expect(r2.type).toBe("claimed");
        if (r1.type !== "claimed" || r2.type !== "claimed") throw new Error("expected claims");
        const id1 = r1.claims[0]!.fence.sessionId;
        const id2 = r2.claims[0]!.fence.sessionId;
        expect(id1).not.toBe(id2);

        // No 3rd ready thread remains while both leases are active.
        const r3 = await store.claimReadyThreads({ ownerId: "runner_3", nowMs: 3000, leaseTtlMs: 5000, limit: 2, workspaceId: ws });
        expect(r3.type).toBe("empty");

        // Renew fence 1 succeeds while active.
        const fence1 = r1.claims[0]!.fence;
        const renewed = await store.renewThreadClaim({ fence: fence1, nowMs: 4000, leaseTtlMs: 5000 });
        expect(renewed.type).toBe("renewed");

        // Reclaim after fence 2 expires (at 7000) releases ONLY fence 2 (fence 1 expires at 9000).
        const reclaimed = await store.reclaimExpiredClaims({ nowMs: 7500, workspaceId: ws });
        expect(reclaimed).toBe(1);

        // Runner 3 reclaims session 2 with strictly higher generation.
        const r3After = await store.claimReadyThreads({ ownerId: "runner_3", nowMs: 7600, leaseTtlMs: 5000, limit: 2, workspaceId: ws });
        expect(r3After.type).toBe("claimed");
        if (r3After.type !== "claimed") throw new Error("expected reclaim");
        expect(r3After.claims).toHaveLength(1);
        expect(r3After.claims[0]!.fence.sessionId).toBe(id2);
        expect(r3After.claims[0]!.fence.generation).toBeGreaterThan(r2.claims[0]!.fence.generation);

        // Stale runner 2 cannot renew or settle session 2.
        expect(await store.renewThreadClaim({ fence: r2.claims[0]!.fence, nowMs: 7700, leaseTtlMs: 5000 })).toEqual({
          type: "lost",
        });
        expect(await store.settleThreadClaim({ fence: r2.claims[0]!.fence, nextReadyKind: "none" })).toEqual({
          type: "lost",
        });

        // Live runners settle cleanly.
        expect(await store.settleThreadClaim({ fence: fence1, nextReadyKind: "none" })).toEqual({ type: "settled" });
        expect(await store.settleThreadClaim({ fence: r3After.claims[0]!.fence, nextReadyKind: "none" })).toEqual({
          type: "settled",
        });
      });
    });

    it("rebuilds projection state byte-identically from managed_session_events after truncating projections", async () => {
      await withSql(async (sql) => {
        const store = new SqlSessionProjectionStore(sql, { dialect });
        const ws = `ws_rebuild_${dialect}_${Date.now()}`;
        const sessionId = "sess_rebuild";

        const rawEvents: Array<{ id: string; type: string; seq: number; processedAt: number; doc: Record<string, unknown> }> = [
          { id: "evt_1", type: "user.message", seq: 1, processedAt: 1000, doc: { id: "evt_1", type: "user.message", content: [{ type: "text", text: "go" }] } },
          { id: "evt_2", type: "agent.thread_context_compacted", seq: 2, processedAt: 1100, doc: { id: "evt_2", type: "agent.thread_context_compacted" } },
          { id: "tu_1", type: "agent.tool_use", seq: 3, processedAt: 1200, doc: { id: "tu_1", type: "agent.tool_use", name: "bash" } },
          { id: "evt_4", type: "agent.tool_held", seq: 4, processedAt: 1300, doc: { id: "evt_4", type: "agent.tool_held", tool_use_id: "tu_1", external_handle: "ext_99" } },
        ];
        for (const ev of rawEvents) {
          await sql
            .prepare(
              `INSERT INTO managed_session_events (workspace_id, session_id, thread_id, id, type, document, processed_at, event_seq)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(ws, sessionId, null, ev.id, ev.type, JSON.stringify(ev.doc), ev.processedAt, ev.seq)
            .run();
        }

        const caughtUp = await store.catchUpFromEventLog({ workspaceId: ws, sessionId });
        expect(caughtUp.thread.appliedSeq).toBe(4);
        expect(caughtUp.thread.lastCompactedSeq).toBe(2);
        expect(caughtUp.thread.phase).toBe("parked_worker");
        expect(caughtUp.openCalls.get("tu_1")?.state).toBe("held");
        expect(caughtUp.openCalls.get("tu_1")?.externalHandle).toBe("ext_99");

        // Append one more event to managed_session_events and test incremental catchUpFromEventLog!
        await sql
          .prepare(
            `INSERT INTO managed_session_events (workspace_id, session_id, thread_id, id, type, document, processed_at, event_seq)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            ws,
            sessionId,
            null,
            "evt_5",
            "agent.tool_result",
            JSON.stringify({ id: "evt_5", type: "agent.tool_result", tool_use_id: "tu_1" }),
            1500,
            5,
          )
          .run();

        const incremental = await store.catchUpFromEventLog({ workspaceId: ws, sessionId });
        expect(incremental.thread.appliedSeq).toBe(5);
        expect(incremental.openCalls.size).toBe(0);
        expect(incremental.thread.readyKind).toBe("model");

        // Truncate and rebuild from scratch -> must match incremental byte-for-byte!
        const rebuilt = await store.rebuildFromEventLog({ workspaceId: ws, sessionId });
        expect(rebuilt.thread).toEqual(incremental.thread);
        expect([...rebuilt.openCalls.entries()]).toEqual([...incremental.openCalls.entries()]);
      });
    });
  });
}
