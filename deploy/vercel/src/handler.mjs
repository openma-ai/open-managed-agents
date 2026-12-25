/**
 * Open Managed Agents v2 — Vercel API Ingress Plane (`--role=api`, `api/openma.mjs`).
 *
 * Strictly decoupled from the Controller Execution Plane (`src/controller.mjs`, `api/controller.mjs`)
 * via the narrow Ring 3 `WakeupPort` doorbell (`src/wakeup-port.mjs`):
 *  - Default (`OPENMA_WAKEUP_MODE=in-process`): 0ms in-process `waitUntil(drainStatelessControllerSteps)`
 *  - Isolated Dual-Function / Remote Controller (`OPENMA_WAKEUP_MODE=http-rpc` or `OPENMA_CONTROLLER_URL`):
 *    asynchronous HTTP RPC over generic `HttpPort` -> `api/controller.mjs`, QStash, Vercel Queues,
 *    or self-hosted Rust `openma-host --role=controller`
 *  - Polling-only gateway (`OPENMA_WAKEUP_MODE=noop`): EventLog durability only
 */

import crypto from "node:crypto";
import {
  offloadThreadEvents,
  readColdThreadEvents,
  resolveBlobPort,
} from "./blob-port.mjs";
import {
  controllerHttpPort,
  drainStatelessControllerSteps,
  executeStatelessControllerStep,
  handleControllerRequest,
  tickReadyThreads,
} from "./controller.mjs";
import {
  casAcquireLease,
  casAppendUserEvents,
  casCommitArchiveWatermark,
  casCommitCompactionBase,
  casCommitRunnerEvents,
  casParkThreadForCalls,
  casSettleThread,
  ensureSchema,
  ensureThread,
  gcArchivedEvents,
  getPool,
  readThreadHead,
  readThreadLease,
  withTx,
} from "./pg-cas.mjs";
import {
  createHttpRpcWakeupPort,
  createInProcessWakeupPort,
  createNoopWakeupPort,
} from "./wakeup-port.mjs";
import { dispatchWasm, getWasmStats } from "./wasm-bridge.mjs";

export { drainStatelessControllerSteps, executeStatelessControllerStep, handleControllerRequest };

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
  "access-control-allow-headers": "content-type,x-api-key,authorization,idempotency-key,x-openma-workspace",
};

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

function jsonResp(body, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
      ...extraHeaders,
    },
  });
}

function errorResp(status, code, message) {
  return jsonResp({ error: { code, message } }, status);
}

function nextId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
}

function requireAuth(request, env) {
  const configuredKey = env.OPENMA_API_KEY || "oma_dev_local";
  const provided =
    request.headers.get("x-api-key")?.trim() ||
    request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() ||
    "";
  if (!provided || provided !== configuredKey) {
    return null;
  }
  return {
    workspaceId:
      request.headers.get("x-openma-workspace")?.trim() ||
      env.OPENMA_WORKSPACE_ID?.trim() ||
      "default",
    subjectId: "vercel-operator",
  };
}

function parseEventRow(row) {
  let payload = {};
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    payload = { raw: row.payload_json };
  }
  return {
    workspace_id: row.workspace_id,
    session_id: row.session_id,
    thread_id: row.thread_id,
    thread_seq: Number(row.thread_seq),
    event_id: row.event_id,
    event_type: row.event_type,
    dedupe_key: row.dedupe_key ?? null,
    payload,
    created_at_ms: Number(row.created_at_ms),
  };
}

function compareSessionEvents(a, b) {
  if (a.created_at_ms !== b.created_at_ms) return a.created_at_ms - b.created_at_ms;
  if (a.thread_id !== b.thread_id) return a.thread_id < b.thread_id ? -1 : 1;
  if (a.thread_seq !== b.thread_seq) return a.thread_seq - b.thread_seq;
  return a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0;
}

/**
 * Head-table-driven O(K * limit) cross-thread session event reader with transparent cold-tiering:
 * reads the compact `session_threads` head index first, skips quiescent threads
 * (`after_seq >= applied_seq`) with ZERO queries, performs ZERO object reads when
 * `after_seq >= archived_seq`, and stitches Zone-Map-filtered cold segments + hot SQL otherwise.
 */
async function readSessionEventsViaHeads(
  pool,
  workspaceId,
  sessionId,
  watermarks,
  perThreadCap,
  { blobPort = null, typeSet = null } = {},
) {
  const headRes = await pool.query(
    "SELECT thread_id, applied_seq, base_seq, archived_seq, archive_manifest_key FROM session_threads WHERE workspace_id = $1 AND session_id = $2 ORDER BY thread_id ASC",
    [workspaceId, sessionId],
  );
  const threads = headRes.rows ?? [];
  if (threads.length === 0) {
    // Graceful fallback when reading mock/unindexed sessions without thread heads
    const res = await pool.query(
      "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = $1 AND session_id = $2 ORDER BY created_at_ms ASC, thread_id ASC, thread_seq ASC, event_id ASC",
      [workspaceId, sessionId],
    );
    return (res.rows ?? [])
      .map(parseEventRow)
      .filter((ev) => ev.thread_seq > Number(watermarks[ev.thread_id] ?? 0));
  }

  const merged = [];
  for (const t of threads) {
    const tid = t.thread_id;
    const appliedSeq = Number(t.applied_seq ?? 0);
    const archivedSeq = Number(t.archived_seq ?? 0);
    const afterSeq = Number(watermarks[tid] ?? 0);
    if (afterSeq >= appliedSeq) {
      continue;
    }
    const bySeq = new Map();
    let hotAfterSeq = afterSeq;
    if (blobPort && archivedSeq > afterSeq && t.archive_manifest_key) {
      const cold = await readColdThreadEvents({
        blobPort,
        head: t,
        afterSeq,
        typeSet,
      });
      for (const ev of cold.events) {
        bySeq.set(Number(ev.thread_seq), ev);
      }
      hotAfterSeq = Math.max(afterSeq, archivedSeq);
    }
    if (hotAfterSeq < appliedSeq) {
      const res = await pool.query(
        "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = $1 AND session_id = $2 AND thread_id = $3 AND thread_seq > $4 ORDER BY thread_seq ASC LIMIT $5",
        [workspaceId, sessionId, tid, hotAfterSeq, perThreadCap],
      );
      for (const row of res.rows ?? []) {
        const ev = parseEventRow(row);
        bySeq.set(ev.thread_seq, ev);
      }
    }
    for (const ev of bySeq.values()) {
      merged.push(ev);
    }
  }
  merged.sort(compareSessionEvents);
  return merged;
}

export async function handleRequest(request, options = {}) {
  const env = options.env || process.env;

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = new URL(request.url);
  const path = url.pathname;

  // 1. Public health + WASM ILVM parity + PostgreSQL probe (never leaks credentials)
  if (request.method === "GET" && (path === "/healthz" || path === "/api/openma")) {
    const { parsed: parity, elapsedMs: parityMs } = dispatchWasm({
      op: "run_kernel_ilvm_parity_suite",
    });
    const stats = getWasmStats();
    const { pool, envKey } = options.pool
      ? { pool: options.pool, envKey: "injected_pool" }
      : getPool(env);

    let dbStatus = { configured: false, env_key: null, connected: false, tables: 0, ping_ms: null };
    if (pool) {
      const dbT0 = performance.now();
      try {
        const ddlStatements = await ensureSchema(pool);
        const tblRes = await pool.query(
          "SELECT COUNT(*)::int AS cnt FROM information_schema.tables WHERE table_schema = 'public'",
        );
        dbStatus = {
          configured: true,
          env_key: envKey,
          connected: true,
          ddl_statements: ddlStatements,
          tables: Number(tblRes.rows?.[0]?.cnt ?? 0),
          ping_ms: Number((performance.now() - dbT0).toFixed(2)),
        };
      } catch (err) {
        dbStatus = {
          configured: true,
          env_key: envKey,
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

    return jsonResp({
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
    });
  }

  // 2. Live Vercel Serverless WASM overhead benchmark (apples-to-apples with Cloudflare)
  if (request.method === "GET" && path === "/internal/wasm-bench") {
    const iters = Math.min(500, Math.max(1, Number(url.searchParams.get("iters") || "50")));
    const historyLen = Math.min(200, Math.max(1, Number(url.searchParams.get("history") || "1")));
    const sampleEntries = Array.from({ length: historyLen }, (_, idx) => ({
      seq: idx + 1,
      action: null,
      observation: {
        Deterministic: {
          action_id: `evt_${idx + 1}`,
          payload: { text: `benchmark history entry #${idx + 1} with representative metadata payload` },
          cost_picodollars: 0,
        },
      },
    }));
    const sampleBytes = new TextEncoder().encode(JSON.stringify(sampleEntries)).length;
    const times = [];
    let lastStepKind = null;
    for (let i = 0; i < iters; i += 1) {
      const { parsed: stepRes, elapsedMs } = dispatchWasm({
        op: "reduce_stateless_step",
        episode_id: `bench_${i}`,
        lease_epoch: 1,
        shield_level: "AskBeforeMutate",
        budget: {
          max_steps: 10,
          spent_steps: 1,
          max_cost_picodollars: 1_000_000,
          spent_cost_picodollars: 0,
        },
        history: { thread_id: "main", entries: sampleEntries },
        priors: { memory_mounts: [], available_options: [] },
        proposal: { Terminate: { output: { text: "ok" } } },
      });
      if (!stepRes.ok) {
        return errorResp(500, "wasm_bench_error", stepRes.error || "WASM step failed");
      }
      times.push(elapsedMs);
      lastStepKind = Object.keys(stepRes.result || {})[0] ?? null;
    }
    const { parsed: parityRes, elapsedMs: parityMs } = dispatchWasm({
      op: "run_kernel_ilvm_parity_suite",
    });

    const sorted = [...times].sort((a, b) => a - b);
    const sum = times.reduce((a, b) => a + b, 0);
    return jsonResp({
      runtime: "openma-vercel-serverless",
      vercel_region: env.VERCEL_REGION || "local",
      iters,
      history_entries: historyLen,
      history_payload_bytes: sampleBytes,
      ...getWasmStats(),
      avg_dispatch_ms: Number((sum / times.length).toFixed(4)),
      p50_dispatch_ms: sorted[Math.floor(sorted.length * 0.5)] ?? 0,
      p95_dispatch_ms: sorted[Math.floor(sorted.length * 0.95)] ?? 0,
      max_dispatch_ms: sorted[sorted.length - 1] ?? 0,
      total_cpu_ms: Number(sum.toFixed(3)),
      ilvm_parity_ms: parityMs,
      ilvm_anti_vacuity_rejected: parityRes.result?.anti_vacuity_rejected ?? null,
      speculative_prefetch_anti_vacuity_rejected:
        parityRes.result?.speculative_prefetch_anti_vacuity_rejected ?? null,
      last_step_kind: lastStepKind,
    });
  }

  const { pool } = options.pool ? { pool: options.pool } : getPool(env);
  if (!pool) {
    return errorResp(
      503,
      "database_not_configured",
      "No PostgreSQL connection string configured (expected OPENMA_DB_URL, POSTGRES_URL, or DATABASE_URL)",
    );
  }
  await ensureSchema(pool);

  // 3. Cron tick / Controller RPC compatibility fallback (dedicated entrypoint lives in `api/controller.mjs`)
  if (
    (path === "/internal/vercel/cron-tick" || path === "/internal/controller/tick") &&
    (request.method === "GET" || request.method === "POST")
  ) {
    const cronSecret = (env.OPENMA_INTERNAL_SECRET || env.CRON_SECRET)?.trim();
    const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() || "";
    const principal = requireAuth(request, env);
    if (cronSecret && bearer !== cronSecret && !principal) {
      return errorResp(401, "unauthorized", "Missing valid CRON_SECRET or x-api-key");
    }
    if (!cronSecret && !principal) {
      return errorResp(401, "unauthorized", "Missing valid x-api-key");
    }
    const summary = await tickReadyThreads(pool, {
      env,
      fetchImpl: options.fetchImpl || globalThis.fetch,
    });
    return jsonResp(summary);
  }

  const principal = requireAuth(request, env);
  if (!principal) {
    return errorResp(401, "unauthorized", "Missing or invalid x-api-key");
  }

  // 4. Adversarial live PostgreSQL 6-CAS + Compaction CAS verification endpoint
  if (request.method === "POST" && path === "/internal/cas-test") {
    const t0 = performance.now();
    const now = Date.now();
    const testSession = nextId("sess_cas");
    const key = { workspaceId: principal.workspaceId, sessionId: testSession, threadId: "main" };
    await ensureThread(pool, key.workspaceId, key.sessionId, key.threadId, now);

    // (a) Append initial user event
    await casAppendUserEvents(
      pool,
      key,
      0,
      [
        {
          event_id: nextId("sevt"),
          event_type: "user.message",
          dedupe_key: `dedupe_${testSession}`,
          payload: { text: "cas test" },
          is_user_input: true,
          created_at_ms: now,
        },
      ],
      now,
    );

    // (b) Duplicate dedupe_key MUST fail atomically without incrementing applied_seq
    let duplicateRejected = false;
    try {
      await casAppendUserEvents(
        pool,
        key,
        1,
        [
          {
            event_id: nextId("sevt"),
            event_type: "user.message",
            dedupe_key: `dedupe_${testSession}`,
            payload: { text: "duplicate" },
            is_user_input: true,
            created_at_ms: now + 1,
          },
        ],
        now + 1,
      );
    } catch {
      duplicateRejected = true;
    }

    // (c) Acquire valid epoch 1 lease, then verify STALE epoch 0 commit rolls back atomically via NOT NULL guard
    const lease = await casAcquireLease(pool, key, 0, "ctrl_live", now + 2, 30_000);
    let staleEpochRejected = false;
    try {
      await casCommitRunnerEvents(
        pool,
        key,
        "ctrl_stale",
        0,
        [
          {
            event_id: nextId("sevt"),
            event_type: "agent.message",
            payload: { text: "zombie write must rollback" },
            created_at_ms: now + 3,
          },
        ],
        {
          expectedAppliedSeq: 1,
          nextPhase: "running",
          nextReadyKind: "none",
          nowMs: now + 3,
        },
      );
    } catch {
      staleEpochRejected = true;
    }

    const countRes = await pool.query(
      "SELECT COUNT(*)::int AS cnt FROM session_events WHERE workspace_id = $1 AND session_id = $2",
      [key.workspaceId, key.sessionId],
    );
    const eventsAfterRollback = Number(countRes.rows?.[0]?.cnt ?? 0);

    // (d) Cold Hibernation (CAS #6: park_thread_for_calls) releases lease & parks in requires_action
    const parked = await casParkThreadForCalls(
      pool,
      key,
      "ctrl_live",
      lease.epoch,
      1,
      1,
      1,
      now + 4,
    );
    const leaseAfterPark = await readThreadLease(
      pool,
      key.workspaceId,
      key.sessionId,
      key.threadId,
    );

    // (e) External tool result wakes parked thread back to idle/immediate automatically
    const woken = await casAppendUserEvents(
      pool,
      key,
      1,
      [
        {
          event_id: nextId("sevt"),
          event_type: "user.mcp_tool_result",
          payload: { call_id: "call_1", output: { ok: true } },
          is_user_input: false,
          created_at_ms: now + 5,
        },
      ],
      now + 5,
    );

    // (f) Acquire epoch 2, settle thread to seq=2, then prove monotonic CommitCompactionBase (INV-S11)
    const lease2 = await casAcquireLease(pool, key, leaseAfterPark.epoch, "ctrl_compact", now + 6, 30_000);
    await casSettleThread(pool, key, "ctrl_compact", lease2.epoch, 2, 1, now + 7);
    const lease3 = await casAcquireLease(pool, key, lease2.epoch, "ctrl_compact2", now + 8, 30_000);
    const compacted = await casCommitCompactionBase(
      pool,
      key,
      "ctrl_compact2",
      lease3.epoch,
      2,
      0,
      2,
      {
        event_id: nextId("sevt"),
        event_type: "session.compaction_summary",
        payload: { cut_seq: 2, summary: "compacted" },
        created_at_ms: now + 9,
      },
      now + 9,
    );
    // Stale async compaction draft (expected_base_seq = 0 instead of 2) MUST be rejected!
    let staleCompactionRejected = false;
    try {
      await casCommitCompactionBase(
        pool,
        key,
        "ctrl_compact2",
        lease3.epoch,
        3,
        0,
        3,
        {
          event_id: nextId("sevt"),
          event_type: "session.compaction_summary",
          payload: { cut_seq: 3, summary: "stale draft" },
          created_at_ms: now + 10,
        },
        now + 10,
      );
    } catch {
      staleCompactionRejected = true;
    }

    return jsonResp({
      ok:
        duplicateRejected &&
        staleEpochRejected &&
        eventsAfterRollback === 1 &&
        parked.phase === "requires_action" &&
        leaseAfterPark.owner_id === null &&
        woken.head.phase === "idle" &&
        woken.head.ready_kind === "immediate" &&
        compacted.base_seq === 2 &&
        compacted.applied_seq === 3 &&
        staleCompactionRejected,
      session_id: testSession,
      duplicate_rejected: duplicateRejected,
      stale_epoch_rolled_back: staleEpochRejected,
      events_after_rollback: eventsAfterRollback,
      parked_phase: parked.phase,
      lease_released_on_park: leaseAfterPark.owner_id === null,
      woken_phase: woken.head.phase,
      woken_ready_kind: woken.head.ready_kind,
      compacted_base_seq: compacted.base_seq,
      stale_compaction_rejected: staleCompactionRejected,
      elapsed_ms: Number((performance.now() - t0).toFixed(2)),
    });
  }

  // 5. Agents CRUD
  if (path === "/v1/agents" && request.method === "POST") {
    const req = await request.json();
    const now = Date.now();
    const agentId = req.agent_id || nextId("agt");
    const version = 1;
    await withTx(pool, async (client) => {
      await client.query(
        "INSERT INTO agents (workspace_id, agent_id, name, latest_version, archived_at_ms, created_at_ms, updated_at_ms) VALUES ($1, $2, $3, $4, NULL, $5, $6)",
        [principal.workspaceId, agentId, req.name || "Agent", version, now, now],
      );
      await client.query(
        "INSERT INTO agent_versions (workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
        [
          principal.workspaceId,
          agentId,
          version,
          req.provider || "local-demo",
          req.model || "local-demo-v2",
          req.harness || "pomdp-shielded",
          JSON.stringify(req.spec ?? {}),
          now,
        ],
      );
    });
    return jsonResp(
      {
        workspace_id: principal.workspaceId,
        agent_id: agentId,
        name: req.name || "Agent",
        version,
        provider: req.provider || "local-demo",
        model: req.model || "local-demo-v2",
        harness: req.harness || "pomdp-shielded",
        spec: req.spec ?? {},
        created_at_ms: now,
        updated_at_ms: now,
      },
      201,
    );
  }

  if (path === "/v1/agents" && request.method === "GET") {
    const res = await pool.query(
      "SELECT a.workspace_id, a.agent_id, a.name, a.latest_version AS version, v.provider, v.model, v.harness, v.spec_json, a.created_at_ms, a.updated_at_ms FROM agents a JOIN agent_versions v ON a.workspace_id = v.workspace_id AND a.agent_id = v.agent_id AND a.latest_version = v.version WHERE a.workspace_id = $1 ORDER BY a.created_at_ms DESC, a.agent_id DESC",
      [principal.workspaceId],
    );
    const data = (res.rows ?? []).map((r) => ({
      workspace_id: r.workspace_id,
      agent_id: r.agent_id,
      name: r.name,
      version: Number(r.version),
      provider: r.provider,
      model: r.model,
      harness: r.harness,
      spec: JSON.parse(r.spec_json || "{}"),
      created_at_ms: Number(r.created_at_ms),
      updated_at_ms: Number(r.updated_at_ms),
    }));
    return jsonResp({ data });
  }

  // 6. Sessions CRUD
  if (path === "/v1/sessions" && request.method === "POST") {
    const req = await request.json();
    const agtRes = await pool.query(
      "SELECT agent_id, latest_version FROM agents WHERE workspace_id = $1 AND agent_id = $2",
      [principal.workspaceId, req.agent_id],
    );
    const agt = agtRes.rows?.[0];
    if (!agt) {
      return errorResp(404, "agent_not_found", `agent '${req.agent_id}' not found`);
    }
    const now = Date.now();
    const sessionId = req.session_id || nextId("sess");
    const agentVersion = req.agent_version ?? Number(agt.latest_version);
    await pool.query(
      "INSERT INTO sessions (workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms) VALUES ($1, $2, $3, $4, $5, 'idle', $6, $7)",
      [
        principal.workspaceId,
        sessionId,
        agt.agent_id,
        agentVersion,
        JSON.stringify(req.config ?? {}),
        now,
        now,
      ],
    );
    await ensureThread(pool, principal.workspaceId, sessionId, "main", now);
    return jsonResp(
      {
        workspace_id: principal.workspaceId,
        session_id: sessionId,
        agent_id: agt.agent_id,
        agent_version: agentVersion,
        config: req.config ?? {},
        status: "idle",
        created_at_ms: now,
        updated_at_ms: now,
      },
      201,
    );
  }

  if (path === "/v1/sessions" && request.method === "GET") {
    const res = await pool.query(
      "SELECT workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms FROM sessions WHERE workspace_id = $1 ORDER BY created_at_ms DESC, session_id DESC",
      [principal.workspaceId],
    );
    const data = (res.rows ?? []).map((r) => ({
      workspace_id: r.workspace_id,
      session_id: r.session_id,
      agent_id: r.agent_id,
      agent_version: Number(r.agent_version),
      config: JSON.parse(r.config_json || "{}"),
      status: r.status,
      created_at_ms: Number(r.created_at_ms),
      updated_at_ms: Number(r.updated_at_ms),
    }));
    return jsonResp({ data });
  }

  // 7. Session Events append & read
  const eventsMatch = path.match(/^\/v1\/sessions\/([^/]+)\/events$/);
  if (eventsMatch) {
    const sessionId = decodeURIComponent(eventsMatch[1]);
    if (request.method === "POST") {
      const req = await request.json();
      const threadId = req.thread_id || "main";
      const rawEvents = Array.isArray(req.events) ? req.events : [];
      if (rawEvents.length === 0) {
        return errorResp(400, "invalid_request", "events array cannot be empty");
      }

      const sessRes = await pool.query(
        "SELECT session_id FROM sessions WHERE workspace_id = $1 AND session_id = $2",
        [principal.workspaceId, sessionId],
      );
      if (!sessRes.rows?.[0]) return errorResp(404, "not_found", "session not found");

      const now = Date.now();
      const key = { workspaceId: principal.workspaceId, sessionId, threadId };
      await ensureThread(pool, key.workspaceId, key.sessionId, key.threadId, now);

      const inputs = rawEvents.map((ev) => {
        const eventType = ev.type || ev.event_type || "user.message";
        return {
          event_id: ev.event_id || nextId("sevt"),
          event_type: eventType,
          dedupe_key: ev.dedupe_key ?? null,
          payload: ev.payload ?? {},
          is_user_input: eventType.startsWith("user."),
          created_at_ms: now,
        };
      });

      let appendResult = null;
      for (let attempt = 0; attempt < 4; attempt += 1) {
        const head = await readThreadHead(pool, key.workspaceId, key.sessionId, key.threadId);
        try {
          appendResult = await casAppendUserEvents(pool, key, head.applied_seq, inputs, now);
          break;
        } catch (err) {
          if (String(err?.message || err).includes("CAS_CONFLICT")) continue;
          return errorResp(409, "conflict", String(err?.message || err));
        }
      }
      if (!appendResult) {
        return errorResp(409, "cas_conflict", "concurrent writes exhausted CAS retries");
      }

      // Ring 3 WakeupPort doorbell: seamlessly switches between In-Process `waitUntil`,
      // isolated HTTP RPC (`api/controller.mjs` / QStash / external Rust controller), or Noop polling.
      const syncMode = url.searchParams.get("sync") === "1";
      const wakeupPort = resolveWakeupPort(url, pool, options);
      const wakeReceipt = await wakeupPort.wake(
        {
          workspace_id: key.workspaceId,
          session_id: key.sessionId,
          thread_id: key.threadId,
          reason: "user_events_ingress",
        },
        { sync: syncMode },
      );

      return jsonResp(
        {
          head: appendResult.head,
          events: appendResult.events,
          dispatch_mode: wakeReceipt.mode,
          step: wakeReceipt.result ?? null,
        },
        201,
      );
    }

    if (request.method === "GET") {
      const threadId = url.searchParams.get("thread_id");
      const rawLimit = Number(url.searchParams.get("limit") || "1000");
      const limit = Number.isFinite(rawLimit) ? Math.min(1000, Math.max(1, rawLimit)) : 1000;
      const order = (url.searchParams.get("order") || "asc").toLowerCase();
      const rawTypes = url.searchParams.get("types") || "";
      const typeSet = new Set(
        rawTypes
          .split(",")
          .map((t) => t.trim())
          .filter(Boolean),
      );

      let watermarks = {};
      const rawPage = url.searchParams.get("page");
      if (rawPage) {
        const decoded = dispatchWasm({ op: "decode_opaque_page", page: rawPage }).parsed;
        if (!decoded.ok) {
          return errorResp(400, "invalid_page", decoded.error || "invalid opaque page cursor");
        }
        watermarks = decoded.result?.threads || {};
      }

      const blobPort = resolveBlobPort(env, options);
      let rows = [];
      if (threadId) {
        const afterSeq = Number(
          url.searchParams.get("after_seq") ?? watermarks[threadId] ?? 0,
        );
        if (afterSeq > 0) watermarks = { ...watermarks, [threadId]: afterSeq };
        const fetchCap = typeSet.size === 0 && order === "asc" ? limit + 1 : 2000;
        const head = await readThreadHead(pool, principal.workspaceId, sessionId, threadId);
        const bySeq = new Map();
        let hotAfterSeq = afterSeq;
        if (blobPort && head && Number(head.archived_seq ?? 0) > afterSeq && head.archive_manifest_key) {
          const cold = await readColdThreadEvents({ blobPort, head, afterSeq, typeSet });
          for (const ev of cold.events) bySeq.set(Number(ev.thread_seq), ev);
          hotAfterSeq = Math.max(afterSeq, Number(head.archived_seq));
        }
        const res = await pool.query(
          "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = $1 AND session_id = $2 AND thread_id = $3 AND thread_seq > $4 ORDER BY thread_seq ASC LIMIT $5",
          [principal.workspaceId, sessionId, threadId, hotAfterSeq, fetchCap],
        );
        for (const row of res.rows ?? []) {
          const ev = parseEventRow(row);
          bySeq.set(ev.thread_seq, ev);
        }
        rows = [...bySeq.values()].sort((a, b) => a.thread_seq - b.thread_seq);
      } else {
        const perThreadCap = typeSet.size === 0 && order === "asc" ? limit + 1 : 2000;
        rows = await readSessionEventsViaHeads(
          pool,
          principal.workspaceId,
          sessionId,
          watermarks,
          perThreadCap,
          { blobPort, typeSet },
        );
      }

      if (typeSet.size > 0) {
        rows = rows.filter((ev) => typeSet.has(ev.event_type));
      }
      if (order === "desc") {
        rows.reverse();
      }
      const hasMore = rows.length > limit;
      const pageData = hasMore ? rows.slice(0, limit) : rows;
      const nextWm = { ...watermarks };
      for (const ev of pageData) {
        nextWm[ev.thread_id] = Math.max(Number(nextWm[ev.thread_id] ?? 0), ev.thread_seq);
      }
      const encoded = dispatchWasm({
        op: "encode_opaque_page",
        watermarks: { threads: nextWm },
      }).parsed;
      const cursor = encoded.ok ? encoded.result.page : undefined;
      const body = { data: pageData, has_more: hasMore, cursor };
      if (hasMore && cursor) body.next_page = cursor;
      return jsonResp(body);
    }
  }

  // 7b. CMA SSE Events Stream Drain (`GET /v1/sessions/:id/events/stream` & `/stream`, zero WebSocket)
  const streamMatch = path.match(/^\/v1\/sessions\/([^/]+)\/(?:events\/)?stream$/);
  if (streamMatch && request.method === "GET") {
    const sessionId = decodeURIComponent(streamMatch[1]);
    let watermarks = {};
    const rawPage = url.searchParams.get("page");
    if (rawPage) {
      const decoded = dispatchWasm({ op: "decode_opaque_page", page: rawPage }).parsed;
      if (!decoded.ok) {
        return errorResp(400, "invalid_page", decoded.error || "invalid opaque page cursor");
      }
      watermarks = decoded.result?.threads || {};
    }
    const blobPort = resolveBlobPort(env, options);
    const events = await readSessionEventsViaHeads(
      pool,
      principal.workspaceId,
      sessionId,
      watermarks,
      1000,
      { blobPort },
    );
    const sseBody = events
      .map((ev) => `id: ${ev.event_id}\nevent: ${ev.event_type}\ndata: ${JSON.stringify(ev)}\n\n`)
      .join("");
    return new Response(sseBody, {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        ...CORS_HEADERS,
      },
    });
  }

  // 7c. Explicit Compaction Cutover (`POST /v1/sessions/:id/compact`, INV-S11)
  const compactMatch = path.match(/^\/v1\/sessions\/([^/]+)\/compact$/);
  if (compactMatch && request.method === "POST") {
    const sessionId = decodeURIComponent(compactMatch[1]);
    const req = await request.json().catch(() => ({}));
    const threadId = req?.thread_id || "main";
    const now = Date.now();
    const key = { workspaceId: principal.workspaceId, sessionId, threadId };
    const head = await readThreadHead(pool, key.workspaceId, key.sessionId, key.threadId);
    const lease = await readThreadLease(pool, key.workspaceId, key.sessionId, key.threadId);
    if (!head || !lease) return errorResp(404, "not_found", "thread not found");
    const baseSeq = Number(head.base_seq ?? 0);
    const settledSeq = Math.min(Number(head.settled_seq ?? 0), Number(head.calls_settled_seq ?? 0));
    if (Number(head.open_calls_count ?? 0) > 0 || settledSeq <= baseSeq) {
      return errorResp(
        409,
        "compaction_refused",
        "thread must be settled with open_calls_count=0 and settled_seq > base_seq",
      );
    }
    const ownerId = `vercel_compact_${crypto.randomUUID().slice(0, 8)}`;
    const acquired = await casAcquireLease(pool, key, lease.epoch, ownerId, now, 15_000);
    if (!acquired) return errorResp(409, "lease_busy", "thread lease currently held");

    const blobPort = resolveBlobPort(env, options);
    const bySeq = new Map();
    let hotAfter = baseSeq;
    if (blobPort && head.archived_seq > baseSeq && head.archive_manifest_key) {
      const cold = await readColdThreadEvents({ blobPort, head, afterSeq: baseSeq });
      for (const ev of cold.events) bySeq.set(Number(ev.thread_seq), ev);
      hotAfter = Math.max(baseSeq, head.archived_seq);
    }
    const hotRes = await pool.query(
      "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = $1 AND session_id = $2 AND thread_id = $3 AND thread_seq > $4 ORDER BY thread_seq ASC",
      [key.workspaceId, key.sessionId, key.threadId, hotAfter],
    );
    for (const row of hotRes.rows ?? []) {
      const ev = parseEventRow(row);
      bySeq.set(ev.thread_seq, ev);
    }
    const slice = [...bySeq.values()]
      .filter((e) => e.thread_seq > baseSeq && e.thread_seq <= settledSeq)
      .sort((a, b) => a.thread_seq - b.thread_seq);

    const summaryParts = [];
    for (const ev of slice) {
      if (ev.event_type === "user.message" && ev.payload?.text) {
        summaryParts.push(`User: ${String(ev.payload.text).slice(0, 160)}`);
      } else if (ev.event_type === "agent.message") {
        const t = ev.payload?.content?.text || ev.payload?.text;
        if (t) summaryParts.push(`Assistant: ${String(t).slice(0, 200)}`);
      } else if (ev.event_type === "user.custom_tool_result" || ev.event_type === "user.mcp_tool_result") {
        summaryParts.push(`ToolResult(${ev.payload?.call_id || "call"}): ${JSON.stringify(ev.payload?.output ?? ev.payload).slice(0, 160)}`);
      }
    }
    const summary =
      typeof req?.summary === "string" && req.summary.trim()
        ? req.summary.trim()
        : `[Compacted seq ${baseSeq + 1}..=${settledSeq} (${slice.length} events)]\n${summaryParts.join("\n")}`;

    const cmpEvent = {
      event_id: nextId("sevt"),
      event_type: "session.compaction",
      dedupe_key: `cmp:${baseSeq}:${settledSeq}`,
      payload: {
        from_base_seq: baseSeq,
        compacted_through_seq: settledSeq,
        compacted_events: slice.length,
        mode: "explicit_sync_compaction",
        summary,
        checkpoint: {
          cumulative_spent_steps: slice.length,
          cumulative_spent_cost_picodollars: 0,
          mcp_window_gen: 2,
          active_options: [],
        },
      },
      created_at_ms: now + 1,
    };
    try {
      const afterCmp = await casCommitCompactionBase(
        pool,
        key,
        ownerId,
        acquired.epoch,
        head.applied_seq,
        baseSeq,
        settledSeq,
        cmpEvent,
        now + 1,
      );
      const settledHead = await casSettleThread(
        pool,
        key,
        ownerId,
        acquired.epoch,
        afterCmp.applied_seq,
        afterCmp.last_input_seq,
        now + 2,
      );
      return jsonResp({
        compacted: true,
        from_base_seq: baseSeq,
        compacted_through_seq: settledSeq,
        compacted_events: slice.length,
        summary,
        head: settledHead,
      });
    } catch (err) {
      return errorResp(409, "compaction_conflict", String(err?.message || err));
    }
  }

  // 8. Thread Head + Lease Epoch inspector & Cold-Tiering Offload
  const offloadMatch = path.match(/^\/v1\/sessions\/([^/]+)\/threads\/([^/]+)\/offload$/);
  if (offloadMatch && request.method === "POST") {
    const sessionId = decodeURIComponent(offloadMatch[1]);
    const threadId = decodeURIComponent(offloadMatch[2]);
    const blobPort = resolveBlobPort(env, options);
    if (!blobPort) {
      return errorResp(
        503,
        "blob_store_not_configured",
        "Set OPENMA_S3_BUCKET + OPENMA_S3_ENDPOINT + credentials or BLOB_READ_WRITE_TOKEN to enable cold offloading",
      );
    }
    const req = await request.json().catch(() => ({}));
    const mode = String(req?.mode || "active").trim().toLowerCase();
    const head = await readThreadHead(pool, principal.workspaceId, sessionId, threadId);
    if (!head) return errorResp(404, "not_found", "thread not found");
    const key = { workspaceId: principal.workspaceId, sessionId, threadId };
    try {
      const result = await offloadThreadEvents({
        blobPort,
        head,
        mode,
        nowMs: Date.now(),
        loadHotEvents: async (afterSeq) => {
          const res = await pool.query(
            "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = $1 AND session_id = $2 AND thread_id = $3 AND thread_seq > $4 ORDER BY thread_seq ASC",
            [principal.workspaceId, sessionId, threadId, afterSeq],
          );
          return (res.rows ?? []).map(parseEventRow);
        },
        commitArchiveWatermark: (exp, next, manifestKey, isFreeze, now) =>
          casCommitArchiveWatermark(pool, key, exp, next, manifestKey, isFreeze, now),
        gcArchivedEvents: () => gcArchivedEvents(pool, key),
      });
      return jsonResp(result);
    } catch (err) {
      return errorResp(409, "offload_error", String(err?.message || err));
    }
  }

  const threadMatch = path.match(/^\/v1\/sessions\/([^/]+)\/threads\/([^/]+)$/);
  if (threadMatch && request.method === "GET") {
    const sessionId = decodeURIComponent(threadMatch[1]);
    const threadId = decodeURIComponent(threadMatch[2]);
    const head = await readThreadHead(pool, principal.workspaceId, sessionId, threadId);
    const lease = await readThreadLease(pool, principal.workspaceId, sessionId, threadId);
    if (!head) return errorResp(404, "not_found", "thread not found");
    return jsonResp({ ...head, lease });
  }

  // 9. Bonds registry
  if (path === "/v1/bonds" && request.method === "GET") {
    const res = await pool.query(
      "SELECT workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms FROM bonds WHERE workspace_id = $1 ORDER BY created_at_ms DESC, bond_id DESC",
      [principal.workspaceId],
    );
    return jsonResp({
      data: (res.rows ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        bond_id: r.bond_id,
        kind: r.kind,
        endpoint: r.endpoint,
        config: JSON.parse(r.config_json || "{}"),
        status: r.status,
        created_at_ms: Number(r.created_at_ms),
        updated_at_ms: Number(r.updated_at_ms),
      })),
    });
  }

  // 10. Fixed-point Picodollar Usage Ledger
  if (path === "/v1/usage" && request.method === "GET") {
    const sessionId = url.searchParams.get("session_id");
    const res = sessionId
      ? await pool.query(
          "SELECT workspace_id, usage_event_id, session_id, thread_id, provider, model, input_tokens, output_tokens, cost_picodollars, created_at_ms FROM usage_events WHERE workspace_id = $1 AND session_id = $2 ORDER BY created_at_ms DESC, usage_event_id DESC LIMIT 100",
          [principal.workspaceId, sessionId],
        )
      : await pool.query(
          "SELECT workspace_id, usage_event_id, session_id, thread_id, provider, model, input_tokens, output_tokens, cost_picodollars, created_at_ms FROM usage_events WHERE workspace_id = $1 ORDER BY created_at_ms DESC, usage_event_id DESC LIMIT 100",
          [principal.workspaceId],
        );
    return jsonResp({
      data: (res.rows ?? []).map((r) => ({
        workspace_id: r.workspace_id,
        usage_event_id: r.usage_event_id,
        session_id: r.session_id,
        thread_id: r.thread_id,
        provider: r.provider,
        model: r.model,
        input_tokens: Number(r.input_tokens),
        output_tokens: Number(r.output_tokens),
        cost_picodollars: Number(r.cost_picodollars),
        created_at_ms: Number(r.created_at_ms),
      })),
    });
  }

  return errorResp(404, "not_found", `route '${path}' not found`);
}
