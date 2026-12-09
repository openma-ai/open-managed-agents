import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as tcpConnect, isIP, type Socket } from "node:net";
import { Readable } from "node:stream";
import { connect as tlsConnect } from "node:tls";

const MAX_CONNECT_HEADER_BYTES = 16 * 1024;

/** Open a raw TCP tunnel to targetHost:targetPort through an HTTP CONNECT proxy
 *  (e.g. a guest-local vsock forwarder in an air-gapped microVM). */
export async function openProxyConnectTunnel(
  upstreamProxy: string,
  targetHost: string,
  targetPort: number,
): Promise<Socket> {
  const proxy = new URL(upstreamProxy);
  if (proxy.protocol !== "http:" || !proxy.hostname) {
    throw new Error("Upstream proxy must be an http:// URL");
  }
  const proxyPort = Number(proxy.port || 80);
  const authority = `${targetHost.includes(":") ? `[${targetHost}]` : targetHost}:${targetPort}`;

  return new Promise((resolve, reject) => {
    const socket = tcpConnect({ host: proxy.hostname, port: proxyPort });
    let settled = false;
    const chunks: Buffer[] = [];
    let total = 0;

    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      socket.removeAllListeners();
      socket.destroy();
      reject(error);
    };

    socket.once("error", (err) => fail(err));
    socket.once("close", () => fail(new Error("Upstream proxy closed before CONNECT response")));
    socket.once("connect", () => {
      socket.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nConnection: keep-alive\r\n\r\n`);
    });

    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total > MAX_CONNECT_HEADER_BYTES) {
        fail(new Error("Upstream proxy CONNECT response headers exceeded limit"));
        return;
      }
      const buf = Buffer.concat(chunks, total);
      const headerEnd = buf.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;

      const headerText = buf.subarray(0, headerEnd).toString("latin1");
      const statusLine = headerText.split("\r\n", 1)[0] ?? "";
      if (!/^HTTP\/1\.[01]\s+200(?:\s|$)/u.test(statusLine)) {
        fail(new Error(`Upstream proxy CONNECT failed: ${statusLine || "empty response"}`));
        return;
      }

      settled = true;
      socket.removeListener("data", onData);
      socket.removeAllListeners("error");
      socket.removeAllListeners("close");
      const remainder = buf.subarray(headerEnd + 4);
      if (remainder.length > 0) socket.unshift(remainder);
      resolve(socket);
    };

    socket.on("data", onData);
  });
}

/** Explicit direct transport: does not consult HTTP(S)_PROXY or Node env-proxy
 *  settings. When `upstreamProxy` is explicitly provided by the sandbox binding,
 *  tunnels TLS end-to-end through that HTTP CONNECT proxy instead. */
export async function sendDirectHttps(input: Request, ca?: string, upstreamProxy?: string): Promise<Response> {
  const body = ["GET", "HEAD"].includes(input.method) ? null : Buffer.from(await input.arrayBuffer());
  const headers = Object.fromEntries(input.headers);
  delete headers.host; delete headers["content-length"];
  if (body !== null) headers["content-length"] = String(body.length);

  if (upstreamProxy === undefined) {
    return new Promise((resolve, reject) => {
      const request = httpsRequest(input.url, { method: input.method, headers, agent: false, ...(ca === undefined ? {} : { ca }) }, response => {
        const resHeaders = new Headers();
        for (let i = 0; i < response.rawHeaders.length; i += 2) resHeaders.append(response.rawHeaders[i]!, response.rawHeaders[i + 1]!);
        const status = response.statusCode ?? 502;
        const empty = input.method === "HEAD" || [204, 205, 304].includes(status);
        if (empty) response.resume();
        resolve(new Response(empty ? null : Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>, { status, statusText: response.statusMessage, headers: resHeaders }));
      });
      request.once("error", reject); request.end(body);
    });
  }

  const target = new URL(input.url);
  const targetHost = target.hostname.replace(/^\[|\]$/gu, "");
  const targetPort = Number(target.port || 443);
  const tunnel = await openProxyConnectTunnel(upstreamProxy, targetHost, targetPort);

  const tlsSocket = await new Promise<ReturnType<typeof tlsConnect>>((resolve, reject) => {
    const tls = tlsConnect({
      socket: tunnel,
      host: targetHost,
      ...(isIP(targetHost) === 0 ? { servername: targetHost } : {}),
      ...(ca === undefined ? {} : { ca }),
    });
    const onError = (err: Error) => {
      tls.destroy();
      tunnel.destroy();
      reject(err);
    };
    tls.once("error", onError);
    tls.once("secureConnect", () => {
      tls.removeListener("error", onError);
      resolve(tls);
    });
  });

  return new Promise((resolve, reject) => {
    const request = httpRequest({
      hostname: targetHost,
      port: targetPort,
      path: `${target.pathname}${target.search}`,
      method: input.method,
      headers: { ...headers, host: target.host, connection: "close" },
      createConnection: () => tlsSocket,
    }, response => {
      const resHeaders = new Headers();
      for (let i = 0; i < response.rawHeaders.length; i += 2) resHeaders.append(response.rawHeaders[i]!, response.rawHeaders[i + 1]!);
      const status = response.statusCode ?? 502;
      const empty = input.method === "HEAD" || [204, 205, 304].includes(status);
      if (empty) response.resume();
      resolve(new Response(empty ? null : Readable.toWeb(response) as unknown as ReadableStream<Uint8Array>, { status, statusText: response.statusMessage, headers: resHeaders }));
    });
    request.once("error", (err) => {
      tlsSocket.destroy();
      reject(err);
    });
    request.end(body);
  });
}
