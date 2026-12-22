import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Socket } from "node:net";

import { redactHeaders, redactString, redactValue } from "./redactor";
import {
  CASSETTE_SCHEMA_VERSION,
  parseCassette,
  type CassetteCategory,
  type CassetteProtocol,
  type CassetteResponse,
  type CassetteSseEvent,
  type CassetteTurn,
  type LlmTrafficCassette,
} from "./schema";
import { DEFAULT_CASSETTE_DIR, saveCassette } from "./store";

export const RECORD_LLM_TRAFFIC_ENV = "OMA_RECORD_LLM_TRAFFIC" as const;

export function isLlmRecordingEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return env[RECORD_LLM_TRAFFIC_ENV] === "1";
}

export interface LlmRecorderOptions {
  caseId: string;
  category: CassetteCategory;
  description: string;
  protocol: CassetteProtocol;
  /** Upstream real provider base URL, e.g. `https://api.anthropic.com` or `https://api.openai.com`. */
  upstreamBaseUrl: string;
  /** Directory where `save()` writes `<caseId>.cassette.json`. */
  cassetteDir?: string;
  /** Provenance label saved in cassette metadata (default `"live-certification-recording"`). */
  source?: string;
  tags?: string[];
  notes?: string;
  /** Additional raw secrets to guarantee redaction of (API keys, proxy tokens, session secrets). */
  extraSecrets?: readonly string[];
  /** Include non-streaming model-card probes in the recorded cassette (default `false`). */
  recordProbes?: boolean;
  /** Optional custom upstream fetch implementation (defaults to `globalThis.fetch`). */
  upstreamFetch?: typeof globalThis.fetch;
}

export interface LlmRecordingProxy {
  readonly baseUrl: string;
  readonly openAIBaseUrl: string;
  readonly port: number;
  readonly recordedTurnCount: number;
  buildCassette(): LlmTrafficCassette;
  save(): string;
  close(): Promise<void>;
}

export interface LlmRecordingFetchHandle {
  readonly fetch: typeof globalThis.fetch;
  readonly recordedTurnCount: number;
  buildCassette(): LlmTrafficCassette;
  save(): string;
}

interface TimestampedChunk {
  text: string;
  atMs: number;
}

/**
 * Parse raw SSE chunks into structured `CassetteSseEvent[]` while preserving
 * relative inter-frame timing (`delayMs`) and any incomplete trailing frame.
 */
export function parseSseChunks(
  chunks: readonly TimestampedChunk[],
  startedAtMs: number,
): { events: CassetteSseEvent[]; rawSuffix?: string } {
  const events: CassetteSseEvent[] = [];
  let buffer = "";
  let lastFrameAtMs = startedAtMs;

  const parseFrameBlock = (block: string, frameAtMs: number): CassetteSseEvent | null => {
    let eventName: string | undefined;
    let id: string | undefined;
    let retry: number | undefined;
    const dataLines: string[] = [];

    for (const rawLine of block.split(/\r?\n/u)) {
      if (rawLine === "" || rawLine.startsWith(":")) continue;
      const colon = rawLine.indexOf(":");
      const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
      let value = colon === -1 ? "" : rawLine.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      if (field === "event" && value.length > 0) eventName = value;
      else if (field === "id" && value.length > 0) id = value;
      else if (field === "retry") {
        const parsed = Number.parseInt(value, 10);
        if (Number.isInteger(parsed) && parsed >= 0) retry = parsed;
      } else if (field === "data") {
        dataLines.push(value);
      }
    }

    if (eventName === undefined && dataLines.length === 0) return null;
    const joinedData = dataLines.join("\n");
    let data: unknown = joinedData;
    try {
      data = JSON.parse(joinedData);
    } catch {
      data = joinedData;
    }

    const delayMs = Math.max(0, Math.min(60_000, Math.round(frameAtMs - lastFrameAtMs)));
    lastFrameAtMs = frameAtMs;
    return {
      ...(eventName !== undefined ? { event: eventName } : {}),
      data,
      ...(id !== undefined ? { id } : {}),
      ...(retry !== undefined ? { retry } : {}),
      delayMs,
    };
  };

  for (const chunk of chunks) {
    buffer += chunk.text;
    for (;;) {
      const match = /\r?\n\r?\n/u.exec(buffer);
      if (!match) break;
      const block = buffer.slice(0, match.index);
      buffer = buffer.slice(match.index + match[0].length);
      const parsed = parseFrameBlock(block, chunk.atMs);
      if (parsed) events.push(parsed);
    }
  }

  const trimmedRemainder = buffer.trim();
  return {
    events,
    ...(trimmedRemainder.length > 0 ? { rawSuffix: buffer } : {}),
  };
}

function isModelCardProbePayload(
  protocol: CassetteProtocol,
  pathname: string,
  parsedBody: Record<string, unknown> | null,
): boolean {
  if (!parsedBody || parsedBody.stream === true) return false;
  if (protocol === "anthropic" && pathname.endsWith("/messages")) {
    return parsedBody.max_tokens === 1;
  }
  if (protocol === "openai" && pathname.endsWith("/responses")) {
    return parsedBody.max_output_tokens === 1;
  }
  return false;
}

function extractMessageCount(parsedBody: Record<string, unknown> | null): number | undefined {
  if (!parsedBody) return undefined;
  if (Array.isArray(parsedBody.messages) && parsedBody.messages.length > 0) {
    return parsedBody.messages.length;
  }
  if (Array.isArray(parsedBody.input) && parsedBody.input.length > 0) {
    return parsedBody.input.length;
  }
  if (typeof parsedBody.input === "string" && parsedBody.input.length > 0) {
    return 1;
  }
  return undefined;
}

function extractToolNames(parsedBody: Record<string, unknown> | null): string[] | undefined {
  if (!parsedBody || !Array.isArray(parsedBody.tools)) return undefined;
  const names: string[] = [];
  for (const item of parsedBody.tools) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (typeof record.name === "string") names.push(record.name);
    else if (
      record.function &&
      typeof record.function === "object" &&
      typeof (record.function as Record<string, unknown>).name === "string"
    ) {
      names.push((record.function as Record<string, unknown>).name as string);
    }
  }
  return names.length > 0 ? names : undefined;
}

function buildRecordedTurn(input: {
  turnNumber: number;
  method: string;
  pathname: string;
  requestHeaders: Record<string, string>;
  parsedRequestBody: Record<string, unknown> | null;
  responseStatus: number;
  responseHeaders: Record<string, string>;
  responseBodyType: "sse" | "json" | "text";
  sseChunks?: readonly TimestampedChunk[];
  rawTextBody?: string;
  startedAtMs: number;
  extraSecrets: readonly string[];
}): CassetteTurn {
  const scrubbedReqHeaders = redactHeaders(input.requestHeaders, {
    extraSecrets: input.extraSecrets,
    dropVolatileHeaders: true,
  });
  const scrubbedResHeaders = redactHeaders(input.responseHeaders, {
    extraSecrets: input.extraSecrets,
    dropVolatileHeaders: true,
  });

  const model =
    typeof input.parsedRequestBody?.model === "string"
      ? input.parsedRequestBody.model
      : undefined;
  const stream =
    typeof input.parsedRequestBody?.stream === "boolean"
      ? input.parsedRequestBody.stream
      : undefined;
  const minMessages = extractMessageCount(input.parsedRequestBody);
  const expectToolNames = extractToolNames(input.parsedRequestBody);

  let response: CassetteResponse;
  if (input.responseBodyType === "sse") {
    const parsed = parseSseChunks(input.sseChunks ?? [], input.startedAtMs);
    if (parsed.events.length > 0) {
      response = {
        status: input.responseStatus,
        headers: scrubbedResHeaders,
        bodyType: "sse",
        events: parsed.events.map((ev) => ({
          ...ev,
          data: redactValue(ev.data, input.extraSecrets),
        })),
        ...(parsed.rawSuffix !== undefined
          ? { rawSuffix: redactString(parsed.rawSuffix, input.extraSecrets) }
          : {}),
      };
    } else {
      response = {
        status: input.responseStatus,
        headers: scrubbedResHeaders,
        bodyType: "text",
        body: redactString(
          (input.sseChunks ?? []).map((chunk) => chunk.text).join(""),
          input.extraSecrets,
        ),
      };
    }
  } else if (input.responseBodyType === "json") {
    let parsedBody: unknown = input.rawTextBody ?? "";
    try {
      parsedBody = JSON.parse(input.rawTextBody ?? "null");
    } catch {
      return {
        turn: input.turnNumber,
        description: `Recorded turn ${input.turnNumber} (${input.method} ${input.pathname} -> ${input.responseStatus})`,
        request: {
          method: normalizeMethod(input.method),
          path: input.pathname,
          ...(model !== undefined ? { model } : {}),
          ...(stream !== undefined ? { stream } : {}),
          ...(minMessages !== undefined ? { minMessages } : {}),
          ...(expectToolNames !== undefined ? { expectToolNames } : {}),
          recordedHeaders: scrubbedReqHeaders,
        },
        response: {
          status: input.responseStatus,
          headers: scrubbedResHeaders,
          bodyType: "text",
          body: redactString(input.rawTextBody ?? "", input.extraSecrets),
        },
      };
    }
    response = {
      status: input.responseStatus,
      headers: scrubbedResHeaders,
      bodyType: "json",
      body: redactValue(parsedBody, input.extraSecrets),
    };
  } else {
    response = {
      status: input.responseStatus,
      headers: scrubbedResHeaders,
      bodyType: "text",
      body: redactString(input.rawTextBody ?? "", input.extraSecrets),
    };
  }

  return {
    turn: input.turnNumber,
    description: `Recorded turn ${input.turnNumber} (${input.method} ${input.pathname} -> ${input.responseStatus})`,
    request: {
      method: normalizeMethod(input.method),
      path: input.pathname,
      ...(model !== undefined ? { model } : {}),
      ...(stream !== undefined ? { stream } : {}),
      ...(minMessages !== undefined ? { minMessages } : {}),
      ...(expectToolNames !== undefined ? { expectToolNames } : {}),
      recordedHeaders: scrubbedReqHeaders,
    },
    response,
  };
}

function normalizeMethod(method: string): "GET" | "POST" | "PUT" | "PATCH" | "DELETE" {
  const upper = method.toUpperCase();
  if (upper === "GET" || upper === "POST" || upper === "PUT" || upper === "PATCH" || upper === "DELETE") {
    return upper;
  }
  return "POST";
}

function resolveUpstreamUrl(upstreamBaseUrl: string, incomingUrl: string): URL {
  const incoming = new URL(incomingUrl, "http://127.0.0.1");
  const base = new URL(upstreamBaseUrl);
  const basePath = base.pathname.replace(/\/+$/u, "");
  let targetPath = incoming.pathname;
  // Avoid duplicating `/v1/v1/...` when upstreamBaseUrl already ends with `/v1`
  if (basePath.length > 0 && targetPath.startsWith(`${basePath}/`)) {
    targetPath = targetPath.slice(basePath.length);
  }
  const combinedPath = `${basePath}${targetPath.startsWith("/") ? targetPath : `/${targetPath}`}`;
  const out = new URL(base.origin);
  out.pathname = combinedPath;
  out.search = incoming.search;
  return out;
}

async function readNodeRequestBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * Start a loopback recording proxy (`127.0.0.1:0`) that forwards real provider
 * HTTP calls to `upstreamBaseUrl`, streams SSE responses through transparently,
 * captures every request/response exchange with frame timing, and strictly
 * redacts all credentials before saving a versioned cassette JSON file.
 */
export async function startLlmRecordingProxy(
  options: LlmRecorderOptions,
): Promise<LlmRecordingProxy> {
  const upstreamFetch = options.upstreamFetch ?? globalThis.fetch;
  const extraSecrets = [...(options.extraSecrets ?? [])];
  const turns: CassetteTurn[] = [];
  let recordedModel = "unknown";
  const sockets = new Set<Socket>();

  const server: Server = createServer(async (request, response) => {
    const startedAtMs = Date.now();
    try {
      const bodyBuffer = await readNodeRequestBody(request);
      const rawBody = bodyBuffer.toString("utf8");
      let parsedRequestBody: Record<string, unknown> | null = null;
      if (rawBody.trim().length > 0) {
        try {
          const parsed = JSON.parse(rawBody);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            parsedRequestBody = parsed as Record<string, unknown>;
          }
        } catch {
          parsedRequestBody = null;
        }
      }

      const incomingHeaders: Record<string, string> = {};
      const forwardHeaders = new Headers();
      for (const [key, rawValue] of Object.entries(request.headers)) {
        if (rawValue === undefined) continue;
        const value = Array.isArray(rawValue) ? rawValue.join(", ") : rawValue;
        incomingHeaders[key.toLowerCase()] = value;
        const lower = key.toLowerCase();
        if (lower === "host" || lower === "content-length" || lower === "connection") continue;
        forwardHeaders.set(key, value);
        // Capture any presented credential value to scrub it from bodies/headers too.
        if (lower === "x-api-key" || lower === "authorization" || lower === "cookie") {
          const stripped = value.replace(/^Bearer\s+/iu, "").trim();
          if (stripped.length >= 6) extraSecrets.push(stripped);
        }
      }

      const upstreamUrl = resolveUpstreamUrl(options.upstreamBaseUrl, request.url ?? "/");
      const upstreamRes = await upstreamFetch(upstreamUrl, {
        method: request.method ?? "POST",
        headers: forwardHeaders,
        ...(bodyBuffer.length > 0 && request.method !== "GET" && request.method !== "HEAD"
          ? { body: new Uint8Array(bodyBuffer) }
          : {}),
      });

      const responseHeadersObj: Record<string, string> = {};
      upstreamRes.headers.forEach((value, key) => {
        responseHeadersObj[key.toLowerCase()] = value;
      });
      const forwardResHeaders: Record<string, string> = {};
      for (const [key, value] of Object.entries(responseHeadersObj)) {
        if (key === "transfer-encoding" || key === "content-encoding" || key === "content-length") {
          continue;
        }
        forwardResHeaders[key] = value;
      }

      const contentType = responseHeadersObj["content-type"] ?? "";
      const isSse = contentType.toLowerCase().includes("text/event-stream");
      const isJson = contentType.toLowerCase().includes("application/json");
      const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
      const shouldRecord =
        options.recordProbes === true ||
        !isModelCardProbePayload(options.protocol, pathname, parsedRequestBody);

      if (shouldRecord && typeof parsedRequestBody?.model === "string") {
        recordedModel = parsedRequestBody.model;
      }

      response.writeHead(upstreamRes.status, forwardResHeaders);

      if (isSse && upstreamRes.body) {
        response.flushHeaders();
        const decoder = new TextDecoder();
        const sseChunks: TimestampedChunk[] = [];
        const reader = upstreamRes.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            const nowMs = Date.now();
            const text = decoder.decode(value, { stream: true });
            sseChunks.push({ text, atMs: nowMs });
            if (!response.destroyed) response.write(value);
          }
        }
        const trailing = decoder.decode();
        if (trailing.length > 0) {
          sseChunks.push({ text: trailing, atMs: Date.now() });
        }
        if (!response.destroyed) response.end();

        if (shouldRecord) {
          turns.push(
            buildRecordedTurn({
              turnNumber: turns.length + 1,
              method: request.method ?? "POST",
              pathname,
              requestHeaders: incomingHeaders,
              parsedRequestBody,
              responseStatus: upstreamRes.status,
              responseHeaders: responseHeadersObj,
              responseBodyType: "sse",
              sseChunks,
              startedAtMs,
              extraSecrets,
            }),
          );
        }
        return;
      }

      const textBody = await upstreamRes.text();
      if (!response.destroyed) response.end(textBody);

      if (shouldRecord) {
        turns.push(
          buildRecordedTurn({
            turnNumber: turns.length + 1,
            method: request.method ?? "POST",
            pathname,
            requestHeaders: incomingHeaders,
            parsedRequestBody,
            responseStatus: upstreamRes.status,
            responseHeaders: responseHeadersObj,
            responseBodyType: isJson ? "json" : "text",
            rawTextBody: textBody,
            startedAtMs,
            extraSecrets,
          }),
        );
      }
    } catch (error) {
      if (!response.destroyed) {
        if (!response.headersSent) {
          response.writeHead(502, { "content-type": "application/json" });
        }
        response.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "recorder_proxy_error",
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        );
      }
    }
  });

  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });

  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Recording proxy did not bind to an IPv4 port");
  }
  const port = address.port;
  const baseUrl = `http://127.0.0.1:${port}`;

  const buildCassette = (): LlmTrafficCassette =>
    parseCassette(
      {
        schemaVersion: CASSETTE_SCHEMA_VERSION,
        caseId: options.caseId,
        category: options.category,
        description: options.description,
        protocol: options.protocol,
        metadata: {
          recordedModel,
          recordedAt: new Date().toISOString(),
          source: options.source ?? "live-certification-recording",
          redacted: true,
          tags: options.tags ?? [options.protocol, options.category],
          ...(options.notes ? { notes: options.notes } : {}),
        },
        turns,
      },
      options.caseId,
    );

  return {
    baseUrl,
    openAIBaseUrl: `${baseUrl}/v1`,
    port,
    get recordedTurnCount() {
      return turns.length;
    },
    buildCassette,
    save() {
      return saveCassette(buildCassette(), {
        directory: options.cassetteDir ?? DEFAULT_CASSETTE_DIR,
        extraSecrets,
      });
    },
    async close() {
      server.closeAllConnections?.();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
      if (!server.listening) return;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

/**
 * In-process recording fetch wrapper that forwards requests to `upstreamFetch`,
 * captures request/response exchanges (including SSE streaming chunks), and
 * writes a redacted, validated cassette via `save()`.
 */
export function createRecordingFetch(
  options: Omit<LlmRecorderOptions, "upstreamBaseUrl"> & {
    upstreamFetch?: typeof globalThis.fetch;
  },
): LlmRecordingFetchHandle {
  const upstreamFetch = options.upstreamFetch ?? globalThis.fetch;
  const extraSecrets = [...(options.extraSecrets ?? [])];
  const turns: CassetteTurn[] = [];
  let recordedModel = "unknown";

  const recordingFetch: typeof globalThis.fetch = async (input, init) => {
    const startedAtMs = Date.now();
    const request = input instanceof Request ? input : new Request(input, init);
    const rawBody =
      request.method === "GET" || request.method === "HEAD"
        ? ""
        : await request.clone().text();
    let parsedRequestBody: Record<string, unknown> | null = null;
    if (rawBody.trim().length > 0) {
      try {
        const parsed = JSON.parse(rawBody);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          parsedRequestBody = parsed as Record<string, unknown>;
        }
      } catch {
        parsedRequestBody = null;
      }
    }

    const reqHeaders: Record<string, string> = {};
    request.headers.forEach((value, key) => {
      const lower = key.toLowerCase();
      reqHeaders[lower] = value;
      if (lower === "x-api-key" || lower === "authorization" || lower === "cookie") {
        const stripped = value.replace(/^Bearer\s+/iu, "").trim();
        if (stripped.length >= 6) extraSecrets.push(stripped);
      }
    });

    const response = await upstreamFetch(input, init);
    const pathname = new URL(request.url).pathname;
    const shouldRecord =
      options.recordProbes === true ||
      !isModelCardProbePayload(options.protocol, pathname, parsedRequestBody);
    if (!shouldRecord) return response;

    if (typeof parsedRequestBody?.model === "string") {
      recordedModel = parsedRequestBody.model;
    }

    const resHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      resHeaders[key.toLowerCase()] = value;
    });
    const contentType = resHeaders["content-type"] ?? "";
    const isSse = contentType.toLowerCase().includes("text/event-stream");
    const isJson = contentType.toLowerCase().includes("application/json");

    if (isSse && response.body) {
      const [clientBranch, captureBranch] = response.body.tee();
      const captureDone = (async () => {
        const decoder = new TextDecoder();
        const chunks: TimestampedChunk[] = [];
        const reader = captureBranch.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            chunks.push({ text: decoder.decode(value, { stream: true }), atMs: Date.now() });
          }
        }
        const trailing = decoder.decode();
        if (trailing.length > 0) chunks.push({ text: trailing, atMs: Date.now() });
        turns.push(
          buildRecordedTurn({
            turnNumber: turns.length + 1,
            method: request.method,
            pathname,
            requestHeaders: reqHeaders,
            parsedRequestBody,
            responseStatus: response.status,
            responseHeaders: resHeaders,
            responseBodyType: "sse",
            sseChunks: chunks,
            startedAtMs,
            extraSecrets,
          }),
        );
      })();
      void captureDone;
      // Wrap clientBranch so reading to completion awaits capture registration.
      const reader = clientBranch.getReader();
      const passthrough = new ReadableStream<Uint8Array>({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            await captureDone;
            controller.close();
            return;
          }
          controller.enqueue(value);
        },
        async cancel(reason) {
          await reader.cancel(reason);
          await captureDone.catch(() => undefined);
        },
      });
      return new Response(passthrough, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    const cloned = response.clone();
    const rawTextBody = await cloned.text();
    turns.push(
      buildRecordedTurn({
        turnNumber: turns.length + 1,
        method: request.method,
        pathname,
        requestHeaders: reqHeaders,
        parsedRequestBody,
        responseStatus: response.status,
        responseHeaders: resHeaders,
        responseBodyType: isJson ? "json" : "text",
        rawTextBody,
        startedAtMs,
        extraSecrets,
      }),
    );
    return response;
  };

  const buildCassette = (): LlmTrafficCassette =>
    parseCassette(
      {
        schemaVersion: CASSETTE_SCHEMA_VERSION,
        caseId: options.caseId,
        category: options.category,
        description: options.description,
        protocol: options.protocol,
        metadata: {
          recordedModel,
          recordedAt: new Date().toISOString(),
          source: options.source ?? "live-certification-recording",
          redacted: true,
          tags: options.tags ?? [options.protocol, options.category],
          ...(options.notes ? { notes: options.notes } : {}),
        },
        turns,
      },
      options.caseId,
    );

  return {
    fetch: recordingFetch,
    get recordedTurnCount() {
      return turns.length;
    },
    buildCassette,
    save() {
      return saveCassette(buildCassette(), {
        directory: options.cassetteDir ?? DEFAULT_CASSETTE_DIR,
        extraSecrets,
      });
    },
  };
}

export interface RefreshCassetteEnv {
  OMA_RECORD_LLM_TRAFFIC?: string;
  ANTHROPIC_BASE_URL?: string;
  ANTHROPIC_API_KEY?: string;
  OPENAI_BASE_URL?: string;
  OPENAI_API_KEY?: string;
  [key: string]: string | undefined;
}

/**
 * Resolve upstream base URL and provider API key when recording live traffic
 * under `OMA_RECORD_LLM_TRAFFIC=1`. Fails closed if the corresponding provider
 * key is absent so accidental invocations never hit real providers half-configured.
 */
export function resolveLiveRecordingTarget(
  protocol: CassetteProtocol,
  env: RefreshCassetteEnv = process.env,
): { upstreamBaseUrl: string; providerApiKey: string } {
  if (!isLlmRecordingEnabled(env)) {
    throw new Error(
      `Live LLM recording is disabled. Set ${RECORD_LLM_TRAFFIC_ENV}=1 explicitly to capture fresh cassettes.`,
    );
  }
  if (protocol === "anthropic") {
    const apiKey = env.ANTHROPIC_API_KEY?.trim();
    if (!apiKey) {
      throw new Error(
        `ANTHROPIC_API_KEY is required when ${RECORD_LLM_TRAFFIC_ENV}=1 for Anthropic cassettes.`,
      );
    }
    return {
      upstreamBaseUrl: (env.ANTHROPIC_BASE_URL?.trim() || "https://api.anthropic.com").replace(/\/+$/u, ""),
      providerApiKey: apiKey,
    };
  }
  const apiKey = env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error(
      `OPENAI_API_KEY is required when ${RECORD_LLM_TRAFFIC_ENV}=1 for OpenAI cassettes.`,
    );
  }
  return {
    upstreamBaseUrl: (env.OPENAI_BASE_URL?.trim() || "https://api.openai.com").replace(/\/+$/u, ""),
    providerApiKey: apiKey,
  };
}

