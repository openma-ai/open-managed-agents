import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { describe, expect, it } from "vitest";
import {
  createMcpConformanceUpstreamController,
  registerMcpCoreConformanceSuite,
  type McpConformanceHarness,
} from "../../../test/fixtures/mcp-core-conformance";
import { loadNodeConfig } from "../src/config";
import { nodeDefaults } from "../src/components";
import { createNodeControlPlane, type NodeControlPlane } from "../src/control-plane";

async function createNodeMcpConformanceHarness(): Promise<McpConformanceHarness> {
  const root = await mkdtemp(join(tmpdir(), "oma-mcp-conformance-node-"));
  const upstream = createMcpConformanceUpstreamController();
  let cp: NodeControlPlane | undefined;

  const server = serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (request) => {
      const path = new URL(request.url).pathname;
      if (path === "/mcp") return upstream.handleMcp(request);
      if (path === "/oauth/token") return upstream.handleOAuthToken(request);
      if (path.startsWith("/model/")) return upstream.handleModel(request);
      return cp ? cp.fetch(request) : new Response(null, { status: 503 });
    },
  });

  const dispose = async () => {
    try {
      await cp?.stop("test");
    } finally {
      if ("closeAllConnections" in server) server.closeAllConnections();
      try {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  };

  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing local server address");
    const base = `http://127.0.0.1:${address.port}`;
    cp = await createNodeControlPlane(
      await nodeDefaults(
        loadNodeConfig({
          NODE_ENV: "test",
          AUTH_DISABLED: "0",
          PLATFORM_ROOT_SECRET: "node-mcp-conformance-root-secret-32b",
          OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
          PUBLIC_BASE_URL: base,
          MEMORY_QUEUE: "disabled",
          LOG_LEVEL: "silent",
          DATABASE_PATH: join(root, "oma.db"),
          AUTH_DATABASE_PATH: join(root, "auth.db"),
          SANDBOX_WORKDIR: join(root, "sandbox"),
          MEMORY_BLOB_DIR: join(root, "memory"),
          FILES_BLOB_DIR: join(root, "files"),
          SESSION_OUTPUTS_DIR: join(root, "outputs"),
        }),
      ),
    );
    const sql = cp.components.database.sql;
    const ownerWorkspace = "owner";
    const otherWorkspace = "other";
    const ownerToken = "mcp-conformance-owner";
    const otherToken = "mcp-conformance-other";
    for (const [tenant, token] of [
      [ownerWorkspace, ownerToken],
      [otherWorkspace, otherToken],
    ] as const) {
      await sql
        .prepare(
          "INSERT INTO api_keys (id, tenant_id, name, prefix, hash, credential_type, created_at) VALUES (?, ?, ?, ?, ?, 'workspace', ?)",
        )
        .bind(tenant, tenant, tenant, tenant, createHash("sha256").update(token).digest("hex"), Date.now())
        .run();
    }

    const modelHandle = "conformance-model";
    const card = await cp.fetch(
      new Request(`${base}/v1/oma/model_cards`, {
        method: "POST",
        headers: { "x-api-key": ownerToken, "content-type": "application/json" },
        body: JSON.stringify({
          model_id: modelHandle,
          model: "claude-sonnet-4-20250514",
          provider: "anthropic",
          base_url: `${base}/model`,
          api_key: "local-model-secret",
        }),
      }),
    );
    expect(card.status, await card.clone().text()).toBeLessThan(300);

    await cp.start();

    return {
      platform: "node",
      mcpUrl: `${base}/mcp`,
      oauthTokenUrl: `${base}/oauth/token`,
      modelHandle,
      tokens: {
        owner: ownerToken,
        other: otherToken,
        invalid: "mcp-conformance-invalid",
      },
      fetchPublic: (path, init) => cp!.fetch(new Request(`${base}${path}`, init)),
      async admissionCounts() {
        const count = async (table: string) =>
          Number(
            (
              await sql
                .prepare(`SELECT count(*) AS n FROM ${table} WHERE workspace_id = ?`)
                .bind(ownerWorkspace)
                .first<{ n: number }>()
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
        const row = await sql
          .prepare(
            "SELECT count(*) AS n FROM managed_session_executions WHERE workspace_id = ? AND session_id = ? AND instr(events_json, ?) > 0",
          )
          .bind(ownerWorkspace, sessionId, `bootstrap_${sessionId}:`)
          .first<{ n: number }>();
        return Number(row?.n ?? 0);
      },
      async activeExecutionCount(sessionId) {
        const row = await sql
          .prepare(
            "SELECT count(*) AS n FROM managed_session_executions WHERE workspace_id = ? AND session_id = ? AND state IN ('queued', 'running')",
          )
          .bind(ownerWorkspace, sessionId)
          .first<{ n: number }>();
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

describe("Node composition", () => {
  registerMcpCoreConformanceSuite({ describe, it, expect }, createNodeMcpConformanceHarness);
});
