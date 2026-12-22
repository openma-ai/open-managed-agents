/**
 * Cloudflare Agent Worker Stateless Entrypoints (`OMA_CF_SESSION_BACKEND=stateless`).
 *
 * Delegates HTTP triggers, Queue batches, and Cron scheduled maintenance directly to
 * `@open-managed-agents/platform-cloudflare` while keeping 100% of the default
 * `SessionDO` path untouched when `OMA_CF_SESSION_BACKEND` is `"do"` or unset.
 *
 * Enforces strict single-DB execution: every session read, history read, BYOK
 * `model_cards` lookup, harness streaming delta emit (`UNLOGGED` PG / SQLite),
 * canonical `managed_session_events` write, and projection advance runs against the
 * single `SqlClient` opened per invocation and closed in `finally`.
 */

import type { SharedV3ProviderOptions } from "@ai-sdk/provider";
import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import {
  bindStoredModelCardCredentials,
  buildTools,
  composeSystemPrompt,
  createLocalToolDispatcher,
  createPiModelRuntime,
  delegationCredentials,
  disposeTools,
  InMemoryHistory,
  mainModelToolOptions,
  resolveHarness,
  toAiSdkLanguageModel,
  toToolResultDomainContentBlocks,
  type HarnessRuntime,
} from "@open-managed-agents/agent-harness";
import { createCfBrowserHarness } from "@open-managed-agents/browser-harness/cf";
import { WebCryptoAesGcm } from "@open-managed-agents/integrations-adapters-cf";
import {
  decodeRuntimeProducedSessionEvent,
  encodeRuntimeAgentSnapshot,
  encodeRuntimeHistoryEvent,
} from "@open-managed-agents/managed-agents-adapters-runtime";
import {
  createSqlSessionProjectionEventSync,
  SqlSessionEnvironmentSource,
  SqlSessionProjectionStore,
  SqlSessionRuntimeHistorySource,
  SqlSessionRuntimeProjectionPersistence,
} from "@open-managed-agents/managed-agents-adapters-sql";
import type {
  Environment,
  RuntimeProducedSessionEvent,
  Session,
  SessionEventView,
  ToolResultContentBlock,
} from "@open-managed-agents/managed-agents-application";
import { cfWorkersAiToMarkdown } from "@open-managed-agents/markdown";
import {
  resolveWorkspaceModelCredentials,
  type ModelCardCredentialSource,
  type ModelCardRow,
  type ModelPricing,
} from "@open-managed-agents/model-cards-store";
import {
  createCfStatelessHttpHandler,
  createCfStatelessRuntimeHost,
  handleCfStatelessBrainQueueBatch,
  handleCfStatelessScheduled,
  openCfStatelessSqlClient,
  type CfQueueBatchLike,
  type CfStatelessBrainQueueMessage,
  type CfStatelessRuntimeHost,
  type CfStatelessScheduledResult,
} from "@open-managed-agents/platform-cloudflare";
import {
  createNoEnvironmentSandbox,
  ensureEnvironmentPackages,
  environmentCommandPath,
  SandboxGoneError,
  supportsSessionOutputMount,
  type EnvironmentPackages,
  type SandboxExecutor,
} from "@open-managed-agents/sandbox";
import {
  SESSION_OUTPUTS_PATH,
  sessionResourceEnvironment,
} from "@open-managed-agents/runtime-resource-contract";
import {
  classifyTurnFailure,
  isTurnCancellationError,
  mountSessionResources,
  runTurnAttempts,
  TURN_RETRY,
  type PortsSessionSandbox,
  type TurnFailureEventsPort,
} from "@open-managed-agents/session-runtime";
import { encodeSessionEventDocument } from "@open-managed-agents/session-runtime-contract/history";
import {
  decideSessionStep,
  PRIMARY_SESSION_THREAD_ID,
  type SessionProjectionState,
  type SessionThreadReadyKind,
} from "@open-managed-agents/session-runtime-contract/projection";
import type { ServerlessStepContext } from "@open-managed-agents/session-runtime-contract/serverless-runtime-host";
import type { Env, SessionEvent, UserMessageEvent } from "@open-managed-agents/shared";
import type { SqlClient } from "@open-managed-agents/sql-client";
import { nanoid } from "nanoid";
import { applyCapCliPlaceholderEnvironment } from "./cap-placeholder-env";
import { applyCloudflareEnvironmentPlainEnv } from "./environment-plain-env";
import { installGhCli, loadManagedSessionResources, proxiedRepositoryAccess } from "./managed-session-resources";
import { createSessionSandbox } from "./session-sandbox-adapters";
import type { SessionSandboxStateStorage } from "./session-sandbox-do-state";

export type CfAgentStatelessExecuteStep = (
  projection: SessionProjectionState,
  context: ServerlessStepContext,
) => Promise<{ nextReadyKind?: SessionThreadReadyKind; nextReadyAtMs?: number | null } | void>;

interface RawModelCardRow {
  id: string;
  tenant_id: string;
  model_id: string;
  provider: string;
  model: string;
  base_url: string | null;
  custom_headers: string | null;
  pi_config: string | null;
  pricing: string | null;
  api_key_cipher: string | null;
  api_key_preview: string | null;
  is_default: number | boolean;
  created_at: number | string;
  updated_at: number | string | null;
  archived_at: number | string | null;
}

function parseJsonOrNull<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

function timestampToIso(value: number | string): string {
  if (typeof value === "string") {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return value;
    return new Date(parsed).toISOString();
  }
  return new Date(value).toISOString();
}

function toModelCardRow(raw: RawModelCardRow): ModelCardRow {
  return {
    id: raw.id,
    tenant_id: raw.tenant_id,
    model_id: raw.model_id,
    provider: raw.provider,
    model: raw.model,
    base_url: raw.base_url,
    custom_headers: parseJsonOrNull<Record<string, string>>(raw.custom_headers),
    pi_config: parseJsonOrNull<Record<string, unknown>>(raw.pi_config),
    pricing: parseJsonOrNull<ModelPricing>(raw.pricing),
    api_key_preview: raw.api_key_preview ?? "",
    is_default: Boolean(raw.is_default),
    created_at: timestampToIso(raw.created_at),
    updated_at: raw.updated_at === null ? null : timestampToIso(raw.updated_at),
    archived_at: raw.archived_at === null ? null : timestampToIso(raw.archived_at),
  };
}

/**
 * Resolve workspace BYOK credentials strictly from the single SQL database's
 * `model_cards` table using the same AES-GCM key label as `services` (`model.cards.keys`).
 * Never falls back to Worker environment API keys.
 */
function createSqlModelCardCredentialSource(sql: SqlClient, env: Env): ModelCardCredentialSource {
  const cipherHelper = env.PLATFORM_ROOT_SECRET
    ? new WebCryptoAesGcm(env.PLATFORM_ROOT_SECRET, "model.cards.keys")
    : null;
  return {
    async findByModelId({ tenantId, modelId }) {
      const row = await sql
        .prepare(
          `SELECT id, tenant_id, model_id, provider, model, base_url, custom_headers,
                  pi_config, pricing, api_key_cipher, api_key_preview, is_default,
                  created_at, updated_at, archived_at
           FROM model_cards
           WHERE tenant_id = ? AND model_id = ?
           LIMIT 1`,
        )
        .bind(tenantId, modelId)
        .first<RawModelCardRow>();
      return row ? toModelCardRow(row) : null;
    },
    async getApiKey({ tenantId, cardId }) {
      const row = await sql
        .prepare(
          `SELECT api_key_cipher FROM model_cards
           WHERE tenant_id = ? AND id = ?
           LIMIT 1`,
        )
        .bind(tenantId, cardId)
        .first<{ api_key_cipher: string | null }>();
      if (!row?.api_key_cipher || !cipherHelper) return null;
      try {
        return await cipherHelper.decrypt(row.api_key_cipher);
      } catch {
        return null;
      }
    },
  };
}

function mapEnvironmentNetworking(environment: Environment | null) {
  if (!environment || environment.config.type !== "cloud") return undefined;
  const net = environment.config.networking;
  if (!net || net.type !== "limited") return undefined;
  return {
    networking: {
      type: "limited" as const,
      allowed_hosts: [...net.allowedHosts],
      allow_mcp_servers: net.allowMcpServers,
      allow_package_managers: net.allowPackageManagers,
    },
  };
}

function normalizeHeldToolContent(content: unknown): ToolResultContentBlock[] {
  if (content === undefined || content === null) return [];
  if (Array.isArray(content) && content.length === 0) return [];
  return toToolResultDomainContentBlocks(content);
}

const STATELESS_SANDBOX_STATE_TTL_SECONDS = 86_400;

interface StatelessSandboxStateHandle {
  readonly storage: SessionSandboxStateStorage;
  clear(): void;
  flush(): Promise<void>;
}

async function loadStatelessSandboxStorage(
  kv: KVNamespace | undefined,
  key: string,
): Promise<StatelessSandboxStateHandle> {
  const cache = new Map<string, unknown>();
  if (kv) {
    const existing = await kv.get<Record<string, unknown>>(key, "json").catch(() => null);
    if (existing && typeof existing === "object") {
      for (const [entryKey, entryValue] of Object.entries(existing)) {
        cache.set(entryKey, entryValue);
      }
    }
  }
  let dirty = false;
  let cleared = false;
  const storage = {
    kv: {
      get: (entryKey: string) => cache.get(entryKey),
      put: (entryKey: string, value: unknown) => {
        dirty = true;
        cleared = false;
        cache.set(entryKey, value);
      },
      delete: (entryKey: string) => {
        dirty = true;
        return cache.delete(entryKey);
      },
    },
  } as unknown as SessionSandboxStateStorage;

  return {
    storage,
    clear() {
      cache.clear();
      dirty = true;
      cleared = true;
    },
    async flush() {
      if (!kv || !dirty) return;
      if (cache.size === 0 || cleared) {
        await kv.delete(key);
        dirty = false;
        return;
      }
      await kv.put(key, JSON.stringify(Object.fromEntries(cache.entries())), {
        expirationTtl: STATELESS_SANDBOX_STATE_TTL_SECONDS,
      });
      dirty = false;
    },
  };
}

function nextRunStatusFromWire(
  current: Session,
  wireEvents: readonly SessionEvent[],
): Session["status"] {
  for (let i = wireEvents.length - 1; i >= 0; i -= 1) {
    const type = wireEvents[i]!.type;
    if (type === "session.status_terminated") return "terminated";
    if (type === "session.status_rescheduled") return "rescheduling";
    if (type === "session.status_idle") return "idle";
    if (type === "session.status_running") return "running";
  }
  return current.status;
}

/**
 * Build the single-DB serverless Brain step executor for Cloudflare Workers
 * (`OMA_CF_SESSION_BACKEND=stateless`).
 */
export function createCfStatelessStepExecutor(
  env: Env,
  sql: SqlClient,
  dialect: "sqlite" | "postgres",
): CfAgentStatelessExecuteStep {
  const cardSource = createSqlModelCardCredentialSource(sql, env);

  return async (projection, context) => {
    const decision = decideSessionStep(projection);
    if (
      decision.type === "idle"
      || decision.type === "terminated"
      || decision.type === "await_tools"
      || decision.type === "await_client"
    ) {
      return { nextReadyKind: "none" };
    }
    if (decision.type !== "call_model") {
      throw new Error(`cf_stateless_decision_not_supported: ${decision.type}`);
    }

    const { workspaceId, sessionId, threadId } = projection.thread;
    const projectionStore = new SqlSessionProjectionStore(sql, { dialect });
    const persistence = new SqlSessionRuntimeProjectionPersistence(sql, {
      dialect,
      onEventsAppended: createSqlSessionProjectionEventSync(sql, { dialect, store: projectionStore }),
    });

    const stored = await persistence.findCurrent({ workspaceId, sessionId });
    if (!stored || stored.session.archivedAt !== null || stored.session.status === "terminated") {
      return { nextReadyKind: "none" };
    }

    const environment = await new SqlSessionEnvironmentSource(sql).find({
      workspaceId,
      environmentId: stored.session.environmentId,
    });
    const historyRecord = await new SqlSessionRuntimeHistorySource(sql).load({
      workspaceId,
      sessionId,
    });

    const runtimeAgent = encodeRuntimeAgentSnapshot(
      stored.session.agent,
      stored.session,
    ) as unknown as AgentConfig;
    const effectiveHandle =
      (typeof runtimeAgent.model === "string" ? runtimeAgent.model : runtimeAgent.model?.id) || "";
    const resolvedCreds = await resolveWorkspaceModelCredentials(
      cardSource,
      workspaceId,
      effectiveHandle,
    );
    const creds = bindStoredModelCardCredentials(resolvedCreds);
    const piRuntime = createPiModelRuntime({
      model: creds.model,
      apiKey: creds.apiKey,
      provider: creds.provider,
      baseURL: creds.baseURL,
      customHeaders: creds.customHeaders,
      piConfig: creds.piConfig,
      providerOptions:
        typeof runtimeAgent.model !== "string"
        && runtimeAgent.model.provider_options?.pi
        && typeof runtimeAgent.model.provider_options.pi === "object"
        && !Array.isArray(runtimeAgent.model.provider_options.pi)
          ? (runtimeAgent.model.provider_options.pi as Record<string, unknown>)
          : undefined,
      thinkingLevel: typeof runtimeAgent.model === "string" ? undefined : runtimeAgent.model.effort,
      speed: typeof runtimeAgent.model === "string" ? undefined : runtimeAgent.model.speed,
    });
    const model = toAiSdkLanguageModel(piRuntime);

    const localHistory = new InMemoryHistory();
    const seenIds = new Set<string>();
    const wireHistory: SessionEvent[] = [];
    for (const domainEvent of historyRecord?.events ?? []) {
      seenIds.add(domainEvent.id);
      const wire = encodeRuntimeHistoryEvent(domainEvent) as SessionEvent;
      wireHistory.push(wire);
    }
    const initEvents = historyRecord?.initialEvents ?? [];
    for (let idx = initEvents.length - 1; idx >= 0; idx -= 1) {
      const bootId = `bootstrap_${sessionId}:${idx}`;
      if (seenIds.has(bootId)) continue;
      const wire = encodeRuntimeHistoryEvent({
        ...initEvents[idx]!,
        id: bootId,
        processedAt: stored.session.createdAt,
      } as SessionEventView) as SessionEvent;
      wireHistory.unshift(wire);
    }
    for (const wire of wireHistory) {
      localHistory.append(wire);
    }

    let lastUserMessage: UserMessageEvent | undefined;
    for (let i = wireHistory.length - 1; i >= 0; i -= 1) {
      if (wireHistory[i]!.type === "user.message") {
        lastUserMessage = wireHistory[i] as UserMessageEvent;
        break;
      }
    }
    const userMessage: UserMessageEvent = lastUserMessage ?? {
      id: `umsg_${nanoid(12)}`,
      type: "user.message",
      content: [{ type: "text", text: "" }],
      processed_at: stored.session.updatedAt,
    };

    const environmentConfig = mapEnvironmentNetworking(environment);
    const isCloudEnvironment = environment?.config.type === "cloud";
    const sandboxStateKey = `stateless_sandbox:${workspaceId}:${sessionId}`;
    const sandboxStorage = isCloudEnvironment
      ? await loadStatelessSandboxStorage(env.CONFIG_KV, sandboxStateKey)
      : null;

    const buildPortsSandbox = (): PortsSessionSandbox<unknown> =>
      createSessionSandbox(env.SANDBOX_ADAPTER, {
        env,
        storage: sandboxStorage!.storage,
        sandboxId: sessionId.slice(0, 63),
        sandboxImage: null,
        session: () => ({
          tenantId: workspaceId,
          environmentId: stored.session.environmentId,
          sessionId,
          agentId: stored.session.agent.id,
        }),
        harness: () => runtimeAgent.harness ?? null,
        networking: async () => environmentConfig?.networking,
        fence: () => undefined,
        warn: () => undefined,
        idleTimer: {
          schedule: async () => undefined,
          cancel: async () => undefined,
        },
        environmentConfig: async () =>
          environment && environment.config.type === "cloud"
            ? { id: environment.id, config: { packages: environment.config.packages as EnvironmentPackages } }
            : null,
        acpAgent: () => (runtimeAgent.harness === "acp-sandbox" ? runtimeAgent.acp?.agent : undefined),
      });

    let portsSandbox: PortsSessionSandbox<unknown> | null = null;
    let activeWarmupGen: string | null = null;
    let hasWritableManagedMemoryMount = false;
    let sandbox: SandboxExecutor;
    if (isCloudEnvironment) {
      portsSandbox = buildPortsSandbox();
      let warmupGen: string;
      try {
        warmupGen = await portsSandbox.prepare();
        const probeOut = await portsSandbox.exec("true", 15_000);
        if (!probeOut.startsWith("exit=0")) {
          throw new SandboxGoneError("Stateless sandbox liveness probe failed");
        }
      } catch (err) {
        if (!(err instanceof SandboxGoneError)) throw err;
        sandboxStorage!.clear();
        portsSandbox = buildPortsSandbox();
        warmupGen = await portsSandbox.prepare();
      }
      activeWarmupGen = warmupGen;

      const pkgs = environment.config.type === "cloud" ? environment.config.packages : undefined;
      if (pkgs) {
        const setupResult = await ensureEnvironmentPackages(
          { exec: (cmd: string, timeout?: number) => portsSandbox!.exec(cmd, timeout) },
          pkgs as EnvironmentPackages,
        );
        if (setupResult.error) {
          throw new Error(`Environment setup failed at ${setupResult.path}: ${setupResult.error}`);
        }
        portsSandbox.environmentPrepared();
      }

      await portsSandbox.setEnvVars({
        PATH: await environmentCommandPath({
          exec: (cmd: string, timeout?: number) => portsSandbox!.exec(cmd, timeout),
        }),
      });

      if (!supportsSessionOutputMount(portsSandbox)) {
        throw new Error("Session outputs are enabled but the sandbox has no output mount capability");
      }
      await portsSandbox.mountSessionOutputs();
      await portsSandbox.setEnvVars(
        sessionResourceEnvironment({ memoryStores: [], outputs: { path: SESSION_OUTPUTS_PATH } }),
      );

      await applyCloudflareEnvironmentPlainEnv(portsSandbox, environment.openma?.env);

      if (env.MAIN_MCP) {
        const loaded = await loadManagedSessionResources(env.MAIN_MCP, {
          tenantId: workspaceId,
          sessionId,
          runtimeGeneration: warmupGen,
        });
        hasWritableManagedMemoryMount = loaded.resources.some(
          (resource) => resource.type === "memory_store" && resource.access !== "read_only",
        );
        if (loaded.resources.length > 0) {
          await mountSessionResources(portsSandbox, loaded.resources, {
            downloadFile: async (fileId) => (await loaded.fileSource.downloadFile(fileId)).content,
            repositories: proxiedRepositoryAccess(portsSandbox),
            memoryStores: { mode: "native" },
            afterRepositories: () => installGhCli(portsSandbox!),
          });
        }
        await applyCapCliPlaceholderEnvironment({
          source: env.MAIN_MCP,
          tenantId: workspaceId,
          sessionId,
          sandbox: portsSandbox,
          legacy: async () => undefined,
        });
      }
      sandbox = portsSandbox;
    } else {
      sandbox = createNoEnvironmentSandbox();
    }

    const browserHarness = env.BROWSER ? createCfBrowserHarness(env.BROWSER as never) : undefined;
    const codeMode = env.CODEMODE_SANDBOX
      ? {
          remote: () => env.CODEMODE_SANDBOX!.getByName(sessionId) as never,
          interruptBudget: 100_000,
          timeoutMs: 300_000,
          memoryLimitBytes: 32 * 1024 * 1024,
        }
      : undefined;

    const pendingDurableEvents: SessionEvent[] = [];
    const pendingConfirmations: string[] = [];
    const pendingDispatches: string[] = [];

    const allTools = await buildTools(runtimeAgent, sandbox, {
      ...delegationCredentials(creds),
      TAVILY_API_KEY: env.TAVILY_API_KEY,
      toMarkdown: cfWorkersAiToMarkdown(env.AI),
      environmentConfig,
      mcpBinding: env.MAIN_MCP,
      tenantId: workspaceId,
      sessionId,
      codeMode,
      browser: browserHarness,
      ...mainModelToolOptions(
        model,
        effectiveHandle,
        typeof runtimeAgent.model !== "string" ? runtimeAgent.model.provider_options : undefined,
      ),
      broadcastEvent: (ev) => {
        localHistory.append(ev);
        pendingDurableEvents.push(ev);
      },
    });
    const toolDispatcher = createLocalToolDispatcher(() => allTools);

    const emitFrame = (frame: Parameters<ServerlessStepContext["emitDelta"]>[0]) =>
      context.emitDelta(frame).catch(() => undefined);

    let terminalReported = false;
    const runtime: HarnessRuntime = {
      sessionThreadId: threadId === PRIMARY_SESSION_THREAD_ID ? undefined : threadId,
      history: localHistory,
      sandbox,
      broadcast: (ev) => {
        localHistory.append(ev);
        pendingDurableEvents.push(ev);
      },
      broadcastStreamStart: (messageId) =>
        emitFrame({ type: "message_start", messageId, threadId }),
      broadcastChunk: (messageId, delta) =>
        emitFrame({ type: "message_delta", messageId, threadId, delta }),
      broadcastStreamEnd: (messageId, status, errorText) =>
        emitFrame({
          type: "message_end",
          messageId,
          threadId,
          status,
          ...(errorText !== undefined ? { errorText } : {}),
        }),
      broadcastThinkingStart: (thinkingId) =>
        emitFrame({ type: "thinking_start", thinkingId, threadId }),
      broadcastThinkingChunk: (thinkingId, delta) =>
        emitFrame({ type: "thinking_delta", thinkingId, threadId, delta }),
      broadcastThinkingEnd: (thinkingId, status) =>
        emitFrame({ type: "thinking_end", thinkingId, threadId, status }),
      broadcastToolInputStart: (toolUseId, toolName) =>
        emitFrame({
          type: "tool_input_start",
          toolUseId,
          ...(toolName !== undefined ? { toolName } : {}),
          threadId,
        }),
      broadcastToolInputChunk: (toolUseId, delta) =>
        emitFrame({ type: "tool_input_delta", toolUseId, threadId, delta }),
      broadcastToolInputEnd: (toolUseId, status) =>
        emitFrame({ type: "tool_input_end", toolUseId, threadId, status }),
      toolDispatcher,
      pendingConfirmations,
      pendingDispatches,
      consumePendingConfirmation: () => undefined,
      abortSignal: context.signal,
      keepAliveWhile: (fn) => fn(),
    };

    const failureEvents: TurnFailureEventsPort = {
      sessionError: (message, retry_status) => {
        if (retry_status !== "retrying" && terminalReported) return;
        if (retry_status !== "retrying") terminalReported = true;
        const event: SessionEvent = {
          id: `sevt_${nanoid(12)}`,
          type: "session.error",
          error: { type: "unknown_error", message, retry_status },
          processed_at: new Date().toISOString(),
        };
        localHistory.append(event);
        pendingDurableEvents.push(event);
      },
      rescheduled: (reason) => {
        const event: SessionEvent = {
          id: `sevt_${nanoid(12)}`,
          type: "session.status_rescheduled",
          reason,
          processed_at: new Date().toISOString(),
        };
        localHistory.append(event);
        pendingDurableEvents.push(event);
      },
    };

    const harnessName = runtimeAgent.harness || "default";
    const harness = (() => {
      try {
        return resolveHarness(harnessName);
      } catch {
        return resolveHarness("default");
      }
    })();

    const systemPrompt = composeSystemPrompt(runtimeAgent.system);

    try {
      const attempts = await runTurnAttempts({
        run: () =>
          harness.run({
            agent: runtimeAgent,
            userMessage,
            session_id: sessionId,
            tenant_id: workspaceId,
            tools: allTools,
            model,
            pi: piRuntime,
            systemPrompt,
            rawSystemPrompt: runtimeAgent.system ?? "",
            env: {
              ...delegationCredentials(creds),
              TAVILY_API_KEY: env.TAVILY_API_KEY,
              environmentConfig,
            },
            runtime,
          }),
        agentEventCount: () =>
          localHistory.getEvents().filter((e) => e.type.startsWith("agent.")).length,
        isCancelled: (error) => isTurnCancellationError(error) || context.signal.aborted,
        classify: classifyTurnFailure,
        retry: TURN_RETRY,
        signal: context.signal,
        events: failureEvents,
        describe: (error) => (error instanceof Error ? error.message : String(error)),
      });

      if (attempts.type === "exhausted" || attempts.type === "terminal") {
        if (!terminalReported) {
          failureEvents.sessionError(
            attempts.error instanceof Error ? attempts.error.message : String(attempts.error),
            attempts.type === "terminal" ? "terminal" : "exhausted",
          );
        }
        pendingDurableEvents.push({
          id: `sevt_${nanoid(12)}`,
          type: "session.status_idle",
          stop_reason: { type: "retries_exhausted" },
          processed_at: new Date().toISOString(),
        });
      } else if (attempts.type === "completed") {
        const hasStatus = pendingDurableEvents.some(
          (ev) => ev.type === "session.status_idle" || ev.type === "session.status_terminated",
        );
        const dispatchSet = new Set(pendingDispatches);
        const clientConfirmations = pendingConfirmations.filter((id) => !dispatchSet.has(id));
        if (!hasStatus && pendingDispatches.length === 0) {
          pendingDurableEvents.push({
            id: `sevt_${nanoid(12)}`,
            type: "session.status_idle",
            stop_reason:
              clientConfirmations.length > 0
                ? { type: "requires_action", event_ids: clientConfirmations }
                : { type: "end_turn" },
            processed_at: new Date().toISOString(),
          });
        }
      }
      if (portsSandbox !== null && !context.signal.aborted) {
        await portsSandbox.syncStorage("checkpoint");
        if (hasWritableManagedMemoryMount && env.MAIN_MCP && activeWarmupGen !== null) {
          const syncResult = await env.MAIN_MCP.synchronizeManagedMemorySnapshots({
            tenantId: workspaceId,
            sessionId,
            runtimeGeneration: activeWarmupGen,
            executionFence: {
              workspaceId,
              sessionId,
              executionId: context.fence.attemptId,
              attemptId: context.fence.attemptId,
              ownerId: "cf-agent-stateless",
              generation: context.fence.generation,
              expiresAt: new Date(Date.now() + 120_000).toISOString(),
            },
          });
          if (syncResult.type === "fence_lost" || syncResult.type === "not_found") {
            throw new Error(`Stateless managed memory synchronization failed (${syncResult.type})`);
          }
        }
      }
    } finally {
      if (portsSandbox !== null) {
        await portsSandbox.endExecution().catch(() => undefined);
      }
      if (sandboxStorage !== null) {
        await sandboxStorage.flush().catch(() => undefined);
      }
      await context.flushDeltas().catch(() => undefined);
      await disposeTools(allTools).catch(() => undefined);
    }

    if (context.signal.aborted || pendingDurableEvents.length === 0) {
      return { nextReadyKind: "none" };
    }

    const nowIso = new Date().toISOString();
    const wireEvents = pendingDurableEvents.map((ev) => ({
      ...ev,
      id: ev.id ?? `sevt_${nanoid(12)}`,
      processed_at: ev.processed_at ?? nowIso,
      ...(threadId !== PRIMARY_SESSION_THREAD_ID ? { session_thread_id: threadId } : {}),
    }));
    const canonicalEvents: RuntimeProducedSessionEvent[] = [];
    for (const raw of wireEvents) {
      const decoded = decodeRuntimeProducedSessionEvent(raw);
      if (decoded) canonicalEvents.push(decoded);
    }

    if (canonicalEvents.length > 0) {
      for (let casAttempt = 0; casAttempt < 3; casAttempt += 1) {
        if (context.signal.aborted) break;
        const claimRow = await sql
          .prepare(
            `SELECT claim_generation, claim_attempt_id
             FROM session_thread_projection
             WHERE workspace_id = ? AND session_id = ? AND thread_id = ?`,
          )
          .bind(workspaceId, sessionId, threadId)
          .first<{ claim_generation: number | string; claim_attempt_id: string | null }>();
        if (
          !claimRow
          || Number(claimRow.claim_generation) !== context.fence.generation
          || claimRow.claim_attempt_id !== context.fence.attemptId
        ) {
          break;
        }
        const latestSession = await persistence.findCurrent({ workspaceId, sessionId });
        if (!latestSession || latestSession.session.archivedAt !== null) break;
        const projected = await persistence.project({
          workspaceId,
          sessionId,
          expectedRevision: latestSession.revision,
          events: canonicalEvents,
          next: {
            ...latestSession.session,
            status: nextRunStatusFromWire(latestSession.session, wireEvents),
            updatedAt: nowIso > latestSession.session.updatedAt ? nowIso : latestSession.session.updatedAt,
          },
        });
        if (projected.type === "projected") break;
        if (projected.type !== "revision_conflict") break;
      }
    }

    const postProjection = await projectionStore.load({ workspaceId, sessionId, threadId });
    const postDecision = postProjection ? decideSessionStep(postProjection) : { type: "idle" as const };
    const nextReadyKind: SessionThreadReadyKind =
      postDecision.type === "call_model"
        ? "model"
        : postDecision.type === "evaluate_outcome"
          ? "outcome"
          : postDecision.type === "compact"
            ? "compact"
            : "none";
    return { nextReadyKind };
  };
}

function createHeldToolAppender(sql: SqlClient, dialect: "sqlite" | "postgres") {
  let hasEventSeqPromise: Promise<boolean> | null = null;
  const hasEventSeqColumn = (): Promise<boolean> => {
    if (!hasEventSeqPromise) {
      hasEventSeqPromise = (async () => {
        try {
          await sql.prepare("SELECT event_seq FROM managed_session_events LIMIT 0").all();
          return true;
        } catch {
          return false;
        }
      })();
    }
    return hasEventSeqPromise;
  };

  return async (input: {
    workspaceId: string;
    sessionId: string;
    threadId: string;
    toolUseId: string;
    externalHandle?: string;
    content: unknown;
    isError?: boolean;
    processedAtMs: number;
  }): Promise<{ seq: number }> => {
    const withSeq = await hasEventSeqColumn();
    const eventId = `tr_${input.toolUseId}`;
    const existing = await sql
      .prepare(
        `SELECT ${withSeq ? "event_seq" : "1 AS present"}
         FROM managed_session_events
         WHERE workspace_id = ? AND session_id = ? AND id = ?`,
      )
      .bind(input.workspaceId, input.sessionId, eventId)
      .first<{ event_seq?: number | string | null }>();
    if (existing !== null) {
      const existingSeq = Number(existing.event_seq ?? 0);
      return { seq: existingSeq > 0 ? existingSeq : 1 };
    }

    const seqRow = withSeq
      ? await sql
          .prepare(
            `SELECT COALESCE(MAX(event_seq), COUNT(*)) AS base_seq
             FROM managed_session_events
             WHERE workspace_id = ? AND session_id = ?`,
          )
          .bind(input.workspaceId, input.sessionId)
          .first<{ base_seq: number | string | null }>()
      : null;
    const seq = Math.max(0, Number(seqRow?.base_seq ?? 0) || 0) + 1;
    const sessRow = await sql
      .prepare(
        `SELECT COALESCE(MAX(revision), 1) AS revision FROM managed_sessions
         WHERE workspace_id = ? AND id = ?`,
      )
      .bind(input.workspaceId, input.sessionId)
      .first<{ revision: number | string | null }>();
    const revision = Math.max(1, Number(sessRow?.revision ?? 1) || 1);
    const processedAt = new Date(input.processedAtMs).toISOString();
    const canonicalEvent: SessionEventView = {
      id: eventId,
      type: "agent.tool_result",
      toolUseId: input.toolUseId,
      content: normalizeHeldToolContent(input.content),
      ...(input.isError === true ? { isError: true } : {}),
      processedAt,
      ...(input.threadId !== PRIMARY_SESSION_THREAD_ID ? { sessionThreadId: input.threadId } : {}),
    };
    const document = encodeSessionEventDocument(canonicalEvent, { revision, index: 0 });
    const dbThreadId = input.threadId === PRIMARY_SESSION_THREAD_ID ? null : input.threadId;

    const sqlText = withSeq
      ? `INSERT INTO managed_session_events
          (workspace_id, session_id, thread_id, id, type, document, processed_at, event_seq)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, session_id, id) DO NOTHING`
      : `INSERT INTO managed_session_events
          (workspace_id, session_id, thread_id, id, type, document, processed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (workspace_id, session_id, id) DO NOTHING`;
    await sql
      .prepare(sqlText)
      .bind(
        input.workspaceId,
        input.sessionId,
        dbThreadId,
        eventId,
        "agent.tool_result",
        document,
        input.processedAtMs,
        ...(withSeq ? [seq] : []),
      )
      .run();
    void dialect;
    return { seq };
  };
}

async function withStatelessHost<T>(
  env: Env,
  waitUntil: ((promise: Promise<unknown>) => void) | undefined,
  executeStep: CfAgentStatelessExecuteStep | undefined,
  fn: (host: CfStatelessRuntimeHost) => Promise<T>,
): Promise<T> {
  const db = await openCfStatelessSqlClient(env);
  try {
    const host = createCfStatelessRuntimeHost({
      ownerId: "cf-agent-stateless",
      sql: db.sql,
      dialect: db.dialect,
      waitUntil,
      brainQueue: env.HOST_BRAIN_QUEUE as unknown as Parameters<
        typeof createCfStatelessRuntimeHost
      >[0]["brainQueue"],
      appendHeldToolResult: createHeldToolAppender(db.sql, db.dialect),
      executeStep: executeStep ?? createCfStatelessStepExecutor(env, db.sql, db.dialect),
    });
    return await fn(host);
  } finally {
    await db.close();
  }
}

export async function handleCfAgentStatelessHttp(
  request: Request,
  env: Env,
  waitUntil: (promise: Promise<unknown>) => void,
  options: { executeStep?: CfAgentStatelessExecuteStep } = {},
): Promise<Response | null> {
  return withStatelessHost(env, waitUntil, options.executeStep, (host) =>
    createCfStatelessHttpHandler({
      host,
      internalSecret: env.STATELESS_INTERNAL_SECRET,
    }).tryFetch(request),
  );
}

export async function handleCfAgentStatelessScheduled(
  env: Env,
  options: { executeStep?: CfAgentStatelessExecuteStep } = {},
): Promise<CfStatelessScheduledResult> {
  return withStatelessHost(env, undefined, options.executeStep, (host) =>
    handleCfStatelessScheduled({ host }),
  );
}

export async function handleCfAgentStatelessQueueBatch(
  batch: CfQueueBatchLike<CfStatelessBrainQueueMessage>,
  env: Env,
  waitUntil: (promise: Promise<unknown>) => void,
  options: { executeStep?: CfAgentStatelessExecuteStep } = {},
): Promise<{ acked: number; retried: number; claimedTotal: number }> {
  return withStatelessHost(env, waitUntil, options.executeStep, (host) =>
    handleCfStatelessBrainQueueBatch(batch, { host }),
  );
}
