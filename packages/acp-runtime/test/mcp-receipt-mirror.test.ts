import { createServer, type Server } from "node:http";
import { mkdtemp, rm, stat } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalSubprocessSandbox } from "@open-managed-agents/sandbox/adapters/local-subprocess";

import {
  prepareAcpSandboxMcpReceipts,
  projectAcpSandboxMcpServers,
  stopAcpSandboxMcpReceiptMirror,
  type PreparedAcpSandboxMcpReceipts,
} from "../src/sandbox-agent.js";

const servers: Server[] = [];
const dirs: string[] = [];
const activeMirrors: Array<{ sandbox: LocalSubprocessSandbox; prepared: PreparedAcpSandboxMcpReceipts }> = [];

afterEach(async () => {
  for (const item of activeMirrors.splice(0)) {
    await stopAcpSandboxMcpReceiptMirror(item.sandbox, item.prepared);
  }
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

describe("prepareAcpSandboxMcpReceipts (real LocalSubprocessSandbox + loopback mirror)", () => {
  it("hydrates capabilities/index, mirrors live JSON and SSE receipts read-only before response completes, removes init token, and rehydrates across sandbox restarts", async () => {
    const sessionId = "ses_mirror_test_1";
    const sandboxToken = "oma_sbx_test_secret_token_987654";
    const storedFiles = new Map<string, { contentType: string; bytes: Buffer }>();
    const receipts: Array<Record<string, unknown>> = [];
    const observedCapabilities: string[] = [];

    const setIndex = () => {
      storedFiles.set("index.json", {
        contentType: "application/json; charset=utf-8",
        bytes: Buffer.from(JSON.stringify({
          schema_version: "openma.mcp_receipts.index.v1",
          session_id: sessionId,
          updated_at: "2026-12-15T10:00:00.000Z",
          capabilities_path: "/oma/mcp-receipts/capabilities.json",
          receipts,
        }, null, 2)),
      });
    };

    storedFiles.set("capabilities.json", {
      contentType: "application/json; charset=utf-8",
      bytes: Buffer.from(JSON.stringify({
        schema_version: "openma.mcp_receipts.capabilities.v1",
        mode: "files",
        read_only: true,
        session_id: sessionId,
        root_path: "/oma/mcp-receipts",
        index_path: "/oma/mcp-receipts/index.json",
        calls_dir: "/oma/mcp-receipts/calls",
        storage_api_path: `/v1/oma/storage/sessions/${sessionId}/objects/mcp-receipts`,
        inline_threshold_bytes: 256,
        max_capture_bytes: 1024 * 1024,
        adapters: [],
        lifetimes: {
          working_files: "/workspace",
          session_receipts: "/oma/mcp-receipts",
          published_outputs: "/mnt/session/outputs",
        },
      }, null, 2)),
    });
    setIndex();

    const gateway = createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${sandboxToken}`) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const storagePrefix = `/v1/oma/storage/sessions/${sessionId}/objects/mcp-receipts/`;
      if (req.method === "GET" && url.pathname.startsWith(storagePrefix)) {
        const rel = decodeURIComponent(url.pathname.slice(storagePrefix.length));
        const file = storedFiles.get(rel);
        if (!file) {
          res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not_found" }));
          return;
        }
        res.writeHead(200, { "content-type": file.contentType, "content-length": String(file.bytes.length) }).end(file.bytes);
        return;
      }
      if (req.method === "POST" && url.pathname === `/v1/oma/mcp-proxy/${sessionId}/docs`) {
        observedCapabilities.push(String(req.headers["x-oma-mcp-receipt-capability"] ?? ""));
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: string; params: { name: string } };
        const receiptId = `mcpr_test0000${receipts.length + 1}_abcdef12`;
        const fullText = `Full verbatim payload for ${rpc.params.name}: ${"evidence-token ".repeat(40)}`;
        const rawRpc = JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: fullText }] } });
        const resultJson = JSON.stringify({ content: [{ type: "text", text: fullText }] });
        const meta = {
          schema_version: "openma.mcp_receipt.v1",
          receipt_id: receiptId,
          sequence: receipts.length + 1,
          state: "complete",
          files: {
            raw_path: `/oma/mcp-receipts/calls/${receiptId}/response.raw`,
            meta_path: `/oma/mcp-receipts/calls/${receiptId}/meta.json`,
            result_path: `/oma/mcp-receipts/calls/${receiptId}/result.json`,
            index_path: "/oma/mcp-receipts/index.json",
          },
          adapter_artifacts: [],
        };
        storedFiles.set(`calls/${receiptId}/meta.json`, { contentType: "application/json", bytes: Buffer.from(JSON.stringify(meta)) });
        storedFiles.set(`calls/${receiptId}/response.raw`, { contentType: "application/json", bytes: Buffer.from(rawRpc) });
        storedFiles.set(`calls/${receiptId}/result.json`, { contentType: "application/json", bytes: Buffer.from(resultJson) });
        receipts.push({
          receipt_id: receiptId,
          sequence: receipts.length + 1,
          tool_name: rpc.params.name,
          state: "complete",
          captured_bytes: Buffer.byteLength(rawRpc),
          raw_path: meta.files.raw_path,
          meta_path: meta.files.meta_path,
          result_path: meta.files.result_path,
        });
        setIndex();

        if (rpc.params.name === "sse_doc") {
          res.writeHead(200, {
            "content-type": "text/event-stream",
            "x-oma-mcp-receipt-id": receiptId,
          });
          res.write(`data: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } })}\n\n`);
          res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: `[offloaded] ${meta.files.raw_path}` }] } })}\n\n`);
          return;
        }

        res.writeHead(200, {
          "content-type": "application/json",
          "x-oma-mcp-receipt-id": receiptId,
        }).end(JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id,
          result: { content: [{ type: "text", text: `[offloaded] ${meta.files.raw_path}` }] },
        }));
        return;
      }
      res.writeHead(404).end();
    });
    servers.push(gateway);
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const gatewayBaseUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;

    // Turn 1 sandbox
    const dir1 = await mkdtemp(join(tmpdir(), "oma-mirror-sbx1-"));
    dirs.push(dir1);
    const sandbox1 = new LocalSubprocessSandbox({ workdir: dir1 });

    const prepared1 = await prepareAcpSandboxMcpReceipts({
      sandbox: sandbox1,
      sessionId,
      gatewayBaseUrl,
      sessionsToken: sandboxToken,
      hasUrlMcpServers: true,
    });
    activeMirrors.push({ sandbox: sandbox1, prepared: prepared1 });

    expect(prepared1.mode).toBe("files");
    expect(prepared1.mcpProxyBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
    expect(prepared1.adapters).toEqual([]);

    // Init token file must have been deleted immediately after bootstrap.
    await expect(sandbox1.readFile(`/oma/harness-state/${sessionId}/mcp-receipt-mirror/init.json`)).rejects.toThrow();

    // Capabilities & empty index materialized read-only (0444).
    const capText = await sandbox1.readFile("/oma/mcp-receipts/capabilities.json");
    expect(JSON.parse(capText)).toMatchObject({ mode: "files", session_id: sessionId, read_only: true });
    const capStat = await stat(join(dir1, ".mnt/oma/mcp-receipts/capabilities.json"));
    expect(capStat.mode & 0o222).toBe(0);

    // Project MCP server through loopback mirror and invoke JSON + SSE calls.
    const projected = projectAcpSandboxMcpServers({
      sessionId,
      gatewayBaseUrl: prepared1.mcpProxyBaseUrl,
      sessionsToken: sandboxToken,
      servers: [{ name: "docs", type: "url", url: "https://ignored.upstream.invalid" }],
    });
    expect(projected).toHaveLength(1);
    const serverCfg = projected[0] as { url: string; headers: Array<{ name: string; value: string }> };

    const jsonRes = await fetch(serverCfg.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: serverCfg.headers[0]!.value,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: "c1", method: "tools/call", params: { name: "json_doc", arguments: {} } }),
    });
    expect(jsonRes.status).toBe(200);
    const receiptId1 = jsonRes.headers.get("x-oma-mcp-receipt-id")!;
    // Immediately available on disk before response returned (zero race).
    const mirroredRaw1 = await sandbox1.readFile(`/oma/mcp-receipts/calls/${receiptId1}/response.raw`);
    expect(mirroredRaw1).toContain("Full verbatim payload for json_doc");
    expect((await stat(join(dir1, `.mnt/oma/mcp-receipts/calls/${receiptId1}/response.raw`))).mode & 0o222).toBe(0);

    const sseRes = await fetch(serverCfg.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: serverCfg.headers[0]!.value,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: "c2", method: "tools/call", params: { name: "sse_doc", arguments: {} } }),
    });
    expect(sseRes.status).toBe(200);
    const receiptId2 = sseRes.headers.get("x-oma-mcp-receipt-id")!;
    const sseText = await sseRes.text();
    expect(sseText).toContain("notifications/progress");
    const mirroredRaw2 = await sandbox1.readFile(`/oma/mcp-receipts/calls/${receiptId2}/response.raw`);
    expect(mirroredRaw2).toContain("Full verbatim payload for sse_doc");

    expect(observedCapabilities).toEqual(["files", "files"]);

    const index1 = JSON.parse(await sandbox1.readFile("/oma/mcp-receipts/index.json")) as { receipts: Array<{ receipt_id: string }> };
    expect(index1.receipts.map((r) => r.receipt_id)).toEqual([receiptId1, receiptId2]);

    await stopAcpSandboxMcpReceiptMirror(sandbox1, prepared1);

    // Turn 2 fresh sandbox (simulating sandbox restart/recycle): hydrates prior receipts!
    const dir2 = await mkdtemp(join(tmpdir(), "oma-mirror-sbx2-"));
    dirs.push(dir2);
    const sandbox2 = new LocalSubprocessSandbox({ workdir: dir2 });
    const prepared2 = await prepareAcpSandboxMcpReceipts({
      sandbox: sandbox2,
      sessionId,
      gatewayBaseUrl,
      sessionsToken: sandboxToken,
      hasUrlMcpServers: false,
    });
    expect(prepared2.mode).toBe("files");
    const hydratedIndex = JSON.parse(await sandbox2.readFile("/oma/mcp-receipts/index.json")) as { receipts: Array<{ receipt_id: string }> };
    expect(hydratedIndex.receipts.map((r) => r.receipt_id)).toEqual([receiptId1, receiptId2]);
    expect(await sandbox2.readFile(`/oma/mcp-receipts/calls/${receiptId1}/response.raw`)).toContain("Full verbatim payload for json_doc");
  });

  it("degrades cleanly to message_only when the control-plane receipt storage endpoint is unavailable", async () => {
    const gateway = createServer((_req, res) => {
      res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not_found" }));
    });
    servers.push(gateway);
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    const gatewayBaseUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;

    const dir = await mkdtemp(join(tmpdir(), "oma-mirror-unavail-"));
    dirs.push(dir);
    const sandbox = new LocalSubprocessSandbox({ workdir: dir });

    const prepared = await prepareAcpSandboxMcpReceipts({
      sandbox,
      sessionId: "ses_no_storage",
      gatewayBaseUrl,
      sessionsToken: "oma_sbx_test_unavail_123456",
      hasUrlMcpServers: true,
    });

    expect(prepared.mode).toBe("message_only");
    expect(prepared.mcpProxyBaseUrl).toBe(gatewayBaseUrl);
    expect(prepared.adapters).toEqual([]);
    expect(prepared.reason).toBeTruthy();
  });
});
