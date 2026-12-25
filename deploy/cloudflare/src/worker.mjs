/**
 * Open Managed Agents v2 — Live Cloudflare Workers Pareto Optimum Shell (ADR 0019).
 *
 * Binds:
 *  - Pure Ring 1 Rust WASM (`openma_wasm.wasm`) via static Cloudflare precompiled import
 *  - `SessionDO` Per-Session SQLite Shard (`1 Session = 1 Independent 10GB SQLite Database`,
 *    linear horizontal write scaling for `session_events` / `session_threads` / `session_thread_leases`,
 *    self-disarming `alarm()` liveness + automatic R2/S3 dormant cold freeze; zero WebSocket)
 *  - Global Cloudflare D1 (`env.DB`) for low-frequency control-plane metadata (`agents`, `sessions`,
 *    `bonds`, `usage_events`) and backwards-compatible fallback (`OPENMA_CF_HOT_STORE=d1`)
 *  - `COMPUTE_OFFLOAD` Cloudflare Queue (`max_batch_size = 1` stateless CPU-only POMDP offload)
 *  - Cloudflare R2 (`env.BLOBS`) / S3 SigV4 `BlobPort` for cold EventLog offloading & lazy hydration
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
  casCommitCompactionBase,
  casCommitRunnerEvents,
  casParkThreadForCalls,
  casSettleThread,
  ensureThread,
  gcArchivedEvents,
  readThreadHead,
  readThreadLease,
} from "./d1-cas.mjs";
import { createDoSqlDatabase, ensureSessionDoHotSchema } from "./do-sql-adapter.mjs";
import {
  createSessionHotStore,
  resolveHotStoreMode,
  runAdversarialCasSelfTest,
} from "./hot-store.mjs";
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

async function readSessionEventsViaHotStore(
  hotStore,
  watermarks,
  perThreadCap,
  { blobPort = null, typeSet = null } = {},
) {
  const threads = await hotStore.listSessionHeads();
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
      const hotRows = await hotStore.listThreadEvents(tid, hotAfterSeq, perThreadCap);
      for (const ev of hotRows) {
        bySeq.set(Number(ev.thread_seq), ev);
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
  const hotStore = createSessionHotStore(env, key.workspaceId, key.sessionId);
  await hotStore.ensureThread(key.threadId, nowMs);

  const { head, lease } = await hotStore.readThreadHeadAndLease(key.threadId);
  if (!head || !lease) return { skipped: "missing_thread" };
  if (
    head.phase !== "idle" ||
    (head.ready_kind === "none" && Number(head.last_input_seq) <= Number(head.consumed_input_seq))
  ) {
    return { skipped: "quiescent", phase: head.phase };
  }

  const ownerId = `cf_queue_${crypto.randomUUID().slice(0, 8)}`;
  const acquired = await hotStore.acquireLease(
    key.threadId,
    Number(lease.epoch),
    ownerId,
    nowMs,
    30_000,
  );
  if (!acquired) {
    return { skipped: "lease_busy" };
  }

  // Low-frequency control-plane metadata always lives in global D1 (`env.DB`)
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

  // Load active uncompacted thread window (`thread_seq > base_seq`, zero pk!):
  //  - ActiveHot (`archived_seq <= base_seq`): 0 cold R2/S3 reads!
  //  - Dormant ColdFrozen woken on write (`archived_seq > base_seq`): transparently lazy-hydrates
  //    `(base_seq, archived_seq]` from R2/S3 `BlobPort` + hot SQLite tail!
  const baseSeq = Number(head.base_seq || 0);
  const archivedSeq = Number(head.archived_seq || 0);
  const blobPort = resolveBlobPort(env);
  const bySeq = new Map();
  let coldHydratedSegments = 0;
  let hotAfterSeq = baseSeq;
  if (blobPort && archivedSeq > baseSeq && head.archive_manifest_key) {
    const cold = await readColdThreadEvents({ blobPort, head, afterSeq: baseSeq });
    coldHydratedSegments = cold.coldSegmentsFetched;
    for (const ev of cold.events) bySeq.set(Number(ev.thread_seq), ev);
    hotAfterSeq = Math.max(baseSeq, archivedSeq);
  }
  const hotEvents = await hotStore.listThreadEvents(key.threadId, hotAfterSeq, 2000);
  for (const ev of hotEvents) bySeq.set(Number(ev.thread_seq), ev);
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

    const { head: afterCommit, events: committedEvents } = await hotStore.commitRunnerEvents(
      key.threadId,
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

    const parked = await hotStore.parkThreadForCalls(
      key.threadId,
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
      hot_store_mode: hotStore.mode,
      cold_hydrated_segments: coldHydratedSegments,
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
    const { head: afterCommit, events: committedEvents } = await hotStore.commitRunnerEvents(
      key.threadId,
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
    const parked = await hotStore.parkThreadForCalls(
      key.threadId,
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
      hot_store_mode: hotStore.mode,
      cold_hydrated_segments: coldHydratedSegments,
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

  const { head: afterCommit, events: committedEvents } = await hotStore.commitRunnerEvents(
    key.threadId,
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

  const settled = await hotStore.settleThread(
    key.threadId,
    ownerId,
    acquired.epoch,
    Number(afterCommit.applied_seq),
    Number(head.last_input_seq),
    commitNow + 3,
  );

  return {
    committed: committedEvents.length,
    epoch: acquired.epoch,
    hot_store_mode: hotStore.mode,
    cold_hydrated_segments: coldHydratedSegments,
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

function resolveDormantFreezeAfterMs(env = {}) {
  const raw = env.OPENMA_CF_DORMANT_FREEZE_AFTER_MS ?? env.OPENMA_DORMANT_FREEZE_AFTER_MS;
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/**
 * ADR 0019 Per-Session Durable Object SQLite Shard (`SessionDO`):
 *  - Owns ONLY the 3 hot EventLog tables (`session_events`, `session_threads`, `session_thread_leases`)
 *    in its private 10GB SQLite shard -> linear write scaling per session, zero D1 write bottleneck!
 *  - Executes ONLY sub-millisecond local SQLite CAS bursts (NEVER awaits LLM/MCP HTTP latency!).
 *  - Self-disarming `alarm()` performs multi-thread liveness recovery AND automatic dormant-to-R2/S3
 *    cold freezing (leaving 0 hot SQL rows + 0 idle DO alarms when dormant!).
 */
export class SessionDO {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.doDb = createDoSqlDatabase(this.ctx.storage);
    this.ctx.blockConcurrencyWhile(async () => {
      ensureSessionDoHotSchema(this.ctx.storage, dispatchWasm);
    });
  }

  async scheduleDormantFreezeAlarmIfConfigured(nowMs) {
    const idleAfterMs = resolveDormantFreezeAfterMs(this.env);
    if (idleAfterMs === null || !resolveBlobPort(this.env)) return false;
    await this.ctx.storage.setAlarm(nowMs + Math.max(50, idleAfterMs));
    return true;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const t0 = performance.now();

    if (request.method === "POST" && url.pathname.startsWith("/shard/")) {
      const body = await request.json();
      const wsId = body.workspace_id || "default";
      const sessId = body.session_id || "default";
      const threadId = body.thread_id || "main";
      const key = { workspaceId: wsId, sessionId: sessId, threadId };
      const nowMs = Number(body.now_ms ?? Date.now());

      try {
        if (url.pathname === "/shard/ensure-thread") {
          await ensureThread(this.doDb, wsId, sessId, threadId, nowMs);
          const head = await readThreadHead(this.doDb, wsId, sessId, threadId);
          return jsonResp({ head });
        }

        if (url.pathname === "/shard/read-head") {
          const head = await readThreadHead(this.doDb, wsId, sessId, threadId);
          const lease = await readThreadLease(this.doDb, wsId, sessId, threadId);
          return jsonResp({ head, lease });
        }

        if (url.pathname === "/shard/list-session-heads") {
          const { results } = await this.doDb
            .prepare(
              "SELECT workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms FROM session_threads WHERE workspace_id = ? AND session_id = ? ORDER BY thread_id ASC",
            )
            .bind(wsId, sessId)
            .all();
          return jsonResp({ heads: results ?? [] });
        }

        if (url.pathname === "/shard/list-thread-events") {
          const afterSeq = Number(body.after_seq ?? 0);
          const limit = Math.min(2000, Math.max(1, Number(body.limit ?? 2000)));
          const { results } = await this.doDb
            .prepare(
              "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC LIMIT ?",
            )
            .bind(wsId, sessId, threadId, afterSeq, limit)
            .all();
          return jsonResp({ events: (results ?? []).map(parseEventRow) });
        }

        if (url.pathname === "/shard/append-user-events") {
          const events = Array.isArray(body.events) ? body.events : [];
          await ensureThread(this.doDb, wsId, sessId, threadId, nowMs);
          let appended = null;
          for (let attempt = 0; attempt < 4; attempt += 1) {
            const head = await readThreadHead(this.doDb, wsId, sessId, threadId);
            try {
              appended = await casAppendUserEvents(
                this.doDb,
                key,
                Number(head.applied_seq),
                events,
                nowMs,
              );
              break;
            } catch (err) {
              if (String(err?.message || err).includes("CAS_CONFLICT")) continue;
              throw err;
            }
          }
          if (!appended) {
            return errorResp(409, "cas_conflict", "concurrent writes exhausted CAS retries");
          }

          this.ctx.storage.sql.exec(
            "INSERT INTO do_burst_log (workspace_id, session_id, thread_id, reason, created_at_ms) VALUES (?, ?, ?, ?, ?)",
            wsId,
            sessId,
            threadId,
            body.reason || "user_events_ingress",
            nowMs,
          );

          let queueEnqueued = false;
          if (this.env.COMPUTE_OFFLOAD) {
            await this.env.COMPUTE_OFFLOAD.send({
              workspace_id: wsId,
              session_id: sessId,
              thread_id: threadId,
              reason: body.reason || "user_events_ingress",
              enqueued_at_ms: nowMs,
            });
            queueEnqueued = true;
          }
          await this.ctx.storage.setAlarm(nowMs + 5_000);

          return jsonResp({
            head: appended.head,
            events: appended.events,
            do_burst: {
              shard: "session_do_sqlite",
              queue_enqueued: queueEnqueued,
              do_burst_ms: Number((performance.now() - t0).toFixed(3)),
              alarm_armed_ms: 5_000,
            },
          });
        }

        if (url.pathname === "/shard/acquire-lease") {
          const lease = await casAcquireLease(
            this.doDb,
            key,
            Number(body.expected_epoch ?? 0),
            String(body.owner_id || "cf_queue"),
            nowMs,
            Number(body.ttl_ms ?? 30_000),
          );
          return jsonResp({ lease });
        }

        if (url.pathname === "/shard/commit-runner-events") {
          const res = await casCommitRunnerEvents(
            this.doDb,
            key,
            String(body.owner_id),
            Number(body.epoch),
            Array.isArray(body.events) ? body.events : [],
            body.patch || {},
          );
          return jsonResp(res);
        }

        if (url.pathname === "/shard/settle-thread") {
          const head = await casSettleThread(
            this.doDb,
            key,
            String(body.owner_id),
            Number(body.epoch),
            Number(body.expected_applied_seq),
            Number(body.consumed_input_seq),
            nowMs,
          );
          if (head?.ready_kind === "none") {
            await this.scheduleDormantFreezeAlarmIfConfigured(nowMs);
          }
          return jsonResp({ head });
        }

        if (url.pathname === "/shard/park-thread") {
          const head = await casParkThreadForCalls(
            this.doDb,
            key,
            String(body.owner_id),
            Number(body.epoch),
            Number(body.expected_applied_seq),
            Number(body.consumed_input_seq),
            Number(body.open_calls_count ?? 1),
            nowMs,
          );
          return jsonResp({ head });
        }

        if (url.pathname === "/shard/commit-compaction") {
          const head = await casCommitCompactionBase(
            this.doDb,
            key,
            String(body.owner_id),
            Number(body.epoch),
            Number(body.expected_applied_seq),
            Number(body.expected_base_seq),
            Number(body.next_base_seq),
            body.summary_event,
            nowMs,
          );
          return jsonResp({ head });
        }

        if (url.pathname === "/shard/commit-archive-watermark") {
          const head = await casCommitArchiveWatermark(
            this.doDb,
            key,
            Number(body.expected_archived_seq),
            Number(body.next_archived_seq),
            String(body.manifest_key),
            Boolean(body.allow_dormant_freeze),
            nowMs,
          );
          return jsonResp({ head });
        }

        if (url.pathname === "/shard/gc-archived-events") {
          const gcDeleted = await gcArchivedEvents(this.doDb, key);
          return jsonResp({ gc_deleted_rows: gcDeleted });
        }

        if (url.pathname === "/shard/cas-test") {
          const report = await runAdversarialCasSelfTest(this.doDb, wsId, sessId, nextId);
          return jsonResp({ ...report, hot_store_mode: "session_do_sqlite_shard" });
        }

        return errorResp(404, "not_found", `unknown SessionDO shard route '${url.pathname}'`);
      } catch (err) {
        return errorResp(409, "shard_cas_error", String(err?.message || err));
      }
    }

    // Legacy D1-mode `/burst` doorway (preserved when OPENMA_CF_HOT_STORE=d1)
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
    const hotEventsRow = this.ctx.storage.sql
      .exec("SELECT COUNT(*) AS cnt FROM session_events")
      .one();
    return jsonResp({
      status: "ok",
      object: "SessionDO",
      hot_store_mode: resolveHotStoreMode(this.env),
      do_sqlite_bursts: Number(countRow?.cnt ?? 0),
      do_sqlite_hot_events: Number(hotEventsRow?.cnt ?? 0),
    });
  }

  async alarm() {
    const nowMs = Date.now();
    // 1. Check ALL threads in this SessionDO's private SQLite shard for ready work (0 D1 queries!)
    const { results: localThreads } = await this.doDb
      .prepare(
        "SELECT workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, last_input_seq, consumed_input_seq, phase, ready_kind, wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms FROM session_threads ORDER BY updated_at_ms ASC LIMIT 32",
      )
      .all();

    if ((localThreads ?? []).length > 0) {
      const readyThreads = localThreads.filter(
        (t) =>
          t.phase === "idle" &&
          (t.ready_kind === "immediate" ||
            (t.ready_kind === "delayed" && Number(t.wake_at_ms ?? Infinity) <= nowMs)),
      );
      if (readyThreads.length > 0) {
        if (this.env.COMPUTE_OFFLOAD) {
          for (const t of readyThreads) {
            await this.env.COMPUTE_OFFLOAD.send({
              workspace_id: String(t.workspace_id),
              session_id: String(t.session_id),
              thread_id: String(t.thread_id),
              reason: "do_alarm_liveness_recovery",
              enqueued_at_ms: nowMs,
            });
          }
        }
        await this.ctx.storage.setAlarm(nowMs + 5_000);
        return;
      }

      // 2. All local threads are quiescent! If R2/S3 BlobPort & dormant freeze threshold are configured,
      //    freeze idle threads down to 0 hot SQL rows and disarm the DO alarm completely ($0 idle cost!).
      const idleAfterMs = resolveDormantFreezeAfterMs(this.env);
      const blobPort = resolveBlobPort(this.env);
      if (idleAfterMs !== null && blobPort) {
        let nextFreezeAt = null;
        for (const t of localThreads) {
          const appliedSeq = Number(t.applied_seq ?? 0);
          const archivedSeq = Number(t.archived_seq ?? 0);
          const settledSeq = Number(t.settled_seq ?? 0);
          const callsSettledSeq = Number(t.calls_settled_seq ?? 0);
          const openCalls = Number(t.open_calls_count ?? 0);
          const unconsumed = Number(t.last_input_seq ?? 0) > Number(t.consumed_input_seq ?? 0);
          if (
            t.phase !== "idle" ||
            openCalls > 0 ||
            unconsumed ||
            appliedSeq <= archivedSeq ||
            settledSeq !== appliedSeq ||
            callsSettledSeq !== appliedSeq
          ) {
            continue;
          }
          const freezeAt = Number(t.updated_at_ms ?? 0) + idleAfterMs;
          if (nowMs >= freezeAt) {
            const key = {
              workspaceId: String(t.workspace_id),
              sessionId: String(t.session_id),
              threadId: String(t.thread_id),
            };
            try {
              await offloadThreadEvents({
                blobPort,
                head: t,
                mode: "freeze",
                nowMs,
                loadHotEvents: async (afterSeq) => {
                  const { results } = await this.doDb
                    .prepare(
                      "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC",
                    )
                    .bind(key.workspaceId, key.sessionId, key.threadId, afterSeq)
                    .all();
                  return (results ?? []).map(parseEventRow);
                },
                commitArchiveWatermark: (exp, next, manifestKey, isFreeze, ts) =>
                  casCommitArchiveWatermark(this.doDb, key, exp, next, manifestKey, isFreeze, ts),
                gcArchivedEvents: () => gcArchivedEvents(this.doDb, key),
              });
            } catch (err) {
              console.error("SessionDO dormant freeze failed (will stay hot safely):", err);
            }
          } else {
            nextFreezeAt = nextFreezeAt === null ? freezeAt : Math.min(nextFreezeAt, freezeAt);
          }
        }
        if (nextFreezeAt !== null) {
          await this.ctx.storage.setAlarm(nextFreezeAt);
        }
      }
      return;
    }

    // Legacy D1-global mode liveness fallback when `OPENMA_CF_HOT_STORE=d1`
    const rows = [
      ...this.ctx.storage.sql.exec(
        "SELECT workspace_id, session_id FROM do_burst_log ORDER BY seq DESC LIMIT 1",
      ),
    ];
    const last = rows[0];
    if (!last || !this.env.DB || !this.env.COMPUTE_OFFLOAD) return;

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
      const hotStoreMode = resolveHotStoreMode(env);
      const blobPort = resolveBlobPort(env);
      return jsonResp({
        status: "ok",
        version: "2.0.0-alpha.0",
        runtime: "openma-worker-cf",
        hot_store_mode: hotStoreMode,
        blob_backend: blobPort ? blobPort.backend : "none",
        pareto_mode:
          hotStoreMode === "session_do_sqlite_shard"
            ? "session_do_sqlite_shard+cf_queue_offload+d1_meta+r2_cold+openma_wasm"
            : "session_do_burst+cf_queue_offload+d1_batch+openma_wasm",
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

    // 3. Adversarial live 6-CAS + Cold Hibernation + Archive/GC verification endpoint
    //    Executes inside per-session `SessionDO` SQLite shard (or D1 fallback)
    if (request.method === "POST" && path === "/internal/cas-test") {
      const testSession = nextId("sess_cas");
      const hotStore = createSessionHotStore(env, principal.workspaceId, testSession);
      const report = await hotStore.runCasTest();
      return jsonResp({
        ...report,
        session_id: testSession,
        hot_store_mode: hotStore.mode,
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
      const hotStore = createSessionHotStore(env, principal.workspaceId, sessionId);
      await hotStore.ensureThread("main", now);
      return jsonResp(
        {
          workspace_id: principal.workspaceId,
          session_id: sessionId,
          agent_id: agt.agent_id,
          agent_version: agentVersion,
          config: req.config ?? {},
          status: "idle",
          hot_store_mode: hotStore.mode,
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
        const hotStore = createSessionHotStore(env, key.workspaceId, key.sessionId);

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
        try {
          appendResult = await hotStore.appendUserEvents(
            key.threadId,
            inputs,
            now,
            "user_events_ingress",
          );
        } catch (err) {
          return errorResp(409, "conflict", String(err?.message || err));
        }

        // In `session_do_sqlite_shard` mode, SessionDO already atomically committed the events,
        // enqueued `COMPUTE_OFFLOAD`, and armed the 5s alarm in ONE sub-ms burst!
        // Only fall back to WakeupPort when running in legacy `d1_global` mode or without Queue.
        let dispatchMode = "cf_do_shard_queue";
        let doBurst = appendResult.do_burst ?? null;
        if (hotStore.mode === "session_do_sqlite_shard") {
          if (!env.COMPUTE_OFFLOAD) {
            dispatchMode = "cf_do_shard_wait_until";
            const p = drainStatelessOffloadSteps(env, {
              workspace_id: key.workspaceId,
              session_id: key.sessionId,
              thread_id: key.threadId,
              reason: "user_events_ingress",
            });
            if (ctx?.waitUntil) ctx.waitUntil(p);
            else await p;
          }
        } else {
          const wakeupPort = createCloudflareWakeupPort({
            sessionDoNamespace: env.SESSION_DO,
            hasComputeQueue: Boolean(env.COMPUTE_OFFLOAD),
            waitUntil: ctx?.waitUntil ? (p) => ctx.waitUntil(p) : null,
            fallbackRunStep: (target) => drainStatelessOffloadSteps(env, target),
          });
          const wakeReceipt = await wakeupPort.wake({
            workspace_id: key.workspaceId,
            session_id: key.sessionId,
            thread_id: key.threadId,
            events: appendResult.events,
            reason: "user_events_ingress",
          });
          dispatchMode = wakeReceipt.mode;
          doBurst = wakeReceipt.do_burst ?? null;
        }

        return jsonResp(
          {
            head: appendResult.head,
            events: appendResult.events,
            hot_store_mode: hotStore.mode,
            dispatch_mode: dispatchMode,
            do_burst: doBurst,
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

        const hotStore = createSessionHotStore(env, principal.workspaceId, sessionId);
        const blobPort = resolveBlobPort(env);
        let rows = [];
        if (threadId) {
          const afterSeq = Number(
            url.searchParams.get("after_seq") ?? watermarks[threadId] ?? 0,
          );
          if (afterSeq > 0) watermarks = { ...watermarks, [threadId]: afterSeq };
          const fetchCap = typeSet.size === 0 && order === "asc" ? limit + 1 : 2000;
          const head = await hotStore.readThreadHead(threadId);
          const bySeq = new Map();
          let hotAfterSeq = afterSeq;
          if (blobPort && head && Number(head.archived_seq ?? 0) > afterSeq && head.archive_manifest_key) {
            const cold = await readColdThreadEvents({ blobPort, head, afterSeq, typeSet });
            for (const ev of cold.events) bySeq.set(Number(ev.thread_seq), ev);
            hotAfterSeq = Math.max(afterSeq, Number(head.archived_seq));
          }
          const hotRows = await hotStore.listThreadEvents(threadId, hotAfterSeq, fetchCap);
          for (const ev of hotRows) {
            bySeq.set(Number(ev.thread_seq), ev);
          }
          rows = [...bySeq.values()].sort((a, b) => a.thread_seq - b.thread_seq);
        } else {
          const perThreadCap = typeSet.size === 0 && order === "asc" ? limit + 1 : 2000;
          rows = await readSessionEventsViaHotStore(hotStore, watermarks, perThreadCap, {
            blobPort,
            typeSet,
          });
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
      const hotStore = createSessionHotStore(env, principal.workspaceId, sessionId);
      const blobPort = resolveBlobPort(env);
      const events = await readSessionEventsViaHotStore(hotStore, watermarks, 1000, { blobPort });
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

    // 7b. Explicit Compaction Cutover (`POST /v1/sessions/:id/compact`, INV-S11)
    const compactMatch = path.match(/^\/v1\/sessions\/([^/]+)\/compact$/);
    if (compactMatch && request.method === "POST") {
      const sessionId = decodeURIComponent(compactMatch[1]);
      const req = await request.json().catch(() => ({}));
      const threadId = req?.thread_id || "main";
      const now = Date.now();
      const hotStore = createSessionHotStore(env, principal.workspaceId, sessionId);
      const { head, lease } = await hotStore.readThreadHeadAndLease(threadId);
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
      const ownerId = `cf_compact_${crypto.randomUUID().slice(0, 8)}`;
      const acquired = await hotStore.acquireLease(threadId, Number(lease.epoch), ownerId, now, 15_000);
      if (!acquired) return errorResp(409, "lease_busy", "thread lease currently held");

      const blobPort = resolveBlobPort(env);
      const bySeq = new Map();
      let hotAfter = baseSeq;
      if (blobPort && Number(head.archived_seq ?? 0) > baseSeq && head.archive_manifest_key) {
        const cold = await readColdThreadEvents({ blobPort, head, afterSeq: baseSeq });
        for (const ev of cold.events) bySeq.set(Number(ev.thread_seq), ev);
        hotAfter = Math.max(baseSeq, Number(head.archived_seq));
      }
      for (const ev of await hotStore.listThreadEvents(threadId, hotAfter, 2000)) {
        bySeq.set(Number(ev.thread_seq), ev);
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
        const afterCmp = await hotStore.commitCompactionBase(
          threadId,
          ownerId,
          acquired.epoch,
          Number(head.applied_seq),
          baseSeq,
          settledSeq,
          cmpEvent,
          now + 1,
        );
        const settledHead = await hotStore.settleThread(
          threadId,
          ownerId,
          acquired.epoch,
          Number(afterCmp.applied_seq),
          Number(afterCmp.last_input_seq),
          now + 2,
        );
        return jsonResp({
          compacted: true,
          from_base_seq: baseSeq,
          compacted_through_seq: settledSeq,
          compacted_events: slice.length,
          summary,
          head: settledHead,
          hot_store_mode: hotStore.mode,
        });
      } catch (err) {
        return errorResp(409, "compaction_conflict", String(err?.message || err));
      }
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
      const hotStore = createSessionHotStore(env, principal.workspaceId, sessionId);
      const head = await hotStore.readThreadHead(threadId);
      if (!head) return errorResp(404, "not_found", "thread not found");
      try {
        const result = await offloadThreadEvents({
          blobPort,
          head,
          mode,
          nowMs: Date.now(),
          loadHotEvents: (afterSeq) => hotStore.listThreadEvents(threadId, afterSeq, 2000),
          commitArchiveWatermark: (exp, next, manifestKey, isFreeze, now) =>
            hotStore.commitArchiveWatermark(threadId, exp, next, manifestKey, isFreeze, now),
          gcArchivedEvents: () => hotStore.gcArchivedEvents(threadId),
        });
        return jsonResp({ ...result, hot_store_mode: hotStore.mode });
      } catch (err) {
        return errorResp(409, "offload_error", String(err?.message || err));
      }
    }

    const threadMatch = path.match(/^\/v1\/sessions\/([^/]+)\/threads\/([^/]+)$/);
    if (threadMatch && request.method === "GET") {
      const sessionId = decodeURIComponent(threadMatch[1]);
      const threadId = decodeURIComponent(threadMatch[2]);
      const hotStore = createSessionHotStore(env, principal.workspaceId, sessionId);
      const { head, lease } = await hotStore.readThreadHeadAndLease(threadId);
      if (!head) return errorResp(404, "not_found", "thread not found");
      return jsonResp({ ...head, lease, hot_store_mode: hotStore.mode });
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
