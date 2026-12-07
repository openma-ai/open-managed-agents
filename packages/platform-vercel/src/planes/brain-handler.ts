import {
  assertValidPollTimeoutMs,
  jsonResponse,
  methodNotAllowed,
  sameBearerSecret,
  type VercelPlaneHandler,
  withTimeout,
} from "./types.js";

export interface VercelBrainHandlerOptions {
  /** Path handled by this Brain Function (default: `/api/openma/brain/step`). */
  path?: string;
  loadProjectionDrainer(): Promise<{
    drainOnce(
      signal?: AbortSignal,
    ): Promise<{ claimed: number; hasMoreHint: boolean; timedOut?: boolean }>;
  }>;
  waitUntil(promise: Promise<unknown>): void;
  secret?: string;
  pollTimeoutMs?: number;
  onHasMore?(result: { claimed: number; hasMoreHint: boolean; timedOut?: boolean }): Promise<void> | void;
  onError?(error: unknown): void;
}

const defaultBrainPath = "/api/openma/brain/step";

/**
 * Stateless Brain Plane Vercel handler (`/api/openma/brain/step`).
 * Claims bounded ready thread steps via `RuntimeSlotRunner` and hands
 * remaining work to `waitUntil` when `hasMoreHint` or soft-timeout occurs.
 */
export function createVercelBrainHandler(
  options: VercelBrainHandlerOptions,
): VercelPlaneHandler {
  const targetPath = options.path ?? defaultBrainPath;
  const pollTimeoutMs = assertValidPollTimeoutMs(options.pollTimeoutMs);
  let drainerPromise:
    | ReturnType<VercelBrainHandlerOptions["loadProjectionDrainer"]>
    | undefined;
  const loadDrainer = () => drainerPromise ??= options.loadProjectionDrainer();

  async function tryFetch(request: Request): Promise<Response | null> {
    if (new URL(request.url).pathname !== targetPath) return null;
    if (request.method !== "GET" && request.method !== "POST") {
      return methodNotAllowed("GET, POST");
    }
    const secret = options.secret?.trim();
    if (!secret) return jsonResponse({ error: "brain_not_configured" }, 503);
    if (!sameBearerSecret(request.headers.get("authorization"), secret)) {
      return jsonResponse({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });
    }
    try {
      const drainer = await loadDrainer();
      const result = await withTimeout(request.signal, pollTimeoutMs, (signal) =>
        drainer.drainOnce(signal),
      );
      if (result.hasMoreHint && options.onHasMore && !request.signal.aborted) {
        options.waitUntil(
          Promise.resolve()
            .then(() => options.onHasMore!(result))
            .catch((error) => {
              options.onError?.(error);
            }),
        );
      }
      return jsonResponse(
        {
          ok: true,
          claimed: result.claimed,
          has_more: result.hasMoreHint,
          ...(result.timedOut ? { timed_out: true } : {}),
        },
        200,
      );
    } catch (error) {
      options.onError?.(error);
      return jsonResponse({ error: "brain_step_failed" }, 503);
    }
  }

  return {
    tryFetch,
    async fetch(request) {
      return (await tryFetch(request)) ?? jsonResponse({ error: "not_found" }, 404);
    },
  };
}
