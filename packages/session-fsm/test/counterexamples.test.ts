import { describe, expect, it } from "vitest";
import {
  authorizeEnvironmentWorkBearer,
  checkEnvironmentWorkPoolInvariants,
  environmentWorkKey,
  initialEnvironmentWorkPoolState,
  isEnvironmentWorkClaimable,
  isEnvironmentWorkLeaseExpired,
  stepEnvironmentWorkPool,
} from "../src/environment-work";
import {
  checkEvalTrialInvariants,
  initialEvalTrialFsmState,
  stepEvalTrial,
} from "../src/eval-trial";
import {
  checkSessionProjectionFsmInvariants,
  initialSessionProjectionFsmState,
  stepSessionProjection,
} from "../src/session-projection";
import {
  checkSessionSandboxInvariants,
  heldSandboxSnapshots,
  initialSessionSandboxFsmState,
  stepSessionSandbox,
  type SandboxHandleRef,
  type SandboxSnapshotRef,
} from "../src/session-sandbox";
import {
  checkSubagentPoolInvariants,
  initialSubagentPoolState,
  restoreSubagentFromFacts,
  stepSubagentPool,
} from "../src/subagent";
import {
  checkToolRequestPoolInvariants,
  initialToolRequestPoolState,
  selectPublishableItems,
  stepToolRequestPool,
  toolRequestFenceFromClaim,
} from "../src/tool-request";

describe("FVDD Stage 4 CEGIS Counterexamples Registry", () => {
  it("CEGIS-001 (INV-S4): claim_settled after session.status_terminated preserves terminated absorption", () => {
    const scope = { workspaceId: "ws_cegis", sessionId: "sess_cegis", threadId: "sthr_primary" };
    let state = initialSessionProjectionFsmState(scope);

    let res = stepSessionProjection(state, {
      type: "event_committed",
      event: { seq: 1, type: "user.message", processedAtMs: 100 },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    state = res.state;

    res = stepSessionProjection(state, {
      type: "claim_requested",
      ownerId: "runner_1",
      attemptId: "att_1",
      nowMs: 110,
      leaseTtlMs: 30_000,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    state = res.state;
    const gen = state.claim!.generation;

    res = stepSessionProjection(state, {
      type: "event_committed",
      event: { seq: 2, type: "session.status_terminated", processedAtMs: 120 },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    state = res.state;

    // Prior claim runner arrives later with claim_settled(nextReadyKind: "model"):
    // terminated absorption must block reopening ready work or calls.
    res = stepSessionProjection(state, {
      type: "claim_settled",
      ownerId: "runner_1",
      attemptId: "att_1",
      generation: gen,
      nextReadyKind: "model",
      nextReadyAtMs: 130,
    });
    if (res.ok) state = res.state;

    expect(state.projection.thread.phase).toBe("terminated");
    expect(state.projection.thread.readyKind).toBe("none");
    expect(state.projection.openCalls.size).toBe(0);
    expect(checkSessionProjectionFsmInvariants(state)).toEqual([]);
  });

  it("CEGIS-002 (INV-S7, INV-L4): selectPublishableItems partitions per thread & mutating expiry settles dispatched_unknown", () => {
    let pool = initialToolRequestPoolState({ maxAttempts: 2, maxSessionConcurrency: 2 });

    // Enqueue mutating bash call on primary thread and parallel read on child thread.
    let res = stepToolRequestPool(pool, {
      type: "enqueue",
      id: "req_primary_1",
      idempotencyKey: "idem_p1",
      workspaceId: "ws_1",
      sessionId: "sess_1",
      sessionThreadId: "sthr_primary",
      toolUseId: "tu_p1",
      toolName: "bash",
      payloadFingerprint: "fp_p1",
      concurrency: "exclusive",
      createdAtMs: 1000,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    pool = res.state;

    res = stepToolRequestPool(pool, {
      type: "enqueue",
      id: "req_child_1",
      idempotencyKey: "idem_c1",
      workspaceId: "ws_1",
      sessionId: "sess_1",
      sessionThreadId: "sthr_child",
      toolUseId: "tu_c1",
      toolName: "read",
      payloadFingerprint: "fp_c1",
      concurrency: "parallel_safe",
      createdAtMs: 1100,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    pool = res.state;

    // Poll claims primary (exclusive) while child stays queued behind exclusive lock.
    res = stepToolRequestPool(pool, {
      type: "poll",
      workerId: "w1",
      nowMs: 1200,
      leaseTtlMs: 1000,
      limit: 2,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    pool = res.state;
    expect(pool.requests.get("req_primary_1")?.state).toBe("claimed");

    // Mutating request expires at 2300ms -> must settle permanently as dispatched_unknown, NOT requeue.
    res = stepToolRequestPool(pool, { type: "reclaim_expired", nowMs: 2300, maxAttempts: 3 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    pool = res.state;
    const primaryDone = pool.requests.get("req_primary_1")!;
    expect(primaryDone.state).toBe("completed");
    expect(primaryDone.result?.outcome).toBe("dispatched_unknown");

    // Now claim and complete child request; publish it on primary first via another completed request?
    // Verify per-thread HOL partitioning: even if primary has an open queued item later, child's completed
    // item is publishable independently of primary's HOL barrier.
    res = stepToolRequestPool(pool, {
      type: "enqueue",
      id: "req_primary_2",
      idempotencyKey: "idem_p2",
      workspaceId: "ws_1",
      sessionId: "sess_1",
      sessionThreadId: "sthr_primary",
      toolUseId: "tu_p2",
      toolName: "bash",
      payloadFingerprint: "fp_p2",
      concurrency: "exclusive",
      createdAtMs: 2400,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    pool = res.state;

    res = stepToolRequestPool(pool, {
      type: "poll",
      workerId: "w1",
      nowMs: 2500,
      leaseTtlMs: 1000,
      limit: 1,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    pool = res.state;
    const childFence = toolRequestFenceFromClaim(pool.requests.get("req_child_1")!)!;
    res = stepToolRequestPool(pool, {
      type: "complete",
      fence: childFence,
      status: "succeeded",
      isError: false,
      completedAtMs: 2600,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    pool = res.state;

    // Publish primary_1 so primary's next item (req_primary_2, queued) is at head of primary's lane.
    res = stepToolRequestPool(pool, {
      type: "mark_published",
      requestId: "req_primary_1",
      publishedAtMs: 2650,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    pool = res.state;

    const publishable = selectPublishableItems(
      [...pool.requests.values()],
      (r) => r.state === "completed" && r.result !== null && r.result.publishedAtMs === null,
    );
    expect(publishable.map((r) => r.id)).toEqual(["req_child_1"]);
    expect(checkToolRequestPoolInvariants(pool)).toEqual([]);
  });

  it("CEGIS-003 (INV-S8, INV-L5): stopping/stopped work blocks reclaim, preserves generation, and avoids retry starvation", () => {
    let pool = initialEnvironmentWorkPoolState();

    // Two works queued at t=1000 and t=2000.
    for (const [workId, sessionId, createdAtMs] of [
      ["w_old", "s_old", 1000],
      ["w_new", "s_new", 2000],
    ] as const) {
      const res = stepEnvironmentWorkPool(pool, {
        type: "ensure_session",
        workspaceId: "ws_1",
        environmentId: "env_1",
        workId,
        sessionId,
        createdAtMs,
        heartbeatTtlSeconds: 60,
      });
      expect(res.ok).toBe(true);
      if (res.ok) pool = res.state;
    }

    // Claim w_old at t=3000; reservation expires/retries at reclaimBeforeMs = 2500 on later poll at t=9000.
    let claimRes = stepEnvironmentWorkPool(pool, {
      type: "claim_available",
      workspaceId: "ws_1",
      environmentId: "env_1",
      claimedAtMs: 3000,
      reclaimBeforeMs: 1000,
      workerId: "worker_1",
      heartbeatTtlSeconds: 60,
    });
    expect(claimRes.ok).toBe(true);
    if (!claimRes.ok) return;
    pool = claimRes.state;
    expect(claimRes.effects[0]?.type === "claimed" && claimRes.effects[0].item.id).toBe("w_old");

    // Next claim sees w_new (createdAt=2000) un-offered ahead of retried w_old (claimedAt=3000): no starvation!
    claimRes = stepEnvironmentWorkPool(pool, {
      type: "claim_available",
      workspaceId: "ws_1",
      environmentId: "env_1",
      claimedAtMs: 9000,
      reclaimBeforeMs: 3000,
      workerId: "worker_2",
      heartbeatTtlSeconds: 60,
    });
    expect(claimRes.ok).toBe(true);
    if (!claimRes.ok) return;
    pool = claimRes.state;
    expect(claimRes.effects[0]?.type === "claimed" && claimRes.effects[0].item.id).toBe("w_new");

    // Ack & stop w_new -> stopping -> force stop -> stopped retains claimGeneration >= 1 and rejects reclaim.
    let res = stepEnvironmentWorkPool(pool, {
      type: "acknowledge",
      workspaceId: "ws_1",
      environmentId: "env_1",
      workId: "w_new",
      nowMs: 9100,
    });
    expect(res.ok).toBe(true);
    if (res.ok) pool = res.state;

    res = stepEnvironmentWorkPool(pool, {
      type: "stop",
      workspaceId: "ws_1",
      environmentId: "env_1",
      workId: "w_new",
      nowMs: 9200,
    });
    expect(res.ok).toBe(true);
    if (res.ok) pool = res.state;
    const newKey = environmentWorkKey("ws_1", "env_1", "w_new");
    expect(pool.items.get(newKey)?.state).toBe("stopping");
    expect(isEnvironmentWorkClaimable(pool.items.get(newKey)!, 100_000, 100_000)).toBe(false);

    res = stepEnvironmentWorkPool(pool, {
      type: "stop",
      workspaceId: "ws_1",
      environmentId: "env_1",
      workId: "w_new",
      nowMs: 100_000,
      force: true,
    });
    expect(res.ok).toBe(true);
    if (res.ok) pool = res.state;
    const stoppedNew = pool.items.get(newKey)!;
    expect(stoppedNew.state).toBe("stopped");
    expect(stoppedNew.claim).toBeNull();
    expect(stoppedNew.claimGeneration).toBe(1);
    expect(isEnvironmentWorkClaimable(stoppedNew, 200_000, 200_000)).toBe(false);
    expect(checkEnvironmentWorkPoolInvariants(pool)).toEqual([]);
  });

  it("CEGIS-004 (INV-S9, INV-L6): SessionSandbox blocks condemned snapshot resurrection and retains lost pauseRef until replaced", () => {
    const h1: SandboxHandleRef = { provider: "fake", runtimeId: "rt_1" };
    const s1: SandboxSnapshotRef = { provider: "fake", ref: "snap_1", kind: "snapshot" };
    let state = initialSessionSandboxFsmState();

    let res = stepSessionSandbox(state, { type: "acquire", handle: h1, at: 100 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    state = res.state;

    res = stepSessionSandbox(state, { type: "idlePause", pauseRef: s1 });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    state = res.state;

    res = stepSessionSandbox(state, { type: "lose" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    state = res.state;
    expect(state.phase).toBe("lost");
    expect(heldSandboxSnapshots(state)).toEqual([s1]);

    // Release queues s1 in pendingDiscards and clears live snapshot.
    res = stepSessionSandbox(state, { type: "release" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    state = res.state;
    expect(state.pendingDiscards).toEqual([s1]);

    // Trying to resurrect condemned snapshot directly (or restore onto non-released state containing it):
    const h2: SandboxHandleRef = { provider: "fake", runtimeId: "rt_2" };
    let liveWithCondemned = {
      ...initialSessionSandboxFsmState(),
      pendingDiscards: [s1],
    };
    const resResurrect = stepSessionSandbox(liveWithCondemned, {
      type: "restoreFromSnapshot",
      handle: h2,
      at: 200,
      ref: s1,
    });
    expect(resResurrect.ok).toBe(false);
    if (!resResurrect.ok) {
      expect(resResurrect.reason).toBe("snapshot_pending_discard");
    }
    expect(checkSessionSandboxInvariants(state)).toEqual([]);
  });

  it("CEGIS-005 (INV-S10, INV-L7): Subagent restore folds stale running to interrupted & non-aborted failure stops loop cleanly", () => {
    const restored = restoreSubagentFromFacts("sthr_child_1", [
      { type: "message_sent", id: "m1", toThreadId: "sthr_child_1", text: "first" },
      { type: "message_sent", id: "m2", toThreadId: "sthr_child_1", text: "second" },
      { type: "message_received", threadId: "sthr_child_1", fromMessageId: "m1" },
      { type: "running", threadId: "sthr_child_1" },
    ]);
    expect(restored.status).toBe("interrupted");
    expect(restored.activeTurn).toBe(false);
    expect(restored.pending.map((m) => m.id)).toEqual(["m2"]);

    let pool = initialSubagentPoolState(2);
    let res = stepSubagentPool(pool, { type: "create_begin" });
    expect(res.ok).toBe(true);
    if (res.ok) pool = res.state;
    res = stepSubagentPool(pool, { type: "create_commit", threadId: "sthr_child_1" });
    expect(res.ok).toBe(true);
    if (res.ok) pool = res.state;

    res = stepSubagentPool(pool, {
      type: "send",
      threadId: "sthr_child_1",
      message: { id: "m1", text: "task 1" },
    });
    expect(res.ok).toBe(true);
    if (res.ok) pool = res.state;

    res = stepSubagentPool(pool, {
      type: "send",
      threadId: "sthr_child_1",
      message: { id: "m2", text: "task 2" },
    });
    expect(res.ok).toBe(true);
    if (res.ok) pool = res.state;

    // Non-aborted turn_failed must drop activeTurn to false without dropping queued messages.
    res = stepSubagentPool(pool, {
      type: "turn_failed",
      threadId: "sthr_child_1",
      aborted: false,
      errorMessage: "provider error",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    pool = res.state;
    const child = pool.children.get("sthr_child_1")!;
    expect(child.status).toBe("failed");
    expect(child.activeTurn).toBe(false);
    expect(child.pending.map((m) => m.id)).toEqual(["m1", "m2"]);
    expect(checkSubagentPoolInvariants(pool)).toEqual([]);
  });

  it("CEGIS-006 (INV-S11, INV-L8): failed messages trial sets phase=done & blocks reopen; harbor provisioning retries cap cleanly", () => {
    let msgTrial = initialEvalTrialFsmState({ kind: "messages", mode: "agent", totalMessages: 2 });
    let res = stepEvalTrial(msgTrial, { type: "start_provisioning", sessionId: "sess_m", nowMs: 100 });
    expect(res.ok).toBe(true);
    if (res.ok) msgTrial = res.state;

    res = stepEvalTrial(msgTrial, { type: "fail", nowMs: 200, error: "boom" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    msgTrial = res.state;
    expect(msgTrial.status).toBe("failed");
    expect(msgTrial.phase).toBe("done");
    expect(msgTrial.endedAtMs).toBe(200);
    expect(checkEvalTrialInvariants(msgTrial)).toEqual([]);

    const reopen = stepEvalTrial(msgTrial, { type: "enter_agent", nowMs: 300, messageEventId: "ev_1" });
    expect(reopen.ok).toBe(false);
    if (!reopen.ok) expect(reopen.reason).toBe("already_terminal");

    let harborTrial = initialEvalTrialFsmState({
      kind: "harbor",
      mode: "agent",
      maxAttempts: 2,
      maxFinalizeRetries: 3,
    });
    res = stepEvalTrial(harborTrial, { type: "start_provisioning", sessionId: "sess_h", nowMs: 100 });
    expect(res.ok).toBe(true);
    if (res.ok) harborTrial = res.state;

    res = stepEvalTrial(harborTrial, { type: "transient_phase_error", nowMs: 200, error: "sandbox timeout" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    harborTrial = res.state;
    expect(harborTrial.status).toBe("running");
    expect(harborTrial.attempts).toBe(1);

    res = stepEvalTrial(harborTrial, { type: "transient_phase_error", nowMs: 300, error: "sandbox timeout" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    harborTrial = res.state;
    expect(harborTrial.status).toBe("failed");
    expect(harborTrial.phase).toBe("done");
    expect(harborTrial.attempts).toBe(2);
    expect(checkEvalTrialInvariants(harborTrial)).toEqual([]);
  });

  it("CEGIS-007 (EnvironmentWork INV-S8): desired_ttl_seconds=0 immediately expires lease for replacement reclaim and invalidates old bearer", () => {
    let pool = initialEnvironmentWorkPoolState();
    const ensured = stepEnvironmentWorkPool(pool, {
      type: "ensure_session",
      workspaceId: "ws_1",
      environmentId: "env_1",
      workId: "w_ttl0",
      sessionId: "sess_ttl0",
      createdAtMs: 1_000,
      heartbeatTtlSeconds: 90,
    });
    expect(ensured.ok).toBe(true);
    if (!ensured.ok) return;
    pool = ensured.state;

    const claimed1 = stepEnvironmentWorkPool(pool, {
      type: "claim_available",
      workspaceId: "ws_1",
      environmentId: "env_1",
      claimedAtMs: 2_000,
      reclaimBeforeMs: 0,
      workerId: "worker_1",
      heartbeatTtlSeconds: 90,
    });
    expect(claimed1.ok).toBe(true);
    if (!claimed1.ok) return;
    pool = claimed1.state;

    const acked = stepEnvironmentWorkPool(pool, {
      type: "acknowledge",
      workspaceId: "ws_1",
      environmentId: "env_1",
      workId: "w_ttl0",
      nowMs: 2_100,
    });
    expect(acked.ok).toBe(true);
    if (!acked.ok) return;
    pool = acked.state;

    const hbZero = stepEnvironmentWorkPool(pool, {
      type: "heartbeat",
      workspaceId: "ws_1",
      environmentId: "env_1",
      workId: "w_ttl0",
      nowMs: 2_200,
      desiredTtlSeconds: 0,
    });
    expect(hbZero.ok).toBe(true);
    if (!hbZero.ok) return;
    pool = hbZero.state;
    expect(hbZero.effects).toEqual([
      expect.objectContaining({ type: "heartbeat_recorded", leaseExtended: true }),
    ]);

    const key = environmentWorkKey("ws_1", "env_1", "w_ttl0");
    const expiredItem = pool.items.get(key)!;
    expect(expiredItem.heartbeatTtlSeconds).toBe(0);
    expect(checkEnvironmentWorkPoolInvariants(pool)).toEqual([]);
    expect(isEnvironmentWorkLeaseExpired(expiredItem, 2_200)).toBe(true);
    expect(isEnvironmentWorkClaimable(expiredItem, 2_200, 1_000)).toBe(true);

    // Immediate replacement reclaim bumps claimGeneration to 2 and rejects generation-1 bearer.
    const reclaimed = stepEnvironmentWorkPool(pool, {
      type: "claim_available",
      workspaceId: "ws_1",
      environmentId: "env_1",
      claimedAtMs: 2_201,
      reclaimBeforeMs: 0,
      workerId: "worker_2",
      heartbeatTtlSeconds: 90,
    });
    expect(reclaimed.ok).toBe(true);
    if (!reclaimed.ok) return;
    pool = reclaimed.state;
    const item2 = pool.items.get(key)!;
    expect(item2.claimGeneration).toBe(2);
    expect(item2.state).toBe("queued");
    expect(checkEnvironmentWorkPoolInvariants(pool)).toEqual([]);
    expect(
      authorizeEnvironmentWorkBearer(item2, {
        sessionId: "sess_ttl0",
        generation: 1,
        tokenMatches: true,
        requestKind: "ack",
        nowMs: 2_201,
      }),
    ).toBe(false);
    expect(
      authorizeEnvironmentWorkBearer(item2, {
        sessionId: "sess_ttl0",
        generation: 2,
        tokenMatches: true,
        requestKind: "ack",
        nowMs: 2_201,
      }),
    ).toBe(true);
  });
});
