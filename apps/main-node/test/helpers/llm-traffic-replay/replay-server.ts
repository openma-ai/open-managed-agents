import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { Socket } from "node:net";

import { redactHeaders, redactValue } from "./redactor";
import {
  parseCassette,
  type CassetteProtocol,
  type CassetteResponse,
  type CassetteSseEvent,
  type CassetteTurn,
  type LlmTrafficCassette,
} from "./schema";

export type ReplayTimingMode = "recorded" | "capped" | "instant";

export interface LlmReplayOptions {
  /**
   * How recorded `delayMs` / `initialDelayMs` timings are applied:
   * - `"capped"` (default): respects frame delays up to `maxDelayMs` (default 15ms)
   * - `"recorded"`: waits full recorded delays
   * - `"instant"`: emits frames with 0ms delay
   */
  timingMode?: ReplayTimingMode;
  /** Cap per-frame delay when `timingMode === "capped"` (default 15ms). */
  maxDelayMs?: number;
  /**
   * Automatically answer model-card capability probes (`max_tokens: 1` or
   * `max_output_tokens: 1` without `stream: true`) with HTTP 200 without
   * consuming cassette turns (default `true`).
   */
  allowModelCardProbe?: boolean;
}

export interface CapturedReplayRequest {
  /** 1-based turn number if matched against a cassette turn, or `null` for probes/overflow. */
  turn: number | null;
  isProbe: boolean;
  method: string;
  path: string;
  query: string;
  headers: Record<string, string>;
  rawBody: string;
  parsedBody: Record<string, unknown> | null;
  receivedAt: string;
}

export class ReplayAssertionError extends Error {
  constructor(
    message: string,
    readonly caseId: string,
    readonly turn: number | null,
    readonly mismatches: readonly string[],
  ) {
    super(message);
    this.name = "ReplayAssertionError";
  }
}

export interface LlmReplayController {
  readonly cassette: LlmTrafficCassette;
  readonly requests: readonly CapturedReplayRequest[];
  readonly errors: readonly ReplayAssertionError[];
  readonly probeCount: number;
  readonly consumedTurns: number;
  /** Throws if any request mismatch occurred or if cassette turns remain unconsumed. */
  assertAllTurnsConsumed(): void;
  /** Throws if any request mismatch occurred so far (without requiring exhaustion). */
  assertNoErrors(): void;
}

export interface LlmReplayServer extends LlmReplayController {
  /** Base URL without trailing slash (e.g. `http://127.0.0.1:54321`). */
  readonly baseUrl: string;
  /** OpenAI-style versioned base URL (`${baseUrl}/v1`). */
  readonly openAIBaseUrl: string;
  readonly port: number;
  close(): Promise<void>;
}

export interface LlmReplayFetchHandle extends LlmReplayController {
  readonly fetch: typeof globalThis.fetch;
}

function resolveDelayMs(
  recordedMs: number | undefined,
  options: LlmReplayOptions,
): number {
  if (!recordedMs || recordedMs <= 0) return 0;
  const mode = options.timingMode ?? "capped";
  if (mode === "instant") return 0;
  if (mode === "recorded") return recordedMs;
  const cap = options.maxDelayMs ?? 15;
  return Math.min(recordedMs, cap);
}

function abortableSleep(ms: number, signal?: AbortSignal): Promise<boolean> {
  if (ms <= 0) return Promise.resolve(!(signal?.aborted ?? false));
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export function formatSseEvent(event: CassetteSseEvent): string {
  const lines: string[] = [];
  if (event.id !== undefined) lines.push(`id: ${event.id}`);
  if (event.retry !== undefined) lines.push(`retry: ${event.retry}`);
  if (event.event !== undefined) lines.push(`event: ${event.event}`);
  const payload =
    typeof event.data === "string" ? event.data : JSON.stringify(event.data);
  for (const line of payload.split("\n")) {
    lines.push(`data: ${line}`);
  }
  return `${lines.join("\n")}\n\n`;
}

function isModelCardProbe(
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

function probeAckBody(
  protocol: CassetteProtocol,
  parsedBody: Record<string, unknown> | null,
): Record<string, unknown> {
  const model = typeof parsedBody?.model === "string" ? parsedBody.model : "probe-model";
  if (protocol === "openai") {
    return {
      id: "resp_replay_probe",
      object: "response",
      status: "completed",
      model,
      output: [
        {
          id: "msg_replay_probe",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: "" }],
        },
      ],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    };
  }
  return {
    id: "msg_replay_probe",
    type: "message",
    role: "assistant",
    model,
    content: [{ type: "text", text: "" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 1, output_tokens: 1 },
  };
}

function extractMessageCount(parsedBody: Record<string, unknown> | null): number {
  if (!parsedBody) return 0;
  if (Array.isArray(parsedBody.messages)) return parsedBody.messages.length;
  if (Array.isArray(parsedBody.input)) return parsedBody.input.length;
  if (typeof parsedBody.input === "string" && parsedBody.input.length > 0) return 1;
  return 0;
}

function extractToolNames(parsedBody: Record<string, unknown> | null): string[] {
  if (!parsedBody || !Array.isArray(parsedBody.tools)) return [];
  const names: string[] = [];
  for (const rawTool of parsedBody.tools) {
    if (!rawTool || typeof rawTool !== "object") continue;
    const tool = rawTool as Record<string, unknown>;
    if (typeof tool.name === "string") {
      names.push(tool.name);
    } else if (
      tool.function &&
      typeof tool.function === "object" &&
      typeof (tool.function as Record<string, unknown>).name === "string"
    ) {
      names.push((tool.function as Record<string, unknown>).name as string);
    }
  }
  return names;
}

function extractToolResultText(parsedBody: Record<string, unknown> | null): string {
  if (!parsedBody) return "";
  const fragments: string[] = [];

  if (Array.isArray(parsedBody.messages)) {
    for (const msg of parsedBody.messages) {
      if (!msg || typeof msg !== "object") continue;
      const record = msg as Record<string, unknown>;
      if (record.role === "tool") {
        fragments.push(JSON.stringify(record.content ?? ""));
      }
      if (Array.isArray(record.content)) {
        for (const block of record.content) {
          if (
            block &&
            typeof block === "object" &&
            (block as Record<string, unknown>).type === "tool_result"
          ) {
            fragments.push(JSON.stringify(block));
          }
        }
      }
    }
  }

  if (Array.isArray(parsedBody.input)) {
    for (const item of parsedBody.input) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      if (
        record.type === "function_call_output" ||
        record.type === "custom_tool_call_output"
      ) {
        fragments.push(JSON.stringify(record));
      }
    }
  }

  return fragments.join("\n");
}

function normalizeHeaderMap(
  headers: Headers | Record<string, string | string[] | undefined>,
): Map<string, string> {
  const map = new Map<string, string>();
  if (headers instanceof Headers) {
    headers.forEach((value, key) => map.set(key.toLowerCase(), value));
  } else {
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      map.set(key.toLowerCase(), Array.isArray(value) ? value.join(", ") : value);
    }
  }
  return map;
}

function checkTurnAssertions(
  cassette: LlmTrafficCassette,
  turn: CassetteTurn,
  incoming: {
    method: string;
    path: string;
    headers: Map<string, string>;
    rawBody: string;
    parsedBody: Record<string, unknown> | null;
  },
): ReplayAssertionError | null {
  const mismatches: string[] = [];
  const matcher = turn.request;

  if (incoming.method.toUpperCase() !== matcher.method.toUpperCase()) {
    mismatches.push(`method: expected ${matcher.method}, got ${incoming.method}`);
  }
  if (incoming.path !== matcher.path) {
    mismatches.push(`path: expected ${matcher.path}, got ${incoming.path}`);
  }
  if (matcher.model !== undefined) {
    const actualModel = incoming.parsedBody?.model;
    if (actualModel !== matcher.model) {
      mismatches.push(
        `model: expected ${JSON.stringify(matcher.model)}, got ${JSON.stringify(actualModel)}`,
      );
    }
  }
  if (matcher.stream !== undefined) {
    const actualStream = Boolean(incoming.parsedBody?.stream);
    if (actualStream !== matcher.stream) {
      mismatches.push(`stream: expected ${matcher.stream}, got ${actualStream}`);
    }
  }
  for (const requiredHeader of matcher.requiredHeaders ?? []) {
    const value = incoming.headers.get(requiredHeader.toLowerCase());
    if (!value || value.trim().length === 0) {
      mismatches.push(`required header "${requiredHeader}" missing or empty`);
    }
  }
  for (const [headerName, expectedValue] of Object.entries(matcher.expectHeaders ?? {})) {
    const actualValue = incoming.headers.get(headerName.toLowerCase());
    if (actualValue !== expectedValue) {
      mismatches.push(
        `header "${headerName}": expected ${JSON.stringify(expectedValue)}, got ${JSON.stringify(actualValue)}`,
      );
    }
  }
  if (matcher.minMessages !== undefined) {
    const actualCount = extractMessageCount(incoming.parsedBody);
    if (actualCount < matcher.minMessages) {
      mismatches.push(
        `messages: expected at least ${matcher.minMessages}, got ${actualCount}`,
      );
    }
  }
  for (const needle of matcher.expectBodyContains ?? []) {
    if (!incoming.rawBody.includes(needle)) {
      mismatches.push(`body: missing expected substring ${JSON.stringify(needle)}`);
    }
  }
  for (const forbidden of matcher.forbidBodyContains ?? []) {
    if (incoming.rawBody.includes(forbidden)) {
      mismatches.push(`body: contained forbidden substring ${JSON.stringify(forbidden)}`);
    }
  }
  if (matcher.expectToolResultContains && matcher.expectToolResultContains.length > 0) {
    const toolResultText = extractToolResultText(incoming.parsedBody);
    for (const needle of matcher.expectToolResultContains) {
      if (!toolResultText.includes(needle)) {
        mismatches.push(
          `tool_result: missing expected substring ${JSON.stringify(needle)} (tool results: ${toolResultText.slice(0, 300)})`,
        );
      }
    }
  }
  if (matcher.expectToolNames && matcher.expectToolNames.length > 0) {
    const actualTools = extractToolNames(incoming.parsedBody);
    const actualSet = new Set(actualTools);
    for (const expectedTool of matcher.expectToolNames) {
      if (!actualSet.has(expectedTool)) {
        mismatches.push(
          `tools: expected tool ${JSON.stringify(expectedTool)} not declared (actual: [${actualTools.join(", ")}])`,
        );
      }
    }
  }

  if (mismatches.length === 0) return null;

  const preview = incoming.rawBody.slice(0, 500);
  const message = [
    `LLM traffic replay mismatch for cassette "${cassette.caseId}" turn #${turn.turn} (${turn.description}):`,
    ...mismatches.map((line) => `  - ${line}`),
    `  actual request: ${incoming.method} ${incoming.path} model=${JSON.stringify(incoming.parsedBody?.model)} bodyPreview=${JSON.stringify(preview)}`,
  ].join("\n");
  return new ReplayAssertionError(message, cassette.caseId, turn.turn, mismatches);
}

class ReplayEngine implements LlmReplayController {
  readonly cassette: LlmTrafficCassette;
  readonly #options: LlmReplayOptions;
  readonly #requests: CapturedReplayRequest[] = [];
  readonly #errors: ReplayAssertionError[] = [];
  #cursor = 0;
  #probeCount = 0;

  constructor(rawCassette: LlmTrafficCassette, options: LlmReplayOptions = {}) {
    this.cassette = parseCassette(rawCassette, rawCassette.caseId);
    this.#options = options;
  }

  get requests(): readonly CapturedReplayRequest[] {
    return this.#requests;
  }

  get errors(): readonly ReplayAssertionError[] {
    return this.#errors;
  }

  get probeCount(): number {
    return this.#probeCount;
  }

  get consumedTurns(): number {
    return this.#cursor;
  }

  assertNoErrors(): void {
    if (this.#errors.length > 0) {
      throw this.#errors[0]!;
    }
  }

  assertAllTurnsConsumed(): void {
    this.assertNoErrors();
    if (this.#cursor !== this.cassette.turns.length) {
      const remaining = this.cassette.turns
        .slice(this.#cursor)
        .map((t) => `#${t.turn} (${t.description})`)
        .join(", ");
      throw new ReplayAssertionError(
        `Cassette "${this.cassette.caseId}" did not consume all recorded turns: consumed ${this.#cursor}/${this.cassette.turns.length}. Unconsumed: ${remaining}`,
        this.cassette.caseId,
        this.#cursor + 1,
        [`unconsumed turns: ${remaining}`],
      );
    }
  }

  matchIncoming(incoming: {
    method: string;
    url: string;
    headers: Headers | Record<string, string | string[] | undefined>;
    rawBody: string;
  }):
    | { kind: "probe"; body: Record<string, unknown> }
    | { kind: "turn"; turn: CassetteTurn }
    | { kind: "error"; error: ReplayAssertionError; code: "replay_exhausted_error" | "replay_assertion_error" } {
    const parsedUrl = new URL(incoming.url, "http://127.0.0.1");
    const pathname = parsedUrl.pathname;
    let parsedBody: Record<string, unknown> | null = null;
    if (incoming.rawBody.trim().length > 0) {
      try {
        const value = JSON.parse(incoming.rawBody);
        if (value !== null && typeof value === "object" && !Array.isArray(value)) {
          parsedBody = value as Record<string, unknown>;
        }
      } catch {
        parsedBody = null;
      }
    }

    const normalizedHeaders = normalizeHeaderMap(incoming.headers);
    const redactedHeaders = redactHeaders(incoming.headers);
    const allowProbe = this.#options.allowModelCardProbe ?? true;

    if (allowProbe && isModelCardProbe(this.cassette.protocol, pathname, parsedBody)) {
      this.#probeCount += 1;
      this.#requests.push({
        turn: null,
        isProbe: true,
        method: incoming.method,
        path: pathname,
        query: parsedUrl.search,
        headers: redactedHeaders,
        rawBody: incoming.rawBody,
        parsedBody: parsedBody ? redactValue(parsedBody) : null,
        receivedAt: new Date().toISOString(),
      });
      return { kind: "probe", body: probeAckBody(this.cassette.protocol, parsedBody) };
    }

    if (this.#cursor >= this.cassette.turns.length) {
      const error = new ReplayAssertionError(
        `Cassette "${this.cassette.caseId}" exhausted: received unexpected request #${this.#cursor + 1} (${incoming.method} ${pathname}) after consuming all ${this.cassette.turns.length} recorded turn(s).`,
        this.cassette.caseId,
        null,
        [`unexpected request ${incoming.method} ${pathname}`],
      );
      this.#errors.push(error);
      this.#requests.push({
        turn: null,
        isProbe: false,
        method: incoming.method,
        path: pathname,
        query: parsedUrl.search,
        headers: redactedHeaders,
        rawBody: incoming.rawBody,
        parsedBody: parsedBody ? redactValue(parsedBody) : null,
        receivedAt: new Date().toISOString(),
      });
      return { kind: "error", error, code: "replay_exhausted_error" };
    }

    const turn = this.cassette.turns[this.#cursor]!;
    this.#cursor += 1;
    this.#requests.push({
      turn: turn.turn,
      isProbe: false,
      method: incoming.method,
      path: pathname,
      query: parsedUrl.search,
      headers: redactedHeaders,
      rawBody: incoming.rawBody,
      parsedBody: parsedBody ? redactValue(parsedBody) : null,
      receivedAt: new Date().toISOString(),
    });

    const mismatch = checkTurnAssertions(this.cassette, turn, {
      method: incoming.method,
      path: pathname,
      headers: normalizedHeaders,
      rawBody: incoming.rawBody,
      parsedBody,
    });
    if (mismatch) {
      this.#errors.push(mismatch);
      return { kind: "error", error: mismatch, code: "replay_assertion_error" };
    }

    return { kind: "turn", turn };
  }
}

async function readIncomingBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

async function writeReplayHttpResponse(
  response: ServerResponse,
  turnResponse: CassetteResponse,
  options: LlmReplayOptions,
  signal: AbortSignal,
): Promise<void> {
  const initialDelay = resolveDelayMs(turnResponse.initialDelayMs, options);
  if (initialDelay > 0) {
    const ok = await abortableSleep(initialDelay, signal);
    if (!ok || response.destroyed) return;
  }

  if (turnResponse.bodyType === "hang") {
    const ok = await abortableSleep(turnResponse.hangMs, signal);
    if (!ok || response.destroyed) return;
    response.writeHead(turnResponse.afterHangStatus, {
      "content-type": "application/json",
      ...turnResponse.headers,
    });
    response.end(
      JSON.stringify({
        error: {
          type: "timeout_error",
          message: `Simulated upstream hang completed after ${turnResponse.hangMs}ms`,
        },
      }),
    );
    return;
  }

  if (turnResponse.bodyType === "json") {
    response.writeHead(turnResponse.status, {
      "content-type": "application/json",
      ...turnResponse.headers,
    });
    response.end(JSON.stringify(turnResponse.body));
    return;
  }

  if (turnResponse.bodyType === "text") {
    response.writeHead(turnResponse.status, {
      "content-type": "text/plain; charset=utf-8",
      ...turnResponse.headers,
    });
    response.end(turnResponse.body);
    return;
  }

  // SSE streaming response
  response.writeHead(turnResponse.status, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache",
    connection: "keep-alive",
    ...turnResponse.headers,
  });
  response.flushHeaders();

  for (const event of turnResponse.events) {
    const delay = resolveDelayMs(event.delayMs, options);
    if (delay > 0) {
      const ok = await abortableSleep(delay, signal);
      if (!ok || response.destroyed) return;
    }
    if (signal.aborted || response.destroyed) return;
    response.write(formatSseEvent(event));
  }

  if (turnResponse.rawSuffix !== undefined && !signal.aborted && !response.destroyed) {
    response.write(turnResponse.rawSuffix);
  }

  if (turnResponse.destroySocketAfterBody) {
    response.socket?.destroy();
    return;
  }

  if (!response.destroyed) {
    response.end();
  }
}

/**
 * Start a loopback HTTP replay server (`127.0.0.1:0`) backed by a strictly
 * validated cassette. Real provider HTTP clients (`ANTHROPIC_BASE_URL`,
 * model card `base_url`, OpenAI `baseURL`) talk to this server directly over
 * HTTP/1.1 + SSE without bypassing any SDK, auth header builder, or stream parser.
 */
export async function startLlmReplayServer(
  cassette: LlmTrafficCassette,
  options: LlmReplayOptions = {},
): Promise<LlmReplayServer> {
  const engine = new ReplayEngine(cassette, options);
  const sockets = new Set<Socket>();
  const activeAborts = new Set<AbortController>();

  const server: Server = createServer(async (request, response) => {
    const abortController = new AbortController();
    activeAborts.add(abortController);
    const cleanup = () => {
      activeAborts.delete(abortController);
      if (!abortController.signal.aborted) abortController.abort();
    };
    request.once("aborted", cleanup);
    response.once("close", cleanup);

    try {
      const rawBody = await readIncomingBody(request);
      if (abortController.signal.aborted || response.destroyed) return;

      const decision = engine.matchIncoming({
        method: request.method ?? "GET",
        url: request.url ?? "/",
        headers: request.headers,
        rawBody,
      });

      if (decision.kind === "probe") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(decision.body));
        return;
      }

      if (decision.kind === "error") {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            type: "error",
            error: {
              type: decision.code,
              message: decision.error.message,
            },
          }),
        );
        return;
      }

      await writeReplayHttpResponse(
        response,
        decision.turn.response,
        options,
        abortController.signal,
      );
    } catch (error) {
      if (!response.destroyed) {
        if (!response.headersSent) {
          response.writeHead(500, { "content-type": "application/json" });
        }
        response.end(
          JSON.stringify({
            type: "error",
            error: {
              type: "replay_internal_error",
              message: error instanceof Error ? error.message : String(error),
            },
          }),
        );
      }
    } finally {
      activeAborts.delete(abortController);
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
    throw new Error("Replay server did not bind to an IPv4 port");
  }
  const port = address.port;
  const baseUrl = `http://127.0.0.1:${port}`;

  return {
    get cassette() {
      return engine.cassette;
    },
    get requests() {
      return engine.requests;
    },
    get errors() {
      return engine.errors;
    },
    get probeCount() {
      return engine.probeCount;
    },
    get consumedTurns() {
      return engine.consumedTurns;
    },
    assertAllTurnsConsumed: () => engine.assertAllTurnsConsumed(),
    assertNoErrors: () => engine.assertNoErrors(),
    baseUrl,
    openAIBaseUrl: `${baseUrl}/v1`,
    port,
    async close() {
      for (const controller of activeAborts) {
        controller.abort();
      }
      activeAborts.clear();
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

export interface LlmReplayFetchOptions extends LlmReplayOptions {
  /**
   * Optional allowlist of origins (e.g. `["https://api.anthropic.com"]`) that
   * this interceptor handles. Requests to any other origin fail closed with a
   * clear error so live upstream LLM traffic can never accidentally escape.
   */
  allowedOrigins?: readonly string[];
}

/**
 * Create a drop-in `fetch` interceptor backed by the exact same replay engine
 * as `startLlmReplayServer`. Useful when injecting a custom `fetch` directly
 * into provider SDK clients (`@anthropic-ai/sdk`, `openai`, `@earendil-works/pi-ai`)
 * without opening a listening socket.
 */
export function createLlmReplayFetch(
  cassette: LlmTrafficCassette,
  options: LlmReplayFetchOptions = {},
): LlmReplayFetchHandle {
  const engine = new ReplayEngine(cassette, options);
  const allowedOrigins = options.allowedOrigins?.map((origin) => new URL(origin).origin);

  const replayFetch: typeof globalThis.fetch = async (input, init) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    if (allowedOrigins && !allowedOrigins.includes(url.origin)) {
      throw new Error(
        `LLM traffic replay fail-closed: refused unexpected outbound request to ${url.origin}${url.pathname} (allowed: ${allowedOrigins.join(", ")})`,
      );
    }

    const signal = init?.signal ?? request.signal;
    const rawBody =
      request.method === "GET" || request.method === "HEAD"
        ? ""
        : await request.clone().text();

    const decision = engine.matchIncoming({
      method: request.method,
      url: request.url,
      headers: request.headers,
      rawBody,
    });

    if (decision.kind === "probe") {
      return new Response(JSON.stringify(decision.body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }

    if (decision.kind === "error") {
      return new Response(
        JSON.stringify({
          type: "error",
          error: { type: decision.code, message: decision.error.message },
        }),
        { status: 500, headers: { "content-type": "application/json" } },
      );
    }

    const turnResponse = decision.turn.response;
    const initialDelay = resolveDelayMs(turnResponse.initialDelayMs, options);
    if (initialDelay > 0) {
      const ok = await abortableSleep(initialDelay, signal);
      if (!ok) throw createAbortError(signal);
    }

    if (turnResponse.bodyType === "hang") {
      const ok = await abortableSleep(turnResponse.hangMs, signal);
      if (!ok) throw createAbortError(signal);
      return new Response(
        JSON.stringify({
          error: {
            type: "timeout_error",
            message: `Simulated upstream hang completed after ${turnResponse.hangMs}ms`,
          },
        }),
        {
          status: turnResponse.afterHangStatus,
          headers: { "content-type": "application/json", ...turnResponse.headers },
        },
      );
    }

    if (turnResponse.bodyType === "json") {
      return new Response(JSON.stringify(turnResponse.body), {
        status: turnResponse.status,
        headers: { "content-type": "application/json", ...turnResponse.headers },
      });
    }

    if (turnResponse.bodyType === "text") {
      return new Response(turnResponse.body, {
        status: turnResponse.status,
        headers: { "content-type": "text/plain; charset=utf-8", ...turnResponse.headers },
      });
    }

    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        try {
          for (const event of turnResponse.events) {
            const delay = resolveDelayMs(event.delayMs, options);
            if (delay > 0) {
              const ok = await abortableSleep(delay, signal);
              if (!ok) {
                controller.error(createAbortError(signal));
                return;
              }
            }
            if (signal?.aborted) {
              controller.error(createAbortError(signal));
              return;
            }
            controller.enqueue(encoder.encode(formatSseEvent(event)));
          }
          if (turnResponse.rawSuffix !== undefined) {
            controller.enqueue(encoder.encode(turnResponse.rawSuffix));
          }
          if (turnResponse.destroySocketAfterBody) {
            controller.error(new Error("Simulated abrupt mid-stream socket close"));
            return;
          }
          controller.close();
        } catch (error) {
          controller.error(error);
        }
      },
    });

    return new Response(stream, {
      status: turnResponse.status,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        ...turnResponse.headers,
      },
    });
  };

  return {
    get cassette() {
      return engine.cassette;
    },
    get requests() {
      return engine.requests;
    },
    get errors() {
      return engine.errors;
    },
    get probeCount() {
      return engine.probeCount;
    },
    get consumedTurns() {
      return engine.consumedTurns;
    },
    assertAllTurnsConsumed: () => engine.assertAllTurnsConsumed(),
    assertNoErrors: () => engine.assertNoErrors(),
    fetch: replayFetch,
  };
}

function createAbortError(signal?: AbortSignal): Error {
  if (signal?.reason instanceof Error) return signal.reason;
  const error = new Error("The operation was aborted");
  error.name = "AbortError";
  return error;
}
