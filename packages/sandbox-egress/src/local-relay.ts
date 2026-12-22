import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type Socket } from "node:net";
import { TLSSocket, createSecureContext } from "node:tls";
import { Readable } from "node:stream";
import type { Duplex } from "node:stream";
import { createGatewayLeafAuthority } from "./ca.js";
import { openProxyConnectTunnel, sendDirectHttps } from "./direct-https.js";
import {
  emitRelayAuditLog,
  evaluateRelayNetworking,
  formatRelayBlockedMessage,
  type RelayEgressAuditEvent,
} from "./networking-policy.js";
import { SANDBOX_RELAY_PORT } from "./relay-port.js";
import { relayAuthorization, type RelayBinding } from "./relay-binding.js";

export type LocalRelayConfig = RelayBinding;
export type { RelayEgressAuditEvent };
const VAULT_PLACEHOLDER = /oma_vault_[A-Za-z0-9_-]{43}/u;
const carriesPlaceholder = (headers: Headers, body: Buffer) => {
  let found = false;
  headers.forEach((value, name) => {
    if (VAULT_PLACEHOLDER.test(value)) found = true;
    const basic = name === "authorization" ? /^Basic\s+(\S+)$/iu.exec(value)?.[1] : undefined;
    if (basic !== undefined && VAULT_PLACEHOLDER.test(Buffer.from(basic, "base64").toString("latin1"))) found = true;
  });
  return found || VAULT_PLACEHOLDER.test(body.toString("latin1"));
};
const HOP = ["connection", "keep-alive", "proxy-connection", "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade"];
function headersOf(request: IncomingMessage) {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  for (const name of (headers.get("connection") ?? "").split(",")) if (name.trim()) headers.delete(name.trim());
  for (const name of HOP) headers.delete(name);
  headers.delete("content-length"); headers.delete("host");
  return headers;
}
async function bytes(request: IncomingMessage) { const parts: Buffer[] = []; for await (const part of request) parts.push(part); return Buffer.concat(parts); }
function reject(socket: Duplex, status: number) { socket.end(`HTTP/1.1 ${status} Denied\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`); }
function rejectWithBody(socket: Duplex, status: number, body: string) {
  const payload = Buffer.from(body, "utf8");
  const reason = status === 403 ? "Forbidden" : "Denied";
  socket.end(`HTTP/1.1 ${status} ${reason}\r\ncontent-type: text/plain; charset=utf-8\r\ncontent-length: ${payload.byteLength}\r\nconnection: close\r\n\r\n${body}`);
}
async function respond(response: Response, output: ServerResponse) {
  const headers: Record<string, string | string[]> = {};
  response.headers.forEach((value, name) => { if (!HOP.includes(name) && !name.startsWith("x-oma-egress-")) headers[name] = name === "set-cookie" ? response.headers.getSetCookie() : value; });
  if (output.req.method === "HEAD") {
    const length = response.headers.get("x-oma-egress-head-content-length");
    if (length !== null) headers["content-length"] = length;
  }
  output.writeHead(response.status, response.statusText, headers);
  if (!response.body) { output.end(); return; }
  const stream = Readable.fromWeb(response.body as unknown as import("node:stream/web").ReadableStream<Uint8Array>);
  stream.once("error", () => output.destroy()); stream.pipe(output);
}

/** Runs inside one sandbox. It never receives a Vault token, root secret, or CA private key. */
export async function startLocalRelay(
  config: () => LocalRelayConfig,
  state: { exiting(): boolean } = { exiting: () => false },
  audit: (event: RelayEgressAuditEvent) => void = emitRelayAuditLog,
) {
  const initial = config();
  const relayPort = initial.port ?? SANDBOX_RELAY_PORT;
  const authority = createGatewayLeafAuthority();
  const sockets = new Set<Duplex>();
  const track = (socket: Duplex) => { sockets.add(socket); socket.once("close", () => sockets.delete(socket)); };
  const tunnels = new WeakMap<object, { hostname: string; port: number }>();
  // Never downgrade a previously credential-bearing host to direct traffic
  // within the same attempt after its Vault is removed.
  const interceptedHosts = new Set<string>();
  let activeCaCert = initial.egressCaCert;

  const syncAttemptCa = (current: LocalRelayConfig) => {
    if (current.egressCaCert !== activeCaCert) {
      activeCaCert = current.egressCaCert;
      authority.clear();
      interceptedHosts.clear();
    }
  };

  const relay = async (action: "resolve" | "forward", target: string, method = "GET", headers = new Headers(), body: Buffer | null = null) => {
    const current = config();
    syncAttemptCa(current);
    const endpoint = new URL(`/v1/oma/egress/${action}`, current.endpoint);
    if (endpoint.protocol !== "https:") throw new Error("Credential relay requires HTTPS");
    return sendDirectHttps(new Request(endpoint, { method: "POST", headers: {
      authorization: relayAuthorization(current), "x-oma-egress-target": target,
      "x-oma-egress-method": method, "x-oma-egress-headers": JSON.stringify(Object.fromEntries(headers)),
    }, body }), current.ca, current.upstreamProxy);
  };

  const intercepted = createServer(async (request, response) => {
    const target = tunnels.get(request.socket);
    if (!target) { response.writeHead(502).end(); return; }
    try {
      if (!(request.url ?? "").startsWith("/") || (request.url ?? "").startsWith("//")) throw new Error("Invalid path");
      const hostname = target.hostname.includes(":") ? `[${target.hostname}]` : target.hostname;
      const url = `https://${hostname}:${target.port}${request.url}`;
      const headers = headersOf(request); const body = await bytes(request);
      await respond(await relay("forward", url, request.method, headers, body), response);
    } catch { if (!response.headersSent) response.writeHead(502).end("Credential relay unavailable"); else response.destroy(); }
  });

  const front = createServer(async (request, response) => {
    if (request.url === "/health") { if (state.exiting()) response.writeHead(503).end("exiting"); else response.writeHead(200).end("ready"); return; }
    // Plain HTTP is never credential-injected, and never carries a placeholder out.
    try {
      const url = new URL(request.url ?? ""); if (url.protocol !== "http:") throw new Error("Invalid HTTP URL");
      const current = config();
      const decision = evaluateRelayNetworking(current.networking, url.hostname);
      audit({
        op: "sandbox.egress.decision",
        sessionId: current.sessionId,
        host: decision.host,
        decision: decision.decision,
        rule: decision.rule,
        protocol: "http",
        method: request.method ?? "GET",
      });
      if (decision.decision === "deny") {
        response.writeHead(403, { "content-type": "text/plain; charset=utf-8" });
        response.end(formatRelayBlockedMessage(decision.host));
        request.resume();
        return;
      }
      if (current.inspect === true && carriesPlaceholder(headersOf(request), Buffer.alloc(0))) { response.writeHead(403).end("Credential relay request denied: plaintext_http"); request.resume(); return; }
      const upstreamProxy = current.upstreamProxy;
      const upstream = upstreamProxy !== undefined
        ? (() => {
            const proxy = new URL(upstreamProxy);
            return httpRequest({ host: proxy.hostname, port: Number(proxy.port || 80), method: request.method, path: url.toString(), headers: { ...Object.fromEntries(headersOf(request)), host: url.host }, agent: false }, incoming => {
              const headers = { ...incoming.headers }; for (const name of HOP) delete headers[name];
              response.writeHead(incoming.statusCode ?? 502, headers); incoming.pipe(response);
            });
          })()
        : httpRequest(url.toString(), { method: request.method, headers: Object.fromEntries(headersOf(request)), agent: false }, incoming => {
            const headers = { ...incoming.headers }; for (const name of HOP) delete headers[name];
            response.writeHead(incoming.statusCode ?? 502, headers); incoming.pipe(response);
          });
      upstream.once("error", () => response.writeHead(502).end()); request.pipe(upstream);
    } catch { response.writeHead(400).end(); }
  });

  const openDirectTunnel = async (current: LocalRelayConfig, client: Duplex, head: Buffer, hostname: string, port: number) => {
    const upstreamProxy = current.upstreamProxy;
    if (upstreamProxy !== undefined) {
      const upstream = await openProxyConnectTunnel(upstreamProxy, hostname, port); track(upstream);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n"); if (head.length) upstream.write(head);
      upstream.pipe(client); client.pipe(upstream);
      upstream.once("error", () => client.destroy()); client.once("close", () => upstream.destroy()); return;
    }
    const upstream = connect({ host: hostname, port }); track(upstream);
    upstream.once("connect", () => { client.write("HTTP/1.1 200 Connection Established\r\n\r\n"); if (head.length) upstream.write(head); upstream.pipe(client); client.pipe(upstream); });
    upstream.once("error", () => reject(client, 502)); client.once("close", () => upstream.destroy());
  };

  front.on("connection", track);
  front.on("connect", async (request, client, head) => {
    track(client); client.once("error", () => client.destroy());
    try {
      const match = /^(?:\[([0-9a-fA-F:.]+)\]|([A-Za-z0-9.-]+)):(\d{1,5})$/u.exec(request.url ?? "");
      if (!match || Number(match[3]) < 1 || Number(match[3]) > 65535) { reject(client, 400); return; }
      const hostname = (match[1] ?? match[2])!; const port = Number(match[3]);
      const preCheckConfig = config();
      const decision = evaluateRelayNetworking(preCheckConfig.networking, hostname);
      if (decision.decision === "deny") {
        audit({
          op: "sandbox.egress.decision",
          sessionId: preCheckConfig.sessionId,
          host: decision.host,
          decision: "deny",
          rule: decision.rule,
          protocol: "https",
          method: "CONNECT",
        });
        rejectWithBody(client, 403, formatRelayBlockedMessage(decision.host));
        return;
      }
      if (preCheckConfig.policyOnly === true) {
        audit({
          op: "sandbox.egress.decision",
          sessionId: preCheckConfig.sessionId,
          host: decision.host,
          decision: "allow",
          rule: decision.rule,
          protocol: "https",
          method: "CONNECT",
        });
        await openDirectTunnel(preCheckConfig, client, head, hostname, port);
        return;
      }
      const resolved = await relay("resolve", `https://${hostname.includes(":") ? `[${hostname}]` : hostname}:${port}/`);
      if (!resolved.ok) {
        const bodyText = await resolved.text().catch(() => "");
        if (resolved.status === 403 && bodyText.length > 0) {
          audit({
            op: "sandbox.egress.decision",
            sessionId: preCheckConfig.sessionId,
            host: decision.host,
            decision: "deny",
            rule: "networking_limited",
            protocol: "https",
            method: "CONNECT",
          });
          rejectWithBody(client, 403, bodyText);
        } else {
          reject(client, resolved.status);
        }
        return;
      }
      audit({
        op: "sandbox.egress.decision",
        sessionId: preCheckConfig.sessionId,
        host: decision.host,
        decision: "allow",
        rule: decision.rule,
        protocol: "https",
        method: "CONNECT",
      });
      const { inject } = await resolved.json() as { inject: boolean };
      const current = config();
      syncAttemptCa(current);
      const normalizedHost = hostname.toLowerCase();
      if (inject) interceptedHosts.add(normalizedHost);
      // Only MITM hosts with `inject === true` (and previously intercepted hosts
      // within this attempt so Vault removal fails closed). Non-inject HTTPS hosts
      // are tunneled directly without MITM (#590, §8.4b).
      if (!inject && !interceptedHosts.has(normalizedHost)) {
        await openDirectTunnel(current, client, head, hostname, port);
        return;
      }
      // Request a gateway-signed leaf cert; fail closed (502) on any /sign failure.
      let leaf: { cert: string; key: string };
      if (!inject) {
        const cached = authority.cachedLeafFor(normalizedHost, current.egressCaCert);
        if (cached === null) { reject(client, 403); return; }
        leaf = cached;
      } else {
        leaf = await authority.leafFor(normalizedHost, current);
      }
      const secureContext = createSecureContext(leaf);
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n"); if (head.length) client.unshift(head);
      const tls = new TLSSocket(client as Socket, { isServer: true, secureContext, ALPNProtocols: ["http/1.1"] });
      track(tls); tls.once("error", () => tls.destroy()); tunnels.set(tls, { hostname, port }); intercepted.emit("connection", tls);
    } catch { reject(client, 502); }
  });

  await new Promise<void>((resolve, reject) => {
    front.once("error", (error: NodeJS.ErrnoException) => reject(new Error(
      `Sandbox relay port ${relayPort} ${error.code === "EADDRINUSE" ? "is in use" : "could not be bound"}`, { cause: error },
    )));
    front.listen(relayPort, "127.0.0.1", resolve);
  });
  return {
    port: (front.address() as { port: number }).port,
    certificatePem: initial.egressCaCert,
    resetCa() {
      authority.clear();
      interceptedHosts.clear();
      const latest = config();
      activeCaCert = latest.egressCaCert;
    },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => front.close(() => resolve()));
      intercepted.close();
    },
  };
}
