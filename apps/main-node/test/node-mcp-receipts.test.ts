import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getRequestListener } from "@hono/node-server";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSubprocessSandbox } from "@open-managed-agents/sandbox/adapters/local-subprocess";
import {
  AcpSandboxHarness,
  composeSystemPrompt,
  type HarnessContext,
  type HarnessRuntime,
} from "@open-managed-agents/agent-harness";
import {
  sessionMcpReceiptsResourceFact,
  sessionResourceFacts,
  sessionResourceReminders,
} from "../../../packages/runtime-resource-contract/src/index";
import {
  type McpReceiptIndex,
  type McpReceiptMetadata,
} from "../../../packages/mcp/src/index";
import { loadNodeConfig } from "../src/config";
import { nodeDefaults } from "../src/components";
import { createNodeControlPlane, type NodeControlPlane } from "../src/control-plane";

const planes: NodeControlPlane[] = [];
const servers: Server[] = [];
const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(planes.splice(0).map((cp) => cp.stop("test")));
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

// Deterministic fake ACP agent + offline quote verifier running INSIDE LocalSubprocessSandbox.
const DETERMINISTIC_ACP_AGENT = String.raw`
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

let mcpServers = [];
const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\n");

async function callMcp(server, body) {
  const headers = { "content-type": "application/json", accept: "application/json, text/event-stream" };
  for (const h of server.headers || []) headers[h.name] = h.value;
  return fetch(server.url, { method: "POST", headers, body: JSON.stringify(body) });
}

readline.createInterface({ input: process.stdin }).on("line", async (line) => {
  const msg = JSON.parse(line);
  const reply = (result) => send({ jsonrpc: "2.0", id: msg.id, result });
  if (msg.method === "initialize") {
    return reply({
      protocolVersion: 1,
      agentInfo: { name: "deterministic-receipt-acp", version: "1.0.0" },
      agentCapabilities: { mcpCapabilities: { http: true } },
    });
  }
  if (msg.method === "session/new") {
    mcpServers = msg.params.mcpServers || [];
    return reply({ sessionId: "acp-receipt-sess-1" });
  }
  if (msg.method === "session/prompt") {
    try {
      const promptText = (msg.params.prompt || []).map((b) => b.text || "").join("");
      const receiptsDir = process.env.OMA_MCP_RECEIPTS_DIR;
      const indexPath = process.env.OMA_MCP_RECEIPTS_INDEX;
      const capPath = process.env.OMA_MCP_RECEIPTS_CAPABILITIES;
      const cap = JSON.parse(fs.readFileSync(capPath, "utf8"));
      const server = mcpServers[0];

      // 1. Ordinary tool call
      const ordRes = await callMcp(server, {
        jsonrpc: "2.0", id: "call-ord", method: "tools/call",
        params: { name: "search", arguments: { q: "policy", page: 1 } },
      });
      const ordJson = await ordRes.json();

      // 2. Large tool call (> 64 KiB -> offloaded inline with summary + locator)
      const largeRes = await callMcp(server, {
        jsonrpc: "2.0", id: "call-large", method: "tools/call",
        params: { name: "get_full_text", arguments: { doc_id: "doc-77", page: 2 } },
      });
      const largeJson = await largeRes.json();
      const largeLocator = largeJson.result._meta["openma/mcp_receipt"];

      // 3. Failed tool call (JSON-RPC error)
      const failRes = await callMcp(server, {
        jsonrpc: "2.0", id: "call-fail", method: "tools/call",
        params: { name: "broken_tool", arguments: { id: "missing" } },
      });
      await failRes.json();

      // 4. SSE streaming tool call
      const sseRes = await callMcp(server, {
        jsonrpc: "2.0", id: "call-sse", method: "tools/call",
        params: { name: "stream_doc", arguments: { doc_id: "doc-sse" } },
      });
      const sseText = await sseRes.text();

      // Offline reader & quote verifier against the real mirrored read-only receipt files on disk!
      const index = JSON.parse(fs.readFileSync(indexPath, "utf8"));
      const largeHostMeta = JSON.parse(fs.readFileSync(path.join(receiptsDir, "calls", largeLocator.receipt_id, "meta.json"), "utf8"));
      const largeRawBytes = fs.readFileSync(path.join(receiptsDir, "calls", largeLocator.receipt_id, "response.raw"));
      const computedSha = createHash("sha256").update(largeRawBytes).digest("hex");
      const rawRpc = JSON.parse(largeRawBytes.toString("utf8"));
      const fullDoc = JSON.parse(rawRpc.result.content[0].text);
      const quote = "Clause 12.1: Platform receipts are scrubbed and read-only.";
      const quoteVerified = fullDoc.full_text.includes(quote);

      fs.writeFileSync("acp-report.json", JSON.stringify({
        env: {
          mode: process.env.OMA_MCP_RECEIPTS_MODE,
          dir: receiptsDir,
          index: indexPath,
          capabilities: capPath,
          adapters: process.env.OMA_MCP_RECEIPTS_ADAPTERS,
        },
        promptHasGuidance: promptText.includes("/oma/mcp-receipts/index.json"),
        capabilities: cap,
        ordinaryText: ordJson.result.content[0].text,
        largeInlineText: largeJson.result.content[0].text,
        largeLocator,
        sseHadProgress: sseText.includes("notifications/progress"),
        indexStates: index.receipts.map((r) => [r.jsonrpc_id, r.state, r.offloaded_inline]),
        digestMatches: computedSha === largeHostMeta.transport.raw_sha256,
        quoteVerified,
        largeDocPage: fullDoc.page,
        largeArgs: largeHostMeta.request.arguments,
      }, null, 2));

      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "acp-receipt-sess-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "verified:" + quoteVerified + ":calls=" + index.receipts.length },
          },
        },
      });
      reply({ stopReason: "end_turn" });
    } catch (err) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: String(err && err.stack || err) } });
    }
  }
});
`;

describe("Node control-plane end-to-end MCP receipt files for acp-sandbox (#567)", () => {
  it("captures scrubbed receipts over real Node HTTP gateway, mirrors read-only files to acp-sandbox, runs offline quote verifier, and enforces tenant/session isolation", async () => {
    const root = await mkdtemp(join(tmpdir(), "oma-node-mcp-receipts-"));
    dirs.push(root);

    const vaultSecret = "upstream_vault_bearer_super_secret_42";
    const quote = "Clause 12.1: Platform receipts are scrubbed and read-only.";
    const largeDocPayload = JSON.stringify({
      document_id: "doc-77",
      page: 2,
      total_pages: 5,
      full_text: `Header.\n${quote}\n${"Detailed evidence paragraph. ".repeat(2600)}\nEchoed secret check: ${vaultSecret}`,
    });
    expect(Buffer.byteLength(largeDocPayload)).toBeGreaterThan(64 * 1024);

    // 1. Real upstream HTTP MCP server verifying Vault bearer injection.
    const upstreamAuthSeen: string[] = [];
    const upstreamMcp = createServer(async (req, res) => {
      upstreamAuthSeen.push(String(req.headers.authorization ?? ""));
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id: string;
        params: { name: string; arguments?: Record<string, unknown> };
      };
      if (rpc.params.name === "search") {
        res.writeHead(200, { "content-type": "application/json", "set-cookie": "upstream=secret_cookie" }).end(
          JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "search-hit-1" }] } }),
        );
        return;
      }
      if (rpc.params.name === "get_full_text") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: largeDocPayload }] } }),
        );
        return;
      }
      if (rpc.params.name === "broken_tool") {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ jsonrpc: "2.0", id: rpc.id, error: { code: -32042, message: `failed with ${vaultSecret}` } }),
        );
        return;
      }
      if (rpc.params.name === "stream_doc") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1, total: 1 } })}\n\n`);
        res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: "sse-body-complete" }] } })}\n\n`);
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(upstreamMcp);
    await new Promise<void>((resolve) => upstreamMcp.listen(0, "127.0.0.1", resolve));
    const upstreamMcpUrl = `http://127.0.0.1:${(upstreamMcp.address() as AddressInfo).port}/mcp`;

    // 2. Real Node HTTP gateway hosting the full control plane.
    let cp!: NodeControlPlane;
    const cpServer = createServer((req, res) => getRequestListener(cp.fetch)(req, res));
    servers.push(cpServer);
    await new Promise<void>((resolve) => cpServer.listen(0, "127.0.0.1", resolve));
    const publicBaseUrl = `http://127.0.0.1:${(cpServer.address() as AddressInfo).port}`;

    cp = await createNodeControlPlane(await nodeDefaults(loadNodeConfig({
      NODE_ENV: "test",
      AUTH_DISABLED: "0",
      API_KEY: "test-admin",
      PUBLIC_BASE_URL: publicBaseUrl,
      PLATFORM_ROOT_SECRET: "test-root-secret-for-mcp-receipts-e2e",
      OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
      MEMORY_QUEUE: "disabled",
      LOG_LEVEL: "silent",
      DATABASE_PATH: join(root, "db.sqlite"),
      AUTH_DATABASE_PATH: join(root, "auth.sqlite"),
      SANDBOX_WORKDIR: join(root, "sandboxes"),
      MEMORY_BLOB_DIR: join(root, "memories"),
      FILES_BLOB_DIR: join(root, "files"),
      SESSION_OUTPUTS_DIR: join(root, "outputs"),
      ANTHROPIC_API_KEY: "unused",
    })));
    planes.push(cp);

    const api = async (path: string, apiKey: string, body?: unknown, method = "POST") => {
      const res = await fetch(`${publicBaseUrl}${path}`, {
        method,
        headers: {
          "x-api-key": apiKey,
          "content-type": "application/json",
          "anthropic-beta": "managed-agents-2026-04-01",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const json = await res.json();
      return { status: res.status, json };
    };

    // Provision a second workspace + hashed API key for strict tenant isolation checks.
    const tenantBId = "tenant_beta";
    const { sha256Hex } = await import("@open-managed-agents/http-routes");
    const betaRawKey = "oma_beta_tenant_isolation_key_123456";
    const betaHash = await sha256Hex(betaRawKey);
    await cp.components.database.sql
      .prepare('INSERT INTO tenant (id, name, "createdAt", "updatedAt") VALUES (?, ?, ?, ?)')
      .bind(tenantBId, "Tenant Beta", Date.now(), Date.now())
      .run();
    await cp.components.database.sql
      .prepare(
        "INSERT INTO api_keys (id, tenant_id, user_id, name, prefix, hash, credential_type, environment_id, created_at) VALUES (?, ?, NULL, ?, ?, ?, 'workspace', NULL, ?)",
      )
      .bind("key_beta_1", tenantBId, "beta", "oma_beta", betaHash, Date.now())
      .run();

    // Create Vault + static bearer credential + Environment + Agent + two Sessions in default tenant.
    const vaultRes = await api("/v1/vaults", "test-admin", { display_name: "mcp-secrets" });
    expect(vaultRes.status, JSON.stringify(vaultRes.json)).toBeLessThan(300);
    const vaultId = (vaultRes.json as { id: string }).id;
    const credRes = await api(`/v1/vaults/${vaultId}/credentials`, "test-admin", {
      display_name: "Docs MCP Token",
      auth: { type: "static_bearer", mcp_server_url: upstreamMcpUrl, token: vaultSecret },
    });
    expect(credRes.status, JSON.stringify(credRes.json)).toBeLessThan(300);

    const envRes = await api("/v1/environments", "test-admin", {
      name: "acp-env",
      config: { type: "cloud", networking: { type: "unrestricted" } },
    });
    expect(envRes.status, JSON.stringify(envRes.json)).toBeLessThan(300);
    const environmentId = (envRes.json as { id: string }).id;

    const agentRes = await api("/v1/agents", "test-admin", {
      name: "ACP Receipt Agent",
      model: "deepseek-flash",
      system: "Use MCP receipts for large responses.",
      mcp_servers: [{ name: "docs", type: "url", url: upstreamMcpUrl }],
      tools: [{ type: "mcp_toolset", mcp_server_name: "docs" }],
    });
    expect(agentRes.status, JSON.stringify(agentRes.json)).toBeLessThan(300);
    const agent = agentRes.json as { id: string; version: number };

    const sessARes = await api("/v1/sessions", "test-admin", {
      agent: { type: "agent", id: agent.id, version: agent.version },
      environment_id: environmentId,
      vault_ids: [vaultId],
    });
    expect(sessARes.status, JSON.stringify(sessARes.json)).toBeLessThan(300);
    const sessionA = sessARes.json as { id: string };

    const sessBRes = await api("/v1/sessions", "test-admin", {
      agent: { type: "agent", id: agent.id, version: agent.version },
      environment_id: environmentId,
      vault_ids: [vaultId],
    });
    expect(sessBRes.status, JSON.stringify(sessBRes.json)).toBeLessThan(300);
    const sessionB = sessBRes.json as { id: string };

    // Issue real attempt-scoped sandbox tokens via the real execution coordinator & sandbox token store.
    const { SqlSessionExecutionCoordinator } = await import("@open-managed-agents/session-runtime-sql/coordination");
    const { createSqlSandboxTokenStore } = await import("../../../packages/sandbox-gateway-sql/src/index");
    const { issueSandboxToken } = await import("../../../packages/sandbox-gateway/src/index");
    const coordinator = new SqlSessionExecutionCoordinator(cp.components.database.sql);
    const tokenStore = createSqlSandboxTokenStore(cp.components.database.sql);
    const issueFor = async (sid: string, execId: string) => {
      const nowIso = new Date().toISOString();
      await coordinator.admit({
        execution: {
          id: execId,
          workspaceId: "default",
          sessionId: sid,
          admittedAt: nowIso,
          events: [{ id: `evt_${execId}`, type: "user.message", content: [], processedAt: nowIso }],
        },
      });
      const claimed = await coordinator.claim({
        workspaceId: "default",
        sessionId: sid,
        ownerId: "test-worker",
        attemptId: `attempt_${execId}`,
        claimedAt: nowIso,
        leaseTtlMs: 60_000,
      });
      if (claimed.type !== "claimed") throw new Error(`Expected claim for ${sid}`);
      return issueSandboxToken(tokenStore, claimed.fence, { scope: "all" });
    };
    const tokenA = await issueFor(sessionA.id, "exec_a_1");
    const tokenB = await issueFor(sessionB.id, "exec_b_1");

    // 3. Run real AcpSandboxHarness inside LocalSubprocessSandbox with deterministic ACP agent.
    const workdir = join(root, "acp-workdir");
    const sandbox = new LocalSubprocessSandbox({ workdir });
    const fakeAgentPath = join(root, "deterministic-acp.cjs");
    await writeFile(fakeAgentPath, DETERMINISTIC_ACP_AGENT, "utf8");

    const facts = sessionResourceFacts({
      workspaceRoot: "/workspace",
      outputs: { path: "/mnt/session/outputs" },
      mcpReceipts: sessionMcpReceiptsResourceFact({ mode: "files", adapters: [] }),
    });
    const systemPrompt = composeSystemPrompt("Agent system prompt.", sessionResourceReminders(facts, { outputsGuidedByPlatform: true }));
    const history: any[] = [{ type: "user.message", id: "u1", content: [{ type: "text", text: "verify receipts" }] }];
    const runtime: HarnessRuntime = {
      sandbox,
      history: { getEvents: () => history } as any,
      broadcast: (event) => { history.push(event); },
      broadcastStreamStart: async () => {},
      broadcastStreamEnd: async () => {},
      broadcastChunk: async () => {},
      broadcastThinkingStart: async () => {},
      broadcastThinkingChunk: async () => {},
      broadcastThinkingEnd: async () => {},
    };

    const harness = new AcpSandboxHarness();
    try {
      await harness.run({
        agent: {
          model: "claude-sonnet-4-6",
          harness: "acp-sandbox",
          mcp_servers: [{ name: "docs", type: "url", url: upstreamMcpUrl }],
          acp: { agent: { id: "deterministic-acp", command: process.execPath, args: [fakeAgentPath], cwd: "/workspace" } },
        },
        session_id: sessionA.id,
        tenant_id: "default",
        userMessage: history[0],
        systemPrompt,
        resourceFacts: facts,
        env: {
          ANTHROPIC_API_KEY: "",
          mcpProxy: { gatewayBaseUrl: publicBaseUrl, sessionsToken: tokenA },
        },
        runtime,
      } as unknown as HarnessContext);
    } finally {
      await harness.dispose("shutdown");
    }

    // 4. Verify ACP child observed capability env vars, prompt guidance, offloaded locator, and verified quote offline!
    const report = JSON.parse(await readFile(join(workdir, "acp-report.json"), "utf8"));
    expect(report.env.mode).toBe("files");
    expect(report.env.adapters).toBe("");
    expect(report.promptHasGuidance).toBe(true);
    expect(report.capabilities).toMatchObject({ mode: "files", read_only: true, session_id: sessionA.id, adapters: [] });
    expect(report.ordinaryText).toBe("search-hit-1");
    expect(report.largeInlineText).toContain("[OpenMA MCP Receipt]");
    expect(report.largeInlineText).toContain(`/oma/mcp-receipts/calls/${report.largeLocator.receipt_id}/response.raw`);
    expect(report.largeLocator).toMatchObject({ state: "complete", offloaded: true });
    expect(report.sseHadProgress).toBe(true);
    expect(report.indexStates).toEqual([
      ["call-ord", "complete", false],
      ["call-large", "complete", true],
      ["call-fail", "failed", false],
      ["call-sse", "complete", false],
    ]);
    expect(report.digestMatches).toBe(true);
    expect(report.quoteVerified).toBe(true);
    expect(report.largeDocPage).toBe(2);
    expect(report.largeArgs).toEqual({ doc_id: "doc-77", page: 2 });

    // Upstream received the Vault bearer on every call, yet ZERO secrets exist in saved receipts!
    expect(upstreamAuthSeen).toEqual([
      `Bearer ${vaultSecret}`,
      `Bearer ${vaultSecret}`,
      `Bearer ${vaultSecret}`,
      `Bearer ${vaultSecret}`,
    ]);
    const largeRawDisk = await readFile(join(workdir, `.mnt/oma/mcp-receipts/calls/${report.largeLocator.receipt_id}/response.raw`), "utf8");
    const indexDisk = await readFile(join(workdir, ".mnt/oma/mcp-receipts/index.json"), "utf8");
    const failEntry = (JSON.parse(indexDisk) as McpReceiptIndex).receipts.find((r) => r.jsonrpc_id === "call-fail")!;
    const failMetaDisk = await readFile(join(workdir, `.mnt/oma/mcp-receipts/calls/${failEntry.receipt_id}/meta.json`), "utf8");
    for (const content of [largeRawDisk, indexDisk, failMetaDisk]) {
      expect(content).not.toContain(vaultSecret);
      expect(content).not.toContain(tokenA);
      expect(content).not.toContain("secret_cookie");
    }
    const failMeta = JSON.parse(failMetaDisk) as McpReceiptMetadata;
    expect(failMeta.attribution.execution_id).toBe("exec_a_1");
    expect(failMeta.state).toBe("failed");

    // Local mirrored receipt file is read-only (no write bits).
    expect((await stat(join(workdir, `.mnt/oma/mcp-receipts/calls/${report.largeLocator.receipt_id}/response.raw`))).mode & 0o222).toBe(0);

    // 5. Real Node auth & isolation checks on /v1/oma/storage/sessions/:sid/objects/mcp-receipts/...
    const selfIndexRes = await fetch(`${publicBaseUrl}/v1/oma/storage/sessions/${sessionA.id}/objects/mcp-receipts/index.json`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    expect(selfIndexRes.status).toBe(200);
    expect(((await selfIndexRes.json()) as McpReceiptIndex).receipts).toHaveLength(4);

    // Cross-session sandbox token B cannot read Session A's receipts.
    const crossSessionRes = await fetch(`${publicBaseUrl}/v1/oma/storage/sessions/${sessionA.id}/objects/mcp-receipts/index.json`, {
      headers: { authorization: `Bearer ${tokenB}` },
    });
    expect(crossSessionRes.status).toBe(401);

    // Cross-tenant API key (Tenant Beta) cannot read Default tenant's Session A receipts.
    const crossTenantRes = await fetch(`${publicBaseUrl}/v1/oma/storage/sessions/${sessionA.id}/objects/mcp-receipts/index.json`, {
      headers: { "x-api-key": betaRawKey },
    });
    expect(crossTenantRes.status).toBe(403);

    // Read-only enforcement on storage route (PUT/DELETE rejected with 403).
    const writeAttempt = await fetch(`${publicBaseUrl}/v1/oma/storage/sessions/${sessionA.id}/objects/mcp-receipts/index.json`, {
      method: "PUT",
      headers: { authorization: `Bearer ${tokenA}`, "content-type": "application/json" },
      body: "{}",
    });
    expect(writeAttempt.status).toBe(403);
  }, 30_000);
});
