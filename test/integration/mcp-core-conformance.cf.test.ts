// @ts-nocheck
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import {
  createMcpConformanceUpstreamController,
  registerMcpCoreConformanceSuite,
  type McpConformanceHarness,
} from "../fixtures/mcp-core-conformance";

async function sha256Hex(value: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function createCloudflareMcpConformanceHarness(): Promise<McpConformanceHarness> {
  const runId = crypto.randomUUID().slice(0, 8);
  const ownerWorkspace = `mcp-cf-owner-${runId}`;
  const otherWorkspace = `mcp-cf-other-${runId}`;
  const ownerToken = `cf-mcp-owner-${crypto.randomUUID()}`;
  const otherToken = `cf-mcp-other-${crypto.randomUUID()}`;
  const ownerHash = await sha256Hex(ownerToken);
  const otherHash = await sha256Hex(otherToken);

  const modelOrigin = `https://model-${runId}.mcp-conformance.test`;
  const mcpOrigin = `https://mcp-${runId}.mcp-conformance.test`;
  const oauthOrigin = `https://oauth-${runId}.mcp-conformance.test`;
  const mcpUrl = `${mcpOrigin}/mcp`;
  const oauthTokenUrl = `${oauthOrigin}/oauth/token`;
  const modelHandle = `conformance-model-${runId}`;

  const upstream = createMcpConformanceUpstreamController();
  const originalFetch = globalThis.fetch;

  await env.CONFIG_KV.put(
    `apikey:${ownerHash}`,
    JSON.stringify({ tenant_id: ownerWorkspace, credential: { type: "workspace" } }),
  );
  await env.CONFIG_KV.put(
    `apikey:${otherHash}`,
    JSON.stringify({ tenant_id: otherWorkspace, credential: { type: "workspace" } }),
  );

  globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const origin = new URL(request.url).origin;
    if (origin === mcpOrigin) return upstream.handleMcp(request);
    if (origin === oauthOrigin) return upstream.handleOAuthToken(request);
    if (origin === modelOrigin) return upstream.handleModel(request);
    return originalFetch(input, init);
  };

  const dispose = async () => {
    globalThis.fetch = originalFetch;
    await env.CONFIG_KV.delete(`apikey:${ownerHash}`);
    await env.CONFIG_KV.delete(`apikey:${otherHash}`);
  };

  try {
    // Bootstrap D1 migrations and create workspace model card pointing at the controlled model origin.
    const health = await exports.default.fetch(new Request("https://localhost/health"));
    expect(health.status).toBe(200);

    const card = await exports.default.fetch(
      new Request("https://localhost/v1/oma/model_cards", {
        method: "POST",
        headers: { "x-api-key": ownerToken, "content-type": "application/json" },
        body: JSON.stringify({
          model_id: modelHandle,
          model: "claude-sonnet-4-20250514",
          provider: "anthropic",
          base_url: `${modelOrigin}/model`,
          api_key: "local-model-secret",
        }),
      }),
    );
    expect(card.status, await card.clone().text()).toBeLessThan(300);

    return {
      platform: "cloudflare",
      mcpUrl,
      oauthTokenUrl,
      modelHandle,
      tokens: {
        owner: ownerToken,
        other: otherToken,
        invalid: `cf-mcp-invalid-${runId}`,
      },
      fetchPublic: (path, init) => exports.default.fetch(new Request(`https://localhost${path}`, init)),
      async admissionCounts() {
        const count = async (table: string) =>
          Number(
            (
              await env.MAIN_DB.prepare(`SELECT count(*) AS n FROM ${table} WHERE workspace_id = ?`)
                .bind(ownerWorkspace)
                .first()
            )?.n ?? 0,
          );
        const [sessions, initialEvents, executions] = await Promise.all([
          count("managed_sessions"),
          count("managed_session_initial_events"),
          count("managed_session_executions"),
        ]);
        return { sessions, initialEvents, executions };
      },
      async bootstrapExecutionCount(sessionId) {
        const row = await env.MAIN_DB.prepare(
          "SELECT count(*) AS n FROM managed_session_executions WHERE workspace_id = ? AND session_id = ? AND instr(events_json, ?) > 0",
        )
          .bind(ownerWorkspace, sessionId, `bootstrap_${sessionId}:`)
          .first();
        return Number(row?.n ?? 0);
      },
      async activeExecutionCount(sessionId) {
        const row = await env.MAIN_DB.prepare(
          "SELECT count(*) AS n FROM managed_session_executions WHERE workspace_id = ? AND session_id = ? AND state IN ('queued', 'running')",
        )
          .bind(ownerWorkspace, sessionId)
          .first();
        return Number(row?.n ?? 0);
      },
      modelCalls: () => upstream.modelCalls(),
      resetUpstream: (behavior) => upstream.reset(behavior),
      mcpRequests: () => upstream.mcpRequests(),
      oauthTokenRequests: () => upstream.oauthTokenRequests(),
      mcpToolCallCount: () => upstream.mcpToolCallCount(),
      dispose,
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

describe("Cloudflare composition", () => {
  registerMcpCoreConformanceSuite({ describe, it, expect }, createCloudflareMcpConformanceHarness);
});
