/**
 * Open Managed Agents v2 — Live Cloudflare Workers Pareto Optimum Shell (ADR 0019).
 *
 * Binds:
 *  - Pure Ring 1 Rust WASM (`openma_wasm.wasm`) via static Cloudflare precompiled import
 *  - Cloudflare D1 (`env.DB`) with atomic `db.batch()` 6-CAS primitives (zero FK, zero `pk` cursors)
 *  - `SessionDO` (SQLite Durable Object + `alarm()` liveness fallback; zero WebSocket)
 *  - `COMPUTE_OFFLOAD` Cloudflare Queue (`max_batch_size = 1` CPU-only POMDP offload)
 *  - Uniform CMA HTTP + SSE + opaque `page`/`next_page` watermark cursors
 */

import {
  offloadThreadEvents,
  readColdThreadEvents,
  resolveBlobPort,
} from "./blob-port.mjs";
import {
  casAcquireLease,
  casAppendUserEvents,
  casCommitArchiveWatermark,
  casCommitRunnerEvents,
  casParkThreadForCalls,
  casSettleThread,
  ensureThread,
  gcArchivedEvents,
  readThreadHead,
  readThreadLease,
} from "./d1-cas.mjs";
import { createHttpPort } from "./http-port.mjs";
import { createCloudflareWakeupPort } from "./wakeup-port.mjs";
import { dispatchWasm, getWasmStats } from "./wasm-bridge.mjs";

// Cloudflare Workers allows up to 6 concurrent outbound subrequests per request;
// cap isolate HttpPort concurrency at 5 to leave headroom for D1/DO coordination.
const hostHttpPort = createHttpPort({
  maxAttempts: 3,
  defaultTimeoutMs: 25_000,
  maxInFlight: 5,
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

function compareSessionEvents(a, b) {
  if (a.created_at_ms !== b.created_at_ms) return a.created_at_ms - b.created_at_ms;
  if (a.thread_id !== b.thread_id) return a.thread_id < b.thread_id ? -1 : 1;
  if (a.thread_seq !== b.thread_seq) return a.thread_seq - b.thread_seq;
  return a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0;
}

async function readSessionEventsViaHeadsD1(
  db,
  workspaceId,
  sessionId,
  watermarks,
  perThreadCap,
  { blobPort = null, typeSet = null } = {},
) {
  const { results: threads } = await db
    .prepare(
      "SELECT thread_id, applied_seq, base_seq, archived_seq, archive_manifest_key FROM session_threads WHERE workspace_id = ? AND session_id = ? ORDER BY thread_id ASC",
    )
    .bind(workspaceId, sessionId)
    .all();
  if (!threads || threads.length === 0) {
    const { results } = await db
      .prepare(
        "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? ORDER BY created_at_ms ASC, thread_id ASC, thread_seq ASC, event_id ASC",
      )
      .bind(workspaceId, sessionId)
      .all();
    return (results ?? [])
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
      const cold = await readColdThreadEvents({ blobPort, head: t, afterSeq, typeSet });
      for (const ev of cold.events) bySeq.set(Number(ev.thread_seq), ev);
      hotAfterSeq = Math.max(afterSeq, archivedSeq);
    }
    if (hotAfterSeq < appliedSeq) {
      const { results } = await db
        .prepare(
          "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC LIMIT ?",
        )
        .bind(workspaceId, sessionId, tid, hotAfterSeq, perThreadCap)
        .all();
      for (const row of results ?? []) {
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

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
  "access-control-allow-headers": "content-type,x-api-key,authorization,idempotency-key",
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
    workspaceId: request.headers.get("x-openma-workspace")?.trim() || "default",
    subjectId: "cf-operator",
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
 * Executes a single stateless POMDP compute offload step (runs inside CF Queue consumer
 * with `max_batch_size = 1`, zero DO wall-clock Duration hold!).
 *
 * Uses Ring 1 `openma_wasm.wasm` (`build_llm_request` / `parse_llm_response` /
 * `reduce_stateless_step`) + thin host `fetch()` for real Anthropic / OpenAI / Gemini
 * providers, with automatic Cold Hibernation (`casParkThreadForCalls`) on tool calls.
 */
async function executeStatelessOffloadStep(env, msg) {
  const key = {
    workspaceId: msg.workspace_id || "default",
    sessionId: msg.session_id,
    threadId: msg.thread_id || "main",
  };
  const nowMs = Date.now();
  await ensureThread(env.DB, key.workspaceId, key.sessionId, key.threadId, nowMs);

  const head = await readThreadHead(env.DB, key.workspaceId, key.sessionId, key.threadId);
  const lease = await readThreadLease(env.DB, key.workspaceId, key.sessionId, key.threadId);
  if (!head || !lease) return { skipped: "missing_thread" };
  if (head.phase !== "idle" || Number(head.last_input_seq) <= Number(head.consumed_input_seq)) {
    return { skipped: "quiescent", phase: head.phase };
  }

  const ownerId = `cf_queue_${crypto.randomUUID().slice(0, 8)}`;
  const acquired = await casAcquireLease(
    env.DB,
    key,
    Number(lease.epoch),
    ownerId,
    nowMs,
    30_000,
  );
  if (!acquired) {
    return { skipped: "lease_busy" };
  }

  const metaRow = await env.DB.prepare(
    "SELECT s.config_json, v.provider, v.model, v.spec_json FROM sessions s JOIN agent_versions v ON s.workspace_id = v.workspace_id AND s.agent_id = v.agent_id AND s.agent_version = v.version WHERE s.workspace_id = ? AND s.session_id = ?",
  )
    .bind(key.workspaceId, key.sessionId)
    .first();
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

  // Load active uncompacted thread events (`thread_seq > base_seq`, zero pk!)
  const { results: rawRows } = await env.DB.prepare(
    "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC",
  )
    .bind(key.workspaceId, key.sessionId, key.threadId, Number(head.base_seq || 0))
    .all();
  const events = (rawRows ?? []).map(parseEventRow);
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
    const turn = await hostHttpPort.executeWasmHttpCall({
      dispatchWasm,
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
    const demoText = `Cloudflare Workers Edge (openma_wasm.wasm, D1 batch CAS epoch=${acquired.epoch}) processed: ${promptText}`;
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

  await env.DB.prepare(
    "INSERT INTO usage_events (workspace_id, usage_event_id, session_id, thread_id, provider, model, input_tokens, output_tokens, cost_picodollars, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(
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
    )
    .run();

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
          runtime: "cloudflare-workers-wasm",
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
      env.DB,
      key,
      ownerId,
      acquired.epoch,
      runnerEvents,
      {
        expectedAppliedSeq: Number(head.applied_seq),
        nextConsumedInputSeq: Number(head.last_input_seq),
        nextPhase: "running",
        nextReadyKind: "none",
        nextWakeAtMs: null,
        nextOpenCallsCount: actions.length,
        nextActiveTurnId: turnId,
        nowMs: commitNow + actions.length + 1,
      },
    );

    const parked = await casParkThreadForCalls(
      env.DB,
      key,
      ownerId,
      acquired.epoch,
      Number(afterCommit.applied_seq),
      Number(head.last_input_seq),
      actions.length,
      commitNow + actions.length + 2,
    );

    return {
      committed: committedEvents.length,
      epoch: acquired.epoch,
      llm_mode: llmMode,
      parked_for_calls: actions.length,
      phase: parked.phase,
      cost_picodollars: costPicodollars,
      wasm_codec_ms: wasmCodecMs,
      wasm_dispatch_ms: wasmStepMs,
      applied_seq: Number(parked.applied_seq),
    };
  }

  if (transition.kind === "suspend") {
    const runnerEvents = [
      {
        event_id: nextId("sevt"),
        event_type: "session.status_running",
        payload: {
          epoch: acquired.epoch,
          owner_id: ownerId,
          runtime: "cloudflare-workers-wasm",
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
      env.DB,
      key,
      ownerId,
      acquired.epoch,
      runnerEvents,
      {
        expectedAppliedSeq: Number(head.applied_seq),
        nextConsumedInputSeq: Number(head.last_input_seq),
        nextPhase: "running",
        nextReadyKind: "none",
        nextWakeAtMs: null,
        nextOpenCallsCount: 1,
        nextActiveTurnId: turnId,
        nowMs: commitNow + 2,
      },
    );
    const parked = await casParkThreadForCalls(
      env.DB,
      key,
      ownerId,
      acquired.epoch,
      Number(afterCommit.applied_seq),
      Number(head.last_input_seq),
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
      applied_seq: Number(parked.applied_seq),
    };
  }

  const completedText =
    transition.kind === "halt"
      ? `Shield halted step: ${JSON.stringify(transition.violation)}`
      : transition.output?.text ||
        transition.Completed?.output?.text ||
        `Cloudflare Edge WASM processed: ${promptText}`;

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
        runtime: "cloudflare-workers-wasm",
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
    env.DB,
    key,
    ownerId,
    acquired.epoch,
    runnerEvents,
    {
      expectedAppliedSeq: Number(head.applied_seq),
      nextConsumedInputSeq: Number(head.last_input_seq),
      nextPhase: "running",
      nextReadyKind: "none",
      nextWakeAtMs: null,
      nextOpenCallsCount: 0,
      nextActiveTurnId: turnId,
      nowMs: commitNow + 2,
    },
  );

  const settled = await casSettleThread(
    env.DB,
    key,
    ownerId,
    acquired.epoch,
    Number(afterCommit.applied_seq),
    Number(head.last_input_seq),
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
    applied_seq: Number(settled.applied_seq),
  };
}

/**
 * Bounded self-draining steering loop for CF Queue offload consumer: if concurrent user
 * steering arrives while a step is executing, immediately drain follow-up ready turns
 * without waiting 5s for `SessionDO.alarm()`.
 */
async function drainStatelessOffloadSteps(env, msg, maxSteps = 4) {
  let lastOutcome = null;
  let stepsExecuted = 0;
  for (let i = 0; i < maxSteps; i += 1) {
    const outcome = await executeStatelessOffloadStep(env, msg);
    lastOutcome = outcome;
    if (outcome?.skipped) break;
    stepsExecuted += 1;
    if (outcome?.phase !== "idle" || outcome?.ready_kind !== "immediate") break;
  }
  return { ...(lastOutcome || { skipped: "no_steps" }), steps_executed: stepsExecuted };
}

/**
 * Millisecond-burst Cloudflare Durable Object (`SessionDO`) backed by DO SQLite
 * and self-disarming `alarm()` liveness recovery (zero WebSocket state).
 */
export class SessionDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS do_burst_log (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          workspace_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          thread_id TEXT NOT NULL,
          reason TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL
        );
      `);
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    const t0 = performance.now();

    if (request.method === "POST" && url.pathname === "/burst") {
      const payload = await request.json();
      const nowMs = Date.now();
      const wsId = payload.workspace_id || "default";
      const sessId = payload.session_id || "default";
      const threadId = payload.thread_id || "main";

      this.ctx.storage.sql.exec(
        "INSERT INTO do_burst_log (workspace_id, session_id, thread_id, reason, created_at_ms) VALUES (?, ?, ?, ?, ?)",
        wsId,
        sessId,
        threadId,
        payload.reason || "user_events_ingress",
        nowMs,
      );

      let queueEnqueued = false;
      if (this.env.COMPUTE_OFFLOAD) {
        await this.env.COMPUTE_OFFLOAD.send({
          workspace_id: wsId,
          session_id: sessId,
          thread_id: threadId,
          expected_epoch: payload.expected_epoch ?? 0,
          reason: payload.reason || "user_events_ingress",
          enqueued_at_ms: nowMs,
        });
        queueEnqueued = true;
      }

      // Arm 5s DO alarm liveness fallback (self-disarms when quiescent)
      await this.ctx.storage.setAlarm(nowMs + 5_000);

      const countRow = this.ctx.storage.sql
        .exec("SELECT COUNT(*) AS cnt FROM do_burst_log")
        .one();

      return jsonResp({
        status: "enqueued",
        queue_enqueued: queueEnqueued,
        do_sqlite_bursts: Number(countRow?.cnt ?? 0),
        do_burst_ms: Number((performance.now() - t0).toFixed(3)),
        alarm_armed_ms: 5_000,
      });
    }

    const countRow = this.ctx.storage.sql
      .exec("SELECT COUNT(*) AS cnt FROM do_burst_log")
      .one();
    return jsonResp({
      status: "ok",
      object: "SessionDO",
      do_sqlite_bursts: Number(countRow?.cnt ?? 0),
    });
  }

  async alarm() {
    // Check ALL ready threads belonging to this session in D1 (multi-thread safe!);
    // re-enqueue every unconsumed ready thread and re-arm 5s alarm, or self-disarm when quiescent
    // (zero background DO duration billing!).
    const rows = [
      ...this.ctx.storage.sql.exec(
        "SELECT workspace_id, session_id FROM do_burst_log ORDER BY seq DESC LIMIT 1",
      ),
    ];
    const last = rows[0];
    if (!last || !this.env.DB || !this.env.COMPUTE_OFFLOAD) return;

    const nowMs = Date.now();
    const { results: readyThreads } = await this.env.DB.prepare(
      "SELECT workspace_id, session_id, thread_id FROM session_threads WHERE workspace_id = ? AND session_id = ? AND phase = 'idle' AND (ready_kind = 'immediate' OR (ready_kind = 'delayed' AND wake_at_ms <= ?)) ORDER BY updated_at_ms ASC LIMIT 16",
    )
      .bind(String(last.workspace_id), String(last.session_id), nowMs)
      .all();

    if ((readyThreads ?? []).length > 0) {
      for (const t of readyThreads) {
        await this.env.COMPUTE_OFFLOAD.send({
          workspace_id: String(t.workspace_id),
          session_id: String(t.session_id),
          thread_id: String(t.thread_id),
          reason: "do_alarm_liveness_recovery",
          enqueued_at_ms: nowMs,
        });
      }
      await this.ctx.storage.setAlarm(nowMs + 5_000);
    }
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const url = new URL(request.url);
    const path = url.pathname;

    // 1. Public health + WASM telemetry + live ILVM parity check
    if (request.method === "GET" && path === "/healthz") {
      const { parsed: parity, elapsedMs: parityMs } = dispatchWasm({
        op: "run_kernel_ilvm_parity_suite",
      });
      const stats = getWasmStats();
      return jsonResp({
        status: "ok",
        version: "2.0.0-alpha.0",
        runtime: "openma-worker-cf",
        pareto_mode: "session_do_burst+cf_queue_offload+d1_batch+openma_wasm",
        bindings: {
          d1: Boolean(env.DB),
          session_do: Boolean(env.SESSION_DO),
          compute_offload_queue: Boolean(env.COMPUTE_OFFLOAD),
          r2: Boolean(env.BLOBS),
        },
        wasm: {
          ...stats,
          ilvm_parity_ms: parityMs,
          ilvm_parity: parity.result,
        },
      });
    }

    // 2. Live edge WASM overhead benchmark (answers real CPU/memory overhead on CF edge)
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
      let lastAntiVacuity = null;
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
          history: {
            thread_id: "main",
            entries: sampleEntries,
          },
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
      lastAntiVacuity = parityRes.result?.anti_vacuity_rejected ?? null;

      const sorted = [...times].sort((a, b) => a - b);
      const sum = times.reduce((a, b) => a + b, 0);
      const p50 = sorted[Math.floor(sorted.length * 0.5)] ?? 0;
      const p95 = sorted[Math.floor(sorted.length * 0.95)] ?? 0;
      const max = sorted[sorted.length - 1] ?? 0;

      return jsonResp({
        iters,
        history_entries: historyLen,
        history_payload_bytes: sampleBytes,
        ...getWasmStats(),
        avg_dispatch_ms: Number((sum / times.length).toFixed(4)),
        p50_dispatch_ms: p50,
        p95_dispatch_ms: p95,
        max_dispatch_ms: max,
        total_cpu_ms: Number(sum.toFixed(3)),
        ilvm_parity_ms: parityMs,
        ilvm_anti_vacuity_rejected: lastAntiVacuity,
        last_step_kind: lastStepKind,
      });
    }

    const principal = requireAuth(request, env);
    if (!principal) {
      return errorResp(401, "unauthorized", "Missing or invalid x-api-key");
    }

    // 3. Adversarial live D1 6-CAS verification endpoint (proves zero partial writes & Cold Hibernation on real D1)
    if (request.method === "POST" && path === "/internal/cas-test") {
      const t0 = performance.now();
      const now = Date.now();
      const testSession = nextId("sess_cas");
      const key = { workspaceId: principal.workspaceId, sessionId: testSession, threadId: "main" };
      await ensureThread(env.DB, key.workspaceId, key.sessionId, key.threadId, now);

      // (a) Append initial user event
      await casAppendUserEvents(
        env.DB,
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
          env.DB,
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
      const lease = await casAcquireLease(env.DB, key, 0, "worker_live", now + 2, 30_000);
      let staleEpochRejected = false;
      try {
        await casCommitRunnerEvents(
          env.DB,
          key,
          "worker_stale",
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

      const countAfterRollback = await env.DB.prepare(
        "SELECT COUNT(*) AS cnt FROM session_events WHERE workspace_id = ? AND session_id = ?",
      )
        .bind(key.workspaceId, key.sessionId)
        .first();

      // (d) Cold Hibernation (CAS #6: park_thread_for_calls) releases lease & parks in requires_action
      const parked = await casParkThreadForCalls(
        env.DB,
        key,
        "worker_live",
        lease.epoch,
        1,
        1,
        1,
        now + 4,
      );
      const leaseAfterPark = await readThreadLease(
        env.DB,
        key.workspaceId,
        key.sessionId,
        key.threadId,
      );

      // (e) External tool result wakes parked thread back to idle/immediate automatically
      const woken = await casAppendUserEvents(
        env.DB,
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

      return jsonResp({
        ok:
          duplicateRejected &&
          staleEpochRejected &&
          Number(countAfterRollback?.cnt) === 1 &&
          parked.phase === "requires_action" &&
          leaseAfterPark.owner_id === null &&
          woken.head.phase === "idle" &&
          woken.head.ready_kind === "immediate",
        session_id: testSession,
        duplicate_rejected: duplicateRejected,
        stale_epoch_rolled_back: staleEpochRejected,
        events_after_rollback: Number(countAfterRollback?.cnt),
        parked_phase: parked.phase,
        lease_released_on_park: leaseAfterPark.owner_id === null,
        woken_phase: woken.head.phase,
        woken_ready_kind: woken.head.ready_kind,
        elapsed_ms: Number((performance.now() - t0).toFixed(2)),
      });
    }

    // 4. Agents CRUD
    if (path === "/v1/agents" && request.method === "POST") {
      const req = await request.json();
      const now = Date.now();
      const agentId = req.agent_id || nextId("agt");
      const version = 1;
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO agents (workspace_id, agent_id, name, latest_version, archived_at_ms, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, NULL, ?, ?)",
        ).bind(principal.workspaceId, agentId, req.name || "Agent", version, now, now),
        env.DB.prepare(
          "INSERT INTO agent_versions (workspace_id, agent_id, version, provider, model, harness, spec_json, created_at_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        ).bind(
          principal.workspaceId,
          agentId,
          version,
          req.provider || "local-demo",
          req.model || "local-demo-v2",
          req.harness || "pomdp-shielded",
          JSON.stringify(req.spec ?? {}),
          now,
        ),
      ]);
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
      const { results } = await env.DB.prepare(
        "SELECT a.workspace_id, a.agent_id, a.name, a.latest_version AS version, v.provider, v.model, v.harness, v.spec_json, a.created_at_ms, a.updated_at_ms FROM agents a JOIN agent_versions v ON a.workspace_id = v.workspace_id AND a.agent_id = v.agent_id AND a.latest_version = v.version WHERE a.workspace_id = ? ORDER BY a.created_at_ms DESC, a.agent_id DESC",
      )
        .bind(principal.workspaceId)
        .all();
      const data = (results ?? []).map((r) => ({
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

    // 5. Sessions CRUD
    if (path === "/v1/sessions" && request.method === "POST") {
      const req = await request.json();
      const agt = await env.DB.prepare(
        "SELECT agent_id, latest_version FROM agents WHERE workspace_id = ? AND agent_id = ?",
      )
        .bind(principal.workspaceId, req.agent_id)
        .first();
      if (!agt) {
        return errorResp(404, "agent_not_found", `agent '${req.agent_id}' not found`);
      }
      const now = Date.now();
      const sessionId = req.session_id || nextId("sess");
      const agentVersion = req.agent_version ?? Number(agt.latest_version);
      await env.DB.prepare(
        "INSERT INTO sessions (workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms) VALUES (?, ?, ?, ?, ?, 'idle', ?, ?)",
      )
        .bind(
          principal.workspaceId,
          sessionId,
          agt.agent_id,
          agentVersion,
          JSON.stringify(req.config ?? {}),
          now,
          now,
        )
        .run();
      await ensureThread(env.DB, principal.workspaceId, sessionId, "main", now);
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
      const { results } = await env.DB.prepare(
        "SELECT workspace_id, session_id, agent_id, agent_version, config_json, status, created_at_ms, updated_at_ms FROM sessions WHERE workspace_id = ? ORDER BY created_at_ms DESC, session_id DESC",
      )
        .bind(principal.workspaceId)
        .all();
      const data = (results ?? []).map((r) => ({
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

    // 6. Session Events append & read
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

        const sess = await env.DB.prepare(
          "SELECT session_id FROM sessions WHERE workspace_id = ? AND session_id = ?",
        )
          .bind(principal.workspaceId, sessionId)
          .first();
        if (!sess) return errorResp(404, "not_found", "session not found");

        const now = Date.now();
        const key = { workspaceId: principal.workspaceId, sessionId, threadId };
        await ensureThread(env.DB, key.workspaceId, key.sessionId, key.threadId, now);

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
          const head = await readThreadHead(env.DB, key.workspaceId, key.sessionId, key.threadId);
          try {
            appendResult = await casAppendUserEvents(
              env.DB,
              key,
              Number(head.applied_seq),
              inputs,
              now,
            );
            break;
          } catch (err) {
            if (String(err?.message || err).includes("CAS_CONFLICT")) continue;
            return errorResp(409, "conflict", String(err?.message || err));
          }
        }
        if (!appendResult) {
          return errorResp(409, "cas_conflict", "concurrent writes exhausted CAS retries");
        }

        // Unified Ring 3 WakeupPort doorbell: SessionDO sub-ms burst -> CF Queue offload
        const wakeupPort = createCloudflareWakeupPort({
          sessionDoNamespace: env.SESSION_DO,
          hasComputeQueue: Boolean(env.COMPUTE_OFFLOAD),
          waitUntil: (p) => ctx.waitUntil(p),
          fallbackRunStep: (target) => drainStatelessOffloadSteps(env, target),
        });
        const wakeReceipt = await wakeupPort.wake({
          workspace_id: key.workspaceId,
          session_id: key.sessionId,
          thread_id: key.threadId,
          events: appendResult.events,
          reason: "user_events_ingress",
        });

        return jsonResp(
          {
            head: appendResult.head,
            events: appendResult.events,
            dispatch_mode: wakeReceipt.mode,
            do_burst: wakeReceipt.do_burst ?? null,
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

        const blobPort = resolveBlobPort(env);
        let rows = [];
        if (threadId) {
          const afterSeq = Number(
            url.searchParams.get("after_seq") ?? watermarks[threadId] ?? 0,
          );
          if (afterSeq > 0) watermarks = { ...watermarks, [threadId]: afterSeq };
          const fetchCap = typeSet.size === 0 && order === "asc" ? limit + 1 : 2000;
          const head = await readThreadHead(env.DB, principal.workspaceId, sessionId, threadId);
          const bySeq = new Map();
          let hotAfterSeq = afterSeq;
          if (blobPort && head && Number(head.archived_seq ?? 0) > afterSeq && head.archive_manifest_key) {
            const cold = await readColdThreadEvents({ blobPort, head, afterSeq, typeSet });
            for (const ev of cold.events) bySeq.set(Number(ev.thread_seq), ev);
            hotAfterSeq = Math.max(afterSeq, Number(head.archived_seq));
          }
          const { results } = await env.DB.prepare(
            "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC LIMIT ?",
          )
            .bind(principal.workspaceId, sessionId, threadId, hotAfterSeq, fetchCap)
            .all();
          for (const row of results ?? []) {
            const ev = parseEventRow(row);
            bySeq.set(ev.thread_seq, ev);
          }
          rows = [...bySeq.values()].sort((a, b) => a.thread_seq - b.thread_seq);
        } else {
          const perThreadCap = typeSet.size === 0 && order === "asc" ? limit + 1 : 2000;
          rows = await readSessionEventsViaHeadsD1(
            env.DB,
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

    // 7. CMA SSE Events Stream Drain (`GET /v1/sessions/:id/events/stream` & `/stream`, zero WebSocket)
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
      const blobPort = resolveBlobPort(env);
      const events = await readSessionEventsViaHeadsD1(
        env.DB,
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

    // 8. Thread Head + Lease Epoch inspector & Cold-Tiering Offload (R2 / S3 SigV4)
    const offloadMatch = path.match(/^\/v1\/sessions\/([^/]+)\/threads\/([^/]+)\/offload$/);
    if (offloadMatch && request.method === "POST") {
      const sessionId = decodeURIComponent(offloadMatch[1]);
      const threadId = decodeURIComponent(offloadMatch[2]);
      const blobPort = resolveBlobPort(env);
      if (!blobPort) {
        return errorResp(
          503,
          "blob_store_not_configured",
          "Bind R2 `BLOBS` or set OPENMA_S3_* secrets to enable cold offloading",
        );
      }
      const req = await request.json().catch(() => ({}));
      const mode = String(req?.mode || "active").trim().toLowerCase();
      const head = await readThreadHead(env.DB, principal.workspaceId, sessionId, threadId);
      if (!head) return errorResp(404, "not_found", "thread not found");
      const key = { workspaceId: principal.workspaceId, sessionId, threadId };
      try {
        const result = await offloadThreadEvents({
          blobPort,
          head,
          mode,
          nowMs: Date.now(),
          loadHotEvents: async (afterSeq) => {
            const { results } = await env.DB.prepare(
              "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC",
            )
              .bind(principal.workspaceId, sessionId, threadId, afterSeq)
              .all();
            return (results ?? []).map(parseEventRow);
          },
          commitArchiveWatermark: (exp, next, manifestKey, isFreeze, now) =>
            casCommitArchiveWatermark(env.DB, key, exp, next, manifestKey, isFreeze, now),
          gcArchivedEvents: () => gcArchivedEvents(env.DB, key),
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
      const head = await readThreadHead(env.DB, principal.workspaceId, sessionId, threadId);
      const lease = await readThreadLease(env.DB, principal.workspaceId, sessionId, threadId);
      if (!head) return errorResp(404, "not_found", "thread not found");
      return jsonResp({ ...head, lease });
    }

    // 9. Bonds registry
    if (path === "/v1/bonds" && request.method === "GET") {
      const { results } = await env.DB.prepare(
        "SELECT workspace_id, bond_id, kind, endpoint, config_json, status, created_at_ms, updated_at_ms FROM bonds WHERE workspace_id = ? ORDER BY created_at_ms DESC, bond_id DESC",
      )
        .bind(principal.workspaceId)
        .all();
      return jsonResp({
        data: (results ?? []).map((r) => ({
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

    return errorResp(404, "not_found", `route '${path}' not found`);
  },

  async queue(batch, env) {
    // ADR 0019: `max_batch_size = 1` stateless CPU-only POMDP offload (zero DO Duration hold!)
    for (const message of batch.messages) {
      try {
        await drainStatelessOffloadSteps(env, message.body || {});
        message.ack();
      } catch (err) {
        console.error("openma-v2 queue offload error:", err);
        message.retry();
      }
    }
  },
};
