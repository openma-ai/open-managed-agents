/**
 * Cloudflare `SessionDO` Port Wiring & Fetch/WebSocket Bootstrap Helpers.
 *
 * Composes all 10 `session-host/*` ports plus host bridges (`ToolDispatchHost`,
 * `ToolResultHost`, `SessionDoBrainBridgeHost`, `SessionSandboxRuntime`) over
 * `SessionDoHostAccess` so `SessionDO` stays a pure DO startup & wiring shell.
 */

import type { SharedV3ProviderOptions } from "@ai-sdk/provider";
import type { LanguageModel } from "ai";
import {
  type CodemodeRuntime,
  type HarnessLease,
  type HistoryStore,
  type SandboxExecutor,
} from "@open-managed-agents/agent-harness";
import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import type { BrowserHarness, BrowserSession } from "@open-managed-agents/browser-harness";
import type { SessionBudgetGate } from "@open-managed-agents/domain/sessions";
import type { EventLogRepo, QueueInputRow, StreamRepo } from "@open-managed-agents/event-log";
import { ensureSchema as ensureEventLogSchema } from "@open-managed-agents/event-log/cf-do";
import type { SessionUsageMeter } from "@open-managed-agents/managed-agents-application";
import type { SessionMemoryResourceFact } from "@open-managed-agents/runtime-resource-contract";
import {
  SessionSandboxRuntime,
  type PortsSessionSandbox,
  type RuntimeAdapter,
} from "@open-managed-agents/session-runtime";
import type { ToolDispatcherPort } from "@open-managed-agents/session-runtime-contract";
import type { SessionExecutionFence } from "@open-managed-agents/session-runtime-contract/coordination";
import type { SqlSessionExecutionStore } from "@open-managed-agents/session-runtime-sql/coordination";
import type { SessionWakeupApplication } from "@open-managed-agents/session-wakeup";
import type { CloudflareSessionWakeupScheduler } from "@open-managed-agents/session-wakeup-cloudflare";
import type { Env, MonotonicClock, SessionEvent, UserMessageEvent } from "@open-managed-agents/shared";
import { publishAgentsApiArtifacts } from "../artifact-publication";
import { CF_WORK_FINALIZATION_PREFIX, handleCfWorkFinalization } from "../cf-work-finalization-host";
import type { CfWorkLeaseScope } from "../cf-work-lease-recovery";
import type { CfE2BWorkLease } from "../cf-work-provider-lease";
import { CF_WORK_DISPATCH_PATH, dispatchCfWorkRunnerRequest } from "../cf-work-runner-entry";
import {
  isRemoteBrainFenceCurrent,
  type SessionDoBrainBridgeHost,
} from "../session-do-brain-bridge";
import { SessionProjectionDoIndex } from "../session-projection-do";
import type { SqliteHistory } from "../sqlite-history";
import { backfillStaleTurnEvents } from "../stale-turn-settlement";
import {
  createCodemodeRuntime,
  SessionToolDispatchController,
  type ToolDispatchAdapters,
  type ToolDispatchHost,
  type ToolResultHost,
} from "../tool-dispatch-worker";
import { handleWorkPhysicalObservation, isWorkPhysicalObservation } from "../work-physical-observation";
import {
  armSessionDoLeaseWake,
  listSessionDoLocalQueuedInputs,
  buildSessionDoQueueProgressToken,
  recordSessionDoQueueDrainNoProgress,
  recoverSessionDoInterruptedState,
  resetSessionDoQueueDrainBackoff,
  type SessionDoAlarmRecoveryPort,
} from "./alarm-and-recovery";
import { watchSessionDoBackgroundTask, type SessionDoBackgroundTaskPort } from "./background-tasks";
import {
  broadcastSessionDoEventIgnoringExecutionFence,
  broadcastSessionDoPendingFrame,
  buildSessionDoFileFetcher,
  buildSessionDoStreamRuntimeMethods,
  describeSessionDoError,
  fanOutSessionDoEventToHooks,
  getSessionDoAgentConfig,
  getSessionDoAgentModelHandle,
  getSessionDoEnvConfig,
  getSessionDoRuntimeAdapter,
  getSessionDoThreadAgentConfig,
  getSessionDoVaultCredentials,
  markSessionDoAcceptedEventsProcessed,
  persistAndBroadcastSessionDoEvent,
  projectSessionDoManagedRuntimeEvent,
  publishSessionDoUsage,
  resolveSessionDoModelCardCredentials,
  stampSessionDoEventForPending,
  terminateSessionDo,
  type SessionDoConfigEventsPort,
} from "./config-and-events";
import { handleSessionDoHttpRequest, type SessionDoHttpPort } from "./http-router";
import {
  ensureSessionDoLocalQueueInput,
  setSessionDoExhaustedAt,
  type SessionDoLaneQueuePort,
} from "./lane-queue";
import {
  bindSessionDoSandboxToExecution,
  getSessionDoBrowserHarness,
  guardSessionDoHistoryForExecution,
  type SessionDoSandboxPort,
} from "./sandbox-lifecycle";
import {
  ensureSessionDoPrimaryThread,
  serializeSessionDoThreadRow,
  type SessionDoStoragePort,
} from "./storage-and-threads";
import { runSessionDoSubAgent, type SessionDoSubagentPort } from "./subagents";
import {
  agentAdvertisesSteering,
  type ActiveOutcome,
  type PendingToolCall,
  type PersistedOutcomeEvaluation,
  type SessionScheduleType,
  type SessionState,
} from "./types";
import {
  applySessionDoToolConfirmation,
  closeSessionDoToolUsesAfterInterrupt,
  resolvedSessionDoPendingCalls,
  prepareSessionDoAcceptedTurnBatch,
  acceptSessionDoNoEffectAnswer,
  sessionDoLaneLastStatus,
  sessionDoLaneSettleOnlyReason,
  sessionDoToolUseAlreadyAnswered,
  sessionDoToolUseExists,
  settleSessionDoInterruptedRunnerActions,
  type SessionDoTurnExecutorPort,
} from "./turn-executor";
import { nextSessionDoScheduleWakeMs, type SessionDoSchedulePort } from "./wakeups-and-schedules";

/** Live DO state & method surface bound to `SessionDoPorts`. */
export interface SessionDoHostAccess {
  readonly state: SessionState;
  readonly queue: EventLogRepo;
  readonly processedClock: MonotonicClock;
  readonly _primaryHarness: HarnessLease;
  readonly _outcomeRubricCache: Map<string, string>;
  readonly _cfWorkLease: CfE2BWorkLease;
  readonly _executionOwnerId: string;
  readonly _instanceStartedAt: number;
  readonly _reportedTurnErrors: WeakSet<Error>;
  readonly _activeTurnIds: Set<string>;
  readonly _modelRequestStartedAt: Map<string, number>;
  readonly _draining: Set<string>;
  readonly _brainOffloading: Set<string>;
  readonly _threadAbortControllers: Map<string, AbortController>;
  readonly _interruptIdleOwned: Set<string>;
  readonly _turnSettled: Map<AbortController, Promise<void>>;
  readonly _executionActiveLanes: Set<string>;
  readonly _executionFences: Map<string, SessionExecutionFence>;
  readonly _executionParentLane: Map<string, string>;
  readonly _maintenanceRuns: Map<string, Promise<void>>;
  readonly _dispatchedLanes: Set<string>;
  readonly _recoveryDispatchedLanes: Set<string>;
  currentWarmupGen: string | null;
  hasWritableManagedMemoryMount: boolean;
  mountedSessionResources: Array<Record<string, unknown> & { type: string }>;
  mountedMemoryFacts: SessionMemoryResourceFact[];
  readonly broadcastedMessageIds: Set<string>;
  readonly threads: Map<string, { agentId: string; agentConfig: AgentConfig }>;
  readonly usageMeter: SessionUsageMeter;
  _wakeupScheduler: CloudflareSessionWakeupScheduler;
  _wakeups: SessionWakeupApplication;
  _cfWorkLeaseRecovered: boolean;
  _state: SessionState | undefined;
  _initialized: boolean;
  initialized: boolean;
  _runtimeAdapter: RuntimeAdapter | null;
  _toolDispatchController: SessionToolDispatchController | undefined;
  _projectionIndex: SessionProjectionDoIndex | undefined;
  _toolWorkerNextWakeAtMs: number | null;
  _managedProjectionChain: Promise<void>;
  sandbox: SandboxExecutor | null;
  portsSandbox: PortsSessionSandbox<unknown> | null;
  wrappedSandbox: SandboxExecutor | null;
  sandboxRuntime: SessionSandboxRuntime | null;
  _sandboxWarm: Promise<void>;
  browserSession: BrowserSession | null;
  browserHarness: BrowserHarness | null;
  streams: StreamRepo | null;
  _queue: EventLogRepo | null;
  _recoveryPromise: Promise<void> | null;
  _finalizePromise: Promise<void> | null;
  _recoveryRun: Promise<void> | null;
  _recoveryFailures: number;
  _recoveryRetryAtMs: number | null;
  _queueDrainFailures: number;
  _queueDrainRetryAtMs: number | null;
  _coldStartFlushDone: boolean;
  _executionStore: SqlSessionExecutionStore | null;
  _executionStoreReady: Promise<void> | null;
  activeBudgetGate: SessionBudgetGate | null;
  hookChain: Promise<unknown>;
  initializeSessionState(): void;
  setState(next: SessionState): void;
  deriveStatus(): "idle" | "running" | "terminated";
  ensureSchema(): void;
  openHistory(): SqliteHistory;
  getPendingToolCalls(threadId?: string): PendingToolCall[];
  markParkedWorkerCalls(threadId: string, callIds: readonly string[]): void;
  markParkedClientCalls(threadId: string, callIds: readonly string[]): void;
  reconcilePendingCalls(threadId: string, nextPending: readonly PendingToolCall[]): void;
  unparkCall(threadId: string, callId: string): void;
  lookupToolUseCall(callId: string): { toolName: string; args: Record<string, unknown> } | null;
  getActiveOutcome(threadId?: string): { outcome: ActiveOutcome; iteration: number } | null;
  dismissActiveOutcome(threadId?: string): void;
  cacheOutcomeRubricContent(outcomeId: string, rubricContent: string): void;
  getOutcomeEvaluations(threadId?: string): PersistedOutcomeEvaluation[];
  maintainCfWorkLease(scope: CfWorkLeaseScope): Promise<void>;
  pauseIdleSandbox(payload?: { version: number }): Promise<void>;
  recoverEventQueue(): Promise<void>;
  pollBackgroundTasks(): Promise<void>;
  scheduleWakeup(args: { delay_seconds?: number; at?: string; cron?: string; prompt: string }): Promise<{ id: string; fire_at?: string; cron?: string; kind: "one_shot" | "cron" }>;
  cancelWakeup(id: string): Promise<{ cancelled: boolean }>;
  cancelAllWakeups(): Promise<{ cancelled: number }>;
  listWakeups(): Array<{ id: string; fire_at?: string; cron?: string; prompt: string; kind: "one_shot" | "cron" }>;
  schedule<T = unknown>(when: Date | number | string, callback: string, payload?: T): Promise<{ id: string; callback: string; type: SessionScheduleType; time: number; payload: T; cron?: string; delayInSeconds?: number }>;
  scheduleEvery<T = unknown>(intervalSeconds: number, callback: string, payload?: T): Promise<{ id: string; callback: string; type: "interval"; intervalSeconds: number; time: number }>;
  getSchedules(criteria?: { type?: string; timeRange?: { start?: Date; end?: Date } }): Array<{ id: string; callback: string; payload: unknown; type: string; time: number; cron?: string }>;
  cancelSchedule(id: string): Promise<boolean>;
  ensureSandboxCreated(): void;
  doWarmUpSandbox(): Promise<void>;
  synchronizeManagedMemoryStores(executionFence?: SessionExecutionFence): Promise<void>;
  broadcastEvent(event: SessionEvent, explicitFence?: SessionExecutionFence): void;
  consumeAcceptedInputs(inputs: readonly { id: string }[], consumingExecutionId: string, processedAt: string): Promise<Set<string>>;
  dispatchEventQueue(threadId?: string): Promise<void>;
  drainEventQueue(threadId?: string): Promise<void>;
  admitQueueFallback(store: SqlSessionExecutionStore, threadId: string): Promise<boolean>;
  enqueueQueueInputIfNew(event: SessionEvent): boolean;
  getExecutionStore(): Promise<SqlSessionExecutionStore | null>;
  promoteQueueRow(row: QueueInputRow, alreadyBroadcast?: boolean): SessionEvent;
  publishAgentsApiArtifacts(executionFence: SessionExecutionFence): Promise<void>;
  queueRowForEvent(eventId: string): QueueInputRow | null;
  recoverExecutionQueue(): Promise<void>;
  resolveAuxModel(agent: AgentConfig): Promise<{ model: LanguageModel; modelInfo: { model_id: string }; providerOptions?: SharedV3ProviderOptions } | null>;
  resolveBudgetGate(handle: string): Promise<SessionBudgetGate | null>;
  takeSteeringInputs(threadId: string): Promise<SessionEvent[]>;
  runAcceptedTurn(trigger: SessionEvent | null, batch: readonly SessionEvent[], history: HistoryStore, signal?: AbortSignal, fence?: SessionExecutionFence): Promise<{ holdQueuedOnLane?: boolean } | void>;
  processUserMessage(userMessage: UserMessageEvent, runningAnnounced?: boolean, parentSignal?: AbortSignal, executionFence?: SessionExecutionFence): Promise<{ holdQueuedOnLane?: boolean } | void>;
  _finalizeStaleTurns(): Promise<void>;
  _multiplexAlarm(hint?: { reason?: string; atMs?: number; backstop?: boolean }): Promise<void>;
  _runRecovery(reason: "cold_start" | "alarm"): Promise<void>;
  _sweepExpiredLeases(nowMs: number): Promise<void>;
  _applyPolicyLeaseRenewals(nowMs: number): Promise<void>;
}

export interface SessionDoPorts {
  readonly storage: SessionDoStoragePort;
  readonly sandbox: SessionDoSandboxPort;
  readonly http: SessionDoHttpPort;
  readonly backgroundTasks: SessionDoBackgroundTaskPort;
  readonly subagents: SessionDoSubagentPort;
  readonly configEvents: SessionDoConfigEventsPort;
  readonly schedules: SessionDoSchedulePort;
  readonly alarmRecovery: SessionDoAlarmRecoveryPort;
  readonly laneQueue: SessionDoLaneQueuePort;
  readonly turnExecutor: SessionDoTurnExecutorPort;
  ensureToolDispatchController(): SessionToolDispatchController;
  codemodeRuntime(): CodemodeRuntime | undefined;
  toolDispatcher(threadId: string, options?: { parkAfterEnqueue?: boolean }): ToolDispatcherPort | undefined;
  toolResultHost(): ToolResultHost;
  brainBridgeHost(): SessionDoBrainBridgeHost;
  sessionSandboxRuntime(): SessionSandboxRuntime;
  getOrCreateSandbox(): Promise<SandboxExecutor>;
  isExecutionFenceCurrent(fence: SessionExecutionFence): boolean;
  publishAgentsApiArtifacts(executionFence: SessionExecutionFence): Promise<void>;
}

export function getSessionDoExecutionQueue(host: SessionDoHostAccess): EventLogRepo {
  if (!host.initialized || host._queue === null) host.ensureSchema();
  if (host._queue === null) {
    throw new Error("event-log queue unavailable: ensureSchema() did not initialize it");
  }
  return host._queue;
}

export function ensureSessionDoProjectionIndex(
  host: SessionDoHostAccess,
  sql: SqlStorage,
): SessionProjectionDoIndex {
  if (!host._projectionIndex) {
    ensureEventLogSchema(sql);
    host._projectionIndex = new SessionProjectionDoIndex(sql, {
      workspaceId: host._state?.tenant_id,
      sessionId: host._state?.session_id,
    });
  }
  host._projectionIndex.ensureSchema();
  return host._projectionIndex;
}

export function createSessionDoPorts(
  host: SessionDoHostAccess,
  ctx: DurableObjectState,
  getEnv: () => Env,
): SessionDoPorts {
  const sql = ctx.storage.sql;

  const isExecutionFenceCurrent = (fence: SessionExecutionFence): boolean => {
    for (const current of host._executionFences.values()) {
      if (
        current.executionId === fence.executionId &&
        current.attemptId === fence.attemptId &&
        current.generation === fence.generation
      ) {
        return Date.parse(current.expiresAt) > Date.now();
      }
    }
    return isRemoteBrainFenceCurrent(host._state?.remote_brain_leases, fence, Date.now());
  };

  const sessionSandboxRuntime = (): SessionSandboxRuntime => {
    return (host.sandboxRuntime ??= new SessionSandboxRuntime({
      mode: async () => {
        const source = await getEnv().MAIN_MCP?.resolveManagedSessionInputs({
          tenantId: host.state.tenant_id,
          sessionId: host.state.session_id,
        });
        return source?.type === "found" ? source.session.sandboxMode ?? "sandbox" : "sandbox";
      },
      create: () => {
        host.ensureSandboxCreated();
        return host.wrappedSandbox!;
      },
      prepare: () => host.doWarmUpSandbox(),
    }));
  };

  const getOrCreateSandbox = async (): Promise<SandboxExecutor> => {
    const sandboxExecutor = await sessionSandboxRuntime().acquire();
    host.sandbox ??= sandboxExecutor;
    return sandboxExecutor;
  };

  const warmUpSandbox = (): Promise<void> => sessionSandboxRuntime().prepare();

  const codemodeRuntime = (): CodemodeRuntime | undefined =>
    createCodemodeRuntime(getEnv().CODEMODE_SANDBOX, ctx.storage, host.state.session_id);

  let configEvents!: SessionDoConfigEventsPort;
  let sandbox!: SessionDoSandboxPort;
  let schedules!: SessionDoSchedulePort;
  let alarmRecovery!: SessionDoAlarmRecoveryPort;
  let laneQueue!: SessionDoLaneQueuePort;
  let turnExecutor!: SessionDoTurnExecutorPort;

  const storage: SessionDoStoragePort = {
    get env() { return getEnv(); },
    sql,
    get state() { return host.state; },
    get rawState() { return host._state; },
    set rawState(next) { host._state = next; },
    get initialized() { return host.initialized; },
    set initialized(next) { host.initialized = next; },
    get projectionIndex() { return host._projectionIndex; },
    set projectionIndex(next) { host._projectionIndex = next; },
    get streams() { return host.streams; },
    set streams(next) { host.streams = next; },
    get queueRepo() { return host._queue; },
    set queueRepo(next) { host._queue = next; },
    get recoveryPromise() { return host._recoveryPromise; },
    set recoveryPromise(next) { host._recoveryPromise = next; },
    processedClock: host.processedClock,
    getWebSockets: () => ctx.getWebSockets(),
    openHistory: () => host.openHistory(),
    recoverInterruptedState: () => recoverSessionDoInterruptedState(alarmRecovery),
    runRecovery: (reason) => host._runRecovery(reason),
  };

  configEvents = {
    get env() { return getEnv(); },
    sql,
    get state() { return host.state; },
    get rawState() { return host._state; },
    processedClock: host.processedClock,
    threads: host.threads,
    executionFences: host._executionFences,
    activeTurnIds: host._activeTurnIds,
    executionActiveLanes: host._executionActiveLanes,
    threadAbortControllers: host._threadAbortControllers,
    broadcastedMessageIds: host.broadcastedMessageIds,
    modelRequestStartedAt: host._modelRequestStartedAt,
    get streams() { return host.streams; },
    get managedProjectionChain() { return host._managedProjectionChain; },
    set managedProjectionChain(next) { host._managedProjectionChain = next; },
    get hookChain() { return host.hookChain; },
    set hookChain(next) { host.hookChain = next; },
    get activeBudgetGate() { return host.activeBudgetGate; },
    set activeBudgetGate(next) { host.activeBudgetGate = next; },
    get runtimeAdapter() { return host._runtimeAdapter; },
    set runtimeAdapter(next) { host._runtimeAdapter = next; },
    initializeSessionState: () => host.initializeSessionState(),
    setState: (next) => host.setState(next),
    ensureSchema: () => host.ensureSchema(),
    openHistory: () => host.openHistory(),
    getWebSockets: (tag) => (tag === undefined ? ctx.getWebSockets() : ctx.getWebSockets(tag)),
    isExecutionFenceCurrent,
    executionFenceForEvent: (event) => {
      let lane = (event as unknown as { session_thread_id?: string }).session_thread_id ?? "sthr_primary";
      for (let depth = 0; depth < 8; depth += 1) {
        const fence = host._executionFences.get(lane);
        if (fence !== undefined) return fence;
        const parent = host._executionParentLane.get(lane);
        if (parent === undefined) break;
        lane = parent;
      }
      return undefined;
    },
    guardHistoryForExecution: (history, fence) => guardSessionDoHistoryForExecution(sandbox, history, fence),
    queueRowForEvent: (eventId) => host.queueRowForEvent(eventId),
    armLeaseWake: (reason) => armSessionDoLeaseWake(alarmRecovery, reason),
    cancelSessionTools: () => ensureToolDispatchController().cancelSession().then(() => undefined),
    getAgentConfig: (agentId) => getSessionDoAgentConfig(configEvents, agentId),
    getRuntimeAdapter: () => getSessionDoRuntimeAdapter(configEvents),
    broadcastEvent: (event, explicitFence) => host.broadcastEvent(event, explicitFence),
    projectManagedRuntimeEvent: (event, executionFence) =>
      projectSessionDoManagedRuntimeEvent(configEvents, event, executionFence),
    fanOutToHooks: (event) => fanOutSessionDoEventToHooks(configEvents, event),
    resolveModelCardCredentials: (handle) => resolveSessionDoModelCardCredentials(configEvents, handle),
  };

  const backgroundTasks: SessionDoBackgroundTaskPort = {
    sql,
    get state() { return host.state; },
    ensureSchema: () => host.ensureSchema(),
    openHistory: () => host.openHistory(),
    getOrCreateSandbox,
    schedule: (delaySeconds, callback) => host.schedule(delaySeconds, callback),
    broadcastEvent: (event) => host.broadcastEvent(event),
    stampEventForPending: (event) => stampSessionDoEventForPending(event),
    enqueueQueueInputIfNew: (event) => host.enqueueQueueInputIfNew(event),
    broadcastPendingFrame: (event, threadId) => broadcastSessionDoPendingFrame(configEvents, event, threadId),
    dispatchEventQueue: (threadId) => host.dispatchEventQueue(threadId),
  };

  const subagents: SessionDoSubagentPort = {
    get env() { return getEnv(); },
    sql,
    get state() { return host.state; },
    processedClock: host.processedClock,
    threads: host.threads,
    executionParentLane: host._executionParentLane,
    threadAbortControllers: host._threadAbortControllers,
    executionFences: host._executionFences,
    get portsSandbox() { return host.portsSandbox; },
    get activeBudgetGate() { return host.activeBudgetGate; },
    usageMeter: host.usageMeter,
    getEnvConfig: (envId) => getSessionDoEnvConfig(configEvents, envId),
    broadcastEvent: (event) => host.broadcastEvent(event),
    persistAndBroadcastEvent: (event, threadId, executionFence) =>
      persistAndBroadcastSessionDoEvent(configEvents, event, threadId, executionFence),
    fanOutToHooks: (event) => configEvents.fanOutToHooks(event),
    resolveAuxModel: (agent) => host.resolveAuxModel(agent),
    resolveModelCardCredentials: (handle) => resolveSessionDoModelCardCredentials(configEvents, handle),
    codemodeRuntime,
    getBrowserHarness: () => getSessionDoBrowserHarness(sandbox),
    buildFileFetcher: (tenantId) => buildSessionDoFileFetcher(configEvents, tenantId),
    publishSessionUsage: (report, history, executionFence, threadId) =>
      publishSessionDoUsage(configEvents, report, history, executionFence, threadId),
    buildStreamRuntimeMethods: (threadId, executionFence) =>
      buildSessionDoStreamRuntimeMethods(configEvents, threadId, executionFence),
    toolDispatcher: (threadId, options) => toolDispatcher(threadId, options),
    runSubAgent: (agentId, message, parentHistory, sbx, parentThreadId, parentSignal) =>
      runSessionDoSubAgent(subagents, agentId, message, parentHistory, sbx, parentThreadId, parentSignal),
  };

  sandbox = {
    get env() { return getEnv(); },
    storage: ctx.storage,
    id: ctx.id,
    waitUntil: (promise) => ctx.waitUntil(promise),
    get state() { return host.state; },
    idleScheduler: host,
    executionFences: host._executionFences,
    get projectionIndex() { return host._projectionIndex; },
    get portsSandbox() { return host.portsSandbox; },
    set portsSandbox(next) { host.portsSandbox = next; },
    get sandbox() { return host.sandbox; },
    set sandbox(next) { host.sandbox = next; },
    get wrappedSandbox() { return host.wrappedSandbox; },
    set wrappedSandbox(next) { host.wrappedSandbox = next; },
    get currentWarmupGen() { return host.currentWarmupGen; },
    set currentWarmupGen(next) { host.currentWarmupGen = next; },
    get hasWritableManagedMemoryMount() { return host.hasWritableManagedMemoryMount; },
    set hasWritableManagedMemoryMount(next) { host.hasWritableManagedMemoryMount = next; },
    get mountedSessionResources() { return host.mountedSessionResources; },
    set mountedSessionResources(next) { host.mountedSessionResources = next; },
    get mountedMemoryFacts() { return host.mountedMemoryFacts; },
    set mountedMemoryFacts(next) { host.mountedMemoryFacts = next; },
    get browserHarness() { return host.browserHarness; },
    set browserHarness(next) { host.browserHarness = next; },
    get browserSession() { return host.browserSession; },
    set browserSession(next) { host.browserSession = next; },
    sessionSandboxRuntime,
    activeSandboxFence: () => host._toolDispatchController?.activeSandboxFence(),
    isToolWorkerSandboxFenceCurrent: (fence) => host._toolDispatchController?.isSandboxFenceCurrent(fence) ?? false,
    isExecutionFenceCurrent,
    toolUseAlreadyAnswered: (id, history) => sessionDoToolUseAlreadyAnswered(turnExecutor, id, history),
    persistAndBroadcastEvent: (event) => persistAndBroadcastSessionDoEvent(configEvents, event),
    broadcastEvent: (event) => host.broadcastEvent(event),
    getEnvConfig: (envId) => getSessionDoEnvConfig(configEvents, envId),
    getVaultCredentials: (vaultIds) => getSessionDoVaultCredentials(configEvents, vaultIds),
    ensureSandboxCreated: () => host.ensureSandboxCreated(),
    warmUpSandbox,
    getRawSandbox: () => {
      host.ensureSandboxCreated();
      return host.sandbox!;
    },
  };

  schedules = {
    sql,
    get state() { return host.state; },
    get wakeupScheduler() { return host._wakeupScheduler; },
    get wakeups() { return host._wakeups; },
    initializeSessionState: () => host.initializeSessionState(),
    hasCallbackMethod: (callbackName) =>
      typeof (host as unknown as Record<string, unknown>)[callbackName] === "function",
    deriveStatus: () => host.deriveStatus(),
    persistAndBroadcastEvent: (event) => persistAndBroadcastSessionDoEvent(configEvents, event),
    ensureSchema: () => host.ensureSchema(),
    stampEventForPending: (event) => stampSessionDoEventForPending(event),
    enqueueQueueInputIfNew: (event) => host.enqueueQueueInputIfNew(event),
    broadcastPendingFrame: (event, threadId) => broadcastSessionDoPendingFrame(configEvents, event, threadId),
    dispatchEventQueue: (threadId) => host.dispatchEventQueue(threadId),
    multiplexAlarm: (hint) => host._multiplexAlarm(hint),
    schedule: (when, callback, payload) => host.schedule(when, callback, payload),
    getSchedules: (criteria) => host.getSchedules(criteria),
    cancelSchedule: (id) => host.cancelSchedule(id),
  };

  const ensureToolDispatchController = (): SessionToolDispatchController => {
    if (!host._toolDispatchController) {
      const dispatchHost: ToolDispatchHost = {
        get env() { return getEnv(); },
        ctx,
        get state() { return host.state; },
        getThreadAgentConfig: (threadId) => getSessionDoThreadAgentConfig(configEvents, threadId),
        getEnvConfig: (envId) => getSessionDoEnvConfig(configEvents, envId),
        getOrCreateSandbox,
        bindSandboxToExecution: (sbx, signal, fence, laneId) =>
          bindSessionDoSandboxToExecution(sandbox, sbx, signal, fence, laneId),
        resolveModelCardCredentials: (handle) => resolveSessionDoModelCardCredentials(configEvents, handle),
        resolveAuxModel: (agent) => host.resolveAuxModel(agent),
        rebindSandboxEgress: () => host.portsSandbox?.rebindEgress() ?? Promise.resolve(),
        armToolWorkerAlarm: (atMs) => {
          host._toolWorkerNextWakeAtMs = host._toolWorkerNextWakeAtMs === null
            ? atMs
            : Math.min(host._toolWorkerNextWakeAtMs, atMs);
          return host._multiplexAlarm({ reason: "tool_worker", atMs });
        },
        agentModelHandle: (agent) => getSessionDoAgentModelHandle(configEvents, agent),
        getBrowserHarness: () => getSessionDoBrowserHarness(sandbox),
        persistAndBroadcastEvent: (event, laneId) => persistAndBroadcastSessionDoEvent(configEvents, event, laneId),
        scheduleWakeup: (args) => host.scheduleWakeup(args),
        cancelWakeup: (id) => host.cancelWakeup(id),
        listWakeups: () => host.listWakeups(),
        openHistory: () => host.openHistory(),
        toolUseAlreadyAnswered: (id, history) => sessionDoToolUseAlreadyAnswered(turnExecutor, id, history),
        enqueueQueueInputIfNew: (event) => host.enqueueQueueInputIfNew(event),
        schedule: (delayMs, callback) => host.schedule(delayMs, callback),
        dispatchEventQueue: (threadId) => host.dispatchEventQueue(threadId),
      };
      const adapters: ToolDispatchAdapters = {
        processedNow: () => host.processedClock.nowIso(),
        appendToolResultTranscript: (event, laneId) => persistAndBroadcastSessionDoEvent(configEvents, event, laneId),
        broadcastPendingFrame: (event, laneId) => broadcastSessionDoPendingFrame(configEvents, event, laneId),
        delegateToAgentForTool: (agentId, message, laneId, sbx, signal) =>
          runSessionDoSubAgent(subagents, agentId, message, host.openHistory(), sbx, laneId, signal),
      };
      host._toolDispatchController = new SessionToolDispatchController(dispatchHost, adapters);
    }
    return host._toolDispatchController;
  };

  const toolDispatcher = (
    threadId: string,
    options?: { parkAfterEnqueue?: boolean },
  ): ToolDispatcherPort | undefined => ensureToolDispatchController().dispatcher(threadId, options);

  const toolResultHost = (): ToolResultHost => ({
    toolUseAlreadyAnswered: (id, history) => sessionDoToolUseAlreadyAnswered(turnExecutor, id, history),
    toolUseExists: (id, history) => sessionDoToolUseExists(turnExecutor, id, history),
    acceptNoEffectAnswer: (event, history) => acceptSessionDoNoEffectAnswer(turnExecutor, event, history),
    processedNow: () => host.processedClock.nowIso(),
    appendToolResultTranscript: (event, laneId) => persistAndBroadcastSessionDoEvent(configEvents, event, laneId),
    markAcceptedEventsProcessed: (ids, processedAt) =>
      markSessionDoAcceptedEventsProcessed(configEvents, ids, processedAt),
    enqueueQueueInputIfNew: (event) => host.enqueueQueueInputIfNew(event),
    broadcastPendingFrame: (event, laneId) => broadcastSessionDoPendingFrame(configEvents, event, laneId),
    schedule: (delayMs, callback) => host.schedule(delayMs, callback),
    dispatchEventQueue: (threadId) => host.dispatchEventQueue(threadId),
  });

  const brainBridgeHost = (): SessionDoBrainBridgeHost => ({
    get env() { return getEnv(); },
    ctx,
    get state() { return host.state; },
    setState: (next) => host.setState(next as SessionState),
    deriveStatus: () => host.deriveStatus(),
    isTerminated: () => host._state?.terminated_at != null || host._state?.status === "terminated",
    getThreadAgentConfig: (threadId) => getSessionDoThreadAgentConfig(configEvents, threadId),
    getEnvConfig: (envId) => getSessionDoEnvConfig(configEvents, envId),
    getExecutionStore: () => host.getExecutionStore(),
    admitQueueFallback: (store, threadId) => host.admitQueueFallback(store, threadId),
    hasExecutionStoreRun: (t) =>
      host._executionActiveLanes.has(t) || host._draining.has(t) || host._dispatchedLanes.has(t),
    getOrCreateSandbox,
    warmUpSandbox,
    openHistory: () => host.openHistory(),
    guardHistoryForExecution: (history, fence) => guardSessionDoHistoryForExecution(sandbox, history, fence),
    clearBroadcastedMessages: () => { host.broadcastedMessageIds.clear(); },
    markTurnStarted: (turnId) => { host._activeTurnIds.add(turnId); },
    markTurnEnded: (turnId) => { host._activeTurnIds.delete(turnId); },
    setActiveExecutionFence: (t, fence) => {
      if (fence === undefined) host._executionFences.delete(t);
      else host._executionFences.set(t, fence);
    },
    ensureStreams: () => {
      if (!host.streams) host.ensureSchema();
      return host.streams!;
    },
    hasBroadcastedMessage: (id) => host.broadcastedMessageIds.has(id),
    markBroadcastedMessage: (id) => { host.broadcastedMessageIds.add(id); },
    broadcastEvent: (event, fence) => host.broadcastEvent(event, fence),
    fanOutToHooks: (event) => configEvents.fanOutToHooks(event),
    publishSessionUsage: (r, h, f, t) => publishSessionDoUsage(configEvents, r, h, f, t),
    usageMeter: host.usageMeter,
    activeBudgetGate: host.activeBudgetGate,
    backfillStaleTurnEvents: () =>
      backfillStaleTurnEvents({
        binding: getEnv().MAIN_MCP,
        workspaceId: host.state.tenant_id,
        sessionId: host.state.session_id,
        history: host.openHistory(),
        sockets: () => ctx.getWebSockets(),
      }),
    consumeAcceptedInputs: (i, e, p) => host.consumeAcceptedInputs(i, e, p),
    ensureLocalQueueInput: (event) => ensureSessionDoLocalQueueInput(laneQueue, event),
    promoteQueueRow: (row, already) => host.promoteQueueRow(row, already),
    prepareAcceptedTurnBatch: (tr, b, h, s, f) =>
      prepareSessionDoAcceptedTurnBatch(turnExecutor, tr, b, h, s, f),
    getMountedMemoryFacts: () => host.mountedMemoryFacts,
    getMountedSessionResources: () => host.mountedSessionResources,
    resolvePrimaryHarness: (key, name) => host._primaryHarness.resolve(key, name),
    agentAdvertisesSteering: (agent) => agentAdvertisesSteering(agent),
    armLeaseWake: (reason) => configEvents.armLeaseWake(reason),
    multiplexAlarm: (hint) => host._multiplexAlarm(hint),
    laneLastStatus: (h, t) => sessionDoLaneLastStatus(turnExecutor, h, t),
    setExhaustedAt: (t, at) => setSessionDoExhaustedAt(laneQueue, t, at),
    listQueuedRows: (t) => host.queue.listQueue(t),
    buildStreamRuntimeMethods: (t, f) => buildSessionDoStreamRuntimeMethods(configEvents, t, f),
    delegateToAgent: (id, msg, h, sbx, t) =>
      runSessionDoSubAgent(subagents, id, msg, h, sbx, t),
    scheduleWakeup: (args) => host.scheduleWakeup(args),
    cancelWakeup: (id) => host.cancelWakeup(id),
    listWakeups: () => host.listWakeups(),
    takeSteeringInputs: (t) => host.takeSteeringInputs(t),
    synchronizeManagedMemoryStores: (f) => host.synchronizeManagedMemoryStores(f),
    publishAgentsApiArtifacts: (f) => host.publishAgentsApiArtifacts(f),
    endSandboxExecution: async () => {
      if (host.portsSandbox !== null) await host.portsSandbox.endExecution();
    },
    drainManagedProjectionChain: () => host._managedProjectionChain,
    terminate: (reason) => terminateSessionDo(configEvents, reason),
    wakeToolDispatchController: async () => {
      host._toolWorkerNextWakeAtMs = (await ensureToolDispatchController().recoverSession()).nextWakeAtMs;
      if (host._toolWorkerNextWakeAtMs !== null) {
        await host._multiplexAlarm({ reason: "tool_dispatch_after_brain_commit" });
      }
    },
    agentModelName: (agent) => getSessionDoAgentModelHandle(configEvents, agent),
    processedNowIso: () => host.processedClock.nowIso(),
    processedNowMs: () => host.processedClock.nowMs(),
    describeError: (err) => describeSessionDoError(err),
    recordTurnError: (err) => {
      if (err instanceof Error) host._reportedTurnErrors.add(err);
    },
    doNameKind: () =>
      getEnv().SESSION_DO?.idFromName(JSON.stringify([host.state.tenant_id, host.state.session_id])).toString() === ctx.id.toString()
        ? "scoped"
        : "legacy",
    getPendingToolCalls: (threadId) => host.getPendingToolCalls(threadId),
    reconcilePendingCalls: (threadId, nextPending) => host.reconcilePendingCalls(threadId, nextPending),
    getActiveOutcome: (threadId) => host.getActiveOutcome(threadId),
    dismissActiveOutcome: (threadId) => host.dismissActiveOutcome(threadId),
    cacheOutcomeRubricContent: (outcomeId, rubricContent) =>
      host.cacheOutcomeRubricContent(outcomeId, rubricContent),
    getOutcomeEvaluations: (threadId) => host.getOutcomeEvaluations(threadId),
  });

  const publishArtifacts = (executionFence: SessionExecutionFence): Promise<void> =>
    publishAgentsApiArtifacts(getEnv().MAIN_MCP, host.state, executionFence, getOrCreateSandbox);

  alarmRecovery = {
    get env() { return getEnv(); },
    storage: ctx.storage,
    sql,
    doIdString: ctx.id.toString(),
    get state() { return host.state; },
    get rawState() { return host._state; },
    processedClock: host.processedClock,
    instanceStartedAt: host._instanceStartedAt,
    get queue() { return host.queue; },
    get hasQueue() { return host._queue !== null; },
    get streams() { return host.streams; },
    get runtimeAdapter() { return configEvents.getRuntimeAdapter(); },
    cfWorkLease: host._cfWorkLease,
    get cfWorkLeaseRecovered() { return host._cfWorkLeaseRecovered; },
    set cfWorkLeaseRecovered(next) { host._cfWorkLeaseRecovered = next; },
    maintenanceRuns: host._maintenanceRuns,
    dispatchedLanes: host._dispatchedLanes,
    recoveryDispatchedLanes: host._recoveryDispatchedLanes,
    draining: host._draining,
    activeTurnIds: host._activeTurnIds,
    executionActiveLanes: host._executionActiveLanes,
    executionFences: host._executionFences,
    get recoveryPromise() { return host._recoveryPromise; },
    get finalizePromise() { return host._finalizePromise; },
    set finalizePromise(next) { host._finalizePromise = next; },
    get recoveryRun() { return host._recoveryRun; },
    set recoveryRun(next) { host._recoveryRun = next; },
    get recoveryFailures() { return host._recoveryFailures; },
    set recoveryFailures(next) { host._recoveryFailures = next; },
    get recoveryRetryAtMs() { return host._recoveryRetryAtMs; },
    set recoveryRetryAtMs(next) { host._recoveryRetryAtMs = next; },
    get queueDrainFailures() { return host._queueDrainFailures; },
    set queueDrainFailures(next) { host._queueDrainFailures = next; },
    get queueDrainRetryAtMs() { return host._queueDrainRetryAtMs; },
    set queueDrainRetryAtMs(next) { host._queueDrainRetryAtMs = next; },
    get toolWorkerNextWakeAtMs() { return host._toolWorkerNextWakeAtMs; },
    set toolWorkerNextWakeAtMs(next) { host._toolWorkerNextWakeAtMs = next; },
    get toolDispatchController() { return host._toolDispatchController; },
    initializeSessionState: () => host.initializeSessionState(),
    setState: (next) => host.setState(next),
    ensureSchema: () => host.ensureSchema(),
    openHistory: () => host.openHistory(),
    getWebSockets: (tag) => (tag === undefined ? ctx.getWebSockets() : ctx.getWebSockets(tag)),
    ensureToolDispatchController,
    getExecutionStore: () => host.getExecutionStore(),
    getPendingToolCalls: (threadId) => host.getPendingToolCalls(threadId),
    laneSettleOnlyReason: (threadId) => sessionDoLaneSettleOnlyReason(turnExecutor, host.openHistory(), threadId),
    getSchedules: () => host.getSchedules(),
    cancelSchedule: (id) => host.cancelSchedule(id),
    nextScheduleWakeMs: (nowMs) => nextSessionDoScheduleWakeMs(schedules, nowMs),
    getScheduleCallback: (callbackName) => {
      const fn = (host as unknown as Record<string, unknown>)[callbackName];
      return typeof fn === "function"
        ? (p: unknown, r: unknown) => (fn as (payload: unknown, row: unknown) => unknown).call(host, p, r)
        : undefined;
    },
    dispatchEventQueue: (threadId) => host.dispatchEventQueue(threadId),
    broadcastEvent: (event, explicitFence) => host.broadcastEvent(event, explicitFence),
    finalizeStaleTurns: () => host._finalizeStaleTurns(),
    runRecovery: (reason) => host._runRecovery(reason),
    sweepExpiredLeases: (nowMs) => host._sweepExpiredLeases(nowMs),
    applyPolicyLeaseRenewals: (nowMs) => host._applyPolicyLeaseRenewals(nowMs),
  };

  laneQueue = {
    get env() { return getEnv(); },
    sql,
    get state() { return host.state; },
    get rawState() { return host._state; },
    processedClock: host.processedClock,
    executionOwnerId: host._executionOwnerId,
    get queue() { return host.queue; },
    get runtimeAdapter() { return configEvents.getRuntimeAdapter(); },
    get executionStore() { return host._executionStore; },
    set executionStore(next) { host._executionStore = next; },
    get executionStoreReady() { return host._executionStoreReady; },
    set executionStoreReady(next) { host._executionStoreReady = next; },
    draining: host._draining,
    brainOffloading: host._brainOffloading,
    dispatchedLanes: host._dispatchedLanes,
    recoveryDispatchedLanes: host._recoveryDispatchedLanes,
    get recoveryRun() { return host._recoveryRun; },
    activeTurnIds: host._activeTurnIds,
    executionActiveLanes: host._executionActiveLanes,
    executionFences: host._executionFences,
    executionParentLane: host._executionParentLane,
    broadcastedMessageIds: host.broadcastedMessageIds,
    reportedTurnErrors: host._reportedTurnErrors,
    get managedProjectionChain() { return host._managedProjectionChain; },
    setState: (next) => host.setState(next),
    deriveStatus: () => host.deriveStatus(),
    openHistory: () => host.openHistory(),
    guardHistoryForExecution: (history, fence) => guardSessionDoHistoryForExecution(sandbox, history, fence),
    getWebSockets: (tag) => (tag === undefined ? ctx.getWebSockets() : ctx.getWebSockets(tag)),
    schedule: (when, callback, payload) => host.schedule(when, callback, payload),
    multiplexAlarm: (hint) => host._multiplexAlarm(hint),
    armLeaseWake: (reason) => configEvents.armLeaseWake(reason),
    brainBridgeHost,
    consumeAcceptedInputs: (inputs, consumingExecutionId, processedAt) =>
      host.consumeAcceptedInputs(inputs, consumingExecutionId, processedAt),
    stampEventForPending: (event) => stampSessionDoEventForPending(event),
    broadcastEvent: (event, explicitFence) => host.broadcastEvent(event, explicitFence),
    publishAgentsApiArtifacts: (fence) => host.publishAgentsApiArtifacts(fence),
    getPendingToolCalls: (threadId) => host.getPendingToolCalls(threadId),
    runAcceptedTurn: (trigger, batch, history, signal, fence) =>
      host.runAcceptedTurn(trigger, batch, history, signal, fence),
    describeError: (err) => describeSessionDoError(err),
    terminate: (reason) => terminateSessionDo(configEvents, reason),
    drainEventQueue: (threadId) => host.drainEventQueue(threadId),
    getExecutionStore: () => host.getExecutionStore(),
    admitQueueFallback: (store, threadId) => host.admitQueueFallback(store, threadId),
    localQueuedInputs: () => listSessionDoLocalQueuedInputs(alarmRecovery),
    queueProgressToken: (inputs) => buildSessionDoQueueProgressToken(alarmRecovery, [], inputs),
    resetQueueDrainBackoff: () => resetSessionDoQueueDrainBackoff(alarmRecovery),
    recordQueueDrainNoProgress: (context) => recordSessionDoQueueDrainNoProgress(alarmRecovery, context),
  };

  turnExecutor = {
    get env() { return getEnv(); },
    sql,
    get state() { return host.state; },
    processedClock: host.processedClock,
    get projectionIndex() { return host._projectionIndex; },
    get portsSandbox() { return host.portsSandbox; },
    primaryHarness: host._primaryHarness,
    get mountedMemoryFacts() { return host.mountedMemoryFacts; },
    get mountedSessionResources() { return host.mountedSessionResources; },
    executionFences: host._executionFences,
    threadAbortControllers: host._threadAbortControllers,
    interruptIdleOwned: host._interruptIdleOwned,
    turnSettled: host._turnSettled,
    reportedTurnErrors: host._reportedTurnErrors,
    usageMeter: host.usageMeter,
    get activeBudgetGate() { return host.activeBudgetGate; },
    get managedProjectionChain() { return host._managedProjectionChain; },
    setState: (next) => host.setState(next),
    ensureProjectionIndex: () => ensureSessionDoProjectionIndex(host, sql),
    openHistory: () => host.openHistory(),
    guardHistoryForExecution: (history, fence) => guardSessionDoHistoryForExecution(sandbox, history, fence),
    bindSandboxToExecution: (sbx, signal, fence, laneId) =>
      bindSessionDoSandboxToExecution(sandbox, sbx, signal, fence, laneId),
    isExecutionFenceCurrent,
    getOrCreateSandbox,
    warmUpSandbox,
    getAgentConfig: (agentId) => getSessionDoAgentConfig(configEvents, agentId),
    getThreadAgentConfig: (threadId) => getSessionDoThreadAgentConfig(configEvents, threadId),
    getEnvConfig: (envId) => getSessionDoEnvConfig(configEvents, envId),
    agentModelHandle: (agent) => getSessionDoAgentModelHandle(configEvents, agent),
    resolveModelCardCredentials: (handle) => resolveSessionDoModelCardCredentials(configEvents, handle),
    resolveAuxModel: (agent) => host.resolveAuxModel(agent),
    resolveBudgetGate: (handle) => host.resolveBudgetGate(handle),
    codemodeRuntime,
    getBrowserHarness: () => getSessionDoBrowserHarness(sandbox),
    toolDispatcher,
    buildStreamRuntimeMethods: (threadId, executionFence) =>
      buildSessionDoStreamRuntimeMethods(configEvents, threadId, executionFence),
    buildFileFetcher: (tenantId) => buildSessionDoFileFetcher(configEvents, tenantId),
    persistAndBroadcastEvent: (event, laneId, executionFence) =>
      persistAndBroadcastSessionDoEvent(configEvents, event, laneId, executionFence),
    broadcastEvent: (event, explicitFence) => host.broadcastEvent(event, explicitFence),
    broadcastEventIgnoringExecutionFence: (event) =>
      broadcastSessionDoEventIgnoringExecutionFence(configEvents, event),
    fanOutToHooks: (event) => configEvents.fanOutToHooks(event),
    publishSessionUsage: (report, history, executionFence, threadId) =>
      publishSessionDoUsage(configEvents, report, history, executionFence, threadId),
    scheduleWakeup: (args) => host.scheduleWakeup(args),
    cancelWakeup: (id) => host.cancelWakeup(id),
    listWakeups: () => host.listWakeups(),
    runSubAgent: (targetAgentId, message, parentHistory, sbx, parentThreadId, parentAbortSignal) =>
      runSessionDoSubAgent(subagents, targetAgentId, message, parentHistory, sbx, parentThreadId, parentAbortSignal),
    watchBackgroundTask: (taskId, pid, outputFile, proc, sbx) => {
      void watchSessionDoBackgroundTask(backgroundTasks, taskId, pid, outputFile, proc, sbx);
    },
    takeSteeringInputs: (threadId) => host.takeSteeringInputs(threadId),
    synchronizeManagedMemoryStores: (executionFence) => host.synchronizeManagedMemoryStores(executionFence),
    getPendingToolCalls: (threadId) => host.getPendingToolCalls(threadId),
    markParkedWorkerCalls: (threadId, callIds) => host.markParkedWorkerCalls(threadId, callIds),
    reconcilePendingCalls: (threadId, nextPending) => host.reconcilePendingCalls(threadId, nextPending),
    unparkCall: (threadId, callId) => host.unparkCall(threadId, callId),
    lookupToolUseCall: (callId) => host.lookupToolUseCall(callId),
    getActiveOutcome: (threadId) => host.getActiveOutcome(threadId),
    dismissActiveOutcome: (threadId) => host.dismissActiveOutcome(threadId),
    cacheOutcomeRubricContent: (outcomeId, rubricContent) =>
      host.cacheOutcomeRubricContent(outcomeId, rubricContent),
    getOutcomeEvaluations: (threadId) => host.getOutcomeEvaluations(threadId),
    armLeaseWake: (reason) => configEvents.armLeaseWake(reason),
    terminate: (reason) => terminateSessionDo(configEvents, reason),
    describeError: (err) => describeSessionDoError(err),
    processUserMessage: (userMessage, runningAnnounced, parentSignal, executionFence) =>
      host.processUserMessage(userMessage, runningAnnounced, parentSignal, executionFence),
  };

  const http: SessionDoHttpPort = {
    get env() { return getEnv(); },
    sql,
    get state() { return host.state; },
    get rawState() { return host._state; },
    processedClock: host.processedClock,
    threads: host.threads,
    threadAbortControllers: host._threadAbortControllers,
    turnSettled: host._turnSettled,
    interruptIdleOwned: host._interruptIdleOwned,
    executionFences: host._executionFences,
    activeTurnIds: host._activeTurnIds,
    outcomeRubricCache: host._outcomeRubricCache,
    primaryHarness: host._primaryHarness,
    get streams() { return host.streams; },
    get queue() { return host.queue; },
    usageMeter: host.usageMeter,
    get activeBudgetGate() { return host.activeBudgetGate; },
    get sandboxWarm() { return host._sandboxWarm; },
    set sandboxWarm(next) { host._sandboxWarm = next; },
    get portsSandbox() { return host.portsSandbox; },
    set portsSandbox(next) { host.portsSandbox = next; },
    get sandbox() { return host.sandbox; },
    set sandbox(next) { host.sandbox = next; },
    get wrappedSandbox() { return host.wrappedSandbox; },
    set wrappedSandbox(next) { host.wrappedSandbox = next; },
    get sandboxRuntime() { return host.sandboxRuntime; },
    set sandboxRuntime(next) { host.sandboxRuntime = next; },
    get browserSession() { return host.browserSession; },
    set browserSession(next) { host.browserSession = next; },
    get browserHarness() { return host.browserHarness; },
    set browserHarness(next) { host.browserHarness = next; },
    ensureSchema: () => host.ensureSchema(),
    setState: (next) => host.setState(next),
    ensurePrimaryThread: () => ensureSessionDoPrimaryThread(storage),
    persistAndBroadcastEvent: (ev) => persistAndBroadcastSessionDoEvent(configEvents, ev),
    broadcastEvent: (ev) => host.broadcastEvent(ev),
    broadcastEventIgnoringExecutionFence: (ev) =>
      broadcastSessionDoEventIgnoringExecutionFence(configEvents, ev),
    multiplexAlarm: (hint) => host._multiplexAlarm(hint),
    recoverExecutionQueue: () => host.recoverExecutionQueue(),
    sessionSandboxRuntime,
    getOrCreateSandbox,
    terminate: (reason) => terminateSessionDo(configEvents, reason),
    ensureToolDispatchController,
    brainBridgeHost,
    openHistory: () => host.openHistory(),
    laneSettleOnlyReason: (history, threadId) => sessionDoLaneSettleOnlyReason(turnExecutor, history, threadId),
    stampEventForPending: (ev) => stampSessionDoEventForPending(ev),
    enqueueQueueInputIfNew: (ev) => host.enqueueQueueInputIfNew(ev),
    broadcastPendingFrame: (ev, threadId) => broadcastSessionDoPendingFrame(configEvents, ev, threadId),
    schedule: (delaySeconds, callback) => host.schedule(delaySeconds, callback),
    dispatchEventQueue: (threadId) => host.dispatchEventQueue(threadId),
    laneLastStatus: (history, threadId) => sessionDoLaneLastStatus(turnExecutor, history, threadId),
    getExecutionStore: () => host.getExecutionStore(),
    settleInterruptedRunnerActions: (history, threadId) =>
      settleSessionDoInterruptedRunnerActions(turnExecutor, history, threadId),
    markAcceptedEventsProcessed: (ids, at) => markSessionDoAcceptedEventsProcessed(configEvents, ids, at),
    closeToolUsesAfterInterrupt: (history, fence, threadId) =>
      closeSessionDoToolUsesAfterInterrupt(turnExecutor, history, fence, threadId),
    toolUseAlreadyAnswered: (id, history) => sessionDoToolUseAlreadyAnswered(turnExecutor, id, history),
    acceptNoEffectAnswer: (ev, history) => acceptSessionDoNoEffectAnswer(turnExecutor, ev, history),
    toolUseExists: (id, history) => sessionDoToolUseExists(turnExecutor, id, history),
    toolResultHost,
    getWebSockets: (tag) => (tag === undefined ? ctx.getWebSockets() : ctx.getWebSockets(tag)),
    acceptWebSocket: (ws, tags) => (tags === undefined ? ctx.acceptWebSocket(ws) : ctx.acceptWebSocket(ws, tags)),
    cancelAllWakeups: () => host.cancelAllWakeups(),
    deriveStatus: () => host.deriveStatus(),
    serializeThreadRow: (row) => serializeSessionDoThreadRow(storage, row),
    getOutcomeEvaluations: () => host.getOutcomeEvaluations(),
    agentModelHandle: (agent) => getSessionDoAgentModelHandle(configEvents, agent),
    resolveBudgetGate: (handle) => host.resolveBudgetGate(handle),
  };

  return {
    storage,
    sandbox,
    http,
    backgroundTasks,
    subagents,
    configEvents,
    schedules,
    alarmRecovery,
    laneQueue,
    turnExecutor,
    ensureToolDispatchController,
    codemodeRuntime,
    toolDispatcher,
    toolResultHost,
    brainBridgeHost,
    sessionSandboxRuntime,
    getOrCreateSandbox,
    isExecutionFenceCurrent,
    publishAgentsApiArtifacts: publishArtifacts,
  };
}

// Re-export applied helpers for convenience

/**
 * Top-level `SessionDO.fetch` dispatcher preserving physical observation,
 * Work-finalization, Work-runner bootstrap/lease arming, one-shot cold-start
 * stale-turn flush, and structured JSON 500 error boundary.
 */
export async function handleSessionDoFetch(
  host: SessionDoHostAccess,
  ports: SessionDoPorts,
  ctx: DurableObjectState,
  env: Env,
  request: Request,
): Promise<Response> {
  if (isWorkPhysicalObservation(new URL(request.url).pathname)) {
    return handleWorkPhysicalObservation(request, env, {
      storage: ctx.storage,
      id: ctx.id.toString(),
    });
  }
  host.initializeSessionState();
  if (new URL(request.url).pathname.startsWith(CF_WORK_FINALIZATION_PREFIX)) {
    return handleCfWorkFinalization(request, env, {
      storage: ctx.storage,
      id: ctx.id.toString(),
      hasSessionExecution: host._executionFences.size > 0,
    });
  }
  if (request.method === "POST" && new URL(request.url).pathname === CF_WORK_DISPATCH_PATH) {
    return dispatchCfWorkRunnerRequest(request, env, {
      storage: ctx.storage,
      id: ctx.id.toString(),
      hasSessionExecution: host._executionFences.size > 0,
      workLease: host._cfWorkLease,
      beforeWorkStart: async ({ workspaceId, environmentId, sessionId }) => {
        if (host._cfWorkLeaseRecovered && host._cfWorkLease.active) {
          throw new Error("Recovered Work is maintenance-only; bootstrap must not rotate its holder");
        }
        await host.scheduleEvery(30, "maintainCfWorkLease", { workspaceId, environmentId, sessionId });
        await host._multiplexAlarm({ reason: "work_provider_lease", backstop: true });
      },
    });
  }
  if (!host._coldStartFlushDone) {
    host._coldStartFlushDone = true;
    void host._finalizeStaleTurns().catch((err) => {
      console.warn(`[cold-start-flush] failed:`, err);
      host._coldStartFlushDone = false;
    });
  }
  try {
    return await handleSessionDoHttpRequest(ports.http, request);
  } catch (err) {
    const url = new URL(request.url);
    const msg = err instanceof Error ? (err.message || err.name) : String(err);
    const stack = err instanceof Error && err.stack ? err.stack.split("\n").slice(0, 5).join("\n") : undefined;
    console.error(`[session-do.fetch] ${request.method} ${url.pathname} → 500: ${msg}\n${stack ?? ""}`);
    return new Response(
      JSON.stringify({
        error: "internal_error",
        message: msg.slice(0, 500),
        method: request.method,
        path: url.pathname,
      }),
      { status: 500, headers: { "content-type": "application/json" } },
    );
  }
}

export async function handleSessionDoWebSocketClose(ws: WebSocket): Promise<void> {
  ws.close();
}

export {
  applySessionDoToolConfirmation,
  resolvedSessionDoPendingCalls,
};
