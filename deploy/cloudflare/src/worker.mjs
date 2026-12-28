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
  decodeStoredEventPayload,
  externalizeEventPayloads,
  offloadThreadEvents,
  readColdThreadEvents,
  registerDefaultWasmDispatcher,
  resolveBlobPort,
  resolveClaimCheckThreshold,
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
import { createD1StoragePort } from "./d1-storage-port.mjs";
import { createDoSqlDatabase, ensureSessionDoHotSchema } from "./do-sql-adapter.mjs";
import {
  createSessionHotStore,
  resolveHotStoreMode,
  runAdversarialCasSelfTest,
} from "./hot-store.mjs";
import { createHttpPort } from "./http-port.mjs";
import { createKernelApp, errorResp, jsonResp, nextId } from "./kernel-app.mjs";
import { createCloudflareWakeupPort } from "./wakeup-port.mjs";
import { dispatchWasm, getWasmStats } from "./wasm-bridge.mjs";

registerDefaultWasmDispatcher(dispatchWasm);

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
    const cold = await readColdThreadEvents({
      blobPort,
      head,
      afterSeq: baseSeq,
      dispatchWasm,
    });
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

  const claimCheckBytes = blobPort ? resolveClaimCheckThreshold(env) : null;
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

  const { head: afterCommit, events: committedEvents } = await hotStore.commitRunnerEvents(
    key.threadId,
    ownerId,
    acquired.epoch,
    compactRunnerEvents,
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

        if (url.pathname === "/shard/read-session-snapshot") {
          const onlyThreadId = body.thread_id || null;
          const watermarks = body.watermarks && typeof body.watermarks === "object" ? body.watermarks : {};
          const perThreadCap = Math.min(2000, Math.max(1, Number(body.limit ?? 2000)));
          const heads = onlyThreadId
            ? (() => {
                const h = this.doDb
                  .prepare(
                    "SELECT workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms FROM session_threads WHERE workspace_id = ? AND session_id = ? AND thread_id = ?",
                  )
                  .bind(wsId, sessId, onlyThreadId)
                  .first();
                return h;
              })()
            : null;
          let headList;
          if (onlyThreadId) {
            const single = await heads;
            headList = single ? [single] : [];
          } else {
            const { results } = await this.doDb
              .prepare(
                "SELECT workspace_id, session_id, thread_id, applied_seq, base_seq, settled_seq, calls_settled_seq, last_input_seq, consumed_input_seq, outcome_seq, outcome_iteration, interrupt_seq, active_turn_id, phase, ready_kind, wake_at_ms, open_calls_count, archived_seq, archive_manifest_key, updated_at_ms FROM session_threads WHERE workspace_id = ? AND session_id = ? ORDER BY thread_id ASC",
              )
              .bind(wsId, sessId)
              .all();
            headList = results ?? [];
          }
          const hotEventsByThread = {};
          for (const h of headList) {
            const tid = String(h.thread_id);
            const afterSeq = Number(watermarks[tid] ?? 0);
            const appliedSeq = Number(h.applied_seq ?? 0);
            const archivedSeq = Number(h.archived_seq ?? 0);
            const hotAfter = Math.max(afterSeq, archivedSeq);
            if (hotAfter < appliedSeq) {
              const { results } = await this.doDb
                .prepare(
                  "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC LIMIT ?",
                )
                .bind(wsId, sessId, tid, hotAfter, perThreadCap)
                .all();
              hotEventsByThread[tid] = (results ?? []).map(parseEventRow);
            } else {
              hotEventsByThread[tid] = [];
            }
          }
          return jsonResp({ heads: headList, hot_events_by_thread: hotEventsByThread });
        }

        if (url.pathname === "/shard/append-user-events") {
          const events = Array.isArray(body.events) ? body.events : [];
          const preHead = await readThreadHead(this.doDb, wsId, sessId, threadId);
          if (preHead && preHead.phase === "archived") {
            return errorResp(
              409,
              "thread_archived",
              `cannot append events to archived thread '${threadId}'`,
            );
          }
          if (!preHead) {
            await ensureThread(this.doDb, wsId, sessId, threadId, nowMs);
          }
          let appended = null;
          for (let attempt = 0; attempt < 4; attempt += 1) {
            const head = attempt === 0 && preHead ? preHead : await readThreadHead(this.doDb, wsId, sessId, threadId);
            if (head?.phase === "archived") {
              return errorResp(
                409,
                "thread_archived",
                `cannot append events to archived thread '${threadId}'`,
              );
            }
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

        if (url.pathname === "/shard/prepare-compaction") {
          const head = await readThreadHead(this.doDb, wsId, sessId, threadId);
          const lease = await readThreadLease(this.doDb, wsId, sessId, threadId);
          if (!head || !lease) {
            return errorResp(404, "not_found", "thread not found");
          }
          const baseSeq = Number(head.base_seq ?? 0);
          const settledSeq = Math.min(Number(head.settled_seq ?? 0), Number(head.calls_settled_seq ?? 0));
          if (Number(head.open_calls_count ?? 0) > 0 || settledSeq <= baseSeq) {
            return errorResp(
              409,
              "compaction_refused",
              "thread must be settled with open_calls_count=0 and settled_seq > base_seq",
            );
          }
          const ownerId = String(body.owner_id || "cf_compact");
          const ttlMs = Number(body.ttl_ms ?? 15_000);
          const acquired = await casAcquireLease(
            this.doDb,
            key,
            Number(lease.epoch),
            ownerId,
            nowMs,
            ttlMs,
          );
          if (!acquired) {
            return errorResp(409, "lease_busy", "thread lease currently held");
          }
          const hotAfter = Math.max(baseSeq, Number(head.archived_seq ?? 0));
          let hotEvents = [];
          if (hotAfter < Number(head.applied_seq ?? 0)) {
            const { results } = await this.doDb
              .prepare(
                "SELECT workspace_id, session_id, thread_id, thread_seq, event_id, event_type, dedupe_key, payload_json, created_at_ms FROM session_events WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND thread_seq > ? ORDER BY thread_seq ASC LIMIT 2000",
              )
              .bind(wsId, sessId, threadId, hotAfter)
              .all();
            hotEvents = (results ?? []).map(parseEventRow);
          }
          return jsonResp({ head, lease: acquired, hot_events: hotEvents });
        }

        if (url.pathname === "/shard/commit-compaction-and-settle") {
          const ownerId = String(body.owner_id);
          const epoch = Number(body.epoch);
          const afterCmp = await casCommitCompactionBase(
            this.doDb,
            key,
            ownerId,
            epoch,
            Number(body.expected_applied_seq),
            Number(body.expected_base_seq),
            Number(body.next_base_seq),
            body.summary_event,
            nowMs,
          );
          const settledHead = await casSettleThread(
            this.doDb,
            key,
            ownerId,
            epoch,
            Number(afterCmp.applied_seq),
            Number(afterCmp.last_input_seq),
            nowMs + 1,
          );
          if (settledHead?.ready_kind === "none") {
            await this.scheduleDormantFreezeAlarmIfConfigured(nowMs + 1);
          }
          return jsonResp({ head: settledHead });
        }

        if (url.pathname === "/shard/commit-archive-and-gc") {
          const head = await casCommitArchiveWatermark(
            this.doDb,
            key,
            Number(body.expected_archived_seq),
            Number(body.next_archived_seq),
            String(body.manifest_key),
            Boolean(body.allow_dormant_freeze),
            nowMs,
          );
          const gcDeleted = await gcArchivedEvents(this.doDb, key);
          return jsonResp({ head, gc_deleted_rows: gcDeleted });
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

        if (url.pathname === "/shard/archive-thread") {
          const head = await readThreadHead(this.doDb, key.workspaceId, key.sessionId, key.threadId);
          if (!head) return errorResp(404, "not_found", `thread '${key.threadId}' not found`);
          if (head.phase === "archived") return jsonResp({ head });
          if (head.phase === "running" || Number(head.open_calls_count ?? 0) > 0) {
            return errorResp(
              409,
              "cas_conflict",
              `cannot archive active thread '${key.threadId}' (phase=${head.phase})`,
            );
          }
          await this.doDb
            .prepare(
              "UPDATE session_threads SET phase = 'archived', ready_kind = 'none', wake_at_ms = NULL, active_turn_id = NULL, updated_at_ms = ? WHERE workspace_id = ? AND session_id = ? AND thread_id = ? AND phase != 'running' AND open_calls_count = 0",
            )
            .bind(nowMs, key.workspaceId, key.sessionId, key.threadId)
            .run();
          const archived = await readThreadHead(
            this.doDb,
            key.workspaceId,
            key.sessionId,
            key.threadId,
          );
          return jsonResp({ head: archived });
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
                dispatchWasm,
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
      "SELECT workspace_id, session_id, thread_id FROM session_threads WHERE workspace_id = ? AND session_id = ? AND phase = 'idle' AND ready_kind IN ('immediate', 'delayed') AND wake_at_ms <= ? ORDER BY wake_at_ms ASC, thread_id ASC LIMIT 16",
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
    const storage = createD1StoragePort(env);
    const app = createKernelApp({
      runtimeName: "openma-worker-cf",
      subjectId: "cf-operator",
      compactOwnerPrefix: "cf_compact",
      env,
      dispatchWasm,
      getWasmStats,
      blobMissingMessage:
        "Bind R2 `BLOBS` or set OPENMA_S3_* secrets to enable cold offloading",
      getBlobPort: () => resolveBlobPort(env),
      getClaimCheckThreshold: () => resolveClaimCheckThreshold(env),
      getStorage: () => storage,
      getHealth(_c, { parity, parityMs, stats }) {
        const hotStoreMode = resolveHotStoreMode(env);
        const blobPort = resolveBlobPort(env);
        return {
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
        };
      },
      async afterUserEventsAppend({ workspaceId, sessionId, threadId, hotStore, appendResult }) {
        // In `session_do_sqlite_shard` mode, SessionDO already atomically committed the events,
        // enqueued `COMPUTE_OFFLOAD`, and armed the 5s alarm in ONE sub-ms burst!
        // Only fall back to WakeupPort when running in legacy `d1_global` mode or without Queue.
        let dispatchMode = "cf_do_shard_queue";
        let doBurst = appendResult.do_burst ?? null;
        if (hotStore.mode === "session_do_sqlite_shard") {
          if (!env.COMPUTE_OFFLOAD) {
            dispatchMode = "cf_do_shard_wait_until";
            const p = drainStatelessOffloadSteps(env, {
              workspace_id: workspaceId,
              session_id: sessionId,
              thread_id: threadId,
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
            workspace_id: workspaceId,
            session_id: sessionId,
            thread_id: threadId,
            events: appendResult.events,
            reason: "user_events_ingress",
          });
          dispatchMode = wakeReceipt.mode;
          doBurst = wakeReceipt.do_burst ?? null;
        }
        return {
          dispatch_mode: dispatchMode,
          do_burst: doBurst,
        };
      },
    });

    return app.fetch(request, env, ctx);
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
