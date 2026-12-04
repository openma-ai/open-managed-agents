import { describe, expect, it } from "vitest";
import { createBetterSqlite3SqlClient } from "@open-managed-agents/sql-client";
import { SqlSessionProjectionStore, sessionProjectionSchema } from "@open-managed-agents/managed-agents-adapters-sql";
import {
  InProcessWakeScheduler,
  decideSessionStep,
} from "@open-managed-agents/session-runtime-contract/projection";
import {
  IncrementalWireProjection,
  NodeProjectionSlotRunner,
} from "@open-managed-agents/control-plane-node";

describe("NodeProjectionSlotRunner & IncrementalWireProjection (ADR 0018)", () => {
  it("drives ready threads through held-tool parking and external callback resume over SQLite projection store", async () => {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    try {
      await sql.exec(sessionProjectionSchema);
      const store = new SqlSessionProjectionStore(sql, { dialect: "sqlite" });
      const wakes = new InProcessWakeScheduler();
      const scope = { workspaceId: "ws_1", sessionId: "sess_node_slot", threadId: "sthr_primary" };

      await store.applyEvents(scope, [
        { seq: 1, type: "user.message", processedAtMs: 1_000 },
      ]);

      const executedPhases: string[] = [];
      const runner = new NodeProjectionSlotRunner({
        ownerId: "node-runner-1",
        maxSlots: 2,
        projectionStore: store,
        wakeScheduler: wakes,
        executeStep: async (projection) => {
          executedPhases.push(`seq=${projection.thread.appliedSeq}:ready=${projection.thread.readyKind}`);
          if (projection.thread.appliedSeq === 1) {
            // Model invokes a long-running tool and parks it with agent.tool_held.
            await store.applyEvents(scope, [
              { seq: 2, id: "tu_job", type: "agent.tool_use", name: "deploy_job" },
              { seq: 3, type: "agent.tool_held", tool_use_id: "tu_job", external_handle: "job_42" },
            ]);
            return { nextReadyKind: "none", nextReadyAtMs: null };
          }
          // Resumed after held tool completed: close turn.
          await store.applyEvents(scope, [
            { seq: 5, type: "agent.message" },
            { seq: 6, type: "session.status_idle", stop_reason: { type: "end_turn" } },
          ]);
          return { nextReadyKind: "none", nextReadyAtMs: null };
        },
      });

      // Step 1: drainOnce executes initial model call and parks on held tool.
      const pass1 = await runner.drainOnce();
      expect(pass1.claimed).toBe(1);
      const parked = await store.load(scope);
      expect(parked?.thread.phase).toBe("parked_worker");
      expect(decideSessionStep(parked!)).toEqual({
        type: "await_tools",
        threadId: "sthr_primary",
        workerCallIds: [],
        heldCallIds: ["tu_job"],
      });

      // No ready work while tool is held.
      const passIdle = await runner.drainOnce();
      expect(passIdle.claimed).toBe(0);

      // Step 2: external completion lands and wakes the slot runner.
      await store.applyEvents(scope, [
        { seq: 4, type: "agent.tool_result", tool_use_id: "tu_job", processedAtMs: 2_000 },
      ]);
      const pass2 = await runner.drainOnce();
      expect(pass2.claimed).toBe(1);

      const finalState = await store.load(scope);
      expect(finalState?.thread.phase).toBe("idle");
      expect(finalState?.thread.lastIdleStopReasonType).toBe("end_turn");
      expect(finalState?.openCalls.size).toBe(0);
      expect(executedPhases).toEqual([
        "seq=1:ready=model",
        "seq=4:ready=model",
      ]);
    } finally {
      await sql.close?.();
    }
  });

  it("folds wire events incrementally and reports workerIds, clientIds, and heldIds", () => {
    const proj = new IncrementalWireProjection({ workspaceId: "ws_1", sessionId: "sess_inc" });
    const events: Array<{ type: string; [key: string]: unknown }> = [
      { type: "user.message" },
      { type: "session.status_running" },
      { id: "tu_1", type: "agent.tool_use", name: "read" },
      { id: "ct_1", type: "agent.custom_tool_use", name: "confirm" },
    ];
    expect(proj.openCalls(events)).toEqual({
      workerIds: ["tu_1"],
      clientIds: ["ct_1"],
      turnCustomIds: ["ct_1"],
      heldIds: [],
    });

    // Holding tu_1 transitions it into heldIds without re-scanning earlier events.
    events.push({ type: "agent.tool_held", tool_use_id: "tu_1", external_handle: "ext_9" });
    const afterHold = proj.openCalls(events);
    expect(afterHold.heldIds).toEqual(["tu_1"]);
    expect(afterHold.clientIds).toEqual(["ct_1"]);

    // Closing both clears all open calls.
    events.push(
      { type: "agent.tool_result", tool_use_id: "tu_1" },
      { type: "user.custom_tool_result", custom_tool_use_id: "ct_1" },
    );
    expect(proj.openCalls(events)).toEqual({
      workerIds: [],
      clientIds: [],
      turnCustomIds: ["ct_1"],
      heldIds: [],
    });
  });
});
