import type { ManagedEnvironmentWorker } from "@open-managed-agents/managed-runtime-host";
import type { VercelProjectionDrainer } from "../runtime-host.js";
import {
  assertValidPollTimeoutMs,
  headersRecord,
  jsonResponse,
  methodNotAllowed,
  sameBearerSecret,
  type VercelPlaneHandler,
  type VercelWakeupDrainer,
  withTimeout,
} from "./types.js";

export interface VercelEnvironmentHandlerOptions {
  loadEnvironmentWorker?(): Promise<ManagedEnvironmentWorker>;
  loadProjectionDrainer?(): Promise<VercelProjectionDrainer>;
  loadWakeupDrainer?(): Promise<VercelWakeupDrainer>;
  waitUntil(promise: Promise<unknown>): void;
  cronSecret?: string;
  pollTimeoutMs?: number;
  onError?(error: unknown): void;
}

const webhookPath = "/api/openma/environment/webhook";
const pollPath = "/api/openma/environment/poll";

/**
 * Environment Work & Cron Trigger Plane Vercel handler:
 * - `POST /api/openma/environment/webhook`: verified push dispatch via `waitUntil`.
 * - `GET | POST /api/openma/environment/poll`: Cron sweep draining Work -> Wakeups -> Projection.
 */
export function createVercelEnvironmentHandler(
  options: VercelEnvironmentHandlerOptions,
): VercelPlaneHandler {
  const pollTimeoutMs = assertValidPollTimeoutMs(options.pollTimeoutMs);
  let environmentWorker: Promise<ManagedEnvironmentWorker> | undefined;
  let projectionDrainer: Promise<VercelProjectionDrainer> | undefined;
  let wakeupDrainer: Promise<VercelWakeupDrainer> | undefined;
  const loadWorker = () => {
    if (!options.loadEnvironmentWorker) return undefined;
    return environmentWorker ??= options.loadEnvironmentWorker();
  };
  const loadDrainer = () => {
    if (!options.loadProjectionDrainer) return undefined;
    return projectionDrainer ??= options.loadProjectionDrainer();
  };
  const loadWakeups = () => {
    if (!options.loadWakeupDrainer) return undefined;
    return wakeupDrainer ??= options.loadWakeupDrainer();
  };

  async function tryFetch(request: Request): Promise<Response | null> {
    const path = new URL(request.url).pathname;

    if (path === webhookPath) {
      if (request.method !== "POST") return methodNotAllowed("POST");
      const workerPromise = loadWorker();
      if (!workerPromise) {
        return jsonResponse({ error: "environment_worker_unavailable" }, 503);
      }
      let worker: ManagedEnvironmentWorker;
      try {
        worker = await workerPromise;
      } catch (error) {
        options.onError?.(error);
        return jsonResponse({ error: "environment_worker_unavailable" }, 503);
      }
      try {
        const outcome = worker.handleWebhook({
          body: await request.text(),
          headers: headersRecord(request.headers),
          waitUntil: (promise) => options.waitUntil(promise),
        });
        return jsonResponse({ type: outcome.type, event_id: outcome.eventId }, 202);
      } catch (error) {
        options.onError?.(error);
        return jsonResponse({ error: "invalid_environment_webhook" }, 400);
      }
    }

    if (path === pollPath) {
      if (request.method !== "GET" && request.method !== "POST") {
        return methodNotAllowed("GET, POST");
      }
      const cronSecret = options.cronSecret?.trim();
      if (!cronSecret) return jsonResponse({ error: "cron_not_configured" }, 503);
      if (!sameBearerSecret(request.headers.get("authorization"), cronSecret)) {
        return jsonResponse({ error: "unauthorized" }, 401, { "www-authenticate": "Bearer" });
      }
      try {
        const workerPromise = loadWorker();
        const drainerPromise = loadDrainer();
        const wakeupPromise = loadWakeups();
        const [worker, drainer, wakeupsRunner] = await Promise.all([
          workerPromise ?? Promise.resolve(undefined),
          drainerPromise ?? Promise.resolve(undefined),
          wakeupPromise ?? Promise.resolve(undefined),
        ]);
        const { projection, wakeups } = await withTimeout(request.signal, pollTimeoutMs, async (signal) => {
          if (worker) await worker.drain(signal);
          const nextWakeups = wakeupsRunner ? await wakeupsRunner.drainDueWakeups(signal) : undefined;
          const nextProjection = drainer ? await drainer.drainOnce(signal) : undefined;
          return { projection: nextProjection, wakeups: nextWakeups };
        });
        return jsonResponse(
          {
            ok: true,
            ...(projection === undefined
              ? {}
              : { projection: { claimed: projection.claimed, has_more: projection.hasMoreHint } }),
            ...(wakeups === undefined
              ? {}
              : { wakeups: { fired: wakeups.fired, remaining: wakeups.remaining } }),
          },
          200,
        );
      } catch (error) {
        options.onError?.(error);
        return jsonResponse({ error: "environment_poll_failed" }, 503);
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
