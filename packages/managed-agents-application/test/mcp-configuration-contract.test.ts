import { describe, expect, it } from "vitest";
import {
  AgentsApplicationService,
  SessionsApplicationService,
  auditMcpToolOptions,
  isReservedMcpHeaderName,
  isSensitiveMcpHeaderName,
  projectPublicHttpMcpTransport,
  sanitizeSafeMcpHeaders,
  validateMcpHttpHeaders,
} from "../src/index";
import { MemoryAgentStore } from "@open-managed-agents/agent-store-memory";
import { MemoryEnvironmentStore } from "@open-managed-agents/environment-store-memory";
import { MemorySessionStore } from "@open-managed-agents/session-store-memory";

describe("Authoritative MCP configuration & header contract (#542)", () => {
  it("accepts safe non-secret HTTP headers and rejects sensitive headers without echoing values", () => {
    expect(
      validateMcpHttpHeaders({
        "X-Workspace-Tag": "keep-this-option",
        "Accept-Language": "en-US",
        "X-Tenant-Region": "us-east-1",
        "X-Author": "alice",
      }),
    ).toBeNull();

    const secretValue = "super-secret-value-never-echo";
    const sensitiveHeaders = [
      "Authorization",
      "authorization",
      "Proxy-Authorization",
      "Cookie",
      "Set-Cookie",
      "X-Api-Key",
      "api-key",
      "X-Auth-Token",
      "X-Access-Token",
      "X-Csrf-Token",
      "X-Custom-Secret",
      "X-Service-Token",
      "X-Private-Key",
      "X-Db-Password",
      "X-User-Credential",
      "X-OAuth-State",
      "X-Bearer-Header",
      "X-Jwt",
      "X-Auth",
      "X-Service-Api-Key",
    ];
    for (const name of sensitiveHeaders) {
      expect(isSensitiveMcpHeaderName(name), name).toBe(true);
      const issue = validateMcpHttpHeaders({ [name]: secretValue });
      expect(issue, name).toMatchObject({ code: "sensitive_mcp_header", headerName: name });
      expect(issue!.message).not.toContain(secretValue);
    }

    for (const prefix of ["oma_vault_abc123", "oma_sbx_xyz", "sk-ant-req-v1.tok"]) {
      const issue = validateMcpHttpHeaders({ "X-Workspace-Tag": prefix });
      expect(issue, prefix).toMatchObject({ code: "sensitive_mcp_header", headerName: "X-Workspace-Tag" });
      expect(issue!.message).not.toContain(prefix);
    }
  });

  it("rejects malformed header names, malformed values, duplicates, and reserved control headers", () => {
    for (const badName of ["", "Bad Header", "X-Bad:Name", "X-Bad\r\n", "X-Ünicode"]) {
      expect(validateMcpHttpHeaders({ [badName]: "value" }), badName).toMatchObject({
        code: "invalid_mcp_header",
      });
    }

    for (const badValue of ["line1\r\nEvil: 1", "line1\nline2", "null\0byte", "snowman-\u2603"]) {
      const issue = validateMcpHttpHeaders({ "X-Workspace-Tag": badValue });
      expect(issue, badValue).toMatchObject({ code: "invalid_mcp_header", headerName: "X-Workspace-Tag" });
      expect(issue!.message).not.toContain(badValue);
    }

    expect(
      validateMcpHttpHeaders({ "X-Workspace-Tag": "one", "x-workspace-tag": "two" }),
    ).toMatchObject({ code: "invalid_mcp_header" });

    for (const reserved of [
      "Host",
      "Connection",
      "Content-Length",
      "Content-Type",
      "Accept",
      "Transfer-Encoding",
      "X-OMA-Tenant",
      "X-OMA-Session",
      "CF-Connecting-IP",
      "X-Forwarded-For",
      "X-Real-IP",
      "X-Active-Tenant",
      "Mcp-Session-Id",
      "Mcp-Protocol-Version",
      "Last-Event-Id",
    ]) {
      expect(isReservedMcpHeaderName(reserved), reserved).toBe(true);
      expect(validateMcpHttpHeaders({ [reserved]: "val" }), reserved).toMatchObject({
        code: "invalid_mcp_header",
        headerName: reserved,
      });
    }
  });

  it("sanitizes headers defense-in-depth and distinguishes standalone Agent vs Session projection", () => {
    expect(
      sanitizeSafeMcpHeaders({
        "X-Workspace-Tag": "keep",
        Authorization: "Bearer strip-me",
        Cookie: "sid=strip-me",
        "X-OMA-Tenant": "strip-me",
        "Bad Header": "strip-me",
        "X-Bad-Value": "bad\r\nline",
        "x-workspace-tag": "duplicate-dropped",
      }),
    ).toEqual({ "X-Workspace-Tag": "keep" });

    const transport = {
      type: "http" as const,
      server_url: "https://mcp.example.test/rpc",
      headers: { "X-Workspace-Tag": "keep" },
    };
    expect(projectPublicHttpMcpTransport(transport, "standalone_agent")).toEqual({
      type: "http",
      server_url: "https://mcp.example.test/rpc",
      headers: { "X-Workspace-Tag": "keep" },
    });
    expect(projectPublicHttpMcpTransport(transport, "session_agent")).toEqual({
      type: "http",
      server_url: "https://mcp.example.test/rpc",
    });
  });

  it("audits unsupported MCP options while allowing safe non-secret HTTP headers", () => {
    expect(
      auditMcpToolOptions(
        {
          type: "mcp",
          transport: { type: "http" },
          connection_origin: "service",
          credential_id: null,
          required: false,
          request_metadata: {},
        },
        0,
      ),
    ).toEqual([]);

    expect(
      auditMcpToolOptions(
        {
          type: "mcp",
          transport: { type: "stdio" },
          connection_origin: "environment",
          credential_id: "cred_1",
          required: true,
          request_metadata: { region: "us" },
        },
        2,
      ),
    ).toEqual([
      { path: "tools.2.transport", capability: "mcp_stdio" },
      { path: "tools.2.connection_origin", capability: "mcp_environment_origin" },
      { path: "tools.2.credential_id", capability: "mcp_credential_selection" },
      { path: "tools.2.required", capability: "mcp_required_initialization" },
      { path: "tools.2.request_metadata", capability: "mcp_request_metadata" },
    ]);
  });

  it("enforces header validation in AgentsApplicationService and SessionsApplicationService", async () => {
    const agentStore = new MemoryAgentStore();
    const envStore = new MemoryEnvironmentStore();
    const sessionStore = new MemorySessionStore();
    const clock = { now: () => new Date("2026-11-01T00:00:00Z") };
    let seq = 0;

    const agents = new AgentsApplicationService({
      workspaceId: "ws_1",
      store: agentStore,
      clock,
      ids: { nextAgentId: () => `agent_${++seq}` },
    });
    await envStore.insert({
      workspaceId: "ws_1",
      environment: {
        id: "env_1",
        name: "cloud",
        description: null,
        archivedAt: null,
        createdAt: "2026-11-01T00:00:00Z",
        updatedAt: "2026-11-01T00:00:00Z",
        metadata: {},
        config: {
          type: "cloud",
          networking: { type: "unrestricted" },
          packages: { apt: [], cargo: [], gem: [], go: [], npm: [], pip: [] },
        },
      },
    });
    const sessions = new SessionsApplicationService({
      workspaceId: "ws_1",
      store: sessionStore,
      agents: agentStore,
      environments: {
        find: async ({ workspaceId, environmentId }) =>
          (await envStore.find({ workspaceId, environmentId }))?.environment ?? null,
      },
      resources: { resolve: async () => ({ type: "resolved", resources: [], secrets: [] }) },
      lifecycle: { sessionStarted: async () => undefined, sessionStopped: async () => undefined },
      admission: { admit: async () => ({ type: "admitted" }) },
      clock,
      ids: { nextSessionId: () => `session_${++seq}` },
    });

    const badAgent = await agents.createAgent({
      name: "bad",
      model: "claude-sonnet-4-6",
      mcpServers: [{ name: "docs", type: "url", url: "https://docs.test/mcp", headers: { Authorization: "Bearer nope" } }],
      tools: [{ type: "mcp_toolset", mcpServerName: "docs" }],
    });
    expect(badAgent).toMatchObject({ type: "invalid_request" });
    if (badAgent.type === "invalid_request") {
      expect(badAgent.message).not.toContain("nope");
    }

    const okAgent = await agents.createAgent({
      name: "ok",
      model: "claude-sonnet-4-6",
      mcpServers: [{ name: "docs", type: "url", url: "https://docs.test/mcp", headers: { "X-Workspace-Tag": "safe" } }],
      tools: [{ type: "mcp_toolset", mcpServerName: "docs" }],
    });
    expect(okAgent.type).toBe("created");
    if (okAgent.type !== "created") throw new Error("expected created");

    const badOverride = await sessions.createSession({
      agent: {
        type: "overrides",
        agentId: okAgent.agent.id,
        version: okAgent.agent.version,
        mcpServers: [{ name: "docs", type: "url", url: "https://docs.test/mcp", headers: { Cookie: "secret=1" } }],
      },
      environmentId: "env_1",
    });
    expect(badOverride).toMatchObject({ type: "invalid_request" });

    const okSession = await sessions.createSession({
      agent: { type: "versioned", agentId: okAgent.agent.id, version: okAgent.agent.version },
      environmentId: "env_1",
    });
    expect(okSession.type).toBe("created");
    if (okSession.type !== "created") throw new Error("expected session");
    expect(okSession.session.agent.mcpServers).toEqual([
      { name: "docs", type: "url", url: "https://docs.test/mcp", headers: { "X-Workspace-Tag": "safe" } },
    ]);
  });
});
