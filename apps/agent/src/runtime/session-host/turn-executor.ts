/**
 * Cloudflare `SessionDO` Turn Execution & Confirmation/Interrupt Resolution Port.
 *
 * Isolates tool confirmation dispatch, pending/settle-only status inspection,
 * accepted-batch planning, `processSessionDoUserMessage`, and post-turn settlement
 * (including `leaseLost` cleanup and outcome supervision) behind
 * `SessionDoTurnExecutorPort`.
 *
 * Tool-result contract & unified broadcast port: `docs/tool-result-contract.md` (#412 / #413).
 */

import type { SharedV3ProviderOptions } from "@ai-sdk/provider";
import {
  buildTools,
  createDispatcherForbiddenSandbox,
  createPiModelRuntime,
  delegationCredentials,
  disposeTools,
  mainModelToolOptions,
  resolveHarness,
  resolveProxiedToolCall,
  toAiSdkLanguageModel,
  type CodemodeRuntime,
  type FileResolver,
  type HarnessContext,
  type HarnessInterface,
  type HarnessLease,
  type HistoryStore,
  type ProcessHandle,
  type ResolvedModelCardCredentials,
  type SandboxExecutor,
} from "@open-managed-agents/agent-harness";
import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import type { BrowserHarness } from "@open-managed-agents/browser-harness";
import { completeModelEgress, type SessionBudgetGate } from "@open-managed-agents/domain/sessions";
import {
  budgetReachedStopEvents,
  reportModelSpanUsage,
  reportSessionUsage,
  sessionUsageSnapshot,
  sumModelSpanUsage,
  type SessionUsageMeter,
  type SessionUsageReport,
} from "@open-managed-agents/managed-agents-application";
import { encodeRuntimeHistoryEvent } from "@open-managed-agents/managed-agents-adapters-runtime";
import { cfWorkersAiToMarkdown } from "@open-managed-agents/markdown";
import type { SessionMemoryResourceFact } from "@open-managed-agents/runtime-resource-contract";
import { isNoEnvironmentSandbox, workspaceRootOf } from "@open-managed-agents/sandbox";
import { clampOutcomeMaxIterations, OutcomeAuthorityLostError } from "@open-managed-agents/session-outcomes";
import {
  classifyTerminalReason,
  classifyTurnFailure,
  finishTurn,
  isTurnCancellationError,
  planRequiresActionAnswers,
  reportTurnFailure,
  runSessionTurn,
  runTurnAttempts,
  sessionErrorMessage,
  TURN_RETRY,
  type LaneStatus,
  type PortsSessionSandbox,
  type TurnFailureEventsPort,
} from "@open-managed-agents/session-runtime";
import {
  linkAbort,
  type ToolDispatcherPort,
} from "@open-managed-agents/session-runtime-contract";
import {
  SessionExecutionLostError,
  type SessionExecutionFence,
} from "@open-managed-agents/session-runtime-contract/coordination";
import {
  checkInvariants as checkCfTurnSettlementInvariants,
  initialMachine as initialCfTurnSettlementMachine,
  observe as observeCfTurnSettlement,
  type CfTurnSettlement as CfTurnSettlementState,
  type EffectOutcome as CfTurnSettlementEffectOutcome,
  type Input as CfTurnSettlementInput,
  type Machine as CfTurnSettlementMachine,
  type StepResult as CfTurnSettlementStepResult,
} from "@open-managed-agents/session-runtime-contract/ilvm/cf-turn-settlement";
import {
  asWireEvents,
  awaitsCustomToolResult,
  knownToolCallIds,
  requiresActionStopReason,
  type PendingToolCall as ResolvedPendingToolCall,
} from "@open-managed-agents/session-runtime-contract/requires-action";
import {
  settleOnlyReason,
  type SettleOnlyReason,
} from "@open-managed-agents/session-runtime-contract/settle-events";
import {
  buildDispatchedUnknownWarningEvent,
  emitDeniedToolConfirmation,
  emitInterruptedToolResult,
  hasDispatchedUnknownWarning,
  resolveToolResultFamily,
  toolResultFamilyForUseType,
  type HarnessBroadcastPort,
} from "@open-managed-agents/session-runtime-contract/tool-result";
import {
  customToolResultTranscript,
  historyForRequiresAction,
  missingWorkerToolResultTranscripts,
  planAcceptedWorkerBatch,
  toolUseIsAnswered,
  workerContinuationIdleEvent,
} from "@open-managed-agents/session-runtime-contract/worker-continuation";
import {
  generateEventId,
  logWarn,
  type Env,
  type EnvironmentConfig,
  type MonotonicClock,
  type SessionEvent,
  type SessionStatusEvent,
  type UserCustomToolResultEvent,
  type UserMessageEvent,
  type UserToolConfirmationEvent,
  type UserToolResultEvent,
} from "@open-managed-agents/shared";
import type { LanguageModel } from "ai";
import {
  buildCfOutcomeJudgeFn,
  buildCfOutcomeModelStep,
  buildCfOutcomeVerifierContext,
  runOutcomeSupervisor,
} from "../outcome-supervisor";
import { acpSandboxExecutionEnv } from "../session-sandbox-token";
import type { TransientDeltaStreamSink } from "../session-do-control-plane";
import {
  prepareSessionTurnPromptContext,
  syncPendingToolCallsFromHistory,
  type AcceptedTurnBatchPlan,
} from "../session-do-brain-bridge";
import type { SessionProjectionDoIndex } from "../session-projection-do";
import { SqliteHistory } from "../sqlite-history";
import { executeConfirmedToolDispatch } from "../tool-dispatch-worker";
import { hasOpenExecutionCall } from "../turn-preflight";
import {
  agentAdvertisesSteering,
  type ActiveOutcome,
  type PendingToolCall,
  type PersistedOutcomeEvaluation,
  type SessionState,
} from "./types";

export interface SessionDoTurnExecutorPort {
  readonly env: Env;
  readonly sql: SqlStorage;
  readonly state: SessionState;
  readonly processedClock: MonotonicClock;
  readonly projectionIndex: SessionProjectionDoIndex | undefined;
  readonly portsSandbox: PortsSessionSandbox<unknown> | null;
  readonly primaryHarness: HarnessLease;
  readonly mountedMemoryFacts: SessionMemoryResourceFact[];
  readonly mountedSessionResources: Array<Record<string, unknown> & { type: string }>;
  readonly executionFences: Map<string, SessionExecutionFence>;
  readonly threadAbortControllers: Map<string, AbortController>;
  readonly interruptIdleOwned: Set<string>;
  readonly turnSettled: Map<AbortController, Promise<void>>;
  readonly reportedTurnErrors: WeakSet<Error>;
  readonly usageMeter: SessionUsageMeter;
  readonly activeBudgetGate: SessionBudgetGate | null;
  readonly managedProjectionChain: Promise<void>;
  setState(next: SessionState): void;
  ensureProjectionIndex(): SessionProjectionDoIndex;
  openHistory(): SqliteHistory;
  guardHistoryForExecution(history: HistoryStore, fence?: SessionExecutionFence): HistoryStore;
  bindSandboxToExecution(
    sandbox: SandboxExecutor,
    signal: AbortSignal | undefined,
    fence: SessionExecutionFence | undefined,
    laneId: string,
  ): SandboxExecutor;
  isExecutionFenceCurrent(fence: SessionExecutionFence): boolean;
  getOrCreateSandbox(): Promise<SandboxExecutor>;
  warmUpSandbox(): Promise<void>;
  getAgentConfig(agentId: string): Promise<AgentConfig | null>;
  getThreadAgentConfig(threadId: string): Promise<AgentConfig | null>;
  getEnvConfig(envId: string): Promise<EnvironmentConfig | null>;
  agentModelHandle(agent: AgentConfig): string;
  resolveModelCardCredentials(handle: string): Promise<ResolvedModelCardCredentials>;
  resolveAuxModel(agent: AgentConfig): Promise<{
    model: LanguageModel;
    modelInfo: { model_id: string };
    providerOptions?: SharedV3ProviderOptions;
  } | null>;
  resolveBudgetGate(handle: string): Promise<SessionBudgetGate | null>;
  codemodeRuntime(): CodemodeRuntime | undefined;
  getBrowserHarness(): BrowserHarness | null;
  toolDispatcher(threadId: string, options?: { parkAfterEnqueue?: boolean }): ToolDispatcherPort | undefined;
  buildStreamRuntimeMethods(threadId?: string, executionFence?: SessionExecutionFence): TransientDeltaStreamSink;
  buildFileFetcher(tenantId: string | undefined): FileResolver | undefined;
  persistAndBroadcastEvent(event: SessionEvent, laneId?: string, executionFence?: SessionExecutionFence): void;
  broadcastEvent(event: SessionEvent, explicitFence?: SessionExecutionFence): void;
  broadcastEventIgnoringExecutionFence(event: SessionEvent): void;
  fanOutToHooks(event: SessionEvent): void;
  publishSessionUsage(
    report: SessionUsageReport,
    history: HistoryStore,
    executionFence?: SessionExecutionFence,
    threadId?: string,
  ): void;
  scheduleWakeup(args: {
    delay_seconds?: number;
    at?: string;
    cron?: string;
    prompt: string;
  }): Promise<{ id: string; fire_at?: string; cron?: string; kind: "one_shot" | "cron" }>;
  cancelWakeup(id: string): Promise<{ cancelled: boolean }>;
  listWakeups(): Array<{
    id: string;
    fire_at?: string;
    cron?: string;
    prompt: string;
    kind: "one_shot" | "cron";
  }>;
  runSubAgent(
    targetAgentId: string,
    message: string,
    parentHistory: HistoryStore,
    sandbox: SandboxExecutor,
    parentThreadId?: string,
    parentAbortSignal?: AbortSignal,
  ): Promise<string>;
  watchBackgroundTask(
    taskId: string,
    pid: string,
    outputFile: string,
    proc: ProcessHandle | null,
    sandbox: SandboxExecutor,
  ): void;
  takeSteeringInputs(threadId: string): Promise<SessionEvent[]>;
  synchronizeManagedMemoryStores(executionFence?: SessionExecutionFence): Promise<void>;
  getPendingToolCalls(threadId?: string): PendingToolCall[];
  markParkedWorkerCalls(threadId: string, callIds: readonly string[]): void;
  reconcilePendingCalls(threadId: string, nextPending: readonly PendingToolCall[]): void;
  unparkCall(threadId: string, callId: string): void;
  lookupToolUseCall(callId: string): { toolName: string; args: Record<string, unknown> } | null;
  getActiveOutcome(threadId?: string): { outcome: ActiveOutcome; iteration: number } | null;
  dismissActiveOutcome(threadId?: string): void;
  cacheOutcomeRubricContent(outcomeId: string, rubricContent: string): void;
  getOutcomeEvaluations(threadId?: string): PersistedOutcomeEvaluation[];
  armLeaseWake(reason?: string): Promise<void>;
  terminate(reason: string): void;
  describeError(err: unknown): string;
  processUserMessage(
    userMessage: UserMessageEvent,
    runningAnnounced?: boolean,
    parentSignal?: AbortSignal,
    executionFence?: SessionExecutionFence,
  ): Promise<{ holdQueuedOnLane?: boolean } | void>;
}

function countAgentEvents(events: readonly SessionEvent[]): number {
  return events.filter((event) => event.type.startsWith("agent.")).length;
}

/**
 * Single authoritative Cloudflare `HarnessBroadcastPort` writeback adapter (#412).
 * Contract: `docs/tool-result-contract.md`.
 *
 * Routes in-loop harness emissions, confirmation allow/deny settlements,
 * durable worker result materialization, and interrupted-call closures
 * through one fenced `history.append -> broadcastEvent -> fanOutToHooks` port.
 */
export function createSessionDoBroadcastPort(
  port: Pick<SessionDoTurnExecutorPort, "broadcastEvent"> &
    Partial<Pick<
      SessionDoTurnExecutorPort,
      | "broadcastEventIgnoringExecutionFence"
      | "isExecutionFenceCurrent"
      | "fanOutToHooks"
      | "usageMeter"
      | "activeBudgetGate"
      | "publishSessionUsage"
    >>,
  options: {
    history: HistoryStore;
    threadId?: string;
    executionFence?: SessionExecutionFence;
    ignoreFence?: boolean;
    includeHooks?: boolean;
    includeUsage?: boolean;
  },
): HarnessBroadcastPort & { broadcast(event: SessionEvent): void } {
  const threadId = options.threadId ?? "sthr_primary";
  const { history, executionFence, ignoreFence = false, includeHooks = true, includeUsage = false } = options;
  return {
    sessionThreadId: threadId,
    history,
    broadcast: (event: SessionEvent) => {
      if (
        !ignoreFence
        && executionFence !== undefined
        && port.isExecutionFenceCurrent
        && !port.isExecutionFenceCurrent(executionFence)
      ) {
        const error = new Error("session execution fence is no longer valid");
        error.name = "ExecutionFenceLostError";
        throw error;
      }
      history.append(event);
      if (ignoreFence && port.broadcastEventIgnoringExecutionFence) {
        port.broadcastEventIgnoringExecutionFence(event);
      } else {
        port.broadcastEvent(event, executionFence);
      }
      if (includeHooks) {
        port.fanOutToHooks?.(event);
      }
      if (includeUsage && port.usageMeter && port.publishSessionUsage) {
        const cacheUsage = reportModelSpanUsage(port.usageMeter, threadId, event, port.activeBudgetGate ?? null);
        if (cacheUsage !== null) {
          port.publishSessionUsage(cacheUsage, history, executionFence);
        }
      }
    },
  };
}

export async function applySessionDoToolConfirmation(
  port: SessionDoTurnExecutorPort,
  confirmation: UserToolConfirmationEvent,
  history: HistoryStore,
  parentSignal?: AbortSignal,
  executionFence?: SessionExecutionFence,
): Promise<"answered" | "dispatched"> {
  const tcThread = (confirmation as unknown as { session_thread_id?: string }).session_thread_id ?? "sthr_primary";
  const broadcastPort = createSessionDoBroadcastPort(port, {
    history,
    threadId: tcThread,
    executionFence,
  });
  const sandbox = port.bindSandboxToExecution(await port.getOrCreateSandbox(), parentSignal, executionFence, tcThread);
  void port.warmUpSandbox().catch(() => { /* surfaces via tool exec */ });

  const pending: PendingToolCall | undefined =
    port.getPendingToolCalls(tcThread).find((p) => p.toolCallId === confirmation.tool_use_id) ??
    (() => {
      const found = port.lookupToolUseCall(confirmation.tool_use_id);
      return found ? { toolCallId: confirmation.tool_use_id, ...found } : undefined;
    })();
  const family = resolveToolResultFamily(history.getEvents(), confirmation.tool_use_id, pending?.toolName);
  if (confirmation.result === "allow" && pending) {
    const agent = await port.getThreadAgentConfig(tcThread);
    if (agent) {
      const environmentConfig = port.state.environment_id ? (await port.getEnvConfig(port.state.environment_id))?.config : undefined;
      await port.warmUpSandbox();
      const [auxResolved, confirmationCreds] = await Promise.all([
        port.resolveAuxModel(agent),
        port.resolveModelCardCredentials(port.agentModelHandle(agent)),
      ]);
      const allTools = await buildTools(agent, createDispatcherForbiddenSandbox(await workspaceRootOf(sandbox)), {
        ...delegationCredentials(confirmationCreds),
        TAVILY_API_KEY: port.env.TAVILY_API_KEY,
        toMarkdown: cfWorkersAiToMarkdown(port.env.AI),
        environmentConfig,
        mcpBinding: port.env.MAIN_MCP,
        tenantId: port.state.tenant_id,
        sessionId: port.state.session_id,
        codeMode: port.codemodeRuntime(),
        browser: port.getBrowserHarness() ?? undefined,
        auxModel: auxResolved?.model,
        auxModelInfo: auxResolved?.modelInfo,
        auxProviderOptions: auxResolved?.providerOptions,
        broadcastEvent: (event) => port.persistAndBroadcastEvent(event, tcThread, executionFence),
        scheduleWakeup: (a) => port.scheduleWakeup(a),
        cancelWakeup: (id) => port.cancelWakeup(id),
        listWakeups: () => port.listWakeups(),
        delegateToAgent: async (agentId: string, message: string) => port.runSubAgent(agentId, message, history, sandbox, tcThread, parentSignal),
      }, { enforcePermissions: false });
      try {
        return await executeConfirmedToolDispatch({
          allTools: allTools as Parameters<typeof executeConfirmedToolDispatch>[0]["allTools"],
          pending,
          family,
          dispatcher: port.toolDispatcher(tcThread),
          parentSignal,
          markPendingAsWorker: () => port.markParkedWorkerCalls(tcThread, [pending.toolCallId]),
          broadcastPort,
          onDispatchedUnknown: (toolUseId) => {
            if (!hasDispatchedUnknownWarning(history.getEvents(), toolUseId)) {
              broadcastPort.broadcast(buildDispatchedUnknownWarningEvent(toolUseId, tcThread) as SessionEvent);
            }
          },
        });
      } finally {
        await disposeTools(allTools);
      }
    }
    return "answered";
  }
  emitDeniedToolConfirmation(broadcastPort, {
    family,
    toolUseId: confirmation.tool_use_id,
    denyMessage: confirmation.deny_message,
  });
  return "answered";
}

export function closeSessionDoToolUsesAfterInterrupt(
  port: Pick<SessionDoTurnExecutorPort, "broadcastEventIgnoringExecutionFence" | "broadcastEvent" | "unparkCall"> &
    Partial<Pick<SessionDoTurnExecutorPort, "isExecutionFenceCurrent">>,
  history: HistoryStore,
  fence?: SessionExecutionFence,
  threadId = "sthr_primary",
): number {
  let closedCount = 0;
  const closedIds = new Set<string>();
  const broadcastPort = createSessionDoBroadcastPort(port, {
    history,
    threadId,
    executionFence: fence,
    ignoreFence: fence === undefined,
    includeHooks: false,
  });
  try {
    const events = history.getEvents();
    const answered = new Set<string>();
    for (const e of events) {
      if (e.type === "agent.tool_result" || e.type === "agent.mcp_tool_result") {
        const id = (e as unknown as { tool_use_id?: string; mcp_tool_use_id?: string }).tool_use_id ?? (e as unknown as { mcp_tool_use_id?: string }).mcp_tool_use_id;
        if (id) answered.add(id);
      }
    }
    for (const e of events) {
      if (e.type !== "agent.tool_use" && e.type !== "agent.custom_tool_use" && e.type !== "agent.mcp_tool_use") continue;
      if (((e as { session_thread_id?: string }).session_thread_id ?? "sthr_primary") !== threadId) continue;
      const id = (e as unknown as { id?: string }).id;
      if (!id || answered.has(id)) continue;
      closedIds.add(id);
      const thread = (e as { session_thread_id?: string }).session_thread_id;
      emitInterruptedToolResult(broadcastPort, {
        family: toolResultFamilyForUseType(e.type),
        toolUseId: id,
        sessionThreadId: thread,
        deduplicate: false,
      });
      closedCount++;
    }
    for (const id of closedIds) {
      port.unparkCall(threadId, id);
    }
  } catch (err) {
    console.warn("[interrupt] closing open tool calls failed:", err);
  }
  return closedCount;
}

export function sessionDoToolUseExists(
  port: Pick<SessionDoTurnExecutorPort, "projectionIndex">,
  toolUseId: string,
  history: HistoryStore,
): boolean {
  try {
    return history instanceof SqliteHistory && port.projectionIndex
      ? port.projectionIndex.toolUseExists(toolUseId)
      : knownToolCallIds(asWireEvents(history.getEvents())).has(toolUseId);
  } catch { return true; }
}

export function sessionDoLaneLastStatus(
  port: Pick<SessionDoTurnExecutorPort, "projectionIndex">,
  history: HistoryStore,
  threadId: string,
): LaneStatus | null {
  if (history instanceof SqliteHistory && port.projectionIndex) return port.projectionIndex.laneLastStatus(threadId);
  let last: LaneStatus | null = null;
  for (const e of history.getEvents()) {
    if (((e as { session_thread_id?: string }).session_thread_id ?? "sthr_primary") !== threadId) continue;
    if (e.type === "session.status_running") last = "running";
    else if (e.type === "session.status_idle") last = "idle";
  }
  return last;
}

export async function settleSessionDoInterruptedRunnerActions(
  port: Pick<SessionDoTurnExecutorPort, "sql" | "state" | "getPendingToolCalls" | "getAgentConfig" | "broadcastEvent" | "unparkCall">,
  history: HistoryStore,
  threadId: string,
): Promise<number | null> {
  const currentPending = port.getPendingToolCalls(threadId);
  if (currentPending.length === 0) return 0;
  const pendingIds = new Set(currentPending.map((pending) => pending.toolCallId));
  const pendingActions = history.getEvents().filter((event) =>
    "id" in event && typeof event.id === "string" && pendingIds.has(event.id) &&
    ((event as { session_thread_id?: string }).session_thread_id ?? "sthr_primary") === threadId,
  );
  const settledRequests: string[] = [];
  if (pendingActions.length > 0) {
    const threadAgent = threadId === "sthr_primary" ? port.state.agent_id
      : [...port.sql.exec("SELECT agent_id FROM threads WHERE id = ? LIMIT 1", threadId)][0]?.agent_id;
    const agent = typeof threadAgent === "string" ? await port.getAgentConfig(threadAgent) : null;
    if (agent) {
      try {
        const harness = resolveHarness(agent.harness || "default");
        const settled = await harness.interruptPending?.({
          agent,
          session_id: port.state.session_id,
          tenant_id: port.state.tenant_id,
          pendingActions,
        });
        settledRequests.push(...(settled ?? []).filter((id) => pendingActions.some((event) => "id" in event && event.id === id)));
      } catch {
        return null;
      }
    }
  }
  if (settledRequests.length > 0) {
    const broadcastPort = createSessionDoBroadcastPort(port, {
      history,
      threadId,
      includeHooks: false,
    });
    for (const requestId of settledRequests) {
      emitInterruptedToolResult(broadcastPort, {
        family: resolveToolResultFamily(pendingActions, requestId),
        toolUseId: requestId,
        sessionThreadId: threadId,
      });
      port.unparkCall(threadId, requestId);
    }
  }
  return settledRequests.length;
}

export function sessionDoLaneSettleOnlyReason(
  port: Pick<SessionDoTurnExecutorPort, "projectionIndex" | "getPendingToolCalls">,
  history: HistoryStore,
  threadId: string,
): SettleOnlyReason | null {
  if (port.getPendingToolCalls(threadId).some((p) => p.execution !== "worker")) return "requires_action";
  try {
    return history instanceof SqliteHistory && port.projectionIndex
      ? port.projectionIndex.laneSettleOnlyReason(threadId)
      : settleOnlyReason(history.getEvents() as Array<{ type?: string; [key: string]: unknown }>, threadId);
  } catch { return null; }
}

export function acceptSessionDoNoEffectAnswer(
  port: Pick<SessionDoTurnExecutorPort, "processedClock" | "broadcastEvent">,
  event: SessionEvent,
  history: HistoryStore,
): Response {
  const e = event as SessionEvent & { id?: string; processed_at?: string };
  if (!e.id) e.id = `sevt_${generateEventId()}`;
  e.processed_at = port.processedClock.nowIso();
  history.append(e);
  port.broadcastEvent(e);
  return new Response(null, { status: 202 });
}

export function sessionDoToolUseAlreadyAnswered(
  port: Pick<SessionDoTurnExecutorPort, "projectionIndex">,
  toolUseId: string,
  history: HistoryStore,
): boolean {
  try {
    return history instanceof SqliteHistory && port.projectionIndex
      ? port.projectionIndex.toolUseAlreadyAnswered(toolUseId)
      : toolUseIsAnswered(toolUseId, asWireEvents(history.getEvents()));
  } catch { return false; }
}

export function resolvedSessionDoPendingCalls(pending: readonly PendingToolCall[]): ResolvedPendingToolCall[] {
  return pending.map((p) => ({ toolCallId: p.toolCallId, toolName: resolveProxiedToolCall(p.toolName, p.args).toolName }));
}

export async function runSessionDoAcceptedTurn(
  port: SessionDoTurnExecutorPort,
  trigger: SessionEvent | null,
  batch: readonly SessionEvent[],
  history: HistoryStore,
  signal?: AbortSignal,
  fence?: SessionExecutionFence,
): Promise<{ holdQueuedOnLane?: boolean } | void> {
  const plan = await prepareSessionDoAcceptedTurnBatch(port, trigger, batch, history, signal, fence);
  if (plan.kind === "done") return;
  return port.processUserMessage(plan.message, plan.runningAnnounced, signal, fence);
}

export async function prepareSessionDoAcceptedTurnBatch(
  port: SessionDoTurnExecutorPort,
  trigger: SessionEvent | null,
  batch: readonly SessionEvent[],
  history: HistoryStore,
  signal?: AbortSignal,
  fence?: SessionExecutionFence,
): Promise<AcceptedTurnBatchPlan> {
  const answers = planRequiresActionAnswers(asWireEvents(batch), () =>
    historyForRequiresAction(asWireEvents(history.getEvents()), asWireEvents(batch)));
  const answerRemaining = answers.type === "proceed" ? answers.remaining : null;
  const batchBroadcastPort = createSessionDoBroadcastPort(port, {
    history,
    threadId: "sthr_primary",
    executionFence: fence,
  });
  for (const transcript of missingWorkerToolResultTranscripts(
    asWireEvents(batch), asWireEvents(history.getEvents()))) {
    batchBroadcastPort.broadcast(transcript as unknown as SessionEvent);
  }
  const currentPending = port.getPendingToolCalls("sthr_primary");
  const pendingCustomIds = new Set(currentPending.filter((pending) =>
    awaitsCustomToolResult(resolveProxiedToolCall(pending.toolName, pending.args).toolName)).map((pending) => pending.toolCallId));
  const workerBatch = planAcceptedWorkerBatch(asWireEvents(history.getEvents()), asWireEvents(batch),
    pendingCustomIds, currentPending, answerRemaining);
  if (!workerBatch.hasWorkerResult && workerBatch.earlyCustom !== null) {
    for (const transcript of workerBatch.earlyCustom.transcripts) history.append(transcript as unknown as SessionEvent);
    port.reconcilePendingCalls("sthr_primary", workerBatch.earlyCustom.pending);
    return { kind: "done" };
  }
  if (answers.type === "no_effect" && !workerBatch.hasWorkerResult) {
    return { kind: "done" };
  }
  if (workerBatch.worker !== null) {
    const { pending, stopIds, action } = workerBatch.worker;
    port.reconcilePendingCalls("sthr_primary", pending);
    if (stopIds === "waiting") return { kind: "done" };
    if (stopIds !== null) {
      const idleEvent = workerContinuationIdleEvent(stopIds);
      history.append(idleEvent);
      port.broadcastEvent(idleEvent, fence);
      if (action !== null) return { kind: "done" };
    }
  }
  const parkedStill = (answerRemaining?.length ?? 0) > 0;
  const answeredNow = new Set<string>();
  let dispatchedWorkerConfirmation = false;
  let runningAnnounced = !parkedStill && batch.some((event) => event.type === "user.tool_confirmation");
  if (runningAnnounced) {
    const runningEvent: SessionEvent = { type: "session.status_running" };
    history.append(runningEvent);
    port.broadcastEvent(runningEvent, fence);
  }
  for (const event of batch) {
    if (event.type === "user.tool_confirmation") {
      const confirmation = event as UserToolConfirmationEvent;
      if (sessionDoToolUseAlreadyAnswered(port, confirmation.tool_use_id, history)) {
        answeredNow.add(confirmation.tool_use_id);
        continue;
      }
      const outcome = await applySessionDoToolConfirmation(port, confirmation, history, signal, fence);
      if (outcome === "dispatched") {
        dispatchedWorkerConfirmation = true;
      } else {
        answeredNow.add(confirmation.tool_use_id);
      }
    } else if (event.type === "user.custom_tool_result") {
      const customResult = event as UserCustomToolResultEvent;
      answeredNow.add(customResult.custom_tool_use_id);
      if (sessionDoToolUseAlreadyAnswered(port, customResult.custom_tool_use_id, history)) continue;
      history.append(customToolResultTranscript(customResult) as unknown as SessionEvent);
    } else if (event.type === "user.tool_result") {
      const toolResult = event as UserToolResultEvent;
      answeredNow.add(toolResult.tool_use_id);
    }
  }
  if (answeredNow.size > 0) {
    for (const id of answeredNow) port.unparkCall("sthr_primary", id);
    port.ensureProjectionIndex().catchUp();
  }
  if (dispatchedWorkerConfirmation) {
    if (!runningAnnounced && sessionDoLaneLastStatus(port, history, "sthr_primary") !== "running") {
      const runningEvent: SessionEvent = { type: "session.status_running" };
      history.append(runningEvent);
      port.broadcastEvent(runningEvent, fence);
      runningAnnounced = true;
    }
    return { kind: "done" };
  }
  if (parkedStill) {
    const idleEvent: SessionEvent = {
      type: "session.status_idle",
      stop_reason: requiresActionStopReason(answerRemaining!),
    } as SessionEvent;
    history.append(idleEvent);
    port.broadcastEvent(idleEvent, fence);
    return { kind: "done" };
  }
  const message: UserMessageEvent = (trigger?.type === "user.message" ? trigger
    : [...batch].reverse().find((event) => event.type === "user.message")) as UserMessageEvent | undefined
    ?? { type: "user.message", content: [{ type: "text", text: "" }] };
  return { kind: "process_user_message", message, runningAnnounced };
}

/**
 * Runtime controller backed by the ILVM-verified `cf_turn_settlement_v1` core.
 * Every transition runs online fail-fast invariant and CALM monotonicity checks
 * via `observe(..., "FailFast")`.
 */
class CfTurnSettlementController {
  private machine: CfTurnSettlementMachine;
  private holdQueued = false;
  private _terminalError: Error | undefined;
  private _completedIdleEvent: SessionEvent | undefined;

  constructor() {
    this.machine = initialCfTurnSettlementMachine();
    const initialViolation = checkCfTurnSettlementInvariants(this.machine.state);
    if (initialViolation !== null) {
      throw new Error(`${initialViolation.id}: ${initialViolation.description}`);
    }
  }

  private transition(input: CfTurnSettlementInput): CfTurnSettlementStepResult {
    const res = observeCfTurnSettlement(this.machine, input, "FailFast");
    if (!res.ok) {
      throw new Error(`CfTurnSettlement invalid transition ${input.kind}: ${res.code} (${res.message})`);
    }
    this.machine = res.machine;
    return res;
  }

  get phase(): CfTurnSettlementState["phase"] {
    return this.machine.state.phase;
  }

  get disposition(): CfTurnSettlementState["disposition"] {
    return this.machine.state.disposition;
  }

  get isLeaseLost(): boolean {
    return this.machine.state.disposition === "LeaseLost";
  }

  get isParkedWorker(): boolean {
    return this.machine.state.disposition === "ParkedWorker";
  }

  get isTerminalReported(): boolean {
    return this.machine.state.terminal_reported;
  }

  get holdQueuedOnLane(): boolean {
    return this.holdQueued;
  }

  get terminalError(): Error | undefined {
    return this._terminalError;
  }

  get completedIdleEvent(): SessionEvent | undefined {
    return this._completedIdleEvent;
  }

  recordTerminalError(error: Error, options?: { overwrite?: boolean }): Error {
    if (options?.overwrite || this._terminalError === undefined) {
      this._terminalError = error;
    }
    return this._terminalError;
  }

  recordCompletedIdleEvent(event: SessionEvent): void {
    this._completedIdleEvent = event;
  }

  markHoldQueuedOnLane(): void {
    this.holdQueued = true;
  }

  canSyncMemory(): boolean {
    const s = this.machine.state;
    if (s.memory_sync !== "Untouched") return false;
    return (
      s.phase === "Active"
      || (s.phase === "Settling" && (s.disposition === "Completed" || s.disposition === "Failed"))
    );
  }

  recordMemorySynchronized(): void {
    if (this.canSyncMemory()) {
      this.transition({ kind: "StartRecordMemorySynchronized" });
    }
  }

  recordMemoryFailed(): void {
    if (this.canSyncMemory()) {
      this.transition({ kind: "StartRecordMemoryFailed" });
    }
  }

  canReportTerminalFailure(): boolean {
    const s = this.machine.state;
    if (s.terminal_reported) return false;
    return (
      s.phase === "Active"
      || (s.phase === "Settling" && s.disposition !== "Completed" && s.disposition !== "LeaseLost")
    );
  }

  recordTerminalReported(): void {
    if (this.canReportTerminalFailure()) {
      this.transition({ kind: "StartReportTerminalFailure" });
    }
  }

  beginCompleted(): void {
    if (this.machine.state.phase === "Active") {
      this.transition({ kind: "StartBeginCompleted" });
    }
  }

  parkWorker(): void {
    if (this.machine.state.phase === "Active") {
      this.transition({ kind: "StartParkWorker" });
    }
  }

  beginCancelled(): void {
    if (this.machine.state.phase === "Active") {
      this.transition({ kind: "StartBeginCancelled" });
    }
  }

  beginTerminated(): void {
    if (this.machine.state.phase === "Active") {
      this.transition({ kind: "StartBeginTerminated" });
    }
  }

  beginFailed(): void {
    if (this.machine.state.phase === "Active") {
      this.transition({ kind: "StartBeginFailed" });
    } else if (
      this.machine.state.phase === "Settling"
      && this.machine.state.disposition === "Completed"
      && !this.machine.state.idle_emitted
    ) {
      this.transition({ kind: "StartEscalateToFailed" });
    }
  }

  loseLease(): void {
    const s = this.machine.state;
    if (s.phase === "Active" || (s.phase === "Settling" && s.disposition !== "LeaseLost" && !s.idle_emitted)) {
      this.transition({ kind: "StartLoseLease" });
    }
  }

  ensureSettling(aborted: boolean, leaseLostError: boolean): void {
    if (this.machine.state.phase !== "Active") return;
    if (leaseLostError) {
      this.loseLease();
    } else if (aborted) {
      this.beginCancelled();
    } else {
      this.beginFailed();
    }
  }

  async disposeTools(
    dispose: () => Promise<void>,
  ): Promise<{ disposedNow: boolean; error?: unknown }> {
    if (this.machine.state.tools === "Disposed") {
      return { disposedNow: false };
    }
    const start = this.transition({ kind: "StartDisposeTools" });
    if (start.effects.length === 0) {
      return { disposedNow: false };
    }
    let outcome: CfTurnSettlementEffectOutcome = { kind: "DisposeToolsOk" };
    let caughtError: unknown;
    let failed = false;
    try {
      await dispose();
    } catch (error) {
      failed = true;
      caughtError = error;
      outcome = { kind: "Rejected" };
    }
    this.transition({ kind: "Resume", outcome });
    return failed ? { disposedNow: true, error: caughtError } : { disposedNow: true };
  }

  canEmitIdle(): boolean {
    const s = this.machine.state;
    return (
      s.phase === "Settling"
      && (s.disposition === "Completed" || s.disposition === "Failed")
      && s.tools === "Disposed"
      && !s.idle_emitted
    );
  }

  recordIdleEmitted(): void {
    this.transition({ kind: "StartEmitIdle" });
  }

  shouldRunRescueMemorySync(aborted: boolean, isCancellationError: boolean): boolean {
    return this.canSyncMemory() && !aborted && !isCancellationError;
  }

  shouldEmitCatchAllIdle(aborted: boolean, interruptOwnsIdle: boolean): boolean {
    return this.canEmitIdle() && !aborted && !interruptOwnsIdle;
  }

  shouldFinalizeSandbox(aborted: boolean, hasTerminalError: boolean, hasPortsSandbox: boolean): boolean {
    const s = this.machine.state;
    return (
      s.disposition === "Completed"
      && s.memory_sync !== "Failed"
      && !hasTerminalError
      && !aborted
      && hasPortsSandbox
    );
  }

  finishSettlement(): void {
    if (this.machine.state.phase === "Settling" && this.machine.state.tools === "Disposed") {
      this.transition({ kind: "StartFinishSettlement" });
    }
  }
}

export async function processSessionDoUserMessage(
  port: SessionDoTurnExecutorPort,
  userMessage: UserMessageEvent,
  runningAnnounced: boolean = false,
  parentSignal?: AbortSignal,
  executionFence?: SessionExecutionFence,
): Promise<{ holdQueuedOnLane?: boolean } | void> {
  const turnThreadId =
    (userMessage as unknown as { session_thread_id?: string })
      .session_thread_id ?? "sthr_primary";

  const agentId = port.state.agent_id;
  if (!agentId) return;
  const activeFence = executionFence ?? port.executionFences.get(turnThreadId);

  const agent = await port.getThreadAgentConfig(turnThreadId);
  if (!agent) {
    const history = port.guardHistoryForExecution(
      port.openHistory(),
      activeFence,
    );
    const errorEvent: SessionEvent = { type: "session.error", error: "Agent not found" };
    history.append(errorEvent);
    port.broadcastEvent(errorEvent);
    return;
  }

  const history = port.guardHistoryForExecution(
    port.openHistory(),
    activeFence,
  );

  const settlement = new CfTurnSettlementController();
  const rawSandbox = await port.getOrCreateSandbox();
  const isNoEnvSandbox = isNoEnvironmentSandbox(rawSandbox);
  let sandbox = port.bindSandboxToExecution(
    rawSandbox,
    parentSignal,
    activeFence,
    turnThreadId,
  );

  void port.warmUpSandbox().catch(() => { /* surfaces via tool exec */ });

  const envId = port.state.environment_id;
  let environmentConfig: { networking?: { type: string; allowed_hosts?: string[]; allow_mcp_servers?: boolean; allow_package_managers?: boolean } } | undefined;
  if (envId) {
    const envCfg = await port.getEnvConfig(envId);
    if (envCfg) {
      environmentConfig = envCfg.config;
    }
  }

  try {
    await port.warmUpSandbox();
  } catch (err) {
    if (!parentSignal?.aborted && !(err instanceof SessionExecutionLostError) && !isTurnCancellationError(err) &&
        !hasOpenExecutionCall(history.getEvents(), turnThreadId)) {
      const errorEvent: SessionEvent = { type: "session.error", error: port.describeError(err) };
      const idleEvent: SessionEvent = { type: "session.status_idle", stop_reason: { type: "retries_exhausted" } };
      history.append(errorEvent); port.broadcastEvent(errorEvent, activeFence);
      history.append(idleEvent); port.broadcastEvent(idleEvent, activeFence);
      if (err instanceof Error) port.reportedTurnErrors.add(err);
    }
    throw err;
  }

  // Resolve harness via registry — SessionDO never imports a concrete harness
  let harness: HarnessInterface;
  let resolvedHarnessName = agent.harness || "default";
  try {
    harness = await port.primaryHarness.resolve(
      `${agent.id}:${agent.version}:${resolvedHarnessName}`,
      resolvedHarnessName,
    );
  } catch (err) {
    logWarn(
      { op: "session_do.harness_resolve", session_id: port.state.session_id, agent_id: agent.id, requested: agent.harness, err },
      "agent harness unknown; falling back to default",
    );
    resolvedHarnessName = "default";
    harness = await port.primaryHarness.resolve(
      `${agent.id}:${agent.version}:${resolvedHarnessName}`,
      resolvedHarnessName,
    );
  }

  port.interruptIdleOwned.delete(turnThreadId);
  const abortController = new AbortController();
  let resolveTurnSettled!: () => void;
  port.turnSettled.set(abortController, new Promise<void>((resolve) => { resolveTurnSettled = resolve; }));
  port.threadAbortControllers.set(turnThreadId, abortController);
  const unlinkParentAbort = linkAbort(parentSignal, abortController);
  const effectiveAbortSignal = abortController.signal;
  sandbox = port.bindSandboxToExecution(
    sandbox,
    effectiveAbortSignal,
    activeFence,
    turnThreadId,
  );

  const effectiveHandle = port.agentModelHandle(agent);
  const creds = await port.resolveModelCardCredentials(effectiveHandle);
  const piRuntime = createPiModelRuntime({
    model: creds.model,
    apiKey: creds.apiKey,
    provider: creds.provider,
    baseURL: creds.baseURL,
    customHeaders: creds.customHeaders,
    piConfig: creds.piConfig,
    providerOptions:
      typeof agent.model !== "string" &&
      agent.model.provider_options?.pi &&
      typeof agent.model.provider_options.pi === "object" &&
      !Array.isArray(agent.model.provider_options.pi)
        ? agent.model.provider_options.pi as Record<string, unknown>
        : undefined,
    thinkingLevel: typeof agent.model === "string" ? undefined : agent.model.effort,
    speed: typeof agent.model === "string" ? undefined : agent.model.speed,
  });
  const model = toAiSdkLanguageModel(piRuntime);

  const auxResolved = await port.resolveAuxModel(agent);
  const dispatcherSandbox = resolvedHarnessName === "acp-sandbox" || port.portsSandbox === null
    ? sandbox
    : createDispatcherForbiddenSandbox(await workspaceRootOf(sandbox));
  const allTools = await buildTools(agent, dispatcherSandbox, {
    ...delegationCredentials(creds),
    TAVILY_API_KEY: port.env.TAVILY_API_KEY,
    toMarkdown: cfWorkersAiToMarkdown(port.env.AI),
    environmentConfig,
    mcpBinding: port.env.MAIN_MCP,
    tenantId: port.state.tenant_id,
    sessionId: port.state.session_id,
    codeMode: port.codemodeRuntime(),
    browser: port.getBrowserHarness() ?? undefined,
    auxModel: auxResolved?.model,
    auxModelInfo: auxResolved?.modelInfo,
    auxProviderOptions: auxResolved?.providerOptions,
    ...mainModelToolOptions(model, effectiveHandle, typeof agent.model !== "string" ? agent.model.provider_options : undefined),
    broadcastEvent: (event) => port.persistAndBroadcastEvent(event, turnThreadId, activeFence),
    scheduleWakeup: (a) => port.scheduleWakeup(a),
    cancelWakeup: (id) => port.cancelWakeup(id),
    listWakeups: () => port.listWakeups(),
    delegateToAgent: async (agentId: string, message: string) =>
      port.runSubAgent(agentId, message, history, sandbox, turnThreadId, effectiveAbortSignal),
    watchBackgroundTask: (taskId: string, pid: string, outputFile: string, proc: ProcessHandle | null) => {
      port.watchBackgroundTask(taskId, pid, outputFile, proc, sandbox);
    },
  });

  const memoryStoreIds = port.mountedMemoryFacts.map((fact) => fact.storeId);
  const {
    rawSystemPrompt,
    platformReminders,
    skillMounts,
    resourceFacts,
    systemPrompt,
    acpSessionStartCwd,
  } = await prepareSessionTurnPromptContext({
    agent,
    sandbox,
    tenantId: port.state.tenant_id,
    sessionId: port.state.session_id,
    mountedMemoryFacts: port.mountedMemoryFacts,
    mountedSessionResources: port.mountedSessionResources,
    configKv: port.env.CONFIG_KV,
    filesBucket: port.env.FILES_BUCKET,
    mainMcp: port.env.MAIN_MCP,
  });

  const isDoLeaseLost = (err?: unknown): boolean =>
    err instanceof SessionExecutionLostError || (err instanceof Error && err.name === "ExecutionFenceLostError");

  const failureEvents: TurnFailureEventsPort = {
    sessionError: (message, retry_status) => {
      if (settlement.isLeaseLost) return;
      if (retry_status !== "retrying" && settlement.isTerminalReported) return;
      const event = {
        type: "session.error",
        error: { type: "unknown_error", message, retry_status },
      } as SessionEvent;
      try {
        history.append(event);
      } catch (err) {
        if (isDoLeaseLost(err)) settlement.loseLease();
        throw err;
      }
      if (retry_status !== "retrying") settlement.recordTerminalReported();
      port.broadcastEvent(event, activeFence);
    },
    rescheduled: (reason) => {
      if (settlement.isLeaseLost) return;
      const event: SessionEvent = { type: "session.status_rescheduled", reason };
      try {
        history.append(event);
      } catch (err) {
        if (isDoLeaseLost(err)) settlement.loseLease();
        throw err;
      }
      port.broadcastEvent(event, activeFence);
    },
  };
  let ctx!: HarnessContext;

  const disposeToolsForSettlement = async (
    fallbackIdle: SessionEvent | null,
    options?: { rethrowLeaseLoss?: boolean },
  ): Promise<SessionEvent | null> => {
    let nextIdle = fallbackIdle;
    if (settlement.phase === "Active") {
      settlement.ensureSettling(abortController.signal.aborted, isDoLeaseLost(settlement.terminalError));
    }
    const disposal = await settlement.disposeTools(() => disposeTools(allTools));
    if (disposal.disposedNow && disposal.error !== undefined) {
      const error = disposal.error;
      if (isDoLeaseLost(error)) {
        settlement.loseLease();
        if (options?.rethrowLeaseLoss) throw error;
        return null;
      }
      if (!settlement.isLeaseLost) {
        const disposalError = error instanceof Error ? error : new Error(String(error));
        if (settlement.disposition === "Completed") {
          settlement.beginFailed();
        }
        try {
          reportTurnFailure({ type: "exhausted" }, port.describeError(error), failureEvents);
        } catch (reportErr) {
          if (isDoLeaseLost(reportErr)) {
            settlement.loseLease();
            if (options?.rethrowLeaseLoss) throw reportErr;
            return null;
          }
          if (options?.rethrowLeaseLoss) throw reportErr;
          console.warn("[processUserMessage] tool disposal failure report failed:", reportErr);
        }
        settlement.recordTerminalError(disposalError);
        if (fallbackIdle !== null) {
          nextIdle = { type: "session.status_idle", stop_reason: { type: "retries_exhausted" } };
        }
      }
    }
    if (nextIdle !== null) settlement.recordCompletedIdleEvent(nextIdle);
    return nextIdle;
  };

  const syncMemoryBeforeIdle = async (): Promise<void> => {
    if (!settlement.canSyncMemory()) return;
    try {
      await port.synchronizeManagedMemoryStores(activeFence);
    } catch (error) {
      if (isDoLeaseLost(error)) {
        settlement.loseLease();
        throw error;
      }
      settlement.recordMemoryFailed();
      const warning: SessionEvent = {
        type: "session.warning",
        source: "sandbox.persistence",
        message: `Managed Memory publication failed; source runtime retained: ${port.describeError(error)}`,
      };
      try {
        history.append(warning);
        port.broadcastEvent(warning, activeFence);
      } catch (appendErr) {
        if (isDoLeaseLost(appendErr)) {
          settlement.loseLease();
        }
        throw appendErr;
      }
      return;
    }
    settlement.recordMemorySynchronized();
  };

  const syncPendingCalls = (): void => {
    ctx.runtime.pendingConfirmations = syncPendingToolCallsFromHistory({
      historyEvents: history.getEvents(),
      pendingConfirmations: ctx.runtime.pendingConfirmations ?? [],
      pendingDispatches: ctx.runtime.pendingDispatches ?? [],
      currentPending: port.getPendingToolCalls(turnThreadId),
      setPending: (nextPending) => { port.reconcilePendingCalls(turnThreadId, nextPending); },
    });
  };

  const computeParkedCalls = () => {
    const pendingConfirmations = ctx.runtime.pendingConfirmations || [];
    const pendingDispatches = new Set(ctx.runtime.pendingDispatches || []);
    const clientPendingConfirmations = pendingConfirmations.filter((id) => !pendingDispatches.has(id));
    const storedPendingCalls = resolvedSessionDoPendingCalls(port.getPendingToolCalls(turnThreadId));
    const parkedOnClient = storedPendingCalls.some((p) => awaitsCustomToolResult(p.toolName)) || clientPendingConfirmations.length > 0;
    return { clientPendingConfirmations, parkedOnClient };
  };

  const buildStopIdleEvent = (opts: {
    parkedOnClient: boolean;
    budgetReached: boolean;
    clientPendingConfirmations: string[];
  }): SessionEvent => {
    let stopReason: SessionStatusEvent["stop_reason"] = { type: "end_turn" };
    const budget = ctx.budget;
    finishTurn({ parkedOnClient: opts.parkedOnClient, budgetReached: opts.budgetReached }, {
      requiresAction: () => { stopReason = requiresActionStopReason(opts.clientPendingConfirmations); },
      budgetReached: () => {
        const [threadIdle, usageEvent] = budgetReachedStopEvents({
          agentName: agent.name,
          sessionThreadId: turnThreadId,
          usage: sessionUsageSnapshot(sumModelSpanUsage(history.getEvents()), budget!),
          budget: budget!.maxListCost,
        });
        for (const applicationEvent of [threadIdle, usageEvent]) {
          const event = encodeRuntimeHistoryEvent(applicationEvent as never) as unknown as SessionEvent;
          try {
            history.append(event);
          } catch (err) {
            if (isDoLeaseLost(err)) settlement.loseLease();
            throw err;
          }
          port.broadcastEvent(event, activeFence);
        }
        stopReason = { type: "budget_reached" } as unknown as typeof stopReason;
      },
      endTurn: () => { stopReason = { type: "end_turn" as const }; },
    });
    return { type: "session.status_idle", stop_reason: stopReason };
  };

  const emitSettledIdle = async (defaultIdle: SessionEvent | null): Promise<void> => {
    const finalIdle = await disposeToolsForSettlement(defaultIdle, { rethrowLeaseLoss: true });
    if (finalIdle && settlement.canEmitIdle() && !abortController.signal.aborted) {
      try {
        history.append(finalIdle);
      } catch (err) {
        if (isDoLeaseLost(err)) {
          settlement.loseLease();
        }
        throw err;
      }
      settlement.recordIdleEmitted();
      port.broadcastEvent(finalIdle, activeFence);
      if (port.threadAbortControllers.get(turnThreadId) === abortController) {
        port.threadAbortControllers.delete(turnThreadId);
      }
    }
  };

  const isAttemptsFailure = (err: unknown): err is { type: "cancelled" | "exhausted" | "terminal"; error: Error } =>
    typeof err === "object" && err !== null && "error" in err && "type" in err
    && (err.type === "cancelled" || err.type === "exhausted" || err.type === "terminal");

  const runHarness = async (msgForTurn: UserMessageEvent = ctx.userMessage): Promise<void> => {
    const attempts = await runTurnAttempts({
      run: () => harness.run({ ...ctx, userMessage: msgForTurn }),
      agentEventCount: () => (history instanceof SqliteHistory && port.projectionIndex
        ? port.projectionIndex.agentEventCount() : countAgentEvents(history.getEvents())),
      isCancelled: (error) => isTurnCancellationError(error) || abortController.signal.aborted,
      classify: classifyTurnFailure,
      retry: TURN_RETRY,
      signal: effectiveAbortSignal,
      events: failureEvents,
      describe: (error) => port.describeError(error),
    });
    if (attempts.type !== "completed") {
      if (attempts.type !== "cancelled") port.reportedTurnErrors.add(attempts.error);
      throw attempts;
    }
  };

  const initialActiveOutcome = port.getActiveOutcome(turnThreadId);
  try {
    const turnResult = await runSessionTurn({
      fenceGeneration: Math.max(1, activeFence?.generation ?? 1),
      signal: effectiveAbortSignal,
      isLeaseLost: isDoLeaseLost,
      outcome: {
        active: initialActiveOutcome !== null,
        initialIteration: initialActiveOutcome?.iteration ?? 0,
        maxIterations: clampOutcomeMaxIterations(initialActiveOutcome?.outcome.max_iterations),
      },
      runPreflight: async () => {
        ctx = {
          agent,
          budget: await port.resolveBudgetGate(effectiveHandle),
          userMessage,
          session_id: port.state.session_id,
          tenant_id: port.state.tenant_id,
          ...(acpSessionStartCwd ? { acpSessionStartCwd } : {}),
          tools: allTools,
          model,
          pi: piRuntime,
          systemPrompt,
          rawSystemPrompt,
          platformReminders,
          resourceFacts,
          ...(skillMounts.length > 0 ? { skillMounts } : {}),
          fileFetcher: port.buildFileFetcher(port.state.tenant_id),
          env: {
            ...delegationCredentials(creds),
            ANTHROPIC_MODEL: port.env.ANTHROPIC_MODEL,
            TAVILY_API_KEY: port.env.TAVILY_API_KEY,
            memoryStoreIds,
            environmentConfig,
            ...(resolvedHarnessName === "acp-sandbox" && activeFence
              ? await acpSandboxExecutionEnv(port.env, activeFence, resolvedHarnessName) : {}),
            ...(port.env.LLM_LOGS_DISABLED === "1" ? {} : {
              llmLog: { tenant_id: port.state.tenant_id, session_id: port.state.session_id, objectStore: port.env.FILES_BUCKET ?? null },
            }),
            delegateToAgent: async (agentId: string, message: string) =>
              port.runSubAgent(agentId, message, history, sandbox, turnThreadId, effectiveAbortSignal),
            watchBackgroundTask: (taskId: string, pid: string, outputFile: string, proc: ProcessHandle | null) => {
              port.watchBackgroundTask(taskId, pid, outputFile, proc, sandbox);
            },
          },
          runtime: {
            sessionThreadId: turnThreadId,
            history,
            sandbox: dispatcherSandbox,
            ...(agentAdvertisesSteering(agent) ? { takeSteeringInputs: () => port.takeSteeringInputs(turnThreadId) } : {}),
            broadcast: createSessionDoBroadcastPort(port, {
              history,
              threadId: turnThreadId,
              executionFence: activeFence,
              includeHooks: true,
              includeUsage: true,
            }).broadcast,
            ...port.buildStreamRuntimeMethods(turnThreadId, activeFence),
            reportUsage: async (input_tokens: number, output_tokens: number) => {
              port.publishSessionUsage(
                reportSessionUsage(port.usageMeter, turnThreadId, { input_tokens, output_tokens }, port.activeBudgetGate),
                history, activeFence,
              );
            },
            toolDispatcher: port.toolDispatcher(turnThreadId),
            pendingConfirmations: [],
            pendingDispatches: [],
            consumePendingConfirmation: (requestId) => {
              if (activeFence !== undefined && !port.isExecutionFenceCurrent(activeFence)) {
                const error = new Error("session execution fence is no longer valid");
                error.name = "ExecutionFenceLostError";
                throw error;
              }
              port.unparkCall(turnThreadId, requestId);
            },
            abortSignal: effectiveAbortSignal,
            keepAliveWhile: <T>(fn: () => Promise<T>) => fn(),
          },
        };

        if (!port.state.session_init_done && harness.onSessionInit) {
          try { await harness.onSessionInit(ctx, ctx.runtime); } catch (err) {
            console.warn(`[onSessionInit] failed: ${(err as Error).message}`);
          }
          port.setState({ ...port.state, session_init_done: true });
        }

        if ((userMessage as { id?: string }).id === undefined) {
          let lastUserType: string | undefined;
          for (const e of history.getEvents()) {
            if (((e as { session_thread_id?: string }).session_thread_id ?? "sthr_primary") !== turnThreadId) continue;
            if (e.type === "user.interrupt" || e.type === "user.message" || e.type === "user.tool_confirmation"
              || e.type === "user.custom_tool_result" || e.type === "user.tool_result") lastUserType = e.type;
          }
          if (lastUserType === "user.interrupt") {
            port.interruptIdleOwned.add(turnThreadId);
            abortController.abort();
            return { outcome: "interrupted" };
          }
        }

        await port.armLeaseWake("model_request");
        if (!runningAnnounced && sessionDoLaneLastStatus(port, history, turnThreadId) !== "running") {
          const runningEvent: SessionEvent = { type: "session.status_running" };
          history.append(runningEvent);
          port.broadcastEvent(runningEvent, activeFence);
        }
        return { outcome: "ready" };
      },
      callModel: async () => {
        try { await runHarness(); } catch (err) {
          if (isDoLeaseLost(err)) throw err;
          if (isAttemptsFailure(err)) {
            if (err.type === "cancelled" || isTurnCancellationError(err.error) || abortController.signal.aborted) {
              return { outcome: "cancelled", error: err.error };
            }
            if (err.type === "terminal") {
              return { outcome: "session_terminal", error: err.error, terminalReason: classifyTerminalReason(err.error) };
            }
            return { outcome: "fatal_error", error: err.error, alreadyReported: true };
          }
          const errObj = err instanceof Error ? err : new Error(String(err));
          if (isTurnCancellationError(err) || abortController.signal.aborted) return { outcome: "cancelled", error: errObj };
          return { outcome: "fatal_error", error: errObj, alreadyReported: settlement.isTerminalReported };
        }
        syncPendingCalls();
        const { clientPendingConfirmations, parkedOnClient } = computeParkedCalls();
        const workerCount = ctx.runtime.pendingDispatches?.length ?? 0;
        if (workerCount > 0) {
          settlement.parkWorker();
          return { outcome: "tool_calls", workerCallCount: workerCount, clientCallCount: clientPendingConfirmations.length };
        }
        if (parkedOnClient) return { outcome: "client_action", clientCallCount: Math.max(1, clientPendingConfirmations.length) };
        if (ctx.budget?.reached === true) return { outcome: "end_turn", budgetExhausted: true };
        return { outcome: "end_turn" };
      },
      evaluateOutcome: async () => {
        const resolvedOutcome = port.getActiveOutcome(turnThreadId);
        if (!resolvedOutcome || settlement.isParkedWorker) return { result: "satisfied" };
        let revisionFailure: unknown;
        try {
          const outcomeReport = await runOutcomeSupervisor({
            outcome: resolvedOutcome.outcome,
            initialIteration: resolvedOutcome.iteration,
            tenantId: port.state.tenant_id,
            filesBucket: port.env.FILES_BUCKET ?? null,
            abortSignal: effectiveAbortSignal,
            judgeModelId: typeof agent.model === "string" ? agent.model : agent.model?.id,
            getEvents: () => history.getEvents(),
            appendAndBroadcast: (event) => { history.append(event); port.broadcastEvent(event, activeFence); },
            persistState: (delta) => {
              if (delta.outcome === null) {
                port.dismissActiveOutcome(turnThreadId);
              } else if (delta.outcome?.rubric_content !== undefined) {
                port.cacheOutcomeRubricContent(delta.outcome.outcome_id, delta.outcome.rubric_content);
              }
            },
            readEvaluations: () => port.getOutcomeEvaluations(turnThreadId),
            makeVerifierContext: buildCfOutcomeVerifierContext(port.state.session_id, sandbox),
            makeModelStep: buildCfOutcomeModelStep(ctx.model),
            makeJudgeFn: buildCfOutcomeJudgeFn(ctx.model),
            sandbox: isNoEnvSandbox ? null : sandbox,
            ...(activeFence !== undefined
              ? { isParentAuthorityCurrent: () => port.isExecutionFenceCurrent(activeFence) }
              : {}),
            ...(ctx.budget
              ? { onStepUsage: (usage) => { completeModelEgress(ctx.budget!, usage); } }
              : {}),
            runHarnessTurn: async (msg) => {
              try { await runHarness(msg); } catch (err) {
                revisionFailure = err;
                throw isAttemptsFailure(err) ? err.error : err;
              }
              if ((ctx.runtime.pendingDispatches?.length ?? 0) > 0) return "parked";
            },
          });
          if (outcomeReport.parked) {
            settlement.parkWorker();
            syncPendingCalls();
            return { result: "parked_worker", parkedWorkerCount: Math.max(1, ctx.runtime.pendingDispatches?.length ?? 1), clientActionCount: 0 };
          }
          if (outcomeReport.terminal?.result === "interrupted") return { result: "interrupted" };
          if (outcomeReport.terminal?.result === "failed") return { result: "failed" };
          return { result: "satisfied" };
        } catch (err) {
          const captured = revisionFailure ?? err;
          if (captured instanceof OutcomeAuthorityLostError || err instanceof OutcomeAuthorityLostError) {
            throw new SessionExecutionLostError("process_exited");
          }
          if (isDoLeaseLost(captured) || isDoLeaseLost(err)) throw isDoLeaseLost(captured) ? captured : err;
          throw isAttemptsFailure(captured) ? captured.error : captured;
        }
      },
      persistEvents: async (_effect, pCtx) => {
        if (pCtx.isTurnEndingPersist && (pCtx.disposition === "end_turn" || pCtx.disposition === "requires_action" || pCtx.disposition === "budget_reached")) {
          abortController.signal.throwIfAborted();
          await syncMemoryBeforeIdle();
          abortController.signal.throwIfAborted();
        }
      },
      onAwaitingTools: async () => { settlement.parkWorker(); },
      onAwaitingClient: async () => {
        settlement.beginCompleted();
        syncPendingCalls();
        const { clientPendingConfirmations } = computeParkedCalls();
        await emitSettledIdle(buildStopIdleEvent({ parkedOnClient: true, budgetReached: false, clientPendingConfirmations }));
      },
      onTerminated: async (tCtx) => {
        settlement.beginTerminated();
        port.terminate(tCtx.terminalReason);
      },
      settleClaim: async (_effect, sCtx) => {
        if (sCtx.disposition === "cancelled") {
          if (sCtx.error) settlement.recordTerminalError(sCtx.error, { overwrite: true });
          settlement.beginCancelled();
          return;
        }
        if (sCtx.disposition === "retries_exhausted") {
          settlement.beginFailed();
          const failedError = settlement.recordTerminalError(sCtx.error ?? new Error("Turn execution failed"));
          if (!sCtx.errorAlreadyReported && !settlement.isTerminalReported) {
            reportTurnFailure({ type: "exhausted" }, sessionErrorMessage(failedError, "turn.execution"), failureEvents);
          }
          if (!settlement.isParkedWorker && !abortController.signal.aborted && !isTurnCancellationError(failedError)) {
            await syncMemoryBeforeIdle();
          }
          settlement.markHoldQueuedOnLane();
          await emitSettledIdle({ type: "session.status_idle", stop_reason: { type: "retries_exhausted" } });
          return;
        }
        settlement.beginCompleted();
        syncPendingCalls();
        const { clientPendingConfirmations, parkedOnClient } = computeParkedCalls();
        await emitSettledIdle(buildStopIdleEvent({
          parkedOnClient,
          budgetReached: ctx?.budget?.reached === true || sCtx.disposition === "budget_reached",
          clientPendingConfirmations,
        }));
      },
    });

    if (turnResult.disposition === "lease_lost") {
      settlement.loseLease();
      throw turnResult.error ?? new SessionExecutionLostError("process_exited");
    }
    if (turnResult.disposition === "cancelled") {
      settlement.beginCancelled();
      if (turnResult.error) { settlement.recordTerminalError(turnResult.error, { overwrite: true }); throw turnResult.error; }
      return;
    }
    if (turnResult.disposition === "terminated") {
      settlement.beginTerminated();
      return;
    }
    if (turnResult.disposition === "retries_exhausted") {
      settlement.beginFailed();
    }
  } finally {
    settlement.ensureSettling(abortController.signal.aborted, isDoLeaseLost(settlement.terminalError));
    await disposeToolsForSettlement(settlement.completedIdleEvent ?? { type: "session.status_idle", stop_reason: { type: "end_turn" } });
    if (settlement.shouldRunRescueMemorySync(abortController.signal.aborted, isTurnCancellationError(settlement.terminalError))) {
      try {
        await port.synchronizeManagedMemoryStores(activeFence);
        settlement.recordMemorySynchronized();
      } catch (error) {
        if (isDoLeaseLost(error)) {
          settlement.loseLease();
        } else {
          settlement.recordMemoryFailed();
          const warning: SessionEvent = {
            type: "session.warning",
            source: "sandbox.persistence",
            message: `Managed Memory publication failed; source runtime retained: ${port.describeError(error)}`,
          };
          try {
            history.append(warning);
            port.broadcastEvent(warning, activeFence);
          } catch (appendErr) {
            if (isDoLeaseLost(appendErr)) {
              settlement.loseLease();
            }
          }
          logWarn({
            op: "session_do.memory_sync.rescue",
            session_id: port.state.session_id,
            error: error instanceof Error ? error.message : String(error),
          }, "writable Managed Memory rescue sync failed");
        }
      }
    }
    if (settlement.terminalError && settlement.isTerminalReported) port.reportedTurnErrors.add(settlement.terminalError);
    const interruptOwnsIdle = abortController.signal.aborted && port.interruptIdleOwned.delete(turnThreadId);
    if (interruptOwnsIdle) closeSessionDoToolUsesAfterInterrupt(port, history, activeFence, turnThreadId);
    if (settlement.shouldEmitCatchAllIdle(abortController.signal.aborted, interruptOwnsIdle)) {
      try {
        const idleEvent: SessionEvent = settlement.completedIdleEvent ?? { type: "session.status_idle", stop_reason: { type: "end_turn" } };
        history.append(idleEvent);
        settlement.recordIdleEmitted();
        port.broadcastEvent(idleEvent, activeFence);
      } catch (err) {
        if (isDoLeaseLost(err)) {
          settlement.loseLease();
        } else {
          console.warn(`[processUserMessage] catch-all idle emit failed:`, err);
        }
      }
    }
    if (settlement.shouldFinalizeSandbox(abortController.signal.aborted, settlement.terminalError !== undefined, port.portsSandbox !== null)) {
      await port.managedProjectionChain;
      try { await port.portsSandbox!.endExecution(); } catch (error) {
        if (!isDoLeaseLost(error)) {
          const warning: SessionEvent = {
            type: "session.warning",
            source: "sandbox.persistence",
            message: `Sandbox persistence failed; source runtime retained: ${port.describeError(error)}`,
          };
          try {
            history.append(warning);
            port.broadcastEvent(warning, activeFence);
          } catch {
            // Fence lost while emitting post-idle warning; ignore.
          }
          logWarn({
            op: "session_do.sandbox_finalization_failed",
            session_id: port.state.session_id,
            error: port.describeError(error),
          }, "Post-idle sandbox finalization failed; source runtime retained");
        }
      }
    }
    settlement.finishSettlement();
    if (port.threadAbortControllers.get(turnThreadId) === abortController) port.threadAbortControllers.delete(turnThreadId);
    port.turnSettled.delete(abortController);
    resolveTurnSettled();
    unlinkParentAbort();
  }
  if (settlement.terminalError) throw Object.assign(settlement.terminalError, { holdQueuedOnLane: true });
  return settlement.holdQueuedOnLane ? { holdQueuedOnLane: true } : undefined;
}
