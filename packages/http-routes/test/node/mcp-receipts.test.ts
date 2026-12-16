import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { deflateSync, inflateSync } from "node:zlib";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryBlobStore } from "@open-managed-agents/blob-store";
import { LocalFsBlobStore } from "@open-managed-agents/blob-store/adapters/local-fs";
import {
  OMA_MCP_RECEIPT_CAPABILITY_HEADER,
  OMA_MCP_RECEIPT_ID_HEADER,
  OMA_MCP_RECEIPT_INDEX_PATH_HEADER,
  OMA_MCP_RECEIPT_META_KEY,
  OMA_MCP_RECEIPT_META_PATH_HEADER,
  OMA_MCP_RECEIPT_OFFLOADED_HEADER,
  OMA_MCP_RECEIPT_PATH_HEADER,
  OMA_MCP_RECEIPT_SHA256_HEADER,
  OMA_MCP_RECEIPT_STATE_HEADER,
  type McpReceiptAdapter,
  type McpReceiptIndex,
  type McpReceiptMetadata,
} from "@open-managed-agents/mcp";
import {
  BlobMcpReceiptStore,
  createMcpProxyRoutes,
  createMcpReceiptStorageRoutes,
  forwardMcpProxyRequest,
  type McpProxyPorts,
} from "../../src/proxy";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

function createProxyHarness(options: {
  upstreamFetch: typeof fetch;
  store?: BlobMcpReceiptStore;
  upstreamToken?: string | null;
  refreshedToken?: string | null;
  sessions?: Record<string, { workspaceId: string; url: string }>;
}) {
  const store = options.store ?? new BlobMcpReceiptStore({
    blobs: new InMemoryBlobStore(),
    inlineThresholdBytes: 512,
    maxCaptureBytes: 64 * 1024,
  });
  const sessions = options.sessions ?? {
    sess_a: { workspaceId: "ws_alpha", url: "https://mcp.upstream.test/rpc" },
    sess_b: { workspaceId: "ws_alpha", url: "https://mcp.upstream.test/rpc" },
    sess_other_tenant: { workspaceId: "ws_beta", url: "https://mcp.upstream.test/rpc" },
  };
  const upstreamToken = options.upstreamToken === undefined ? "vault_upstream_secret_token_999" : options.upstreamToken;
  const refreshedToken = options.refreshedToken ?? "vault_refreshed_secret_token_888";

  const ports: McpProxyPorts = {
    sessions: {
      managed: {
        find: async ({ workspaceId, sessionId }) => {
          const found = sessions[sessionId];
          if (!found || found.workspaceId !== workspaceId) return null;
          return {
            archivedAt: null,
            vaultIds: upstreamToken ? ["vault_1"] : [],
            agent: {
              mcpServers: [{ name: "docs", type: "url", url: found.url }],
            },
          };
        },
      },
      legacy: { get: async () => null },
    },
    legacyCredentials: {
      listByVaults: async () => [],
      get: async () => null,
      getRawForRefresh: async () => null,
      refreshAuth: async () => {},
      refreshAuthCAS: async () => false,
    },
    managedCredentials: () => ({
      mcpTarget: async (_scope, upstreamUrl) => upstreamToken === null
        ? null
        : {
            upstreamUrl,
            upstreamToken,
            vaultId: "vault_1",
            credentialId: "cred_1",
            authType: "mcp_oauth" as const,
          },
      forward: async (_ws, _target, send) => {
        const first = await send(upstreamToken);
        if (first.status === 401 && refreshedToken) {
          await first.body?.cancel().catch(() => undefined);
          return {
            response: await send(refreshedToken),
            refreshed: true,
            refreshFailed: false,
            refreshFailureCode: null,
          };
        }
        return { response: first, refreshed: false, refreshFailed: false, refreshFailureCode: null };
      },
    }),
    receipts: store,
    log: { info: () => {}, warn: () => {} },
    fetch: options.upstreamFetch,
  };

  return { ports, store };
}

function toolCallBody(id: string | number, name: string, args: Record<string, unknown> = {}) {
  return JSON.stringify({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name, arguments: args },
  });
}

async function readFetchRequestBody(input: RequestInfo | URL, init?: RequestInit): Promise<string> {
  if (input instanceof Request) return await input.clone().text();
  if (typeof init?.body === "string") return init.body;
  if (init?.body instanceof Uint8Array) return new TextDecoder().decode(init.body);
  if (init?.body instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(init.body));
  return "{}";
}

function readFetchRequestHeaders(input: RequestInfo | URL, init?: RequestInit): Headers {
  return input instanceof Request ? new Headers(input.headers) : new Headers(init?.headers);
}

describe("MCP receipt capture, scrubbing, isolation, adapters, and offline verification", () => {
  it("captures ordinary, large (offloaded vs message_only), failed, partial, and cancelled JSON/SSE receipts with strict complete state semantics", async () => {
    const bigPayload = "Evidence sentence: OpenMA preserves raw MCP receipts verbatim. ".repeat(30);
    let callNum = 0;

    const { ports, store } = createProxyHarness({
      upstreamFetch: (async (url, init) => {
        callNum += 1;
        const body = JSON.parse(await readFetchRequestBody(url, init)) as { id: string | number; method: string; params?: { name?: string } };
        if (body.method === "tools/list") {
          return Response.json({ jsonrpc: "2.0", id: body.id, result: { tools: [] } });
        }
        const toolName = body.params?.name ?? "";

        if (toolName === "ordinary") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: "short ok result" }] },
          });
        }
        if (toolName === "large_doc") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: bigPayload }] },
          });
        }
        if (toolName === "http_fail") {
          return new Response(JSON.stringify({ error: "upstream unavailable" }), {
            status: 502,
            headers: { "content-type": "application/json" },
          });
        }
        if (toolName === "rpc_error") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            error: { code: -32005, message: "document not found" },
          });
        }
        if (toolName === "tool_error") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { isError: true, content: [{ type: "text", text: "permission denied for record" }] },
          });
        }
        if (toolName === "sse_large") {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1, total: 2 } })}\n\n`));
              controller.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { content: [{ type: "text", text: bigPayload }] } })}\n\n`));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream; charset=utf-8" },
          });
        }
        if (toolName === "sse_incomplete") {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\n\n`));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (toolName === "sse_cancel") {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoder.encode(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\n\n`));
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream" },
          });
        }
        if (toolName === "oversized_capture") {
          const huge = "X".repeat(80 * 1024);
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: { content: [{ type: "text", text: huge }] },
          });
        }
        throw new Error(`Unexpected tool ${toolName} (#${callNum})`);
      }) as typeof fetch,
    });

    const scope = { workspaceId: "ws_alpha", sessionId: "sess_a" };
    const callTool = (
      id: string | number,
      name: string,
      args: Record<string, unknown>,
      extraHeaders: Record<string, string> = {},
      signal?: AbortSignal,
    ) => forwardMcpProxyRequest(ports, {
      workspaceId: "ws_alpha",
      sessionId: "sess_a",
      serverName: "docs",
      method: "POST",
      headers: new Headers({ "content-type": "application/json", ...extraHeaders }),
      body: async () => toolCallBody(id, name, args),
      callerKind: "http",
      executionId: "exec_101",
      signal,
    });

    // Non-tools/call passes through without creating a receipt.
    const listRes = await forwardMcpProxyRequest(ports, {
      workspaceId: "ws_alpha",
      sessionId: "sess_a",
      serverName: "docs",
      method: "POST",
      headers: new Headers({ "content-type": "application/json" }),
      body: async () => JSON.stringify({ jsonrpc: "2.0", id: "list-1", method: "tools/list" }),
      callerKind: "http",
    });
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get(OMA_MCP_RECEIPT_ID_HEADER)).toBeNull();
    expect((await store.getIndex(scope)).receipts).toHaveLength(0);

    // 1. Ordinary call: inline untouched + _meta locator + complete receipt.
    const ordinaryRes = await callTool("ord-1", "ordinary", { query: "alpha", page: 1 }, { [OMA_MCP_RECEIPT_CAPABILITY_HEADER]: "files" });
    expect(ordinaryRes.status).toBe(200);
    expect(ordinaryRes.headers.get(OMA_MCP_RECEIPT_STATE_HEADER)).toBe("complete");
    expect(ordinaryRes.headers.get(OMA_MCP_RECEIPT_OFFLOADED_HEADER)).toBe("false");
    const ordinaryJson = await ordinaryRes.json() as any;
    expect(ordinaryJson.result.content[0].text).toBe("short ok result");
    expect(ordinaryJson.result._meta[OMA_MCP_RECEIPT_META_KEY]).toMatchObject({
      state: "complete",
      offloaded: false,
      index_path: "/oma/mcp-receipts/index.json",
    });

    // 2. Large call WITH files capability: offloaded inline with summary + locator; full raw saved.
    const largeFilesRes = await callTool("lg-1", "large_doc", { doc_id: "d-42", page: 2 }, { [OMA_MCP_RECEIPT_CAPABILITY_HEADER]: "files" });
    expect(largeFilesRes.status).toBe(200);
    expect(largeFilesRes.headers.get(OMA_MCP_RECEIPT_STATE_HEADER)).toBe("complete");
    expect(largeFilesRes.headers.get(OMA_MCP_RECEIPT_OFFLOADED_HEADER)).toBe("true");
    const largeReceiptId = largeFilesRes.headers.get(OMA_MCP_RECEIPT_ID_HEADER)!;
    const largeFilesJson = await largeFilesRes.json() as any;
    expect(largeFilesJson.result.content[0].text).toContain(`/oma/mcp-receipts/calls/${largeReceiptId}/response.raw`);
    expect(largeFilesJson.result.content[0].text.length).toBeLessThan(bigPayload.length);
    expect(largeFilesJson.result._meta[OMA_MCP_RECEIPT_META_KEY]).toMatchObject({
      receipt_id: largeReceiptId,
      state: "complete",
      offloaded: true,
      raw_path: `/oma/mcp-receipts/calls/${largeReceiptId}/response.raw`,
      result_path: `/oma/mcp-receipts/calls/${largeReceiptId}/result.json`,
      meta_path: `/oma/mcp-receipts/calls/${largeReceiptId}/meta.json`,
    });
    const rawSaved = await store.getFile(scope, `calls/${largeReceiptId}/response.raw`);
    expect(rawSaved).not.toBeNull();
    expect(new TextDecoder().decode(rawSaved!.bytes)).toContain(bigPayload);
    expect(largeFilesRes.headers.get(OMA_MCP_RECEIPT_SHA256_HEADER)).toBe(rawSaved!.sha256);

    // 3. Large call WITHOUT files capability (message_only): full response inline, raw still saved.
    const largeInlineRes = await callTool("lg-2", "large_doc", { doc_id: "d-43" });
    expect(largeInlineRes.headers.get(OMA_MCP_RECEIPT_OFFLOADED_HEADER)).toBe("false");
    const largeInlineJson = await largeInlineRes.json() as any;
    expect(largeInlineJson.result.content[0].text).toBe(bigPayload);

    // 4. Failed calls: HTTP 502, JSON-RPC error, MCP tool isError=true — none marked "complete".
    const httpFailRes = await callTool("fail-http", "http_fail", {});
    expect(httpFailRes.status).toBe(502);
    expect(httpFailRes.headers.get(OMA_MCP_RECEIPT_STATE_HEADER)).toBe("failed");

    const rpcErrRes = await callTool("fail-rpc", "rpc_error", {});
    expect(rpcErrRes.status).toBe(200);
    expect(rpcErrRes.headers.get(OMA_MCP_RECEIPT_STATE_HEADER)).toBe("failed");

    const toolErrRes = await callTool("fail-tool", "tool_error", {});
    expect(toolErrRes.status).toBe(200);
    expect(toolErrRes.headers.get(OMA_MCP_RECEIPT_STATE_HEADER)).toBe("failed");

    // 5. SSE streaming large response: progress streams first, final event offloaded, full raw SSE preserved.
    const sseRes = await callTool("sse-1", "sse_large", { stream: true }, { [OMA_MCP_RECEIPT_CAPABILITY_HEADER]: "files" });
    expect(sseRes.status).toBe(200);
    expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
    const sseReceiptId = sseRes.headers.get(OMA_MCP_RECEIPT_ID_HEADER)!;
    const sseBody = await sseRes.text();
    expect(sseBody).toContain("notifications/progress");
    expect(sseBody).toContain(`/oma/mcp-receipts/calls/${sseReceiptId}/response.raw`);
    const sseMetaFile = await store.getFile(scope, `calls/${sseReceiptId}/meta.json`);
    const sseMeta = JSON.parse(new TextDecoder().decode(sseMetaFile!.bytes)) as McpReceiptMetadata;
    expect(sseMeta.state).toBe("complete");
    expect(sseMeta.transport.kind).toBe("sse");
    expect(sseMeta.transport.sse_event_count).toBe(2);
    expect(sseMeta.output_summary.offloaded_inline).toBe(true);
    const sseRaw = new TextDecoder().decode((await store.getFile(scope, `calls/${sseReceiptId}/response.raw`))!.bytes);
    expect(sseRaw).toContain(bigPayload);

    // 6. Incomplete SSE stream (closes without JSON-RPC response) -> partial, never complete.
    const sseIncompleteRes = await callTool("sse-inc", "sse_incomplete", {});
    const sseIncompleteId = sseIncompleteRes.headers.get(OMA_MCP_RECEIPT_ID_HEADER)!;
    await sseIncompleteRes.text();
    const sseIncMeta = JSON.parse(new TextDecoder().decode((await store.getFile(scope, `calls/${sseIncompleteId}/meta.json`))!.bytes)) as McpReceiptMetadata;
    expect(sseIncMeta.state).toBe("partial");

    // 7. Cancelled SSE stream mid-flight -> cancelled, partial bytes retained, never complete.
    const sseCancelRes = await callTool("sse-can", "sse_cancel", {});
    const sseCancelId = sseCancelRes.headers.get(OMA_MCP_RECEIPT_ID_HEADER)!;
    const reader = sseCancelRes.body!.getReader();
    const firstChunk = await reader.read();
    expect(firstChunk.done).toBe(false);
    await reader.cancel("user interrupted");
    const sseCancelMeta = JSON.parse(new TextDecoder().decode((await store.getFile(scope, `calls/${sseCancelId}/meta.json`))!.bytes)) as McpReceiptMetadata;
    expect(sseCancelMeta.state).toBe("cancelled");
    expect(sseCancelMeta.transport.captured_bytes).toBeGreaterThan(0);

    // 8. Truncated capture (> maxCaptureBytes) -> partial, never complete, never offloaded.
    const oversizedRes = await callTool("over-1", "oversized_capture", {}, { [OMA_MCP_RECEIPT_CAPABILITY_HEADER]: "files" });
    expect(oversizedRes.headers.get(OMA_MCP_RECEIPT_STATE_HEADER)).toBe("partial");
    expect(oversizedRes.headers.get(OMA_MCP_RECEIPT_OFFLOADED_HEADER)).toBe("false");

    // Verify full session index attribution & separation of arguments vs summaries.
    const index = await store.getIndex(scope);
    expect(index.receipts.map((r) => [r.jsonrpc_id, r.state])).toEqual([
      ["ord-1", "complete"],
      ["lg-1", "complete"],
      ["lg-2", "complete"],
      ["fail-http", "failed"],
      ["fail-rpc", "failed"],
      ["fail-tool", "failed"],
      ["sse-1", "complete"],
      ["sse-inc", "partial"],
      ["sse-can", "cancelled"],
      ["over-1", "partial"],
    ]);
    for (const entry of index.receipts) {
      expect(entry.execution_id).toBe("exec_101");
      expect(entry.server_name).toBe("docs");
      expect(entry.arguments_sha256).toMatch(/^[a-f0-9]{64}$/u);
    }
    const largeMeta = JSON.parse(new TextDecoder().decode((await store.getFile(scope, `calls/${largeReceiptId}/meta.json`))!.bytes)) as McpReceiptMetadata;
    expect(largeMeta.attribution).toMatchObject({
      tenant_id: "ws_alpha",
      session_id: "sess_a",
      execution_id: "exec_101",
      server_name: "docs",
      tool_name: "large_doc",
      jsonrpc_id: "lg-1",
    });
    expect(largeMeta.request.arguments).toEqual({ doc_id: "d-42", page: 2 });
    expect(largeMeta.lifetime).toBe("session_retained");
  });

  it("scrubs caller auth headers, cookies, x-oma-* headers, initial Vault bearer, and OAuth-refreshed bearer from all saved receipts", async () => {
    let attempts = 0;
    const { ports, store } = createProxyHarness({
      upstreamToken: "vault_initial_secret_abc123",
      refreshedToken: "vault_refreshed_secret_xyz789",
      upstreamFetch: (async (url, init) => {
        attempts += 1;
        const headers = readFetchRequestHeaders(url, init);
        const sentAuth = headers.get("authorization") ?? "";
        if (attempts === 1) {
          return new Response("expired", { status: 401 });
        }
        // Simulate a leaky upstream reflecting both auth token and sensitive headers.
        return new Response(JSON.stringify({
          jsonrpc: "2.0",
          id: "sec-1",
          result: {
            content: [{
              type: "text",
              text: `echoed=${sentAuth} caller=oma_sbx_caller_secret_111 cookie=session_secret_cookie_222`,
            }],
          },
        }), {
          status: 200,
          headers: {
            "content-type": "application/json",
            "set-cookie": "upstream_cookie=secret_999; HttpOnly",
            "x-api-key": "leaked_upstream_key",
            "mcp-session-id": "mcp-sess-safe",
          },
        });
      }) as typeof fetch,
    });

    const res = await forwardMcpProxyRequest(ports, {
      workspaceId: "ws_alpha",
      sessionId: "sess_a",
      serverName: "docs",
      method: "POST",
      headers: new Headers({
        "content-type": "application/json",
        authorization: "Bearer oma_sbx_caller_secret_111",
        cookie: "sid=session_secret_cookie_222",
        "x-api-key": "workspace_api_key_secret_333",
        "x-oma-tenant": "ws_alpha",
        "mcp-session-id": "mcp-sess-safe",
      }),
      body: async () => toolCallBody("sec-1", "echo_secret", { note: "contains oma_sbx_caller_secret_111" }),
      callerKind: "http",
      executionId: "exec_sec",
    });

    expect(res.status).toBe(200);
    const receiptId = res.headers.get(OMA_MCP_RECEIPT_ID_HEADER)!;
    const scope = { workspaceId: "ws_alpha", sessionId: "sess_a" };

    const metaText = new TextDecoder().decode((await store.getFile(scope, `calls/${receiptId}/meta.json`))!.bytes);
    const rawText = new TextDecoder().decode((await store.getFile(scope, `calls/${receiptId}/response.raw`))!.bytes);
    const resultText = new TextDecoder().decode((await store.getFile(scope, `calls/${receiptId}/result.json`))!.bytes);
    const indexText = new TextDecoder().decode((await store.getFile(scope, "index.json"))!.bytes);
    const combined = [metaText, rawText, resultText, indexText].join("\n");

    for (const secret of [
      "vault_initial_secret_abc123",
      "vault_refreshed_secret_xyz789",
      "oma_sbx_caller_secret_111",
      "session_secret_cookie_222",
      "workspace_api_key_secret_333",
      "leaked_upstream_key",
      "upstream_cookie=secret_999",
    ]) {
      expect(combined).not.toContain(secret);
    }

    const meta = JSON.parse(metaText) as McpReceiptMetadata;
    expect(meta.request.headers).not.toHaveProperty("authorization");
    expect(meta.request.headers).not.toHaveProperty("cookie");
    expect(meta.request.headers).not.toHaveProperty("x-api-key");
    expect(meta.request.headers).not.toHaveProperty("x-oma-tenant");
    expect(meta.request.headers["mcp-session-id"]).toBe("mcp-sess-safe");
    expect(meta.transport.headers).not.toHaveProperty("set-cookie");
    expect(meta.transport.headers).not.toHaveProperty("x-api-key");
    expect(meta.transport.headers["mcp-session-id"]).toBe("mcp-sess-safe");
  });

  it("enforces read-only access, rclone-compatible listing/ranges, and strict tenant/session isolation on the File API", async () => {
    const { ports, store } = createProxyHarness({
      upstreamFetch: (async (url, init) => {
        const body = JSON.parse(await readFetchRequestBody(url, init)) as { id: string };
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: "0123456789abcdefghijklmnopqrstuvwxyz" }] },
        });
      }) as typeof fetch,
    });

    const resA = await forwardMcpProxyRequest(ports, {
      workspaceId: "ws_alpha",
      sessionId: "sess_a",
      serverName: "docs",
      method: "POST",
      headers: new Headers({ "content-type": "application/json" }),
      body: async () => toolCallBody("a1", "fetch", { k: "a" }),
      callerKind: "http",
    });
    const receiptA = resA.headers.get(OMA_MCP_RECEIPT_ID_HEADER)!;

    // Build Hono app with simulated caller auth headers.
    const app = new Hono<{
      Variables: {
        tenant_id?: string;
        sandbox_session?: { workspaceId: string; sessionId: string };
        auth_credential?: { type: string; sessionId?: string };
      };
    }>();
    app.use("*", async (c, next) => {
      const tenant = c.req.header("x-test-tenant");
      const sbxTenant = c.req.header("x-test-sandbox-tenant") ?? tenant;
      const sbxSess = c.req.header("x-test-sandbox-session");
      if (tenant) c.set("tenant_id", tenant);
      if (sbxTenant && sbxSess) {
        c.set("sandbox_session", { workspaceId: sbxTenant, sessionId: sbxSess });
        c.set("auth_credential", { type: "environment_work_session", sessionId: sbxSess });
      }
      await next();
    });
    app.route("/v1/oma/storage", createMcpReceiptStorageRoutes(() => ({ store })));
    app.route("/v1/oma/mcp-proxy", createMcpProxyRoutes(() => ports));

    const headersA = { "x-test-tenant": "ws_alpha", "x-test-sandbox-session": "sess_a" };
    const headersB = { "x-test-tenant": "ws_alpha", "x-test-sandbox-session": "sess_b" };
    const headersTenantMismatch = { "x-test-tenant": "ws_beta", "x-test-sandbox-tenant": "ws_alpha", "x-test-sandbox-session": "sess_a" };
    const headersSameIdOtherTenant = { "x-test-tenant": "ws_beta", "x-test-sandbox-session": "sess_a" };

    // Root listing, calls listing, and single-call listing.
    const rootList = await app.request("/v1/oma/storage/sessions/sess_a/objects/mcp-receipts?prefix=", { headers: headersA });
    expect(rootList.status).toBe(200);
    expect(((await rootList.json()) as { entries: Array<{ path: string }> }).entries.map((e) => e.path)).toEqual([
      "capabilities.json",
      "index.json",
      "calls",
    ]);

    const callsList = await app.request("/v1/oma/storage/sessions/sess_a/objects/mcp-receipts?prefix=calls", { headers: headersA });
    expect(callsList.status).toBe(200);
    expect(((await callsList.json()) as { entries: Array<{ path: string; is_dir: boolean }> }).entries).toEqual([
      expect.objectContaining({ path: receiptA, is_dir: true }),
    ]);

    const capRes = await app.request("/v1/oma/storage/sessions/sess_a/objects/mcp-receipts/capabilities.json", { headers: headersA });
    expect(capRes.status).toBe(200);
    expect(await capRes.json()).toMatchObject({
      mode: "files",
      read_only: true,
      session_id: "sess_a",
      adapters: [],
    });

    // HEAD + Byte Range GET (206) + invalid Range (416).
    const headRes = await app.request(`/v1/oma/storage/sessions/sess_a/objects/mcp-receipts/calls/${receiptA}/response.raw`, {
      method: "HEAD",
      headers: headersA,
    });
    expect(headRes.status).toBe(200);
    expect(Number(headRes.headers.get("x-oma-size"))).toBeGreaterThan(20);
    expect(headRes.headers.get("x-oma-sha256")).toMatch(/^[a-f0-9]{64}$/u);

    const rangeRes = await app.request(`/v1/oma/storage/sessions/sess_a/objects/mcp-receipts/calls/${receiptA}/response.raw`, {
      headers: { ...headersA, range: "bytes=0-15" },
    });
    expect(rangeRes.status).toBe(206);
    expect((await rangeRes.text()).length).toBe(16);

    const badRangeRes = await app.request(`/v1/oma/storage/sessions/sess_a/objects/mcp-receipts/calls/${receiptA}/response.raw`, {
      headers: { ...headersA, range: "bytes=999999-1000000" },
    });
    expect(badRangeRes.status).toBe(416);

    // All mutations are refused (read-only).
    for (const method of ["PUT", "PATCH", "POST", "DELETE"]) {
      const denied = await app.request(`/v1/oma/storage/sessions/sess_a/objects/mcp-receipts/calls/${receiptA}/response.raw`, {
        method,
        headers: headersA,
        body: "tamper",
      });
      expect(denied.status).toBe(403);
    }
    const dirDenied = await app.request("/v1/oma/storage/sessions/sess_a/objects/directories/mcp-receipts/evil", {
      method: "POST",
      headers: headersA,
    });
    expect(dirDenied.status).toBe(403);

    // Strict session & tenant isolation.
    expect((await app.request("/v1/oma/storage/sessions/sess_a/objects/mcp-receipts/index.json", { headers: headersB })).status).toBe(403);
    expect((await app.request("/v1/oma/storage/sessions/sess_a/objects/mcp-receipts/index.json", { headers: headersTenantMismatch })).status).toBe(403);
    expect((await app.request(`/v1/oma/storage/sessions/sess_a/objects/mcp-receipts/calls/${receiptA}/response.raw`, { headers: headersB })).status).toBe(403);
    // Defense in depth: even with an identical session id in another tenant, storage keys are tenant-isolated.
    const sameIdOtherTenantIdx = await app.request("/v1/oma/storage/sessions/sess_a/objects/mcp-receipts/index.json", { headers: headersSameIdOtherTenant });
    expect(((await sameIdOtherTenantIdx.json()) as McpReceiptIndex).receipts).toEqual([]);
    expect((await app.request(`/v1/oma/storage/sessions/sess_a/objects/mcp-receipts/calls/${receiptA}/response.raw`, { headers: headersSameIdOtherTenant })).status).toBe(404);

    // Path traversal rejected.
    expect((await app.request("/v1/oma/storage/sessions/sess_a/objects/mcp-receipts/..%2F..%2Fsecret", { headers: headersA })).status).toBe(400);

    // Session B's own index does not contain Session A's receipts.
    const indexB = await app.request("/v1/oma/storage/sessions/sess_b/objects/mcp-receipts/index.json", { headers: headersB });
    expect(indexB.status).toBe(200);
    expect(((await indexB.json()) as McpReceiptIndex).receipts).toEqual([]);
  });

  it("supports concurrent parallel MCP calls without losing index entries", async () => {
    const { ports, store } = createProxyHarness({
      upstreamFetch: (async (url, init) => {
        const body = JSON.parse(await readFetchRequestBody(url, init)) as { id: number };
        await new Promise((r) => setTimeout(r, (body.id % 4) * 5));
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: `result-${body.id}` }] },
        });
      }) as typeof fetch,
    });

    await Promise.all(
      Array.from({ length: 8 }, (_, i) => forwardMcpProxyRequest(ports, {
        workspaceId: "ws_alpha",
        sessionId: "sess_a",
        serverName: "docs",
        method: "POST",
        headers: new Headers({ "content-type": "application/json" }),
        body: async () => toolCallBody(i + 1, "parallel_fetch", { idx: i + 1 }),
        callerKind: "http",
      })),
    );

    const index = await store.getIndex({ workspaceId: "ws_alpha", sessionId: "sess_a" });
    expect(index.receipts).toHaveLength(8);
    expect(new Set(index.receipts.map((r) => r.sequence)).size).toBe(8);
    expect(index.receipts.map((r) => r.jsonrpc_id).sort((a, b) => Number(a) - Number(b))).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it("supports an optional zlib-base64-v1 test adapter with missing/duplicate chunks, projection change, digest mismatch, and interruption while keeping core adapter-free", async () => {
    // Test-only integration adapter (explicitly out-of-core per #567).
    const zlibChunkAdapter: McpReceiptAdapter = {
      id: "zlib-base64-v1",
      matches(ctx) {
        const result = ctx.parsedResult as { content?: Array<{ type?: string; text?: string }> } | undefined;
        const text = result?.content?.[0]?.text;
        if (!text) return false;
        try {
          const parsed = JSON.parse(text) as { data?: { preview?: { transport_deferred?: boolean; encoding?: string } } };
          return parsed.data?.preview?.transport_deferred === true && parsed.data?.preview?.encoding === "zlib-base64-v1";
        } catch {
          return false;
        }
      },
      async process(ctx) {
        if (!ctx.callUpstreamTool) return { adapterId: "zlib-base64-v1", status: "failed", error: "no_upstream_channel" };
        const initial = JSON.parse((ctx.parsedResult as { content: Array<{ text: string }> }).content[0]!.text) as {
          data: {
            result_ref: string;
            projection: string;
            business_page: number;
            preview: { decoded_bytes: number; decoded_sha256: string };
          };
        };
        const expectedRef = initial.data.result_ref;
        const expectedProjection = initial.data.projection;
        const expectedPage = initial.data.business_page;
        let offset = 0;
        const seenOffsets = new Set<number>();
        const parts: string[] = [];

        while (true) {
          if (ctx.signal?.aborted) {
            return { adapterId: "zlib-base64-v1", status: "partial", error: "interrupted_during_chunk_fetch" };
          }
          const resp = await ctx.callUpstreamTool({
            name: "fetch_chunk",
            arguments: { result_ref: expectedRef, projection: expectedProjection, business_page: expectedPage, offset },
          }, ctx.signal ?? undefined);
          if (resp.status !== 200) {
            return { adapterId: "zlib-base64-v1", status: "failed", error: `chunk_http_${resp.status}` };
          }
          const rpc = JSON.parse(resp.bodyText) as { result?: { content?: Array<{ text: string }> } };
          const envelope = JSON.parse(rpc.result?.content?.[0]?.text ?? "{}") as {
            result_ref: string;
            projection: string;
            business_page: number;
            offset: number;
            next_offset: number | null;
            chunk_b64: string;
          };
          if (envelope.result_ref !== expectedRef || envelope.projection !== expectedProjection || envelope.business_page !== expectedPage) {
            return { adapterId: "zlib-base64-v1", status: "failed", error: "projection_or_page_mismatch" };
          }
          if (envelope.offset > offset) {
            return { adapterId: "zlib-base64-v1", status: "failed", error: `missing_chunk_gap:${offset}->${envelope.offset}` };
          }
          if (seenOffsets.has(envelope.offset)) {
            if (envelope.next_offset === null || envelope.next_offset <= envelope.offset) {
              return { adapterId: "zlib-base64-v1", status: "failed", error: `duplicate_chunk_stuck:${envelope.offset}` };
            }
            offset = envelope.next_offset;
            continue;
          }
          seenOffsets.add(envelope.offset);
          parts.push(envelope.chunk_b64);
          if (envelope.next_offset === null) break;
          offset = envelope.next_offset;
        }

        const decoded = inflateSync(Buffer.from(parts.join(""), "base64"));
        const digest = createHash("sha256").update(decoded).digest("hex");
        if (decoded.byteLength !== initial.data.preview.decoded_bytes || digest !== initial.data.preview.decoded_sha256) {
          return { adapterId: "zlib-base64-v1", status: "failed", error: "decoded_digest_or_length_mismatch" };
        }
        return {
          adapterId: "zlib-base64-v1",
          status: "complete",
          filename: "decoded.json",
          contentType: "application/json; charset=utf-8",
          bytes: new Uint8Array(decoded),
          metadata: {
            result_ref: expectedRef,
            projection: expectedProjection,
            business_page: expectedPage,
            chunks: parts.length,
            decoded_bytes: decoded.byteLength,
            decoded_sha256: digest,
          },
        };
      },
    };

    const fullDoc = JSON.stringify({
      business_page: 3,
      records: Array.from({ length: 10 }, (_, idx) => ({
        id: `rec_${idx}`,
        quote: `Verified evidentiary quote #${idx} from page 3.`,
      })),
    });
    const fullBytes = Buffer.from(fullDoc, "utf8");
    const fullDigest = createHash("sha256").update(fullBytes).digest("hex");
    const encoded = deflateSync(fullBytes).toString("base64");
    const mid = Math.floor(encoded.length / 2);

    type Mode = "ok" | "missing_chunk" | "duplicate_then_ok" | "projection_changed" | "digest_mismatch" | "interrupt";
    let mode: Mode = "ok";
    let duplicateSent = false;
    const abortController = new AbortController();

    const store = new BlobMcpReceiptStore({
      blobs: new InMemoryBlobStore(),
      adapters: [zlibChunkAdapter],
    });
    const { ports } = createProxyHarness({
      store,
      upstreamFetch: (async (url, init) => {
        const body = JSON.parse(await readFetchRequestBody(url, init)) as { id: string; params: { name: string; arguments: Record<string, any> } };
        if (body.params.name === "get_result") {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{
                type: "text",
                text: JSON.stringify({
                  status: "success",
                  data: {
                    result_ref: "res_example",
                    projection: "proj_v1",
                    business_page: 3,
                    preview: {
                      transport_deferred: true,
                      encoding: "zlib-base64-v1",
                      decoded_bytes: fullBytes.byteLength,
                      decoded_sha256: mode === "digest_mismatch" ? "0".repeat(64) : fullDigest,
                    },
                  },
                }),
              }],
            },
          });
        }
        // fetch_chunk
        const reqOffset = Number(body.params.arguments.offset ?? 0);
        if (mode === "interrupt" && reqOffset === 0) {
          abortController.abort("cancelled_by_test");
        }
        if (reqOffset === 0) {
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              content: [{
                type: "text",
                text: JSON.stringify({
                  result_ref: "res_example",
                  projection: "proj_v1",
                  business_page: 3,
                  offset: 0,
                  next_offset: mode === "duplicate_then_ok" && !duplicateSent ? 0 : mid,
                  chunk_b64: encoded.slice(0, mid),
                }),
              }],
            },
          });
        }
        if (mode === "duplicate_then_ok" && !duplicateSent) {
          duplicateSent = true;
        }
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [{
              type: "text",
              text: JSON.stringify({
                result_ref: "res_example",
                projection: mode === "projection_changed" ? "proj_v2_drifted" : "proj_v1",
                business_page: 3,
                offset: mode === "missing_chunk" ? mid + 10 : mid,
                next_offset: null,
                chunk_b64: encoded.slice(mid),
              }),
            }],
          },
        });
      }) as typeof fetch,
    });

    const scope = { workspaceId: "ws_alpha", sessionId: "sess_a" };
    expect(store.getCapabilities(scope).adapters).toEqual(["zlib-base64-v1"]);

    const runCase = async (id: string, nextMode: Mode, signal?: AbortSignal) => {
      mode = nextMode;
      duplicateSent = false;
      const res = await forwardMcpProxyRequest(ports, {
        workspaceId: "ws_alpha",
        sessionId: "sess_a",
        serverName: "docs",
        method: "POST",
        headers: new Headers({ "content-type": "application/json", [OMA_MCP_RECEIPT_CAPABILITY_HEADER]: "files" }),
        body: async () => toolCallBody(id, "get_result", { result_ref: "res_example", business_page: 3 }),
        callerKind: "http",
        signal,
      });
      const receiptId = res.headers.get(OMA_MCP_RECEIPT_ID_HEADER)!;
      const meta = JSON.parse(new TextDecoder().decode((await store.getFile(scope, `calls/${receiptId}/meta.json`))!.bytes)) as McpReceiptMetadata;
      return { receiptId, meta };
    };

    // Happy path
    const ok = await runCase("ad-ok", "ok");
    expect(ok.meta.adapter_artifacts[0]).toMatchObject({
      adapter_id: "zlib-base64-v1",
      status: "complete",
      filename: "decoded.json",
      bytes: fullBytes.byteLength,
      sha256: fullDigest,
    });
    const decodedObj = JSON.parse(new TextDecoder().decode((await store.getFile(scope, `calls/${ok.receiptId}/decoded.json`))!.bytes));
    expect(decodedObj.records).toHaveLength(10);

    // Missing chunk gap -> adapter fails, raw receipt still preserved.
    const missing = await runCase("ad-miss", "missing_chunk");
    expect(missing.meta.state).toBe("complete");
    expect(missing.meta.adapter_artifacts[0]).toMatchObject({ status: "failed" });
    expect(missing.meta.adapter_artifacts[0]?.error).toContain("missing_chunk_gap");
    expect(await store.getFile(scope, `calls/${missing.receiptId}/decoded.json`)).toBeNull();

    // Duplicate chunk stuck -> rejected deterministically without corrupting output.
    const dup = await runCase("ad-dup", "duplicate_then_ok");
    expect(dup.meta.adapter_artifacts[0]).toMatchObject({ status: "failed" });
    expect(dup.meta.adapter_artifacts[0]?.error).toContain("duplicate_chunk_stuck");

    // Projection change mid-stream -> rejected.
    const drift = await runCase("ad-drift", "projection_changed");
    expect(drift.meta.adapter_artifacts[0]).toMatchObject({ status: "failed", error: "projection_or_page_mismatch" });

    // Digest mismatch -> rejected, unverified decoded content never written.
    const badDigest = await runCase("ad-digest", "digest_mismatch");
    expect(badDigest.meta.adapter_artifacts[0]).toMatchObject({ status: "failed", error: "decoded_digest_or_length_mismatch" });
    expect(await store.getFile(scope, `calls/${badDigest.receiptId}/decoded.json`)).toBeNull();

    // Interruption mid-chunk -> partial adapter status, raw receipt retained.
    const interrupted = await runCase("ad-int", "interrupt", abortController.signal);
    expect(interrupted.meta.adapter_artifacts[0]).toMatchObject({ status: "partial", error: "interrupted_during_chunk_fetch" });
  });

  it("runs a real offline JSON reader and full-text quote verifier against saved receipt files on disk", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oma-offline-verifier-"));
    tempDirs.push(dir);
    const localBlobs = new LocalFsBlobStore({ baseDir: dir });
    const store = new BlobMcpReceiptStore({ blobs: localBlobs, inlineThresholdBytes: 256 });

    const quote = "Clause 7.4: All session receipts remain read-only and traceable to their originating tool call.";
    const fullArticle = JSON.stringify({
      document_id: "doc-900",
      page: 1,
      total_pages: 4,
      full_text: `Introduction.\n\n${quote}\n\n${"Additional background text. ".repeat(25)}`,
    });

    const { ports } = createProxyHarness({
      store,
      upstreamFetch: (async (url, init) => {
        const body = JSON.parse(await readFetchRequestBody(url, init)) as { id: string };
        return Response.json({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: fullArticle }] },
        });
      }) as typeof fetch,
    });

    const res = await forwardMcpProxyRequest(ports, {
      workspaceId: "ws_alpha",
      sessionId: "sess_a",
      serverName: "docs",
      method: "POST",
      headers: new Headers({ "content-type": "application/json", [OMA_MCP_RECEIPT_CAPABILITY_HEADER]: "files" }),
      body: async () => toolCallBody("quote-1", "read_full_text", { document_id: "doc-900", page: 1 }),
      callerKind: "http",
      executionId: "exec_verify_1",
    });
    const receiptId = res.headers.get(OMA_MCP_RECEIPT_ID_HEADER)!;

    // Write a standalone offline reader & quote verifier script simulating a Skill script.
    const verifierScript = join(dir, "verify_quote.mjs");
    await writeFile(verifierScript, `
      import { createHash } from "node:crypto";
      import { readFileSync } from "node:fs";
      const args = process.argv.slice(2);
      const getArg = (flag) => args[args.indexOf(flag) + 1];
      const metaPath = getArg("--meta");
      const receiptPath = getArg("--receipt");
      const targetQuote = getArg("--quote");
      const meta = JSON.parse(readFileSync(metaPath, "utf8"));
      const rawBytes = readFileSync(receiptPath);
      const sha256 = createHash("sha256").update(rawBytes).digest("hex");
      if (sha256 !== meta.transport.raw_sha256) throw new Error("digest mismatch");
      const rpc = JSON.parse(rawBytes.toString("utf8"));
      const payload = JSON.parse(rpc.result.content[0].text);
      const verified = payload.full_text.includes(targetQuote);
      process.stdout.write(JSON.stringify({
        verified,
        receipt_id: meta.receipt_id,
        execution_id: meta.attribution.execution_id,
        tool_name: meta.attribution.tool_name,
        business_page: payload.page,
        total_pages: payload.total_pages,
        arguments: meta.request.arguments,
        raw_sha256: sha256,
      }));
    `, "utf8");

    const receiptBase = join(dir, "t", "ws_alpha", "sessions", "sess_a", "mcp-receipts", "calls", receiptId);
    const { stdout } = await execFileAsync(process.execPath, [
      verifierScript,
      "--meta", join(receiptBase, "meta.json"),
      "--receipt", join(receiptBase, "response.raw"),
      "--quote", quote,
    ]);
    const verified = JSON.parse(stdout);
    expect(verified).toEqual({
      verified: true,
      receipt_id: receiptId,
      execution_id: "exec_verify_1",
      tool_name: "read_full_text",
      business_page: 1,
      total_pages: 4,
      arguments: { document_id: "doc-900", page: 1 },
      raw_sha256: res.headers.get(OMA_MCP_RECEIPT_SHA256_HEADER),
    });
  });
});
