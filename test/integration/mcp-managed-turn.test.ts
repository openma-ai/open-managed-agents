// @ts-nocheck
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, beforeAll } from "vitest";
import { ensureModelCards } from "./_model-cards";
import { createScriptedMcpServer } from "../fakes/scripted-mcp-server";

beforeAll(() => ensureModelCards(["managed-turn-model"]));

const HEADERS = {
  "x-api-key": "test-key",
  "anthropic-beta": "managed-agents-2026-04-01",
  "content-type": "application/json",
};
const MCP_ORIGIN = "https://managed-turn-mcp.example.test";
const OAUTH_ORIGIN = "https://managed-turn-oauth.example.test";

function api(path: string, init?: RequestInit): Promise<Response> {
  return exports.default.fetch(new Request(`http://localhost${path}`, init));
}

async function post(path: string, body: Record<string, unknown>) {
  return api(path, {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify(body),
  });
}

type ExternalState = {
  oauthRefreshCount: number;
  staleBearerCount: number;
  freshBearerCount: number;
  sawSessionOnToolCall: boolean;
};

function installExternalMocks() {
  const originalFetch = globalThis.fetch;
  const state: ExternalState = {
    oauthRefreshCount: 0,
    staleBearerCount: 0,
    freshBearerCount: 0,
    sawSessionOnToolCall: false,
  };
  const mcp = createScriptedMcpServer({
    sessionId: "managed-turn-session",
    serverInfo: { name: "managed-turn-fake", version: "1.0.0" },
    tools: [{
      name: "echo",
      description: "Echo a value",
      inputSchema: {
        type: "object",
        properties: { value: { type: "string" } },
        required: ["value"],
      },
    }],
    callTool({ arguments: args, request }) {
      state.sawSessionOnToolCall =
        request.headers.get("mcp-session-id") === "managed-turn-session";
      return {
        content: [{ type: "text", text: `echo:${args?.value}` }],
        structuredContent: { echoed: args?.value },
      };
    },
  });

  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);

    if (url.origin === OAUTH_ORIGIN) {
      state.oauthRefreshCount += 1;
      expect(request.method).toBe("POST");
      const body = new URLSearchParams(
        new TextDecoder().decode(await request.arrayBuffer()),
      );
      expect(body.get("grant_type")).toBe("refresh_token");
      expect(body.get("refresh_token")).toBe("refresh-token-1");
      return Response.json({
        access_token: "fresh-access-token",
        refresh_token: "refresh-token-2",
        token_type: "Bearer",
      });
    }

    if (url.origin !== MCP_ORIGIN) return originalFetch(input, init);

    const authorization = request.headers.get("authorization");
    if (authorization === "Bearer stale-access-token") {
      state.staleBearerCount += 1;
      return new Response("expired", { status: 401 });
    }
    if (authorization === "Bearer fresh-access-token") {
      state.freshBearerCount += 1;
    } else {
      return new Response("missing managed bearer", { status: 401 });
    }

    // Keep remote session termination observably asynchronous. The turn is
    // only lifecycle-complete once the runtime publishes status_idle after
    // awaiting MCP cleanup; waiting merely for the final agent.message is a
    // race that fast local machines can hide.
    if (request.method === "DELETE") {
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    return mcp.fetch(request);
  };

  return {
    state,
    mcp,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

describe("managed turn MCP E2E", () => {
  it("proxies official v1 Session and Vault credentials through the real service binding", async () => {
    const external = installExternalMocks();
    let vaultId;
    let credentialId;
    let agentId;
    let environmentId;
    let sessionId;
    try {
      const vaultResponse = await post("/v1/vaults", {
        display_name: `managed-v1-vault-${crypto.randomUUID()}`,
      });
      expect(vaultResponse.status).toBe(201);
      vaultId = ((await vaultResponse.json()) as { id: string }).id;

      const credentialResponse = await post(`/v1/vaults/${vaultId}/credentials`, {
        display_name: "Managed v1 MCP OAuth",
        auth: {
          type: "mcp_oauth",
          mcp_server_url: `${MCP_ORIGIN}/rpc`,
          access_token: "stale-access-token",
          refresh: {
            client_id: "managed-v1-client",
            refresh_token: "refresh-token-1",
            token_endpoint: `${OAUTH_ORIGIN}/token`,
            token_endpoint_auth: { type: "none" },
          },
        },
      });
      expect(credentialResponse.status).toBe(201);
      credentialId = ((await credentialResponse.json()) as { id: string }).id;

      const environmentResponse = await post("/v1/environments", {
        name: `managed-v1-env-${crypto.randomUUID()}`,
        scope: "organization",
        config: {
          type: "cloud",
          networking: { type: "unrestricted" },
          packages: { type: "packages" },
        },
      });
      expect(environmentResponse.status).toBe(201);
      environmentId = ((await environmentResponse.json()) as { id: string }).id;

      const agentResponse = await post("/v1/agents", {
        name: `Managed v1 MCP ${crypto.randomUUID()}`,
        model: "managed-turn-model",
        mcp_servers: [{ type: "url", name: "fake", url: `${MCP_ORIGIN}/rpc` }],
        tools: [{
          type: "mcp_toolset",
          mcp_server_name: "fake",
          default_config: { enabled: true },
        }],
      });
      expect(agentResponse.status).toBe(201);
      const agent = (await agentResponse.json()) as { id: string; version: number };
      agentId = agent.id;

      const sessionResponse = await post("/v1/sessions", {
        agent: { type: "agent", id: agent.id, version: agent.version },
        environment_id: environmentId,
        vault_ids: [vaultId],
      });
      expect(sessionResponse.status).toBe(201);
      sessionId = ((await sessionResponse.json()) as { id: string }).id;

      const proxied = await env.MAIN_MCP.fetch(new Request(`${MCP_ORIGIN}/rpc`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "x-oma-tenant": "default",
          "x-oma-session": sessionId,
          "x-oma-mcp-server": "fake",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "managed-v1-test", version: "1.0.0" },
          },
        }),
      }));
      expect(proxied.status).toBe(200);
      expect((await proxied.json()).result.serverInfo.name).toBe("managed-turn-fake");
      expect(external.state).toMatchObject({
        oauthRefreshCount: 1,
        staleBearerCount: 1,
        freshBearerCount: 1,
      });
    } finally {
      if (sessionId) await api(`/v1/sessions/${sessionId}`, { method: "DELETE", headers: HEADERS });
      if (agentId) await api(`/v1/agents/${agentId}/archive`, { method: "POST", headers: HEADERS });
      if (environmentId) {
        await api(`/v1/environments/${environmentId}`, { method: "DELETE", headers: HEADERS });
      }
      if (credentialId && vaultId) {
        await api(`/v1/vaults/${vaultId}/credentials/${credentialId}`, {
          method: "DELETE",
          headers: HEADERS,
        });
      }
      if (vaultId) await api(`/v1/vaults/${vaultId}`, { method: "DELETE", headers: HEADERS });
      external.restore();
    }
  }, 120_000);
});
