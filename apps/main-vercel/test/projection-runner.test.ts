import { describe, expect, it, vi } from "vitest";
import { createVercelControlPlaneHandler } from "../src/handler";
import {
  createVercelProjectionDrainer,
  type VercelProjectionStore,
} from "../src/projection-runner";

/** Minimal in-memory EventProjectionStorePort fake for serverless handler tests. */
function createInMemoryStore() {
  type State = NonNullable<Awaited<ReturnType<VercelProjectionStore["load"]>>>;
  type OpenCall = State["openCalls"] extends Map<string, infer V> ? V : never;
  const states = new Map<string, State>();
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
      const cur: State = states.get(key) ?? {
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
        openCalls: new Map<string, OpenCall>(),
      };
      for (const e of events) {
        if (e.seq <= cur.thread.appliedSeq) continue;
        cur.thread.appliedSeq = e.seq;
        if (e.type === "user.message") {
          cur.thread.phase = "running";
          cur.thread.readyKind = "model";
          cur.thread.readyAtMs = e.processedAtMs ?? 0;
        } else if (e.type === "agent.tool_use" && e.id) {
          cur.openCalls.set(e.id, {
            workspaceId: scope.workspaceId,
            sessionId: scope.sessionId,
            threadId,
            callId: e.id,
            callKind: "tool",
            lane: "worker",
            state: "queued",
            toolName: e.name ?? "job",
            toolUseSeq: e.seq,
            batchSeq: 1,
            concurrency: "exclusive",
          });
          cur.thread.openWorkerCount = cur.openCalls.size;
          cur.thread.phase = "parked_worker";
          cur.thread.readyKind = "none";
        } else if (e.type === "agent.tool_held" && e.tool_use_id) {
          const call = cur.openCalls.get(e.tool_use_id);
          if (call) {
            cur.openCalls.set(e.tool_use_id, {
              ...call,
              state: "held",
              externalHandle: e.external_handle,
            });
          }
          cur.thread.phase = "parked_worker";
          cur.thread.readyKind = "none";
        } else if (e.type === "agent.tool_result" && e.tool_use_id) {
          cur.openCalls.delete(e.tool_use_id);
          cur.thread.openWorkerCount = cur.openCalls.size;
          if (cur.openCalls.size === 0) {
            cur.thread.phase = "running";
            cur.thread.readyKind = "model";
            cur.thread.readyAtMs = e.processedAtMs ?? 0;
          }
        } else if (e.type === "session.status_idle") {
          cur.thread.phase = "idle";
          cur.thread.readyKind = "none";
          cur.thread.lastIdleStopReasonType = e.stop_reason?.type ?? "end_turn";
        }
      }
      states.set(key, cur);
      return cur;
    },
    async claimReadyThreads(input) {
      const claims: Array<{
        projection: State;
        fence: {
          workspaceId: string;
          sessionId: string;
          threadId: string;
          ownerId: string;
          attemptId: string;
          generation: number;
          leaseExpiresAtMs: number;
        };
      }> = [];
      for (const state of states.values()) {
        if (state.thread.readyKind === "none") continue;
        if (claims.length >= (input.limit ?? 1)) break;
        generation += 1;
        state.thread.readyKind = "none";
        claims.push({
          projection: state,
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
      return claims.length > 0 ? { type: "claimed", claims } : { type: "empty" };
    },
    async renewThreadClaim({ fence, nowMs, leaseTtlMs }) {
      return { type: "renewed", fence: { ...fence, leaseExpiresAtMs: nowMs + leaseTtlMs } };
    },
    async settleThreadClaim({ fence, nextReadyKind, nextReadyAtMs }) {
      const state = states.get(keyOf(fence));
      if (state && nextReadyKind !== undefined) {
        state.thread.readyKind = nextReadyKind;
        state.thread.readyAtMs = nextReadyAtMs ?? null;
      }
      return { type: "settled" };
    },
    async reclaimExpiredClaims() {
      return 0;
    },
    async clearSession(scope) {
      for (const key of [...states.keys()]) {
        if (key.startsWith(`${scope.workspaceId}:${scope.sessionId}:`)) {
          states.delete(key);
        }
      }
    },
  };
  return store;
}

describe("Vercel serverless ADR 0018 projection drainer & held-tool resume", () => {
  it("drains one bounded step on /poll, parks on agent.tool_held, and resumes via /api/openma/tools/held/complete", async () => {
    const store = createInMemoryStore();
    const scope = { workspaceId: "ws_v", sessionId: "sess_v", threadId: "sthr_primary" };
    await store.applyEvents(scope, [{ seq: 1, type: "user.message", processedAtMs: 1_000 }]);

    const appendedResults: Array<{ toolUseId: string; content: unknown; externalHandle?: string }> = [];
    const steps: number[] = [];

    const drainer = createVercelProjectionDrainer({
      ownerId: "vercel-fn-1",
      maxSlots: 2,
      projectionStore: store,
      appendHeldToolResult: async (input) => {
        appendedResults.push({
          toolUseId: input.toolUseId,
          content: input.content,
          externalHandle: input.externalHandle,
        });
        return { seq: 4 };
      },
      executeStep: async (projection) => {
        steps.push(projection.thread.appliedSeq);
        if (projection.thread.appliedSeq === 1) {
          // Serverless step 1: invoke long-running external job & park immediately.
          await store.applyEvents(scope, [
            { seq: 2, id: "tu_vercel_job", type: "agent.tool_use", name: "deploy_preview" },
            { seq: 3, type: "agent.tool_held", tool_use_id: "tu_vercel_job", external_handle: "wf_run_99" },
          ]);
          return { nextReadyKind: "none", nextReadyAtMs: null };
        }
        // Serverless step 2 (triggered via waitUntil after held tool callback): finish turn!
        await store.applyEvents(scope, [
          { seq: 5, type: "session.status_idle", stop_reason: { type: "end_turn" } },
        ]);
        return { nextReadyKind: "none", nextReadyAtMs: null };
      },
    });

    const scheduled: Promise<unknown>[] = [];
    const handler = createVercelControlPlaneHandler({
      loadApi: async () => ({ fetch: vi.fn() }),
      loadEnvironmentWorker: async () => ({
        drain: vi.fn(async () => undefined),
        handleWebhook: vi.fn(),
        run: vi.fn(),
      }),
      loadProjectionDrainer: async () => drainer,
      waitUntil: (promise) => scheduled.push(promise),
      cronSecret: "cron-secret",
      heldToolSecret: "held-secret",
    });

    // 1. Poll drains step 1 and returns bounded projection counts.
    const pollRes = await handler.fetch(new Request(
      "https://control.example.test/api/openma/environment/poll",
      { headers: { authorization: "Bearer cron-secret" } },
    ));
    expect(pollRes.status).toBe(200);
    expect(await pollRes.json()).toEqual({
      ok: true,
      projection: { claimed: 1, has_more: false },
    });
    expect((await store.load(scope))?.thread.phase).toBe("parked_worker");

    // 2. Wrong external_handle is rejected fail-closed with 409 Conflict.
    const mismatchRes = await handler.fetch(new Request(
      "https://control.example.test/api/openma/tools/held/complete",
      {
        method: "POST",
        headers: {
          authorization: "Bearer held-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          workspace_id: "ws_v",
          session_id: "sess_v",
          tool_use_id: "tu_vercel_job",
          external_handle: "wf_wrong_handle",
          content: "bad",
        }),
      },
    ));
    expect(mismatchRes.status).toBe(409);
    expect(appendedResults).toHaveLength(0);

    // 3. Valid callback resumes thread and schedules bounded waitUntil drain.
    const completeRes = await handler.fetch(new Request(
      "https://control.example.test/api/openma/tools/held/complete",
      {
        method: "POST",
        headers: {
          authorization: "Bearer held-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          workspace_id: "ws_v",
          session_id: "sess_v",
          tool_use_id: "tu_vercel_job",
          external_handle: "wf_run_99",
          content: { previewUrl: "https://preview.example.test" },
        }),
      },
    ));
    expect(completeRes.status).toBe(202);
    expect(await completeRes.json()).toEqual({ status: "resumed", applied_seq: 4 });
    expect(scheduled).toHaveLength(1);
    await Promise.all(scheduled);

    expect(steps).toEqual([1, 4]);
    expect(appendedResults).toEqual([
      {
        toolUseId: "tu_vercel_job",
        content: { previewUrl: "https://preview.example.test" },
        externalHandle: "wf_run_99",
      },
    ]);
    expect((await store.load(scope))?.thread.phase).toBe("idle");

    // 4. Duplicate webhook delivery is idempotent (200 already_closed, no duplicate step).
    const dupRes = await handler.fetch(new Request(
      "https://control.example.test/api/openma/tools/held/complete",
      {
        method: "POST",
        headers: {
          authorization: "Bearer held-secret",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          workspace_id: "ws_v",
          session_id: "sess_v",
          tool_use_id: "tu_vercel_job",
          external_handle: "wf_run_99",
          content: { previewUrl: "https://preview.example.test" },
        }),
      },
    ));
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toEqual({ status: "already_closed" });
    expect(steps).toEqual([1, 4]);
  });

  it("enforces POST, auth, and payload validation on /api/openma/tools/held/complete", async () => {
    const handler = createVercelControlPlaneHandler({
      loadApi: async () => ({ fetch: vi.fn() }),
      loadEnvironmentWorker: async () => ({
        drain: vi.fn(async () => undefined),
        handleWebhook: vi.fn(),
        run: vi.fn(),
      }),
      loadProjectionDrainer: async () => ({
        drainOnce: vi.fn(async () => ({ claimed: 0, failed: 0, hasMoreHint: false })),
        completeHeldTool: vi.fn(async () => ({ status: "already_closed" as const, resumed: false as const })),
      }),
      waitUntil: vi.fn(),
      cronSecret: "cron-secret",
    });

    const wrongMethod = await handler.fetch(new Request(
      "https://control.example.test/api/openma/tools/held/complete",
    ));
    expect(wrongMethod.status).toBe(405);

    const unauthorized = await handler.fetch(new Request(
      "https://control.example.test/api/openma/tools/held/complete",
      { method: "POST", body: "{}" },
    ));
    expect(unauthorized.status).toBe(401);

    const badBody = await handler.fetch(new Request(
      "https://control.example.test/api/openma/tools/held/complete",
      {
        method: "POST",
        headers: { authorization: "Bearer cron-secret", "content-type": "application/json" },
        body: JSON.stringify({ workspace_id: "ws_1" }),
      },
    ));
    expect(badBody.status).toBe(400);
  });
});
