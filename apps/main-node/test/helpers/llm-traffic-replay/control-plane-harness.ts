import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serve } from "@hono/node-server";

import { nodeDefaults } from "../../../src/components";
import { loadNodeConfig } from "../../../src/config";
import { createNodeControlPlane, type NodeControlPlane } from "../../../src/control-plane";

export const CMA_BETA_HEADERS = {
  "anthropic-beta": "managed-agents-2026-04-01",
} as const;

export interface ReplayControlPlaneOptions {
  /** Disable authentication (`true` by default; set `false` for auth & tenant isolation tests). */
  authDisabled?: boolean;
  /** Bind a real loopback HTTP server for SDK clients and live SSE streaming (default `true`). */
  listenHttp?: boolean;
  /** Extra environment overrides passed to `loadNodeConfig`. */
  envOverrides?: Record<string, string | undefined>;
}

export interface ReplayControlPlaneHandle {
  readonly cp: NodeControlPlane;
  readonly directory: string;
  readonly sandboxWorkdir: string;
  /** Loopback HTTP URL when `listenHttp` is enabled. */
  readonly baseUrl: string;
  readonly sql: Awaited<ReturnType<typeof nodeDefaults>>["database"]["sql"];
  /** Perform a JSON API request against the control plane. */
  requestJson<T = Record<string, unknown>>(
    path: string,
    options?: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
      apiKey?: string;
      includeBeta?: boolean;
    },
  ): Promise<{ status: number; body: T; rawText: string }>;
  /** Seed a workspace API key directly in SQLite `api_keys` (used when `authDisabled: false`). */
  seedTenantApiKey(tenantId: string, rawApiKey: string, name?: string): Promise<void>;
  /** Register a model card pointing at the loopback replay server. */
  registerModelCard(input: {
    modelId: string;
    model?: string;
    provider: "ant" | "ant-compatible" | "oai" | "oai-compatible";
    baseUrl: string;
    apiKey?: string;
    tenantApiKey?: string;
    isDefault?: boolean;
  }): Promise<{ status: number; body: Record<string, unknown> }>;
  /** List all persisted events for a v1 managed session in ascending order. */
  listSessionEvents(
    sessionId: string,
    apiKey?: string,
  ): Promise<Array<Record<string, unknown>>>;
  /** Wait until a session reaches `session.status_idle` matching an optional predicate. */
  waitForSessionIdle(
    sessionId: string,
    options?: {
      apiKey?: string;
      timeoutMs?: number;
      minIdleCount?: number;
      stopReasonType?: string;
    },
  ): Promise<Array<Record<string, unknown>>>;
  dispose(): Promise<void>;
}

export async function bootReplayControlPlane(
  options: ReplayControlPlaneOptions = {},
): Promise<ReplayControlPlaneHandle> {
  const directory = mkdtempSync(join(tmpdir(), "oma-traffic-replay-"));
  const sandboxWorkdir = join(directory, "sandboxes");
  const authDisabled = options.authDisabled ?? true;

  const config = loadNodeConfig({
    NODE_ENV: "test",
    AUTH_DISABLED: authDisabled ? "1" : "0",
    PLATFORM_ROOT_SECRET: "traffic-replay-test-platform-secret",
    OPENMA_TEST_SANDBOX_PROVIDER: "local-subprocess",
    MEMORY_QUEUE: "disabled",
    DREAM_CURATOR_MODE: "dedup",
    LOG_LEVEL: "silent",
    DATABASE_PATH: join(directory, "oma.db"),
    AUTH_DATABASE_PATH: join(directory, "auth.db"),
    SANDBOX_WORKDIR: sandboxWorkdir,
    MEMORY_BLOB_DIR: join(directory, "memories"),
    FILES_BLOB_DIR: join(directory, "files"),
    SESSION_OUTPUTS_DIR: join(directory, "outputs"),
    ...options.envOverrides,
  });

  const components = await nodeDefaults(config);
  const cp = await createNodeControlPlane(components);
  await cp.start();

  let httpServer: Server | null = null;
  let baseUrl = "http://cp";

  if (options.listenHttp ?? true) {
    const server = serve({
      fetch: cp.fetch,
      hostname: "127.0.0.1",
      port: 0,
    }) as unknown as Server;
    if (!server.listening) {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.once("listening", () => {
          server.off("error", reject);
          resolve();
        });
      });
    }
    const address = server.address();
    if (!address || typeof address === "string") {
      await cp.stop("test-boot-failed");
      throw new Error("Replay control plane HTTP server did not bind to an IPv4 port");
    }
    httpServer = server;
    baseUrl = `http://127.0.0.1:${address.port}`;
  }

  const doFetch = (path: string, init?: RequestInit): Promise<Response> => {
    const url = `${baseUrl}${path.startsWith("/") ? path : `/${path}`}`;
    return httpServer !== null ? globalThis.fetch(url, init) : Promise.resolve(cp.fetch(new Request(url, init)));
  };

  const requestJson = async <T = Record<string, unknown>>(
    path: string,
    reqOptions: {
      method?: string;
      body?: unknown;
      headers?: Record<string, string>;
      apiKey?: string;
      includeBeta?: boolean;
    } = {},
  ): Promise<{ status: number; body: T; rawText: string }> => {
    const headers: Record<string, string> = {
      ...(reqOptions.includeBeta === false ? {} : CMA_BETA_HEADERS),
      ...(reqOptions.body !== undefined ? { "content-type": "application/json" } : {}),
      ...(reqOptions.apiKey !== undefined ? { "x-api-key": reqOptions.apiKey } : {}),
      ...(reqOptions.headers ?? {}),
    };
    const response = await doFetch(path, {
      method: reqOptions.method ?? (reqOptions.body === undefined ? "GET" : "POST"),
      headers,
      ...(reqOptions.body !== undefined ? { body: JSON.stringify(reqOptions.body) } : {}),
    });
    const rawText = await response.text();
    let parsed: unknown = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = rawText;
    }
    return { status: response.status, body: parsed as T, rawText };
  };

  const seedTenantApiKey = async (
    tenantId: string,
    rawApiKey: string,
    name = `${tenantId}-key`,
  ): Promise<void> => {
    const hash = createHash("sha256").update(rawApiKey).digest("hex");
    await components.database.sql
      .prepare(
        "INSERT INTO api_keys (id, tenant_id, name, prefix, hash, credential_type, created_at) VALUES (?, ?, ?, ?, ?, 'workspace', ?)",
      )
      .bind(`key_${tenantId}_${hash.slice(0, 8)}`, tenantId, name, rawApiKey.slice(0, 8), hash, Date.now())
      .run();
  };

  const registerModelCard = async (input: {
    modelId: string;
    model?: string;
    provider: "ant" | "ant-compatible" | "oai" | "oai-compatible";
    baseUrl: string;
    apiKey?: string;
    tenantApiKey?: string;
    isDefault?: boolean;
  }): Promise<{ status: number; body: Record<string, unknown> }> => {
    // Safety invariant: replay tests must NEVER point a model card at a non-loopback URL.
    const parsed = new URL(input.baseUrl);
    if (parsed.hostname !== "127.0.0.1" && parsed.hostname !== "localhost") {
      throw new Error(
        `Refusing non-loopback model card baseUrl in traffic-replay test: ${input.baseUrl}`,
      );
    }
    const res = await requestJson<Record<string, unknown>>("/v1/oma/model_cards", {
      method: "POST",
      ...(input.tenantApiKey !== undefined ? { apiKey: input.tenantApiKey } : {}),
      body: {
        model_id: input.modelId,
        model: input.model ?? input.modelId,
        provider: input.provider,
        api_key: input.apiKey ?? "replay-dummy-provider-key",
        base_url: input.baseUrl,
        is_default: input.isDefault ?? true,
      },
    });
    return { status: res.status, body: res.body };
  };

  const listSessionEvents = async (
    sessionId: string,
    apiKey?: string,
  ): Promise<Array<Record<string, unknown>>> => {
    const res = await requestJson<{ data?: Array<Record<string, unknown>> }>(
      `/v1/sessions/${sessionId}/events?limit=1000&order=asc`,
      { ...(apiKey !== undefined ? { apiKey } : {}) },
    );
    if (res.status !== 200) {
      throw new Error(`GET /v1/sessions/${sessionId}/events failed (${res.status}): ${res.rawText}`);
    }
    return res.body.data ?? [];
  };

  const waitForSessionIdle = async (
    sessionId: string,
    waitOptions: {
      apiKey?: string;
      timeoutMs?: number;
      minIdleCount?: number;
      stopReasonType?: string;
    } = {},
  ): Promise<Array<Record<string, unknown>>> => {
    const timeoutMs = waitOptions.timeoutMs ?? 15_000;
    const minIdleCount = waitOptions.minIdleCount ?? 1;
    const deadline = Date.now() + timeoutMs;
    let events: Array<Record<string, unknown>> = [];

    while (Date.now() < deadline) {
      events = await listSessionEvents(sessionId, waitOptions.apiKey);
      const idles = events.filter((event) => event.type === "session.status_idle");
      if (idles.length >= minIdleCount) {
        const lastIdle = idles[idles.length - 1] as { stop_reason?: { type?: string } };
        if (
          waitOptions.stopReasonType === undefined ||
          lastIdle.stop_reason?.type === waitOptions.stopReasonType
        ) {
          return events;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 40));
    }

    throw new Error(
      `Timed out after ${timeoutMs}ms waiting for session ${sessionId} idle (minIdleCount=${minIdleCount}, stopReason=${waitOptions.stopReasonType ?? "any"}). Events:\n${JSON.stringify(events, null, 2)}`,
    );
  };

  let disposed = false;
  return {
    cp,
    directory,
    sandboxWorkdir,
    baseUrl,
    sql: components.database.sql,
    requestJson,
    seedTenantApiKey,
    registerModelCard,
    listSessionEvents,
    waitForSessionIdle,
    async dispose() {
      if (disposed) return;
      disposed = true;
      try {
        if (httpServer !== null) {
          httpServer.closeAllConnections?.();
          await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
          httpServer = null;
        }
      } finally {
        try {
          await cp.stop("test");
        } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      }
    },
  };
}

export interface ParsedSseMessage {
  event: string | null;
  data: unknown;
  rawData: string;
}

/**
 * Consume a live SSE stream until `stopWhen(messages)` returns true or the
 * signal aborts. Designed for deterministic end-to-end streaming assertions.
 */
export async function collectSseStream(
  url: string,
  options: {
    headers?: Record<string, string>;
    stopWhen: (events: readonly ParsedSseMessage[]) => boolean;
    timeoutMs?: number;
    onConnected?: () => Promise<void> | void;
  },
): Promise<ParsedSseMessage[]> {
  const controller = new AbortController();
  const timeout = setTimeout(
    () => controller.abort(new Error(`SSE stream timed out after ${options.timeoutMs ?? 15_000}ms`)),
    options.timeoutMs ?? 15_000,
  );
  const messages: ParsedSseMessage[] = [];

  try {
    const response = await globalThis.fetch(url, {
      headers: {
        accept: "text/event-stream",
        ...CMA_BETA_HEADERS,
        ...(options.headers ?? {}),
      },
      signal: controller.signal,
    });
    if (!response.ok || !response.body) {
      throw new Error(`SSE stream open failed (${response.status}): ${await response.text()}`);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    if (options.onConnected) {
      await options.onConnected();
    }

    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (;;) {
        const boundary = /\r?\n\r?\n/u.exec(buffer);
        if (!boundary) break;
        const block = buffer.slice(0, boundary.index);
        buffer = buffer.slice(boundary.index + boundary[0].length);
        let eventName: string | null = null;
        const dataLines: string[] = [];
        for (const line of block.split(/\r?\n/u)) {
          if (line.startsWith("event:")) eventName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        }
        if (eventName === null && dataLines.length === 0) continue;
        const rawData = dataLines.join("\n");
        let parsed: unknown = rawData;
        try {
          parsed = JSON.parse(rawData);
        } catch {
          parsed = rawData;
        }
        messages.push({ event: eventName, data: parsed, rawData });
        if (options.stopWhen(messages)) {
          controller.abort();
          await reader.cancel().catch(() => undefined);
          return messages;
        }
      }
    }
    return messages;
  } catch (error) {
    if (options.stopWhen(messages)) return messages;
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}
