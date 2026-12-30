/**
 * Open Managed Agents v2 — Vercel Controller Execution Plane (`--role=controller`).
 *
 * Thin PostgreSQL `EpisodeStepAsyncPort` binding over the formally verified ILVM
 * `episode_step_v1` controller loop (`./controller-loop.mjs` + `./episode-step-fsm.mjs`).
 *
 * Exposes:
 *  - `executeStatelessControllerStep` / `drainStatelessControllerSteps`
 *  - `tickReadyThreads` (`/internal/controller/tick`, `/internal/vercel/cron-tick`)
 *  - `handleControllerRequest` for isolated `api/controller.mjs`
 */

import { registerDefaultWasmDispatcher } from "./blob-port.mjs";
import {
  buildProjectedBelief,
  drainIlvmControllerSteps,
  executeIlvmEpisodeStep,
  parseStoredEventRow,
  resolveProviderCredentials,
} from "./controller-loop.mjs";
import { createHttpPort } from "./http-port.mjs";
import {
  casAcquireLease,
  casCommitRunnerEvents,
  casParkThreadForCalls,
  casReleaseLease,
  casSettleThread,
  ensureSchema,
  ensureThread,
  getPool,
  readThreadHead,
  readThreadLease,
} from "./pg-cas.mjs";
import {
  driveIlvmWakeupScheduler,
  projectWakeupSchedulerMachine,
} from "./wakeup-port.mjs";
import { dispatchWasm } from "./wasm-bridge.mjs";

registerDefaultWasmDispatcher(dispatchWasm);

export { buildProjectedBelief, resolveProviderCredentials };

export const controllerHttpPort = createHttpPort({
  maxAttempts: 3,
  defaultTimeoutMs: 55_000,
  maxInFlight: 16,
});

/**
 * Executes ONE stateless POMDP controller step against PostgreSQL driven by ILVM `episode_step_v1`.
 */
export async function executeStatelessControllerStep(pool, target, runtimeOpts = {}) {
  const env = runtimeOpts.env || process.env;
  const fetchImpl = runtimeOpts.fetchImpl || globalThis.fetch;
  const key = {
    workspaceId: target.workspace_id || "default",
    sessionId: target.session_id,
    threadId: target.thread_id || "main",
  };

  const backend = {
    ensureThread: (nowMs) =>
      ensureThread(pool, key.workspaceId, key.sessionId, key.threadId, nowMs),
    readThreadHeadAndLease: async () => {
      const [head, lease] = await Promise.all([
        readThreadHead(pool, key.workspaceId, key.sessionId, key.threadId),
        readThreadLease(pool, key.workspaceId, key.sessionId, key.threadId),
      ]);
      return { head, lease };
    },
    acquireLease: (expectedEpoch, ownerId, nowMs, ttlMs) =>
      casAcquireLease(pool, key, expectedEpoch, ownerId, nowMs, ttlMs),
    releaseLease: (ownerId, epoch, nowMs) =>
      casReleaseLease(pool, key, ownerId, epoch, nowMs),
    readSessionMeta: async () => {
      const metaRes = await pool.query(
        "SELECT s.config_json, v.provider, v.model, v.spec_json FROM sessions s JOIN agent_versions v ON s.workspace_id = v.workspace_id AND s.agent_id = v.agent_id AND s.agent_version = v.version WHERE s.workspace_id = $1 AND s.session_id = $2",
        [key.workspaceId, key.sessionId],
      );
      return metaRes.rows?.[0] || null;
    },
    listHotEvents: async (afterSeq) => {
      const rowsRes = await pool.query(
        "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = $1 AND session_id = $2 AND thread_id = $3 AND thread_seq > $4 ORDER BY thread_seq ASC",
        [key.workspaceId, key.sessionId, key.threadId, afterSeq],
      );
      return (rowsRes.rows ?? []).map((row) => parseStoredEventRow(row, dispatchWasm));
    },
    insertUsageEvent: (u) =>
      pool.query(
        "INSERT INTO usage_events (workspace_id, usage_event_id, session_id, thread_id, provider, model, input_tokens, output_tokens, cost_picodollars, created_at_ms) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
        [
          key.workspaceId,
          u.usage_event_id,
          key.sessionId,
          key.threadId,
          u.provider,
          u.model,
          u.input_tokens,
          u.output_tokens,
          u.cost_picodollars,
          u.created_at_ms,
        ],
      ),
    commitRunnerEvents: (ownerId, epoch, runnerEvents, opts) =>
      casCommitRunnerEvents(pool, key, ownerId, epoch, runnerEvents, opts),
    parkThreadForCalls: (ownerId, epoch, appliedSeq, consumedInputSeq, openCalls, nowMs) =>
      casParkThreadForCalls(
        pool,
        key,
        ownerId,
        epoch,
        appliedSeq,
        consumedInputSeq,
        openCalls,
        nowMs,
      ),
    settleThread: (ownerId, epoch, appliedSeq, consumedInputSeq, nowMs) =>
      casSettleThread(pool, key, ownerId, epoch, appliedSeq, consumedInputSeq, nowMs),
  };

  return executeIlvmEpisodeStep({
    key,
    backend,
    dispatchWasm,
    httpPort: controllerHttpPort,
    fetchImpl,
    env,
    runtimeOpts,
    runtimeLabel: "openma-vercel-controller",
    ownerPrefix: "vercel_ctrl",
    demoLabel: "Vercel Serverless",
  });
}

export async function drainStatelessControllerSteps(pool, target, runtimeOpts = {}) {
  return drainIlvmControllerSteps(
    () => executeStatelessControllerStep(pool, target, runtimeOpts),
    runtimeOpts.maxSteps || 4,
  );
}

/**
 * Scans ready or stranded threads in PostgreSQL and drives each through the unified Ring 0
 * ILVM `thread_wakeup_scheduler_v1` state machine (plugging in Vercel's PostgreSQL Port).
 * Used by `/internal/controller/tick` & `/internal/vercel/cron-tick`.
 */
export async function tickReadyThreads(pool, runtimeOpts = {}) {
  const nowMs = Date.now();
  const limit = Math.max(1, Math.min(32, Number(runtimeOpts.limit || 16)));
  const readyRes = await pool.query(
    `SELECT
       t.workspace_id, t.session_id, t.thread_id, t.phase, t.ready_kind, t.wake_at_ms,
       t.last_input_seq, t.consumed_input_seq, t.open_calls_count,
       l.owner_id AS lease_owner_id, l.lease_expires_at_ms AS lease_expires_at_ms
     FROM session_threads t
     LEFT JOIN session_thread_leases l
       ON t.workspace_id = l.workspace_id
      AND t.session_id = l.session_id
      AND t.thread_id = l.thread_id
     WHERE (t.phase = 'idle' AND t.ready_kind IN ('immediate', 'delayed') AND t.wake_at_ms <= $1)
        OR t.phase = 'running'
     ORDER BY t.wake_at_ms ASC NULLS FIRST, t.thread_id ASC
     LIMIT $2`,
    [nowMs, limit],
  );
  const processed = [];
  for (const row of readyRes.rows ?? []) {
    const leaseObj = row.lease_owner_id
      ? { owner_id: row.lease_owner_id, lease_expires_at_ms: Number(row.lease_expires_at_ms ?? 0) }
      : null;
    const schedMachine = projectWakeupSchedulerMachine({
      head: row,
      lease: leaseObj,
      nowMs,
    });
    if (schedMachine.state.work === "Archived" || schedMachine.state.timer === "Disarmed") {
      continue;
    }
    let outcome = null;
    await driveIlvmWakeupScheduler({
      machine: schedMachine,
      input: { kind: "StartOnAlarmTick" },
      port: {
        recoverStrandedRunning: async () => {
          const openCalls = Number(row.open_calls_count ?? 0);
          const unconsumed = Number(row.last_input_seq ?? 0) > Number(row.consumed_input_seq ?? 0);
          const nextReady = openCalls === 0 && unconsumed ? "immediate" : "none";
          await pool.query(
            "UPDATE session_threads SET phase = 'idle', ready_kind = $1, wake_at_ms = $2, active_turn_id = NULL, updated_at_ms = $3 WHERE workspace_id = $4 AND session_id = $5 AND thread_id = $6 AND phase = 'running'",
            [
              nextReady,
              nextReady === "immediate" ? nowMs : null,
              nowMs,
              row.workspace_id,
              row.session_id,
              row.thread_id,
            ],
          );
          return true;
        },
        armLivenessTimer: async () => true,
        enqueueDispatch: async () => {
          outcome = await drainStatelessControllerSteps(pool, row, runtimeOpts);
          return true;
        },
      },
    });
    if (outcome) {
      processed.push({
        workspace_id: row.workspace_id,
        session_id: row.session_id,
        thread_id: row.thread_id,
        outcome,
      });
    }
  }
  return {
    ok: true,
    claimed: processed.length,
    processed,
  };
}

function authorizeInternalController(request, env) {
  const internalSecret = (env.OPENMA_INTERNAL_SECRET || env.CRON_SECRET)?.trim();
  const configuredApiKey = env.OPENMA_API_KEY || "oma_dev_local";
  const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() || "";
  const apiKey = request.headers.get("x-api-key")?.trim() || "";
  const internalHeader = request.headers.get("x-openma-internal-secret")?.trim() || "";

  if (internalSecret && (bearer === internalSecret || internalHeader === internalSecret)) {
    return true;
  }
  if (apiKey === configuredApiKey || bearer === configuredApiKey) {
    return true;
  }
  return false;
}

function jsonResp(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

/**
 * Dedicated HTTP RPC entrypoint for the isolated Vercel Controller Function (`api/controller.mjs`).
 */
export async function handleControllerRequest(request, options = {}) {
  const env = options.env || process.env;
  if (!authorizeInternalController(request, env)) {
    return jsonResp(
      { error: { code: "unauthorized", message: "Missing valid controller secret or x-api-key" } },
      401,
    );
  }

  const { pool } = options.pool ? { pool: options.pool } : getPool(env);
  if (!pool) {
    return jsonResp(
      {
        error: {
          code: "database_not_configured",
          message: "No PostgreSQL connection string configured",
        },
      },
      503,
    );
  }
  await ensureSchema(pool);

  const url = new URL(request.url);
  const path = url.pathname;
  const runtimeOpts = {
    env,
    fetchImpl: options.fetchImpl || globalThis.fetch,
  };

  if (
    path === "/internal/controller/tick" ||
    path === "/internal/vercel/cron-tick" ||
    (path === "/api/controller" && request.method === "GET")
  ) {
    const summary = await tickReadyThreads(pool, runtimeOpts);
    return jsonResp({ role: "controller", ...summary });
  }

  if (
    request.method === "POST" &&
    (path === "/api/controller" || path === "/internal/controller/step")
  ) {
    const target = await request.json();
    if (!target?.session_id) {
      return jsonResp(
        { error: { code: "invalid_request", message: "session_id is required" } },
        400,
      );
    }
    const result = await drainStatelessControllerSteps(pool, target, runtimeOpts);
    return jsonResp({ ok: true, role: "controller", result });
  }

  return jsonResp(
    { error: { code: "not_found", message: `controller route '${path}' not found` } },
    404,
  );
}
