import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { ensureSchema as ensureEventLogSchema } from "@open-managed-agents/event-log/cf-do";
import {
  InMemoryEventProjectionStore,
  PRIMARY_SESSION_THREAD_ID,
} from "@open-managed-agents/session-runtime-contract/projection";
import { SessionDO } from "../src/runtime/session-do";
import { SessionProjectionDoIndex } from "../src/runtime/session-projection-do";
import { createCloudflareRunnerHost } from "../src/runtime/runner-host-do";
import { SqliteHistory } from "../src/runtime/sqlite-history";

describe("Cloudflare SessionProjectionDoIndex & RunnerHostDO (ADR 0018)", () => {
  it("folds DO SQLite events incrementally, answers O(1) lookups, and rebuilds identically from events", async () => {
    const id = env.SESSION_DO.idFromName(`proj-do-test-${crypto.randomUUID()}`);
    const stub = env.SESSION_DO.get(id);

    await runInDurableObject(stub, async (_instance: SessionDO, state) => {
      const sql = state.storage.sql;
      ensureEventLogSchema(sql);
      const index = new SessionProjectionDoIndex(sql, {
        workspaceId: "ws_cf",
        sessionId: "sess_cf_1",
      });
      index.ensureSchema();

      const insertEvent = (type: string, data: Record<string, unknown>, threadId = PRIMARY_SESSION_THREAD_ID) => {
        sql.exec(
          "INSERT INTO events (type, data, ts, processed_at, session_thread_id) VALUES (?, ?, ?, ?, ?)",
          type,
          JSON.stringify(data),
          Date.now(),
          Date.now(),
          threadId,
        );
      };

      insertEvent("user.message", { id: "ev_1", type: "user.message", content: [{ type: "text", text: "go" }] });
      insertEvent("session.status_running", { id: "ev_2", type: "session.status_running" });
      insertEvent("agent.tool_use", { id: "tu_1", type: "agent.tool_use", name: "bash" });
      insertEvent("agent.tool_held", { id: "ev_4", type: "agent.tool_held", tool_use_id: "tu_1", external_handle: "cf_job_1" });

      expect(index.toolUseExists("tu_1")).toBe(true);
      expect(index.toolUseExists("tu_missing")).toBe(false);
      expect(index.toolUseAlreadyAnswered("tu_1")).toBe(false);
      expect(index.shouldAppendWorkerAgentResult("tu_1")).toBe(false);
      expect(index.laneLastStatus()).toBe("running");

      const heldProj = index.getThreadProjection();
      expect(heldProj.thread.phase).toBe("parked_worker");
      expect(heldProj.openCalls.get("tu_1")?.state).toBe("held");
      expect(heldProj.openCalls.get("tu_1")?.externalHandle).toBe("cf_job_1");

      // Public worker receipt arrives before canonical agent.tool_result
      insertEvent("user.tool_result", { id: "ev_5", type: "user.tool_result", tool_use_id: "tu_1" });
      expect(index.toolUseAlreadyAnswered("tu_1")).toBe(true);
      expect(index.shouldAppendWorkerAgentResult("tu_1")).toBe(true);

      // Canonical agent.tool_result closes the call
      insertEvent("agent.tool_result", { id: "ev_6", type: "agent.tool_result", tool_use_id: "tu_1" });
      insertEvent("session.status_idle", { id: "ev_7", type: "session.status_idle", stop_reason: { type: "end_turn" } });
      expect(index.shouldAppendWorkerAgentResult("tu_1")).toBe(false);
      expect(index.laneLastStatus()).toBe("idle");
      expect(index.laneSettleOnlyReason()).toBeNull();
      expect(index.agentEventCount()).toBe(3);

      // requires_action settle-only gate stays active until answered, then clears in O(1)
      insertEvent("agent.custom_tool_use", { id: "ct_gate", type: "agent.custom_tool_use", name: "approve_deploy" });
      insertEvent("session.status_idle", {
        id: "ev_8",
        type: "session.status_idle",
        stop_reason: { type: "requires_action", event_ids: ["ct_gate"] },
      });
      expect(index.laneSettleOnlyReason()).toBe("requires_action");
      expect(index.agentEventCount()).toBe(4);

      insertEvent("user.custom_tool_result", { id: "ev_9", type: "user.custom_tool_result", custom_tool_use_id: "ct_gate" });
      expect(index.laneSettleOnlyReason()).toBeNull();

      // budget_reached idle reports budget_reached
      insertEvent("session.status_idle", {
        id: "ev_10",
        type: "session.status_idle",
        stop_reason: { type: "budget_reached" },
      });
      expect(index.laneSettleOnlyReason()).toBe("budget_reached");

      const beforeRebuild = index.getThreadProjection();
      index.rebuild();
      const afterRebuild = index.getThreadProjection();

      expect(afterRebuild.thread).toEqual(beforeRebuild.thread);
      expect([...afterRebuild.openCalls.entries()]).toEqual([...beforeRebuild.openCalls.entries()]);
      expect(index.toolUseExists("tu_1")).toBe(true);
      expect(index.toolUseAlreadyAnswered("tu_1")).toBe(true);
      expect(index.shouldAppendWorkerAgentResult("tu_1")).toBe(false);
      expect(index.laneLastStatus()).toBe("idle");
      expect(index.laneSettleOnlyReason()).toBe("budget_reached");
      expect(index.agentEventCount()).toBe(4);
    });
  });

  it("drives bounded slots via createCloudflareRunnerHost wake/pump and arms follow-up alarms", async () => {
    const store = new InMemoryEventProjectionStore();
    let now = 10_000;
    let alarmAt: number | null = null;
    const executed: string[] = [];

    await store.applyEvents({ workspaceId: "ws_cf", sessionId: "s_1" }, [
      { seq: 1, type: "user.message", processedAtMs: 1000 },
    ]);
    await store.applyEvents({ workspaceId: "ws_cf", sessionId: "s_2" }, [
      { seq: 1, type: "user.message", processedAtMs: 1001 },
    ]);
    await store.applyEvents({ workspaceId: "ws_cf", sessionId: "s_3" }, [
      { seq: 1, type: "user.message", processedAtMs: 1002 },
    ]);

    const host = createCloudflareRunnerHost({
      ownerId: "cf_runner_host_0",
      maxSlots: 2,
      projectionStore: store,
      alarmStorage: {
        getAlarm: async () => alarmAt,
        setAlarm: async (ts) => {
          alarmAt = typeof ts === "number" ? ts : ts.getTime();
        },
      },
      busyAlarmMs: 200,
      idleAlarmMs: 5000,
      nowMs: () => now,
      executeStep: async (proj) => {
        executed.push(proj.thread.sessionId);
        return { nextReadyKind: "none", nextReadyAtMs: null };
      },
    });

    // Pass 1 claims 2 of 3 -> hasMoreHint=true -> arms short busy alarm (+200ms)
    const p1 = await host.wake();
    expect(p1).toEqual({ claimed: 2, hasMoreHint: true });
    expect(alarmAt).toBe(10_200);

    // Pass 2 claims remaining 1 -> hasMoreHint=false -> arms idle alarm
    now = 10_200;
    alarmAt = null;
    const p2 = await host.pump();
    expect(p2).toEqual({ claimed: 1, hasMoreHint: false });
    expect(alarmAt).toBe(15_200);
    expect(executed.sort()).toEqual(["s_1", "s_2", "s_3"]);

    // Pass 3 sees empty queue
    const p3 = await host.pump();
    expect(p3).toEqual({ claimed: 0, hasMoreHint: false });
    await host.stop();
  });

  it("reconciles canonical agent.message/agent.thinking ids without splitting parallel tool_result batches", async () => {
    const id = env.SESSION_DO.idFromName(`sqlite-reconcile-test-${crypto.randomUUID()}`);
    const stub = env.SESSION_DO.get(id);

    await runInDurableObject(stub, async (_instance: SessionDO, state) => {
      const sql = state.storage.sql;
      const history = new SqliteHistory(sql);

      // Step 1: user message + streamed thinking/message + 3 parallel tool calls
      history.append({
        id: "sevt-u1",
        type: "user.message",
        content: [{ type: "text", text: "run 3 tools" }],
        processed_at: "2026-12-04T01:10:01.000Z",
      } as never);
      // Simulate a legacy pre-fix local row where $.id differed from $.thinking_id
      sql.exec(
        "INSERT INTO events (type, data, processed_at, session_thread_id) VALUES (?, ?, ?, ?)",
        "agent.thinking",
        JSON.stringify({
          id: "sevt-local-random-think",
          type: "agent.thinking",
          thinking_id: "sevt-canon-think",
          text: "calling tools",
          processed_at: "2026-12-04T01:10:17.000Z",
        }),
        Date.parse("2026-12-04T01:10:17.000Z"),
        PRIMARY_SESSION_THREAD_ID,
      );
      // And a newly stamped agent.message where stampEvent adopts message_id as id
      history.append({
        type: "agent.message",
        message_id: "sevt-canon-msg",
        content: [{ type: "text", text: "Running all three." }],
        processed_at: "2026-12-04T01:10:17.001Z",
      } as never);
      for (const toolId of ["call_1", "call_2", "call_3"]) {
        history.append({
          id: toolId,
          type: "agent.tool_use",
          name: "bash",
          input: { command: `echo ${toolId}` },
        } as never);
      }
      // First two parallel tool results reconciled from canonical store before the third lands
      history.append({
        id: "sevt-tr1",
        type: "agent.tool_result",
        tool_use_id: "call_1",
        content: [{ type: "text", text: "ok1" }],
      } as never);
      history.append({
        id: "sevt-tr2",
        type: "agent.tool_result",
        tool_use_id: "call_2",
        content: [{ type: "text", text: "ok2" }],
      } as never);

      // Canonical store indexes agent.thinking and agent.message by thinking_id / message_id
      const canonical = [
        { id: "sevt-u1", type: "user.message", content: [{ type: "text", text: "run 3 tools" }], processed_at: "2026-12-04T01:10:01.000Z" },
        { id: "sevt-canon-think", type: "agent.thinking", thinking_id: "sevt-canon-think", text: "calling tools", processed_at: "2026-12-04T01:10:17.000Z" },
        { id: "sevt-canon-msg", type: "agent.message", message_id: "sevt-canon-msg", content: [{ type: "text", text: "Running all three." }], processed_at: "2026-12-04T01:10:17.001Z" },
        { id: "call_1", type: "agent.tool_use", name: "bash", input: { command: "echo call_1" }, processed_at: "2026-12-04T01:10:17.002Z" },
        { id: "call_2", type: "agent.tool_use", name: "bash", input: { command: "echo call_2" }, processed_at: "2026-12-04T01:10:17.003Z" },
        { id: "call_3", type: "agent.tool_use", name: "bash", input: { command: "echo call_3" }, processed_at: "2026-12-04T01:10:17.004Z" },
        { id: "sevt-tr1", type: "agent.tool_result", tool_use_id: "call_1", content: [{ type: "text", text: "ok1" }], processed_at: "2026-12-04T01:10:20.000Z" },
        { id: "sevt-tr2", type: "agent.tool_result", tool_use_id: "call_2", content: [{ type: "text", text: "ok2" }], processed_at: "2026-12-04T01:10:21.000Z" },
      ];
      const added = await history.reconcileCanonicalEvents(canonical as never);
      expect(added).toEqual([]);

      // Third parallel tool result arrives locally (canonical_order IS NULL)
      history.append({
        id: "sevt-tr3",
        type: "agent.tool_result",
        tool_use_id: "call_3",
        content: [{ type: "text", text: "ok3" }],
      } as never);

      // Model projection must produce exactly [user, assistant(3 tool_calls), tool(3 tool_results)]
      const messages = history.getMessages();
      expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "tool"]);
      const toolMsg = messages[2]!;
      expect(Array.isArray(toolMsg.content) ? toolMsg.content.length : 0).toBe(3);
      expect(history.getEvents().filter((e) => e.type === "agent.message")).toHaveLength(1);
      expect(history.getEvents().filter((e) => e.type === "agent.thinking")).toHaveLength(1);
    });
  });

  it("derives pending calls and active outcomes from SQLite events without cf_agents_state shadow fields", async () => {
    const id = env.SESSION_DO.idFromName(`proj-shadow-free-${crypto.randomUUID()}`);
    const stub = env.SESSION_DO.get(id);

    await runInDurableObject(stub, async (_instance: SessionDO, state) => {
      const sql = state.storage.sql;
      ensureEventLogSchema(sql);
      const index = new SessionProjectionDoIndex(sql, { workspaceId: "ws", sessionId: "sess_shadow" });
      index.ensureSchema();

      sql.exec(
        "INSERT INTO events (type, data, processed_at, session_thread_id) VALUES (?, ?, ?, ?)",
        "user.define_outcome",
        JSON.stringify({
          type: "user.define_outcome",
          id: "evt_out_1",
          outcome_id: "outc_1",
          description: "Ship projection",
          max_iterations: 3,
        }),
        1000,
        PRIMARY_SESSION_THREAD_ID,
      );
      sql.exec(
        "INSERT INTO events (type, data, processed_at, session_thread_id) VALUES (?, ?, ?, ?)",
        "user.message",
        JSON.stringify({ type: "user.message", id: "evt_u1", content: [{ type: "text", text: "go" }] }),
        1010,
        PRIMARY_SESSION_THREAD_ID,
      );
      expect(index.getActiveOutcome(PRIMARY_SESSION_THREAD_ID)).toEqual({
        outcome: { outcome_id: "outc_1", description: "Ship projection", max_iterations: 3 },
        iteration: 0,
      });

      sql.exec(
        "INSERT INTO events (type, data, processed_at, session_thread_id) VALUES (?, ?, ?, ?)",
        "span.outcome_evaluation_end",
        JSON.stringify({
          type: "span.outcome_evaluation_end",
          outcome_id: "outc_1",
          result: "needs_revision",
          iteration: 0,
          explanation: "add test",
          feedback: "add test",
        }),
        1020,
        PRIMARY_SESSION_THREAD_ID,
      );
      sql.exec(
        "INSERT INTO events (type, data, processed_at, session_thread_id) VALUES (?, ?, ?, ?)",
        "user.message",
        JSON.stringify({
          type: "user.message",
          content: [{ type: "text", text: '<outcome_feedback iteration="0">\nadd test\n</outcome_feedback>' }],
        }),
        1025,
        PRIMARY_SESSION_THREAD_ID,
      );
      expect(index.getActiveOutcome(PRIMARY_SESSION_THREAD_ID)).toEqual({
        outcome: { outcome_id: "outc_1", description: "Ship projection", max_iterations: 3 },
        iteration: 1,
      });
      expect(index.getOutcomeEvaluations(PRIMARY_SESSION_THREAD_ID)).toHaveLength(1);

      sql.exec(
        "INSERT INTO events (type, data, processed_at, session_thread_id) VALUES (?, ?, ?, ?)",
        "agent.custom_tool_use",
        JSON.stringify({ type: "agent.custom_tool_use", id: "ctu_1", name: "deploy", input: { env: "prod" } }),
        1030,
        PRIMARY_SESSION_THREAD_ID,
      );
      sql.exec(
        "INSERT INTO events (type, data, processed_at, session_thread_id) VALUES (?, ?, ?, ?)",
        "agent.tool_use",
        JSON.stringify({ type: "agent.tool_use", id: "tu_static_ask", name: "bash", input: { command: "ls" } }),
        1035,
        PRIMARY_SESSION_THREAD_ID,
      );
      sql.exec(
        "INSERT INTO events (type, data, processed_at, session_thread_id) VALUES (?, ?, ?, ?)",
        "agent.mcp_tool_use",
        JSON.stringify({
          type: "agent.mcp_tool_use",
          id: "tu_mcp_deny",
          name: "mcp_github_issue",
          evaluated_permission: "ask",
          input: { repo: "a/b" },
        }),
        1036,
        PRIMARY_SESSION_THREAD_ID,
      );
      sql.exec(
        "INSERT INTO events (type, data, processed_at, session_thread_id) VALUES (?, ?, ?, ?)",
        "session.status_idle",
        JSON.stringify({
          type: "session.status_idle",
          stop_reason: { type: "requires_action", event_ids: ["ctu_1", "tu_static_ask", "tu_mcp_deny"] },
        }),
        1040,
        PRIMARY_SESSION_THREAD_ID,
      );

      expect(index.getPendingToolCalls(PRIMARY_SESSION_THREAD_ID)).toEqual([
        { toolCallId: "ctu_1", toolName: "deploy", args: { env: "prod" }, execution: "client" },
        { toolCallId: "tu_static_ask", toolName: "bash", args: { command: "ls" }, execution: "client" },
        { toolCallId: "tu_mcp_deny", toolName: "mcp_github_issue", args: { repo: "a/b" }, execution: "client" },
      ]);

      // user.tool_confirmation allow -> promotes call to worker execution; deny -> removes while lookup still works
      sql.exec(
        "INSERT INTO events (type, data, processed_at, session_thread_id) VALUES (?, ?, ?, ?)",
        "user.tool_confirmation",
        JSON.stringify({ type: "user.tool_confirmation", tool_use_id: "tu_static_ask", result: "allow" }),
        1050,
        PRIMARY_SESSION_THREAD_ID,
      );
      sql.exec(
        "INSERT INTO events (type, data, processed_at, session_thread_id) VALUES (?, ?, ?, ?)",
        "user.tool_confirmation",
        JSON.stringify({ type: "user.tool_confirmation", tool_use_id: "tu_mcp_deny", result: "deny" }),
        1051,
        PRIMARY_SESSION_THREAD_ID,
      );

      expect(index.getPendingToolCalls(PRIMARY_SESSION_THREAD_ID)).toEqual([
        { toolCallId: "ctu_1", toolName: "deploy", args: { env: "prod" }, execution: "client" },
        { toolCallId: "tu_static_ask", toolName: "bash", args: { command: "ls" }, execution: "worker" },
      ]);
      expect(index.lookupToolUseCall("tu_mcp_deny")).toEqual({
        toolName: "mcp_github_issue",
        args: { repo: "a/b" },
      });

      // rebuild() drops projection tables and reconstructs identically from events alone
      index.rebuild();
      expect(index.getPendingToolCalls(PRIMARY_SESSION_THREAD_ID)).toEqual([
        { toolCallId: "ctu_1", toolName: "deploy", args: { env: "prod" }, execution: "client" },
        { toolCallId: "tu_static_ask", toolName: "bash", args: { command: "ls" }, execution: "worker" },
      ]);
      expect(index.getActiveOutcome(PRIMARY_SESSION_THREAD_ID)?.iteration).toBe(1);

      // markParkedWorkerCalls / unparkCall / dismissActiveOutcome
      index.unparkCall(PRIMARY_SESSION_THREAD_ID, "tu_static_ask");
      expect(index.getPendingToolCalls(PRIMARY_SESSION_THREAD_ID).map((p) => p.toolCallId)).toEqual(["ctu_1"]);

      index.dismissActiveOutcome(PRIMARY_SESSION_THREAD_ID);
      expect(index.getActiveOutcome(PRIMARY_SESSION_THREAD_ID)).toBeNull();

      sql.exec(
        "INSERT INTO events (type, data, processed_at, session_thread_id) VALUES (?, ?, ?, ?)",
        "user.define_outcome",
        JSON.stringify({
          type: "user.define_outcome",
          id: "evt_out_2",
          outcome_id: "outc_2",
          description: "Second goal",
        }),
        1060,
        PRIMARY_SESSION_THREAD_ID,
      );
      expect(index.getActiveOutcome(PRIMARY_SESSION_THREAD_ID)?.outcome.outcome_id).toBe("outc_2");

      sql.exec(
        "INSERT INTO events (type, data, processed_at, session_thread_id) VALUES (?, ?, ?, ?)",
        "span.outcome_evaluation_end",
        JSON.stringify({
          type: "span.outcome_evaluation_end",
          outcome_id: "outc_2",
          result: "satisfied",
          iteration: 0,
          explanation: "all good",
        }),
        1070,
        PRIMARY_SESSION_THREAD_ID,
      );
      expect(index.getActiveOutcome(PRIMARY_SESSION_THREAD_ID)).toBeNull();
      expect(index.getOutcomeEvaluations(PRIMARY_SESSION_THREAD_ID)).toHaveLength(2);
    });
  });
});
