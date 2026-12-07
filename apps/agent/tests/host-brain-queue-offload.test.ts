import { env, exports } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import agentWorker from "../src/index";
import { handleHostBrainQueueBatch, isHostBrainQueueMessage } from "../src/runtime/cf-host-brain-queue";
import {
  BRAIN_COMMIT_PATH,
  BRAIN_DELTAS_PATH,
  BRAIN_PREPARE_PATH,
  tryOffloadToHostBrainQueue,
  type BrainStepCommitRequest,
  type BrainStepCommitResponse,
  type BrainStepDeltasRequest,
  type BrainStepDeltasResponse,
  type SessionDoBrainBridgeHost,
} from "../src/runtime/session-do-brain-bridge";
import { SessionDO } from "../src/runtime/session-do";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import { SqlToolRequestStore } from "@open-managed-agents/managed-agents-adapters-sql";
import { getCfServicesForTenant } from "@open-managed-agents/services";
import {
  ensureSessionExecutionCoordinatorSchema,
  SqlSessionExecutionStore,
} from "@open-managed-agents/session-runtime-sql/coordination";
import type {
  Env,
  HostBrainQueueMessage,
  HostToolQueueMessage,
  SessionEvent,
} from "@open-managed-agents/shared";
import { seedSandboxGatewaySessionRows } from "../../../packages/sandbox-gateway/test/gateway-store-conformance";

beforeAll(async () => {
  await exports.default.fetch(new Request("http://localhost/health"));
});

type MockAnthropicBlock =
  | { type: "thinking"; thinking: string; signature?: string }
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> };

function encodeAnthropicSseChunks(
  blocks: readonly MockAnthropicBlock[],
  stopReason: "end_turn" | "tool_use",
): string[] {
  const sseLine = (event: string, data: unknown) =>
    `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

  const chunks: string[] = [
    sseLine("message_start", {
      type: "message_start",
      message: {
        id: `msg_${crypto.randomUUID().slice(0, 8)}`,
        type: "message",
        role: "assistant",
        model: "claude-sonnet-4-6",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 12,
          output_tokens: 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0,
        },
      },
    }),
  ];

  blocks.forEach((block, index) => {
    if (block.type === "thinking") {
      chunks.push(
        sseLine("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "thinking", thinking: "" },
        }),
        sseLine("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "thinking_delta", thinking: block.thinking },
        }),
        sseLine("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "signature_delta", signature: block.signature ?? "sig_test_1" },
        }),
        sseLine("content_block_stop", { type: "content_block_stop", index }),
      );
    } else if (block.type === "text") {
      chunks.push(
        sseLine("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "text", text: "" },
        }),
        sseLine("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "text_delta", text: block.text },
        }),
        sseLine("content_block_stop", { type: "content_block_stop", index }),
      );
    } else {
      chunks.push(
        sseLine("content_block_start", {
          type: "content_block_start",
          index,
          content_block: { type: "tool_use", id: block.id, name: block.name, input: {} },
        }),
        sseLine("content_block_delta", {
          type: "content_block_delta",
          index,
          delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
        }),
        sseLine("content_block_stop", { type: "content_block_stop", index }),
      );
    }
  });

  chunks.push(
    sseLine("message_delta", {
      type: "message_delta",
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: 18 },
    }),
    sseLine("message_stop", { type: "message_stop" }),
  );
  return chunks;
}

function makeAnthropicSseResponse(
  blocks: readonly MockAnthropicBlock[],
  stopReason: "end_turn" | "tool_use",
): Response {
  const payload = encodeAnthropicSseChunks(blocks, stopReason).join("");
  return new Response(payload, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
    },
  });
}

function makeQueueBatch<T>(
  queueName: string,
  messages: readonly T[],
): {
  batch: MessageBatch<T>;
  stats: { acked: number; retried: number };
} {
  const stats = { acked: 0, retried: 0 };
  const batch = {
    queue: queueName,
    messages: messages.map((body, idx) => ({
      id: `qmsg_${idx}_${crypto.randomUUID().slice(0, 6)}`,
      timestamp: new Date(),
      attempts: 1,
      body,
      ack: () => {
        stats.acked += 1;
      },
      retry: () => {
        stats.retried += 1;
      },
    })),
    ackAll: () => {
      stats.acked += messages.length;
    },
    retryAll: () => {
      stats.retried += messages.length;
    },
  } as unknown as MessageBatch<T>;
  return { batch, stats };
}

interface RecordedDoCall {
  path: string;
  status: number;
  reqBody: unknown;
  resBody: unknown;
}

function makeSpySessionDoNamespace(
  realNs: DurableObjectNamespace,
  calls: RecordedDoCall[],
): DurableObjectNamespace {
  return {
    idFromName: (name: string) => realNs.idFromName(name),
    idFromString: (id: string) => realNs.idFromString(id),
    newUniqueId: (opts?: DurableObjectNamespaceNewUniqueIdOptions) => realNs.newUniqueId(opts),
    getByName: (name: string) => realNs.getByName(name),
    jurisdiction: (j: DurableObjectJurisdiction) => realNs.jurisdiction(j),
    get: (id: DurableObjectId, opts?: DurableObjectNamespaceGetDurableObjectOptions) => {
      const realStub = realNs.get(id, opts);
      return {
        id: realStub.id,
        name: realStub.name,
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          const req = input instanceof Request ? input : new Request(input, init);
          const url = new URL(req.url);
          const rawText = req.method === "POST" || req.method === "PUT"
            ? await req.clone().text().catch(() => "")
            : "";
          let reqBody: unknown = undefined;
          try {
            reqBody = rawText ? JSON.parse(rawText) : undefined;
          } catch {
            reqBody = rawText;
          }
          const res = await realStub.fetch(req);
          let resBody: unknown = undefined;
          if (url.pathname.startsWith("/__internal/brain/")) {
            const cloneText = await res.clone().text().catch(() => "");
            try {
              resBody = cloneText ? JSON.parse(cloneText) : undefined;
            } catch {
              resBody = cloneText;
            }
            calls.push({ path: url.pathname, status: res.status, reqBody, resBody });
          }
          return res;
        },
        connect: realStub.connect.bind(realStub),
      } as unknown as DurableObjectStub;
    },
  } as unknown as DurableObjectNamespace;
}

async function seedBrainTestSession(
  sql: CfD1SqlClient,
  opts: {
    suffix: string;
    prompt: string;
    harness?: string;
    baseUrl?: string;
    customStubFetch?: (stub: DurableObjectStub, req: Request) => Promise<Response>;
  },
) {
  const unique = `${opts.suffix}_${crypto.randomUUID().slice(0, 8)}`;
  const sessionId = `sess_brain_${unique}`;
  const environmentId = `env_brain_${unique}`;
  const agentId = `agt_brain_${unique}`;
  const modelHandle = `claude-brain-test-${unique}`;
  const executionId = `exec_${unique}`;
  const userMsgId = `umsg_${unique}`;

  const services = await getCfServicesForTenant(env, "default");
  await services.modelCards.create({
    tenantId: "default",
    modelId: modelHandle,
    provider: "anthropic",
    model: "claude-sonnet-4-6",
    baseUrl: opts.baseUrl ?? "https://mock-anthropic.test",
    apiKey: "sk-ant-test-secret",
  });

  const agentSnapshot = {
    id: agentId,
    version: 1,
    name: "brain-offload-agent",
    description: null,
    model: modelHandle,
    system: "Be concise.",
    tools: [
      {
        type: "agent_toolset_20260401",
        default_config: { enabled: true, permission_policy: { type: "always_allow" } },
      },
    ],
    mcp_servers: [],
    skills: [],
    harness: opts.harness ?? "default",
  };

  const createdIso = new Date(Date.UTC(2026, 10, 8)).toISOString();
  await seedSandboxGatewaySessionRows(sql, "default", {
    id: sessionId,
    environmentId,
    vaultIds: [],
    agent: { id: agentId, version: 1 },
    archivedAt: null,
    document: {
      deploymentId: null,
      status: "idle",
      createdAt: createdIso,
      updatedAt: createdIso,
      archivedAt: null,
      budget: null,
      usage: {},
      outcomeEvaluations: [],
      resources: [],
      agent: {
        id: agentId,
        version: 1,
        name: "brain-offload-agent",
        description: null,
        model: { id: modelHandle },
        system: "Be concise.",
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

  const doId = env.SESSION_DO.idFromName(JSON.stringify(["default", sessionId]));
  const stub = env.SESSION_DO.get(doId);

  const sendToDo = opts.customStubFetch
    ? (req: Request) => opts.customStubFetch!(stub, req)
    : (req: Request) => stub.fetch(req);

  const initRes = await sendToDo(
    new Request("http://internal/init", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        agent_id: agentId,
        environment_id: environmentId,
        title: `Brain Test ${unique}`,
        session_id: sessionId,
        tenant_id: "default",
        agent_snapshot: agentSnapshot,
        environment_snapshot: {
          id: environmentId,
          name: "brain-test-env",
          config: { type: "cloud", networking: { type: "unrestricted" } },
        },
      }),
    }),
  );
  expect(initRes.status).toBe(200);

  await ensureSessionExecutionCoordinatorSchema(sql);
  const store = new SqlSessionExecutionStore(sql, {
    recoveryScope: { workspaceId: "default", sessionId },
  });
  await store.admit({
    execution: {
      id: executionId,
      workspaceId: "default",
      sessionId,
      laneId: "sthr_primary",
      admittedAt: new Date(Date.now() - 1_000).toISOString(),
      events: [
        {
          id: userMsgId,
          type: "user.message",
          content: [{ type: "text", text: opts.prompt }],
        },
      ],
    },
  });

  const queueMessage: HostBrainQueueMessage = {
    kind: "host_brain",
    workspaceId: "default",
    sessionId,
    threadId: "sthr_primary",
    doNameKind: "scoped",
    sandboxId: doId.toString().slice(0, 63),
    continuationsOnly: false,
  };

  return {
    sessionId,
    environmentId,
    agentId,
    modelHandle,
    executionId,
    userMsgId,
    stub,
    store,
    queueMessage,
    sendToDo,
  };
}

describe("HOST_BRAIN_QUEUE stateless Brain Worker offload (ADR 0019)", () => {
  it("runs Pi/default turn off SessionDO with coalesced /deltas for subscribed WS client and commits cleanly", async () => {
    const sql = new CfD1SqlClient(env.MAIN_DB);
    const { sessionId, executionId, stub, store, queueMessage } = await seedBrainTestSession(sql, {
      suffix: "e2e",
      prompt: "Think and reply",
    });

    const wsRes = await stub.fetch(
      new Request("http://internal/ws", {
        headers: { Upgrade: "websocket", "x-oma-include": "chunks" },
      }),
    );
    const ws = wsRes.webSocket!;
    ws.accept();
    const wsEvents: Array<{ type: string; [k: string]: unknown }> = [];
    ws.addEventListener("message", (evt) => {
      try {
        wsEvents.push(JSON.parse(evt.data as string));
      } catch {
        // Ignore non-JSON frames if any
      }
    });

    const doCalls: RecordedDoCall[] = [];
    const testEnv = {
      ...env,
      SESSION_DO: makeSpySessionDoNamespace(env.SESSION_DO, doCalls),
    } as unknown as Env;

    const { batch, stats } = makeQueueBatch("managed-agents-host-brain", [queueMessage]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === "https://mock-anthropic.test") {
        return makeAnthropicSseResponse(
          [
            { type: "thinking", thinking: "deep thought..." },
            { type: "text", text: "final answer" },
          ],
          "end_turn",
        );
      }
      return originalFetch(input, init);
    }) as typeof globalThis.fetch;

    try {
      await handleHostBrainQueueBatch(batch, testEnv);
    } finally {
      globalThis.fetch = originalFetch;
      await new Promise((r) => setTimeout(r, 30));
      ws.close();
    }

    expect(stats).toEqual({ acked: 1, retried: 0 });
    expect(doCalls.some((c) => c.path === BRAIN_PREPARE_PATH && c.status === 200)).toBe(true);
    const deltasCalls = doCalls.filter((c) => c.path === BRAIN_DELTAS_PATH);
    expect(deltasCalls.length).toBeGreaterThanOrEqual(1);
    expect(doCalls.some((c) => c.path === BRAIN_COMMIT_PATH && c.status === 200)).toBe(true);

    expect(wsEvents.some((e) => e.type === "agent.thinking_chunk" || e.type === "agent.message_chunk")).toBe(true);

    const eventsRes = await stub.fetch(new Request("http://internal/events?limit=100"));
    const eventsJson = (await eventsRes.json()) as { data: Array<{ type: string; data: Record<string, unknown> }> };
    const types = eventsJson.data.map((r) => r.type);
    expect(types).toContain("agent.thinking");
    expect(types).toContain("agent.message");
    expect(types).toContain("span.model_request_end");
    expect(types).toContain("session.status_idle");

    const msgRow = eventsJson.data.find((r) => r.type === "agent.message");
    expect(msgRow?.data.content).toEqual([{ type: "text", text: "final answer" }]);
    const idleRows = eventsJson.data.filter((r) => r.type === "session.status_idle");
    expect(idleRows.at(-1)?.data.stop_reason).toEqual({ type: "end_turn" });

    const leases = await runInDurableObject(stub, (inst: unknown) => {
      return (inst as { state: { remote_brain_leases?: unknown } }).state.remote_brain_leases;
    });
    expect(leases).toBeUndefined();

    const exec = await store.find({ workspaceId: "default", executionId });
    expect(exec?.state).toBe("completed");
    expect(sessionId).toBeTruthy();
  });

  it("skips intermediate /__internal/brain/deltas RPCs when no live subscribers are attached", async () => {
    const sql = new CfD1SqlClient(env.MAIN_DB);
    const { stub, queueMessage } = await seedBrainTestSession(sql, {
      suffix: "unsub",
      prompt: "Quiet reply",
    });

    const doCalls: RecordedDoCall[] = [];
    const testEnv = {
      ...env,
      SESSION_DO: makeSpySessionDoNamespace(env.SESSION_DO, doCalls),
    } as unknown as Env;

    const { batch, stats } = makeQueueBatch("managed-agents-host-brain", [queueMessage]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === "https://mock-anthropic.test") {
        return makeAnthropicSseResponse(
          [
            { type: "thinking", thinking: "silent reasoning without clients" },
            { type: "text", text: "quiet canonical answer" },
          ],
          "end_turn",
        );
      }
      return originalFetch(input, init);
    }) as typeof globalThis.fetch;

    try {
      await handleHostBrainQueueBatch(batch, testEnv);
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(stats).toEqual({ acked: 1, retried: 0 });
    expect(doCalls.filter((c) => c.path === BRAIN_PREPARE_PATH)).toHaveLength(1);
    expect(doCalls.filter((c) => c.path === BRAIN_DELTAS_PATH)).toHaveLength(0);
    expect(doCalls.filter((c) => c.path === BRAIN_COMMIT_PATH)).toHaveLength(1);

    const eventsRes = await stub.fetch(new Request("http://internal/events?limit=100"));
    const eventsJson = (await eventsRes.json()) as { data: Array<{ type: string; data: Record<string, unknown> }> };
    const types = eventsJson.data.map((r) => r.type);
    expect(types).toContain("agent.thinking");
    expect(types).toContain("agent.message");
    expect(types).toContain("session.status_idle");
    const msgRow = eventsJson.data.find((r) => r.type === "agent.message");
    expect(msgRow?.data.content).toEqual([{ type: "text", text: "quiet canonical answer" }]);
  });

  it("enqueues tool_use onto D1 managed_tool_requests, clears remote lease, and wakes tool dispatch on /commit", async () => {
    const sql = new CfD1SqlClient(env.MAIN_DB);

    // Run SessionDO with HOST_TOOL_QUEUE bound so recoverSession() enqueues onto the queue spy
    // rather than spawning a background local drain inside the DO during assertions.
    const spyHostToolQueueMessages: HostToolQueueMessage[] = [];
    const customStubFetch = async (stub: DurableObjectStub, req: Request): Promise<Response> => {
      const method = req.method;
      const headersObj = Object.fromEntries(req.headers.entries());
      const bodyText = method === "POST" || method === "PUT" ? await req.text() : undefined;
      const url = req.url;
      const resData = await runInDurableObject(stub, async (_inst, state) => {
        const bag = state as unknown as {
          __brainTestDo?: SessionDO;
        };
        const configuredEnv = {
          ...env,
          HOST_TOOL_QUEUE: {
            send: async (msg: HostToolQueueMessage) => {
              spyHostToolQueueMessages.push(msg);
            },
          },
        } as unknown as Env;
        const owner = (bag.__brainTestDo ??= new SessionDO(state, configuredEnv));
        const res = await owner.fetch(
          new Request(url, {
            method,
            headers: headersObj,
            ...(bodyText !== undefined ? { body: bodyText } : {}),
          }),
        );
        return {
          status: res.status,
          headers: Object.fromEntries(res.headers.entries()),
          body: await res.text(),
        };
      });
      return new Response(resData.body, { status: resData.status, headers: resData.headers });
    };

    const { sessionId, stub, queueMessage, sendToDo } = await seedBrainTestSession(sql, {
      suffix: "tool",
      prompt: "Search cloudflare queues",
      customStubFetch,
    });

    const wrappedNs = {
      idFromName: (name: string) => env.SESSION_DO.idFromName(name),
      get: () => ({
        fetch: (input: RequestInfo | URL, init?: RequestInit) => {
          const req = input instanceof Request ? input : new Request(input, init);
          return sendToDo(req);
        },
      }),
    } as unknown as DurableObjectNamespace;

    const testEnv = {
      ...env,
      SESSION_DO: wrappedNs,
    } as unknown as Env;

    const { batch, stats } = makeQueueBatch("managed-agents-host-brain", [queueMessage]);
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === "https://mock-anthropic.test") {
        return makeAnthropicSseResponse(
          [
            {
              type: "tool_use",
              id: "toolu_ws_1",
              name: "web_search",
              input: { query: "cloudflare queues" },
            },
          ],
          "tool_use",
        );
      }
      return originalFetch(input, init);
    }) as typeof globalThis.fetch;

    try {
      await handleHostBrainQueueBatch(batch, testEnv);
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(stats).toEqual({ acked: 1, retried: 0 });

    const reqRows = await sql
      .prepare("SELECT tool_use_id, tool_name, state FROM managed_tool_requests WHERE session_id = ?")
      .bind(sessionId)
      .all<{ tool_use_id: string; tool_name: string; state: string }>();
    expect(reqRows.results).toHaveLength(1);
    expect(reqRows.results![0]).toMatchObject({
      tool_use_id: "toolu_ws_1",
      tool_name: "web_search",
      state: "queued",
    });

    const eventsRes = await sendToDo(new Request("http://internal/events?limit=100"));
    const eventsJson = (await eventsRes.json()) as { data: Array<{ type: string; data: Record<string, unknown> }> };
    const types = eventsJson.data.map((r) => r.type);
    expect(types).toContain("agent.tool_use");
    expect(types).not.toContain("session.status_idle");

    const doState = await runInDurableObject(stub, async (instance, state) => {
      const bag = state as unknown as { __brainTestDo?: { state: { remote_brain_leases?: unknown } } };
      const room = instance as unknown as { getPendingToolCalls: (threadId?: string) => Array<{ toolCallId: string; execution?: string }> };
      return {
        leases: bag.__brainTestDo?.state.remote_brain_leases,
        pending: room.getPendingToolCalls("sthr_primary"),
      };
    });
    expect(doState.leases).toBeUndefined();
    expect(doState.pending.some((p) => p.toolCallId === "toolu_ws_1" && p.execution === "worker")).toBe(true);
    expect(spyHostToolQueueMessages).toHaveLength(1);
  });

  it("enforces dynamic user.interrupt fencing (HTTP 409) and settles D1 execution to cancelled immediately", async () => {
    const sql = new CfD1SqlClient(env.MAIN_DB);

    // (a) Direct fence loss check after /__internal/brain/prepare + user.interrupt
    const direct = await seedBrainTestSession(sql, {
      suffix: "fence",
      prompt: "Interrupt directly",
    });
    const claimed = await direct.store.claim({
      workspaceId: "default",
      sessionId: direct.sessionId,
      laneId: "sthr_primary",
      ownerId: "test-owner",
      attemptId: "att_direct_1",
      claimedAt: new Date().toISOString(),
      leaseTtlMs: 60_000,
    });
    expect(claimed.type).toBe("claimed");
    if (claimed.type !== "claimed") throw new Error("expected claimed execution");

    const prepRes = await direct.stub.fetch(
      new Request(`http://internal${BRAIN_PREPARE_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          threadId: "sthr_primary",
          turnId: "turn_direct_1",
          execution: claimed.execution,
          fence: claimed.fence,
        }),
      }),
    );
    expect(prepRes.status, await prepRes.clone().text()).toBe(200);

    const intRes = await direct.stub.fetch(
      new Request("http://internal/event", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "user.interrupt" }),
      }),
    );
    expect(intRes.status).toBe(202);

    const leasesAfterInterrupt = await runInDurableObject(direct.stub, (inst: unknown) => {
      return (inst as { state: { remote_brain_leases?: unknown } }).state.remote_brain_leases;
    });
    expect(leasesAfterInterrupt).toBeUndefined();

    const staleDeltasRes = await direct.stub.fetch(
      new Request(`http://internal${BRAIN_DELTAS_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          threadId: "sthr_primary",
          fence: claimed.fence,
          frames: [{ type: "message_chunk", messageId: "m1", threadId: "sthr_primary", delta: "stale" }],
        } satisfies BrainStepDeltasRequest),
      }),
    );
    expect(staleDeltasRes.status).toBe(409);
    expect(await staleDeltasRes.json()).toMatchObject({ ok: false, fenceLost: true } satisfies Partial<BrainStepDeltasResponse>);

    const staleCommitRes = await direct.stub.fetch(
      new Request(`http://internal${BRAIN_COMMIT_PATH}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          threadId: "sthr_primary",
          turnId: "turn_direct_1",
          fence: claimed.fence,
          status: "completed",
          durableEvents: [],
        } satisfies BrainStepCommitRequest),
      }),
    );
    expect(staleCommitRes.status).toBe(409);
    expect(await staleCommitRes.json()).toMatchObject({ ok: false, fenceLost: true } satisfies Partial<BrainStepCommitResponse>);

    // (b) End-to-end mid-stream user.interrupt inside handleHostBrainQueueBatch
    const streamed = await seedBrainTestSession(sql, {
      suffix: "midint",
      prompt: "Long thinking interrupted",
    });
    const doCalls: RecordedDoCall[] = [];
    const testEnv = {
      ...env,
      SESSION_DO: makeSpySessionDoNamespace(env.SESSION_DO, doCalls),
    } as unknown as Env;

    const { batch, stats } = makeQueueBatch("managed-agents-host-brain", [streamed.queueMessage]);
    const originalFetch = globalThis.fetch;
    const chunks = encodeAnthropicSseChunks(
      [
        { type: "thinking", thinking: "thinking part 1" },
        { type: "text", text: "stale final" },
      ],
      "end_turn",
    );
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === "https://mock-anthropic.test") {
        const encoder = new TextEncoder();
        let sentInterrupt = false;
        const body = new ReadableStream<Uint8Array>({
          async start(controller) {
            for (const chunk of chunks) {
              if (!sentInterrupt && chunk.includes("thinking_delta")) {
                controller.enqueue(encoder.encode(chunk));
                sentInterrupt = true;
                await streamed.stub.fetch(
                  new Request("http://internal/event", {
                    method: "POST",
                    headers: { "content-type": "application/json" },
                    body: JSON.stringify({ type: "user.interrupt" }),
                  }),
                );
              } else {
                controller.enqueue(encoder.encode(chunk));
              }
            }
            controller.close();
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
        });
      }
      return originalFetch(input, init);
    }) as typeof globalThis.fetch;

    try {
      await handleHostBrainQueueBatch(batch, testEnv);
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(stats).toEqual({ acked: 1, retried: 0 });
    expect(doCalls.some((c) => c.path === BRAIN_COMMIT_PATH && c.status === 409)).toBe(true);
    const execAfter = await streamed.store.find({ workspaceId: "default", executionId: streamed.executionId });
    expect(execAfter?.state).toBe("cancelled");
  });

  it("tryOffloadToHostBrainQueue falls back locally when queue missing, send throws, or non-Pi harness, and enqueues cleanly otherwise", async () => {
    const sql = new CfD1SqlClient(env.MAIN_DB);
    await ensureSessionExecutionCoordinatorSchema(sql);
    const sessionId = `sess_offload_${crypto.randomUUID().slice(0, 8)}`;
    const store = new SqlSessionExecutionStore(sql, {
      recoveryScope: { workspaceId: "default", sessionId },
    });

    const alarms: Array<{ reason: string; atMs?: number }> = [];
    const sentMessages: HostBrainQueueMessage[] = [];
    let harnessName = "default";
    let shouldThrowOnSend = false;
    let queueBinding: Queue<HostBrainQueueMessage> | undefined = {
      send: async (msg: HostBrainQueueMessage) => {
        if (shouldThrowOnSend) throw new Error("queue send boom");
        sentMessages.push(msg);
      },
      sendBatch: async () => undefined,
    } as unknown as Queue<HostBrainQueueMessage>;

    const baseHost = (): SessionDoBrainBridgeHost =>
      ({
        env: {
          ...env,
          get HOST_BRAIN_QUEUE() {
            return queueBinding;
          },
        } as unknown as Env,
        ctx: {
          id: env.SESSION_DO.idFromName(JSON.stringify(["default", sessionId])),
        } as unknown as DurableObjectState,
        state: {
          agent_id: "agt_1",
          environment_id: "env_1",
          session_id: sessionId,
          tenant_id: "default",
          terminated_at: null,
        },
        deriveStatus: () => "idle",
        isTerminated: () => false,
        hasExecutionStoreRun: () => false,
        getPendingToolCalls: () => [],
        reconcilePendingCalls: () => undefined,
        getActiveOutcome: () => null,
        dismissActiveOutcome: () => undefined,
        cacheOutcomeRubricContent: () => undefined,
        getOutcomeEvaluations: () => [],
        getThreadAgentConfig: async () =>
          ({
            name: "agent",
            model: "claude-sonnet-4-6",
            system: "",
            tools: [],
            harness: harnessName,
          }) as unknown as Awaited<ReturnType<SessionDoBrainBridgeHost["getThreadAgentConfig"]>>,
        getExecutionStore: async () => store,
        admitQueueFallback: async () => true,
        setState: () => undefined,
        multiplexAlarm: async (hint) => {
          alarms.push(hint);
        },
        doNameKind: () => "scoped",
      }) as unknown as SessionDoBrainBridgeHost;

    // 1. Unbound HOST_BRAIN_QUEUE
    const savedQueue = queueBinding;
    queueBinding = undefined;
    expect(await tryOffloadToHostBrainQueue(baseHost(), "sthr_primary")).toBe(false);
    expect(sentMessages).toHaveLength(0);

    // 2. Non-Pi harness (acp-sandbox)
    queueBinding = savedQueue;
    harnessName = "acp-sandbox";
    expect(await tryOffloadToHostBrainQueue(baseHost(), "sthr_primary")).toBe(false);
    expect(sentMessages).toHaveLength(0);

    // 3. queue.send throws
    harnessName = "default";
    shouldThrowOnSend = true;
    expect(await tryOffloadToHostBrainQueue(baseHost(), "sthr_primary")).toBe(false);
    expect(sentMessages).toHaveLength(0);

    // 4. Positive offload
    shouldThrowOnSend = false;
    expect(await tryOffloadToHostBrainQueue(baseHost(), "sthr_primary")).toBe(true);
    expect(sentMessages).toHaveLength(1);
    expect(sentMessages[0]).toMatchObject({
      kind: "host_brain",
      workspaceId: "default",
      sessionId,
      threadId: "sthr_primary",
      doNameKind: "scoped",
      continuationsOnly: false,
    });
    expect(alarms.some((a) => a.reason === "host_brain_enqueued" && typeof a.atMs === "number")).toBe(true);
  });

  it("routes HOST_BRAIN_QUEUE and HOST_TOOL_QUEUE batches cleanly in apps/agent queue() entrypoint", async () => {
    const sql = new CfD1SqlClient(env.MAIN_DB);

    const brainSession = await seedBrainTestSession(sql, {
      suffix: "router_brain",
      prompt: "Routed brain turn",
    });
    const toolSessionId = `sess_router_tool_${crypto.randomUUID().slice(0, 8)}`;
    await seedSandboxGatewaySessionRows(sql, "default", {
      id: toolSessionId,
      environmentId: `env_rt_${crypto.randomUUID().slice(0, 8)}`,
      vaultIds: [],
      agent: { id: `agt_rt_${crypto.randomUUID().slice(0, 8)}`, version: 1 },
      archivedAt: null,
      document: {
        deploymentId: null,
        status: "idle",
        createdAt: new Date(Date.UTC(2026, 10, 8)).toISOString(),
        updatedAt: new Date(Date.UTC(2026, 10, 8)).toISOString(),
        archivedAt: null,
        budget: null,
        usage: {},
        outcomeEvaluations: [],
        resources: [],
        agent: {
          id: "agt_rt",
          version: 1,
          name: "router-tool-agent",
          description: null,
          model: { id: "claude-sonnet-4-6" },
          system: "",
          tools: [
            { type: "web_search_tavily" },
            {
              type: "agent_toolset_20260401",
              configs: [],
              defaultConfig: { enabled: true, permissionPolicy: { type: "always_allow" } },
            },
          ],
          mcpServers: [],
          skills: [],
          multiagent: null,
        },
      },
    });
    const toolStore = new SqlToolRequestStore(sql, { dialect: "sqlite" });
    await toolStore.enqueue({
      id: `tr_rt_${crypto.randomUUID().slice(0, 8)}`,
      idempotencyKey: `idk_rt_${crypto.randomUUID()}`,
      workspaceId: "default",
      sessionId: toolSessionId,
      toolUseId: "tu_rt_ws",
      toolName: "web_search",
      args: { query: "router dispatch" },
      concurrency: "parallel_safe",
      createdAt: new Date(Date.now() - 2_000).toISOString(),
    });

    const toolMsg: HostToolQueueMessage = {
      workspaceId: "default",
      sessionId: toolSessionId,
      doNameKind: "scoped",
    };

    expect(isHostBrainQueueMessage(brainSession.queueMessage)).toBe(true);
    expect(isHostBrainQueueMessage(toolMsg)).toBe(false);

    const doEventsCalls: SessionEvent[] = [];
    const mockDoNsForTool = {
      idFromName: (name: string) => env.SESSION_DO.idFromName(name),
      get: (id: DurableObjectId) => {
        const realStub = env.SESSION_DO.get(id);
        return {
          fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
            const req = input instanceof Request ? input : new Request(input, init);
            const url = new URL(req.url);
            if (url.pathname === "/event" || url.pathname === "/__internal/tool-requests/wake") {
              if (url.pathname === "/event") {
                doEventsCalls.push((await req.clone().json()) as SessionEvent);
              }
              return new Response(null, { status: 202 });
            }
            return realStub.fetch(req);
          },
        } as unknown as DurableObjectStub;
      },
    } as unknown as DurableObjectNamespace;

    const { batch: brainBatch, stats: brainStats } = makeQueueBatch<HostBrainQueueMessage | HostToolQueueMessage>(
      "managed-agents-host-brain",
      [brainSession.queueMessage],
    );
    const { batch: toolBatch, stats: toolStats } = makeQueueBatch<HostBrainQueueMessage | HostToolQueueMessage>(
      "managed-agents-host-tools",
      [toolMsg],
    );

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.origin === "https://mock-anthropic.test") {
        return makeAnthropicSseResponse([{ type: "text", text: "routed ok" }], "end_turn");
      }
      if (url.hostname === "api.tavily.com") {
        return Response.json({
          results: [{ title: "Tavily", url: "https://tavily.com", content: "Routed tool result" }],
        });
      }
      return originalFetch(input, init);
    }) as typeof globalThis.fetch;

    try {
      await agentWorker.queue(
        brainBatch,
        env,
        { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext,
      );
      await agentWorker.queue(
        toolBatch,
        { ...env, TAVILY_API_KEY: "test-tavily", SESSION_DO: mockDoNsForTool } as unknown as Env,
        { waitUntil: () => undefined, passThroughOnException: () => undefined } as unknown as ExecutionContext,
      );
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(brainStats).toEqual({ acked: 1, retried: 0 });
    expect(toolStats).toEqual({ acked: 1, retried: 0 });

    const brainExec = await brainSession.store.find({
      workspaceId: "default",
      executionId: brainSession.executionId,
    });
    expect(brainExec?.state).toBe("completed");

    const toolRows = await sql
      .prepare("SELECT state, published_at_ms FROM managed_tool_requests WHERE session_id = ?")
      .bind(toolSessionId)
      .all<{ state: string; published_at_ms: number | null }>();
    expect(toolRows.results).toHaveLength(1);
    expect(toolRows.results![0]).toMatchObject({ state: "completed" });
    expect(doEventsCalls.some((e) => e.type === "user.tool_result")).toBe(true);
  });
});
