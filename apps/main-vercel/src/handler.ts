import type { ManagedEnvironmentWorker } from "@open-managed-agents/managed-runtime-host";
import { timingSafeEqual } from "node:crypto";
import type { VercelProjectionDrainer } from "./projection-runner.js";

export interface WebFetchApplication {
  fetch(request: Request): Response | Promise<Response>;
}

export interface VercelControlPlaneHandlerOptions {
  loadApi(): Promise<WebFetchApplication>;
  loadEnvironmentWorker(): Promise<ManagedEnvironmentWorker>;
  /** Optional ADR 0018 serverless projection drainer (for bounded drain + held-tool resume). */
  loadProjectionDrainer?(): Promise<VercelProjectionDrainer>;
  waitUntil(promise: Promise<unknown>): void;
  cronSecret?: string;
  /** Optional dedicated Bearer secret for held-tool completion callbacks (defaults to `cronSecret`). */
  heldToolSecret?: string;
  pollTimeoutMs?: number;
  onError?(error: unknown): void;
}

export interface VercelControlPlaneHandler extends WebFetchApplication {}

const webhookPath = "/api/openma/environment/webhook";
const pollPath = "/api/openma/environment/poll";
const heldToolCompletePath = "/api/openma/tools/held/complete";

function json(body: unknown, status: number, headers?: Record<string, string>): Response {
  return Response.json(body, {
    status,
    headers: {
      "cache-control": "no-store",
      ...headers,
    },
  });
}

function methodNotAllowed(method: string): Response {
  return json({ error: "method_not_allowed" }, 405, { allow: method });
}

function sameSecret(actual: string | null, expected: string): boolean {
  const prefix = "Bearer ";
  if (actual === null || !actual.startsWith(prefix)) return false;
  const actualBytes = Buffer.from(actual.slice(prefix.length));
  const expectedBytes = Buffer.from(expected);
  return actualBytes.length === expectedBytes.length
    && timingSafeEqual(actualBytes, expectedBytes);
}

function headersRecord(headers: Headers): Record<string, string> {
  return Object.fromEntries(headers.entries());
}

async function withTimeout<T>(
  requestSignal: AbortSignal,
  timeoutMs: number,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const abortFromRequest = () => controller.abort(requestSignal.reason);
  if (requestSignal.aborted) abortFromRequest();
  else requestSignal.addEventListener("abort", abortFromRequest, { once: true });
  const timeout = setTimeout(() => {
    controller.abort(new DOMException("Vercel poll deadline reached", "TimeoutError"));
  }, timeoutMs);
  try {
    return await operation(controller.signal);
  } finally {
    clearTimeout(timeout);
    requestSignal.removeEventListener("abort", abortFromRequest);
  }
}

/**
 * Thin Vercel request boundary. Session APIs—including mid-turn ACP steer—are
 * delegated byte-for-byte to the canonical control plane. Only the signed
 * Environment webhook and authenticated bounded fallback poll are intercepted.
 */
export function createVercelControlPlaneHandler(
  options: VercelControlPlaneHandlerOptions,
): VercelControlPlaneHandler {
  const pollTimeoutMs = options.pollTimeoutMs ?? 20_000;
  if (!Number.isSafeInteger(pollTimeoutMs) || pollTimeoutMs <= 0) {
    throw new RangeError("pollTimeoutMs must be a positive integer");
  }
  let api: Promise<WebFetchApplication> | undefined;
  let environmentWorker: Promise<ManagedEnvironmentWorker> | undefined;
  let projectionDrainer: Promise<VercelProjectionDrainer> | undefined;
  const loadApi = () => api ??= options.loadApi();
  const loadWorker = () => environmentWorker ??= options.loadEnvironmentWorker();
  const loadDrainer = () => {
    if (!options.loadProjectionDrainer) return undefined;
    return projectionDrainer ??= options.loadProjectionDrainer();
  };

  return {
    async fetch(request) {
      const path = new URL(request.url).pathname;
      if (path === webhookPath) {
        if (request.method !== "POST") return methodNotAllowed("POST");
        let worker: ManagedEnvironmentWorker;
        try {
          worker = await loadWorker();
        } catch (error) {
          options.onError?.(error);
          return json({ error: "environment_worker_unavailable" }, 503);
        }
        try {
          const outcome = worker.handleWebhook({
            body: await request.text(),
            headers: headersRecord(request.headers),
            waitUntil: (promise) => options.waitUntil(promise),
          });
          return json({ type: outcome.type, event_id: outcome.eventId }, 202);
        } catch (error) {
          options.onError?.(error);
          return json({ error: "invalid_environment_webhook" }, 400);
        }
      }

      if (path === pollPath) {
        if (request.method !== "GET" && request.method !== "POST") {
          return methodNotAllowed("GET, POST");
        }
        const cronSecret = options.cronSecret?.trim();
        if (!cronSecret) return json({ error: "cron_not_configured" }, 503);
        if (!sameSecret(request.headers.get("authorization"), cronSecret)) {
          return json({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });
        }
        try {
          const worker = await loadWorker();
          const drainerPromise = loadDrainer();
          const drainer = drainerPromise ? await drainerPromise : undefined;
          const projection = await withTimeout(request.signal, pollTimeoutMs, async (signal) => {
            await worker.drain(signal);
            return drainer ? drainer.drainOnce(signal) : undefined;
          });
          return json(
            projection === undefined
              ? { ok: true }
              : { ok: true, projection: { claimed: projection.claimed, has_more: projection.hasMoreHint } },
            200,
          );
        } catch (error) {
          options.onError?.(error);
          return json({ error: "environment_poll_failed" }, 503);
        }
      }

      if (path === heldToolCompletePath) {
        if (request.method !== "POST") return methodNotAllowed("POST");
        const secret = (options.heldToolSecret ?? options.cronSecret)?.trim();
        if (!secret) return json({ error: "held_tool_callback_not_configured" }, 503);
        if (!sameSecret(request.headers.get("authorization"), secret)) {
          return json({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });
        }
        const drainerPromise = loadDrainer();
        if (!drainerPromise) {
          return json({ error: "projection_drainer_unavailable" }, 503);
        }
        let body: Record<string, unknown>;
        try {
          const parsed: unknown = await request.json();
          if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
            return json({ error: "invalid_held_tool_payload" }, 400);
          }
          body = parsed as Record<string, unknown>;
        } catch {
          return json({ error: "invalid_held_tool_payload" }, 400);
        }
        const workspaceId = typeof body.workspace_id === "string" && body.workspace_id.length > 0
          ? body.workspace_id
          : null;
        const sessionId = typeof body.session_id === "string" && body.session_id.length > 0
          ? body.session_id
          : null;
        const toolUseId = typeof body.tool_use_id === "string" && body.tool_use_id.length > 0
          ? body.tool_use_id
          : null;
        if (!workspaceId || !sessionId || !toolUseId) {
          return json({ error: "invalid_held_tool_payload" }, 400);
        }
        try {
          const drainer = await drainerPromise;
          const result = await drainer.completeHeldTool({
            workspaceId,
            sessionId,
            ...(typeof body.thread_id === "string" && body.thread_id.length > 0 ? { threadId: body.thread_id } : {}),
            toolUseId,
            ...(typeof body.external_handle === "string" && body.external_handle.length > 0
              ? { externalHandle: body.external_handle }
              : {}),
            content: body.content ?? "",
            ...(typeof body.is_error === "boolean" ? { isError: body.is_error } : {}),
            ...(typeof body.next_seq === "number" && Number.isSafeInteger(body.next_seq) && body.next_seq > 0
              ? { nextSeq: body.next_seq }
              : {}),
          });
          if (result.status === "handle_mismatch") {
            return json({ error: "external_handle_mismatch" }, 409);
          }
          if (result.resumed) {
            options.waitUntil(
              drainer.drainOnce().catch((error) => {
                options.onError?.(error);
              }),
            );
            return json({ status: "resumed", applied_seq: result.appliedSeq }, 202);
          }
          return json({ status: result.status }, 200);
        } catch (error) {
          options.onError?.(error);
          return json({ error: "held_tool_complete_failed" }, 503);
        }
      }

      return (await loadApi()).fetch(request);
    },
  };
}
