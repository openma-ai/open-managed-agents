/**
 * Open Managed Agents v2 — Vercel Serverless Function Core Handler.
 *
 * Binds:
 *  - Pure Ring 1 Rust WASM (`openma_wasm.wasm`) compiled from `crates/openma-wasm`
 *  - Vercel Postgres / Marketplace Neon Postgres (`pg`) via exact 6 lock-free SQL CAS primitives
 *    (+ `CommitCompactionBase` guard, zero FK, zero `FOR UPDATE`, zero `pk` cursors)
 *  - Stateless step execution triggered via `@vercel/functions` `waitUntil` + `/internal/vercel/cron-tick`
 */

import crypto from "node:crypto";
import {
  casAcquireLease,
  casAppendUserEvents,
  casCommitCompactionBase,
  casCommitRunnerEvents,
  casParkThreadForCalls,
  casSettleThread,
  ensureSchema,
  ensureThread,
  getPool,
  readThreadHead,
  readThreadLease,
  withTx,
} from "./pg-cas.mjs";
import { createHttpPort } from "./http-port.mjs";
import { dispatchWasm, getWasmStats } from "./wasm-bridge.mjs";

const hostHttpPort = createHttpPort({
  maxAttempts: 3,
  defaultTimeoutMs: 55_000,
  maxInFlight: 16,
});

const SUPPORTED_WIRE_PROVIDERS = new Set([
  "anthropic",
  "openai",
  "openai-compat",
  "openai-responses",
  "gemini",
  "google",
]);

function resolveProviderCredentials(provider, env = {}, spec = {}) {
  const norm = String(provider || "local-demo").trim().toLowerCase();
  if (!SUPPORTED_WIRE_PROVIDERS.has(norm)) return null;
  if (norm === "anthropic") {
    const apiKey = env.ANTHROPIC_API_KEY?.trim();
    return apiKey
      ? { provider: "anthropic", apiKey, baseUrl: spec?.base_url || env.ANTHROPIC_BASE_URL?.trim() || null }
      : null;
  }
  if (norm === "openai" || norm === "openai-responses") {
    const apiKey = env.OPENAI_API_KEY?.trim();
    return apiKey
      ? { provider: norm, apiKey, baseUrl: spec?.base_url || env.OPENAI_BASE_URL?.trim() || null }
      : null;
  }
  if (norm === "openai-compat") {
    const apiKey = (env.OPENAI_COMPAT_API_KEY || env.OPENAI_API_KEY)?.trim();
    return apiKey
      ? {
          provider: "openai-compat",
          apiKey,
          baseUrl:
            spec?.base_url ||
            env.OPENAI_COMPAT_BASE_URL?.trim() ||
            env.OPENAI_BASE_URL?.trim() ||
            null,
        }
      : null;
  }
  const apiKey = (env.GEMINI_API_KEY || env.GOOGLE_API_KEY)?.trim();
  return apiKey
    ? { provider: "gemini", apiKey, baseUrl: spec?.base_url || env.GEMINI_BASE_URL?.trim() || null }
    : null;
}

function buildProjectedBelief(threadId, events, promptText, budget, spec = {}) {
  const projectedContext = {
    last_user_prompt: promptText,
    events: events.slice(-64).map((e) => ({ type: e.event_type, payload: e.payload })),
  };
  if (typeof spec?.system_prompt === "string" && spec.system_prompt.trim()) {
    projectedContext.system_prompt = spec.system_prompt;
  }
  return {
    thread_id: threadId,
    history_watermark: events.length > 0 ? events[events.length - 1].thread_seq : 0,
    active_options: [],
    ambiguous_unreconciled: false,
    projected_context: projectedContext,
    remaining_budget: budget,
  };
}

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
  "access-control-allow-headers": "content-type,x-api-key,authorization,idempotency-key,x-openma-workspace",
};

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

/**
 * Executes a single stateless POMDP controller step against PostgreSQL using:
 *  CAS #1 (acquire_lease) ->
 *  Ring 1 WASM `build_llm_request` + thin host `fetch()` + WASM `parse_llm_response` (or `local-demo`) ->
 *  Ring 1 WASM `reduce_stateless_step` ->
 *  CAS #4 (commit_runner_events) ->
 *  CAS #5 (settle_thread) OR CAS #6 Cold Hibernation (`park_thread_for_calls` on tool calls).
 */
export async function executeStatelessControllerStep(pool, target, runtimeOpts = {}) {
  const env = runtimeOpts.env || process.env;
  const fetchImpl = runtimeOpts.fetchImpl || globalThis.fetch;
  const key = {
    workspaceId: target.workspace_id || "default",
    sessionId: target.session_id,
    threadId: target.thread_id || "main",
  };
  const nowMs = Date.now();
  await ensureThread(pool, key.workspaceId, key.sessionId, key.threadId, nowMs);

  const head = await readThreadHead(pool, key.workspaceId, key.sessionId, key.threadId);
  const lease = await readThreadLease(pool, key.workspaceId, key.sessionId, key.threadId);
  if (!head || !lease) return { skipped: "missing_thread" };
  if (head.phase !== "idle" || head.last_input_seq <= head.consumed_input_seq) {
    return { skipped: "quiescent", phase: head.phase };
  }

  const ownerId = `vercel_ctrl_${crypto.randomUUID().slice(0, 8)}`;
  const acquired = await casAcquireLease(pool, key, lease.epoch, ownerId, nowMs, 30_000);
  if (!acquired) {
    return { skipped: "lease_busy" };
  }

  // Load session + bound agent version metadata
  const metaRes = await pool.query(
    "SELECT s.config_json, v.provider, v.model, v.spec_json FROM sessions s JOIN agent_versions v ON s.workspace_id = v.workspace_id AND s.agent_id = v.agent_id AND s.agent_version = v.version WHERE s.workspace_id = $1 AND s.session_id = $2",
    [key.workspaceId, key.sessionId],
  );
  const metaRow = metaRes.rows?.[0] || null;
  const agentProvider = metaRow?.provider || "local-demo";
  const agentModel = metaRow?.model || "local-demo-v2";
  let agentSpec = {};
  let sessionConfig = {};
  try {
    agentSpec = JSON.parse(metaRow?.spec_json || "{}");
  } catch {
    agentSpec = {};
  }
  try {
    sessionConfig = JSON.parse(metaRow?.config_json || "{}");
  } catch {
    sessionConfig = {};
  }
  const shieldLevel = ["ReadOnly", "AskBeforeMutate", "Standard"].includes(
    sessionConfig.shield_level,
  )
    ? sessionConfig.shield_level
    : "AskBeforeMutate";

  // Load thread events ordered strictly by contiguous thread_seq (never physical pk!)
  const rowsRes = await pool.query(
    "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = $1 AND session_id = $2 AND thread_id = $3 AND thread_seq >= $4 ORDER BY thread_seq ASC",
    [key.workspaceId, key.sessionId, key.threadId, head.base_seq],
  );
  const events = (rowsRes.rows ?? []).map(parseEventRow);
  const lastUserMsg = [...events].reverse().find((e) => e.event_type === "user.message");
  const promptText =
    typeof lastUserMsg?.payload?.text === "string"
      ? lastUserMsg.payload.text
      : JSON.stringify(lastUserMsg?.payload ?? {});

  const budget = {
    max_steps: Number(sessionConfig.max_steps || 16),
    spent_steps: 0,
    max_cost_picodollars: Number(sessionConfig.max_cost_picodollars || 5_000_000_000),
    spent_cost_picodollars: 0,
  };
  const belief = buildProjectedBelief(key.threadId, events, promptText, budget, agentSpec);

  // Use Ring 1 WASM Sans-I/O LLM codec + thin host fetch() when real provider credentials exist;
  // fall back cleanly to deterministic local-demo when provider is local-demo or key is unset.
  const creds = resolveProviderCredentials(agentProvider, env, agentSpec);
  let proposal;
  let usageProvider = agentProvider;
  let usageModel = agentModel;
  let inputTokens = Math.max(1, Math.ceil(promptText.length / 4));
  let outputTokens = 16;
  let cacheReadTokens = 0;
  let cacheCreationTokens = 0;
  let costPicodollars = 0;
  let llmMode = "local_demo_fallback";
  let wasmCodecMs = 0;

  if (creds) {
    const turn = await hostHttpPort.executeWasmHttpCall({
      dispatchWasm,
      fetchImpl,
      buildRequest: {
        op: "build_llm_request",
        config: {
          provider: creds.provider,
          model: agentModel,
          api_key: creds.apiKey,
          base_url: creds.baseUrl,
          stream: agentSpec.stream !== false,
          max_tokens: Number(agentSpec.max_tokens || 2048),
        },
        belief,
      },
      parseRequest: ({ contentType, body }) => ({
        op: "parse_llm_response",
        provider: creds.provider,
        model: agentModel,
        step_index: 0,
        belief,
        content_type: contentType,
        body,
      }),
    });
    proposal = turn.proposal;
    usageProvider = creds.provider;
    usageModel = agentModel;
    inputTokens = Number(turn.input_tokens || 0);
    outputTokens = Number(turn.output_tokens || 0);
    cacheReadTokens = Number(turn.cache_read_input_tokens || 0);
    cacheCreationTokens = Number(turn.cache_creation_input_tokens || 0);
    costPicodollars = Number(turn.cost_picodollars || 0);
    wasmCodecMs = Number(turn.wasm_codec_ms || 0);
    llmMode = "wasm_wire_provider";
  } else {
    const demoText = `Vercel Serverless (openma_wasm.wasm, Postgres 6-CAS epoch=${acquired.epoch}) processed: ${promptText}`;
    outputTokens = Math.max(1, Math.ceil(demoText.length / 4));
    proposal = {
      Terminate: {
        output: { text: demoText },
      },
    };
  }

  // Invoke pure Ring 1 Rust WASM POMDP shielded loop reducer!
  const { parsed: wasmStep, elapsedMs: wasmStepMs } = dispatchWasm({
    op: "reduce_stateless_step",
    episode_id: `${key.sessionId}:${key.threadId}`,
    lease_epoch: acquired.epoch,
    shield_level: shieldLevel,
    budget,
    history: {
      thread_id: key.threadId,
      entries: events.slice(-16).map((e) => ({
        seq: e.thread_seq,
        action: null,
        observation: {
          Deterministic: {
            action_id: e.event_id,
            payload: e.payload,
            cost_picodollars: 0,
          },
        },
      })),
    },
    priors: {
      memory_mounts: [],
      available_options: [],
    },
    proposal,
  });

  if (!wasmStep.ok) {
    throw new Error(`WASM reduce_stateless_step failed: ${wasmStep.error}`);
  }

  const transition = wasmStep.result || {};
  const turnId = nextId("turn");
  const commitNow = Date.now();

  // Record integer picodollar usage event (zero float!) before committing
  await pool.query(
    "INSERT INTO usage_events (workspace_id, usage_event_id, session_id, thread_id, provider, model, input_tokens, output_tokens, cost_picodollars, created_at_ms) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)",
    [
      key.workspaceId,
      nextId("uevt"),
      key.sessionId,
      key.threadId,
      usageProvider,
      usageModel,
      inputTokens,
      outputTokens,
      costPicodollars,
      commitNow + 1,
    ],
  );

  // Branch A: Admitted tool call(s) -> commit agent.tool_use / agent.mcp_tool_use + Cold Hibernate (CAS #6)
  if (transition.kind === "dispatch_action" || transition.kind === "dispatch_bundle") {
    const actions =
      transition.kind === "dispatch_action" ? [transition.action] : transition.actions || [];
    const runnerEvents = [
      {
        event_id: nextId("sevt"),
        event_type: "session.status_running",
        payload: {
          epoch: acquired.epoch,
          owner_id: ownerId,
          runtime: "openma-vercel-wasm",
          llm_mode: llmMode,
          provider: usageProvider,
          model: usageModel,
          turn_id: turnId,
        },
        created_at_ms: commitNow,
      },
      ...actions.map((act, idx) => ({
        event_id: nextId("sevt"),
        event_type: act.kind === "mcp_call" ? "agent.mcp_tool_use" : "agent.tool_use",
        payload: {
          call_id: act.id,
          tool_name: act.kind,
          effect_class: act.effect_class,
          params: act.params,
          turn_id: turnId,
          lease_epoch: acquired.epoch,
          owner_id: ownerId,
        },
        created_at_ms: commitNow + 1 + idx,
      })),
    ];

    const { head: afterCommit, events: committedEvents } = await casCommitRunnerEvents(
      pool,
      key,
      ownerId,
      acquired.epoch,
      runnerEvents,
      {
        expectedAppliedSeq: head.applied_seq,
        nextConsumedInputSeq: head.last_input_seq,
        nextPhase: "running",
        nextReadyKind: "none",
        nextWakeAtMs: null,
        nextOpenCallsCount: actions.length,
        nextActiveTurnId: turnId,
        nowMs: commitNow + actions.length + 1,
      },
    );

    const parked = await casParkThreadForCalls(
      pool,
      key,
      ownerId,
      acquired.epoch,
      afterCommit.applied_seq,
      head.last_input_seq,
      actions.length,
      commitNow + actions.length + 2,
    );

    return {
      committed: committedEvents.length,
      epoch: acquired.epoch,
      llm_mode: llmMode,
      provider: usageProvider,
      model: usageModel,
      parked_for_calls: actions.length,
      phase: parked.phase,
      cost_picodollars: costPicodollars,
      wasm_codec_ms: wasmCodecMs,
      wasm_dispatch_ms: wasmStepMs,
      applied_seq: parked.applied_seq,
    };
  }

  // Branch B: Shield suspended for authorization / assistance -> Cold Hibernate (CAS #6)
  if (transition.kind === "suspend") {
    const runnerEvents = [
      {
        event_id: nextId("sevt"),
        event_type: "session.status_running",
        payload: {
          epoch: acquired.epoch,
          owner_id: ownerId,
          runtime: "openma-vercel-wasm",
          llm_mode: llmMode,
          turn_id: turnId,
        },
        created_at_ms: commitNow,
      },
      {
        event_id: nextId("sevt"),
        event_type: "agent.tool_confirmation_requested",
        payload: {
          reason: transition.reason,
          proposal,
          turn_id: turnId,
          lease_epoch: acquired.epoch,
        },
        created_at_ms: commitNow + 1,
      },
    ];
    const { head: afterCommit, events: committedEvents } = await casCommitRunnerEvents(
      pool,
      key,
      ownerId,
      acquired.epoch,
      runnerEvents,
      {
        expectedAppliedSeq: head.applied_seq,
        nextConsumedInputSeq: head.last_input_seq,
        nextPhase: "running",
        nextReadyKind: "none",
        nextWakeAtMs: null,
        nextOpenCallsCount: 1,
        nextActiveTurnId: turnId,
        nowMs: commitNow + 2,
      },
    );
    const parked = await casParkThreadForCalls(
      pool,
      key,
      ownerId,
      acquired.epoch,
      afterCommit.applied_seq,
      head.last_input_seq,
      1,
      commitNow + 3,
    );
    return {
      committed: committedEvents.length,
      epoch: acquired.epoch,
      llm_mode: llmMode,
      suspended: transition.reason,
      parked_for_calls: 1,
      phase: parked.phase,
      cost_picodollars: costPicodollars,
      wasm_codec_ms: wasmCodecMs,
      wasm_dispatch_ms: wasmStepMs,
      applied_seq: parked.applied_seq,
    };
  }

  // Branch C: Completed text response (or Shield Halt) -> commit agent.message + settle thread
  const completedText =
    transition.kind === "halt"
      ? `Shield halted step: ${JSON.stringify(transition.violation)}`
      : transition.output?.text ||
        transition.Completed?.output?.text ||
        `Vercel Serverless WASM processed: ${promptText}`;

  const renderedText =
    llmMode === "wasm_wire_provider"
      ? completedText
      : `${completedText} [wasm=${wasmStepMs}ms]`;

  const runnerEvents = [
    {
      event_id: nextId("sevt"),
      event_type: "session.status_running",
      payload: {
        epoch: acquired.epoch,
        owner_id: ownerId,
        runtime: "openma-vercel-wasm",
        llm_mode: llmMode,
        provider: usageProvider,
        model: usageModel,
        turn_id: turnId,
      },
      created_at_ms: commitNow,
    },
    {
      event_id: nextId("sevt"),
      event_type: "agent.message",
      payload: {
        content: {
          text: renderedText,
        },
        llm_mode: llmMode,
        provider: usageProvider,
        model: usageModel,
        usage: {
          input_tokens: inputTokens,
          output_tokens: outputTokens,
          cache_read_input_tokens: cacheReadTokens,
          cache_creation_input_tokens: cacheCreationTokens,
          cost_picodollars: costPicodollars,
        },
        wasm_codec_ms: wasmCodecMs,
        wasm_dispatch_ms: wasmStepMs,
        wasm_verdict: transition,
        lease_epoch: acquired.epoch,
        owner_id: ownerId,
      },
      created_at_ms: commitNow + 1,
    },
    {
      event_id: nextId("sevt"),
      event_type: "session.status_idle",
      payload: {
        epoch: acquired.epoch,
        owner_id: ownerId,
        turn_id: turnId,
      },
      created_at_ms: commitNow + 2,
    },
  ];

  const { head: afterCommit, events: committedEvents } = await casCommitRunnerEvents(
    pool,
    key,
    ownerId,
    acquired.epoch,
    runnerEvents,
    {
      expectedAppliedSeq: head.applied_seq,
      nextConsumedInputSeq: head.last_input_seq,
      nextPhase: "running",
      nextReadyKind: "none",
      nextWakeAtMs: null,
      nextOpenCallsCount: 0,
      nextActiveTurnId: turnId,
      nowMs: commitNow + 2,
    },
  );

  const settled = await casSettleThread(
    pool,
    key,
    ownerId,
    acquired.epoch,
    afterCommit.applied_seq,
    head.last_input_seq,
    commitNow + 3,
  );

  return {
    committed: committedEvents.length,
    epoch: acquired.epoch,
    llm_mode: llmMode,
    provider: usageProvider,
    model: usageModel,
    cost_picodollars: costPicodollars,
    wasm_codec_ms: wasmCodecMs,
    wasm_dispatch_ms: wasmStepMs,
    applied_seq: settled.applied_seq,
  };
}

export async function handleRequest(request, options = {}) {
  const env = options.env || process.env;
  const scheduleBackground = options.waitUntil || null;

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

    return jsonResp({
      status: dbStatus.configured && !dbStatus.connected ? "degraded" : "ok",
      version: "2.0.0-alpha.0",
      runtime: "openma-vercel-serverless",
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

  // 3. Cron tick endpoint (Vercel Cron or manual operator tick)
  if (path === "/internal/vercel/cron-tick" && (request.method === "GET" || request.method === "POST")) {
    const cronSecret = env.CRON_SECRET?.trim();
    const bearer = request.headers.get("authorization")?.replace(/^Bearer\s+/i, "").trim() || "";
    const principal = requireAuth(request, env);
    if (cronSecret && bearer !== cronSecret && !principal) {
      return errorResp(401, "unauthorized", "Missing valid CRON_SECRET or x-api-key");
    }
    if (!cronSecret && !principal) {
      return errorResp(401, "unauthorized", "Missing valid x-api-key");
    }

    const nowMs = Date.now();
    const readyRes = await pool.query(
      "SELECT workspace_id, session_id, thread_id FROM session_threads WHERE phase = 'idle' AND (ready_kind = 'immediate' OR (ready_kind = 'delayed' AND wake_at_ms <= $1)) ORDER BY updated_at_ms ASC LIMIT 16",
      [nowMs],
    );
    const processed = [];
    for (const row of readyRes.rows ?? []) {
      const outcome = await executeStatelessControllerStep(pool, row, {
        env,
        fetchImpl: options.fetchImpl || globalThis.fetch,
      });
      processed.push({
        workspace_id: row.workspace_id,
        session_id: row.session_id,
        thread_id: row.thread_id,
        outcome,
      });
    }
    return jsonResp({
      ok: true,
      claimed: processed.length,
      processed,
    });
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

      // Kick stateless Ring 1 WASM Controller step via Vercel `waitUntil` (non-blocking ingress!)
      // or inline if caller explicitly requested `?sync=1`.
      let stepResult = null;
      const syncMode = url.searchParams.get("sync") === "1";
      const stepPromise = executeStatelessControllerStep(
        pool,
        {
          workspace_id: key.workspaceId,
          session_id: key.sessionId,
          thread_id: key.threadId,
        },
        {
          env,
          fetchImpl: options.fetchImpl || globalThis.fetch,
        },
      );

      if (syncMode || !scheduleBackground) {
        stepResult = await stepPromise;
      } else {
        scheduleBackground(stepPromise);
      }

      return jsonResp(
        {
          head: appendResult.head,
          events: appendResult.events,
          dispatch_mode: syncMode || !scheduleBackground ? "inline_stateless_step" : "vercel_wait_until",
          step: stepResult,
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

      let rows = [];
      if (threadId) {
        const afterSeq = Number(
          url.searchParams.get("after_seq") ?? watermarks[threadId] ?? 0,
        );
        if (afterSeq > 0) watermarks = { ...watermarks, [threadId]: afterSeq };
        const res = await pool.query(
          "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = $1 AND session_id = $2 AND thread_id = $3 AND thread_seq > $4 ORDER BY thread_seq ASC",
          [principal.workspaceId, sessionId, threadId, afterSeq],
        );
        rows = (res.rows ?? []).map(parseEventRow);
      } else {
        const res = await pool.query(
          "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = $1 AND session_id = $2 ORDER BY created_at_ms ASC, thread_id ASC, thread_seq ASC, event_id ASC",
          [principal.workspaceId, sessionId],
        );
        rows = (res.rows ?? [])
          .map(parseEventRow)
          .filter((ev) => ev.thread_seq > Number(watermarks[ev.thread_id] ?? 0));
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
    const res = await pool.query(
      "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = $1 AND session_id = $2 ORDER BY created_at_ms ASC, thread_id ASC, thread_seq ASC, event_id ASC",
      [principal.workspaceId, sessionId],
    );
    const events = (res.rows ?? [])
      .map(parseEventRow)
      .filter((ev) => ev.thread_seq > Number(watermarks[ev.thread_id] ?? 0));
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

  // 8. Thread Head + Lease Epoch inspector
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
