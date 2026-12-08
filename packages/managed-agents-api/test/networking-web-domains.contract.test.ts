import { describe, expect, it } from "vitest";
import type { AgentStore } from "@open-managed-agents/agent-store";
import type { EnvironmentStore, StoredEnvironment } from "@open-managed-agents/environment-store";
import type { SessionStore, StoredSession } from "@open-managed-agents/session-store";
import {
  admitAllSessionCreates,
  AgentsApplicationService,
  EnvironmentsApplicationService,
  SessionsApplicationService,
  type Agent,
  type Environment,
  type Session,
} from "@open-managed-agents/managed-agents-application";
import { buildManagedAgentsTestApi } from "./test-api";

function buildLiveApi() {
  const workspaceId = "ws_contract";
  const envMap = new Map<string, StoredEnvironment>();
  const agentMap = new Map<string, Agent>();
  const agentVerMap = new Map<string, Agent>();
  const sessionMap = new Map<string, StoredSession>();
  let seq = 0;
  const clock = { now: () => new Date("2026-10-10T10:00:00.000Z") };

  const envStore: EnvironmentStore = {
    async insert(input) {
      const rec = { environment: structuredClone(input.environment), revision: 1 };
      envMap.set(input.environment.id, rec);
      return structuredClone(rec);
    },
    async find(input) {
      const rec = envMap.get(input.environmentId);
      return rec ? structuredClone(rec) : null;
    },
    async replace(input) {
      const cur = envMap.get(input.environmentId);
      if (!cur) return { type: "not_found" };
      const next = { environment: structuredClone(input.next), revision: cur.revision + 1 };
      envMap.set(input.environmentId, next);
      return { type: "replaced", record: structuredClone(next) };
    },
    async archive() {
      return { type: "not_found" };
    },
    async delete() {
      return { type: "not_found" };
    },
    async list() {
      return [];
    },
  };

  const agentStore: AgentStore = {
    async insert(input) {
      const copy = structuredClone(input.agent);
      agentMap.set(copy.id, copy);
      agentVerMap.set(`${copy.id}:${copy.version}`, copy);
      return structuredClone(copy);
    },
    async findCurrent(input) {
      const hit = agentMap.get(input.agentId);
      return hit ? structuredClone(hit) : null;
    },
    async findVersion(input) {
      const hit = agentVerMap.get(`${input.agentId}:${input.version}`);
      return hit ? structuredClone(hit) : null;
    },
    async replaceCurrent(input) {
      const copy = structuredClone(input.next);
      agentMap.set(copy.id, copy);
      agentVerMap.set(`${copy.id}:${copy.version}`, copy);
      return { type: "replaced", agent: structuredClone(copy) };
    },
    async archiveCurrent() {
      return { type: "not_found" };
    },
    async listCurrent() {
      return [];
    },
    async listVersions() {
      return [];
    },
  };

  const sessionStore: SessionStore = {
    async insert(input) {
      const rec = { session: structuredClone(input.session), revision: 1 };
      sessionMap.set(input.session.id, rec);
      return structuredClone(rec);
    },
    async findCurrent(input) {
      const rec = sessionMap.get(input.sessionId);
      return rec ? structuredClone(rec) : null;
    },
    async replaceCurrent(input) {
      const cur = sessionMap.get(input.sessionId);
      if (!cur) return { type: "not_found" };
      const next = { session: structuredClone(input.next), revision: cur.revision + 1 };
      sessionMap.set(input.sessionId, next);
      return { type: "replaced", record: structuredClone(next) };
    },
    async archiveCurrent() {
      return { type: "not_found" };
    },
    async deleteCurrent() {
      return { type: "not_found" };
    },
    async listCurrent() {
      return [];
    },
  };

  const environments = new EnvironmentsApplicationService({
    workspaceId,
    store: envStore,
    clock,
    ids: { nextEnvironmentId: () => `env_${++seq}` },
  });
  const agents = new AgentsApplicationService({
    workspaceId,
    store: agentStore,
    clock,
    ids: { nextAgentId: () => `agent_${++seq}` },
  });
  const sessions = new SessionsApplicationService({
    workspaceId,
    store: sessionStore,
    agents: {
      findCurrent: (q) => agentStore.findCurrent(q),
      findVersion: (q) => agentStore.findVersion(q),
    },
    environments: {
      find: async (q) => (await envStore.find(q))?.environment ?? null,
    },
    resources: {
      resolve: async () => ({ type: "resolved", resources: [], secrets: [] }),
    },
    lifecycle: {
      sessionStarted: async () => undefined,
      sessionStopped: async () => undefined,
    },
    admission: admitAllSessionCreates,
    clock,
    ids: { nextSessionId: () => `sess_${++seq}` },
  });

  const api = buildManagedAgentsTestApi({ environments, agents, sessions });
  return { api, sessionMap };
}

async function postJson(api: ReturnType<typeof buildManagedAgentsTestApi>, path: string, body: unknown) {
  return api.request(path, {
    method: "POST",
    headers: {
      "anthropic-beta": "managed-agents-2026-04-01",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

describe("HTTP contract — #294 environment networking & #296 web tool domains", () => {
  it("returns 400 invalid_request_error for invalid allowed_hosts and limited+packages without allow_package_managers", async () => {
    const { api } = buildLiveApi();

    const schemeRes = await postJson(api, "/v1/environments", {
      name: "bad-scheme",
      config: {
        type: "cloud",
        networking: { type: "limited", allowed_hosts: ["https://example.com"] },
      },
    });
    expect(schemeRes.status).toBe(400);
    expect(await schemeRes.json()).toMatchObject({
      type: "error",
      error: { type: "invalid_request_error" },
    });

    const pkgRes = await postJson(api, "/v1/environments", {
      name: "bad-pkg",
      config: {
        type: "cloud",
        networking: {
          type: "limited",
          allowed_hosts: ["pypi.org"],
          allow_package_managers: false,
        },
        packages: { type: "packages", pip: ["requests"] },
      },
    });
    expect(pkgRes.status).toBe(400);
    expect(await pkgRes.json()).toMatchObject({
      type: "error",
      error: { type: "invalid_request_error" },
    });
  });

  it("accepts null for allowed_domains/blocked_domains and returns 400 invalid_request_error with field+index on invalid domains", async () => {
    const { api } = buildLiveApi();

    const nullRes = await postJson(api, "/v1/agents", {
      name: "null-domains",
      model: "claude-sonnet-4-6",
      tools: [
        {
          type: "agent_toolset_20260401",
          configs: [
            { name: "web_fetch", allowed_domains: null, blocked_domains: null },
            { name: "web_search", allowed_domains: null, blocked_domains: null },
          ],
        },
      ],
    });
    expect(nullRes.status).toBe(201);

    const invalidRes = await postJson(api, "/v1/agents", {
      name: "bad-domain",
      model: "claude-sonnet-4-6",
      tools: [
        {
          type: "agent_toolset_20260401",
          configs: [
            { name: "web_fetch", allowed_domains: ["example.com", "co.uk"] },
          ],
        },
      ],
    });
    expect(invalidRes.status).toBe(400);
    const body = (await invalidRes.json()) as {
      type: string;
      error: { type: string; message: string };
    };
    expect(body.error.type).toBe("invalid_request_error");
    expect(body.error.message).toContain("web_fetch.allowed_domains[1]");
  });

  it("returns 400 invalid_request_error on session create when MCP host or web allowed_domains exceed environment allowed_hosts", async () => {
    const { api } = buildLiveApi();

    const envRes = await postJson(api, "/v1/environments", {
      name: "narrow-env",
      config: {
        type: "cloud",
        networking: {
          type: "limited",
          allowed_hosts: ["*.example.com"],
          allow_mcp_servers: false,
        },
      },
    });
    expect(envRes.status).toBe(201);
    const env = (await envRes.json()) as { id: string };

    const mcpAgentRes = await postJson(api, "/v1/agents", {
      name: "mcp-agent",
      model: "claude-sonnet-4-6",
      mcp_servers: [{ type: "url", name: "ext", url: "https://api.github.com/mcp" }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "ext" }],
    });
    expect(mcpAgentRes.status).toBe(201);
    const mcpAgent = (await mcpAgentRes.json()) as { id: string };

    const badMcpSess = await postJson(api, "/v1/sessions", {
      agent: mcpAgent.id,
      environment_id: env.id,
    });
    expect(badMcpSess.status).toBe(400);
    expect(await badMcpSess.json()).toMatchObject({
      type: "error",
      error: { type: "invalid_request_error" },
    });

    const webAgentRes = await postJson(api, "/v1/agents", {
      name: "web-agent",
      model: "claude-sonnet-4-6",
      tools: [
        {
          type: "agent_toolset_20260401",
          configs: [{ name: "web_search", allowed_domains: ["example.com"] }],
        },
      ],
    });
    expect(webAgentRes.status).toBe(201);
    const webAgent = (await webAgentRes.json()) as { id: string };

    const badWebSess = await postJson(api, "/v1/sessions", {
      agent: webAgent.id,
      environment_id: env.id,
    });
    expect(badWebSess.status).toBe(400);
    expect(await badWebSess.json()).toMatchObject({
      type: "error",
      error: { type: "invalid_request_error" },
    });

    // Narrowed subdomain succeeds
    const goodAgentRes = await postJson(api, "/v1/agents", {
      name: "good-agent",
      model: "claude-sonnet-4-6",
      mcp_servers: [{ type: "url", name: "ok", url: "https://mcp.example.com/rpc" }],
      tools: [
        { type: "mcp_toolset", mcp_server_name: "ok" },
        {
          type: "agent_toolset_20260401",
          configs: [{ name: "web_search", allowed_domains: ["docs.example.com/guide"] }],
        },
      ],
    });
    expect(goodAgentRes.status).toBe(201);
    const goodAgent = (await goodAgentRes.json()) as { id: string };

    const goodSess = await postJson(api, "/v1/sessions", {
      agent: goodAgent.id,
      environment_id: env.id,
    });
    expect(goodSess.status).toBe(201);
  });
});
