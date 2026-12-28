/**
 * Open Managed Agents v2 — Vercel Controller Execution Plane (`--role=controller`).
 *
 * Strictly decoupled from the API Ingress Plane (`src/handler.mjs`, `--role=api`):
 *  - Acquires fenced PostgreSQL lease (CAS #1)
 *  - Invokes pure Ring 1 Rust WASM (`openma_wasm.wasm`) + pooled Ring 3 `HttpPort`
 *  - Commits runner events (CAS #4) and either settles (CAS #5) or Cold-Hibernates
 *    for tool calls / authorization (CAS #6, releasing lease immediately)
 *  - Self-drains concurrent steering inputs (`settled.ready_kind === 'immediate'`, bounded)
 *  - Exposes standalone HTTP RPC handler (`handleControllerRequest`) for `api/controller.mjs`,
 *    QStash, Vercel Queues, or cron liveness recovery (`/internal/controller/tick`).
 */

import crypto from "node:crypto";
import {
  decodeStoredEventPayload,
  externalizeEventPayloads,
  readColdThreadEvents,
  registerDefaultWasmDispatcher,
  resolveBlobPort,
  resolveClaimCheckThreshold,
} from "./blob-port.mjs";
import { createHttpPort } from "./http-port.mjs";
import {
  casAcquireLease,
  casCommitRunnerEvents,
  casParkThreadForCalls,
  casSettleThread,
  ensureSchema,
  ensureThread,
  getPool,
  readThreadHead,
  readThreadLease,
} from "./pg-cas.mjs";
import { dispatchWasm } from "./wasm-bridge.mjs";

registerDefaultWasmDispatcher(dispatchWasm);

export const controllerHttpPort = createHttpPort({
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

function nextId(prefix) {
  return `${prefix}_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`;
}

function parseEventRow(row) {
  let payload = {};
  try {
    payload = decodeStoredEventPayload(row.payload_json, { dispatchWasm });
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

export function resolveProviderCredentials(provider, env = {}, spec = {}) {
  const norm = String(provider || "local-demo").trim().toLowerCase();
  if (!SUPPORTED_WIRE_PROVIDERS.has(norm)) return null;
  if (norm === "anthropic") {
    const apiKey = env.ANTHROPIC_API_KEY?.trim();
    return apiKey
      ? {
          provider: "anthropic",
          apiKey,
          baseUrl: spec?.base_url || env.ANTHROPIC_BASE_URL?.trim() || null,
        }
      : null;
  }
  if (norm === "openai" || norm === "openai-responses") {
    const apiKey = env.OPENAI_API_KEY?.trim();
    return apiKey
      ? {
          provider: norm,
          apiKey,
          baseUrl: spec?.base_url || env.OPENAI_BASE_URL?.trim() || null,
        }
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
    ? {
        provider: "gemini",
        apiKey,
        baseUrl: spec?.base_url || env.GEMINI_BASE_URL?.trim() || null,
      }
    : null;
}

export function buildProjectedBelief(threadId, events, promptText, budget, spec = {}) {
  const latestCompaction = [...events].reverse().find((e) => e.event_type === "session.compaction");
  const activeEvents = events.filter((e) => e.event_type !== "session.compaction");
  const projectedContext = {
    last_user_prompt: promptText,
    events: activeEvents.slice(-64).map((e) => ({ type: e.event_type, payload: e.payload })),
  };
  if (typeof latestCompaction?.payload?.summary === "string" && latestCompaction.payload.summary) {
    projectedContext.compaction_summary = latestCompaction.payload.summary;
  }
  if (latestCompaction?.payload?.checkpoint) {
    projectedContext.compaction_checkpoint = latestCompaction.payload.checkpoint;
  }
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

/**
 * Executes ONE stateless POMDP controller step against PostgreSQL using:
 *  CAS #1 (acquire_lease) ->
 *  Ring 1 WASM `build_llm_request` + pooled `HttpPort` + WASM `parse_llm_response` (or `local-demo`) ->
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
  if (
    head.phase !== "idle" ||
    (head.ready_kind === "none" && head.last_input_seq <= head.consumed_input_seq)
  ) {
    return { skipped: "quiescent", phase: head.phase };
  }

  const ownerId = `vercel_ctrl_${crypto.randomUUID().slice(0, 8)}`;
  const acquired = await casAcquireLease(pool, key, lease.epoch, ownerId, nowMs, 30_000);
  if (!acquired) {
    return { skipped: "lease_busy" };
  }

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

  const blobPort = resolveBlobPort(env, runtimeOpts);
  const bySeq = new Map();
  let coldHydratedSegments = 0;
  let hotAfterSeq = head.base_seq;
  if (blobPort && head.archived_seq > head.base_seq && head.archive_manifest_key) {
    const cold = await readColdThreadEvents({
      blobPort,
      head,
      afterSeq: head.base_seq,
      dispatchWasm,
    });
    coldHydratedSegments = cold.coldSegmentsFetched;
    for (const ev of cold.events) bySeq.set(Number(ev.thread_seq), ev);
    hotAfterSeq = Math.max(head.base_seq, head.archived_seq);
  }
  const rowsRes = await pool.query(
    "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = $1 AND session_id = $2 AND thread_id = $3 AND thread_seq > $4 ORDER BY thread_seq ASC",
    [key.workspaceId, key.sessionId, key.threadId, hotAfterSeq],
  );
  for (const row of rowsRes.rows ?? []) {
    const ev = parseEventRow(row);
    bySeq.set(ev.thread_seq, ev);
  }
  const events = [...bySeq.values()].sort((a, b) => a.thread_seq - b.thread_seq);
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
    const turn = await controllerHttpPort.executeWasmHttpCall({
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

  // Branch A: Admitted tool call(s) -> commit + Cold Hibernate (CAS #6)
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
          runtime: "openma-vercel-controller",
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
          name: act.kind,
          tool_name: act.kind,
          effect_class: act.effect_class,
          input: act.params,
          params: act.params,
          llm_mode: llmMode,
          provider: usageProvider,
          model: usageModel,
          cold_hydrated_segments: coldHydratedSegments,
          usage: {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cache_read_input_tokens: cacheReadTokens,
            cache_creation_input_tokens: cacheCreationTokens,
            cost_picodollars: costPicodollars,
          },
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
      ready_kind: parked.ready_kind,
      cost_picodollars: costPicodollars,
      wasm_codec_ms: wasmCodecMs,
      wasm_dispatch_ms: wasmStepMs,
      applied_seq: parked.applied_seq,
    };
  }

  // Branch B: Shield suspended for authorization -> Cold Hibernate (CAS #6)
  if (transition.kind === "suspend") {
    const runnerEvents = [
      {
        event_id: nextId("sevt"),
        event_type: "session.status_running",
        payload: {
          epoch: acquired.epoch,
          owner_id: ownerId,
          runtime: "openma-vercel-controller",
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
      ready_kind: parked.ready_kind,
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
        runtime: "openma-vercel-controller",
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
        cold_hydrated_segments: coldHydratedSegments,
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

  const claimCheckBytes = blobPort
    ? resolveClaimCheckThreshold(env, runtimeOpts.claimCheckThresholdBytes)
    : null;
  const { events: compactRunnerEvents } =
    blobPort && claimCheckBytes
      ? await externalizeEventPayloads({
          blobPort,
          workspaceId: key.workspaceId,
          sessionId: key.sessionId,
          threadId: key.threadId,
          events: runnerEvents,
          thresholdBytes: claimCheckBytes,
          dispatchWasm,
        })
      : { events: runnerEvents };

  const { head: afterCommit, events: committedEvents } = await casCommitRunnerEvents(
    pool,
    key,
    ownerId,
    acquired.epoch,
    compactRunnerEvents,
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
    phase: settled.phase,
    ready_kind: settled.ready_kind,
    cost_picodollars: costPicodollars,
    wasm_codec_ms: wasmCodecMs,
    wasm_dispatch_ms: wasmStepMs,
    applied_seq: settled.applied_seq,
  };
}

/**
 * Bounded self-draining steering loop: if concurrent user inputs arrive while a step is
 * executing, `casSettleThread` preserves `ready_kind === "immediate"` (INV-S1); this loop
 * immediately drains follow-up turns (up to `maxSteps`) without waiting for an external cron tick.
 */
export async function drainStatelessControllerSteps(pool, target, runtimeOpts = {}) {
  const maxSteps = Math.max(1, Math.min(8, Number(runtimeOpts.maxSteps || 4)));
  let lastOutcome = null;
  let stepsExecuted = 0;

  for (let i = 0; i < maxSteps; i += 1) {
    const outcome = await executeStatelessControllerStep(pool, target, runtimeOpts);
    lastOutcome = outcome;
    if (outcome?.skipped) {
      break;
    }
    stepsExecuted += 1;
    if (outcome?.phase !== "idle" || outcome?.ready_kind !== "immediate") {
      break;
    }
  }

  return {
    ...(lastOutcome || { skipped: "no_steps" }),
    steps_executed: stepsExecuted,
  };
}

/**
 * Scans ready threads in PostgreSQL (`phase = 'idle'` and immediate or due delayed wake)
 * and drains each one. Used by `/internal/controller/tick` & `/internal/vercel/cron-tick`.
 */
export async function tickReadyThreads(pool, runtimeOpts = {}) {
  const nowMs = Date.now();
  const limit = Math.max(1, Math.min(32, Number(runtimeOpts.limit || 16)));
  const readyRes = await pool.query(
    "SELECT workspace_id, session_id, thread_id FROM session_threads WHERE phase = 'idle' AND ready_kind IN ('immediate', 'delayed') AND wake_at_ms <= $1 ORDER BY wake_at_ms ASC, thread_id ASC LIMIT $2",
    [nowMs, limit],
  );
  const processed = [];
  for (const row of readyRes.rows ?? []) {
    const outcome = await drainStatelessControllerSteps(pool, row, runtimeOpts);
    processed.push({
      workspace_id: row.workspace_id,
      session_id: row.session_id,
      thread_id: row.thread_id,
      outcome,
    });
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
 * Supports:
 *  - `POST /api/controller` or `POST /internal/controller/step`: drain one target thread
 *  - `GET|POST /internal/controller/tick` or `/internal/vercel/cron-tick`: liveness recovery tick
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
