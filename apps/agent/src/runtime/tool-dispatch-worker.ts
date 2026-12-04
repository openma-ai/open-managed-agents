import {
  CODEMODE_TOOL_NAME,
  buildTools,
  delegationCredentials,
  disposeTools,
  resolveProxiedToolCall,
  resolveToolCapability,
  ToolFailureError,
  type CodemodeCheckpoint,
  type CodemodeRuntime,
  type HistoryStore,
  type ResolvedModelCardCredentials,
  type SandboxExecutor,
} from "@open-managed-agents/agent-harness";
import type { LanguageModel } from "ai";
import type { SharedV3ProviderOptions } from "@ai-sdk/provider";
import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import type { BrowserHarness } from "@open-managed-agents/browser-harness";
import {
  DEFAULT_MAX_TOOL_REQUEST_ATTEMPTS,
  ToolRequestDispatcher,
  ToolRequestWorker,
  type ToolDispatcherPort,
  type ToolRequest,
  type ToolRequestFence,
  type ToolRequestResult,
  type ToolWorkerMetricEvent,
} from "@open-managed-agents/session-runtime-contract";
import type { SessionExecutionFence } from "@open-managed-agents/session-runtime-contract/coordination";
import { toolRequestSandboxTokenRef } from "@open-managed-agents/sandbox-gateway-sql";
import {
  generateEventId,
  type ContentBlock,
  type EnvironmentConfig,
  type SessionEvent,
  type UserToolResultEvent,
} from "@open-managed-agents/shared";
import type { Env } from "@open-managed-agents/shared";
import { CfD1SqlClient } from "@open-managed-agents/sql-client/adapters/cf-d1";
import { SqlToolRequestStore } from "@open-managed-agents/managed-agents-adapters-sql";
import { buildCfTenantDbProvider } from "@open-managed-agents/services";
import { cfWorkersAiToMarkdown } from "@open-managed-agents/markdown";
import type { SandboxExecutionFence } from "./cloudflare-session-sandbox";
import { buildToolDrainQueueMessage, enqueueSessionWork } from "./session-do-control-plane";

export interface ToolDispatchState {
  tenant_id: string;
  session_id: string;
  environment_id: string;
}

export interface ToolDispatchWakeupArgs {
  delay_seconds?: number;
  at?: string;
  cron?: string;
  prompt: string;
}

export interface ToolDispatchWakeup {
  id: string;
  fire_at?: string;
  cron?: string;
  prompt: string;
  kind: "one_shot" | "cron";
}

export interface ToolDispatchScheduleResult {
  id: string;
  fire_at?: string;
  cron?: string;
  kind: "one_shot" | "cron";
}

export interface ToolDispatchHost {
  readonly env: Env;
  readonly ctx: DurableObjectState;
  state: ToolDispatchState;
  getThreadAgentConfig(threadId: string): Promise<AgentConfig | null>;
  getEnvConfig(envId: string): Promise<EnvironmentConfig | null>;
  getOrCreateSandbox(): Promise<SandboxExecutor>;
  bindSandboxToExecution(
    sandbox: SandboxExecutor,
    signal: AbortSignal | undefined,
    fence: SessionExecutionFence | undefined,
    laneId: string,
  ): SandboxExecutor;
  resolveModelCardCredentials(handle: string): Promise<ResolvedModelCardCredentials>;
  resolveAuxModel?(agent: AgentConfig): Promise<{
    model: LanguageModel;
    modelInfo: { model_id: string };
    providerOptions?: SharedV3ProviderOptions;
  } | null>;
  rebindSandboxEgress?(): Promise<void>;
  armToolWorkerAlarm?(atMs: number): Promise<void>;
  agentModelHandle(agent: AgentConfig): string;
  getBrowserHarness(): BrowserHarness | null;
  persistAndBroadcastEvent(event: SessionEvent, laneId?: string): void;
  scheduleWakeup(args: ToolDispatchWakeupArgs): Promise<ToolDispatchScheduleResult>;
  cancelWakeup(id: string): Promise<{ cancelled: boolean }>;
  listWakeups(): ToolDispatchWakeup[];
  openHistory(): HistoryStore;
  toolUseAlreadyAnswered(toolUseId: string, history: HistoryStore): boolean;
  enqueueQueueInputIfNew(event: SessionEvent): boolean;
  schedule(delayMs: number, callback: string): Promise<unknown>;
  dispatchEventQueue(threadId: string): Promise<void>;
}

export interface ToolResultHost {
  toolUseAlreadyAnswered(toolUseId: string, history: HistoryStore): boolean;
  toolUseExists(toolUseId: string, history: HistoryStore): boolean;
  acceptNoEffectAnswer(event: SessionEvent, history: HistoryStore): Response;
  processedNow(): string;
  appendToolResultTranscript(event: SessionEvent, threadId: string): void;
  markAcceptedEventsProcessed(eventIds: string[], processedAt: string): void;
  enqueueQueueInputIfNew(event: SessionEvent): boolean;
  broadcastPendingFrame(event: SessionEvent, threadId: string): void;
  schedule(delayMs: number, callback: string): Promise<unknown>;
  dispatchEventQueue(threadId: string): Promise<void>;
}

export interface ToolDispatchAdapters {
  processedNow(): string;
  appendToolResultTranscript(event: SessionEvent, threadId: string): void;
  broadcastPendingFrame(event: SessionEvent, threadId: string): void;
  delegateToAgentForTool(
    agentId: string,
    message: string,
    threadId: string,
    sandbox: SandboxExecutor,
    signal: AbortSignal,
  ): Promise<string>;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Preserve structured multimodal content blocks when converting worker output to CMA tool_result content. */
export function toCfToolResultContentBlocks(value: unknown): ContentBlock[] {
  if (typeof value === "string") {
    return [{ type: "text", text: value }];
  }
  if (Array.isArray(value)) {
    const blocks = value.filter(
      (item): item is ContentBlock => isObjectRecord(item) && typeof item.type === "string",
    );
    if (blocks.length === value.length && blocks.length > 0) {
      return blocks;
    }
  }
  if (isObjectRecord(value) && typeof value.type === "string") {
    if (value.type === "text" || value.type === "image" || value.type === "document") {
      return [value as unknown as ContentBlock];
    }
  }
  return [{ type: "text", text: JSON.stringify(value) ?? String(value) }];
}

const CF_TOOL_WORKER_POLL_LIMIT = 4;
const CF_TOOL_WORKER_MAX_SESSION_CONCURRENCY = 4;
const CF_TOOL_WORKER_LEASE_TTL_MS = 60_000;
const CF_TOOL_WORKER_RESOURCE_LOCK_TIMEOUT_MS = 60_000;

/** Session-local adapter for the durable dispatcher/worker split on Cloudflare. */
export class SessionToolDispatchController {
  private readonly runs = new Map<string, Promise<void>>();
  private readonly wakePending = new Set<string>();
  private readonly wakeResolvers = new Map<string, () => void>();
  private readonly dispatchers = new Map<string, Promise<ToolRequestDispatcher>>();
  private readonly nonParkingThreads = new Set<string>();
  private readonly activeWorkers = new Map<string, ToolRequestWorker>();
  private readonly sessionAborts = new Map<string, AbortController>();
  private readonly activeDrainFences = new Map<
    string,
    {
      holderRequestId: string;
      holderFence: SandboxExecutionFence;
      entries: Map<string, SandboxExecutionFence>;
    }
  >();

  constructor(
    private readonly host: ToolDispatchHost,
    private readonly adapters: ToolDispatchAdapters,
  ) {}

  /** Stable sandbox execution fence while parked durable tools are executing. */
  activeSandboxFence(): SandboxExecutionFence | undefined {
    const sessionId = this.host.state.session_id;
    if (!sessionId) return undefined;
    return this.activeDrainFences.get(sessionId)?.holderFence;
  }

  /** Whether a durable tool worker drain or sandbox execution is active in memory. */
  hasActiveDrain(): boolean {
    return this.runs.size > 0 || this.activeDrainFences.size > 0;
  }

  private hasLocalToolEvidence(): boolean {
    if (this.hasActiveDrain()) return true;
    const pending = (this.host.state as { pending_tool_calls?: Array<{ execution?: string }> }).pending_tool_calls;
    if (pending?.some((item) => item.execution === "worker")) return true;
    try {
      const row = this.host.ctx.storage.sql
        .exec<{ present: number }>("SELECT 1 AS present FROM events WHERE type = 'agent.tool_use' LIMIT 1")
        .toArray()[0];
      return row !== undefined;
    } catch {
      return false;
    }
  }

  /** Cold-start / alarm recovery: inspect tenant D1 for any queued, claimed,
   * or completed-unpublished tool requests for this Session, wake the worker
   * drain, and return the earliest alarm timestamp needed as a lease/eviction safety net. */
  async recoverSession(): Promise<{ hasOpenRequests: boolean; nextWakeAtMs: number | null }> {
    const state = this.host.state;
    if (!state.tenant_id || !state.session_id || !this.hasTenantDatabase() || !this.hasLocalToolEvidence()) {
      return { hasOpenRequests: false, nextWakeAtMs: null };
    }
    const db = await buildCfTenantDbProvider(this.host.env).resolve(state.tenant_id);
    const sql = new CfD1SqlClient(db);
    const open = await sql
      .prepare(
        `SELECT state, lease_expires_at_ms
           FROM managed_tool_requests
          WHERE workspace_id = ? AND session_id = ?
            AND (state IN ('queued', 'claimed') OR (state = 'completed' AND published_at_ms IS NULL))`,
      )
      .bind(state.tenant_id, state.session_id)
      .all<{ state: string; lease_expires_at_ms: number | string | null }>();
    const rows = open.results ?? [];
    if (rows.length === 0) {
      return { hasOpenRequests: false, nextWakeAtMs: null };
    }
    const now = Date.now();
    let nextWakeAtMs: number | null = null;
    for (const row of rows) {
      const candidate = row.state === "claimed" && row.lease_expires_at_ms !== null
        ? Math.max(now + 250, Number(row.lease_expires_at_ms) + 250)
        : now + 5_000;
      nextWakeAtMs = nextWakeAtMs === null ? candidate : Math.min(nextWakeAtMs, candidate);
    }
    this.wake(state.session_id);
    return { hasOpenRequests: true, nextWakeAtMs };
  }

  dispatcher(
    threadId: string,
    options: { parkAfterEnqueue?: boolean } = {},
  ): ToolDispatcherPort | undefined {
    const state = this.host.state;
    if (!state.tenant_id || !state.session_id) return undefined;
    const parkAfterEnqueue = options.parkAfterEnqueue ?? true;
    if (!parkAfterEnqueue) {
      this.nonParkingThreads.add(threadId);
    }
    const cacheKey = `${state.tenant_id}:${state.session_id}:${threadId}:${parkAfterEnqueue ? "park" : "wait"}`;
    const getDispatcher = (): Promise<ToolRequestDispatcher> => {
      let cached = this.dispatchers.get(cacheKey);
      if (!cached) {
        cached = this.createStore(state.tenant_id).then(
          (store) =>
            new ToolRequestDispatcher({
              store,
              workspaceId: state.tenant_id,
              sessionId: state.session_id,
              sessionThreadId: threadId,
              parkAfterEnqueue,
              pollIntervalMs: parkAfterEnqueue ? 50 : 10,
              onEnqueued: (request) => this.wake(request.sessionId),
            }),
        );
        cached.catch(() => {
          if (this.dispatchers.get(cacheKey) === cached) {
            this.dispatchers.delete(cacheKey);
          }
        });
        this.dispatchers.set(cacheKey, cached);
      }
      return cached;
    };
    return {
      dispatch: async (input, signal) => {
        const inner = await getDispatcher();
        return inner.dispatch(input, signal);
      },
    };
  }

  /** Cancel queued/claimed durable tool requests for this session and abort active executions. */
  async cancelSession(threadId?: string): Promise<void> {
    const state = this.host.state;
    if (!state.tenant_id || !state.session_id) return;
    // Inline subagent interrupts only abort the subagent AbortSignal; primary or
    // session-wide interrupts cancel durable tool requests for the session.
    if (threadId !== undefined && threadId !== "sthr_primary" && this.nonParkingThreads.has(threadId)) {
      return;
    }
    this.sessionAborts.get(state.session_id)?.abort();
    this.activeWorkers.get(state.session_id)?.abortSession({
      workspaceId: state.tenant_id,
      sessionId: state.session_id,
    });
    if (!this.hasTenantDatabase()) return;
    const store = await this.createStore(state.tenant_id);
    await store.cancelSession({
      workspaceId: state.tenant_id,
      sessionId: state.session_id,
      cancelledAt: new Date().toISOString(),
    });
  }

  private hasTenantDatabase(): boolean {
    const bag = this.host.env as unknown as Record<string, unknown>;
    if (bag.MAIN_DB) return true;
    return Object.keys(bag).some((key) => /^AUTH_DB_\d+$/u.test(key) && Boolean(bag[key]));
  }

  private async createStore(tenantId: string): Promise<SqlToolRequestStore> {
    const db = await buildCfTenantDbProvider(this.host.env).resolve(tenantId);
    return new SqlToolRequestStore(new CfD1SqlClient(db), { dialect: "sqlite" });
  }

  /** Execute a single synchronous tool drain pass (invoked by Cloudflare Queue Consumer or internal RPC). */
  async drainNow(sessionId: string): Promise<void> {
    const existing = this.runs.get(sessionId);
    if (existing) {
      this.wakePending.add(sessionId);
      const notify = this.wakeResolvers.get(sessionId);
      if (notify) {
        this.wakeResolvers.delete(sessionId);
        notify();
      }
      await existing;
      return;
    }
    const run = this.drainSession(sessionId);
    this.runs.set(sessionId, run);
    try {
      await run;
    } finally {
      if (this.runs.get(sessionId) === run) {
        this.runs.delete(sessionId);
      }
    }
  }

  private wake(sessionId: string): void {
    // Arm a durable DO alarm safety net so eviction/hibernation before drain
    // completes still reclaims and finishes open D1 tool requests.
    void this.host.armToolWorkerAlarm?.(Date.now() + Math.min(15_000, CF_TOOL_WORKER_LEASE_TTL_MS)).catch(() => undefined);

    // 0-hold Control Plane path (ADR 0019): when SESSION_WORK_QUEUE is bound,
    // enqueue a ~2ms tool_drain hint and return immediately so SessionDO
    // hibernates at $0 wall-clock GB-s while the Queue Consumer Worker drains.
    const workQueue = this.host.env.SESSION_WORK_QUEUE;
    const workspaceId = this.host.state.tenant_id;
    if (workQueue && workspaceId && !this.runs.has(sessionId)) {
      this.host.ctx.waitUntil(
        enqueueSessionWork(
          workQueue,
          buildToolDrainQueueMessage({ workspaceId, sessionId }),
        ).catch((error) => {
          console.error("[session_do] SESSION_WORK_QUEUE tool_drain enqueue failed; falling back inline", error);
          this.wakeInline(sessionId);
        }),
      );
      return;
    }
    this.wakeInline(sessionId);
  }

  private wakeInline(sessionId: string): void {
    const existing = this.runs.get(sessionId);
    if (existing) {
      this.wakePending.add(sessionId);
      const notify = this.wakeResolvers.get(sessionId);
      if (notify) {
        this.wakeResolvers.delete(sessionId);
        notify();
      }
      return;
    }
    const run = Promise.resolve().then(() => this.drainSession(sessionId));
    this.runs.set(sessionId, run);
    this.host.ctx.waitUntil(
      run
        .catch((error) => {
          console.error("[session_do] tool worker tick failed", error);
        })
        .finally(() => {
          if (this.runs.get(sessionId) !== run) return;
          this.runs.delete(sessionId);
          if (this.wakePending.delete(sessionId)) this.wakeInline(sessionId);
        }),
    );
  }

  private waitForWake(sessionId: string, signal: AbortSignal): Promise<void> {
    if (this.wakePending.delete(sessionId) || signal.aborted) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const done = () => {
        signal.removeEventListener("abort", done);
        if (this.wakeResolvers.get(sessionId) === done) {
          this.wakeResolvers.delete(sessionId);
        }
        resolve();
      };
      this.wakeResolvers.set(sessionId, done);
      signal.addEventListener("abort", done, { once: true });
    });
  }

  private async drainSession(sessionId: string): Promise<void> {
    const state = this.host.state;
    const store = await this.createStore(state.tenant_id);
    const abortController = new AbortController();
    this.sessionAborts.set(sessionId, abortController);
    const worker = new ToolRequestWorker({
      store,
      workerId: `session-worker:${state.session_id}`,
      leaseTtlMs: CF_TOOL_WORKER_LEASE_TTL_MS,
      pollLimit: CF_TOOL_WORKER_POLL_LIMIT,
      maxSessionConcurrency: CF_TOOL_WORKER_MAX_SESSION_CONCURRENCY,
      maxAttempts: DEFAULT_MAX_TOOL_REQUEST_ATTEMPTS,
      resourceLockTimeoutMs: CF_TOOL_WORKER_RESOURCE_LOCK_TIMEOUT_MS,
      pollIntervalMs: 1,
      execute: (request, signal, fence) => this.execute(request, signal, fence),
      onCompleted: (request) => this.publish(request),
      onMetric: (event: ToolWorkerMetricEvent) => {
        if (
          event.type === "unknown_outcome" ||
          event.type === "stale_result_rejected" ||
          event.type === "exhausted" ||
          event.type === "lock_timeout"
        ) {
          console.warn("[session_do] tool_worker", JSON.stringify(event));
        }
      },
    });
    this.activeWorkers.set(sessionId, worker);
    const inFlight = new Set<Promise<void>>();
    const signal = abortController.signal;
    try {
      while (!signal.aborted) {
        const { started } = await worker.pollAndStart(signal, { sessionId });
        for (const task of started) {
          const tracked = task.finally(() => {
            inFlight.delete(tracked);
          });
          inFlight.add(tracked);
        }
        if (inFlight.size === 0) {
          if (this.wakePending.delete(sessionId)) continue;
          break;
        }
        await Promise.race([
          ...inFlight,
          this.waitForWake(sessionId, signal),
        ]);
      }
      await Promise.allSettled(inFlight);
      if (!signal.aborted) {
        await worker.drainPublishable({ sessionId });
      }
    } finally {
      if (this.activeWorkers.get(sessionId) === worker) {
        this.activeWorkers.delete(sessionId);
      }
      if (this.sessionAborts.get(sessionId) === abortController) {
        this.sessionAborts.delete(sessionId);
      }
      this.wakeResolvers.delete(sessionId);
    }
  }

  private codemode(): CodemodeRuntime | undefined {
    const namespace = this.host.env.CODEMODE_SANDBOX;
    if (!namespace) return undefined;
    const state = this.host.state;
    return {
      remote: () => namespace.getByName(state.session_id) as unknown as ReturnType<NonNullable<CodemodeRuntime["remote"]>>,
      interruptBudget: 100_000,
      timeoutMs: 300_000,
      memoryLimitBytes: 32 * 1024 * 1024,
      checkpointStore: {
        load: (key) => this.host.ctx.storage.get<CodemodeCheckpoint>(key).then((value) => value ?? null),
        save: (key, checkpoint) => this.host.ctx.storage.put(key, checkpoint),
        clear: (key) => this.host.ctx.storage.delete(key).then(() => undefined),
      },
      checkpointKey: (toolCallId) => `codemode-checkpoint:${state.session_id}:${toolCallId}`,
    };
  }

  private async execute(
    request: ToolRequest,
    signal: AbortSignal,
    fence: ToolRequestFence,
  ): Promise<Pick<ToolRequestResult, "status" | "content" | "isError" | "outcome">> {
    const state = this.host.state;
    const threadId = request.sessionThreadId ?? "sthr_primary";
    const parkedWorkerExecution = !this.nonParkingThreads.has(threadId);
    if (parkedWorkerExecution) {
      const ref = toolRequestSandboxTokenRef({
        workspaceId: fence.workspaceId,
        sessionId: fence.sessionId,
        requestId: fence.requestId,
        attemptId: fence.attemptId,
        ownerId: fence.ownerId,
        generation: fence.generation,
      });
      const requestFence: SandboxExecutionFence = {
        executionId: ref.executionId,
        attemptId: ref.attemptId,
        ownerId: ref.ownerId,
        generation: ref.generation,
      };
      const existing = this.activeDrainFences.get(request.sessionId);
      if (existing) {
        existing.entries.set(request.id, requestFence);
      } else {
        this.activeDrainFences.set(request.sessionId, {
          holderRequestId: request.id,
          holderFence: requestFence,
          entries: new Map([[request.id, requestFence]]),
        });
      }
    }
    try {
      const agent = await this.host.getThreadAgentConfig(threadId);
      if (!agent) throw new Error("Agent not found for tool request");
      const sandbox = this.host.bindSandboxToExecution(
        await this.host.getOrCreateSandbox(),
        signal,
        undefined,
        threadId,
      );
      const target = resolveProxiedToolCall(request.toolName, request.args);
      const attachMcp = target.toolName === CODEMODE_TOOL_NAME
        || target.toolName === "mcp_invoke"
        || target.toolName.startsWith("mcp__");
      const effectiveAgent = attachMcp ? agent : { ...agent, mcp_servers: [] };
      const [credentials, auxResolved, environmentConfig] = await Promise.all([
        this.host.resolveModelCardCredentials(this.host.agentModelHandle(agent)),
        this.host.resolveAuxModel ? this.host.resolveAuxModel(agent) : Promise.resolve(null),
        state.environment_id
          ? this.host.getEnvConfig(state.environment_id).then((cfg) => cfg?.config)
          : Promise.resolve(undefined),
      ]);
      const tools = await buildTools(effectiveAgent, sandbox, {
        ...delegationCredentials(credentials),
        TAVILY_API_KEY: this.host.env.TAVILY_API_KEY,
        toMarkdown: cfWorkersAiToMarkdown(this.host.env.AI),
        environmentConfig,
        ...(attachMcp ? { mcpBinding: this.host.env.MAIN_MCP } : {}),
        tenantId: state.tenant_id,
        sessionId: state.session_id,
        codeMode: this.codemode(),
        browser: this.host.getBrowserHarness() ?? undefined,
        auxModel: auxResolved?.model,
        auxModelInfo: auxResolved?.modelInfo,
        auxProviderOptions: auxResolved?.providerOptions,
        broadcastEvent: (event) => this.host.persistAndBroadcastEvent(event, threadId),
        scheduleWakeup: (args) => this.host.scheduleWakeup(args),
        cancelWakeup: (id) => this.host.cancelWakeup(id),
        listWakeups: () => this.host.listWakeups(),
        delegateToAgent: (agentId, message) =>
          this.adapters.delegateToAgentForTool(agentId, message, threadId, sandbox, signal),
      }, { enforcePermissions: false });
      try {
        const tool = tools[target.toolName];
        if (!tool?.execute) throw new Error(`Tool ${target.toolName} is not executable`);
        const value = await tool.execute(target.args, {
          toolCallId: request.toolUseId,
          messages: [],
          abortSignal: signal,
        });
        return { status: "succeeded", content: value, isError: false };
      } catch (error) {
        if (signal.aborted) throw error;
        const dispatchedUnknown = error !== null && typeof error === "object"
          && "outcome" in error && (error as { outcome?: unknown }).outcome === "dispatched_unknown";
        return {
          status: "failed",
          isError: true,
          ...(dispatchedUnknown ? { outcome: "dispatched_unknown" as const } : {}),
          content: error instanceof Error ? error.message : String(error),
        };
      } finally {
        await disposeTools(tools);
      }
    } finally {
      if (parkedWorkerExecution) {
        const active = this.activeDrainFences.get(request.sessionId);
        if (active) {
          active.entries.delete(request.id);
          if (active.entries.size === 0) {
            this.activeDrainFences.delete(request.sessionId);
          } else if (active.holderRequestId === request.id) {
            const next = active.entries.entries().next().value;
            if (next !== undefined) {
              active.holderRequestId = next[0];
              active.holderFence = next[1];
              await this.host.rebindSandboxEgress?.().catch(() => undefined);
            }
          }
        }
      }
    }
  }

  private async publish(request: ToolRequest): Promise<void> {
    if (request.result === null) return;
    const threadId = request.sessionThreadId ?? "sthr_primary";
    // Inline subagent threads wait directly on `SqlToolRequestStore` via a
    // non-parking dispatcher instead of posting primary `user.tool_result` receipts.
    if (this.nonParkingThreads.has(threadId)) return;
    const history = this.host.openHistory();
    if (this.host.toolUseAlreadyAnswered(request.toolUseId, history)) return;
    if (request.result.outcome === "dispatched_unknown") {
      const warningExists = history.getEvents().some(
        (candidate) => candidate.type === "session.warning"
          && candidate.source === "tool_outcome_unknown"
          && ((candidate.details as Record<string, unknown> | undefined)?.tool_use_id === request.toolUseId
            || (candidate.details as Record<string, unknown> | undefined)?.toolUseId === request.toolUseId),
      );
      if (!warningExists) {
        this.host.persistAndBroadcastEvent({
          type: "session.warning",
          source: "tool_outcome_unknown",
          message: "The tool outcome is unknown. Observe its error; another attempt at the same effect requires explicit authorization.",
          ...(threadId !== "sthr_primary" ? { session_thread_id: threadId } : {}),
          details: { outcome: "dispatched_unknown", tool_use_id: request.toolUseId },
        } as SessionEvent, threadId);
      }
    }
    const event = {
      id: `tool-result:${request.id}`,
      type: "user.tool_result" as const,
      tool_use_id: request.toolUseId,
      content: toCfToolResultContentBlocks(request.result.content),
      is_error: request.result.isError,
      ...(threadId !== "sthr_primary" ? { session_thread_id: threadId } : {}),
    } as unknown as UserToolResultEvent & { id: string; processed_at?: string };
    event.processed_at = this.adapters.processedNow();
    const queued = this.host.enqueueQueueInputIfNew(event);
    if (!queued) return;
    this.adapters.broadcastPendingFrame(event, threadId);
    try { await this.host.schedule(5, "recoverEventQueue"); } catch {}
    await this.host.dispatchEventQueue(threadId);
  }
}

export function createCodemodeRuntime(
  namespace: { getByName(name: string): unknown } | undefined,
  storage: DurableObjectStorage,
  sessionId: string,
): CodemodeRuntime | undefined {
  if (!namespace) return undefined;
  return {
    remote: () => namespace.getByName(sessionId) as ReturnType<NonNullable<CodemodeRuntime["remote"]>>,
    interruptBudget: 100_000,
    timeoutMs: 300_000,
    memoryLimitBytes: 32 * 1024 * 1024,
    checkpointStore: {
      load: (key) => storage.get<CodemodeCheckpoint>(key).then((value) => value ?? null),
      save: (key, checkpoint) => storage.put(key, checkpoint),
      clear: (key) => storage.delete(key).then(() => undefined),
    },
    checkpointKey: (toolCallId) => `codemode-checkpoint:${sessionId}:${toolCallId}`,
  };
}

export async function acceptToolResultEvent(
  host: ToolResultHost,
  toolResult: UserToolResultEvent,
  history: HistoryStore,
): Promise<Response> {
  const threadId = (toolResult as { session_thread_id?: string }).session_thread_id ?? "sthr_primary";
  if (host.toolUseAlreadyAnswered(toolResult.tool_use_id, history)) {
    return host.acceptNoEffectAnswer(toolResult, history);
  }
  if (!host.toolUseExists(toolResult.tool_use_id, history)) {
    return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error",
      message: `tool_use_id ${toolResult.tool_use_id} does not match any tool use in this session` } }),
      { status: 400, headers: { "content-type": "application/json" } });
  }
  const stamped = toolResult as UserToolResultEvent & { id?: string; processed_at?: string };
  if (!stamped.id) stamped.id = `sevt_${generateEventId()}`;
  stamped.processed_at = host.processedNow();
  host.markAcceptedEventsProcessed([stamped.id], stamped.processed_at);
  const transcript: SessionEvent = {
    type: "agent.tool_result",
    tool_use_id: toolResult.tool_use_id,
    content: toolResult.content,
    parent_event_id: toolResult.tool_use_id,
    ...(toolResult.is_error === true ? { is_error: true } : {}),
    ...(threadId !== "sthr_primary" ? { session_thread_id: threadId } : {}),
  } as unknown as SessionEvent;
  // Publish the harness transcript at admission time. This makes a worker
  // result durable before a concurrent client answer can resume the model,
  // while the user.tool_result remains the public CMA receipt in the queue.
  host.appendToolResultTranscript(transcript, threadId);
  const enqueued = host.enqueueQueueInputIfNew(toolResult);
  if (enqueued) host.broadcastPendingFrame(toolResult, threadId);
  if (enqueued) {
    try { await host.schedule(5, "recoverEventQueue"); } catch {}
  }
  if (enqueued) await host.dispatchEventQueue(threadId);
  return new Response(null, { status: 202 });
}

/**
 * Dispatch an approved `always_ask` tool call through the durable worker for
 * built-in sandbox tools, or execute live host/MCP tools in-turn.
 */
export async function executeConfirmedToolDispatch(input: {
  allTools: Record<string, {
    execute?: (args: unknown, opts: { toolCallId: string; messages: unknown[]; abortSignal?: AbortSignal }) => Promise<unknown>;
    metadata?: { openmaHostOrchestration?: boolean };
  }>;
  pending: { toolCallId: string; toolName: string; args: Record<string, unknown> };
  dispatcher: ToolDispatcherPort | undefined;
  parentSignal: AbortSignal | undefined;
  markPendingAsWorker(): void;
  emitResult(event: SessionEvent): void;
}): Promise<"answered" | "dispatched"> {
  const { allTools, pending, dispatcher, parentSignal, markPendingAsWorker, emitResult } = input;
  const target = resolveProxiedToolCall(pending.toolName, pending.args);
  const originalTool = allTools[target.toolName];
  const isHostInTurn = target.toolName.startsWith("mcp__")
    || originalTool?.metadata?.openmaHostOrchestration === true;

  if (!isHostInTurn && dispatcher) {
    const capability = resolveToolCapability(originalTool, target.args);
    const dispatched = await dispatcher.dispatch(
      {
        toolCallId: pending.toolCallId,
        toolName: pending.toolName,
        args: pending.args,
        concurrency: capability.concurrency,
        ...(capability.resourceKey !== undefined ? { resourceKey: capability.resourceKey } : {}),
      },
      parentSignal ?? new AbortController().signal,
    );
    if (dispatched.pending) {
      markPendingAsWorker();
      return "dispatched";
    }
    emitResult({
      type: "agent.tool_result",
      tool_use_id: pending.toolCallId,
      content: typeof dispatched.content === "string" ? dispatched.content : JSON.stringify(dispatched.content),
      ...(dispatched.isError ? { is_error: true } : {}),
      parent_event_id: pending.toolCallId,
    } as SessionEvent);
    return "answered";
  }

  if (originalTool?.execute) {
    try {
      const result = await originalTool.execute(target.args, {
        toolCallId: pending.toolCallId,
        messages: [],
        abortSignal: parentSignal,
      });
      emitResult({
        type: "agent.tool_result",
        tool_use_id: pending.toolCallId,
        content: typeof result === "string" ? result : JSON.stringify(result),
        is_error: false,
        parent_event_id: pending.toolCallId,
      } as SessionEvent);
    } catch (e) {
      emitResult({
        type: "agent.tool_result",
        tool_use_id: pending.toolCallId,
        content: e instanceof ToolFailureError ? e.message : `Error: ${e instanceof Error ? e.message : String(e)}`,
        is_error: true,
        parent_event_id: pending.toolCallId,
      } as SessionEvent);
    }
  }
  return "answered";
}
