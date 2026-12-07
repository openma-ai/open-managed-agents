/**
 * Cloudflare `SessionDO` — Durable Object Startup, State & Port Composition Shell.
 *
 * Keeps Durable Object identity, auto-sharded SQLite (`cf_agents_state`,
 * `cf_agents_schedules`, `threads`, `events`), WebSocket Hibernation entrypoints,
 * and `runInDurableObject` test-visible slots thin while delegating all domain/
 * transport/runtime logic to `./session-host/*`.
 */

import { DurableObject } from "cloudflare:workers";
import type { SharedV3ProviderOptions } from "@ai-sdk/provider";
import { HarnessLease, type HistoryStore, type SandboxExecutor } from "@open-managed-agents/agent-harness";
import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import type { BrowserHarness, BrowserSession } from "@open-managed-agents/browser-harness";
import type { SessionBudgetGate } from "@open-managed-agents/domain/sessions";
import type { EventLogRepo, QueueInputRow, StreamRepo } from "@open-managed-agents/event-log";
import { createSessionUsageMeter, type SessionUsageMeter } from "@open-managed-agents/managed-agents-application";
import type { SessionMemoryResourceFact } from "@open-managed-agents/runtime-resource-contract";
import type { PortsSessionSandbox, RuntimeAdapter, SessionSandboxRuntime } from "@open-managed-agents/session-runtime";
import type { SessionExecutionFence } from "@open-managed-agents/session-runtime-contract/coordination";
import type { SqlSessionExecutionStore } from "@open-managed-agents/session-runtime-sql/coordination";
import type { SessionWakeupApplication } from "@open-managed-agents/session-wakeup";
import type { CloudflareSessionWakeupScheduler } from "@open-managed-agents/session-wakeup-cloudflare";
import { createMonotonicClock, type Env, type SessionEvent, type UserMessageEvent } from "@open-managed-agents/shared";
import { nanoid } from "nanoid";
import type { CfWorkLeaseScope } from "./cf-work-lease-recovery";
import { CfE2BWorkLease } from "./cf-work-provider-lease";
import { SessionProjectionDoIndex, stripLegacyShadowState } from "./session-projection-do";
import { sessionDoUsageStore } from "./session-usage-store";
import type { SqliteHistory } from "./sqlite-history";
import type { SessionToolDispatchController } from "./tool-dispatch-worker";
import {
  applySessionDoPolicyLeaseRenewals,
  finalizeSessionDoStaleTurns,
  handleSessionDoAlarm,
  maintainSessionDoCfWorkLease,
  multiplexSessionDoAlarm,
  recoverSessionDoEventQueue,
  recoverSessionDoExecutionQueue,
  runSessionDoRecovery,
  sweepSessionDoExpiredLeases,
} from "./session-host/alarm-and-recovery";
import { pollSessionDoBackgroundTasks } from "./session-host/background-tasks";
import {
  broadcastSessionDoEvent,
  buildSessionDoStreamRuntimeMethods,
  consumeSessionDoAcceptedInputs,
  deriveSessionDoStatus,
  getSessionDoAgentConfig,
  resolveSessionDoAuxModel,
  resolveSessionDoBudgetGate,
} from "./session-host/config-and-events";
import {
  admitSessionDoQueueFallback,
  dispatchSessionDoEventQueue,
  drainSessionDoEventQueue,
  enqueueSessionDoQueueInputIfNew,
  findSessionDoQueueRowForEvent,
  getSessionDoExecutionStore,
  promoteSessionDoQueueRow,
  setSessionDoExhaustedAt,
  takeSessionDoSteeringInputs,
} from "./session-host/lane-queue";
import type { TransientDeltaStreamSink } from "./session-do-control-plane";
import {
  processSessionDoUserMessage,
  runSessionDoAcceptedTurn,
} from "./session-host/turn-executor";
import {
  createSessionDoPorts,
  ensureSessionDoProjectionIndex,
  getSessionDoExecutionQueue,
  handleSessionDoFetch,
  handleSessionDoWebSocketClose,
  type SessionDoPorts,
} from "./session-host/port-wiring";
import {
  doWarmUpSessionDoSandbox,
  ensureSessionDoSandboxCreated,
  synchronizeSessionDoManagedMemoryStores,
} from "./session-host/sandbox-lifecycle";
import {
  ensureCfAgentsSchema,
  ensureSessionDoPrimaryThread,
  ensureSessionDoSchema,
  loadSessionDoStateFromSql,
  openSessionDoHistory,
} from "./session-host/storage-and-threads";
import {
  agentAdvertisesSteering,
  STATE_ROW_ID,
  type ActiveOutcome,
  type PendingToolCall,
  type PersistedOutcomeEvaluation,
  type SessionInitParams,
  type SessionScheduleType,
  type SessionState,
} from "./session-host/types";
import {
  cancelAllSessionDoWakeups,
  cancelSessionDoSchedule,
  cancelSessionDoWakeup,
  createSessionDoWakeupRuntime,
  getSessionDoSchedule,
  getSessionDoSchedules,
  listSessionDoWakeups,
  onSessionDoScheduledWakeup,
  scheduleEverySessionDoMethod,
  scheduleSessionDoMethod,
  scheduleSessionDoWakeup,
} from "./session-host/wakeups-and-schedules";

export { agentAdvertisesSteering, type SessionInitParams, type SessionState };

export class SessionDO extends DurableObject<Env> {
  /** @internal */ readonly _cfWorkLease = new CfE2BWorkLease();
  /** @internal */ _cfWorkLeaseRecovered = false;
  /** @internal */ _state: SessionState | undefined;
  /** @internal */ _initialized = false;
  /** @internal */ _runtimeAdapter: RuntimeAdapter | null = null;
  /** @internal */ readonly _primaryHarness = new HarnessLease();
  /** @internal */ _toolDispatchController: SessionToolDispatchController | undefined;
  /** @internal */ _projectionIndex: SessionProjectionDoIndex | undefined;
  /** @internal */ _outcomeRubricCache = new Map<string, string>();
  /** @internal */ _toolWorkerNextWakeAtMs: number | null = null;
  /** @internal */ _managedProjectionChain: Promise<void> = Promise.resolve();
  /** @internal */ _wakeupScheduler!: CloudflareSessionWakeupScheduler;
  /** @internal */ _wakeups!: SessionWakeupApplication;

  /** @internal */ initialized = false;
  /** @internal */ sandbox: SandboxExecutor | null = null;
  /** @internal */ portsSandbox: PortsSessionSandbox<unknown> | null = null;
  /** @internal */ wrappedSandbox: SandboxExecutor | null = null;
  /** @internal */ sandboxRuntime: SessionSandboxRuntime | null = null;
  /** @internal */ _sandboxWarm: Promise<void> = Promise.resolve();
  /** @internal */ readonly processedClock = createMonotonicClock();

  /** @internal */ currentWarmupGen: string | null = null;
  /** @internal */ hasWritableManagedMemoryMount = false;
  /** @internal */ mountedSessionResources: Array<Record<string, unknown> & { type: string }> = [];
  /** @internal */ mountedMemoryFacts: SessionMemoryResourceFact[] = [];
  /** @internal */ broadcastedMessageIds: Set<string> = new Set();
  /** @internal */ browserSession: BrowserSession | null = null;
  /** @internal */ browserHarness: BrowserHarness | null = null;
  /** @internal */ threads = new Map<string, { agentId: string; agentConfig: AgentConfig }>();
  /** @internal */ streams: StreamRepo | null = null;
  /** @internal */ _queue: EventLogRepo | null = null;

  /** @internal */ _recoveryPromise: Promise<void> | null = null;
  /** @internal */ _finalizePromise: Promise<void> | null = null;
  /** @internal */ _recoveryRun: Promise<void> | null = null;
  /** @internal */ readonly _reportedTurnErrors = new WeakSet<Error>();
  /** @internal */ _recoveryFailures = 0;
  /** @internal */ _recoveryRetryAtMs: number | null = null;
  /** @internal */ _queueDrainFailures = 0;
  /** @internal */ _queueDrainRetryAtMs: number | null = null;

  /** @internal */ _activeTurnIds = new Set<string>();
  /** @internal */ readonly _modelRequestStartedAt = new Map<string, number>();
  /** @internal */ readonly _instanceStartedAt = Date.now();
  /** @internal */ _coldStartFlushDone = false;
  /** @internal */ _draining = new Set<string>();
  /** @internal */ _brainOffloading = new Set<string>();
  /** @internal */ _threadAbortControllers = new Map<string, AbortController>();
  /** @internal */ _interruptIdleOwned = new Set<string>();
  /** @internal */ _turnSettled = new Map<AbortController, Promise<void>>();

  /** @internal */ _executionStore: SqlSessionExecutionStore | null = null;
  /** @internal */ _executionStoreReady: Promise<void> | null = null;
  /** @internal */ readonly _executionOwnerId = `cf-session:${nanoid()}`;
  /** @internal */ _executionActiveLanes = new Set<string>();
  /** @internal */ _executionFences = new Map<string, SessionExecutionFence>();
  /** @internal */ _executionParentLane = new Map<string, string>();
  /** @internal */ readonly _maintenanceRuns = new Map<string, Promise<void>>();
  /** @internal */ readonly _dispatchedLanes = new Set<string>();
  /** @internal */ readonly _recoveryDispatchedLanes = new Set<string>();

  /** @internal */ hookChain: Promise<unknown> = Promise.resolve();
  /** @internal */ activeBudgetGate: SessionBudgetGate | null = null;
  /** @internal */ readonly usageMeter: SessionUsageMeter = createSessionUsageMeter(sessionDoUsageStore({
    get: () => this.state,
    set: (next) => this.setState(next),
  }));
  observability: { emit?: (event: unknown) => void } | null = null;

  private readonly _ports: SessionDoPorts;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this._ports = createSessionDoPorts(this, this.ctx, () => this.env);
    const wakeupRuntime = createSessionDoWakeupRuntime(this._ports.schedules);
    this._wakeupScheduler = wakeupRuntime.scheduler;
    this._wakeups = wakeupRuntime.app;
  }

  get state(): SessionState {
    this.initializeSessionState();
    if (this._state === undefined) throw new Error("SessionDO.state read before init");
    return this._state;
  }

  get queue(): EventLogRepo { return getSessionDoExecutionQueue(this); }
  get runtimeAdapter(): RuntimeAdapter { return this._ports.configEvents.getRuntimeAdapter(); }

  initializeSessionState(): void {
    if (this._initialized) return;
    ensureCfAgentsSchema(this._ports.storage);
    loadSessionDoStateFromSql(this._ports.storage);
    this._initialized = true;
  }

  setState(next: SessionState): void {
    this.initializeSessionState();
    const cleaned = stripLegacyShadowState(next);
    this._state = cleaned;
    this.ctx.storage.sql.exec(
      `INSERT OR REPLACE INTO cf_agents_state (id, state) VALUES (?, ?)`,
      STATE_ROW_ID,
      JSON.stringify(cleaned),
    );
  }

  deriveStatus(): "idle" | "running" | "terminated" { return deriveSessionDoStatus(this._ports.configEvents); }

  ensureSchema(): void { ensureSessionDoSchema(this._ports.storage); }
  /** @internal */ _ensureCfAgentsSchema(): void { ensureCfAgentsSchema(this._ports.storage); }
  /** @internal */ _loadStateFromSql(): void { loadSessionDoStateFromSql(this._ports.storage); }
  /** @internal */ _ensurePrimaryThread(): void { ensureSessionDoPrimaryThread(this._ports.storage); }
  openHistory(): SqliteHistory { return openSessionDoHistory(this._ports.storage); }
  private ensureProjectionIndex(): SessionProjectionDoIndex { return ensureSessionDoProjectionIndex(this, this.ctx.storage.sql); }

  getPendingToolCalls(threadId?: string): PendingToolCall[] { return this.ensureProjectionIndex().getPendingToolCalls(threadId); }
  markParkedWorkerCalls(threadId: string, callIds: readonly string[]): void { this.ensureProjectionIndex().markParkedWorkerCalls(threadId, callIds); }
  markParkedClientCalls(threadId: string, callIds: readonly string[]): void { this.ensureProjectionIndex().markParkedClientCalls(threadId, callIds); }
  reconcilePendingCalls(threadId: string, nextPending: readonly PendingToolCall[]): void { this.ensureProjectionIndex().reconcilePendingCalls(threadId, nextPending); }
  unparkCall(threadId: string, callId: string): void { this.ensureProjectionIndex().unparkCall(threadId, callId); }
  lookupToolUseCall(callId: string): { toolName: string; args: Record<string, unknown> } | null { return this.ensureProjectionIndex().lookupToolUseCall(callId); }
  getActiveOutcome(threadId = "sthr_primary"): { outcome: ActiveOutcome; iteration: number } | null {
    const resolved = this.ensureProjectionIndex().getActiveOutcome(threadId);
    const cached = resolved ? this._outcomeRubricCache.get(resolved.outcome.outcome_id) : undefined;
    return resolved && cached !== undefined ? { ...resolved, outcome: { ...resolved.outcome, rubric_content: cached } } : resolved;
  }
  dismissActiveOutcome(threadId = "sthr_primary"): void { this.ensureProjectionIndex().dismissActiveOutcome(threadId); }
  cacheOutcomeRubricContent(outcomeId: string, rubricContent: string): void { this._outcomeRubricCache.set(outcomeId, rubricContent); }
  getOutcomeEvaluations(threadId = "sthr_primary"): PersistedOutcomeEvaluation[] { return this.ensureProjectionIndex().getOutcomeEvaluations(threadId); }

  async fetch(request: Request): Promise<Response> { return handleSessionDoFetch(this, this._ports, this.ctx, this.env, request); }
  async alarm(): Promise<void> { return handleSessionDoAlarm(this._ports.alarmRecovery); }
  async webSocketMessage(_ws: WebSocket, _message: string | ArrayBuffer): Promise<void> {}
  async webSocketClose(ws: WebSocket, _code: number, _reason: string, _wasClean: boolean): Promise<void> { return handleSessionDoWebSocketClose(ws); }

  async maintainCfWorkLease(scope: CfWorkLeaseScope): Promise<void> { return maintainSessionDoCfWorkLease(this._ports.alarmRecovery, scope); }
  async pauseIdleSandbox(payload?: { version: number }): Promise<void> { this.ensureSandboxCreated(); await this.portsSandbox!.idlePause(payload?.version); }
  async recoverEventQueue(): Promise<void> { return recoverSessionDoEventQueue(this._ports.alarmRecovery); }
  async pollBackgroundTasks(): Promise<void> { return pollSessionDoBackgroundTasks(this._ports.backgroundTasks); }

  async scheduleWakeup(args: { delay_seconds?: number; at?: string; cron?: string; prompt: string }): Promise<{ id: string; fire_at?: string; cron?: string; kind: "one_shot" | "cron" }> { return scheduleSessionDoWakeup(this._ports.schedules, args); }
  async onScheduledWakeup(payload: Parameters<typeof onSessionDoScheduledWakeup>[1]): Promise<void> { return onSessionDoScheduledWakeup(this._ports.schedules, payload); }
  async cancelWakeup(id: string): Promise<{ cancelled: boolean }> { return cancelSessionDoWakeup(this._ports.schedules, id); }
  async cancelAllWakeups(): Promise<{ cancelled: number }> { return cancelAllSessionDoWakeups(this._ports.schedules); }
  listWakeups(): Array<{ id: string; fire_at?: string; cron?: string; prompt: string; kind: "one_shot" | "cron" }> { return listSessionDoWakeups(this._ports.schedules); }
  async schedule<T = unknown>(when: Date | number | string, callback: keyof this | string, payload?: T): Promise<{ id: string; callback: string; type: SessionScheduleType; time: number; payload: T; cron?: string; delayInSeconds?: number }> { return scheduleSessionDoMethod(this._ports.schedules, when, String(callback), payload); }
  async scheduleEvery<T = unknown>(intervalSeconds: number, callback: keyof this | string, payload?: T): Promise<{ id: string; callback: string; type: "interval"; intervalSeconds: number; time: number }> { return scheduleEverySessionDoMethod(this._ports.schedules, intervalSeconds, String(callback), payload); }
  getSchedule<T = unknown>(id: string): { id: string; callback: string; payload: T; type: string; time: number; cron?: string } | undefined { return getSessionDoSchedule(this._ports.schedules, id); }
  getSchedules(criteria: { type?: string; timeRange?: { start?: Date; end?: Date } } = {}): Array<{ id: string; callback: string; payload: unknown; type: string; time: number; cron?: string }> { return getSessionDoSchedules(this._ports.schedules, criteria); }
  async cancelSchedule(id: string): Promise<boolean> { return cancelSessionDoSchedule(this._ports.schedules, id); }

  ensureSandboxCreated(): void { ensureSessionDoSandboxCreated(this._ports.sandbox); }
  async doWarmUpSandbox(): Promise<void> { return doWarmUpSessionDoSandbox(this._ports.sandbox); }
  async synchronizeManagedMemoryStores(executionFence?: SessionExecutionFence): Promise<void> { return synchronizeSessionDoManagedMemoryStores(this._ports.sandbox, executionFence); }
  broadcastEvent(event: SessionEvent, explicitFence?: SessionExecutionFence): void { broadcastSessionDoEvent(this._ports.configEvents, event, explicitFence); }
  buildStreamRuntimeMethods(threadId?: string, executionFence?: SessionExecutionFence): TransientDeltaStreamSink { return buildSessionDoStreamRuntimeMethods(this._ports.configEvents, threadId, executionFence); }
  consumeAcceptedInputs(inputs: readonly { id: string }[], consumingExecutionId: string, processedAt: string): Promise<Set<string>> { return consumeSessionDoAcceptedInputs(this._ports.configEvents, inputs, consumingExecutionId, processedAt); }
  admitQueueFallback(store: SqlSessionExecutionStore, threadId: string): Promise<boolean> { return admitSessionDoQueueFallback(this._ports.laneQueue, store, threadId); }
  setExhaustedAt(threadId: string, at: number | undefined): void { setSessionDoExhaustedAt(this._ports.laneQueue, threadId, at); }
  dispatchEventQueue(threadId = "sthr_primary"): Promise<void> { return dispatchSessionDoEventQueue(this._ports.laneQueue, threadId); }
  drainEventQueue(threadId: string = "sthr_primary"): Promise<void> { return drainSessionDoEventQueue(this._ports.laneQueue, threadId); }
  enqueueQueueInputIfNew(event: SessionEvent): boolean { return enqueueSessionDoQueueInputIfNew(this._ports.laneQueue, event); }
  getExecutionStore(): Promise<SqlSessionExecutionStore | null> { return getSessionDoExecutionStore(this._ports.laneQueue); }
  promoteQueueRow(row: QueueInputRow, alreadyBroadcast = false): SessionEvent { return promoteSessionDoQueueRow(this._ports.laneQueue, row, alreadyBroadcast); }
  publishAgentsApiArtifacts(executionFence: SessionExecutionFence): Promise<void> { return this._ports.publishAgentsApiArtifacts(executionFence); }
  queueRowForEvent(eventId: string): QueueInputRow | null { return findSessionDoQueueRowForEvent(this._ports.laneQueue, eventId); }
  recoverExecutionQueue(): Promise<void> { return recoverSessionDoExecutionQueue(this._ports.alarmRecovery); }
  resolveAuxModel(agent: AgentConfig): Promise<{ model: import("ai").LanguageModel; modelInfo: { model_id: string }; providerOptions?: SharedV3ProviderOptions } | null> { return resolveSessionDoAuxModel(this._ports.configEvents, agent); }
  resolveBudgetGate(handle: string): Promise<SessionBudgetGate | null> { return resolveSessionDoBudgetGate(this._ports.configEvents, handle); }
  takeSteeringInputs(threadId: string): Promise<SessionEvent[]> { return takeSessionDoSteeringInputs(this._ports.laneQueue, threadId); }
  runAcceptedTurn(trigger: SessionEvent | null, batch: readonly SessionEvent[], history: HistoryStore, signal?: AbortSignal, fence?: SessionExecutionFence): Promise<{ holdQueuedOnLane?: boolean } | void> { return runSessionDoAcceptedTurn(this._ports.turnExecutor, trigger, batch, history, signal, fence); }
  processUserMessage(userMessage: UserMessageEvent, runningAnnounced = false, parentSignal?: AbortSignal, executionFence?: SessionExecutionFence): Promise<{ holdQueuedOnLane?: boolean } | void> { return processSessionDoUserMessage(this._ports.turnExecutor, userMessage, runningAnnounced, parentSignal, executionFence); }
  /** @internal */ _finalizeStaleTurns(): Promise<void> { return finalizeSessionDoStaleTurns(this._ports.alarmRecovery); }
  /** @internal */ _multiplexAlarm(hint: { reason?: string; atMs?: number; backstop?: boolean } = {}): Promise<void> { return multiplexSessionDoAlarm(this._ports.alarmRecovery, hint); }
  /** @internal */ _runRecovery(reason: "cold_start" | "alarm"): Promise<void> { return runSessionDoRecovery(this._ports.alarmRecovery, reason); }
  /** @internal */ _sweepExpiredLeases(nowMs: number): Promise<void> { return sweepSessionDoExpiredLeases(this._ports.alarmRecovery, nowMs); }
  /** @internal */ _applyPolicyLeaseRenewals(nowMs: number): Promise<void> { return applySessionDoPolicyLeaseRenewals(this._ports.alarmRecovery, nowMs); }
  protected getAgentConfig(agentId: string): Promise<AgentConfig | null> { return getSessionDoAgentConfig(this._ports.configEvents, agentId); }
}
