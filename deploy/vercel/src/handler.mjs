/**
 * Open Managed Agents v2 — Vercel API Ingress Plane (`--role=api`, `api/openma.mjs`).
 *
 * Thin Ring 3 platform shell backed by the unified Hono HTTP Server Port
 * (`deploy/shared/kernel-app.mjs`), PostgreSQL `KernelStoragePort` (`pg-storage-port.mjs`),
 * Ring 3 `WakeupPort` (`wakeup-port.mjs`), and Ring 1 `openma_wasm.wasm`.
 */

import {
  registerDefaultWasmDispatcher,
  resolveBlobPort,
  resolveClaimCheckThreshold,
} from "./blob-port.mjs";
import {
  controllerHttpPort,
  drainStatelessControllerSteps,
  executeStatelessControllerStep,
  handleControllerRequest,
  tickReadyThreads,
} from "./controller.mjs";
import { createKernelApp, errorResp, jsonResp } from "./kernel-app.mjs";
import { ensureSchema, getPool } from "./pg-cas.mjs";
import { createPgStoragePort } from "./pg-storage-port.mjs";
import {
  createHttpRpcWakeupPort,
  createInProcessWakeupPort,
  createNoopWakeupPort,
} from "./wakeup-port.mjs";
import { dispatchWasm, getWasmStats } from "./wasm-bridge.mjs";

registerDefaultWasmDispatcher(dispatchWasm);

export { drainStatelessControllerSteps, executeStatelessControllerStep, handleControllerRequest };

function resolveWakeupPort(url, pool, options) {
  if (options.wakeupPort) {
    return options.wakeupPort;
  }
  const env = options.env || process.env;
  const waitUntil = options.waitUntil || null;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const explicitMode = (env.OPENMA_WAKEUP_MODE || "").trim().toLowerCase();
  const explicitControllerUrl = env.OPENMA_CONTROLLER_URL?.trim();

  if (explicitMode === "noop" || explicitMode === "polling") {
    return createNoopWakeupPort();
  }
  if (explicitMode === "http-rpc" || explicitMode === "rpc" || explicitControllerUrl) {
    const controllerUrl = explicitControllerUrl || `${url.origin}/api/controller`;
    const internalSecret = (env.OPENMA_INTERNAL_SECRET || env.CRON_SECRET)?.trim();
    const apiKey = env.OPENMA_API_KEY || "oma_dev_local";
    const authHeaders = internalSecret
      ? { "x-openma-internal-secret": internalSecret }
      : { "x-api-key": apiKey };
    return createHttpRpcWakeupPort({
      controllerUrl,
      httpPort: controllerHttpPort,
      authHeaders,
      waitUntil,
      fetchImpl,
    });
  }
  return createInProcessWakeupPort({
    runStep: (target) => drainStatelessControllerSteps(pool, target, { env, fetchImpl }),
    waitUntil,
  });
}

export async function handleRequest(request, options = {}) {
  const env = options.env || process.env;
  const resolvedDb = options.pool
    ? { pool: options.pool, envKey: "injected_pool" }
    : getPool(env);
  let storagePort = null;

  const ensureDbReady = async () => {
    if (!resolvedDb.pool) {
      return errorResp(
        503,
        "database_not_configured",
        "No PostgreSQL connection string configured (expected OPENMA_DB_URL, POSTGRES_URL, or DATABASE_URL)",
      );
    }
    await ensureSchema(resolvedDb.pool);
    if (!storagePort) {
      storagePort = createPgStoragePort(resolvedDb.pool);
    }
    return null;
  };

  const app = createKernelApp({
    runtimeName: "openma-vercel-serverless",
    subjectId: "vercel-operator",
    compactOwnerPrefix: "vercel_compact",
    env,
    dispatchWasm,
    getWasmStats,
    healthAliases: ["/api/openma"],
    blobMissingMessage:
      "Set OPENMA_S3_BUCKET + OPENMA_S3_ENDPOINT + credentials or BLOB_READ_WRITE_TOKEN to enable cold offloading",
    getBenchMeta: () => ({ vercel_region: env.VERCEL_REGION || "local" }),
    getBlobPort: () => resolveBlobPort(env, options),
    getClaimCheckThreshold: () => resolveClaimCheckThreshold(env, options.claimCheckThresholdBytes),
    ensureReady: ensureDbReady,
    getStorage: () => storagePort,
    async getHealth(_c, { parity, parityMs, stats }) {
      let dbStatus = {
        configured: false,
        env_key: null,
        connected: false,
        tables: 0,
        ping_ms: null,
      };
      if (resolvedDb.pool) {
        const dbT0 = performance.now();
        try {
          const ddlStatements = await ensureSchema(resolvedDb.pool);
          const tblRes = await resolvedDb.pool.query(
            "SELECT COUNT(*)::int AS cnt FROM information_schema.tables WHERE table_schema = 'public'",
          );
          dbStatus = {
            configured: true,
            env_key: resolvedDb.envKey,
            connected: true,
            ddl_statements: ddlStatements,
            tables: Number(tblRes.rows?.[0]?.cnt ?? 0),
            ping_ms: Number((performance.now() - dbT0).toFixed(2)),
          };
        } catch (err) {
          dbStatus = {
            configured: true,
            env_key: resolvedDb.envKey,
            connected: false,
            error: String(err?.message || err),
            ping_ms: Number((performance.now() - dbT0).toFixed(2)),
          };
        }
      }
      const wakeupMode =
        (env.OPENMA_WAKEUP_MODE || "").trim().toLowerCase() ||
        (env.OPENMA_CONTROLLER_URL?.trim() ? "http-rpc" : "in-process");
      const blobPort = resolveBlobPort(env, options);
      return {
        status: dbStatus.configured && !dbStatus.connected ? "degraded" : "ok",
        version: "2.0.0-alpha.0",
        runtime: "openma-vercel-serverless",
        role: "api",
        split_roles: ["api", "controller"],
        wakeup_mode: wakeupMode,
        blob_backend: blobPort ? blobPort.backend : "none",
        vercel_region: env.VERCEL_REGION || "local",
        database: dbStatus,
        wasm: {
          ...stats,
          ilvm_parity_ms: parityMs,
          ilvm_parity: parity.result,
        },
      };
    },
    registerExtraRoutes(extraApp, { requireAuth }) {
      const cronHandler = async (c) => {
        const notReady = await ensureDbReady();
        if (notReady) return notReady;
        const cronSecret = (env.OPENMA_INTERNAL_SECRET || env.CRON_SECRET)?.trim();
        const bearer =
          c.req.raw.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() || "";
        const principal = requireAuth(c.req.raw);
        if (cronSecret && bearer !== cronSecret && !principal) {
          return errorResp(401, "unauthorized", "Missing valid CRON_SECRET or x-api-key");
        }
        if (!cronSecret && !principal) {
          return errorResp(401, "unauthorized", "Missing valid x-api-key");
        }
        const summary = await tickReadyThreads(resolvedDb.pool, {
          env,
          fetchImpl: options.fetchImpl || globalThis.fetch,
        });
        return jsonResp(summary);
      };
      extraApp.on(["GET", "POST"], "/internal/vercel/cron-tick", cronHandler);
      extraApp.on(["GET", "POST"], "/internal/controller/tick", cronHandler);
    },
    async afterUserEventsAppend({ url, workspaceId, sessionId, threadId }) {
      const syncMode = url.searchParams.get("sync") === "1";
      const wakeupPort = resolveWakeupPort(url, resolvedDb.pool, options);
      const wakeReceipt = await wakeupPort.wake(
        {
          workspace_id: workspaceId,
          session_id: sessionId,
          thread_id: threadId,
          reason: "user_events_ingress",
        },
        { sync: syncMode },
      );
      return {
        dispatch_mode: wakeReceipt.mode,
        step: wakeReceipt.result ?? null,
      };
    },
  });

  return app.fetch(request);
}
