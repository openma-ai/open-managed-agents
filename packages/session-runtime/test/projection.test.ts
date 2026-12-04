import { describe, expect, it } from "vitest";
import {
  InMemoryEventProjectionStore,
  InProcessStreamFanout,
  InProcessWakeScheduler,
  PRIMARY_SESSION_THREAD_ID,
  activeOutcomeFromProjection,
  decideSessionStep,
  emptySessionProjectionState,
  foldSessionEvent,
  foldSessionEvents,
  openBatchToolCallsFromProjection,
  rebuildSessionProjection,
  shouldAppendWorkerAgentResultFromProjection,
  type SessionProjectionEvent,
} from "@open-managed-agents/session-runtime-contract/projection";
import { openBatchToolCalls, shouldAppendWorkerAgentResult } from "@open-managed-agents/session-runtime-contract/worker-continuation";
import type { WireEvent } from "@open-managed-agents/session-runtime-contract/requires-action";

const SCOPE = { workspaceId: "ws_1", sessionId: "sess_1" };

function asWireEvents(events: readonly SessionProjectionEvent[]): WireEvent[] {
  return events.map((e) => ({ ...e })) as WireEvent[];
}

describe("ADR 0018 pure session projection kernel", () => {
  it("matches openBatchToolCalls across mixed built-in, custom, approval, MCP, unknown-retry, and idle boundaries", () => {
    const scenarios: Array<{ name: string; events: SessionProjectionEvent[] }> = [
      {
        name: "mixed built-in worker + custom tool batch",
        events: [
          { seq: 1, type: "user.message", processedAtMs: 1000 },
          { seq: 2, type: "session.status_running" },
          { seq: 3, id: "tu_1", type: "agent.tool_use", name: "bash" },
          { seq: 4, id: "ct_1", type: "agent.custom_tool_use", name: "ask_user" },
        ],
      },
      {
        name: "worker result receipt before canonical agent.tool_result while custom still open",
        events: [
          { seq: 1, type: "user.message", processedAtMs: 1000 },
          { seq: 2, id: "tu_1", type: "agent.tool_use", name: "bash" },
          { seq: 3, id: "ct_1", type: "agent.custom_tool_use", name: "ask_user" },
          { seq: 4, type: "user.tool_result", tool_use_id: "tu_1" },
        ],
      },
      {
        name: "ask permission -> allow -> worker dispatch -> canonical result",
        events: [
          { seq: 1, type: "user.message", processedAtMs: 1000 },
          { seq: 2, id: "tu_ask", type: "agent.tool_use", name: "bash", evaluated_permission: "ask" },
          { seq: 3, type: "session.status_idle", stop_reason: { type: "requires_action" } },
          { seq: 4, type: "user.tool_confirmation", tool_use_id: "tu_ask", result: "allow" },
        ],
      },
      {
        name: "ask permission -> deny closes call and wakes model",
        events: [
          { seq: 1, type: "user.message", processedAtMs: 1000 },
          { seq: 2, id: "tu_deny", type: "agent.tool_use", name: "bash", evaluated_permission: "ask" },
          { seq: 3, type: "user.tool_confirmation", tool_use_id: "tu_deny", result: "deny" },
        ],
      },
      {
        name: "mcp tool with ask permission -> allow leaves neither worker nor client open",
        events: [
          { seq: 1, type: "user.message", processedAtMs: 1000 },
          { seq: 2, id: "mcp_1", type: "agent.mcp_tool_use", name: "mcp_github_issue", evaluated_permission: "ask" },
          { seq: 3, type: "user.tool_confirmation", tool_use_id: "mcp_1", result: "allow" },
        ],
      },
      {
        name: "dispatched_unknown retry requires client approval until allowed",
        events: [
          { seq: 1, type: "user.message", processedAtMs: 1000 },
          { seq: 2, id: "tu_retry", type: "agent.tool_use", name: "bash" },
          {
            seq: 3,
            type: "session.warning",
            source: "tool_outcome_unknown",
            details: { tool_use_id: "tu_orig", retry_request_id: "tu_retry", outcome: "dispatched_unknown" },
          },
        ],
      },
      {
        name: "end_turn idle resets turn boundary while requires_action preserves open calls",
        events: [
          { seq: 1, type: "user.message", processedAtMs: 1000 },
          { seq: 2, id: "ct_old", type: "agent.custom_tool_use", name: "old_tool" },
          { seq: 3, type: "user.custom_tool_result", custom_tool_use_id: "ct_old" },
          { seq: 4, type: "session.status_idle", stop_reason: { type: "end_turn" } },
          { seq: 5, type: "user.message", processedAtMs: 2000 },
          { seq: 6, id: "ct_new", type: "agent.custom_tool_use", name: "new_tool" },
          { seq: 7, type: "session.status_idle", stop_reason: { type: "requires_action" } },
        ],
      },
    ];

    for (const scenario of scenarios) {
      const rebuilt = rebuildSessionProjection(SCOPE, scenario.events);
      const fromProjection = openBatchToolCallsFromProjection(rebuilt);
      const legacy = openBatchToolCalls(asWireEvents(scenario.events), PRIMARY_SESSION_THREAD_ID);
      expect(fromProjection, scenario.name).toEqual(legacy);

      // Verify incremental step-by-step folding produces byte-identical state to rebuild from scratch.
      let incremental = emptySessionProjectionState(SCOPE);
      for (const event of scenario.events) {
        incremental = foldSessionEvent(incremental, event).next;
      }
      expect(incremental.thread, `${scenario.name} thread`).toEqual(rebuilt.thread);
      expect([...incremental.openCalls.entries()], `${scenario.name} openCalls`).toEqual([
        ...rebuilt.openCalls.entries(),
      ]);

      // Verify idempotency on duplicate replay of seq <= appliedSeq.
      for (const event of scenario.events) {
        const dup = foldSessionEvent(incremental, event);
        expect(dup.delta.applied).toBe(false);
        expect(dup.next).toBe(incremental);
      }
    }
  });

  it("tracks shouldAppendWorkerAgentResultFromProjection identically to history scan", () => {
    const events: SessionProjectionEvent[] = [
      { seq: 1, type: "user.message", processedAtMs: 1000 },
      { seq: 2, id: "tu_1", type: "agent.tool_use", name: "bash" },
      { seq: 3, type: "user.tool_result", tool_use_id: "tu_1" },
    ];
    const state = rebuildSessionProjection(SCOPE, events);
    expect(shouldAppendWorkerAgentResultFromProjection("tu_1", state)).toBe(true);
    expect(shouldAppendWorkerAgentResult("tu_1", asWireEvents(events))).toBe(true);

    const closed = foldSessionEvent(state, { seq: 4, type: "agent.tool_result", tool_use_id: "tu_1" }).next;
    expect(shouldAppendWorkerAgentResultFromProjection("tu_1", closed)).toBe(false);
    expect(shouldAppendWorkerAgentResult("tu_1", asWireEvents([...events, { seq: 4, type: "agent.tool_result", tool_use_id: "tu_1" }]))).toBe(false);
  });

  it("supports long-running held tools (Vercel / background job / pi-bot non-blocking tools)", () => {
    const initial = emptySessionProjectionState(SCOPE);
    const { state: afterUse } = foldSessionEvents(initial, [
      { seq: 1, type: "user.message", processedAtMs: 1000 },
      { seq: 2, id: "tu_long", type: "agent.tool_use", name: "coding_worker" },
      { seq: 3, type: "agent.tool_held", tool_use_id: "tu_long", external_handle: "job_abc123" },
    ]);

    expect(afterUse.thread.phase).toBe("parked_worker");
    expect(afterUse.thread.readyKind).toBe("none");
    expect(afterUse.openCalls.get("tu_long")?.state).toBe("held");
    expect(afterUse.openCalls.get("tu_long")?.externalHandle).toBe("job_abc123");
    expect(decideSessionStep(afterUse)).toEqual({
      type: "await_tools",
      threadId: PRIMARY_SESSION_THREAD_ID,
      workerCallIds: [],
      heldCallIds: ["tu_long"],
    });

    // External callback completes the held tool and wakes the model.
    const { next: resumed, delta } = foldSessionEvent(afterUse, {
      seq: 4,
      type: "agent.tool_result",
      tool_use_id: "tu_long",
      processedAtMs: 5000,
    });
    expect(delta.deletedCallIds).toEqual(["tu_long"]);
    expect(delta.wakeTargets).toContain("model");
    expect(resumed.openCalls.size).toBe(0);
    expect(decideSessionStep(resumed)).toEqual({
      type: "call_model",
      threadId: PRIMARY_SESSION_THREAD_ID,
      fromSeq: 0,
    });
  });

  it("tracks compaction boundaries, outcome iterations, usage, and interrupts", () => {
    const events: SessionProjectionEvent[] = [
      { seq: 1, id: "evt_out", type: "user.define_outcome", outcome_id: "out_1", defineOutcomeTriggersTurn: true, processedAtMs: 1000 },
      { seq: 2, type: "agent.thread_context_compacted" },
      {
        seq: 3,
        type: "session.usage",
        usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 400, cache_creation_input_tokens: 50 },
      },
      { seq: 4, type: "span.outcome_evaluation_end", outcome_id: "out_1", result: "needs_revision", processedAtMs: 2000 },
    ];
    const state = rebuildSessionProjection(SCOPE, events);
    expect(state.thread.lastCompactedSeq).toBe(2);
    expect(state.thread.usage).toEqual({
      inputTokens: 1200,
      outputTokens: 300,
      cacheReadInputTokens: 400,
      cacheCreationInputTokens: 50,
    });
    expect(activeOutcomeFromProjection(state)).toEqual({
      outcomeId: "out_1",
      eventId: "evt_out",
      eventSeq: 1,
      initialIteration: 1,
    });
    expect(decideSessionStep(state)).toEqual({
      type: "call_model",
      threadId: PRIMARY_SESSION_THREAD_ID,
      fromSeq: 2,
    });

    // Satisfied clears active outcome.
    const satisfied = foldSessionEvent(state, {
      seq: 5,
      type: "span.outcome_evaluation_end",
      outcome_id: "out_1",
      result: "satisfied",
    }).next;
    expect(activeOutcomeFromProjection(satisfied)).toBeNull();

    // Interrupt drops open worker calls while preserving open client calls.
    const withMixed = foldSessionEvents(satisfied, [
      { seq: 6, id: "tu_w", type: "agent.tool_use", name: "bash" },
      { seq: 7, id: "ct_c", type: "agent.custom_tool_use", name: "confirm_deploy" },
    ]).state;
    const interrupted = foldSessionEvent(withMixed, { seq: 8, type: "user.interrupt" }).next;
    expect(interrupted.thread.interruptRequestedSeq).toBe(8);
    expect([...interrupted.openCalls.keys()]).toEqual(["ct_c"]);
    expect(decideSessionStep(interrupted)).toEqual({
      type: "await_client",
      threadId: PRIMARY_SESSION_THREAD_ID,
      clientCallIds: ["ct_c"],
    });
  });

  it("isolates sub-agent threads by threadId", () => {
    const subScope = { ...SCOPE, threadId: "sthr_sub_1" };
    const state = rebuildSessionProjection(subScope, [
      { seq: 1, type: "user.message", session_thread_id: PRIMARY_SESSION_THREAD_ID, processedAtMs: 1000 },
      { seq: 2, type: "user.message", session_thread_id: "sthr_sub_1", processedAtMs: 1500 },
    ]);
    expect(state.thread.appliedSeq).toBe(2);
    expect(state.thread.readyKind).toBe("model");
  });

  it("implements fenced lease claim/renew/settle/reclaim on InMemoryEventProjectionStore + in-process wake/fanout", async () => {
    const store = new InMemoryEventProjectionStore();
    const wakes = new InProcessWakeScheduler();
    const fanout = new InProcessStreamFanout();

    const firedWakes: string[] = [];
    const frames: unknown[] = [];
    const offWake = wakes.onTarget("model", (s) => firedWakes.push(s?.sessionId ?? "all"));
    const offFanout = fanout.subscribe((_s, frame) => frames.push(frame));

    await store.applyEvents(SCOPE, [{ seq: 1, type: "user.message", processedAtMs: 1000 }]);
    wakes.wake("model", SCOPE);
    fanout.emit(SCOPE, { type: "agent.message_chunk", delta: "hi" });
    expect(firedWakes).toEqual(["sess_1"]);
    expect(frames).toEqual([{ type: "agent.message_chunk", delta: "hi" }]);
    offWake();
    offFanout();

    // Claim slot 1
    const claimed = await store.claimReadyThreads({ ownerId: "runner_a", nowMs: 1000, leaseTtlMs: 5000, limit: 2 });
    expect(claimed.type).toBe("claimed");
    if (claimed.type !== "claimed") throw new Error("expected claim");
    expect(claimed.claims).toHaveLength(1);
    const fenceA = claimed.claims[0]!.fence;

    // Concurrent runner cannot double-claim while lease is live
    const second = await store.claimReadyThreads({ ownerId: "runner_b", nowMs: 2000, leaseTtlMs: 5000 });
    expect(second.type).toBe("empty");

    // Renew succeeds while live
    const renewed = await store.renewThreadClaim({ fence: fenceA, nowMs: 3000, leaseTtlMs: 5000 });
    expect(renewed.type).toBe("renewed");

    // After lease expires, reclaim releases it and runner B wins a higher generation
    const reclaimed = await store.reclaimExpiredClaims({ nowMs: 9000 });
    expect(reclaimed).toBe(1);

    const claimedB = await store.claimReadyThreads({ ownerId: "runner_b", nowMs: 9001, leaseTtlMs: 5000 });
    expect(claimedB.type).toBe("claimed");
    if (claimedB.type !== "claimed") throw new Error("expected claim B");
    const fenceB = claimedB.claims[0]!.fence;
    expect(fenceB.generation).toBeGreaterThan(fenceA.generation);

    // Stale runner A cannot settle runner B's generation
    expect(await store.settleThreadClaim({ fence: fenceA, nextReadyKind: "none" })).toEqual({ type: "lost" });
    expect(await store.settleThreadClaim({ fence: fenceB, nextReadyKind: "none" })).toEqual({ type: "settled" });

    // Clear removes all projection state
    await store.clearSession(SCOPE);
    expect(await store.load(SCOPE)).toBeNull();
  });
});
