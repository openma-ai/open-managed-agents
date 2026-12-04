import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { PRIMARY_SESSION_THREAD_ID } from "@open-managed-agents/session-runtime-contract/projection";
import { isSqlClient } from "@open-managed-agents/sql-client";
import type { SessionEvent } from "@open-managed-agents/shared";
import {
  allocateTenantShardStub,
  DEFAULT_TENANT_SUBSHARDS,
  formatTenantShardKey,
  listTenantShardKeys,
  parseTenantSubShards,
  resolveTenantDirectoryStub,
  resolveTenantShardKey,
  resolveTenantShardStub,
  TenantHotCache,
  TenantShardDO,
} from "../src/runtime/tenant-shard-do";

function tenantShardNamespace(): DurableObjectNamespace {
  const ns = (env as unknown as { TENANT_SHARD_DO?: DurableObjectNamespace }).TENANT_SHARD_DO;
  if (!ns) throw new Error("TENANT_SHARD_DO binding missing in wrangler.test.jsonc");
  return ns;
}

describe("TenantShardDO — tenant-scoped multi-session control plane & runtime shard (ADR 0019)", () => {
  it("enforces single-tenant shard pools (default 4 shards/tenant) and preserves pinnedShardKey across pool expansion", () => {
    expect(DEFAULT_TENANT_SUBSHARDS).toBe(4);
    expect(parseTenantSubShards(undefined)).toBe(4);
    expect(parseTenantSubShards("0")).toBe(4);
    expect(parseTenantSubShards("1")).toBe(1);
    expect(parseTenantSubShards("8")).toBe(8);
    expect(parseTenantSubShards("999")).toBe(64);

    // Every shard key is strictly single-tenant (`${workspaceId}#<shard>`), default 4 shards/tenant.
    expect(listTenantShardKeys("ws_alpha")).toEqual([
      "ws_alpha#0",
      "ws_alpha#1",
      "ws_alpha#2",
      "ws_alpha#3",
    ]);
    const k1 = resolveTenantShardKey("ws_alpha", "sess_a");
    const k1Again = resolveTenantShardKey("ws_alpha", "sess_a");
    expect(k1).toBe(k1Again);
    expect(k1).toMatch(/^ws_alpha#[0-3]$/);
    expect(resolveTenantShardKey("ws_beta", "sess_a")).toMatch(/^ws_beta#[0-3]$/);

    // Scaling a tenant from 4 -> 16 shards never moves an existing session when pinnedShardKey is supplied.
    const birthShard = formatTenantShardKey("ws_alpha", 2);
    expect(resolveTenantShardKey("ws_alpha", "sess_a", 16, birthShard)).toBe("ws_alpha#2");

    // Cross-tenant pinnedShardKey injection fails closed immediately.
    expect(() => resolveTenantShardKey("ws_alpha", "sess_a", 4, "ws_beta#0")).toThrow(
      /does not belong to tenant/,
    );
  });

  it("enforces bounded byte-budget LRU eviction and rejects single oversized entries", () => {
    let now = 1_000;
    const cache = new TenantHotCache({ maxBytes: 2_000, nowMs: () => now });
    const dummyProj = (sessionId: string) =>
      ({
        thread: {
          workspaceId: "ws_1",
          sessionId,
          threadId: PRIMARY_SESSION_THREAD_ID,
          appliedSeq: 1,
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
          usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0 },
          claim: null,
          updatedAtMs: now,
        },
        openCalls: [],
      }) as const;

    expect(cache.set({ sessionId: "s1", projection: dummyProj("s1") as never, bytes: 900 })).toBe(true);
    expect(cache.set({ sessionId: "s2", projection: dummyProj("s2") as never, bytes: 900 })).toBe(true);
    // Touch s1 so s2 becomes LRU.
    expect(cache.get("s1")).toBeDefined();
    // Adding s3 forces eviction of s2.
    expect(cache.set({ sessionId: "s3", projection: dummyProj("s3") as never, bytes: 900 })).toBe(true);
    expect(cache.get("s2")).toBeUndefined();
    expect(cache.get("s1")).toBeDefined();
    expect(cache.get("s3")).toBeDefined();
    expect(cache.stats().usedBytes).toBe(1_800);

    // Oversized single entry (> maxBytes) is refused rather than blowing the budget.
    expect(cache.set({ sessionId: "s_huge", projection: dummyProj("s_huge") as never, bytes: 5_000 })).toBe(false);
    expect(cache.stats().usedBytes).toBe(1_800);
  });

  it("multiplexes multiple sessions inside one tenant DO with strict tenant isolation and rebuildability", async () => {
    const workspaceId = `ws_tenant_${crypto.randomUUID()}`;
    const { shardKey, stub } = resolveTenantShardStub(tenantShardNamespace(), { workspaceId });
    expect(shardKey).toBe(`${workspaceId}#0`);

    // Initialize two distinct sessions inside the SAME TenantShardDO.
    const initA = await stub.fetch("http://internal/sessions/sess_a/init", {
      method: "POST",
      headers: { "content-type": "application/json", "x-oma-workspace-id": workspaceId },
      body: JSON.stringify({ agent_id: "ag_1", environment_id: "env_1", title: "Session A" }),
    });
    expect(initA.status).toBe(200);

    const initB = await stub.fetch("http://internal/sessions/sess_b/init", {
      method: "POST",
      headers: { "content-type": "application/json", "x-oma-workspace-id": workspaceId },
      body: JSON.stringify({ agent_id: "ag_2", environment_id: "env_1", title: "Session B" }),
    });
    expect(initB.status).toBe(200);

    // Cross-tenant access to this DO fails closed with 403.
    const crossTenant = await stub.fetch("http://internal/sessions/sess_x/init", {
      method: "POST",
      headers: { "content-type": "application/json", "x-oma-workspace-id": "ws_intruder" },
      body: JSON.stringify({ title: "Intruder" }),
    });
    expect(crossTenant.status).toBe(403);

    // Commit events independently on sess_a and sess_b (including duplicate event id dedupe).
    const postA = await stub.fetch("http://internal/sessions/sess_a/events", {
      method: "POST",
      headers: { "content-type": "application/json", "x-oma-workspace-id": workspaceId },
      body: JSON.stringify({
        events: [
          { id: "ev_a1", type: "user.message", content: [{ type: "text", text: "Hello A" }] },
          { id: "ev_a1", type: "user.message", content: [{ type: "text", text: "Hello A dup" }] },
        ],
      }),
    });
    expect(postA.status).toBe(200);
    const postABody = (await postA.json()) as {
      committed: Array<{ seq: number; id: string }>;
      projection: { thread: { appliedSeq: number; readyKind: string } };
    };
    expect(postABody.committed.map((c) => c.seq)).toEqual([1, 1]);
    expect(postABody.projection.thread.appliedSeq).toBe(1);
    expect(postABody.projection.thread.readyKind).toBe("model");

    const postB = await stub.fetch("http://internal/sessions/sess_b/events", {
      method: "POST",
      headers: { "content-type": "application/json", "x-oma-workspace-id": workspaceId },
      body: JSON.stringify({
        events: [
          { id: "ev_b1", type: "user.message", content: [{ type: "text", text: "Hello B" }] },
        ],
      }),
    });
    expect(postB.status).toBe(200);

    // Listing sessions returns both tenant sessions with independent seqs.
    const listRes = await stub.fetch("http://internal/sessions", {
      headers: { "x-oma-workspace-id": workspaceId },
    });
    expect(listRes.status).toBe(200);
    const listed = (await listRes.json()) as { sessions: Array<{ sessionId: string; lastEventSeq: number }> };
    expect(listed.sessions.map((s) => `${s.sessionId}:${s.lastEventSeq}`).sort()).toEqual([
      "sess_a:1",
      "sess_b:1",
    ]);

    // Verify unified CfDoSqlClient and Rebuildability Invariant inside the real DO.
    await runInDurableObject(stub, async (instance: TenantShardDO) => {
      expect(isSqlClient(instance.sqlClient())).toBe(true);
      await instance.projections().clearSession({ workspaceId, sessionId: "sess_a" });
      const rebuilt = await instance.projections().rebuildFromEventLog({
        workspaceId,
        sessionId: "sess_a",
      });
      expect(rebuilt.thread.appliedSeq).toBe(1);
      expect(rebuilt.thread.readyKind).toBe("model");
      // sess_b projection remained completely intact.
      const projB = await instance.getProjection(workspaceId, "sess_b");
      expect(projB.thread.appliedSeq).toBe(1);
    });
  });

  it("isolates Hibernatable WebSockets per session via native session:<id> tags with zero cross-session bleed", async () => {
    const workspaceId = `ws_ws_${crypto.randomUUID()}`;
    const { stub } = resolveTenantShardStub(tenantShardNamespace(), { workspaceId });

    // Open WebSocket for sess_a (with chunks) and sess_b (spec-only) on the SAME TenantShardDO.
    const resA = await stub.fetch("http://internal/sessions/sess_a/ws?include=chunks", {
      headers: { Upgrade: "websocket", "x-oma-workspace-id": workspaceId },
    });
    expect(resA.status).toBe(101);
    const wsA = resA.webSocket!;
    wsA.accept();

    const resB = await stub.fetch("http://internal/sessions/sess_b/ws", {
      headers: { Upgrade: "websocket", "x-oma-workspace-id": workspaceId },
    });
    expect(resB.status).toBe(101);
    const wsB = resB.webSocket!;
    wsB.accept();

    const recvA: Array<{ type: string; id?: string; delta?: string }> = [];
    const recvB: Array<{ type: string; id?: string; delta?: string }> = [];
    wsA.addEventListener("message", (evt) => {
      recvA.push(JSON.parse(String(evt.data)));
    });
    wsB.addEventListener("message", (evt) => {
      recvB.push(JSON.parse(String(evt.data)));
    });

    await runInDurableObject(stub, async (instance: TenantShardDO) => {
      await instance.commitEvents({
        workspaceId,
        sessionId: "sess_a",
        events: [{ id: "ev_ws_a", type: "user.message", content: [{ type: "text", text: "from A" }] } as SessionEvent],
      });
      // Transient chunk goes ONLY to sess_a (which opted into chunks), never sess_b.
      const delivered = instance.broadcastToSession(
        "sess_a",
        { type: "agent.message_chunk", message_id: "m1", delta: "hel" } as unknown as SessionEvent,
        { transient: true },
      );
      expect(delivered).toBe(1);

      await instance.commitEvents({
        workspaceId,
        sessionId: "sess_b",
        events: [{ id: "ev_ws_b", type: "user.message", content: [{ type: "text", text: "from B" }] } as SessionEvent],
      });
      // Transient chunk on sess_b is filtered out because wsB did not opt into chunks.
      const deliveredBChunk = instance.broadcastToSession(
        "sess_b",
        { type: "agent.message_chunk", message_id: "m2", delta: "ignored" } as unknown as SessionEvent,
        { transient: true },
      );
      expect(deliveredBChunk).toBe(0);
    });

    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(recvA.map((m) => m.type)).toEqual(["user.message", "agent.message_chunk"]);
    expect(recvA[1]?.delta).toBe("hel");
    expect(recvB.map((m) => m.type)).toEqual(["user.message"]);
    expect(recvB[0]?.id).toBe("ev_ws_b");

    wsA.close();
    wsB.close();
  });

  it("multiplexes concurrent tenant sessions in RuntimeSlotRunner, evicts hot cache on async sandbox tool Hold, and resumes on tool-result callback", async () => {
    const workspaceId = `ws_mux_${crypto.randomUUID()}`;
    const { stub } = resolveTenantShardStub(tenantShardNamespace(), { workspaceId });

    await runInDurableObject(stub, async (instance: TenantShardDO) => {
      // Seed two ready sessions inside the same tenant DO.
      await instance.commitEvents({
        workspaceId,
        sessionId: "sess_1",
        events: [{ id: "u1", type: "user.message", content: [{ type: "text", text: "run tests" }] } as SessionEvent],
      });
      await instance.commitEvents({
        workspaceId,
        sessionId: "sess_2",
        events: [{ id: "u2", type: "user.message", content: [{ type: "text", text: "say hi" }] } as SessionEvent],
      });

      let inFlight = 0;
      let peakInFlight = 0;
      const executed: string[] = [];

      instance.configureStepExecutor(
        async (projection, { shard }) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          try {
            // Brief yield so both slots overlap concurrently inside the single TenantShardDO.
            await new Promise((resolve) => setTimeout(resolve, 15));
            const sid = projection.thread.sessionId;
            executed.push(`${sid}:seq${projection.thread.appliedSeq}`);

            if (sid === "sess_1" && projection.thread.appliedSeq === 1) {
              // Model emits a built-in bash tool_use and parks asynchronously for the sandbox.
              await shard.commitEvents({
                workspaceId,
                sessionId: sid,
                events: [
                  {
                    id: "tu_1",
                    type: "agent.tool_use",
                    name: "bash",
                    input: { command: "pnpm test" },
                  } as unknown as SessionEvent,
                ],
              });
              await shard.enqueueToolRequests({
                workspaceId,
                sessionId: sid,
                requests: [
                  {
                    id: "trq_tu_1",
                    idempotencyKey: `${workspaceId}:${sid}:tu_1`,
                    toolUseId: "tu_1",
                    toolName: "bash",
                    args: { command: "pnpm test" },
                    concurrency: "exclusive",
                    createdAt: new Date().toISOString(),
                    availableAt: new Date().toISOString(),
                  },
                ],
              });
              return { nextReadyKind: "none" };
            }

            await shard.commitEvents({
              workspaceId,
              sessionId: sid,
              events: [
                {
                  id: `am_${sid}_${projection.thread.appliedSeq}`,
                  type: "agent.message",
                  content: [{ type: "text", text: `done:${sid}` }],
                } as unknown as SessionEvent,
                {
                  id: `idle_${sid}_${projection.thread.appliedSeq}`,
                  type: "session.status_idle",
                  stop_reason: { type: "end_turn" },
                } as unknown as SessionEvent,
              ],
            });
            return { nextReadyKind: "none" };
          } finally {
            inFlight -= 1;
          }
        },
        { maxSlots: 4 },
      );

      // Pass 1: BOTH sess_1 and sess_2 execute concurrently inside one TenantShardDO!
      const pass1 = await instance.pump();
      expect(pass1.claimed).toBe(2);
      expect(peakInFlight).toBe(2);

      // sess_1 is now parked on the async sandbox tool, and its hot cache entry was evicted!
      const proj1Parked = await instance.projections().load({ workspaceId, sessionId: "sess_1" });
      expect(proj1Parked?.thread.phase).toBe("parked_worker");
      expect(proj1Parked?.thread.openWorkerCount).toBe(1);
      expect(proj1Parked?.thread.readyKind).toBe("none");
      expect(instance.cache().get("sess_1")).toBeUndefined();

      // Durable tool request sits cleanly in managed_tool_requests awaiting sandbox completion.
      const polled = await instance.toolRequests().poll({
        workerId: "sandbox-worker-1",
        now: new Date(Date.now() + 1_000).toISOString(),
        leaseTtlMs: 30_000,
        limit: 4,
      });
      expect(polled.type).toBe("claimed");
      if (polled.type !== "claimed") throw new Error("expected claimed lease");
      expect(polled.leases).toHaveLength(1);
      const lease = polled.leases[0]!;
      expect(lease.request.toolUseId).toBe("tu_1");

      // Sandbox completes asynchronously -> tool-result callback wakes sess_1 back to readyKind='model'.
      const resume = await instance.acceptToolResult({
        workspaceId,
        sessionId: "sess_1",
        toolUseId: "tu_1",
        content: [{ type: "text", text: "all 42 tests passed" }],
        requestCompletion: {
          fence: lease.fence,
          result: {
            status: "succeeded",
            content: "all 42 tests passed",
            isError: false,
            completedAt: new Date().toISOString(),
          },
        },
      });
      expect(resume.projection.thread.openWorkerCount).toBe(0);
      expect(resume.projection.thread.readyKind).toBe("model");
      expect(resume.decision.type).toBe("call_model");

      // Pass 2: sess_1 runs its final model step and reaches idle.
      const pass2 = await instance.pump();
      expect(pass2.claimed).toBe(1);
      const proj1Final = await instance.getProjection(workspaceId, "sess_1");
      expect(proj1Final.thread.phase).toBe("idle");
      expect(proj1Final.thread.readyKind).toBe("none");
      expect(executed).toContain("sess_1:seq3");
    });
  });

  it("auto-scales single-tenant shards (#0 -> #1 -> #2) under real workerd load, repacks #0 after hysteresis reopen, and keeps pinned sessions intact", async () => {
    const workspaceId = `ws_autoscale_${crypto.randomUUID()}`;
    const ns = tenantShardNamespace();
    const policy = {
      maxActiveSessions: 2,
      maxTotalSessions: 2,
      packWatermark: 0.75,
      reopenWatermark: 0.5,
    };

    // 1st session lands on #0 (no wasted extra DOs for small tenant).
    const alloc1 = await allocateTenantShardStub(ns, { workspaceId, policy });
    expect(alloc1.shardKey).toBe(`${workspaceId}#0`);
    expect(alloc1.decision.reason).toBe("first_fit_pack");
    await alloc1.stub.fetch("http://internal/sessions/s1/init", {
      method: "POST",
      headers: { "content-type": "application/json", "x-oma-workspace-id": workspaceId },
      body: JSON.stringify({ title: "S1" }),
    });

    // 2nd session sees 1/2 (50% < 75% packWatermark) and packs onto #0 -> reaches 2/2 (saturated).
    const alloc2 = await allocateTenantShardStub(ns, { workspaceId, policy });
    expect(alloc2.shardKey).toBe(`${workspaceId}#0`);
    await alloc2.stub.fetch("http://internal/sessions/s2/init", {
      method: "POST",
      headers: { "content-type": "application/json", "x-oma-workspace-id": workspaceId },
      body: JSON.stringify({ title: "S2" }),
    });

    // 3rd session sees #0 saturated (2/2) -> auto-scales out to #1!
    const alloc3 = await allocateTenantShardStub(ns, { workspaceId, policy });
    expect(alloc3.shardKey).toBe(`${workspaceId}#1`);
    expect(alloc3.decision.scaledOut).toBe(true);
    expect(alloc3.decision.reason).toBe("auto_scale_out");
    await alloc3.stub.fetch("http://internal/sessions/s3/init", {
      method: "POST",
      headers: { "content-type": "application/json", "x-oma-workspace-id": workspaceId },
      body: JSON.stringify({ title: "S3" }),
    });

    // 4th session packs onto #1 (1/2 -> 2/2), then 5th session auto-scales out to #2!
    const alloc4 = await allocateTenantShardStub(ns, { workspaceId, policy });
    expect(alloc4.shardKey).toBe(`${workspaceId}#1`);
    const alloc5 = await allocateTenantShardStub(ns, { workspaceId, policy });
    expect(alloc5.shardKey).toBe(`${workspaceId}#2`);
    expect(alloc5.decision.scaledOut).toBe(true);
    expect(alloc5.decision.reason).toBe("auto_scale_out");

    // Directory shard #0 tracks all 3 dynamically scaled shards + real SQLite bytes.
    const dir = resolveTenantDirectoryStub(ns, workspaceId);
    const shardsRes = await dir.stub.fetch("http://internal/__internal/shards", {
      headers: { "x-oma-workspace-id": workspaceId },
    });
    expect(shardsRes.status).toBe(200);
    const shardsBody = (await shardsRes.json()) as {
      shards: Array<{ shardKey: string; shardIndex: number; load: { sqliteBytes: number } }>;
    };
    expect(shardsBody.shards.map((s) => s.shardKey)).toEqual([
      `${workspaceId}#0`,
      `${workspaceId}#1`,
      `${workspaceId}#2`,
    ]);
    expect(shardsBody.shards[0]!.load.sqliteBytes).toBeGreaterThan(0);

    // Pinned session s3 stays permanently routed to #1 with 0 directory hops even after scaling to #2.
    const pinnedS3 = await allocateTenantShardStub(ns, {
      workspaceId,
      pinnedShardKey: `${workspaceId}#1`,
    });
    expect(pinnedS3.shardKey).toBe(`${workspaceId}#1`);
    expect(pinnedS3.decision.reason).toBe("pinned");
    const listOnOne = await pinnedS3.stub.fetch("http://internal/sessions", {
      headers: { "x-oma-workspace-id": workspaceId },
    });
    const listOnOneBody = (await listOnOne.json()) as { sessions: Array<{ sessionId: string }> };
    expect(listOnOneBody.sessions.map((s) => s.sessionId)).toEqual(["s3"]);

    // Simulate #1 draining below hysteresis (0 active / 0 total reported) -> reopens cleanly!
    const drainReport = await dir.stub.fetch("http://internal/__internal/shard-load", {
      method: "POST",
      headers: { "content-type": "application/json", "x-oma-workspace-id": workspaceId },
      body: JSON.stringify({
        shard_index: 1,
        policy,
        load: {
          activeSessions: 0,
          inFlightSlots: 0,
          sqliteBytes: 4096,
          hotCacheBytes: 0,
          totalSessions: 0,
          websocketCount: 0,
        },
      }),
    });
    expect(drainReport.status).toBe(200);
    const drained = (await drainReport.json()) as { shard: { state: string } };
    expect(drained.shard.state).toBe("open");

    // Next new session repacks onto reopened #1 instead of spawning #3 (lets #2 hibernate at $0).
    const alloc6 = await allocateTenantShardStub(ns, { workspaceId, policy });
    expect(alloc6.shardKey).toBe(`${workspaceId}#1`);
    expect(alloc6.decision.scaledOut).toBe(false);
    expect(alloc6.decision.reason).toBe("first_fit_pack");
  });
});
