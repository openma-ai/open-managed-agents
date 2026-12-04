import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import {
  confirmedBashModel,
  egressFollowupModel,
  evictionRecoveryModel,
  outcomeRevisionModel,
  parallelReadModel,
} from "../../packages/agent-harness/test/durable-worker-models";
import { PiHarness } from "../../packages/agent-harness/src/pi-loop";
import { registerHarness } from "../../packages/agent-harness/src/registry";
import type { HarnessContext } from "../../packages/agent-harness/src/interface";
import { authenticateSandboxTokenSha256 } from "../../packages/sandbox-gateway/src/index";
import { cfSandboxTokenStore } from "../../apps/main/src/lib/cf-sandbox-token-store";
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
  const text = await response.text();
  const value = text ? JSON.parse(text) : undefined;
  expect(response.ok, `${path} (${response.status}): ${text}`).toBe(true);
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

  it("accepts mid-turn user.message (202), issues verifiable egress token on parked tool worker, and forwards auxModel", async () => {
    let readEntered!: () => void;
    const toolInFlight = new Promise<void>((resolve) => { readEntered = resolve; });
    let releaseRead!: () => void;
    const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
    let auxModelCalls = 0;

    const { faux, models } = egressFollowupModel();

    const harnessId = `cf-durable-egress-${crypto.randomUUID()}`;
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
      system: "Read file.",
      _oma: { harness: harnessId, aux_model: "cf-durable-worker-model" },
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
      const origResolveAux = instance.resolveAuxModel.bind(instance);
      instance.resolveAuxModel = async (ag: any) => {
        auxModelCalls += 1;
        return origResolveAux(ag);
      };
      const state = instance.portsSandbox.state;
      const original = state.options.executor;
      const wrap = (target: any) => new Proxy(target, {
        get(obj, key) {
          if (key === "readFile") {
            return async (filePath: string, ...args: any[]) => {
              if (filePath !== "/workspace/egress.txt") return obj.readFile(filePath, ...args);
              readEntered();
              await readGate;
              return "egress-ok";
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
        events: [{ type: "user.message", content: [{ type: "text", text: "Read egress.txt" }] }],
      });
      await toolInFlight;

      // 1. Mid-turn user.message while worker tool is running MUST be accepted (200/202, never 400 requires_action).
      const midRes = await exports.default.fetch(
        new Request(`http://localhost/v1/sessions/${session.id}/events`, {
          method: "POST",
          headers: { "x-api-key": "test-key", "content-type": "application/json" },
          body: JSON.stringify({
            events: [{ type: "user.message", content: [{ type: "text", text: "Queued follow-up" }] }],
          }),
        }),
      );
      expect([200, 202]).toContain(midRes.status);

      // 2. While the tool executes in the parked worker, managed_tool_requests holds a live egress token hash!
      const claimedRow = await env.MAIN_DB.prepare(
        "SELECT state, sandbox_token_hashes FROM managed_tool_requests WHERE session_id = ? AND tool_use_id = 'cf_egress_read'",
      ).bind(session.id).first<{ state: string; sandbox_token_hashes: string | null }>();
      expect(claimedRow?.state).toBe("claimed");
      const hashes = JSON.parse(claimedRow?.sandbox_token_hashes ?? "[]") as Array<{ h: string; s: string }>;
      expect(hashes).toHaveLength(1);
      expect(hashes[0]!.s).toBe("egress");
      const egressAuth = await authenticateSandboxTokenSha256(cfSandboxTokenStore(env), {
        sessionId: session.id,
        tokenSha256: hashes[0]!.h,
        channel: "egress",
      });
      expect(egressAuth.type).toBe("accepted");
      const modelAuth = await authenticateSandboxTokenSha256(cfSandboxTokenStore(env), {
        sessionId: session.id,
        tokenSha256: hashes[0]!.h,
        channel: "model",
      });
      expect(modelAuth.type).toBe("rejected");

      releaseRead();

      await expect.poll(
        async () => (await settled(session.id))
          && (await sessionHistory(session.id)).filter(
            (e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn",
          ).length >= 2,
        { timeout: 20_000 },
      ).toBe(true);

      // 3. Token hash is cleared immediately on completion and auxModel was resolved on both model & tool worker.
      const completedRow = await env.MAIN_DB.prepare(
        "SELECT state, sandbox_token_hashes, published_at_ms FROM managed_tool_requests WHERE session_id = ? AND tool_use_id = 'cf_egress_read'",
      ).bind(session.id).first<{ state: string; sandbox_token_hashes: string | null; published_at_ms: number | null }>();
      expect(completedRow?.state).toBe("completed");
      expect(completedRow?.sandbox_token_hashes).toBeNull();
      expect(completedRow?.published_at_ms).not.toBeNull();
      const afterComplete = await authenticateSandboxTokenSha256(cfSandboxTokenStore(env), {
        sessionId: session.id,
        tokenSha256: hashes[0]!.h,
        channel: "egress",
      });
      expect(afterComplete.type).toBe("rejected");
      // 1+ calls on model turns + 1 call inside SessionToolDispatchController.execute()
      expect(auxModelCalls).toBeGreaterThanOrEqual(3);
    } finally {
      releaseRead();
    }
  }, 45_000);

  it("recovers queued D1 tool requests after DO restart via alarm() and cancels D1 rows on cold user.interrupt", async () => {
    const { faux, models, seenMessages } = evictionRecoveryModel();

    const harnessId = `cf-durable-evict-${crypto.randomUUID()}`;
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
      system: "Recover cleanly.",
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
    const now = Date.now();
    // Simulate a DO evicted right after enqueuing a durable tool request:
    // history has an open agent.tool_use, D1 has the queued row, and _toolDispatchController is undefined.
    await env.MAIN_DB.prepare(
      `INSERT INTO managed_tool_requests
        (id, idempotency_key, workspace_id, session_id, session_thread_id, tool_use_id, tool_name, args_json, concurrency, resource_key, created_at_ms, available_at_ms, state, attempt_count, revision)
       VALUES (?, ?, 'default', ?, 'sthr_primary', 'cf_evict_read', 'read', ?, 'parallel_safe', 'file:/workspace/evict.txt', ?, ?, 'queued', 0, 1)`,
    ).bind(
      `${session.id}:tool:cf_evict_read`,
      `${session.id}:tool:cf_evict_read`,
      session.id,
      JSON.stringify({ file_path: "/workspace/evict.txt" }),
      now,
      now,
    ).run();

    await runInDurableObject(stub, async (instance: any) => {
      await instance._sandboxWarm;
      instance.ensureSandboxCreated();
      const state = instance.portsSandbox.state;
      const original = state.options.executor;
      const wrap = (target: any) => new Proxy(target, {
        get(obj, key) {
          if (key === "readFile") {
            return async (filePath: string, ...args: any[]) =>
              filePath === "/workspace/evict.txt" ? "post-eviction-data" : obj.readFile(filePath, ...args);
          }
          const value = Reflect.get(obj, key, obj);
          return typeof value === "function" ? value.bind(obj) : value;
        },
      });
      state.options.executor = (...args: any[]) => wrap(original(...args));
      if (state.current) state.current.executor = wrap(state.current.executor);

      const history = instance.openHistory();
      history.append({ type: "user.message", id: "sevt_evict_u", content: [{ type: "text", text: "Read evict.txt" }] });
      history.append({ type: "session.status_running", id: "sevt_evict_run" });
      history.append({ type: "agent.tool_use", id: "cf_evict_read", name: "read", input: { file_path: "/workspace/evict.txt" } });
      instance.setState({
        ...instance.state,
        pending_tool_calls: [{
          toolCallId: "cf_evict_read",
          toolName: "read",
          args: { file_path: "/workspace/evict.txt" },
          execution: "worker",
        }],
      });
      instance._toolDispatchController = undefined;
      await instance.alarm();
    });

    await expect.poll(
      async () => (await settled(session.id)) && (await sessionHistory(session.id)).some(
        (e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn",
      ),
      { timeout: 20_000 },
    ).toBe(true);
    expect(JSON.stringify(seenMessages[0])).toContain("post-eviction-data");

    // Cold user.interrupt (when _toolDispatchController is undefined) MUST still cancel open D1 rows.
    const t2 = Date.now();
    await env.MAIN_DB.prepare(
      `INSERT INTO managed_tool_requests
        (id, idempotency_key, workspace_id, session_id, session_thread_id, tool_use_id, tool_name, args_json, concurrency, resource_key, created_at_ms, available_at_ms, state, attempt_count, revision)
       VALUES (?, ?, 'default', ?, 'sthr_primary', 'cf_cold_cancel', 'bash', ?, 'exclusive', NULL, ?, ?, 'queued', 0, 1)`,
    ).bind(
      `${session.id}:tool:cf_cold_cancel`,
      `${session.id}:tool:cf_cold_cancel`,
      session.id,
      JSON.stringify({ command: "sleep 60" }),
      t2,
      t2,
    ).run();
    await runInDurableObject(stub, async (instance: any) => {
      instance._toolDispatchController = undefined;
    });
    await request(`/v1/sessions/${session.id}/events`, {
      events: [{ type: "user.interrupt" }],
    });
    const cancelled = await env.MAIN_DB.prepare(
      "SELECT state FROM managed_tool_requests WHERE id = ?",
    ).bind(`${session.id}:tool:cf_cold_cancel`).first<{ state: string }>();
    expect(cancelled?.state).toBe("cancelled");
  }, 45_000);

  it("suspends CF user.define_outcome revision when revision parks on a durable tool call and resumes at iteration 1", async () => {
    const { faux, models } = outcomeRevisionModel();

    const harnessId = `cf-durable-outcome-${crypto.randomUUID()}`;
    registerHarness(harnessId, () => ({
      async run(ctx: HarnessContext) {
        await new PiHarness().run({
          ...ctx,
          pi: { models, model: faux.getModel(), thinkingLevel: "off", speed: "standard" },
        });
      },
    }));

    const agent = await request("/v1/oma/agents", {
      name: harnessId,
      model: "cf-durable-worker-model",
      system: "Check marker.",
      _oma: { harness: harnessId },
      tools: [{ type: "agent_toolset_20260401" }],
    });
    const environment = await request("/v1/oma/environments", {
      name: harnessId,
      config: { type: "cloud" },
    });
    const session = await request("/v1/oma/sessions", {
      agent: agent.id,
      environment_id: environment.id,
    });

    const stub = env.SESSION_DO.get(env.SESSION_DO.idFromName(session.id));
    await runInDurableObject(stub, async (instance: any) => {
      await instance._sandboxWarm;
      instance.ensureSandboxCreated();
      const state = instance.portsSandbox.state;
      const original = state.options.executor;
      const wrap = (target: any) => new Proxy(target, {
        get(obj, key) {
          if (key === "readFile") {
            return async (filePath: string, ...args: any[]) =>
              filePath === "/workspace/marker.txt" ? "CF_OUTCOME_MARKER_OK" : obj.readFile(filePath, ...args);
          }
          const value = Reflect.get(obj, key, obj);
          return typeof value === "function" ? value.bind(obj) : value;
        },
      });
      state.options.executor = (...args: any[]) => wrap(original(...args));
      if (state.current) state.current.executor = wrap(state.current.executor);
    });

    await request(`/v1/oma/sessions/${session.id}/events`, {
      events: [{
        type: "user.define_outcome",
        description: "Include the marker from /workspace/marker.txt.",
        verifier: { type: "verifiable", scorer: "agentMessageContains", opts: { target: "CF_OUTCOME_MARKER_OK" } },
        max_iterations: 3,
      }],
    });
    await request(`/v1/oma/sessions/${session.id}/events`, {
      events: [{ type: "user.message", content: [{ type: "text", text: "Check marker." }] }],
    });
    const omaEvents = async () => {
      const res = await stub.fetch(new Request("http://internal/events", { headers: { Accept: "application/json" } }));
      const body = await res.json() as { data: Array<{ data: any }> };
      return body.data.map((row) => (typeof row.data === "string" ? JSON.parse(row.data) : row.data));
    };
    await expect.poll(
      async () => (await settled(session.id)) && (await omaEvents()).some(
        (e) => e.type === "session.status_idle" && e.stop_reason?.type === "end_turn",
      ),
      { timeout: 25_000 },
    ).toBe(true);

    const events = await omaEvents();
    const evalEnds = events.filter((e) => e.type === "span.outcome_evaluation_end");
    expect(evalEnds.map((e) => ({ iteration: e.iteration, result: e.result }))).toEqual([
      { iteration: 0, result: "needs_revision" },
      { iteration: 1, result: "satisfied" },
    ]);
    // Only ONE final session.status_idle (no premature idle during the parked revision!).
    expect(events.filter((e) => e.type === "session.status_idle")).toHaveLength(1);
  }, 45_000);
});
