import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tls from "node:tls";
import { pathToFileURL } from "node:url";

/**
 * Universal Zero-Dependency In-Sandbox Loopback Egress Relay (`INV-S35`, `INV-SEC8`).
 *
 * Runs inside ANY sandbox runtime (Docker, E2B, Daytona, Mabox, Local, Generic) with ZERO
 * external npm dependencies and ZERO CA private key material:
 * - Holds ONLY the public per-attempt CA cert (`caCertPem`), `sessionId`, and execution-fenced
 *   `oma_sbx_` token. The CA private key stays sealed inside Control-Plane Vault KMS forever!
 * - Selective MITM:
 *   - Calls `POST /v1/oma/egress/resolve` on every `CONNECT host:port`.
 *   - If `allow === false`: denies fail-closed with `403`.
 *   - If `allow === true && inject === false`: opens a zero-MITM direct TCP tunnel (NEVER calls
 *     `/v1/oma/egress/sign` and never inspects TLS bytes!).
 *   - If `allow === true && inject === true`: generates an in-memory ECDSA P-256 leaf keypair,
 *     sends ONLY the public SPKI PEM to `POST /v1/oma/egress/sign`, terminates TLS locally with
 *     the short-lived CA-signed leaf cert, and proxies HTTP requests to `POST /v1/oma/egress/forward`
 *     where the Control Plane performs Vault credential/placeholder substitution & response scrubbing.
 * - Instant fence revocation: ANY `401` from the Control Plane immediately marks the relay revoked,
 *   fails closed, and closes the listener.
 */

const DEFAULT_MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_LEAF_REFRESH_SKEW_MS = 60_000;

function parseConnectAuthority(rawAuthority) {
  const trimmed = String(rawAuthority || "").trim();
  if (!trimmed || trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("@")) {
    return null;
  }
  let host;
  let portStr;
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    if (end <= 1) return null;
    host = trimmed.slice(1, end);
    const rest = trimmed.slice(end + 1);
    if (rest && !rest.startsWith(":")) return null;
    portStr = rest ? rest.slice(1) : "443";
  } else {
    const idx = trimmed.lastIndexOf(":");
    if (idx === -1) {
      host = trimmed;
      portStr = "443";
    } else {
      host = trimmed.slice(0, idx);
      portStr = trimmed.slice(idx + 1);
    }
  }
  const port = Number.parseInt(portStr, 10);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
    return null;
  }
  return { host: host.toLowerCase(), port };
}

function pairsFromRawHeaders(rawHeaders) {
  const out = [];
  if (!Array.isArray(rawHeaders)) return out;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    out.push([String(rawHeaders[i]), String(rawHeaders[i + 1])]);
  }
  return out;
}

async function readIncomingBody(req, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`request body exceeded ${maxBytes} byte limit`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

function writeSocketHttpError(socket, status, reason, code, message) {
  if (socket.destroyed) return;
  const body = JSON.stringify({ error: { code, message } });
  const resp =
    `HTTP/1.1 ${status} ${reason}\r\n` +
    `Content-Type: application/json\r\n` +
    `X-OpenMA-Egress-Denied: ${code}\r\n` +
    `Content-Length: ${Buffer.byteLength(body)}\r\n` +
    `Connection: close\r\n\r\n` +
    body;
  socket.end(resp);
}

/**
 * Starts the universal in-sandbox loopback egress relay.
 *
 * @param {{
 *   gatewayBaseUrl: string,
 *   sessionId: string,
 *   sandboxToken: string,
 *   caCertPem: string,
 *   host?: string,
 *   port?: number,
 *   writeCaBundleFile?: boolean,
 *   caCertPath?: string,
 *   allowedConnectPorts?: number[],
 *   maxRequestBodyBytes?: number,
 *   leafRefreshSkewMs?: number,
 *   fetchImpl?: typeof fetch,
 *   connectHostOverride?: (host: string, port: number) => { host: string, port: number },
 *   onFenceRevoked?: () => void,
 * }} opts
 */
export async function startSandboxEgressRelay(opts) {
  if (!opts?.gatewayBaseUrl || !opts?.sessionId || !opts?.sandboxToken || !opts?.caCertPem) {
    throw new TypeError(
      "startSandboxEgressRelay requires { gatewayBaseUrl, sessionId, sandboxToken, caCertPem }",
    );
  }

  const baseUrl = String(opts.gatewayBaseUrl).replace(/\/+$/, "");
  const bindHost = opts.host || "127.0.0.1";
  const bindPort = opts.port ?? 0;
  const fetchFn = opts.fetchImpl || globalThis.fetch;
  const allowedConnectPorts = new Set(
    Array.isArray(opts.allowedConnectPorts) && opts.allowedConnectPorts.length > 0
      ? opts.allowedConnectPorts
      : [443],
  );
  const maxRequestBodyBytes = opts.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES;
  const leafRefreshSkewMs = opts.leafRefreshSkewMs ?? DEFAULT_LEAF_REFRESH_SKEW_MS;
  const basicAuthHeader = `Basic ${Buffer.from(`${opts.sessionId}:${opts.sandboxToken}`).toString("base64")}`;

  // Optionally materialize ONLY the public CA certificate (NEVER any private key!) for trust-store env vars.
  let tempDir = null;
  let caFilePath = opts.caCertPath || null;
  if (opts.writeCaBundleFile !== false && !caFilePath) {
    tempDir = mkdtempSync(join(tmpdir(), "openma-egress-ca-"));
    caFilePath = join(tempDir, "ca.pem");
    writeFileSync(caFilePath, opts.caCertPem, { mode: 0o644 });
  } else if (caFilePath) {
    writeFileSync(caFilePath, opts.caCertPem, { mode: 0o644 });
  }

  /** @type {Map<string, { keyPem: string, certPem: string, expiresAtMs: number }>} */
  const leafCache = new Map();
  /** @type {Map<string, Promise<{ keyPem: string, certPem: string, expiresAtMs: number }>>} */
  const inflightSigns = new Map();

  const stats = {
    resolveCalls: 0,
    signCalls: 0,
    forwardCalls: 0,
    directPassthroughs: 0,
    mitmConnections: 0,
    deniedRequests: 0,
    leafCacheHits: 0,
    fenceRevoked: false,
  };

  let closed = false;

  async function callControlPlane(path, payload) {
    if (stats.fenceRevoked || closed) {
      return {
        ok: false,
        status: 401,
        json: { error: { code: "fence_revoked", message: "sandbox egress fence has been revoked" } },
      };
    }
    const resp = await fetchFn(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: basicAuthHeader,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
    let json = null;
    try {
      json = await resp.json();
    } catch {
      json = null;
    }
    if (resp.status === 401) {
      stats.fenceRevoked = true;
      leafCache.clear();
      try {
        opts.onFenceRevoked?.();
      } catch {
        // ignore callback errors
      }
      // Immediately stop accepting new connections upon fence revocation
      closeRelaySilently();
    }
    return { ok: resp.ok, status: resp.status, json };
  }

  async function resolveHost(host) {
    stats.resolveCalls += 1;
    return callControlPlane("/v1/oma/egress/resolve", { host });
  }

  async function getOrSignLeafCert(host) {
    const now = Date.now();
    const cached = leafCache.get(host);
    if (cached && cached.expiresAtMs - leafRefreshSkewMs > now) {
      stats.leafCacheHits += 1;
      return cached;
    }
    const existing = inflightSigns.get(host);
    if (existing) {
      return existing;
    }
    const promise = (async () => {
      // Ephemeral leaf private key stays strictly in sandbox RAM; ONLY public SPKI is sent to Control Plane.
      const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const keyPem = String(privateKey.export({ type: "pkcs8", format: "pem" }));
      const spkiPem = String(publicKey.export({ type: "spki", format: "pem" }));
      stats.signCalls += 1;
      const res = await callControlPlane("/v1/oma/egress/sign", {
        host,
        spki_pem: spkiPem,
      });
      if (!res.ok || !res.json?.cert_pem) {
        const code = res.json?.error?.code || "leaf_sign_failed";
        const msg = res.json?.error?.message || `leaf sign failed with HTTP ${res.status}`;
        const err = new Error(msg);
        err.status = res.status;
        err.code = code;
        throw err;
      }
      const entry = {
        keyPem,
        certPem: String(res.json.cert_pem),
        expiresAtMs: Number(res.json.expires_at_ms) || now + 3_600_000,
      };
      leafCache.set(host, entry);
      return entry;
    })();
    inflightSigns.set(host, promise);
    try {
      return await promise;
    } finally {
      inflightSigns.delete(host);
    }
  }

  async function forwardViaControlPlane(req, res, targetUrl) {
    let bodyBuf;
    try {
      bodyBuf = await readIncomingBody(req, maxRequestBodyBytes);
    } catch (err) {
      res.writeHead(413, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { code: "body_too_large", message: String(err.message || err) } }));
      return;
    }

    const headers = pairsFromRawHeaders(req.rawHeaders);
    stats.forwardCalls += 1;
    let gw;
    try {
      gw = await callControlPlane("/v1/oma/egress/forward", {
        method: req.method || "GET",
        url: targetUrl,
        headers,
        body_base64: bodyBuf.length > 0 ? bodyBuf.toString("base64") : undefined,
      });
    } catch (err) {
      res.writeHead(502, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: { code: "gateway_unreachable", message: String(err?.message || err) },
        }),
      );
      return;
    }

    if (!gw.ok) {
      stats.deniedRequests += 1;
      const errCode = gw.json?.error?.code || "egress_forward_denied";
      const errMsg = gw.json?.error?.message || `egress forward failed with HTTP ${gw.status}`;
      res.writeHead(gw.status || 502, {
        "Content-Type": "application/json",
        "X-OpenMA-Egress-Denied": errCode,
      });
      res.end(JSON.stringify({ error: { code: errCode, message: errMsg } }));
      return;
    }

    const outStatus = Number(gw.json?.status) || 200;
    const outBody = gw.json?.body_base64 ? Buffer.from(String(gw.json.body_base64), "base64") : Buffer.alloc(0);
    const outHeaders = Object.create(null);
    if (Array.isArray(gw.json?.headers)) {
      for (const pair of gw.json.headers) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        const k = String(pair[0]);
        const v = String(pair[1]);
        const lower = k.toLowerCase();
        if (lower === "transfer-encoding" || lower === "connection" || lower === "content-length") {
          continue;
        }
        if (outHeaders[k] === undefined) {
          outHeaders[k] = v;
        } else if (Array.isArray(outHeaders[k])) {
          outHeaders[k].push(v);
        } else {
          outHeaders[k] = [outHeaders[k], v];
        }
      }
    }
    outHeaders["Content-Length"] = String(outBody.length);
    res.writeHead(outStatus, outHeaders);
    res.end(outBody);
  }

  // Plain HTTP proxy requests (`GET http://...`) always traverse `/v1/oma/egress/forward`
  // so Control Plane enforces canonical URL parsing, SSRF pinning, and plaintext-HTTP Vault blocking.
  const proxyServer = http.createServer(async (req, res) => {
    const rawUrl = String(req.url || "");
    if (!rawUrl.startsWith("http://") && !rawUrl.startsWith("https://")) {
      stats.deniedRequests += 1;
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          error: { code: "invalid_proxy_url", message: "expected absolute HTTP(S) proxy URL" },
        }),
      );
      return;
    }
    await forwardViaControlPlane(req, res, rawUrl);
  });

  // HTTPS `CONNECT host:port`: selective MITM ONLY for `inject === true`, zero-MITM TCP passthrough otherwise!
  proxyServer.on("connect", async (req, clientSocket, head) => {
    clientSocket.on("error", () => {
      clientSocket.destroy();
    });

    const parsed = parseConnectAuthority(req.url);
    if (!parsed) {
      stats.deniedRequests += 1;
      writeSocketHttpError(clientSocket, 400, "Bad Request", "invalid_authority", "malformed CONNECT target");
      return;
    }
    if (!allowedConnectPorts.has(parsed.port)) {
      stats.deniedRequests += 1;
      writeSocketHttpError(
        clientSocket,
        403,
        "Forbidden",
        "connect_port_forbidden",
        `CONNECT port ${parsed.port} is not permitted`,
      );
      return;
    }

    let resolved;
    try {
      resolved = await resolveHost(parsed.host);
    } catch (err) {
      stats.deniedRequests += 1;
      writeSocketHttpError(
        clientSocket,
        502,
        "Bad Gateway",
        "resolve_unreachable",
        String(err?.message || err),
      );
      return;
    }

    if (resolved.status === 401) {
      stats.deniedRequests += 1;
      writeSocketHttpError(
        clientSocket,
        401,
        "Unauthorized",
        "fence_revoked",
        "sandbox execution fence has been revoked",
      );
      return;
    }
    if (!resolved.ok || !resolved.json?.allow) {
      stats.deniedRequests += 1;
      writeSocketHttpError(
        clientSocket,
        resolved.status === 400 ? 400 : 403,
        resolved.status === 400 ? "Bad Request" : "Forbidden",
        resolved.json?.error?.code || resolved.json?.matched_class || "egress_denied",
        resolved.json?.error?.message || resolved.json?.reason || `egress to ${parsed.host} denied`,
      );
      return;
    }

    // Branch A: `inject === false` -> ZERO MITM! Direct TCP passthrough tunnel, never calls `/sign`!
    if (!resolved.json.inject) {
      stats.directPassthroughs += 1;
      const target = opts.connectHostOverride
        ? opts.connectHostOverride(parsed.host, parsed.port)
        : { host: parsed.host, port: parsed.port };
      const upstream = net.connect(target.port, target.host, () => {
        if (clientSocket.destroyed) {
          upstream.destroy();
          return;
        }
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head && head.length > 0) {
          upstream.write(head);
        }
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on("error", (err) => {
        writeSocketHttpError(
          clientSocket,
          502,
          "Bad Gateway",
          "upstream_connect_failed",
          String(err?.message || err),
        );
      });
      clientSocket.on("close", () => upstream.destroy());
      upstream.on("close", () => clientSocket.destroy());
      return;
    }

    // Branch B: `inject === true` -> Selective MITM with Control-Plane signed short-lived single-SAN leaf!
    let leaf;
    try {
      leaf = await getOrSignLeafCert(parsed.host);
    } catch (err) {
      stats.deniedRequests += 1;
      const st = Number(err?.status) || 502;
      writeSocketHttpError(
        clientSocket,
        st,
        st === 401 ? "Unauthorized" : st === 403 ? "Forbidden" : st === 429 ? "Too Many Requests" : "Bad Gateway",
        err?.code || "leaf_sign_failed",
        String(err?.message || err),
      );
      return;
    }

    if (clientSocket.destroyed) return;
    stats.mitmConnections += 1;
    clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head && head.length > 0) {
      clientSocket.unshift(head);
    }

    const tlsSocket = new tls.TLSSocket(clientSocket, {
      isServer: true,
      key: leaf.keyPem,
      cert: leaf.certPem,
    });
    tlsSocket.on("error", () => {
      tlsSocket.destroy();
      clientSocket.destroy();
    });

    const authority = parsed.port === 443 ? parsed.host : `${parsed.host}:${parsed.port}`;
    const innerHttp = http.createServer(async (innerReq, innerRes) => {
      const pathAndQuery = String(innerReq.url || "/").startsWith("/")
        ? String(innerReq.url || "/")
        : `/${innerReq.url}`;
      const targetUrl = `https://${authority}${pathAndQuery}`;
      await forwardViaControlPlane(innerReq, innerRes, targetUrl);
    });
    innerHttp.on("clientError", (_err, sock) => {
      if (!sock.destroyed) {
        sock.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      }
    });
    innerHttp.emit("connection", tlsSocket);
  });

  function closeRelaySilently() {
    if (closed) return;
    closed = true;
    try {
      proxyServer.close();
    } catch {
      // ignore
    }
  }

  await new Promise((resolve, reject) => {
    proxyServer.once("error", reject);
    proxyServer.listen(bindPort, bindHost, () => {
      proxyServer.off("error", reject);
      resolve();
    });
  });

  const addr = proxyServer.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : bindPort;
  const proxyUrl = `http://${bindHost}:${actualPort}`;

  return {
    host: bindHost,
    port: actualPort,
    proxyUrl,
    caFilePath,
    stats,
    /**
     * Standard zero-secret environment variables for processes inside the sandbox.
     * Points HTTP(S)_PROXY to the loopback relay and TLS trust bundles to ONLY the public CA cert!
     */
    sandboxEnvVars() {
      const env = {
        HTTP_PROXY: proxyUrl,
        HTTPS_PROXY: proxyUrl,
        http_proxy: proxyUrl,
        https_proxy: proxyUrl,
        NO_PROXY: "",
        no_proxy: "",
      };
      if (caFilePath) {
        env.SSL_CERT_FILE = caFilePath;
        env.NODE_EXTRA_CA_CERTS = caFilePath;
        env.REQUESTS_CA_BUNDLE = caFilePath;
        env.CURL_CA_BUNDLE = caFilePath;
      }
      return env;
    },
    async close() {
      closed = true;
      leafCache.clear();
      await new Promise((resolve) => proxyServer.close(() => resolve()));
      if (tempDir) {
        try {
          rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
      }
    },
  };
}

// Standalone CLI mode for launching inside any Docker / E2B / Daytona / Mabox / Generic container
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const gatewayBaseUrl = process.env.OPENMA_EGRESS_GATEWAY_BASE_URL;
  const sessionId = process.env.OPENMA_SESSION_ID;
  const sandboxToken = process.env.OPENMA_SANDBOX_TOKEN;
  const caCertPem = process.env.OPENMA_EGRESS_CA_CERT_PEM;
  const port = Number.parseInt(process.env.OPENMA_EGRESS_RELAY_PORT || "18080", 10);
  const caCertPath = process.env.OPENMA_EGRESS_CA_CERT_PATH || undefined;
  startSandboxEgressRelay({
    gatewayBaseUrl,
    sessionId,
    sandboxToken,
    caCertPem,
    port,
    caCertPath,
  })
    .then((relay) => {
      process.stdout.write(
        `${JSON.stringify({ ready: true, proxyUrl: relay.proxyUrl, caFilePath: relay.caFilePath })}\n`,
      );
      const shutdown = () => {
        relay.close().finally(() => process.exit(0));
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
    })
    .catch((err) => {
      process.stderr.write(`[openma-egress-relay] fatal: ${err?.message || err}\n`);
      process.exit(1);
    });
}
