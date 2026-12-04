import { Hono } from "hono";

/** Strictly enforced allowlist of built-in tools permitted inside sandbox containers. */
export const SANDBOX_LOCAL_TOOL_ALLOWLIST = [
  "bash",
  "read",
  "write",
  "edit",
  "glob",
  "grep",
] as const;

const SANDBOX_LOCAL_ALLOWLIST_SET = new Set<string>(SANDBOX_LOCAL_TOOL_ALLOWLIST);
const DEFAULT_LEASE_TTL_MS = 60_000;
const MIN_LEASE_TTL_MS = 1_000;
const DEFAULT_MAX_LEASE_TTL_MS = 300_000;
const DEFAULT_CLAIM_LIMIT = 4;
const MAX_CLAIM_LIMIT = 32;
const DEFAULT_MAX_SESSION_CONCURRENCY = 10;
const MAX_SESSION_CONCURRENCY = 16;

export interface PullToolWorkerClaims {
  workspaceId: string;
  sessionId: string;
  workerId: string;
  doNameKind?: "scoped" | "legacy";
}

export interface PullToolRequestFence {
  requestId: string;
  workspaceId: string;
  sessionId: string;
  attemptId: string;
  ownerId: string;
  generation: number;
  expiresAt: string;
}

export interface PullToolRequestResult {
  status: "succeeded" | "failed";
  content?: unknown;
  isError: boolean;
  outcome?: "dispatched_unknown";
  exhausted?: boolean;
  completedAt: string;
  idempotencyKey: string;
  completedByAttemptId?: string;
  completedByGeneration?: number;
  publishedAt?: string | null;
}

export interface PullToolRequestRecord {
  id: string;
  idempotencyKey: string;
  workspaceId: string;
  sessionId: string;
  sessionThreadId?: string;
  toolUseId: string;
  toolName: string;
  args: unknown;
  concurrency: "parallel_safe" | "resource_serial" | "exclusive";
  resourceKey?: string;
  createdAt: string;
  availableAt?: string;
  state: "queued" | "claimed" | "completed" | "cancelled";
  result: PullToolRequestResult | null;
}

export interface PullToolRequestStorePort {
  poll(input: {
    workerId: string;
    now: string;
    leaseTtlMs: number;
    limit?: number;
    maxSessionConcurrency?: number;
    maxAttempts?: number;
    workspaceId?: string;
    sessionId?: string;
    toolNames?: readonly string[];
  }): Promise<
    | { type: "claimed"; leases: Array<{ request: PullToolRequestRecord; fence: PullToolRequestFence }> }
    | { type: "empty" }
  >;
  renew(input: {
    fence: PullToolRequestFence;
    renewedAt: string;
    leaseTtlMs: number;
  }): Promise<{ type: "renewed"; fence: PullToolRequestFence } | { type: "lost" }>;
  complete(input: {
    fence: PullToolRequestFence;
    result: Omit<
      PullToolRequestResult,
      "idempotencyKey" | "completedByAttemptId" | "completedByGeneration" | "publishedAt"
    >;
  }): Promise<
    | { type: "completed"; request: PullToolRequestRecord }
    | { type: "replayed"; request: PullToolRequestRecord }
    | { type: "lost" }
  >;
  listPublishable(input: {
    workspaceId?: string;
    sessionId?: string;
    limit?: number;
  }): Promise<PullToolRequestRecord[]>;
  markPublished(input: { requestId: string; publishedAt: string }): Promise<boolean>;
}

export interface ToolRequestPullRoutesDependencies {
  authorize(input: {
    token: string;
    sessionId: string;
    method: string;
    path: string;
  }): Promise<PullToolWorkerClaims | null>;
  storeFor(claims: PullToolWorkerClaims): Promise<PullToolRequestStorePort>;
  publishToolResult(
    claims: PullToolWorkerClaims,
    request: PullToolRequestRecord,
  ): Promise<void>;
  onSessionProgress?(
    claims: PullToolWorkerClaims,
    request: PullToolRequestRecord,
  ): Promise<void>;
  now?: () => string;
  defaultLeaseTtlMs?: number;
  maxLeaseTtlMs?: number;
  defaultMaxSessionConcurrency?: number;
}

export type ToolResultBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: Record<string, unknown> }
  | { type: "document"; source: Record<string, unknown>; context?: string | null; title?: string | null }
  | { type: "search_result"; [key: string]: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Normalize an arbitrary completed tool payload into content blocks for `user.tool_result`. */
export function normalizeToolResultBlocks(value: unknown): ToolResultBlock[] {
  if (typeof value === "string") {
    return [{ type: "text", text: value }];
  }
  if (Array.isArray(value)) {
    const blocks: ToolResultBlock[] = [];
    for (const item of value) {
      if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
        blocks.push({ type: "text", text: item.text });
      } else if (
        isRecord(item)
        && (item.type === "image" || item.type === "document")
        && isRecord(item.source)
      ) {
        blocks.push(item as ToolResultBlock);
      } else if (isRecord(item) && item.type === "search_result") {
        blocks.push(item as ToolResultBlock);
      } else {
        blocks.push({ type: "text", text: JSON.stringify(item) ?? "" });
      }
    }
    return blocks.length > 0 ? blocks : [{ type: "text", text: "" }];
  }
  if (isRecord(value) && Array.isArray(value.content)) {
    return normalizeToolResultBlocks(value.content);
  }
  if (value === undefined || value === null) {
    return [{ type: "text", text: "" }];
  }
  return [{ type: "text", text: JSON.stringify(value) ?? String(value) }];
}

function parseBoundedInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  field: string,
): number | { error: string } {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    return { error: `${field} must be an integer between ${min} and ${max}` };
  }
  return value;
}

async function readJsonObject(
  rawText: () => Promise<string>,
  allowEmpty: boolean,
): Promise<{ body: Record<string, unknown> } | { error: string }> {
  let text: string;
  try {
    text = await rawText();
  } catch {
    return { error: "Failed to read request body" };
  }
  if (text.trim().length === 0) {
    return allowEmpty ? { body: {} } : { error: "Request body is required" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { error: "Invalid JSON body" };
  }
  if (!isRecord(parsed)) {
    return { error: "Request body must be a JSON object" };
  }
  return { body: parsed };
}

function parseFence(raw: unknown, claims: PullToolWorkerClaims): PullToolRequestFence | { error: string } {
  if (!isRecord(raw)) {
    return { error: "fence must be an object" };
  }
  if (
    typeof raw.requestId !== "string"
    || raw.requestId.length === 0
    || typeof raw.attemptId !== "string"
    || raw.attemptId.length === 0
    || typeof raw.generation !== "number"
    || !Number.isSafeInteger(raw.generation)
    || raw.generation < 1
    || typeof raw.expiresAt !== "string"
    || !Number.isFinite(Date.parse(raw.expiresAt))
  ) {
    return { error: "Invalid tool request fence" };
  }
  if (raw.workspaceId !== undefined && raw.workspaceId !== claims.workspaceId) {
    return { error: "Fence workspaceId mismatch" };
  }
  if (raw.sessionId !== undefined && raw.sessionId !== claims.sessionId) {
    return { error: "Fence sessionId mismatch" };
  }
  if (raw.ownerId !== undefined && raw.ownerId !== claims.workerId) {
    return { error: "Fence ownerId mismatch" };
  }
  // Bind ownership strictly to the authenticated token claims.
  return {
    requestId: raw.requestId,
    workspaceId: claims.workspaceId,
    sessionId: claims.sessionId,
    attemptId: raw.attemptId,
    ownerId: claims.workerId,
    generation: raw.generation,
    expiresAt: raw.expiresAt,
  };
}

/** Filter requested tool names to the sandbox-local allowlist; never permits host/session tools. */
export function filterSandboxLocalToolNames(requested: readonly unknown[] | undefined): string[] {
  if (requested === undefined) return [...SANDBOX_LOCAL_TOOL_ALLOWLIST];
  const filtered: string[] = [];
  const seen = new Set<string>();
  for (const name of requested) {
    if (typeof name === "string" && SANDBOX_LOCAL_ALLOWLIST_SET.has(name) && !seen.has(name)) {
      seen.add(name);
      filtered.push(name);
    }
  }
  return filtered;
}

/**
 * Shared pull-worker HTTP routes for in-sandbox `sandbox_local` tool workers.
 * Both Cloudflare Workers (`apps/main`) and Node (`control-plane-node`) mount
 * these routes under `/v1/oma/sessions`.
 */
export function buildToolRequestPullRoutes(dependencies: ToolRequestPullRoutesDependencies) {
  const routes = new Hono();
  const now = dependencies.now ?? (() => new Date().toISOString());
  const defaultLeaseTtlMs = dependencies.defaultLeaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
  const maxLeaseTtlMs = dependencies.maxLeaseTtlMs ?? DEFAULT_MAX_LEASE_TTL_MS;
  const defaultMaxConcurrency = dependencies.defaultMaxSessionConcurrency ?? DEFAULT_MAX_SESSION_CONCURRENCY;
  const publishChains = new Map<string, Promise<void>>();

  const withPublishLock = async <T>(
    claims: PullToolWorkerClaims,
    fn: () => Promise<T>,
  ): Promise<T> => {
    const key = `${claims.workspaceId}:${claims.sessionId}`;
    const prev = publishChains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => undefined).then(() => gate);
    publishChains.set(key, tail);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (publishChains.get(key) === tail) {
        publishChains.delete(key);
      }
    }
  };

  const drainPublishable = (store: PullToolRequestStorePort, claims: PullToolWorkerClaims): Promise<number> =>
    withPublishLock(claims, async () => {
      const ready = await store.listPublishable({
        workspaceId: claims.workspaceId,
        sessionId: claims.sessionId,
      });
      let published = 0;
      for (const request of ready) {
        await dependencies.publishToolResult(claims, request);
        await store.markPublished({ requestId: request.id, publishedAt: now() });
        published += 1;
      }
      return published;
    });

  const authorizeRequest = async (
    tokenHeader: string | undefined,
    sessionId: string,
    method: string,
    path: string,
  ): Promise<{ claims: PullToolWorkerClaims } | { status: 401 | 503; error: string }> => {
    const token = /^Bearer (\S+)$/i.exec(tokenHeader ?? "")?.[1] ?? "";
    if (!token) return { status: 401, error: "Tool worker session token required" };
    let claims: PullToolWorkerClaims | null;
    try {
      claims = await dependencies.authorize({ token, sessionId, method, path });
    } catch {
      return { status: 503, error: "Tool request authority unavailable" };
    }
    if (!claims || claims.sessionId !== sessionId) {
      return { status: 401, error: "Valid tool worker session token required" };
    }
    return { claims };
  };

  routes.post("/:sessionId/tool-requests/claim", async (c) => {
    const auth = await authorizeRequest(c.req.header("authorization"), c.req.param("sessionId"), c.req.method, c.req.path);
    if ("error" in auth) return c.json({ error: auth.error }, auth.status);

    const parsed = await readJsonObject(() => c.req.text(), true);
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);

    const { body } = parsed;
    if (body.toolNames !== undefined && (!Array.isArray(body.toolNames) || body.toolNames.some((n) => typeof n !== "string"))) {
      return c.json({ error: "toolNames must be an array of strings" }, 400);
    }
    const limit = parseBoundedInt(body.limit, DEFAULT_CLAIM_LIMIT, 1, MAX_CLAIM_LIMIT, "limit");
    if (typeof limit !== "number") return c.json({ error: limit.error }, 400);

    const leaseTtlMs = parseBoundedInt(body.leaseTtlMs, defaultLeaseTtlMs, MIN_LEASE_TTL_MS, maxLeaseTtlMs, "leaseTtlMs");
    if (typeof leaseTtlMs !== "number") return c.json({ error: leaseTtlMs.error }, 400);

    const maxSessionConcurrency = parseBoundedInt(
      body.maxSessionConcurrency,
      defaultMaxConcurrency,
      1,
      MAX_SESSION_CONCURRENCY,
      "maxSessionConcurrency",
    );
    if (typeof maxSessionConcurrency !== "number") return c.json({ error: maxSessionConcurrency.error }, 400);

    const allowedToolNames = filterSandboxLocalToolNames(body.toolNames as string[] | undefined);
    const store = await dependencies.storeFor(auth.claims);
    const result = await store.poll({
      workerId: auth.claims.workerId,
      now: now(),
      leaseTtlMs,
      limit,
      maxSessionConcurrency,
      workspaceId: auth.claims.workspaceId,
      sessionId: auth.claims.sessionId,
      toolNames: allowedToolNames,
    });
    // Flush any already-completed or reclaimed unknown-outcome results in admission order.
    await drainPublishable(store, auth.claims).catch(() => 0);

    return c.json(result.type === "claimed" ? result : { type: "empty", leases: [] }, 200);
  });

  routes.post("/:sessionId/tool-requests/heartbeat", async (c) => {
    const auth = await authorizeRequest(c.req.header("authorization"), c.req.param("sessionId"), c.req.method, c.req.path);
    if ("error" in auth) return c.json({ error: auth.error }, auth.status);

    const parsed = await readJsonObject(() => c.req.text(), false);
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);

    const fence = parseFence(parsed.body.fence, auth.claims);
    if ("error" in fence) return c.json({ error: fence.error }, 400);

    const leaseTtlMs = parseBoundedInt(parsed.body.leaseTtlMs, defaultLeaseTtlMs, MIN_LEASE_TTL_MS, maxLeaseTtlMs, "leaseTtlMs");
    if (typeof leaseTtlMs !== "number") return c.json({ error: leaseTtlMs.error }, 400);

    const store = await dependencies.storeFor(auth.claims);
    const renewed = await store.renew({ fence, renewedAt: now(), leaseTtlMs });
    if (renewed.type === "lost") return c.json({ type: "lost" }, 409);
    return c.json(renewed, 200);
  });

  routes.post("/:sessionId/tool-requests/complete", async (c) => {
    const auth = await authorizeRequest(c.req.header("authorization"), c.req.param("sessionId"), c.req.method, c.req.path);
    if ("error" in auth) return c.json({ error: auth.error }, auth.status);

    const parsed = await readJsonObject(() => c.req.text(), false);
    if ("error" in parsed) return c.json({ error: parsed.error }, 400);

    const fence = parseFence(parsed.body.fence, auth.claims);
    if ("error" in fence) return c.json({ error: fence.error }, 400);

    const rawResult = parsed.body.result;
    if (!isRecord(rawResult)) {
      return c.json({ error: "result must be an object" }, 400);
    }
    if (rawResult.status !== "succeeded" && rawResult.status !== "failed") {
      return c.json({ error: "result.status must be 'succeeded' or 'failed'" }, 400);
    }
    if (typeof rawResult.isError !== "boolean") {
      return c.json({ error: "result.isError must be a boolean" }, 400);
    }
    if (rawResult.outcome !== undefined && rawResult.outcome !== "dispatched_unknown") {
      return c.json({ error: "Invalid result.outcome" }, 400);
    }
    const completedAt = typeof rawResult.completedAt === "string" && Number.isFinite(Date.parse(rawResult.completedAt))
      ? rawResult.completedAt
      : now();

    const store = await dependencies.storeFor(auth.claims);
    const completed = await store.complete({
      fence,
      result: {
        status: rawResult.status,
        isError: rawResult.isError,
        ...(rawResult.content !== undefined ? { content: rawResult.content } : {}),
        ...(rawResult.outcome === "dispatched_unknown" ? { outcome: "dispatched_unknown" as const } : {}),
        completedAt,
      },
    });
    if (completed.type === "lost") return c.json({ type: "lost" }, 409);

    try {
      await drainPublishable(store, auth.claims);
    } catch {
      return c.json({ error: "Tool result recorded but session event publication failed" }, 503);
    }
    if (dependencies.onSessionProgress) {
      await dependencies.onSessionProgress(auth.claims, completed.request).catch(() => undefined);
    }
    return c.json({ type: completed.type, request: completed.request }, 200);
  });

  return routes;
}
