import type { VercelProjectionDrainer } from "../runtime-host.js";
import {
  assertValidPollTimeoutMs,
  jsonResponse,
  methodNotAllowed,
  sameBearerSecret,
  type VercelPlaneHandler,
  type VercelToolDrainer,
  withTimeout,
} from "./types.js";

export interface VercelToolHandlerOptions {
  loadProjectionDrainer?(): Promise<VercelProjectionDrainer>;
  loadToolDrainer?(): Promise<VercelToolDrainer>;
  waitUntil(promise: Promise<unknown>): void;
  cronSecret?: string;
  heldToolSecret?: string;
  drainSecret?: string;
  pollTimeoutMs?: number;
  onError?(error: unknown): void;
}

const heldToolCompletePath = "/api/openma/tools/held/complete";
const toolDrainPath = "/api/openma/tools/drain";

/**
 * Stateless Tool Plane Vercel handler covering:
 * - `POST /api/openma/tools/held/complete`: external completion resume for `agent.tool_held`.
 * - `GET | POST /api/openma/tools/drain`: bounded `host_io` tool queue drain.
 */
export function createVercelToolHandler(
  options: VercelToolHandlerOptions,
): VercelPlaneHandler {
  const pollTimeoutMs = assertValidPollTimeoutMs(options.pollTimeoutMs);
  let projectionDrainer: Promise<VercelProjectionDrainer> | undefined;
  let toolDrainer: Promise<VercelToolDrainer> | undefined;
  const loadDrainer = () => {
    if (!options.loadProjectionDrainer) return undefined;
    return projectionDrainer ??= options.loadProjectionDrainer();
  };
  const loadTools = () => {
    if (!options.loadToolDrainer) return undefined;
    return toolDrainer ??= options.loadToolDrainer();
  };

  async function tryFetch(request: Request): Promise<Response | null> {
    const path = new URL(request.url).pathname;

    if (path === heldToolCompletePath) {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const secret = (options.heldToolSecret ?? options.cronSecret)?.trim();
      if (!secret) return jsonResponse({ error: "held_tool_callback_not_configured" }, 503);
      if (!sameBearerSecret(request.headers.get("authorization"), secret)) {
        return jsonResponse({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });
      }
      const drainerPromise = loadDrainer();
      if (!drainerPromise) {
        return jsonResponse({ error: "projection_drainer_unavailable" }, 503);
      }
      let body: Record<string, unknown>;
      try {
        const parsed: unknown = await request.json();
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
          return jsonResponse({ error: "invalid_held_tool_payload" }, 400);
        }
        body = parsed as Record<string, unknown>;
      } catch {
        return jsonResponse({ error: "invalid_held_tool_payload" }, 400);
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
        return jsonResponse({ error: "invalid_held_tool_payload" }, 400);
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
          return jsonResponse({ error: "external_handle_mismatch" }, 409);
        }
        if (result.resumed) {
          options.waitUntil(
            drainer.drainOnce().catch((error) => {
              options.onError?.(error);
            }),
          );
          return jsonResponse({ status: "resumed", applied_seq: result.appliedSeq }, 202);
        }
        return jsonResponse({ status: result.status }, 200);
      } catch (error) {
        options.onError?.(error);
        return jsonResponse({ error: "held_tool_complete_failed" }, 503);
      }
    }

    if (path === toolDrainPath) {
      if (request.method !== "GET" && request.method !== "POST") {
        return methodNotAllowed("GET, POST");
      }
      const secret = (options.drainSecret ?? options.heldToolSecret ?? options.cronSecret)?.trim();
      if (!secret) return jsonResponse({ error: "tool_drain_not_configured" }, 503);
      if (!sameBearerSecret(request.headers.get("authorization"), secret)) {
        return jsonResponse({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });
      }
      const toolsPromise = loadTools();
      if (!toolsPromise) {
        return jsonResponse({ error: "tool_drainer_unavailable" }, 503);
      }
      try {
        const tools = await toolsPromise;
        const outcome = await withTimeout(request.signal, pollTimeoutMs, (signal) =>
          tools.drainTools(signal),
        );
        return jsonResponse(
          {
            ok: true,
            drained: outcome.drained,
            has_more: outcome.hasMoreHint ?? false,
          },
          200,
        );
      } catch (error) {
        options.onError?.(error);
        return jsonResponse({ error: "tool_drain_failed" }, 503);
      }
    }

    return null;
  }

  return {
    tryFetch,
    async fetch(request) {
      return (await tryFetch(request)) ?? jsonResponse({ error: "not_found" }, 404);
    },
  };
}
