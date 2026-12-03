import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { confirmedBashModel, parallelReadModel } from "../../packages/agent-harness/test/durable-worker-models";
import { PiHarness } from "../../packages/agent-harness/src/pi-loop";
import { registerHarness } from "../../packages/agent-harness/src/registry";
import type { HarnessContext } from "../../packages/agent-harness/src/interface";
import { ensureModelCards } from "./_model-cards";

beforeAll(() => ensureModelCards(["cf-durable-worker-model"]));

async function request(path: string, body?: unknown) {
  const response = await exports.default.fetch(
    new Request("http://localhost" + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        "x-api-key": "test-key",
        "content-type": "application/json",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const value = await response.json();
  expect(response.ok, `${path} (${response.status}): ${JSON.stringify(value)}`).toBe(true);
  return value as any;
}

async function sessionHistory(sessionId: string) {
  return (await request(`/v1/sessions/${sessionId}/events?limit=1000&order=asc`)).data as any[];
}

async function settled(sessionId: string): Promise<boolean> {
  const execRow = await env.MAIN_DB.prepare(
    "SELECT COUNT(*) AS n FROM managed_session_executions WHERE session_id = ? AND state IN ('queued', 'running')",
  ).bind(sessionId).first<{ n: number }>();
  const toolRow = await env.MAIN_DB.prepare(
    "SELECT COUNT(*) AS n FROM managed_tool_requests WHERE session_id = ? AND state IN ('queued', 'claimed')",
  ).bind(sessionId).first<{ n: number }>();
  return Number(execRow?.n ?? 0) === 0 && Number(toolRow?.n ?? 0) === 0;
}

describe("Cloudflare durable tool worker end-to-end", () => {
  it("forbids direct SandboxPort I/O on SessionDO model turns, runs parallel reads concurrently, and publishes results in admission order", async () => {
    let inFlightReads = 0;
    let peakReads = 0;
    let releaseBoth!: () => void;
    const bothEntered = new Promise<void>((resolve) => { releaseBoth = resolve; });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const completionOrder: string[] = [];
    const dispatcherSandboxErrors: string[] = [];

    const { faux, models, seenMessages } = parallelReadModel();

    const harnessId = `cf-durable-parallel-${crypto.randomUUID()}`;
    registerHarness(harnessId, () => ({
      async run(ctx: HarnessContext) {
        if (dispatcherSandboxErrors.length === 0) {
          try {
            await ctx.runtime.sandbox.exec("echo forbidden");
          } catch (error) {
            dispatcherSandboxErrors.push(error instanceof Error ? error.message : String(error));
          }
        }
        await new PiHarness().run({
          ...ctx,
          pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
        });
      },
    }));

    const agent = await request("/v1/agents", {
      name: harnessId,
      model: "cf-durable-worker-model",
      system: "Read files.",
      _oma: { harness: harnessId },
      tools: [{ type: "agent_toolset_20260401" }],
    });
    const environment = await request("/v1/environments", {
      name: harnessId,
      config: { type: "cloud" },
    });
    const session = await request("/v1/sessions", {
      agent: { type: "agent", id: agent.id, version: agent.version },
      environment_id: environment.id,
    });

    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(JSON.stringify(["default", session.id])));
    await runInDurableObject(stub, async (instance: any) => {
      await instance._sandboxWarm;
      instance.ensureSandboxCreated();
      const state = instance.portsSandbox.state;
      const original = state.options.executor;
      const wrap = (target: any) => new Proxy(target, {
        get(obj, key) {
          if (key === "readFile") {
            return async (filePath: string, ...args: any[]) => {
              if (filePath !== "/workspace/a.txt" && filePath !== "/workspace/b.txt") {
                return obj.readFile(filePath, ...args);
              }
              inFlightReads += 1;
              peakReads = Math.max(peakReads, inFlightReads);
              if (inFlightReads >= 2) releaseBoth();
              try {
                await bothEntered;
                if (filePath === "/workspace/a.txt") {
                  await firstGate;
                  completionOrder.push("a");
                  return "cf-alpha";
                }
                completionOrder.push("b");
                releaseFirst();
                return "cf-beta";
              } finally {
                inFlightReads -= 1;
              }
            };
          }
          const value = Reflect.get(obj, key, obj);
          return typeof value === "function" ? value.bind(obj) : value;
        },
      });
      state.options.executor = (...args: any[]) => wrap(original(...args));
      if (state.current) state.current.executor = wrap(state.current.executor);
    });

    try {
      await request(`/v1/sessions/${session.id}/events`, {
        events: [{ type: "user.message", content: [{ type: "text", text: "Read both." }] }],
      });
      await expect.poll(
        async () => (await settled(session.id)) && (await sessionHistory(session.id)).some(
          (e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn",
        ),
        { timeout: 20_000 },
      ).toBe(true);

      expect(dispatcherSandboxErrors).toHaveLength(1);
      expect(dispatcherSandboxErrors[0]).toMatch(/Model dispatcher must not invoke SandboxPort/i);
      expect(peakReads).toBe(2);
      expect(completionOrder).toEqual(["b", "a"]);

      const events = await sessionHistory(session.id);
      expect(events.filter((e) => e.type === "user.tool_result").map((e) => e.tool_use_id)).toEqual([
        "cf_read_1",
        "cf_read_2",
      ]);
      expect(events.filter((e) => e.type === "agent.tool_result").map((e) => e.tool_use_id)).toEqual([
        "cf_read_1",
        "cf_read_2",
      ]);
      // Continuous running status across worker continuation (no duplicate session.status_running).
      expect(events.filter((e) => e.type === "session.status_running")).toHaveLength(1);
      expect(JSON.stringify(seenMessages[0])).toContain("cf-alpha");
      expect(JSON.stringify(seenMessages[0])).toContain("cf-beta");
    } finally {
      releaseFirst();
    }
  }, 45_000);

  it("routes always_ask allow confirmations through the durable D1 tool worker", async () => {
    const { faux, models } = confirmedBashModel();

    const harnessId = `cf-durable-confirm-${crypto.randomUUID()}`;
    registerHarness(harnessId, () => ({
      async run(ctx: HarnessContext) {
        await new PiHarness().run({
          ...ctx,
          pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
        });
      },
    }));

    const agent = await request("/v1/agents", {
      name: harnessId,
      model: "cf-durable-worker-model",
      system: "Run bash.",
      _oma: { harness: harnessId },
      tools: [{
        type: "agent_toolset_20260401",
        configs: [{ name: "bash", enabled: true, permission_policy: { type: "always_ask" } }],
      }],
    });
    const environment = await request("/v1/environments", {
      name: harnessId,
      config: { type: "cloud" },
    });
    const session = await request("/v1/sessions", {
      agent: { type: "agent", id: agent.id, version: agent.version },
      environment_id: environment.id,
    });

    await request(`/v1/sessions/${session.id}/events`, {
      events: [{ type: "user.message", content: [{ type: "text", text: "Run it." }] }],
    });
    await expect.poll(
      async () => (await settled(session.id)) && (await sessionHistory(session.id)).some(
        (e) => e.type === "session.status_idle" && e.stop_reason?.type === "requires_action",
      ),
      { timeout: 20_000 },
    ).toBe(true);

    const beforeConfirm = await env.MAIN_DB.prepare(
      "SELECT COUNT(*) AS n FROM managed_tool_requests WHERE session_id = ?",
    ).bind(session.id).first<{ n: number }>();
    expect(Number(beforeConfirm?.n ?? 0)).toBe(0);

    await request(`/v1/sessions/${session.id}/events`, {
      events: [{ type: "user.tool_confirmation", tool_use_id: "cf_ask_1", result: "allow" }],
    });
    await expect.poll(
      async () => (await settled(session.id)) && (await sessionHistory(session.id)).some(
        (e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn",
      ),
      { timeout: 20_000 },
    ).toBe(true);

    const rows = await env.MAIN_DB.prepare(
      "SELECT tool_use_id, tool_name, state, result_json FROM managed_tool_requests WHERE session_id = ?",
    ).bind(session.id).all<{ tool_use_id: string; tool_name: string; state: string; result_json: string | null }>();
    expect(rows.results).toEqual([
      expect.objectContaining({
        tool_use_id: "cf_ask_1",
        tool_name: "bash",
        state: "completed",
      }),
    ]);
    expect(Boolean(JSON.parse(rows.results[0]!.result_json ?? "{}").publishedAt)).toBe(true);
    const events = await sessionHistory(session.id);
    expect(events.some((e) => e.type === "user.tool_result" && e.tool_use_id === "cf_ask_1")).toBe(true);
    expect(events.some((e) => e.type === "agent.tool_result" && e.tool_use_id === "cf_ask_1")).toBe(true);
  }, 45_000);
});
