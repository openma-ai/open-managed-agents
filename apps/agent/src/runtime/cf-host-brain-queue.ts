/**
 * Stateless Cloudflare Queue Brain Worker (`HOST_BRAIN_QUEUE`, ADR 0019).
 *
 * Moves Pi/default LLM streaming & multi-step reasoning turns out of `SessionDO`
 * into a stateless Worker consumer billed purely on Worker CPU + DO RPCs:
 * - Zero DO Duration charged while waiting for upstream LLM TTFT or reasoning tokens
 * - Adaptive coalescing: 1000ms for `thinking_*`, 250ms for text/tool-input output,
 *   0 RPCs during silent intervals, and skip-deltas when no subscribers are connected
 *   (with a 5s probe in case a subscriber attaches mid-turn)
 * - `max_batch_size: 1` recommended on `HOST_BRAIN_QUEUE` so a 5-min reasoning call
 *   never blocks or triggers retries for unrelated sessions
 * - Dynamic fencing + `user.interrupt` abort propagation via `SessionExecutionHost`
 *   lease renewal AND `/__internal/brain/deltas` `fenceLost` feedback
 */

import type { LanguageModel } from "ai";
import type { SharedV3ProviderOptions } from "@ai-sdk/provider";
import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import {
  bindStoredModelCardCredentials,
  buildTools,
  createDispatcherForbiddenSandbox,
  createPiModelRuntime,
  delegationCredentials,
  disposeTools,
  InMemoryHistory,
  mainModelToolOptions,
  resolveHarness,
  toAiSdkLanguageModel,
  type FileResolver,
  type ResolvedModelCardCredentials,
} from "@open-managed-agents/agent-harness";
import { makeCoalescedHarnessStreamBridge } from "@open-managed-agents/agent-harness/brain-step";
import { createCfBrowserHarness } from "@open-managed-agents/browser-harness/cf";
import { completeModelEgress, type SessionBudgetGate } from "@open-managed-agents/domain/sessions";
import {
  activeModelCardPricing,
  openSessionBudgetGate,
} from "@open-managed-agents/managed-agents-application";
import { SqlToolRequestStore } from "@open-managed-agents/managed-agents-adapters-sql";
import { cfWorkersAiToMarkdown } from "@open-managed-agents/markdown";
import { resolveWorkspaceModelCredentials } from "@open-managed-agents/model-cards-store";
import { createNoEnvironmentSandbox } from "@open-managed-agents/sandbox";
import { buildCfTenantDbProvider, getCfServicesForTenant } from "@open-managed-agents/services";
import {
  classifyTerminalReason,
  classifyTurnFailure,
  isTurnCancellationError,
  openTurnMarker,
  runSessionTurn,
  runTurnAttempts,
  SessionExecutionHost,
  sessionExecutionLeaseTtlMs,
  TURN_RETRY,
  type SessionExecutionRunResult,
  type TurnFailureEventsPort,
} from "@open-managed-agents/session-runtime";
import { clampOutcomeMaxIterations, OutcomeAuthorityLostError } from "@open-managed-agents/session-outcomes";
import {
  linkAbort,
  ToolRequestDispatcher,
  type ToolDispatcherPort,
} from "@open-managed-agents/session-runtime-contract";
import {
  SessionExecutionLostError,
  type SessionExecutionFence,
} from "@open-managed-agents/session-runtime-contract/coordination";
import {
  EphemeralFanoutPort,
  FanoutError,
  makeCoalescingFanoutHandle,
  runKernelEffect,
  type CoalescingFanoutHandle,
} from "@open-managed-agents/session-runtime-contract/runtime-kernel";
import {
  ensureSessionExecutionCoordinatorSchema,
  SqlSessionExecutionStore,
} from "@open-managed-agents/session-runtime-sql/coordination";
import { SqlSessionExecutionContextSource } from "@open-managed-agents/session-runtime-sql/context";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import {
  fileR2Key,
  type Env,
  type HostBrainQueueMessage,
  type SessionEvent,
  type UserMessageEvent,
} from "@open-managed-agents/shared";
import { Effect, Exit, Layer, Scope } from "effect";
import { nanoid } from "nanoid";
import {
  buildCfOutcomeJudgeFn,
  buildCfOutcomeModelStep,
  buildCfOutcomeVerifierContext,
  runOutcomeSupervisor,
} from "./outcome-supervisor";
import { CloudflareSandbox } from "./sandbox";
import {
  BRAIN_COMMIT_PATH,
  BRAIN_DELTAS_PATH,
  BRAIN_HOST_TOOL_PATH,
  BRAIN_PREPARE_PATH,
  BRAIN_STEER_PATH,
  type BrainAbortedPartialMessage,
  type BrainOutcomeDelta,
  type BrainStepCommitRequest,
  type BrainStepCommitResponse,
  type BrainStepDeltasRequest,
  type BrainStepDeltasResponse,
  type BrainStepHostToolRequest,
  type BrainStepHostToolResponse,
  type BrainStepPrepareRequest,
  type BrainStepPrepareResponse,
  type BrainStepSteerRequest,
  type BrainStepSteerResponse,
} from "./session-do-brain-bridge";

const BRAIN_MESSAGE_FLUSH_INTERVAL_MS = 250;
const BRAIN_THINKING_FLUSH_INTERVAL_MS = 1_000;
const BRAIN_NO_SUBSCRIBERS_PROBE_INTERVAL_MS = 5_000;
const BRAIN_MAX_BUFFERED_FRAMES = 64;

export function isHostBrainQueueMessage(body: unknown): body is HostBrainQueueMessage {
  return (
    body !== null
    && typeof body === "object"
    && (body as { kind?: unknown }).kind === "host_brain"
    && typeof (body as { workspaceId?: unknown }).workspaceId === "string"
    && typeof (body as { sessionId?: unknown }).sessionId === "string"
    && typeof (body as { threadId?: unknown }).threadId === "string"
  );
}

function sessionDoStub(
  env: Env,
  msg: Pick<HostBrainQueueMessage, "workspaceId" | "sessionId" | "doNameKind">,
): DurableObjectStub | null {
  if (!env.SESSION_DO) return null;
  const doName = msg.doNameKind === "legacy"
    ? msg.sessionId
    : JSON.stringify([msg.workspaceId, msg.sessionId]);
  return env.SESSION_DO.get(env.SESSION_DO.idFromName(doName));
}

async function postJsonToDo<T>(
  stub: DurableObjectStub,
  path: string,
  payload: unknown,
): Promise<{ status: number; data: T }> {
  const response = await stub.fetch(
    new Request(`https://internal${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    }),
  );
  if (response.status >= 500) {
    const detail = await response.text().catch(() => "");
    throw new Error(`SessionDO ${path} failed (${response.status}): ${detail}`);
  }
  const data = (await response.json()) as T;
  return { status: response.status, data };
}

function agentModelHandle(env: Env, agent: AgentConfig): string {
  const handle = typeof agent.model === "string" ? agent.model : agent.model?.id;
  return handle || env.ANTHROPIC_MODEL || "claude-sonnet-4-6";
}

async function resolveModelCardCreds(
  env: Env,
  tenantId: string,
  handle: string,
): Promise<ResolvedModelCardCredentials> {
  const services = await getCfServicesForTenant(env, tenantId);
  const card = await resolveWorkspaceModelCredentials(services.modelCards, tenantId, handle);
  return bindStoredModelCardCredentials(card);
}

async function resolveAuxModelForBrain(
  env: Env,
  tenantId: string,
  agent: AgentConfig,
): Promise<{
  model: LanguageModel;
  modelInfo: { model_id: string };
  providerOptions?: SharedV3ProviderOptions;
} | null> {
  if (!agent.aux_model) return null;
  const handle = typeof agent.aux_model === "string" ? agent.aux_model : agent.aux_model.id;
  const creds = await resolveModelCardCreds(env, tenantId, handle);
  const model = toAiSdkLanguageModel(createPiModelRuntime({
    model: creds.model,
    apiKey: creds.apiKey,
    provider: creds.provider,
    baseURL: creds.baseURL,
    customHeaders: creds.customHeaders,
    piConfig: creds.piConfig,
    providerOptions:
      typeof agent.aux_model !== "string"
      && agent.aux_model.provider_options?.pi
      && typeof agent.aux_model.provider_options.pi === "object"
      && !Array.isArray(agent.aux_model.provider_options.pi)
        ? agent.aux_model.provider_options.pi as Record<string, unknown>
        : undefined,
    speed: typeof agent.aux_model === "string" ? undefined : agent.aux_model.speed,
  }));
  return {
    model,
    modelInfo: { model_id: handle },
    ...(typeof agent.aux_model !== "string" && agent.aux_model.provider_options !== undefined
      ? { providerOptions: agent.aux_model.provider_options as SharedV3ProviderOptions }
      : {}),
  };
}

function buildFileFetcherForBrain(env: Env, tenantId: string): FileResolver | undefined {
  if (!env.FILES_BUCKET) return undefined;
  const bucket = env.FILES_BUCKET;
  return async (fileId: string) => {
    try {
      const services = await getCfServicesForTenant(env, tenantId);
      const meta = await services.files.get({ tenantId, fileId });
      if (!meta) return null;
      const obj = await bucket.get(meta.r2_key || fileR2Key(tenantId, fileId));
      if (!obj) return null;
      const buf = await obj.arrayBuffer();
      return {
        bytes: new Uint8Array(buf),
        mediaType: meta.media_type,
        filename: meta.filename,
      };
    } catch {
      return null;
    }
  };
}

/**
 * Drain ready Brain executions on one session thread inside the stateless Queue consumer.
 * Uses `SessionExecutionHost` for atomic D1 claim/heartbeat/settle and `SessionDO` strictly
 * for control-plane prep, coalesced delta relay, and atomic turn commit.
 */
export async function drainBrainForSession(
  env: Env,
  msg: HostBrainQueueMessage,
): Promise<{ claimed: number }> {
  const stub = sessionDoStub(env, msg);
  if (!stub) {
    throw new Error("SESSION_DO binding unavailable for HOST_BRAIN_QUEUE");
  }
  const db = await buildCfTenantDbProvider(env).resolve(msg.workspaceId);
  const sql = new CfD1SqlClient(db);
  await ensureSessionExecutionCoordinatorSchema(sql);
  const store = new SqlSessionExecutionStore(sql, {
    recoveryScope: { workspaceId: msg.workspaceId, sessionId: msg.sessionId },
  });

  const leaseTtlMs = sessionExecutionLeaseTtlMs(env.OMA_SESSION_EXECUTION_LEASE_TTL_MS);
  const heartbeatIntervalMs = Math.max(50, Math.floor(leaseTtlMs / 3));
  const ownerId = `cf-host-brain:${msg.sessionId}:${nanoid(6)}`;
  const liveFences = new Map<string, SessionExecutionFence>();
  const host = new SessionExecutionHost({
    store,
    scope: {
      workspaceId: msg.workspaceId,
      sessionId: msg.sessionId,
      laneId: msg.threadId,
    },
    ownerId,
    clock: { now: () => new Date() },
    ids: { nextAttemptId: () => `attempt_${nanoid()}` },
    leaseTtlMs,
    heartbeatIntervalMs,
    onFenceChanged: (fence) => {
      liveFences.set(msg.threadId, fence);
    },
  });

  const turnAdapter = {
    beginTurn: async (sessionId: string, turnId: string) => {
      const now = Date.now();
      await sql
        .prepare(
          `UPDATE sessions
              SET status='running', turn_id=?, turn_started_at=?, updated_at=?
            WHERE id=?`,
        )
        .bind(turnId, now, now, sessionId)
        .run();
    },
    endTurn: async (sessionId: string, turnId: string, status: "idle" | "destroyed") => {
      const now = Date.now();
      await sql
        .prepare(
          `UPDATE sessions
              SET status=?, turn_id=NULL, turn_started_at=NULL, updated_at=?
            WHERE id=? AND turn_id=? AND status='running'`,
        )
        .bind(status, now, sessionId, turnId)
        .run();
    },
  };

  let continuationsOnly = msg.continuationsOnly === true;
  let claimed = 0;

  while (true) {
    const result = await host.runOne(
      async (execution, fence, signal): Promise<SessionExecutionRunResult> => {
        claimed += 1;
        liveFences.set(msg.threadId, fence);
        const turnId = `turn_${nanoid()}`;
        const turnMarker = await openTurnMarker(turnAdapter, msg.sessionId, turnId, {
          began: () => undefined,
          ended: () => undefined,
        });

        const handleFenceLost = async (): Promise<undefined> => {
          // If SessionDO cleared our lease due to `user.interrupt`, D1 has
          // `interrupt_requested_at_ms` set while `state` is still `'running'`.
          // Returning normally lets `SessionExecutionHost.runOne` run its final
          // `lease.renewNow({ allowAborted: true })` and immediately settle the
          // D1 row to `'cancelled'` so follow-up turns are unblocked right away.
          const current = await store
            .find({ workspaceId: msg.workspaceId, executionId: execution.id })
            .catch(() => null);
          if (current !== null && current.interruptRequestedAt !== null) {
            return undefined;
          }
          throw new SessionExecutionLostError("process_exited");
        };

        try {
          const activeFence = (): SessionExecutionFence => liveFences.get(msg.threadId) ?? fence;
          const prepRes = await postJsonToDo<BrainStepPrepareResponse>(stub, BRAIN_PREPARE_PATH, {
            threadId: msg.threadId,
            turnId,
            execution,
            fence: activeFence(),
          } satisfies BrainStepPrepareRequest);

          if (prepRes.status === 409 || prepRes.data.action === "fence_lost") {
            return await handleFenceLost();
          }
          if (prepRes.data.action === "fallback_local") {
            return;
          }
          if (prepRes.data.action === "done") {
            continuationsOnly = prepRes.data.continuationsOnly;
            return prepRes.data.holdQueuedOnLane ? { holdQueuedOnLane: true } : undefined;
          }

          const prep = prepRes.data;
          continuationsOnly = prep.continuationsOnly;
          const agent = prep.agent;

          const turnAbort = new AbortController();
          const unlinkParent = linkAbort(signal, turnAbort);
          const effectiveSignal = turnAbort.signal;

          const localHistory = new InMemoryHistory();
          for (const ev of prep.events) {
            localHistory.append(ev);
          }
          const pendingDurableEvents: SessionEvent[] = [];
          const usageDeltas: Array<{ input_tokens: number; output_tokens: number }> = [];
          const partialTextByMessageId = new Map<string, string>();
          const committedMessageIds = new Set<string>();
          const abortedPartials = new Map<string, { text: string; errorText?: string }>();
          let outcomeState = prep.outcome;
          let outcomeIteration = prep.outcomeIteration;
          let outcomeEvaluations = [...prep.outcomeEvaluations];
          let outcomeDelta: BrainOutcomeDelta | undefined;
          let parkedOnOutcomeRevision = false;
          let persistedListCostPico = prep.listCostPico ?? undefined;

          const effectiveHandle = agentModelHandle(env, agent);
          const creds = await resolveModelCardCreds(env, prep.workspaceId, effectiveHandle);
          const piRuntime = createPiModelRuntime({
            model: creds.model,
            apiKey: creds.apiKey,
            provider: creds.provider,
            baseURL: creds.baseURL,
            customHeaders: creds.customHeaders,
            piConfig: creds.piConfig,
            providerOptions:
              typeof agent.model !== "string"
              && agent.model.provider_options?.pi
              && typeof agent.model.provider_options.pi === "object"
              && !Array.isArray(agent.model.provider_options.pi)
                ? agent.model.provider_options.pi as Record<string, unknown>
                : undefined,
            thinkingLevel: typeof agent.model === "string" ? undefined : agent.model.effort,
            speed: typeof agent.model === "string" ? undefined : agent.model.speed,
          });
          const model = toAiSdkLanguageModel(piRuntime);
          const auxResolved = await resolveAuxModelForBrain(env, prep.workspaceId, agent);

          let budgetGate: SessionBudgetGate | null = null;
          try {
            const context = await new SqlSessionExecutionContextSource(sql).find({
              workspaceId: prep.workspaceId,
              sessionId: prep.sessionId,
            });
            if (context) {
              budgetGate = await openSessionBudgetGate({
                session: context.session,
                pricing: async () => {
                  const services = await getCfServicesForTenant(env, prep.workspaceId);
                  const card = await services.modelCards.findByModelId({
                    tenantId: prep.workspaceId,
                    modelId: effectiveHandle,
                  });
                  return activeModelCardPricing(card);
                },
                store: {
                  load: () => persistedListCostPico ?? null,
                  save: (pico) => {
                    persistedListCostPico = pico;
                  },
                },
              });
            }
          } catch {
            // Budget gate unavailable; run without cap enforcement cleanly.
          }

          const toolStore = new SqlToolRequestStore(sql, { dialect: "sqlite" });
          const requestDispatcher = new ToolRequestDispatcher({
            store: toolStore,
            workspaceId: prep.workspaceId,
            sessionId: prep.sessionId,
            sessionThreadId: msg.threadId,
            parkAfterEnqueue: true,
            pollIntervalMs: 50,
            // Intentionally do NOT wake tool execution until SessionDO /commit
            // has atomically appended `agent.tool_use` + `pending_tool_calls`.
            onEnqueued: () => undefined,
          });
          const toolDispatcher: ToolDispatcherPort = {
            dispatch: (input, dispatchSignal) => requestDispatcher.dispatch(input, dispatchSignal),
          };

          const hostToolCall = async <R>(req: BrainStepHostToolRequest): Promise<R> => {
            const res = await postJsonToDo<BrainStepHostToolResponse>(stub, BRAIN_HOST_TOOL_PATH, req);
            if (res.status === 409 || res.data.fenceLost) {
              turnAbort.abort("fence_lost");
              throw new SessionExecutionLostError("process_exited");
            }
            if (!res.data.ok) {
              throw new Error(res.data.error ?? `Host tool ${req.kind} failed`);
            }
            return res.data.result as R;
          };

          const isNoEnv = !prep.hasEnvironment;
          const verifierSandbox = isNoEnv
            ? createNoEnvironmentSandbox()
            : new CloudflareSandbox(env, prep.sandboxId);
          const forbiddenSandbox = createDispatcherForbiddenSandbox(prep.workspaceRoot ?? undefined);

          const browserHarness = env.BROWSER
            ? createCfBrowserHarness(env.BROWSER as never)
            : undefined;
          const codeMode = env.CODEMODE_SANDBOX
            ? {
                remote: () => env.CODEMODE_SANDBOX!.getByName(prep.sessionId) as never,
                interruptBudget: 100_000,
                timeoutMs: 300_000,
                memoryLimitBytes: 32 * 1024 * 1024,
              }
            : undefined;

          const allTools = await buildTools(agent, forbiddenSandbox, {
            ...delegationCredentials(creds),
            TAVILY_API_KEY: env.TAVILY_API_KEY,
            toMarkdown: cfWorkersAiToMarkdown(env.AI),
            environmentConfig: prep.environmentConfig,
            mcpBinding: env.MAIN_MCP,
            tenantId: prep.workspaceId,
            sessionId: prep.sessionId,
            codeMode,
            browser: browserHarness,
            auxModel: auxResolved?.model,
            auxModelInfo: auxResolved?.modelInfo,
            auxProviderOptions: auxResolved?.providerOptions,
            ...mainModelToolOptions(
              model,
              effectiveHandle,
              typeof agent.model !== "string" ? agent.model.provider_options : undefined,
            ),
            broadcastEvent: (ev) => {
              localHistory.append(ev);
              pendingDurableEvents.push(ev);
            },
            scheduleWakeup: (args) =>
              hostToolCall({ threadId: msg.threadId, fence: activeFence(), kind: "scheduleWakeup", args }),
            cancelWakeup: (id) =>
              hostToolCall({ threadId: msg.threadId, fence: activeFence(), kind: "cancelWakeup", id }),
            listWakeups: () => [],
            delegateToAgent: (agentId, message) =>
              hostToolCall({
                threadId: msg.threadId,
                fence: activeFence(),
                kind: "delegateToAgent",
                agentId,
                message,
              }),
          });

          const fanoutLayer = Layer.succeed(EphemeralFanoutPort, {
            publishBatch: ({ frames }) =>
              Effect.tryPromise({
                try: async () => {
                  const eventsBatch = pendingDurableEvents.splice(0, pendingDurableEvents.length);
                  const res = await postJsonToDo<BrainStepDeltasResponse>(stub, BRAIN_DELTAS_PATH, {
                    threadId: msg.threadId,
                    fence: activeFence(),
                    frames: [...frames],
                    ...(eventsBatch.length > 0 ? { durableEvents: eventsBatch } : {}),
                  } satisfies BrainStepDeltasRequest);
                  if (res.status === 409 || res.data.fenceLost) {
                    turnAbort.abort("fence_lost");
                    return { hasSubscribers: false, fenceLost: true };
                  }
                  return { hasSubscribers: res.data.hasLiveSubscribers, fenceLost: false };
                },
                catch: (cause) =>
                  new FanoutError({
                    workspaceId: prep.workspaceId,
                    sessionId: prep.sessionId,
                    cause,
                  }),
              }),
          });

          const fanoutScope = Effect.runSync(Scope.make());
          const fanoutHandle: CoalescingFanoutHandle = await runKernelEffect(
            makeCoalescingFanoutHandle({
              workspaceId: prep.workspaceId,
              sessionId: prep.sessionId,
              messageFlushIntervalMs: BRAIN_MESSAGE_FLUSH_INTERVAL_MS,
              thinkingFlushIntervalMs: BRAIN_THINKING_FLUSH_INTERVAL_MS,
              initialHasSubscribers: prep.hasLiveSubscribers,
              skipDeltasWhenNoSubscribers: true,
              noSubscribersProbeIntervalMs: BRAIN_NO_SUBSCRIBERS_PROBE_INTERVAL_MS,
              maxBufferedFrames: BRAIN_MAX_BUFFERED_FRAMES,
              onFenceLost: () => {
                if (!turnAbort.signal.aborted) turnAbort.abort("fence_lost");
              },
            }).pipe(Scope.extend(fanoutScope), Effect.provide(fanoutLayer)),
          );

          const baseStreamCallbacks = makeCoalescedHarnessStreamBridge({
            threadId: msg.threadId,
            emitDelta: fanoutHandle.emit,
            signal: effectiveSignal,
          });

          let terminalReported = false;
          let resourcesDisposed = false;
          let lastCommitData: BrainStepCommitResponse | undefined;

          const runtime = {
            history: localHistory,
            sandbox: forbiddenSandbox,
            ...(prep.steeringEnabled
              ? {
                  takeSteeringInputs: async (): Promise<SessionEvent[]> => {
                    // Zero DO RPCs unless there is actually a queued execution row in D1.
                    const queuedRow = await sql
                      .prepare(
                        `SELECT 1 AS present
                           FROM managed_session_executions
                          WHERE workspace_id = ? AND session_id = ? AND lane_id = ? AND state = 'queued'
                          LIMIT 1`,
                      )
                      .bind(prep.workspaceId, prep.sessionId, msg.threadId)
                      .first<{ present: number }>();
                    if (!queuedRow) return [];
                    const res = await postJsonToDo<BrainStepSteerResponse>(stub, BRAIN_STEER_PATH, {
                      threadId: msg.threadId,
                      fence: activeFence(),
                    } satisfies BrainStepSteerRequest);
                    if (res.status === 409 || res.data.fenceLost) {
                      turnAbort.abort("fence_lost");
                      return [];
                    }
                    return res.data.events;
                  },
                }
              : {}),
            broadcast: (ev: SessionEvent) => {
              if (ev.type === "agent.message") {
                const mid = (ev as { id?: string; message_id?: string }).id
                  ?? (ev as { message_id?: string }).message_id;
                if (mid) committedMessageIds.add(mid);
              }
              localHistory.append(ev);
              pendingDurableEvents.push(ev);
            },
            broadcastStreamStart: (id: string) => {
              partialTextByMessageId.set(id, partialTextByMessageId.get(id) ?? "");
              return baseStreamCallbacks.broadcastStreamStart(id);
            },
            broadcastChunk: (id: string, delta: string) => {
              partialTextByMessageId.set(id, (partialTextByMessageId.get(id) ?? "") + delta);
              return baseStreamCallbacks.broadcastChunk(id, delta);
            },
            broadcastStreamEnd: (id: string, status: "completed" | "aborted", errorText?: string) => {
              if (status === "aborted" && !committedMessageIds.has(id)) {
                const accumulated = partialTextByMessageId.get(id) ?? "";
                if (accumulated.length > 0) {
                  abortedPartials.set(id, { text: accumulated, errorText });
                }
              }
              return baseStreamCallbacks.broadcastStreamEnd(id, status, errorText);
            },
            broadcastThinkingStart: baseStreamCallbacks.broadcastThinkingStart,
            broadcastThinkingChunk: baseStreamCallbacks.broadcastThinkingChunk,
            broadcastThinkingEnd: baseStreamCallbacks.broadcastThinkingEnd,
            broadcastToolInputStart: baseStreamCallbacks.broadcastToolInputStart,
            broadcastToolInputChunk: baseStreamCallbacks.broadcastToolInputChunk,
            broadcastToolInputEnd: baseStreamCallbacks.broadcastToolInputEnd,
            reportUsage: async (input_tokens: number, output_tokens: number) => {
              usageDeltas.push({ input_tokens, output_tokens });
            },
            toolDispatcher,
            pendingConfirmations: [] as string[],
            pendingDispatches: [] as string[],
            consumePendingConfirmation: () => undefined,
            abortSignal: effectiveSignal,
            keepAliveWhile: <T>(fn: () => Promise<T>) => fn(),
          };

          const harnessName = agent.harness || "default";
          const harness = (() => {
            try {
              return resolveHarness(harnessName);
            } catch {
              return resolveHarness("default");
            }
          })();

          const failureEvents: TurnFailureEventsPort = {
            sessionError: (message, retry_status) => {
              if (retry_status !== "retrying" && terminalReported) return;
              if (retry_status !== "retrying") terminalReported = true;
              const event = {
                type: "session.error",
                error: { type: "unknown_error", message, retry_status },
              } as SessionEvent;
              localHistory.append(event);
              pendingDurableEvents.push(event);
            },
            rescheduled: (reason) => {
              const event: SessionEvent = { type: "session.status_rescheduled", reason };
              localHistory.append(event);
              pendingDurableEvents.push(event);
            },
          };

          const fileFetcher = buildFileFetcherForBrain(env, prep.workspaceId);

          const buildHarnessCtx = (userMessage: UserMessageEvent) => ({
            agent,
            budget: budgetGate,
            userMessage,
            session_id: prep.sessionId,
            tenant_id: prep.workspaceId,
            tools: allTools,
            model,
            pi: piRuntime,
            systemPrompt: prep.systemPrompt,
            rawSystemPrompt: prep.rawSystemPrompt,
            platformReminders: prep.platformReminders,
            resourceFacts: prep.resourceFacts,
            ...(prep.skillMounts.length > 0 ? { skillMounts: prep.skillMounts } : {}),
            fileFetcher,
            env: {
              ...delegationCredentials(creds),
              ANTHROPIC_MODEL: env.ANTHROPIC_MODEL,
              TAVILY_API_KEY: env.TAVILY_API_KEY,
              memoryStoreIds: prep.memoryStoreIds,
              environmentConfig: prep.environmentConfig,
              ...(env.LLM_LOGS_DISABLED === "1"
                ? {}
                : {
                    llmLog: {
                      tenant_id: prep.workspaceId,
                      session_id: prep.sessionId,
                      objectStore: env.FILES_BUCKET ?? null,
                    },
                  }),
              delegateToAgent: (agentId: string, message: string) =>
                hostToolCall({
                  threadId: msg.threadId,
                  fence: activeFence(),
                  kind: "delegateToAgent",
                  agentId,
                  message,
                }),
            },
            runtime,
          });

          const runHarness = async (userMessage: UserMessageEvent = prep.userMessage) => {
            const harnessCtx = buildHarnessCtx(userMessage);
            const attempts = await runTurnAttempts({
              run: () => harness.run(harnessCtx as never),
              agentEventCount: () =>
                localHistory.getEvents().filter((e) => e.type.startsWith("agent.")).length,
              isCancelled: (error) => isTurnCancellationError(error) || effectiveSignal.aborted,
              classify: classifyTurnFailure,
              retry: TURN_RETRY,
              signal: effectiveSignal,
              events: failureEvents,
              describe: (error) => (error instanceof Error ? error.message : String(error)),
            });
            if (attempts.type !== "completed") {
              throw attempts;
            }
          };

          const isBrainLeaseLost = (err?: unknown): boolean =>
            err instanceof SessionExecutionLostError
            || err instanceof OutcomeAuthorityLostError
            || effectiveSignal.reason === "fence_lost"
            || effectiveSignal.reason === "session_execution_lost";

          const finalizeResources = async (): Promise<void> => {
            if (resourcesDisposed) return;
            resourcesDisposed = true;
            unlinkParent();
            await runKernelEffect(Scope.close(fanoutScope, Exit.void)).catch(() => undefined);
            await disposeTools(allTools).catch(() => undefined);
          };

          const isAttemptsFailure = (
            err: unknown,
          ): err is { type: "cancelled" | "exhausted" | "terminal"; error: Error } =>
            typeof err === "object"
            && err !== null
            && "error" in err
            && "type" in err
            && (err.type === "cancelled" || err.type === "exhausted" || err.type === "terminal");

          const turnResult = await (async () => {
            try {
              return await runSessionTurn({
                fenceGeneration: Math.max(1, activeFence().generation),
                signal: effectiveSignal,
                isLeaseLost: isBrainLeaseLost,
                outcome: {
                  active: outcomeState !== null,
                  initialIteration: outcomeIteration,
                  maxIterations: clampOutcomeMaxIterations(outcomeState?.max_iterations),
                },
                runPreflight: async () => ({ outcome: "ready" }),
                callModel: async () => {
                  try {
                    await runHarness();
                  } catch (err) {
                    if (isBrainLeaseLost(err)) {
                      throw err instanceof SessionExecutionLostError ? err : new SessionExecutionLostError("process_exited");
                    }
                    if (isAttemptsFailure(err)) {
                      if (err.type === "cancelled" || isTurnCancellationError(err.error) || effectiveSignal.aborted) {
                        return { outcome: "cancelled", error: err.error };
                      }
                      if (err.type === "terminal") {
                        return {
                          outcome: "session_terminal",
                          error: err.error,
                          terminalReason: classifyTerminalReason(err.error),
                        };
                      }
                      return { outcome: "fatal_error", error: err.error, alreadyReported: terminalReported };
                    }
                    if (isTurnCancellationError(err) || effectiveSignal.aborted) {
                      return {
                        outcome: "cancelled",
                        error: err instanceof Error ? err : new Error(String(err)),
                      };
                    }
                    return {
                      outcome: "fatal_error",
                      error: err instanceof Error ? err : new Error(String(err)),
                      alreadyReported: terminalReported,
                    };
                  }
                  const dispatchSet = new Set(runtime.pendingDispatches);
                  const clientConfirmations = runtime.pendingConfirmations.filter((id) => !dispatchSet.has(id));
                  if (runtime.pendingDispatches.length > 0) {
                    return {
                      outcome: "tool_calls",
                      workerCallCount: runtime.pendingDispatches.length,
                      clientCallCount: clientConfirmations.length,
                    };
                  }
                  if (clientConfirmations.length > 0) {
                    return { outcome: "client_action", clientCallCount: clientConfirmations.length };
                  }
                  if (budgetGate?.reached === true) {
                    return { outcome: "end_turn", budgetExhausted: true };
                  }
                  return { outcome: "end_turn" };
                },
                evaluateOutcome: async () => {
                  if (!outcomeState) return { result: "satisfied" };
                  let revisionFailure: unknown;
                  try {
                    const outcomeReport = await runOutcomeSupervisor({
                      outcome: outcomeState,
                      initialIteration: outcomeIteration,
                      tenantId: prep.workspaceId,
                      filesBucket: env.FILES_BUCKET ?? null,
                      abortSignal: effectiveSignal,
                      judgeModelId: typeof agent.model === "string" ? agent.model : agent.model?.id,
                      getEvents: () => localHistory.getEvents(),
                      appendAndBroadcast: (ev) => {
                        localHistory.append(ev);
                        pendingDurableEvents.push(ev);
                      },
                      persistState: (delta) => {
                        outcomeDelta = { ...(outcomeDelta ?? {}), ...delta };
                        if ("outcome" in delta) outcomeState = delta.outcome ?? null;
                        if (typeof delta.outcome_iteration === "number") {
                          outcomeIteration = delta.outcome_iteration;
                        }
                        if (delta.outcome_evaluations) {
                          outcomeEvaluations = [...delta.outcome_evaluations];
                        }
                      },
                      readEvaluations: () => outcomeEvaluations,
                      makeVerifierContext: buildCfOutcomeVerifierContext(prep.sessionId, verifierSandbox),
                      makeModelStep: buildCfOutcomeModelStep(model),
                      makeJudgeFn: buildCfOutcomeJudgeFn(model),
                      sandbox: isNoEnv ? null : verifierSandbox,
                      isParentAuthorityCurrent: () => !isBrainLeaseLost(),
                      ...(budgetGate !== null
                        ? { onStepUsage: (usage) => { completeModelEgress(budgetGate!, usage); } }
                        : {}),
                      runHarnessTurn: async (revMsg) => {
                        try {
                          await runHarness(revMsg);
                        } catch (err) {
                          revisionFailure = err;
                          throw isAttemptsFailure(err) ? err.error : err;
                        }
                        if ((runtime.pendingDispatches?.length ?? 0) > 0) return "parked";
                      },
                    });
                    if (outcomeReport.parked) {
                      parkedOnOutcomeRevision = true;
                      return {
                        result: "parked_worker",
                        parkedWorkerCount: Math.max(1, runtime.pendingDispatches.length),
                        clientActionCount: 0,
                      };
                    }
                    if (outcomeReport.terminal?.result === "interrupted") return { result: "interrupted" };
                    if (outcomeReport.terminal?.result === "failed") return { result: "failed" };
                    return { result: "satisfied" };
                  } catch (err) {
                    const captured = revisionFailure ?? err;
                    if (isBrainLeaseLost(captured) || isBrainLeaseLost(err)) {
                      throw new SessionExecutionLostError("process_exited");
                    }
                    throw isAttemptsFailure(captured) ? captured.error : captured;
                  }
                },
                persistEvents: async (_effect, ctx) => {
                  if (!ctx.isTurnEndingPersist) return;
                  // Flush pending deltas while SessionDO still holds the active Brain lease.
                  await finalizeResources();
                  if (isBrainLeaseLost()) {
                    throw new SessionExecutionLostError("process_exited");
                  }
                  const commitStatus: BrainStepCommitRequest["status"] =
                    ctx.disposition === "cancelled"
                      ? "cancelled"
                      : ctx.disposition === "terminated"
                        ? "terminal"
                        : ctx.disposition === "retries_exhausted"
                          ? "failed"
                          : "completed";
                  const holdOnFail = commitStatus === "failed";
                  const abortedPartialList: BrainAbortedPartialMessage[] = [];
                  for (const [messageId, entry] of abortedPartials.entries()) {
                    if (!committedMessageIds.has(messageId)) {
                      abortedPartialList.push({
                        messageId,
                        text: entry.text,
                        ...(entry.errorText !== undefined ? { errorText: entry.errorText } : {}),
                      });
                    }
                  }
                  const remainingDurable = pendingDurableEvents.splice(0, pendingDurableEvents.length);
                  const commitPayload: BrainStepCommitRequest = {
                    threadId: msg.threadId,
                    turnId,
                    fence: activeFence(),
                    status: commitStatus,
                    durableEvents: remainingDurable,
                    ...(abortedPartialList.length > 0 ? { abortedPartialMessages: abortedPartialList } : {}),
                    ...(runtime.pendingConfirmations.length > 0 ? { pendingConfirmations: runtime.pendingConfirmations } : {}),
                    ...(runtime.pendingDispatches.length > 0 ? { pendingDispatches: runtime.pendingDispatches } : {}),
                    ...(persistedListCostPico !== undefined ? { listCostPico: persistedListCostPico } : {}),
                    ...(usageDeltas.length > 0 ? { usageDeltas } : {}),
                    ...(outcomeDelta !== undefined ? { outcomeDelta } : {}),
                    ...(parkedOnOutcomeRevision ? { parkedOnOutcomeRevision: true } : {}),
                    ...(budgetGate?.reached ? { budgetReached: true } : {}),
                    ...(budgetGate !== null
                      ? { budgetSnapshot: { maxListCost: budgetGate.maxListCost, list_cost_pico: budgetGate.list_cost_pico } }
                      : {}),
                    ...(ctx.error !== undefined ? { errorMessage: ctx.error.message } : {}),
                    ...(ctx.errorAlreadyReported || terminalReported ? { errorAlreadyReported: true } : {}),
                    ...(holdOnFail ? { holdQueuedOnLane: true } : {}),
                    ...(ctx.terminalReason !== undefined ? { terminalReason: ctx.terminalReason } : {}),
                  };
                  const commitRes = await postJsonToDo<BrainStepCommitResponse>(stub, BRAIN_COMMIT_PATH, commitPayload);
                  if (commitRes.status === 409 || commitRes.data.fenceLost) {
                    throw new SessionExecutionLostError("process_exited");
                  }
                  lastCommitData = commitRes.data;
                  continuationsOnly = commitRes.data.continuationsOnly;
                },
                settleClaim: async () => undefined,
              });
            } finally {
              await finalizeResources();
            }
          })();

          if (turnResult.disposition === "lease_lost") {
            return await handleFenceLost();
          }
          if (turnResult.disposition === "retries_exhausted" && turnResult.error) {
            throw Object.assign(turnResult.error, { holdQueuedOnLane: true });
          }
          if (turnResult.disposition === "cancelled") {
            return;
          }
          return lastCommitData?.holdQueuedOnLane ? { holdQueuedOnLane: true } : undefined;
        } finally {
          await turnMarker.end();
        }
      },
      { continuationsOnly },
    );

    if (result.type === "empty" || result.type === "failed" || result.type === "lost") {
      break;
    }
  }

  return { claimed };
}

/** Cloudflare Queue consumer entrypoint for `HOST_BRAIN_QUEUE` (`max_batch_size: 1` recommended). */
export async function handleHostBrainQueueBatch(
  batch: MessageBatch<HostBrainQueueMessage>,
  env: Env,
): Promise<void> {
  for (const message of batch.messages) {
    try {
      await drainBrainForSession(env, message.body);
      message.ack();
    } catch (error) {
      console.error("[host_brain_queue] session brain drain failed", error);
      message.retry();
    }
  }
}
