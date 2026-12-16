import { parseExecResult, PLATFORM_ROOT } from "@open-managed-agents/sandbox";

import type { AcpSandboxAgentStatePort } from "./sandbox-agent.js";

const READY_MARKER = "OMA_MCP_RECEIPTS_READY:";
const UNAVAILABLE_MARKER = "OMA_MCP_RECEIPTS_UNAVAILABLE:";

export interface PrepareAcpSandboxMcpReceiptsInput {
  readonly sandbox: AcpSandboxAgentStatePort;
  readonly sessionId: string;
  readonly gatewayBaseUrl: string;
  readonly sessionsToken: string;
  readonly hasUrlMcpServers: boolean;
  /** Logical platform receipts root inside the sandbox (default `/oma/mcp-receipts`). */
  readonly receiptsRoot?: string;
  /** Logical platform harness state root inside the sandbox (default `/oma/harness-state`). */
  readonly stateRoot?: string;
}

export interface PreparedAcpSandboxMcpReceipts {
  readonly mode: "files" | "message_only";
  /** Effective MCP proxy base URL for `projectAcpSandboxMcpServers`. */
  readonly mcpProxyBaseUrl: string;
  readonly adapters: readonly string[];
  readonly mountedReadOnly: boolean;
  readonly reason?: string;
  readonly mirrorPid?: number;
  readonly readyFile?: string;
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

function encodeSegment(value: string): string {
  return encodeURIComponent(value).replace(/[^A-Za-z0-9._-]/gu, "_");
}

/**
 * Self-contained Node.js script installed inside the sandbox (zero external
 * dependencies, built-in modules only) that:
 *
 * 1. `bootstrap`: probes `/v1/oma/storage/sessions/<sid>/objects/mcp-receipts/capabilities.json`,
 *    hydrates prior session receipts into `/oma/mcp-receipts/` (unless already
 *    mounted read-only via `rclone-oma`), and spawns a detached loopback HTTP
 *    mirror when HTTP MCP servers are configured.
 * 2. `serve`: forwards `/v1/oma/mcp-proxy/<sid>/<server>` requests to the
 *    control-plane gateway with `X-OMA-MCP-Receipt-Capability: files`, preserves
 *    JSON/SSE streaming & cancellation, and syncs each call's scrubbed receipt
 *    files from `/v1/oma/storage/...` into `/oma/mcp-receipts/` (mode 0444,
 *    atomic rename) BEFORE finishing the response to the ACP agent.
 *
 * Credentials: never passed in argv and never persisted. `bootstrap` reads the
 * initial token from a `0600` file and immediately unlinks it; `serve` reuses
 * only the `Authorization` header already presented by the ACP child.
 */
const MIRROR_SCRIPT = [
  'const fs = require("node:fs");',
  'const http = require("node:http");',
  'const https = require("node:https");',
  'const path = require("node:path");',
  'const { spawn } = require("node:child_process");',
  "",
  'const READY_MARKER = "OMA_MCP_RECEIPTS_READY:";',
  'const UNAVAILABLE_MARKER = "OMA_MCP_RECEIPTS_UNAVAILABLE:";',
  'const HOP_BY_HOP = new Set([',
  '  "connection", "keep-alive", "proxy-authenticate", "proxy-authorization",',
  '  "te", "trailer", "transfer-encoding", "upgrade", "host", "content-length",',
  "]);",
  "",
  "function httpRequest(targetUrl, opts, bodyBuffer) {",
  "  return new Promise((resolve, reject) => {",
  "    const parsed = new URL(targetUrl);",
  '    const transport = parsed.protocol === "https:" ? https : http;',
  "    const req = transport.request(parsed, {",
  '      method: opts.method || "GET",',
  "      headers: opts.headers || {},",
  "      signal: opts.signal,",
  "    }, (res) => {",
  "      const chunks = [];",
  '      res.on("data", (chunk) => chunks.push(chunk));',
  '      res.on("end", () => resolve({',
  "        status: res.statusCode || 0,",
  "        headers: res.headers,",
  "        body: Buffer.concat(chunks),",
  "      }));",
  '      res.on("error", reject);',
  "    });",
  '    req.on("error", reject);',
  "    if (bodyBuffer && bodyBuffer.length > 0) req.write(bodyBuffer);",
  "    req.end();",
  "  });",
  "}",
  "",
  "function isSafeSegment(seg) {",
  '  return typeof seg === "string" && seg.length > 0 && seg !== "." && seg !== ".." && !seg.includes("/") && !seg.includes("\\\\") && !seg.includes("\\0");',
  "}",
  "",
  "function writeReadOnlyAtomic(destPath, data) {",
  "  const dir = path.dirname(destPath);",
  "  fs.mkdirSync(dir, { recursive: true, mode: 0o755 });",
  '  const tmpPath = destPath + ".tmp." + process.pid + "." + Date.now() + "." + Math.random().toString(16).slice(2);',
  "  fs.writeFileSync(tmpPath, data, { mode: 0o444 });",
  "  try { fs.chmodSync(tmpPath, 0o444); } catch {}",
  "  try { fs.chmodSync(destPath, 0o644); } catch {}",
  "  fs.renameSync(tmpPath, destPath);",
  "  try { fs.chmodSync(destPath, 0o444); } catch {}",
  "}",
  "",
  "function isReadOnlyMount(rootDir) {",
  "  try {",
  "    fs.mkdirSync(rootDir, { recursive: true, mode: 0o755 });",
  '    const probe = path.join(rootDir, ".oma-probe-" + process.pid + "-" + Date.now());',
  '    fs.writeFileSync(probe, "ok");',
  "    fs.unlinkSync(probe);",
  "    return false;",
  "  } catch (err) {",
  '    if (err && (err.code === "EROFS" || err.code === "EACCES" || err.code === "EPERM")) {',
  '      return fs.existsSync(path.join(rootDir, "capabilities.json"));',
  "    }",
  "    return false;",
  "  }",
  "}",
  "",
  "function storageUrl(gatewayBaseUrl, sessionId, relativePath) {",
  "  const base = new URL(gatewayBaseUrl);",
  '  const encodedRel = relativePath ? "/" + relativePath.split("/").filter(Boolean).map(encodeURIComponent).join("/") : "";',
  '  base.pathname = "/v1/oma/storage/sessions/" + encodeURIComponent(sessionId) + "/objects/mcp-receipts" + encodedRel;',
  '  base.search = "";',
  '  base.hash = "";',
  "  return base.toString();",
  "}",
  "",
  "async function fetchStorageFile(gatewayBaseUrl, sessionId, relativePath, authHeader) {",
  "  const res = await httpRequest(storageUrl(gatewayBaseUrl, sessionId, relativePath), {",
  '    method: "GET",',
  '    headers: { authorization: authHeader, "x-oma-storage-protocol": "1" },',
  "  });",
  "  if (res.status !== 200) return null;",
  "  return res.body;",
  "}",
  "",
  "async function syncOneReceipt(gatewayBaseUrl, sessionId, receiptsRoot, receiptId, authHeader) {",
  "  if (!isSafeSegment(receiptId)) return;",
  '  const metaBuf = await fetchStorageFile(gatewayBaseUrl, sessionId, "calls/" + receiptId + "/meta.json", authHeader);',
  "  if (!metaBuf) return;",
  "  let meta = null;",
  '  try { meta = JSON.parse(metaBuf.toString("utf8")); } catch {}',
  '  const callDir = path.join(receiptsRoot, "calls", receiptId);',
  '  const filenames = new Set(["meta.json"]);',
  '  if (meta && meta.state !== "in_progress") filenames.add("response.raw");',
  '  if (meta && meta.files && meta.files.result_path) filenames.add("result.json");',
  "  if (meta && Array.isArray(meta.adapter_artifacts)) {",
  "    for (const artifact of meta.adapter_artifacts) {",
  "      if (artifact && isSafeSegment(artifact.filename)) filenames.add(artifact.filename);",
  "    }",
  "  }",
  "  for (const filename of filenames) {",
  '    if (filename === "meta.json") {',
  '      writeReadOnlyAtomic(path.join(callDir, "meta.json"), metaBuf);',
  "      continue;",
  "    }",
  '    const buf = await fetchStorageFile(gatewayBaseUrl, sessionId, "calls/" + receiptId + "/" + filename, authHeader);',
  "    if (buf !== null) writeReadOnlyAtomic(path.join(callDir, filename), buf);",
  "  }",
  '  const indexBuf = await fetchStorageFile(gatewayBaseUrl, sessionId, "index.json", authHeader);',
  '  if (indexBuf !== null) writeReadOnlyAtomic(path.join(receiptsRoot, "index.json"), indexBuf);',
  "}",
  "",
  "async function hydrateAll(gatewayBaseUrl, sessionId, receiptsRoot, authHeader) {",
  '  const capBuf = await fetchStorageFile(gatewayBaseUrl, sessionId, "capabilities.json", authHeader);',
  "  if (!capBuf) return null;",
  "  let cap;",
  '  try { cap = JSON.parse(capBuf.toString("utf8")); } catch { return null; }',
  "  const mountedReadOnly = isReadOnlyMount(receiptsRoot);",
  "  if (!mountedReadOnly) {",
  '    fs.mkdirSync(path.join(receiptsRoot, "calls"), { recursive: true, mode: 0o755 });',
  '    writeReadOnlyAtomic(path.join(receiptsRoot, "capabilities.json"), capBuf);',
  '    const indexBuf = await fetchStorageFile(gatewayBaseUrl, sessionId, "index.json", authHeader);',
  "    if (indexBuf) {",
  "      let indexObj = null;",
  '      try { indexObj = JSON.parse(indexBuf.toString("utf8")); } catch {}',
  "      if (indexObj && Array.isArray(indexObj.receipts)) {",
  "        for (const entry of indexObj.receipts) {",
  "          if (!entry || !isSafeSegment(entry.receipt_id)) continue;",
  '          const localMeta = path.join(receiptsRoot, "calls", entry.receipt_id, "meta.json");',
  '          const localRaw = path.join(receiptsRoot, "calls", entry.receipt_id, "response.raw");',
  '          if (entry.state === "complete" && fs.existsSync(localMeta) && fs.existsSync(localRaw)) {',
  "            try {",
  "              if (fs.statSync(localRaw).size === entry.captured_bytes) continue;",
  "            } catch {}",
  "          }",
  "          await syncOneReceipt(gatewayBaseUrl, sessionId, receiptsRoot, entry.receipt_id, authHeader).catch(() => {});",
  "        }",
  "      }",
  '      writeReadOnlyAtomic(path.join(receiptsRoot, "index.json"), indexBuf);',
  "    }",
  "  }",
  "  return { cap, mountedReadOnly };",
  "}",
  "",
  "function stopExisting(readyFile) {",
  "  try {",
  '    const prev = JSON.parse(fs.readFileSync(readyFile, "utf8"));',
  "    if (prev && Number.isInteger(prev.pid) && prev.pid > 1) {",
  '      try { process.kill(prev.pid, "SIGTERM"); } catch {}',
  "    }",
  "  } catch {}",
  "  try { fs.unlinkSync(readyFile); } catch {}",
  "}",
  "",
  "async function runBootstrap() {",
  "  const [gatewayBaseUrl, sessionId, receiptsRoot, stateDir, initFile, hasUrlFlag] = process.argv.slice(3);",
  '  let token = "";',
  "  try {",
  '    const raw = fs.readFileSync(initFile, "utf8");',
  '    token = JSON.parse(raw).token || "";',
  "  } finally {",
  "    try { fs.unlinkSync(initFile); } catch {}",
  "  }",
  "  if (!token) {",
  '    process.stdout.write(UNAVAILABLE_MARKER + "missing_token\\n");',
  "    return;",
  "  }",
  '  const authHeader = "Bearer " + token;',
  "  let hydrated;",
  "  try {",
  "    hydrated = await hydrateAll(gatewayBaseUrl, sessionId, receiptsRoot, authHeader);",
  "  } catch (err) {",
  '    process.stdout.write(UNAVAILABLE_MARKER + (err && err.message ? err.message : "storage_unreachable") + "\\n");',
  "    return;",
  "  }",
  "  if (!hydrated) {",
  '    process.stdout.write(UNAVAILABLE_MARKER + "storage_endpoint_unavailable\\n");',
  "    return;",
  "  }",
  "  const adapters = Array.isArray(hydrated.cap.adapters) ? hydrated.cap.adapters : [];",
  '  const readyFile = path.join(stateDir, "mcp-receipt-mirror.ready.json");',
  "  stopExisting(readyFile);",
  "",
  '  if (hasUrlFlag !== "1") {',
  '    process.stdout.write(READY_MARKER + JSON.stringify({',
  '      mode: "files",',
  "      port: null,",
  "      pid: null,",
  "      adapters,",
  "      mountedReadOnly: hydrated.mountedReadOnly,",
  "      readyFile,",
  '    }) + "\\n");',
  "    return;",
  "  }",
  "",
  "  const child = spawn(",
  "    process.execPath,",
  '    [__filename, "serve", gatewayBaseUrl, sessionId, receiptsRoot, readyFile, hydrated.mountedReadOnly ? "1" : "0"],',
  "    {",
  "      detached: true,",
  '      stdio: "ignore",',
  '      env: { ...process.env, HTTP_PROXY: "", HTTPS_PROXY: "", ALL_PROXY: "", http_proxy: "", https_proxy: "", all_proxy: "" },',
  "    },",
  "  );",
  "  child.unref();",
  "",
  "  const deadline = Date.now() + 5000;",
  "  let ready = null;",
  "  while (Date.now() < deadline) {",
  "    try {",
  '      const parsed = JSON.parse(fs.readFileSync(readyFile, "utf8"));',
  "      if (parsed && Number.isInteger(parsed.port) && parsed.port > 0) {",
  "        ready = parsed;",
  "        break;",
  "      }",
  "    } catch {}",
  "    await new Promise((r) => setTimeout(r, 30));",
  "  }",
  "  if (!ready) {",
  '    try { process.kill(child.pid, "SIGTERM"); } catch {}',
  '    process.stdout.write(UNAVAILABLE_MARKER + "mirror_startup_timeout\\n");',
  "    return;",
  "  }",
  '  process.stdout.write(READY_MARKER + JSON.stringify({',
  '    mode: "files",',
  "    port: ready.port,",
  "    pid: ready.pid,",
  "    adapters,",
  "    mountedReadOnly: hydrated.mountedReadOnly,",
  "    readyFile,",
  '  }) + "\\n");',
  "}",
  "",
  "function runServe() {",
  "  const [gatewayBaseUrl, sessionId, receiptsRoot, readyFile, mountedReadOnlyFlag] = process.argv.slice(3);",
  '  const mountedReadOnly = mountedReadOnlyFlag === "1";',
  '  const allowedPrefix = "/v1/oma/mcp-proxy/" + encodeURIComponent(sessionId) + "/";',
  "  const upstreamOrigin = new URL(gatewayBaseUrl);",
  '  const transport = upstreamOrigin.protocol === "https:" ? https : http;',
  "",
  "  const server = http.createServer((req, res) => {",
  '    const reqUrl = new URL(req.url || "/", "http://127.0.0.1");',
  "    if (!reqUrl.pathname.startsWith(allowedPrefix)) {",
  '      res.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ error: "forbidden" }));',
  "      return;",
  "    }",
  "",
  "    const forwardHeaders = {};",
  "    for (const [k, v] of Object.entries(req.headers)) {",
  "      if (!v || HOP_BY_HOP.has(k.toLowerCase())) continue;",
  '      forwardHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : v;',
  "    }",
  '    forwardHeaders["x-oma-mcp-receipt-capability"] = "files";',
  '    const authHeader = forwardHeaders["authorization"] || "";',
  "",
  "    const targetUrl = new URL(reqUrl.pathname + reqUrl.search, upstreamOrigin);",
  "    let aborted = false;",
  '    let activeReceiptId = "";',
  "",
  "    const syncOnAbort = () => {",
  "      if (mountedReadOnly || !authHeader) return;",
  "      setTimeout(() => {",
  "        if (activeReceiptId) {",
  "          syncOneReceipt(gatewayBaseUrl, sessionId, receiptsRoot, activeReceiptId, authHeader).catch(() => {});",
  "        } else {",
  '          fetchStorageFile(gatewayBaseUrl, sessionId, "index.json", authHeader)',
  '            .then((buf) => { if (buf) writeReadOnlyAtomic(path.join(receiptsRoot, "index.json"), buf); })',
  "            .catch(() => {});",
  "        }",
  "      }, 60).unref();",
  "    };",
  "",
  "    const upstreamReq = transport.request(targetUrl, {",
  '      method: req.method || "POST",',
  "      headers: forwardHeaders,",
  "    }, (upstreamRes) => {",
  '      const receiptId = typeof upstreamRes.headers["x-oma-mcp-receipt-id"] === "string"',
  '        ? upstreamRes.headers["x-oma-mcp-receipt-id"]',
  '        : "";',
  "      activeReceiptId = receiptId;",
  '      const contentType = String(upstreamRes.headers["content-type"] || "").toLowerCase();',
  "      const outHeaders = {};",
  "      for (const [k, v] of Object.entries(upstreamRes.headers)) {",
  "        if (v === undefined || HOP_BY_HOP.has(k.toLowerCase())) continue;",
  "        outHeaders[k] = v;",
  "      }",
  "",
  '      if (contentType.includes("text/event-stream")) {',
  "        res.writeHead(upstreamRes.statusCode || 200, outHeaders);",
  '        upstreamRes.on("data", (chunk) => {',
  "          if (!res.writableEnded) res.write(chunk);",
  "        });",
  '        upstreamRes.on("end", async () => {',
  "          if (!mountedReadOnly && receiptId && authHeader) {",
  "            await syncOneReceipt(gatewayBaseUrl, sessionId, receiptsRoot, receiptId, authHeader).catch(() => {});",
  "          }",
  "          if (!res.writableEnded) res.end();",
  "        });",
  '        upstreamRes.on("error", () => {',
  "          if (!res.writableEnded) res.end();",
  "        });",
  "        return;",
  "      }",
  "",
  "      const chunks = [];",
  '      upstreamRes.on("data", (chunk) => chunks.push(chunk));',
  '      upstreamRes.on("end", async () => {',
  "        const body = Buffer.concat(chunks);",
  "        if (!mountedReadOnly && receiptId && authHeader) {",
  "          await syncOneReceipt(gatewayBaseUrl, sessionId, receiptsRoot, receiptId, authHeader).catch(() => {});",
  "        }",
  '        outHeaders["content-length"] = String(body.length);',
  "        if (!res.headersSent) res.writeHead(upstreamRes.statusCode || 200, outHeaders);",
  "        if (!res.writableEnded) res.end(body);",
  "      });",
  '      upstreamRes.on("error", () => {',
  '        if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });',
  '        if (!res.writableEnded) res.end(JSON.stringify({ error: "upstream_error" }));',
  "      });",
  "    });",
  "",
  '    req.on("aborted", () => {',
  "      if (aborted) return;",
  "      aborted = true;",
  "      upstreamReq.destroy();",
  "      syncOnAbort();",
  "    });",
  '    res.on("close", () => {',
  "      if (!res.writableEnded && !aborted) {",
  "        aborted = true;",
  "        upstreamReq.destroy();",
  "        syncOnAbort();",
  "      }",
  "    });",
  '    upstreamReq.on("error", (err) => {',
  "      if (aborted) return;",
  '      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });',
  '      if (!res.writableEnded) res.end(JSON.stringify({ error: err.message || "proxy_error" }));',
  "    });",
  "",
  "    req.pipe(upstreamReq);",
  "  });",
  "",
  '  server.listen(0, "127.0.0.1", () => {',
  "    const addr = server.address();",
  "    fs.mkdirSync(path.dirname(readyFile), { recursive: true, mode: 0o700 });",
  "    fs.writeFileSync(readyFile, JSON.stringify({ pid: process.pid, port: addr.port }), { mode: 0o600 });",
  "  });",
  "",
  "  const shutdown = () => {",
  "    try { fs.unlinkSync(readyFile); } catch {}",
  "    server.close(() => process.exit(0));",
  "    setTimeout(() => process.exit(0), 250).unref();",
  "  };",
  '  process.on("SIGTERM", shutdown);',
  '  process.on("SIGINT", shutdown);',
  "}",
  "",
  "const cmd = process.argv[2];",
  'if (cmd === "bootstrap") {',
  "  runBootstrap().catch((err) => {",
  '    process.stdout.write(UNAVAILABLE_MARKER + (err && err.message ? err.message : "bootstrap_error") + "\\n");',
  "  });",
  '} else if (cmd === "serve") {',
  "  runServe();",
  "}",
  "",
].join("\n");

export async function prepareAcpSandboxMcpReceipts(
  input: PrepareAcpSandboxMcpReceiptsInput,
): Promise<PreparedAcpSandboxMcpReceipts> {
  const receiptsRoot = (input.receiptsRoot ?? `${PLATFORM_ROOT}/mcp-receipts`).replace(/\/+$/u, "");
  const stateRoot = (input.stateRoot ?? `${PLATFORM_ROOT}/harness-state`).replace(/\/+$/u, "");
  const stateDir = `${stateRoot}/${encodeSegment(input.sessionId)}/mcp-receipt-mirror`;
  const scriptPath = `${stateDir}/mirror.cjs`;
  const initPath = `${stateDir}/init.json`;

  try {
    await input.sandbox.writeFile(scriptPath, MIRROR_SCRIPT);
    await input.sandbox.writeFile(initPath, JSON.stringify({ token: input.sessionsToken }));
  } catch (error) {
    return {
      mode: "message_only",
      mcpProxyBaseUrl: input.gatewayBaseUrl,
      adapters: [],
      mountedReadOnly: false,
      reason: `Unable to stage sandbox MCP receipt mirror: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const command = [
    "chmod 600",
    shellQuote(initPath),
    "2>/dev/null || true;",
    "node",
    shellQuote(scriptPath),
    "bootstrap",
    shellQuote(input.gatewayBaseUrl),
    shellQuote(input.sessionId),
    shellQuote(receiptsRoot),
    shellQuote(stateDir),
    shellQuote(initPath),
    input.hasUrlMcpServers ? "1" : "0",
  ].join(" ");

  let rawOutput: string;
  try {
    rawOutput = await input.sandbox.exec(command, 15_000);
  } catch (error) {
    return {
      mode: "message_only",
      mcpProxyBaseUrl: input.gatewayBaseUrl,
      adapters: [],
      mountedReadOnly: false,
      reason: `Sandbox MCP receipt mirror probe failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const parsed = parseExecResult(rawOutput);
  const lines = parsed.stdout.split("\n").map((line) => line.trim()).filter(Boolean);
  const readyLine = lines.find((line) => line.startsWith(READY_MARKER));
  if (readyLine) {
    try {
      const payload = JSON.parse(readyLine.slice(READY_MARKER.length)) as {
        port?: number | null;
        pid?: number | null;
        adapters?: unknown;
        mountedReadOnly?: boolean;
        readyFile?: string;
      };
      const adapters = Array.isArray(payload.adapters)
        ? payload.adapters.filter((item): item is string => typeof item === "string")
        : [];
      const mcpProxyBaseUrl = typeof payload.port === "number" && payload.port > 0
        ? `http://127.0.0.1:${payload.port}`
        : input.gatewayBaseUrl;
      return {
        mode: "files",
        mcpProxyBaseUrl,
        adapters,
        mountedReadOnly: payload.mountedReadOnly === true,
        ...(typeof payload.pid === "number" ? { mirrorPid: payload.pid } : {}),
        ...(typeof payload.readyFile === "string" ? { readyFile: payload.readyFile } : {}),
      };
    } catch {
      // Fall through to message_only on corrupt marker.
    }
  }

  const unavailableLine = lines.find((line) => line.startsWith(UNAVAILABLE_MARKER));
  const reason = unavailableLine
    ? unavailableLine.slice(UNAVAILABLE_MARKER.length)
    : "Sandbox receipt mirror unavailable in this environment";

  return {
    mode: "message_only",
    mcpProxyBaseUrl: input.gatewayBaseUrl,
    adapters: [],
    mountedReadOnly: false,
    reason,
  };
}

export async function stopAcpSandboxMcpReceiptMirror(
  sandbox: AcpSandboxAgentStatePort,
  prepared: PreparedAcpSandboxMcpReceipts | null | undefined,
): Promise<void> {
  if (!prepared || (!prepared.mirrorPid && !prepared.readyFile)) return;
  const parts: string[] = [];
  if (prepared.mirrorPid && Number.isInteger(prepared.mirrorPid) && prepared.mirrorPid > 1) {
    parts.push(`kill -TERM ${prepared.mirrorPid} 2>/dev/null || true`);
  }
  if (prepared.readyFile) {
    parts.push(`rm -f -- ${shellQuote(prepared.readyFile)} 2>/dev/null || true`);
  }
  if (parts.length === 0) return;
  await sandbox.exec(parts.join("; "), 5_000).catch(() => undefined);
}
