import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { handleOpenmaControlPlaneRequest, isAllowedToolWorkerPath } from "../src/oma-sandbox";
import { SessionToolDispatchController, type ToolDispatchAdapters, type ToolDispatchHost } from "../src/runtime/tool-dispatch-worker";
import { handleHostToolQueueBatch } from "../src/runtime/cf-host-tool-queue";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import { SqlToolRequestStore } from "@open-managed-agents/managed-agents-adapters-sql";
import type { Env, HostToolQueueMessage, SessionEvent } from "@open-managed-agents/shared";
import { InMemoryHistory, type SandboxExecutor } from "@open-managed-agents/agent-harness";
import { seedSandboxGatewaySessionRows } from "../../../packages/sandbox-gateway/test/gateway-store-conformance";

beforeAll(async () => {
  await exports.default.fetch(new Request("http://localhost/health"));
});

async function seedManagedSession(sql: CfD1SqlClient, suffix: string) {
  const sessionId = `sess_${suffix}_${crypto.randomUUID().slice(0, 8)}`;
  const environmentId = `env_${suffix}_${crypto.randomUUID().slice(0, 8)}`;
  const agentId = `agt_${suffix}_${crypto.randomUUID().slice(0, 8)}`;
  await seedSandboxGatewaySessionRows(sql, "default", {
    id: sessionId,
    environmentId,
    vaultIds: [],
    agent: { id: agentId, version: 1 },
    archivedAt: null,
    document: {
      agent: {
        id: agentId,
        version: 1,
        name: "offload-test-agent",
        description: null,
        model: { id: "claude-sonnet-4-6" },
        system: "",
        tools: [{
          type: "agent_toolset_20260401",
          configs: [],
          defaultConfig: { enabled: true, permissionPolicy: { type: "always_allow" } },
        }],
        mcpServers: [],
        skills: [],
        multiagent: null,
      },
    },
  });
  return { sessionId, environmentId, agentId };
}

describe("oma-sandbox oma_tw_v1 egress gating", () => {
  it("allows strictly 6-segment POST tool-requests routes for the bound session and denies all other paths/origins/methods", async () => {
    const origin = "https://cp.openma.test";
    const sid = "sess_gate_1";
    const ctx = {
      containerId: "c_1",
      className: "OmaSandbox",
      params: { controlPlaneOrigin: origin, sessionId: sid },
    };

    expect(isAllowedToolWorkerPath(`/v1/oma/sessions/${sid}/tool-requests/claim`, sid)).toBe(true);
    expect(isAllowedToolWorkerPath(`/v1/oma/sessions/${sid}/tool-requests/heartbeat`, sid)).toBe(true);
    expect(isAllowedToolWorkerPath(`/v1/oma/sessions/${sid}/tool-requests/complete`, sid)).toBe(true);
    expect(isAllowedToolWorkerPath(`/v1/oma/sessions/${sid}/tool-requests/claim/extra`, sid)).toBe(false);
    expect(isAllowedToolWorkerPath(`/v1/oma/sessions/${sid}/tool-requests/claim/`, sid)).toBe(false);
    expect(isAllowedToolWorkerPath(`/v1/oma/sessions/other/tool-requests/claim`, sid)).toBe(false);
    expect(isAllowedToolWorkerPath(`/v1/oma/sessions/${sid}%2f../tool-requests/claim`, sid)).toBe(false);
    expect(isAllowedToolWorkerPath(`/v1/oma/mcp-proxy/github`, sid)).toBe(false);

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("forwarded", { status: 200 })) as typeof globalThis.fetch;
    try {
      for (const action of ["claim", "heartbeat", "complete"]) {
        const res = await handleOpenmaControlPlaneRequest(
          new Request(`${origin}/v1/oma/sessions/${sid}/tool-requests/${action}`, {
            method: "POST",
            headers: { authorization: "Bearer oma_tw_v1.sealed" },
            body: "{}",
          }),
          {},
          ctx,
        );
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("forwarded");
      }

      const deniedRequests = [
        new Request(`${origin}/v1/oma/sessions/${sid}/tool-requests/claim`, {
          method: "GET",
          headers: { authorization: "Bearer oma_tw_v1.sealed" },
        }),
        new Request(`https://evil.example/v1/oma/sessions/${sid}/tool-requests/claim`, {
          method: "POST",
          headers: { authorization: "Bearer oma_tw_v1.sealed" },
          body: "{}",
        }),
        new Request(`${origin}/v1/oma/sessions/sess_other/tool-requests/claim`, {
          method: "POST",
          headers: { authorization: "Bearer oma_tw_v1.sealed" },
          body: "{}",
        }),
        new Request(`${origin}/v1/oma/sessions/${sid}/tool-requests/claim/extra`, {
          method: "POST",
          headers: { authorization: "Bearer oma_tw_v1.sealed" },
          body: "{}",
        }),
        new Request(`${origin}/v1/oma/mcp-proxy/github`, {
          method: "POST",
          headers: { authorization: "Bearer oma_tw_v1.sealed" },
          body: "{}",
        }),
        new Request(`${origin}/v1/oma/inference-proxy/messages`, {
          method: "POST",
          headers: { authorization: "Bearer oma_tw_v1.sealed" },
          body: "{}",
        }),
        new Request(`${origin}/v1/oma/sessions/${sid}/events`, {
          method: "POST",
          headers: { authorization: "Bearer oma_tw_v1.sealed" },
          body: "{}",
        }),
        new Request(`${origin}/v1/oma/sessions/${sid}/inputs-read`, {
          method: "POST",
          headers: { authorization: "Bearer oma_tw_v1.sealed" },
          body: "{}",
        }),
      ];
      for (const req of deniedRequests) {
        const res = await handleOpenmaControlPlaneRequest(req, {}, ctx);
        expect(res.status, req.url).toBe(403);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe("SessionToolDispatchController 3-plane offload & HOST_TOOL_QUEUE consumer", () => {
  it("routes host_io to HOST_TOOL_QUEUE and sandbox_local to startToolWorker with 0 SessionDO drain hold time", async () => {
    const sql = new CfD1SqlClient(env.MAIN_DB);
    const { sessionId, environmentId } = await seedManagedSession(sql, "offload");

    const waitUntilPromises: Promise<unknown>[] = [];
    const queueMessages: HostToolQueueMessage[] = [];
    const workerLaunches: Array<{ sessionId: string; token: string; controlPlaneBaseUrl: string }> = [];
    const killedSignals: string[] = [];

    const mockSandbox = {
      exec: async () => "exit=0\nok\n",
      readFile: async () => "",
      writeFile: async () => "",
      startToolWorker: async (input: { sessionId: string; token: string; controlPlaneBaseUrl: string }) => {
        workerLaunches.push(input);
        return {
          id: "proc_tool_worker_1",
          pid: 1234,
          getStatus: async () => "running" as const,
          kill: async (sig: string) => {
            killedSignals.push(sig);
          },
        };
      },
    } as unknown as SandboxExecutor;

    const doId = env.SESSION_DO.idFromName(JSON.stringify(["default", sessionId]));
    const hostEnv = {
      ...env,
      PUBLIC_BASE_URL: "https://cp.openma.test",
      PLATFORM_ROOT_SECRET: "test-offload-root-secret-32-chars!!",
      HOST_TOOL_QUEUE: {
        send: async (msg: HostToolQueueMessage) => {
          queueMessages.push(msg);
        },
      },
    } as unknown as Env;

    const events: SessionEvent[] = [];
    const history = new InMemoryHistory(events);
    const host: ToolDispatchHost = {
      env: hostEnv,
      ctx: {
        id: doId,
        storage: {} as DurableObjectStorage,
        waitUntil: (p: Promise<unknown>) => {
          waitUntilPromises.push(p);
        },
      } as unknown as DurableObjectState,
      state: {
        tenant_id: "default",
        session_id: sessionId,
        environment_id: environmentId,
      },
      getThreadAgentConfig: async () => ({ name: "agent", model: "claude-sonnet-4-6", system: "", tools: [] }) as any,
      getEnvConfig: async () => ({ type: "cloud", networking: { type: "unrestricted" } }) as any,
      getOrCreateSandbox: async () => mockSandbox,
      bindSandboxToExecution: (s) => s,
      resolveModelCardCredentials: async () => ({ providerId: "anthropic", modelId: "claude-sonnet-4-6", apiKey: "k" }) as any,
      agentModelHandle: () => "claude-sonnet-4-6",
      getBrowserHarness: () => null,
      persistAndBroadcastEvent: (ev) => {
        events.push(ev);
      },
      scheduleWakeup: async () => ({ id: "w", kind: "one_shot" }),
      cancelWakeup: async () => ({ cancelled: true }),
      listWakeups: () => [],
      openHistory: () => history,
      toolUseAlreadyAnswered: () => false,
      enqueueQueueInputIfNew: () => true,
      schedule: async () => undefined,
      dispatchEventQueue: async () => undefined,
    };
    const adapters: ToolDispatchAdapters = {
      processedNow: () => new Date().toISOString(),
      appendToolResultTranscript: (ev) => {
        events.push(ev);
      },
      broadcastPendingFrame: () => undefined,
      delegateToAgentForTool: async () => "",
    };

    const controller = new SessionToolDispatchController(host, adapters);
    const dispatcher = controller.dispatcher("sthr_primary", { parkAfterEnqueue: true })!;

    const rHost = await dispatcher.dispatch({
      toolCallId: "tu_host_1",
      toolName: "web_search",
      args: { query: "cloudflare queue" },
      concurrency: "parallel_safe",
    }, new AbortController().signal);
    const rSbx1 = await dispatcher.dispatch({
      toolCallId: "tu_sbx_1",
      toolName: "bash",
      args: { command: "echo hi" },
      concurrency: "exclusive",
    }, new AbortController().signal);
    const rSbx2 = await dispatcher.dispatch({
      toolCallId: "tu_sbx_2",
      toolName: "read",
      args: { file_path: "a.txt" },
      concurrency: "parallel_safe",
    }, new AbortController().signal);

    await Promise.all(waitUntilPromises);

    expect(rHost.pending).toBe(true);
    expect(rSbx1.pending).toBe(true);
    expect(rSbx2.pending).toBe(true);
    expect(controller.hasActiveDrain()).toBe(false);
    expect(queueMessages).toHaveLength(1);
    expect(queueMessages[0]).toMatchObject({
      workspaceId: "default",
      sessionId,
      doNameKind: "scoped",
    });
    // Singleflight ensures only 1 pull worker launch for multiple sandbox_local enqueues.
    expect(workerLaunches).toHaveLength(1);
    expect(workerLaunches[0]!.token.startsWith("oma_tw_v1.")).toBe(true);
    expect(workerLaunches[0]!.controlPlaneBaseUrl).toBe("https://cp.openma.test");

    await controller.cancelSession();
    expect(killedSignals).toContain("SIGTERM");

    const rows = await sql
      .prepare("SELECT id, state FROM managed_tool_requests WHERE session_id = ? ORDER BY id")
      .bind(sessionId)
      .all<{ id: string; state: string }>();
    expect(rows.results?.length).toBe(3);
    expect(rows.results?.every((r) => r.state === "cancelled")).toBe(true);
  });

  it("drains host_io in handleHostToolQueueBatch, leaves sandbox_local queued, and wakes SessionDO", async () => {
    const sql = new CfD1SqlClient(env.MAIN_DB);
    const { sessionId } = await seedManagedSession(sql, "queue");

    const store = new SqlToolRequestStore(sql, { dialect: "sqlite" });
    const nowMs = Date.now();
    await store.enqueue({
      id: `tr_ws_${crypto.randomUUID().slice(0, 8)}`,
      idempotencyKey: `idk_ws_${crypto.randomUUID()}`,
      workspaceId: "default",
      sessionId,
      toolUseId: "tu_q_ws",
      toolName: "web_search",
      args: { query: "test query" },
      concurrency: "parallel_safe",
      // Past timestamps keep available_at_ms <= frozen workerd Date.now().
      createdAt: new Date(nowMs - 2_000).toISOString(),
    });
    await store.enqueue({
      id: `tr_bash_${crypto.randomUUID().slice(0, 8)}`,
      idempotencyKey: `idk_bash_${crypto.randomUUID()}`,
      workspaceId: "default",
      sessionId,
      toolUseId: "tu_q_bash",
      toolName: "bash",
      args: { command: "echo stay-queued" },
      concurrency: "exclusive",
      createdAt: new Date(nowMs - 1_000).toISOString(),
    });

    const doCalls: Array<{ path: string; body: unknown }> = [];
    const mockDoNs = {
      idFromName: (name: string) => name as unknown as DurableObjectId,
      get: () => ({
        fetch: async (req: Request) => {
          const url = new URL(req.url);
          doCalls.push({ path: url.pathname, body: await req.json() });
          return new Response(null, { status: 202 });
        },
      }),
    };

    let acked = 0;
    let retried = 0;
    const msgBody: HostToolQueueMessage = {
      workspaceId: "default",
      sessionId,
      doNameKind: "scoped",
    };
    const batch = {
      queue: "managed-agents-host-tools",
      messages: [
        {
          id: "msg_1",
          timestamp: new Date(),
          attempts: 1,
          body: msgBody,
          ack: () => {
            acked += 1;
          },
          retry: () => {
            retried += 1;
          },
        },
      ],
      ackAll: () => undefined,
      retryAll: () => undefined,
    } as unknown as MessageBatch<HostToolQueueMessage>;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      Response.json({
        results: [{ title: "Cloudflare Queues", url: "https://cloudflare.com", content: "Stateless worker queues" }],
      })) as typeof globalThis.fetch;
    try {
      await handleHostToolQueueBatch(batch, {
        ...env,
        TAVILY_API_KEY: "test-tavily",
        SESSION_DO: mockDoNs as unknown as DurableObjectNamespace,
      } as unknown as Env);
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(acked).toBe(1);
    expect(retried).toBe(0);

    const rows = await sql
      .prepare("SELECT tool_name, state, published_at_ms FROM managed_tool_requests WHERE session_id = ? ORDER BY created_at_ms")
      .bind(sessionId)
      .all<{ tool_name: string; state: string; published_at_ms: number | null }>();
    expect(rows.results).toHaveLength(2);
    expect(rows.results![0]).toMatchObject({ tool_name: "web_search", state: "completed" });
    expect(rows.results![0]!.published_at_ms).not.toBeNull();
    expect(rows.results![1]).toMatchObject({ tool_name: "bash", state: "queued", published_at_ms: null });

    expect(doCalls.some((c) => c.path === "/event")).toBe(true);
    expect(doCalls.some((c) => c.path === "/__internal/tool-requests/wake")).toBe(true);
  });

  it("falls back to local SessionDO drain when HOST_TOOL_QUEUE and startToolWorker are unbound", async () => {
    const sql = new CfD1SqlClient(env.MAIN_DB);
    const { sessionId, environmentId } = await seedManagedSession(sql, "fallback");

    const waitUntilPromises: Promise<unknown>[] = [];
    const queuedFrames: SessionEvent[] = [];
    const mockSandbox = {
      exec: async () => "exit=0\nfallback-ok\n",
      readFile: async () => "",
      writeFile: async () => "",
    } as unknown as SandboxExecutor;

    const host: ToolDispatchHost = {
      env: { ...env, HOST_TOOL_QUEUE: undefined, PUBLIC_BASE_URL: undefined } as unknown as Env,
      ctx: {
        id: env.SESSION_DO.idFromName(JSON.stringify(["default", sessionId])),
        storage: {} as DurableObjectStorage,
        waitUntil: (p: Promise<unknown>) => {
          waitUntilPromises.push(p);
        },
      } as unknown as DurableObjectState,
      state: {
        tenant_id: "default",
        session_id: sessionId,
        environment_id: environmentId,
      },
      getThreadAgentConfig: async () => ({ name: "agent", model: "claude-sonnet-4-6", system: "", tools: [] }) as any,
      getEnvConfig: async () => ({ type: "cloud", networking: { type: "unrestricted" } }) as any,
      getOrCreateSandbox: async () => mockSandbox,
      bindSandboxToExecution: (s) => s,
      resolveModelCardCredentials: async () => ({ providerId: "anthropic", modelId: "claude-sonnet-4-6", apiKey: "k" }) as any,
      agentModelHandle: () => "claude-sonnet-4-6",
      getBrowserHarness: () => null,
      persistAndBroadcastEvent: () => undefined,
      scheduleWakeup: async () => ({ id: "w", kind: "one_shot" }),
      cancelWakeup: async () => ({ cancelled: true }),
      listWakeups: () => [],
      openHistory: () => new InMemoryHistory([]),
      toolUseAlreadyAnswered: () => false,
      enqueueQueueInputIfNew: (ev) => {
        queuedFrames.push(ev);
        return true;
      },
      schedule: async () => undefined,
      dispatchEventQueue: async () => undefined,
    };
    const adapters: ToolDispatchAdapters = {
      processedNow: () => new Date().toISOString(),
      appendToolResultTranscript: () => undefined,
      broadcastPendingFrame: () => undefined,
      delegateToAgentForTool: async () => "",
    };

    const controller = new SessionToolDispatchController(host, adapters);
    const dispatcher = controller.dispatcher("sthr_primary", { parkAfterEnqueue: true })!;
    await dispatcher.dispatch({
      toolCallId: "tu_fb_bash",
      toolName: "bash",
      args: { command: "echo fallback-ok" },
      concurrency: "exclusive",
    }, new AbortController().signal);

    await Promise.all(waitUntilPromises);

    expect(queuedFrames).toHaveLength(1);
    expect(queuedFrames[0]).toMatchObject({
      type: "user.tool_result",
      tool_use_id: "tu_fb_bash",
      is_error: false,
      content: [{ type: "text", text: "exit=0\nfallback-ok\n" }],
    });
  });
});
