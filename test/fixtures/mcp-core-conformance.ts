import { validateOpenAIAgentsSchema } from "../../packages/openai-agents-api/src/index";
import { createScriptedMcpServer } from "../fakes/scripted-mcp-server";

export interface McpConformanceSeenUpstream {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string;
}

export interface McpConformanceAdmissionCounts {
  readonly sessions: number;
  readonly initialEvents: number;
  readonly executions: number;
}

export interface McpConformanceUpstreamBehavior {
  /**
   * Required `Authorization` header on upstream MCP requests.
   * - `undefined` or `null`: anonymous allowed.
   * - `string`: exact match required, else returns HTTP 401.
   */
  readonly requiredAuthorization?: string | null;
  /** Force a specific HTTP status on every upstream MCP request (e.g. 401 / 403). */
  readonly forceMcpStatus?: number;
  /** Scripted OAuth token endpoint response. */
  readonly oauthRefreshResponse?:
    | { readonly status: number; readonly body: Record<string, unknown> }
    | ((request: McpConformanceSeenUpstream) => { readonly status: number; readonly body: Record<string, unknown> });
  /** Text returned by the `ping` MCP tool (default `"CONFORMANCE_MCP_OK"`). */
  readonly toolResultText?: string;
}

export interface McpConformanceHarness {
  readonly platform: "node" | "cloudflare";
  readonly mcpUrl: string;
  readonly oauthTokenUrl: string;
  readonly modelHandle: string;
  readonly tokens: {
    readonly owner: string;
    readonly other: string;
    readonly invalid: string;
  };
  fetchPublic(path: string, init?: RequestInit): Promise<Response>;
  admissionCounts(): Promise<McpConformanceAdmissionCounts>;
  bootstrapExecutionCount(sessionId: string): Promise<number>;
  activeExecutionCount(sessionId: string): Promise<number>;
  modelCalls(): number;
  resetUpstream(behavior?: McpConformanceUpstreamBehavior): void;
  mcpRequests(): readonly McpConformanceSeenUpstream[];
  oauthTokenRequests(): readonly McpConformanceSeenUpstream[];
  mcpToolCallCount(): number;
  dispose(): Promise<void>;
}

export interface McpConformanceTestApi {
  describe: (name: string, fn: () => void) => void;
  it: (name: string, fn: () => Promise<void> | void, timeout?: number) => void;
  expect: typeof import("vitest").expect;
}

/**
 * Shared upstream controller used by both Node (real HTTP server) and
 * Cloudflare (real workerd global fetch interceptor) conformance runners.
 */
export function createMcpConformanceUpstreamController() {
  let behavior: McpConformanceUpstreamBehavior = {};
  let modelCallCount = 0;
  let mcpSeen: McpConformanceSeenUpstream[] = [];
  let oauthSeen: McpConformanceSeenUpstream[] = [];
  let mcp = buildMcp();

  function buildMcp() {
    return createScriptedMcpServer({
      tools: [{ name: "ping", description: "Return a conformance value", inputSchema: { type: "object" } }],
      callTool: () => ({ content: [{ type: "text", text: behavior.toolResultText ?? "CONFORMANCE_MCP_OK" }] }),
    });
  }

  return {
    reset(next: McpConformanceUpstreamBehavior = {}) {
      behavior = next;
      mcpSeen = [];
      oauthSeen = [];
      mcp = buildMcp();
    },
    modelCalls: () => modelCallCount,
    mcpRequests: () => mcpSeen,
    oauthTokenRequests: () => oauthSeen,
    mcpToolCallCount: () => mcp.state.counts["tools/call"] ?? 0,
    async handleModel(request: Request): Promise<Response> {
      if (request.method === "GET") return Response.json({ data: [] });
      const input = (await request.json()) as Record<string, any>;
      const message = {
        id: "msg_conformance",
        type: "message",
        role: "assistant",
        model: input.model,
        content: [],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
      if (!input.stream) return Response.json(message);
      modelCallCount += 1;
      const expectedText = behavior.toolResultText ?? "CONFORMANCE_MCP_OK";
      const done = JSON.stringify(input.messages).includes(expectedText);
      const events = [
        { type: "message_start", message: { ...message, stop_reason: null } },
        {
          type: "content_block_start",
          index: 0,
          content_block: done
            ? { type: "text", text: "" }
            : { type: "tool_use", id: "call_ping", name: "mcp__lookup__ping", input: {} },
        },
        {
          type: "content_block_delta",
          index: 0,
          delta: done
            ? { type: "text_delta", text: "DONE" }
            : { type: "input_json_delta", partial_json: "{}" },
        },
        { type: "content_block_stop", index: 0 },
        {
          type: "message_delta",
          delta: { stop_reason: done ? "end_turn" : "tool_use", stop_sequence: null },
          usage: { output_tokens: 1 },
        },
        { type: "message_stop" },
      ];
      return new Response(
        events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
    async handleOAuthToken(request: Request): Promise<Response> {
      const body = ["GET", "HEAD"].includes(request.method) ? "" : await request.text();
      const entry: McpConformanceSeenUpstream = {
        url: request.url,
        method: request.method,
        headers: new Headers(request.headers),
        body,
      };
      oauthSeen.push(entry);
      const configured = behavior.oauthRefreshResponse;
      if (configured === undefined) {
        return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      const reply = typeof configured === "function" ? configured(entry) : configured;
      return Response.json(reply.body, { status: reply.status });
    },
    async handleMcp(request: Request): Promise<Response> {
      const body = ["GET", "HEAD"].includes(request.method) ? "" : await request.text();
      const clonedHeaders = new Headers(request.headers);
      mcpSeen.push({
        url: request.url,
        method: request.method,
        headers: clonedHeaders,
        body,
      });
      if (behavior.forceMcpStatus !== undefined) {
        return Response.json(
          { error: behavior.forceMcpStatus === 403 ? "forbidden" : "unauthorized" },
          { status: behavior.forceMcpStatus },
        );
      }
      if (behavior.requiredAuthorization != null) {
        if (clonedHeaders.get("authorization") !== behavior.requiredAuthorization) {
          return Response.json({ error: "unauthorized" }, { status: 401 });
        }
      }
      return mcp.fetch(
        new Request(request.url, {
          method: request.method,
          headers: clonedHeaders,
          ...(["GET", "HEAD"].includes(request.method) ? {} : { body }),
        }),
      );
    },
  };
}

/**
 * Shared parameterized Node + Cloudflare MCP core semantics conformance suite (#542).
 *
 * Exercised identically against:
 * - Real Node composition (`apps/main-node/test/mcp-core-conformance.node.test.ts`)
 * - Real Cloudflare Worker + SessionDO composition (`test/integration/mcp-core-conformance.cf.test.ts`)
 */
export function registerMcpCoreConformanceSuite(
  vitest: McpConformanceTestApi,
  createHarness: () => Promise<McpConformanceHarness>,
): void {
  const { describe, it, expect } = vitest;

  const oaiHeaders = (token: string, extra: Record<string, string> = {}) => ({
    authorization: `Bearer ${token}`,
    "OpenAI-Beta": "agents=v1",
    "content-type": "application/json",
    ...extra,
  });

  const cmaHeaders = (token: string, extra: Record<string, string> = {}) => ({
    "x-api-key": token,
    "anthropic-beta": "managed-agents-2026-04-01",
    "content-type": "application/json",
    ...extra,
  });

  async function oaiCall(
    h: McpConformanceHarness,
    token: string,
    path: string,
    method: "GET" | "POST" | "DELETE" = "GET",
    body?: unknown,
  ) {
    const response = await h.fetchPublic(`/openai/v1${path}`, {
      method,
      headers: oaiHeaders(token),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* keep raw text */
    }
    return { status: response.status, text, json, headers: response.headers };
  }

  async function cmaCall(
    h: McpConformanceHarness,
    token: string,
    path: string,
    method: "GET" | "POST" | "DELETE" = "GET",
    body?: unknown,
  ) {
    const response = await h.fetchPublic(`/v1${path}`, {
      method,
      headers: cmaHeaders(token),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      /* keep raw text */
    }
    return { status: response.status, text, json, headers: response.headers };
  }

  async function proxyCall(
    h: McpConformanceHarness,
    token: string | null,
    sessionId: string,
    serverName: string,
    rpcMethod = "tools/list",
    extraHeaders: Record<string, string> = {},
  ) {
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...extraHeaders,
    };
    if (token !== null) {
      headers["x-api-key"] = token;
    }
    const response = await h.fetchPublic(`/v1/oma/mcp-proxy/${sessionId}/${serverName}`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: rpcMethod,
        params: rpcMethod === "initialize"
          ? { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "conformance", version: "1.0.0" } }
          : rpcMethod === "tools/call"
            ? { name: "ping", arguments: {} }
            : {},
      }),
    });
    const text = await response.text();
    return { status: response.status, text, headers: response.headers };
  }

  async function waitForTurnCompletion(h: McpConformanceHarness, sessionId: string) {
    await expect
      .poll(
        async () => {
          const turns = await oaiCall(h, h.tokens.owner, `/agents/sessions/${sessionId}/turns`);
          if (turns.status !== 200) return `status:${turns.status}`;
          const list = turns.json?.data as Array<{ status?: string }> | undefined;
          if (!list || list.length === 0) return "no-turns";
          return list.map((turn) => turn.status).join(",");
        },
        { timeout: 30_000, interval: 100 },
      )
      .toBe("completed");
    await expect
      .poll(async () => h.activeExecutionCount(sessionId), { timeout: 15_000, interval: 100 })
      .toBe(0);
  }

  describe("MCP core semantics conformance (#542)", () => {
    for (const source of ["saved", "inline"] as const) {
      for (const headerMode of ["absent", "empty", "nonempty"] as const) {
        it(
          `${source} agent with ${headerMode} safe HTTP headers executes upstream, validates responses, isolates tenants, and admits exactly one session + initial execution`,
          async () => {
            const h = await createHarness();
            try {
              const safeHeaders = { "X-Workspace-Tag": "keep-this-option", "Accept-Language": "en-US" };
              const transport = {
                type: "http" as const,
                server_url: h.mcpUrl,
                ...(headerMode === "absent" ? {} : { headers: headerMode === "empty" ? {} : safeHeaders }),
              };
              const agentPayload = {
                model: h.modelHandle,
                tools: [{ type: "mcp" as const, server_label: "lookup", transport }],
              };

              const vaultRes = await oaiCall(h, h.tokens.owner, "/vaults", "POST", { name: "Conformance Vault" });
              expect(vaultRes.status, vaultRes.text).toBe(200);
              const vaultId = vaultRes.json.id as string;
              const credRes = await oaiCall(h, h.tokens.owner, `/vaults/${vaultId}/credentials`, "POST", {
                name: "MCP Bearer",
                auth: { type: "static_bearer", mcp_server_url: h.mcpUrl, token: "vault-secret-conformance" },
              });
              expect(credRes.status, credRes.text).toBe(200);
              expect(validateOpenAIAgentsSchema(credRes.json, "vaults.credentials.Credential")).toEqual({ success: true });
              expect(credRes.text).not.toContain("vault-secret-conformance");

              h.resetUpstream({ requiredAuthorization: "Bearer vault-secret-conformance" });

              let savedAgentId: string | undefined;
              if (source === "saved") {
                const createdAgent = await oaiCall(h, h.tokens.owner, "/agents", "POST", agentPayload);
                expect(createdAgent.status, createdAgent.text).toBe(200);
                expect(validateOpenAIAgentsSchema(createdAgent.json, "agents.Agent")).toEqual({ success: true });
                savedAgentId = createdAgent.json.id as string;
                const retrievedAgent = await oaiCall(h, h.tokens.owner, `/agents/${savedAgentId}`);
                expect(retrievedAgent.status, retrievedAgent.text).toBe(200);
                expect(validateOpenAIAgentsSchema(retrievedAgent.json, "agents.Agent")).toEqual({ success: true });
                expect(retrievedAgent.json.tools).toEqual([
                  expect.objectContaining({
                    type: "mcp",
                    server_label: "lookup",
                    transport: {
                      type: "http",
                      server_url: h.mcpUrl,
                      headers: headerMode === "nonempty" ? safeHeaders : {},
                    },
                  }),
                ]);
              }

              const createBody = {
                ...(savedAgentId ? { agent_id: savedAgentId } : { agent: agentPayload }),
                environment: { type: "none" as const },
                vault_ids: [vaultId],
                input: "Call ping once",
                metadata: { suite: "mcp-conformance" },
              };

              const before = await h.admissionCounts();
              const beforeTools = h.mcpToolCallCount();

              // Invalid credentials & foreign-tenant saved agent must fail with zero side effects.
              const invalidAuth = await oaiCall(h, h.tokens.invalid, "/agents/sessions", "POST", createBody);
              expect(invalidAuth.status).toBe(401);
              if (savedAgentId) {
                const foreignAgent = await oaiCall(h, h.tokens.other, "/agents/sessions", "POST", createBody);
                expect(foreignAgent.status).toBe(404);
              }
              expect(await h.admissionCounts()).toEqual(before);

              // Accepted create admits exactly one Session and one initial execution.
              const created = await oaiCall(h, h.tokens.owner, "/agents/sessions", "POST", createBody);
              expect(created.status, created.text).toBe(201);
              expect(validateOpenAIAgentsSchema(created.json, "agents.AgentSession")).toEqual({ success: true });
              const sessionId = created.json.id as string;

              const expectedSessionTools = [
                expect.objectContaining({
                  type: "mcp",
                  server_label: "lookup",
                  transport: { type: "http", server_url: h.mcpUrl },
                }),
              ];
              expect(created.json.agent.tools).toEqual(expectedSessionTools);
              expect("headers" in created.json.agent.tools[0].transport).toBe(false);

              const retrieved = await oaiCall(h, h.tokens.owner, `/agents/sessions/${sessionId}`);
              expect(retrieved.status, retrieved.text).toBe(200);
              expect(validateOpenAIAgentsSchema(retrieved.json, "agents.AgentSession")).toEqual({ success: true });
              expect(retrieved.json.agent.tools).toEqual(expectedSessionTools);

              const listed = await oaiCall(
                h,
                h.tokens.owner,
                `/agents/sessions?agent_id=${encodeURIComponent(created.json.agent.id)}`,
              );
              expect(listed.status, listed.text).toBe(200);
              expect(listed.json.data).toEqual([
                expect.objectContaining({
                  id: sessionId,
                  agent: expect.objectContaining({ tools: expectedSessionTools }),
                }),
              ]);
              expect(validateOpenAIAgentsSchema(listed.json.data[0], "agents.AgentSession")).toEqual({ success: true });

              const updated = await oaiCall(h, h.tokens.owner, `/agents/sessions/${sessionId}`, "POST", {
                metadata: { checked: "yes" },
              });
              expect(updated.status, updated.text).toBe(200);
              expect(validateOpenAIAgentsSchema(updated.json, "agents.AgentSession")).toEqual({ success: true });
              expect(updated.json.agent.tools).toEqual(expectedSessionTools);

              // No credentials, API keys, or headers leaked in any Session response.
              const combinedResponses = JSON.stringify([created.json, retrieved.json, listed.json, updated.json]);
              expect(combinedResponses).not.toContain("vault-secret-conformance");
              expect(combinedResponses).not.toContain(h.tokens.owner);
              expect(combinedResponses).not.toContain("local-model-secret");
              expect(combinedResponses).not.toContain('"headers"');

              // Real end-to-end execution completes through the shared MCP proxy.
              await waitForTurnCompletion(h, sessionId);

              const items = await oaiCall(h, h.tokens.owner, `/agents/sessions/${sessionId}/items`);
              expect(items.status).toBe(200);
              expect(items.json.data).toContainEqual(
                expect.objectContaining({
                  type: "message",
                  role: "user",
                  content: [{ type: "input_text", text: "Call ping once" }],
                }),
              );
              expect(JSON.stringify(items.json.data)).toContain("DONE");

              // Prove one accepted create admitted exactly one Session, one initial event, and one bootstrap execution.
              const after = await h.admissionCounts();
              expect(after.sessions).toBe(before.sessions + 1);
              expect(after.initialEvents).toBe(before.initialEvents + 1);
              expect(await h.bootstrapExecutionCount(sessionId)).toBe(1);
              expect(h.mcpToolCallCount() - beforeTools).toBe(1);

              // Verify upstream MCP `tools/call` received Vault bearer + safe static headers and zero caller secrets.
              const toolCallRequests = h.mcpRequests().filter((req) => {
                if (req.method !== "POST" || !req.body) return false;
                try {
                  return (JSON.parse(req.body) as { method?: string }).method === "tools/call";
                } catch {
                  return false;
                }
              });
              expect(toolCallRequests).toHaveLength(1);
              const upstreamCall = toolCallRequests[0]!;
              expect(upstreamCall.headers.get("authorization")).toBe("Bearer vault-secret-conformance");
              expect(JSON.stringify([...upstreamCall.headers])).not.toContain(h.tokens.owner);
              for (const withheld of ["x-api-key", "cookie", "proxy-authorization", "x-oma-tenant", "x-oma-session", "x-oma-mcp-server"]) {
                expect(upstreamCall.headers.has(withheld), withheld).toBe(false);
              }
              if (headerMode === "nonempty") {
                expect(upstreamCall.headers.get("x-workspace-tag")).toBe("keep-this-option");
                expect(upstreamCall.headers.get("accept-language")).toBe("en-US");
              } else {
                expect(upstreamCall.headers.get("x-workspace-tag")).toBeNull();
              }

              // Cross-tenant isolation: reads, updates, lists, and direct MCP proxy access all denied.
              expect((await oaiCall(h, h.tokens.other, `/agents/sessions/${sessionId}`)).status).toBe(404);
              expect(
                (await oaiCall(h, h.tokens.other, `/agents/sessions/${sessionId}`, "POST", { metadata: { stolen: "yes" } })).status,
              ).toBe(404);
              const otherList = await oaiCall(h, h.tokens.other, "/agents/sessions");
              expect(otherList.status).toBe(200);
              expect(otherList.json.data.map((s: { id: string }) => s.id)).not.toContain(sessionId);
              expect(
                (await oaiCall(h, h.tokens.other, `/agents/sessions?agent_id=${encodeURIComponent(created.json.agent.id)}`)).json.data,
              ).toEqual([]);
              expect((await oaiCall(h, h.tokens.invalid, `/agents/sessions/${sessionId}`)).status).toBe(401);
              expect((await oaiCall(h, h.tokens.invalid, "/agents/sessions")).status).toBe(401);

              const seenBeforeCrossTenantProxy = h.mcpRequests().length;
              expect((await proxyCall(h, h.tokens.other, sessionId, "lookup")).status).toBe(403);
              expect(h.mcpRequests().length).toBe(seenBeforeCrossTenantProxy);

              // Standalone saved Agent retains its safe headers untouched.
              if (savedAgentId) {
                const reread = await oaiCall(h, h.tokens.owner, `/agents/${savedAgentId}`);
                expect(reread.status).toBe(200);
                expect(reread.json.tools).toEqual([
                  expect.objectContaining({
                    transport: {
                      type: "http",
                      server_url: h.mcpUrl,
                      headers: headerMode === "nonempty" ? safeHeaders : {},
                    },
                  }),
                ]);
              }
            } finally {
              await h.dispose();
            }
          },
          60_000,
        );
      }
    }

    it("rejects sensitive, reserved, and malformed HTTP MCP headers before admission with identical typed errors and zero side effects", async () => {
      const h = await createHarness();
      try {
        h.resetUpstream();
        const before = await h.admissionCounts();
        const beforeModel = h.modelCalls();
        const secret = "inline-private-secret-999";

        const sensitiveCases: Array<Record<string, string>> = [
          { Authorization: `Bearer ${secret}` },
          { "Proxy-Authorization": `Basic ${secret}` },
          { Cookie: `sid=${secret}` },
          { "Set-Cookie": `sid=${secret}` },
          { "X-Api-Key": secret },
          { "api-key": secret },
          { "X-Auth-Token": secret },
          { "X-Custom-Secret": secret },
          { "X-Service-Token": secret },
          { "X-Workspace-Tag": `oma_vault_${secret}` },
        ];

        for (const headers of sensitiveCases) {
          const tool = { type: "mcp", server_label: "lookup", transport: { type: "http", server_url: h.mcpUrl, headers } };
          const agentRes = await oaiCall(h, h.tokens.owner, "/agents", "POST", { model: h.modelHandle, tools: [tool] });
          expect(agentRes.status, agentRes.text).toBe(400);
          expect(agentRes.json).toMatchObject({
            error: { type: "invalid_request_error", code: "sensitive_mcp_header", param: "tools.0.transport.headers" },
          });
          expect(agentRes.text).not.toContain(secret);

          const sessionRes = await oaiCall(h, h.tokens.owner, "/agents/sessions", "POST", {
            agent: { model: h.modelHandle, tools: [tool] },
            environment: { type: "none" },
            input: "Must not admit",
          });
          expect(sessionRes.status, sessionRes.text).toBe(400);
          expect(sessionRes.json).toMatchObject({
            error: { type: "invalid_request_error", code: "sensitive_mcp_header", param: "agent.tools.0.transport.headers" },
          });
          expect(sessionRes.text).not.toContain(secret);
        }

        const malformedCases: Array<Record<string, string>> = [
          { "Bad Header": "value" },
          { "": "value" },
          { "X-Workspace-Tag": `bad\r\nX-Injected: ${secret}` },
          { "X-Workspace-Tag": "one", "x-workspace-tag": "two" },
          { "X-OMA-Tenant": "victim" },
          { Host: "evil.example.test" },
          { "Mcp-Session-Id": "forged-session" },
        ];

        for (const headers of malformedCases) {
          const tool = { type: "mcp", server_label: "lookup", transport: { type: "http", server_url: h.mcpUrl, headers } };
          const sessionRes = await oaiCall(h, h.tokens.owner, "/agents/sessions", "POST", {
            agent: { model: h.modelHandle, tools: [tool] },
            environment: { type: "none" },
            input: "Must not admit",
          });
          expect(sessionRes.status, sessionRes.text).toBe(400);
          expect(sessionRes.json).toMatchObject({
            error: { type: "invalid_request_error", code: "invalid_mcp_header", param: "agent.tools.0.transport.headers" },
          });
          expect(sessionRes.text).not.toContain(secret);
        }

        // Non-string header value fails schema validation with 400.
        const nonStringRes = await oaiCall(h, h.tokens.owner, "/agents/sessions", "POST", {
          agent: {
            model: h.modelHandle,
            tools: [{ type: "mcp", server_label: "lookup", transport: { type: "http", server_url: h.mcpUrl, headers: { "X-Tag": 123 } } }],
          },
          environment: { type: "none" },
          input: "Must not admit",
        });
        expect(nonStringRes.status, nonStringRes.text).toBe(400);
        expect(nonStringRes.json).toMatchObject({ error: { type: "invalid_request_error", code: "invalid_request" } });

        // Zero execution side effects across all rejections.
        expect(await h.admissionCounts()).toEqual(before);
        expect(h.modelCalls()).toBe(beforeModel);
        expect(h.mcpRequests()).toEqual([]);
      } finally {
        await h.dispose();
      }
    }, 60_000);

    it("rejects unsupported MCP options before admission with identical 501 unsupported_feature errors and zero side effects", async () => {
      const h = await createHarness();
      try {
        h.resetUpstream();
        const before = await h.admissionCounts();
        const beforeModel = h.modelCalls();

        const unsupportedCases: Array<{ tool: Record<string, unknown>; param: string }> = [
          {
            tool: { type: "mcp", server_label: "local", transport: { type: "stdio", command: "node", cwd: "/workspace" } },
            param: "agent.tools.0.transport",
          },
          {
            tool: { type: "mcp", server_label: "envmcp", connection_origin: "environment", transport: { type: "http", server_url: h.mcpUrl } },
            param: "agent.tools.0.connection_origin",
          },
          {
            tool: { type: "mcp", server_label: "cred", credential_id: "cred_explicit", transport: { type: "http", server_url: h.mcpUrl } },
            param: "agent.tools.0.credential_id",
          },
          {
            tool: { type: "mcp", server_label: "req", required: true, transport: { type: "http", server_url: h.mcpUrl } },
            param: "agent.tools.0.required",
          },
          {
            tool: { type: "mcp", server_label: "meta", request_metadata: { region: "us" }, transport: { type: "http", server_url: h.mcpUrl } },
            param: "agent.tools.0.request_metadata",
          },
        ];

        for (const testCase of unsupportedCases) {
          const res = await oaiCall(h, h.tokens.owner, "/agents/sessions", "POST", {
            agent: { model: h.modelHandle, tools: [testCase.tool] },
            environment: { type: "none" },
            input: "Must not admit",
          });
          expect(res.status, res.text).toBe(501);
          expect(res.json).toMatchObject({
            error: { type: "server_error", code: "unsupported_feature", param: testCase.param },
          });
        }

        expect(await h.admissionCounts()).toEqual(before);
        expect(h.modelCalls()).toBe(beforeModel);
        expect(h.mcpRequests()).toEqual([]);
      } finally {
        await h.dispose();
      }
    }, 60_000);

    it("supports anonymous MCP access with safe static headers while withholding caller credentials", async () => {
      const h = await createHarness();
      try {
        h.resetUpstream({ requiredAuthorization: null });
        const created = await oaiCall(h, h.tokens.owner, "/agents/sessions", "POST", {
          agent: {
            model: h.modelHandle,
            tools: [{
              type: "mcp",
              server_label: "lookup",
              transport: { type: "http", server_url: h.mcpUrl, headers: { "X-Workspace-Tag": "anon-safe" } },
            }],
          },
          environment: { type: "none" },
          vault_ids: [],
          input: "Call ping anonymously",
        });
        expect(created.status, created.text).toBe(201);
        const sessionId = created.json.id as string;
        await waitForTurnCompletion(h, sessionId);

        const toolCalls = h.mcpRequests().filter((req) => req.body.includes('"tools/call"'));
        expect(toolCalls).toHaveLength(1);
        expect(toolCalls[0]!.headers.has("authorization")).toBe(false);
        expect(toolCalls[0]!.headers.get("x-workspace-tag")).toBe("anon-safe");

        // Direct HTTP proxy call with caller credentials strips them and still injects safe static headers.
        h.resetUpstream({ requiredAuthorization: null });
        const initRes = await proxyCall(h, h.tokens.owner, sessionId, "lookup", "initialize", {
          authorization: `Bearer ${h.tokens.owner}`,
          cookie: "openma=private",
          "proxy-authorization": "Basic private",
          "x-oma-tenant": "spoofed",
        });
        expect(initRes.status, initRes.text).toBe(200);
        expect(h.mcpRequests()).toHaveLength(1);
        const directHeaders = h.mcpRequests()[0]!.headers;
        expect(directHeaders.get("x-workspace-tag")).toBe("anon-safe");
        for (const name of ["authorization", "x-api-key", "cookie", "proxy-authorization", "x-oma-tenant"]) {
          expect(directHeaders.has(name), name).toBe(false);
        }

        // Unauthenticated proxy call is refused 401 before reaching upstream.
        const unauth = await proxyCall(h, null, sessionId, "lookup", "initialize");
        expect(unauth.status).toBe(401);
        expect(h.mcpRequests()).toHaveLength(1);
      } finally {
        await h.dispose();
      }
    }, 60_000);

    it("refreshes managed mcp_oauth on 401, persists rotation, preserves safe static headers, and never retries denied access anonymously", async () => {
      const h = await createHarness();
      try {
        const vault = await oaiCall(h, h.tokens.owner, "/vaults", "POST", { name: "OAuth Vault" });
        expect(vault.status).toBe(200);
        const vaultId = vault.json.id as string;
        const oauthCred = await oaiCall(h, h.tokens.owner, `/vaults/${vaultId}/credentials`, "POST", {
          name: "OAuth MCP",
          auth: {
            type: "mcp_oauth",
            mcp_server_url: h.mcpUrl,
            access_token: "stale-oauth-token",
            refresh: {
              client_id: "conformance-client",
              refresh_token: "refresh-v1",
              token_endpoint: h.oauthTokenUrl,
              token_endpoint_auth: { type: "none" },
            },
          },
        });
        expect(oauthCred.status, oauthCred.text).toBe(200);
        expect(oauthCred.text).not.toContain("stale-oauth-token");
        expect(oauthCred.text).not.toContain("refresh-v1");

        const session = await oaiCall(h, h.tokens.owner, "/agents/sessions", "POST", {
          agent: {
            model: h.modelHandle,
            tools: [{
              type: "mcp",
              server_label: "lookup",
              transport: { type: "http", server_url: h.mcpUrl, headers: { "X-Workspace-Tag": "oauth-safe" } },
            }],
          },
          environment: { type: "openai_hosted" },
          vault_ids: [vaultId],
        });
        expect(session.status, session.text).toBe(201);
        const sessionId = session.json.id as string;

        // 401 -> refresh -> retry once with rotated bearer & preserved safe static header.
        h.resetUpstream({
          requiredAuthorization: "Bearer fresh-oauth-token",
          oauthRefreshResponse: {
            status: 200,
            body: { access_token: "fresh-oauth-token", refresh_token: "refresh-v2", expires_in: 3600 },
          },
        });
        const first = await proxyCall(h, h.tokens.owner, sessionId, "lookup", "initialize");
        expect(first.status, first.text).toBe(200);
        expect(h.mcpRequests().map((r) => r.headers.get("authorization"))).toEqual([
          "Bearer stale-oauth-token",
          "Bearer fresh-oauth-token",
        ]);
        for (const req of h.mcpRequests()) {
          expect(req.headers.get("x-workspace-tag")).toBe("oauth-safe");
        }
        expect(h.oauthTokenRequests()).toHaveLength(1);
        expect(h.oauthTokenRequests()[0]!.body).toContain("refresh_token=refresh-v1");

        // Second call uses the persisted fresh token without refreshing again.
        h.resetUpstream({ requiredAuthorization: "Bearer fresh-oauth-token" });
        const second = await proxyCall(h, h.tokens.owner, sessionId, "lookup", "initialize");
        expect(second.status, second.text).toBe(200);
        expect(h.mcpRequests().map((r) => r.headers.get("authorization"))).toEqual(["Bearer fresh-oauth-token"]);
        expect(h.oauthTokenRequests()).toHaveLength(0);

        // Upstream 403 permission denial: never refreshes and never retries anonymously.
        h.resetUpstream({ forceMcpStatus: 403 });
        const denied403 = await proxyCall(h, h.tokens.owner, sessionId, "lookup", "initialize");
        expect(denied403.status).toBe(403);
        expect(h.mcpRequests().map((r) => r.headers.get("authorization"))).toEqual(["Bearer fresh-oauth-token"]);
        expect(h.oauthTokenRequests()).toHaveLength(0);

        // Upstream 401 + refused refresh (400 invalid_grant): returns 401, never retries anonymously.
        h.resetUpstream({
          forceMcpStatus: 401,
          oauthRefreshResponse: { status: 400, body: { error: "invalid_grant" } },
        });
        const denied401 = await proxyCall(h, h.tokens.owner, sessionId, "lookup", "initialize");
        expect(denied401.status).toBe(401);
        expect(h.mcpRequests().map((r) => r.headers.get("authorization"))).toEqual(["Bearer fresh-oauth-token"]);
        expect(h.oauthTokenRequests()).toHaveLength(1);
        expect(h.oauthTokenRequests()[0]!.body).toContain("refresh_token=refresh-v2");

        // Static bearer upstream 401: never retries anonymously.
        const staticVault = await oaiCall(h, h.tokens.owner, "/vaults", "POST", { name: "Static Vault" });
        await oaiCall(h, h.tokens.owner, `/vaults/${staticVault.json.id}/credentials`, "POST", {
          name: "Static",
          auth: { type: "static_bearer", mcp_server_url: h.mcpUrl, token: "rejected-static-token" },
        });
        const staticSession = await oaiCall(h, h.tokens.owner, "/agents/sessions", "POST", {
          agent: {
            model: h.modelHandle,
            tools: [{ type: "mcp", server_label: "lookup", transport: { type: "http", server_url: h.mcpUrl } }],
          },
          environment: { type: "openai_hosted" },
          vault_ids: [staticVault.json.id],
        });
        expect(staticSession.status, staticSession.text).toBe(201);
        h.resetUpstream({ forceMcpStatus: 401 });
        const staticDenied = await proxyCall(h, h.tokens.owner, staticSession.json.id, "lookup", "initialize");
        expect(staticDenied.status).toBe(401);
        expect(h.mcpRequests().map((r) => r.headers.get("authorization"))).toEqual(["Bearer rejected-static-token"]);
      } finally {
        await h.dispose();
      }
    }, 60_000);

    it("refuses foreign Vaults, archived/deleted credentials, archived Vaults, archived Sessions, and undeclared servers without contacting upstream", async () => {
      const h = await createHarness();
      try {
        // 1. Foreign-tenant Vault attached to owner's Session is refused (403), zero upstream calls.
        const foreignVault = await oaiCall(h, h.tokens.other, "/vaults", "POST", { name: "Foreign Vault" });
        expect(foreignVault.status).toBe(200);
        await oaiCall(h, h.tokens.other, `/vaults/${foreignVault.json.id}/credentials`, "POST", {
          name: "Foreign Cred",
          auth: { type: "static_bearer", mcp_server_url: h.mcpUrl, token: "foreign-secret-token" },
        });
        const foreignVaultSession = await oaiCall(h, h.tokens.owner, "/agents/sessions", "POST", {
          agent: {
            model: h.modelHandle,
            tools: [{ type: "mcp", server_label: "lookup", transport: { type: "http", server_url: h.mcpUrl } }],
          },
          environment: { type: "openai_hosted" },
          vault_ids: [foreignVault.json.id],
        });
        expect(foreignVaultSession.status, foreignVaultSession.text).toBe(201);
        h.resetUpstream({ requiredAuthorization: null });
        expect((await proxyCall(h, h.tokens.owner, foreignVaultSession.json.id, "lookup", "initialize")).status).toBe(403);
        expect(h.mcpRequests()).toEqual([]);

        // 2. Deleted credential refuses forwarding (never falls back to anonymous).
        const vault = await oaiCall(h, h.tokens.owner, "/vaults", "POST", { name: "Revocable Vault" });
        const cred = await oaiCall(h, h.tokens.owner, `/vaults/${vault.json.id}/credentials`, "POST", {
          name: "Revocable Cred",
          auth: { type: "static_bearer", mcp_server_url: h.mcpUrl, token: "revocable-secret" },
        });
        const session = await oaiCall(h, h.tokens.owner, "/agents/sessions", "POST", {
          agent: {
            model: h.modelHandle,
            tools: [{ type: "mcp", server_label: "lookup", transport: { type: "http", server_url: h.mcpUrl } }],
          },
          environment: { type: "openai_hosted" },
          vault_ids: [vault.json.id],
        });
        expect(session.status).toBe(201);
        h.resetUpstream({ requiredAuthorization: "Bearer revocable-secret" });
        expect((await proxyCall(h, h.tokens.owner, session.json.id, "lookup", "initialize")).status).toBe(200);

        const deletedCred = await oaiCall(
          h,
          h.tokens.owner,
          `/vaults/${vault.json.id}/credentials/${cred.json.id}`,
          "DELETE",
        );
        expect(deletedCred.status).toBe(200);
        h.resetUpstream({ requiredAuthorization: null });
        expect((await proxyCall(h, h.tokens.owner, session.json.id, "lookup", "initialize")).status).toBe(403);
        expect(h.mcpRequests()).toEqual([]);

        // 3. Archived Vault refuses forwarding even with an active credential inside it.
        const cred2 = await oaiCall(h, h.tokens.owner, `/vaults/${vault.json.id}/credentials`, "POST", {
          name: "Cred In Archived Vault",
          auth: { type: "static_bearer", mcp_server_url: h.mcpUrl, token: "vault-archive-secret" },
        });
        expect(cred2.status).toBe(200);
        h.resetUpstream({ requiredAuthorization: "Bearer vault-archive-secret" });
        expect((await proxyCall(h, h.tokens.owner, session.json.id, "lookup", "initialize")).status).toBe(200);
        const archivedVault = await cmaCall(h, h.tokens.owner, `/vaults/${vault.json.id}/archive`, "POST", {});
        expect(archivedVault.status, archivedVault.text).toBe(200);
        h.resetUpstream({ requiredAuthorization: null });
        expect((await proxyCall(h, h.tokens.owner, session.json.id, "lookup", "initialize")).status).toBe(403);
        expect(h.mcpRequests()).toEqual([]);

        // 4. Archived anonymous Session, undeclared server, and missing Session are refused 403.
        const anonSession = await oaiCall(h, h.tokens.owner, "/agents/sessions", "POST", {
          agent: {
            model: h.modelHandle,
            tools: [{ type: "mcp", server_label: "lookup", transport: { type: "http", server_url: h.mcpUrl } }],
          },
          environment: { type: "openai_hosted" },
          vault_ids: [],
        });
        expect(anonSession.status).toBe(201);
        h.resetUpstream({ requiredAuthorization: null });
        expect((await proxyCall(h, h.tokens.owner, anonSession.json.id, "lookup", "initialize")).status).toBe(200);
        expect((await proxyCall(h, h.tokens.owner, anonSession.json.id, "undeclared", "initialize")).status).toBe(403);
        expect((await proxyCall(h, h.tokens.owner, "session_nonexistent", "lookup", "initialize")).status).toBe(403);

        const archivedSession = await cmaCall(h, h.tokens.owner, `/sessions/${anonSession.json.id}/archive`, "POST", {});
        expect(archivedSession.status, archivedSession.text).toBe(200);
        h.resetUpstream({ requiredAuthorization: null });
        expect((await proxyCall(h, h.tokens.owner, anonSession.json.id, "lookup", "initialize")).status).toBe(403);
        expect(h.mcpRequests()).toEqual([]);
      } finally {
        await h.dispose();
      }
    }, 60_000);
  });
}
