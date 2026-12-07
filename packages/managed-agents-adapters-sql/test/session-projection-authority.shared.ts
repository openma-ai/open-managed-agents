import { describe, expect, it } from "vitest";
import type { SqlClient } from "@open-managed-agents/sql-client";
import {
  InMemoryEventProjectionStore,
  PRIMARY_SESSION_THREAD_ID,
  checkSessionProjectionInvariants,
  decideSessionStep,
  type SessionProjectionEvent,
} from "@open-managed-agents/session-runtime-contract/projection";
import {
  SqlSessionProjectionStore,
  type SqlSessionProjectionDialect,
} from "../src/session-projection-sql";

const DIFF_SEEDS = Math.max(1, Number.parseInt(process.env.OMA_FVDD_DIFF_SEEDS ?? "25", 10) || 25);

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

    it("INV-S1: prevents concurrent or stale applyEvents from regressing applied_seq or open calls", async () => {
      await withSql(async (sql) => {
        const store = new SqlSessionProjectionStore(sql, { dialect });
        const scope = { workspaceId: `ws_cas_${dialect}`, sessionId: "sess_cas_1" };

        const fullEvents: SessionProjectionEvent[] = [
          { seq: 1, type: "user.message", processedAtMs: 1000 },
          { seq: 2, type: "session.status_running" },
          { seq: 3, id: "tu_cas", type: "agent.tool_use", name: "bash", concurrency: "exclusive" },
        ];
        const staleEvents: SessionProjectionEvent[] = fullEvents.slice(0, 2);

        await Promise.all([
          store.applyEvents(scope, fullEvents),
          store.applyEvents(scope, staleEvents),
        ]);

        // Sequential stale replay also leaves state at seq=3 with open call preserved.
        const afterReplay = await store.applyEvents(scope, staleEvents);
        expect(afterReplay.thread.appliedSeq).toBe(3);
        expect(afterReplay.thread.phase).toBe("parked_worker");
        expect(afterReplay.openCalls.has("tu_cas")).toBe(true);
        expect(checkSessionProjectionInvariants(afterReplay)).toEqual([]);
      });
    });

    it("INV-S4: settleThreadClaim never resurrects readyKind on a terminated thread", async () => {
      await withSql(async (sql) => {
        const store = new SqlSessionProjectionStore(sql, { dialect });
        const scope = { workspaceId: `ws_term_${dialect}`, sessionId: "sess_term_1" };

        await store.applyEvents(scope, [{ seq: 1, type: "user.message", processedAtMs: 1000 }]);
        const claim = await store.claimReadyThreads({
          ownerId: "runner_term",
          nowMs: 1100,
          leaseTtlMs: 5000,
          workspaceId: scope.workspaceId,
          sessionId: scope.sessionId,
        });
        expect(claim.type).toBe("claimed");
        if (claim.type !== "claimed") return;

        // Session terminates while runner still holds its claim fence.
        await store.applyEvents(scope, [{ seq: 2, type: "session.status_terminated" }]);

        // Late settle asks to re-queue model work; SQL & memory store must keep it quiescent.
        const settled = await store.settleThreadClaim({
          fence: claim.claims[0]!.fence,
          nextReadyKind: "model",
          nextReadyAtMs: 9999,
        });
        expect(settled).toEqual({ type: "settled" });

        const loaded = await store.load(scope);
        expect(loaded).not.toBeNull();
        expect(loaded!.thread.phase).toBe("terminated");
        expect(loaded!.thread.readyKind).toBe("none");
        expect(loaded!.thread.readyAtMs).toBeNull();
        expect(checkSessionProjectionInvariants(loaded!)).toEqual([]);
      });
    });

    it("Slot 5 Differential Oracle: SqlSessionProjectionStore matches InMemoryEventProjectionStore across 25 seeded sequences", async () => {
      let seedState = 0x51a71e01;
      const nextRand = (max: number) => {
        seedState = (seedState + 0x6d2b79f5) | 0;
        let t = Math.imul(seedState ^ (seedState >>> 15), 1 | seedState);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * max);
      };

      await withSql(async (sql) => {
        for (let seed = 1; seed <= DIFF_SEEDS; seed++) {
          let clockMs = 10_000;
          const memStore = new InMemoryEventProjectionStore();
          const sqlStore = new SqlSessionProjectionStore(sql, { dialect, nowMs: () => clockMs });
          const scope = { workspaceId: `ws_oracle_${dialect}_${seed}`, sessionId: `sess_oracle_${seed}` };
          let seq = 0;

          for (let step = 0; step < 25; step++) {
            clockMs += 100 + nextRand(200);
            const op = nextRand(10);

            if (op <= 5) {
              seq += 1;
              const callId = `call_${nextRand(2) + 1}`;
              const candidates: SessionProjectionEvent[] = [
                { seq, type: "user.message", processedAtMs: clockMs },
                { seq, type: "session.status_running" },
                { seq, id: callId, type: "agent.tool_use", name: "bash", evaluated_permission: nextRand(2) === 0 ? "allow" : "ask" },
                { seq, id: callId, type: "agent.custom_tool_use", name: "deploy" },
                { seq, type: "user.tool_confirmation", tool_use_id: callId, result: nextRand(2) === 0 ? "allow" : "deny", processedAtMs: clockMs },
                { seq, type: "agent.tool_result", tool_use_id: callId, processedAtMs: clockMs },
                { seq, type: "user.custom_tool_result", custom_tool_use_id: callId, processedAtMs: clockMs },
                { seq, type: "user.interrupt" },
                { seq, type: "session.status_idle", stop_reason: { type: nextRand(2) === 0 ? "end_turn" : "requires_action" } },
                ...(step > 18 && nextRand(4) === 0 ? [{ seq, type: "session.status_terminated" }] : []),
              ];
              const ev = candidates[nextRand(candidates.length)]!;
              const [mState, sState] = await Promise.all([
                memStore.applyEvents(scope, [ev]),
                sqlStore.applyEvents(scope, [ev]),
              ]);
              expect(sState.thread, `seed=${seed} step=${step} apply`).toEqual(mState.thread);
              expect([...sState.openCalls.entries()], `seed=${seed} step=${step} calls`).toEqual([...mState.openCalls.entries()]);
              expect(decideSessionStep(sState)).toEqual(decideSessionStep(mState));
              expect(checkSessionProjectionInvariants(sState)).toEqual([]);
            } else if (op === 6 || op === 7) {
              const [mc, sc] = await Promise.all([
                memStore.claimReadyThreads({ ownerId: "oracle", nowMs: clockMs, leaseTtlMs: 500, limit: 1, workspaceId: scope.workspaceId, sessionId: scope.sessionId }),
                sqlStore.claimReadyThreads({ ownerId: "oracle", nowMs: clockMs, leaseTtlMs: 500, limit: 1, workspaceId: scope.workspaceId, sessionId: scope.sessionId }),
              ]);
              expect(sc.type).toBe(mc.type);
              if (sc.type === "claimed" && mc.type === "claimed") {
                expect(sc.claims[0]!.projection.thread).toEqual(mc.claims[0]!.projection.thread);
                const settleKind = nextRand(2) === 0 ? "none" : "model";
                const [ms, ss] = await Promise.all([
                  memStore.settleThreadClaim({ fence: mc.claims[0]!.fence, nextReadyKind: settleKind, nextReadyAtMs: clockMs }),
                  sqlStore.settleThreadClaim({ fence: sc.claims[0]!.fence, nextReadyKind: settleKind, nextReadyAtMs: clockMs }),
                ]);
                expect(ss).toEqual(ms);
              }
            } else if (op === 8) {
              await memStore.reclaimExpiredClaims({ nowMs: clockMs + 600, workspaceId: scope.workspaceId });
              await sqlStore.reclaimExpiredClaims({ nowMs: clockMs + 600, workspaceId: scope.workspaceId });
            }

            const [ml, sl] = await Promise.all([memStore.load(scope), sqlStore.load(scope)]);
            if (ml !== null || sl !== null) {
              expect(sl).not.toBeNull();
              expect(ml).not.toBeNull();
              expect(sl!.thread, `seed=${seed} step=${step} load`).toEqual(ml!.thread);
              expect([...sl!.openCalls.entries()]).toEqual([...ml!.openCalls.entries()]);
              expect(checkSessionProjectionInvariants(sl!)).toEqual([]);
            }
          }
        }
      });
    });

    it("anti-vacuity: checkSessionProjectionInvariants rejects corrupted terminated readyKind", () => {
      const corrupted = {
        thread: {
          workspaceId: "ws",
          sessionId: "sess",
          threadId: PRIMARY_SESSION_THREAD_ID,
          appliedSeq: 2,
          phase: "terminated" as const,
          lastCompactedSeq: 0,
          activeOutcomeId: null,
          activeOutcomeEventId: null,
          activeOutcomeSeq: null,
          activeOutcomeIteration: 0,
          openWorkerCount: 0,
          openClientCount: 0,
          openUnknownCount: 0,
          lastStatusType: "terminated" as const,
          lastStatusSeq: 2,
          lastIdleStopReasonType: null,
          turnCustomIds: [],
          unknownWarningToolIds: [],
          readyKind: "model" as const,
          readyAtMs: 123,
          interruptRequestedSeq: null,
          usage: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 },
        },
        openCalls: new Map(),
      };
      const violations = checkSessionProjectionInvariants(corrupted);
      expect(violations.some((v) => v.id === "INV-S4")).toBe(true);
    });
  });
}
