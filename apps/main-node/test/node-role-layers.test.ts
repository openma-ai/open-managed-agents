import { describe, expect, it } from "vitest";
import { loadNodeConfig, NodeConfigError } from "../src/config.js";
import {
  createNodeRoleSupervisor,
  NodeProjectionSlotRunner,
  parseNodeRole,
  resolveNodeRoleCapabilities,
} from "@open-managed-agents/control-plane-node";
import {
  createBetterSqlite3SqlClient,
  isSqlClient,
} from "@open-managed-agents/sql-client";
import {
  InProcessWakeScheduler,
  PRIMARY_SESSION_THREAD_ID,
} from "@open-managed-agents/session-runtime-contract/projection";
import {
  sessionProjectionSchema,
  SqlSessionProjectionStore,
} from "@open-managed-agents/managed-agents-adapters-sql";

describe("Node role Effect layers & SqlClient unification (ADR 0019)", () => {
  it("parses OMA_ROLE in loadNodeConfig and rejects unknown roles", () => {
    const baseEnv = {
      MEMORY_BLOB_DIR: "/tmp/oma-test-mem",
    };
    expect(loadNodeConfig(baseEnv).role).toBe("all");
    expect(loadNodeConfig({ ...baseEnv, OMA_ROLE: "control-plane" }).role).toBe("control-plane");
    expect(loadNodeConfig({ ...baseEnv, OMA_ROLE: "brain" }).role).toBe("brain");
    expect(loadNodeConfig({ ...baseEnv, OMA_ROLE: "tool" }).role).toBe("tool");
    expect(parseNodeRole("  BRAIN ")).toBe("brain");
    expect(() => loadNodeConfig({ ...baseEnv, OMA_ROLE: "invalid-role" })).toThrow(NodeConfigError);
  });

  it("maps each role to exact plane capabilities", () => {
    expect(resolveNodeRoleCapabilities("all")).toEqual({
      role: "all",
      http: true,
      brain: true,
      tool: true,
      scheduler: true,
    });
    expect(resolveNodeRoleCapabilities("control-plane")).toEqual({
      role: "control-plane",
      http: true,
      brain: false,
      tool: false,
      scheduler: true,
    });
    expect(resolveNodeRoleCapabilities("brain")).toEqual({
      role: "brain",
      http: false,
      brain: true,
      tool: false,
      scheduler: false,
    });
    expect(resolveNodeRoleCapabilities("tool")).toEqual({
      role: "tool",
      http: false,
      brain: false,
      tool: true,
      scheduler: false,
    });
  });

  it("acquires only role-enabled Effect Layers and stops them in reverse LIFO order", async () => {
    const trace = async (role: "all" | "control-plane" | "brain" | "tool") => {
      const log: string[] = [];
      const sup = createNodeRoleSupervisor(role, {
        tool: {
          name: "tool",
          start: () => { log.push("start:tool"); },
          stop: () => { log.push("stop:tool"); },
        },
        brain: [
          {
            name: "brain_exec",
            start: () => { log.push("start:brain_exec"); },
            stop: () => { log.push("stop:brain_exec"); },
          },
          {
            name: "brain_env",
            start: () => { log.push("start:brain_env"); },
            stop: () => { log.push("stop:brain_env"); },
          },
        ],
        scheduler: {
          name: "scheduler",
          start: () => { log.push("start:scheduler"); },
          stop: () => { log.push("stop:scheduler"); },
        },
      });
      await sup.start();
      await sup.stop();
      return log;
    };

    expect(await trace("all")).toEqual([
      "start:tool",
      "start:brain_exec",
      "start:brain_env",
      "start:scheduler",
      "stop:scheduler",
      "stop:brain_env",
      "stop:brain_exec",
      "stop:tool",
    ]);
    expect(await trace("control-plane")).toEqual([
      "start:scheduler",
      "stop:scheduler",
    ]);
    expect(await trace("brain")).toEqual([
      "start:brain_exec",
      "start:brain_env",
      "stop:brain_env",
      "stop:brain_exec",
    ]);
    expect(await trace("tool")).toEqual([
      "start:tool",
      "stop:tool",
    ]);
  });

  it("rolls back already-started planes when a later plane start fails", async () => {
    const log: string[] = [];
    const sup = createNodeRoleSupervisor("all", {
      tool: {
        name: "tool",
        start: () => { log.push("start:tool"); },
        stop: () => { log.push("stop:tool"); },
      },
      brain: [
        {
          name: "brain_exec",
          start: async () => {
            log.push("start:brain_exec");
            throw new Error("boom");
          },
          stop: () => { log.push("stop:brain_exec"); },
        },
      ],
      scheduler: {
        name: "scheduler",
        start: () => { log.push("start:scheduler"); },
        stop: () => { log.push("stop:scheduler"); },
      },
    });

    await expect(sup.start()).rejects.toThrow("boom");
    expect(log).toEqual(["start:tool", "start:brain_exec", "stop:tool"]);
  });

  it("runs NodeProjectionSlotRunner on RuntimeSlotRunner over real SQLite projection store", async () => {
    const sql = await createBetterSqlite3SqlClient(":memory:");
    expect(isSqlClient(sql)).toBe(true);

    await sql.exec(sessionProjectionSchema);
    const store = new SqlSessionProjectionStore(sql, { dialect: "sqlite" });
    await store.applyEvents(
      {
        workspaceId: "ws_role",
        sessionId: "sess_role_1",
        threadId: PRIMARY_SESSION_THREAD_ID,
      },
      [{ seq: 1, id: "evt_1", type: "user.message", processedAtMs: 1_000 }],
    );

    const wakeScheduler = new InProcessWakeScheduler();
    const executed: string[] = [];
    const runner = new NodeProjectionSlotRunner({
      ownerId: "node-brain-1",
      maxSlots: 2,
      projectionStore: store,
      wakeScheduler,
      nowMs: () => 2_000,
      executeStep: async (projection) => {
        executed.push(`${projection.thread.sessionId}:${projection.thread.readyKind}`);
        return { nextReadyKind: "none", nextReadyAtMs: null };
      },
    });

    const pass = await runner.drainOnce();
    const metrics = await runner.getMetrics();
    await runner.stop();

    expect(pass).toEqual({ claimed: 1, hasMoreHint: false });
    expect(executed).toEqual(["sess_role_1:model"]);
    expect(metrics.completedTotal).toBe(1);
    expect(metrics.inFlight).toBe(0);
  });
});
