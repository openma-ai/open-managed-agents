/**
 * Cloudflare `SessionDO` <-> Stateless `HOST_BRAIN_QUEUE` Bridge (ADR 0019).
 *
 * Isolates all queue-offloaded Brain Worker RPC endpoints (`/prepare`, `/deltas`,
 * `/host-tool`, `/steer`, `/commit`), lease/fencing helpers, and shared prompt/
 * pending-call synchronization helpers so `SessionDO` stays thin under the
 * 7,647-line ratchet.
 */

import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import {
  agentUsesAssemblySkillMount,
  composeSystemPrompt,
  getSkillFiles,
  mountSkillFiles,
  resolveAppendablePrompts,
  resolveCustomSkillMounts,
  resolveCustomSkills,
  resolveHarness,
  resolveProxiedToolCall,
  resolveRepositoryLocalPath,
  resolveRuntimeSkillFiles,
  resolveSkills,
  resolveSkillAssemblyConfig,
  resolveSubagentSkillReminders,
  skillMountsShouldFetchBodies,
  type HarnessContext,
  type HarnessInterface,
  type HistoryStore,
  type SandboxExecutor,
  type SkillMountDescriptor,
} from "@open-managed-agents/agent-harness";
import type { BudgetAmount, SessionBudgetGate } from "@open-managed-agents/domain/sessions";
import type { QueueInputRow, StreamRepo } from "@open-managed-agents/event-log";
import { encodeRuntimeHistoryEvent, encodeRuntimeSessionEvent } from "@open-managed-agents/managed-agents-adapters-runtime";
import {
  budgetReachedStopEvents,
  reportModelSpanUsage,
  reportSessionUsage,
  sessionUsageSnapshot,
  sumModelSpanUsage,
  type SessionUsageMeter,
  type SessionUsageReport,
} from "@open-managed-agents/managed-agents-application";
import type { SessionMemoryResourceFact } from "@open-managed-agents/runtime-resource-contract";
import {
  acpSessionMcpReceiptsFact,
  classifyTurnInput,
  executionContinuationEvents,
  finishTurn,
  isTurnCancellationError,
  reportTurnFailure,
  sessionErrorMessage,
  sessionExecutionLeaseTtlMs,
  sessionTurnResourceGuidance,
  type ExecutionLeaseRecord,
  type LaneStatus,
  type TurnFailureEventsPort,
} from "@open-managed-agents/session-runtime";
import type {
  SessionExecution,
  SessionExecutionFence,
} from "@open-managed-agents/session-runtime-contract/coordination";
import { PRIMARY_SESSION_THREAD_ID } from "@open-managed-agents/session-runtime-contract/projection";
import {
  asWireEvents,
  awaitsCustomToolResult,
  requiresActionStopReason,
  toolResultIds,
} from "@open-managed-agents/session-runtime-contract/requires-action";
import type { TransientDeltaFrame } from "@open-managed-agents/session-runtime-contract/runtime-kernel";
import { pendingCallFromEvent } from "@open-managed-agents/session-runtime-contract/worker-continuation";
import type { SqlSessionExecutionStore } from "@open-managed-agents/session-runtime-sql/coordination";
import { workspaceRootOf, type SessionResourceFacts } from "@open-managed-agents/sandbox";
import {
  logWarn,
  type Env,
  type HostBrainQueueMessage,
  type SessionEvent,
  type UserMessageEvent,
} from "@open-managed-agents/shared";
import type { ActiveOutcomeState, OutcomeEvaluationRecord } from "./outcome-supervisor";
import { hasOpenExecutionCall } from "./turn-preflight";
import { cfSkillResourceFacts } from "./session-resource-guidance";
import {
  replayTransientDeltaFrames,
  type TransientDeltaStreamSink,
} from "./session-do-control-plane";
import type { ToolDispatchWakeup, ToolDispatchWakeupArgs } from "./tool-dispatch-worker";

export const BRAIN_INTERNAL_PREFIX = "/__internal/brain/";
export const BRAIN_PREPARE_PATH = "/__internal/brain/prepare";
export const BRAIN_DELTAS_PATH = "/__internal/brain/deltas";
export const BRAIN_HOST_TOOL_PATH = "/__internal/brain/host-tool";
export const BRAIN_STEER_PATH = "/__internal/brain/steer";
export const BRAIN_COMMIT_PATH = "/__internal/brain/commit";

export interface SessionPendingToolCall {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  execution?: "worker" | "client";
}

export interface RemoteBrainLease {
  turnId: string;
  fence: SessionExecutionFence;
}

export interface SessionTurnPromptContext {
  rawSystemPrompt: string;
  platformReminders: Array<{ source: string; text: string }>;
  skillMounts: SkillMountDescriptor[];
  resourceFacts: SessionResourceFacts;
  systemPrompt: string;
  acpSessionStartCwd?: string;
}

export type AcceptedTurnBatchPlan =
  | { kind: "done" }
  | { kind: "process_user_message"; message: UserMessageEvent; runningAnnounced: boolean };

export interface BrainStepPrepareRequest {
  threadId: string;
  turnId: string;
  execution: SessionExecution;
  fence: SessionExecutionFence;
}

export type BrainStepPrepareResponse =
  | { action: "done"; holdQueuedOnLane: boolean; continuationsOnly: boolean }
  | { action: "fallback_local" }
  | { action: "fence_lost" }
  | {
      action: "run_llm";
      workspaceId: string;
      sessionId: string;
      threadId: string;
      sandboxId: string;
      agent: AgentConfig;
      hasEnvironment: boolean;
      environmentConfig?: { networking?: { type: string; allowed_hosts?: string[]; allow_mcp_servers?: boolean; allow_package_managers?: boolean } };
      workspaceRoot: string | null;
      userMessage: UserMessageEvent;
      events: SessionEvent[];
      rawSystemPrompt: string;
      systemPrompt: string;
      platformReminders: Array<{ source: string; text: string }>;
      resourceFacts: SessionResourceFacts;
      skillMounts: SkillMountDescriptor[];
      memoryStoreIds: string[];
      listCostPico: string | null;
      outcome: ActiveOutcomeState | null;
      outcomeIteration: number;
      outcomeEvaluations: OutcomeEvaluationRecord[];
      steeringEnabled: boolean;
      hasLiveSubscribers: boolean;
      continuationsOnly: boolean;
    };

export interface BrainStepDeltasRequest {
  threadId: string;
  fence: SessionExecutionFence;
  frames: TransientDeltaFrame[];
  durableEvents?: SessionEvent[];
}

export interface BrainStepDeltasResponse {
  ok: boolean;
  hasLiveSubscribers: boolean;
  fenceLost?: boolean;
}

export type BrainStepHostToolRequest =
  | { threadId: string; fence: SessionExecutionFence; kind: "delegateToAgent"; agentId: string; message: string }
  | { threadId: string; fence: SessionExecutionFence; kind: "scheduleWakeup"; args: ToolDispatchWakeupArgs }
  | { threadId: string; fence: SessionExecutionFence; kind: "cancelWakeup"; id: string }
  | { threadId: string; fence: SessionExecutionFence; kind: "listWakeups" };

export interface BrainStepHostToolResponse {
  ok: boolean;
  result?: unknown;
  fenceLost?: boolean;
  error?: string;
}

export interface BrainStepSteerRequest {
  threadId: string;
  fence: SessionExecutionFence;
}

export interface BrainStepSteerResponse {
  ok: boolean;
  events: SessionEvent[];
  fenceLost?: boolean;
}

export interface BrainAbortedPartialMessage {
  messageId: string;
  text: string;
  errorText?: string;
}

export interface BrainOutcomeDelta {
  outcome?: ActiveOutcomeState | null;
  outcome_iteration?: number;
  outcome_evaluations?: OutcomeEvaluationRecord[];
}

export interface BrainStepCommitRequest {
  threadId: string;
  turnId: string;
  fence: SessionExecutionFence;
  status: "completed" | "failed" | "cancelled" | "terminal";
  durableEvents: SessionEvent[];
  abortedPartialMessages?: BrainAbortedPartialMessage[];
  pendingConfirmations?: string[];
  pendingDispatches?: string[];
  listCostPico?: string;
  usageDeltas?: Array<{ input_tokens: number; output_tokens: number }>;
  outcomeDelta?: BrainOutcomeDelta;
  parkedOnOutcomeRevision?: boolean;
  budgetReached?: boolean;
  budgetSnapshot?: { maxListCost: BudgetAmount; list_cost_pico: string } | null;
  errorMessage?: string;
  errorAlreadyReported?: boolean;
  holdQueuedOnLane?: boolean;
  terminalReason?: string;
}

export interface BrainStepCommitResponse {
  ok: boolean;
  fenceLost?: boolean;
  holdQueuedOnLane: boolean;
  continuationsOnly: boolean;
}

export interface SessionDoBrainBridgeState {
  agent_id: string;
  environment_id: string;
  session_id: string;
  tenant_id: string;
  terminated_at: number | null;
  status?: "idle" | "running" | "terminated";
  list_cost_pico?: string;
  exhausted_at_by_lane?: Record<string, number>;
  event_hooks?: Array<{ name: string; url: string; auth?: string }>;
  session_init_done?: boolean;
  remote_brain_leases?: Record<string, RemoteBrainLease>;
}

export interface SessionDoBrainBridgeHost {
  readonly env: Env;
  readonly ctx: DurableObjectState;
  readonly state: SessionDoBrainBridgeState;
  setState(next: SessionDoBrainBridgeState): void;
  deriveStatus(): "idle" | "running" | "terminated";
  isTerminated(): boolean;
  getThreadAgentConfig(threadId: string): Promise<AgentConfig | null>;
  getEnvConfig(envId: string): Promise<{ config?: { networking?: { type: string; allowed_hosts?: string[]; allow_mcp_servers?: boolean; allow_package_managers?: boolean } } } | null>;
  getExecutionStore(): Promise<SqlSessionExecutionStore | null>;
  admitQueueFallback(store: SqlSessionExecutionStore, threadId: string): Promise<boolean>;
  hasExecutionStoreRun(threadId: string): boolean;
  getOrCreateSandbox(): Promise<SandboxExecutor>;
  warmUpSandbox(): Promise<void>;
  openHistory(): HistoryStore;
  guardHistoryForExecution(history: HistoryStore, fence: SessionExecutionFence): HistoryStore;
  clearBroadcastedMessages(): void;
  markTurnStarted(turnId: string): void;
  markTurnEnded(turnId: string): void;
  setActiveExecutionFence(threadId: string, fence: SessionExecutionFence | undefined): void;
  ensureStreams(): StreamRepo;
  hasBroadcastedMessage(id: string): boolean;
  markBroadcastedMessage(id: string): void;
  broadcastEvent(event: SessionEvent, fence?: SessionExecutionFence): void;
  fanOutToHooks(event: SessionEvent): void;
  publishSessionUsage(
    report: SessionUsageReport,
    history: HistoryStore,
    fence: SessionExecutionFence | undefined,
    threadId?: string,
  ): void;
  usageMeter: SessionUsageMeter;
  activeBudgetGate: SessionBudgetGate | null;
  backfillStaleTurnEvents(): Promise<void>;
  consumeAcceptedInputs(
    inputs: readonly { id: string }[],
    executionId: string,
    processedAt: string,
  ): Promise<Set<string>>;
  ensureLocalQueueInput(event: SessionEvent): QueueInputRow | null;
  promoteQueueRow(row: QueueInputRow, alreadyBroadcast: boolean): SessionEvent;
  prepareAcceptedTurnBatch(
    trigger: SessionEvent | null,
    batch: readonly SessionEvent[],
    history: HistoryStore,
    signal?: AbortSignal,
    fence?: SessionExecutionFence,
  ): Promise<AcceptedTurnBatchPlan>;
  getMountedMemoryFacts(): SessionMemoryResourceFact[];
  getMountedSessionResources(): Array<Record<string, unknown> & { type: string }>;
  resolvePrimaryHarness(key: string, name: string): Promise<HarnessInterface>;
  agentAdvertisesSteering(agent: AgentConfig): boolean;
  armLeaseWake(reason: string): Promise<void>;
  multiplexAlarm(hint: { reason: string; atMs?: number }): Promise<void>;
  laneLastStatus(history: HistoryStore, threadId: string): LaneStatus | null;
  setExhaustedAt(threadId: string, at: number | undefined): void;
  listQueuedRows(threadId: string): QueueInputRow[];
  buildStreamRuntimeMethods(threadId: string, fence: SessionExecutionFence): TransientDeltaStreamSink;
  delegateToAgent(
    agentId: string,
    message: string,
    history: HistoryStore,
    sandbox: SandboxExecutor,
    threadId: string,
  ): Promise<unknown>;
  scheduleWakeup(args: ToolDispatchWakeupArgs): Promise<unknown>;
  cancelWakeup(id: string): Promise<{ cancelled: boolean }>;
  listWakeups(): ToolDispatchWakeup[];
  takeSteeringInputs(threadId: string): Promise<SessionEvent[]>;
  synchronizeManagedMemoryStores(fence: SessionExecutionFence): Promise<void>;
  publishAgentsApiArtifacts(fence: SessionExecutionFence): Promise<void>;
  endSandboxExecution(): Promise<void>;
  drainManagedProjectionChain(): Promise<void>;
  terminate(reason: string): void;
  wakeToolDispatchController(): Promise<void>;
  agentModelName(agent: AgentConfig): string;
  processedNowIso(): string;
  processedNowMs(): number;
  describeError(err: unknown): string;
  recordTurnError(err: unknown): void;
  doNameKind(): "scoped" | "legacy";
  getPendingToolCalls(threadId?: string): SessionPendingToolCall[];
  reconcilePendingCalls(threadId: string, nextPending: readonly SessionPendingToolCall[]): void;
  getActiveOutcome(threadId?: string): { outcome: ActiveOutcomeState; iteration: number } | null;
  dismissActiveOutcome(threadId?: string): void;
  cacheOutcomeRubricContent(outcomeId: string, rubricContent: string): void;
  getOutcomeEvaluations(threadId?: string): OutcomeEvaluationRecord[];
}

export function isRemoteBrainLeaseActive(
  lease: RemoteBrainLease | undefined,
  nowMs: number,
): lease is RemoteBrainLease {
  if (!lease) return false;
  const exp = Date.parse(lease.fence.expiresAt);
  return Number.isFinite(exp) ? exp > nowMs : false;
}

export function hasActiveRemoteBrainLease(
  leases: Record<string, RemoteBrainLease> | undefined,
): boolean {
  return leases !== undefined && Object.keys(leases).length > 0;
}

export function isRemoteBrainTurnActive(
  leases: Record<string, RemoteBrainLease> | undefined,
  turnId: string,
): boolean {
  if (!leases) return false;
  for (const lease of Object.values(leases)) {
    if (lease.turnId === turnId) return true;
  }
  return false;
}

export function isRemoteBrainFenceCurrent(
  leases: Record<string, RemoteBrainLease> | undefined,
  fence: SessionExecutionFence,
  nowMs = Date.now(),
): boolean {
  if (!leases) return false;
  for (const lease of Object.values(leases)) {
    if (
      lease.fence.executionId === fence.executionId
      && lease.fence.attemptId === fence.attemptId
      && lease.fence.generation === fence.generation
    ) {
      return Date.parse(fence.expiresAt) > nowMs;
    }
  }
  return false;
}

/**
 * Reconcile DO-persisted `remote_brain_leases` against authoritative D1
 * active executions: retain only leases whose `(executionId, attemptId)`
 * is still `'running'` in D1 (supports long silent thinking where D1 renewed
 * without a DO RPC, while dropping dead crashed workers after D1 sweep).
 */
export function reconcileRemoteBrainLeasesWithExecutions(
  leases: Record<string, RemoteBrainLease> | undefined,
  executions: readonly ExecutionLeaseRecord[],
): Record<string, RemoteBrainLease> | undefined {
  if (!leases || Object.keys(leases).length === 0) return leases;
  const activeByKey = new Set<string>();
  for (const ex of executions) {
    if (ex.state === "running") {
      activeByKey.add(ex.executionId);
    }
  }
  let changed = false;
  const next: Record<string, RemoteBrainLease> = {};
  for (const [lane, lease] of Object.entries(leases)) {
    if (activeByKey.has(lease.fence.executionId)) {
      next[lane] = lease;
    } else {
      changed = true;
    }
  }
  if (!changed) return leases;
  return Object.keys(next).length > 0 ? next : undefined;
}

/**
 * Shared prompt/skill/resource preparation used by BOTH in-DO turns
 * (`SessionDO.processUserMessage`) and offloaded Brain Worker turns (`/brain/prepare`).
 */
export async function prepareSessionTurnPromptContext(input: {
  agent: AgentConfig;
  sandbox: SandboxExecutor;
  tenantId: string;
  sessionId: string;
  mountedMemoryFacts: SessionMemoryResourceFact[];
  mountedSessionResources: Array<Record<string, unknown> & { type: string }>;
  configKv?: KVNamespace;
  filesBucket?: R2Bucket;
  mainMcp?: Env["MAIN_MCP"];
}): Promise<SessionTurnPromptContext> {
  const { agent, sandbox, tenantId, sessionId } = input;
  const rawSystemPrompt = agent.system || "";
  const platformReminders: Array<{ source: string; text: string }> = [];
  let skillFileFacts: ReturnType<typeof cfSkillResourceFacts> = [];
  const skillMounts: SkillMountDescriptor[] = [];
  const assemblySkillMount = agentUsesAssemblySkillMount(agent);
  const skillAssemblyConfig = assemblySkillMount ? resolveSkillAssemblyConfig(agent) : undefined;
  const fetchSkillBodies = skillAssemblyConfig
    ? skillMountsShouldFetchBodies(skillAssemblyConfig.mode)
    : false;

  const appendableIds = agent.appendable_prompts ?? [];
  const resolved = appendableIds.length ? resolveAppendablePrompts(appendableIds) : [];
  if (resolved.length) {
    console.log(
      `[session-do] appendable_prompts ids=[${appendableIds.join(",")}] resolved=${resolved.length}`,
    );
    for (const p of resolved) {
      platformReminders.push({ source: `appendable:${p.id}`, text: p.content });
    }
  }
  if (agent.skills?.length) {
    const builtinSkills = resolveSkills(agent.skills);
    for (const s of builtinSkills) {
      if (assemblySkillMount) {
        skillMounts.push({
          skillId: s.id,
          name: s.name,
          description: s.name,
          mountRoot: `/home/user/.skills/${s.name}/`,
          body: s.system_prompt_addition,
          source: "builtin",
        });
      } else if (s.system_prompt_addition) {
        platformReminders.push({ source: `skill:${s.id}`, text: s.system_prompt_addition });
      }
    }

    if (input.configKv && !input.mainMcp?.resolveManagedSkillVersion) {
      try {
        if (assemblySkillMount) {
          const customMounts = await resolveCustomSkillMounts(
            agent.skills,
            input.configKv,
            input.filesBucket,
            tenantId,
            { fetchBodies: fetchSkillBodies },
          );
          skillMounts.push(...customMounts);
        } else {
          const customSkills = await resolveCustomSkills(
            agent.skills,
            input.configKv,
            input.filesBucket,
            tenantId,
          );
          for (const s of customSkills) {
            if (s.system_prompt_addition) {
              platformReminders.push({ source: `skill:${s.id}`, text: s.system_prompt_addition });
            }
          }
        }
      } catch (err) {
        logWarn(
          { op: "session_do.custom_skills.resolve", session_id: sessionId, agent_id: agent.id, err },
          "custom skill resolve failed; skipping skill prompt additions",
        );
      }
    }

    try {
      const managedSkillBinding = input.mainMcp;
      const skillFilesResults = await resolveRuntimeSkillFiles(
        agent,
        managedSkillBinding?.resolveManagedSkillVersion
          ? { resolveManagedSkillVersion: (req) => managedSkillBinding.resolveManagedSkillVersion!({ tenantId, ...req }) }
          : undefined,
        input.configKv
          ? () => getSkillFiles(agent.skills ?? [], input.configKv!, input.filesBucket, tenantId)
          : undefined,
      );
      if (managedSkillBinding?.resolveManagedSkillVersion) {
        platformReminders.push(...await resolveSubagentSkillReminders({ ...agent, skills: [] }, undefined, skillFilesResults));
      }
      await mountSkillFiles(sandbox, skillFilesResults);
      skillFileFacts = cfSkillResourceFacts(skillFilesResults);
    } catch (err) {
      logWarn(
        { op: "session_do.skill_files.mount", session_id: sessionId, agent_id: agent.id, err },
        "skill files mount failed",
      );
      throw err;
    }
  }

  const { facts: resourceFacts, reminders: resourceReminders } = await sessionTurnResourceGuidance({
    sandbox,
    skills: skillFileFacts,
    memoryStores: input.mountedMemoryFacts,
    mcpReceipts: acpSessionMcpReceiptsFact({ harness: agent.harness, mcpServers: agent.mcp_servers }),
  });
  platformReminders.push(...resourceReminders);
  const systemPrompt = composeSystemPrompt(rawSystemPrompt, platformReminders);
  const acpSessionStartCwd = agent.runtime_binding
    ? resolveRepositoryLocalPath(
        input.mountedSessionResources.map((resource) => ({ type: resource.type, resource })),
      )
    : undefined;

  return {
    rawSystemPrompt,
    platformReminders,
    skillMounts,
    resourceFacts,
    systemPrompt,
    ...(acpSessionStartCwd !== undefined ? { acpSessionStartCwd } : {}),
  };
}

/**
 * Reconcile pending confirmation/dispatch ids against answered tool results
 * and persist the resulting `pending_tool_calls` array.
 */
export function syncPendingToolCallsFromHistory(input: {
  historyEvents: readonly SessionEvent[];
  pendingConfirmations: readonly string[];
  pendingDispatches: readonly string[];
  currentPending: readonly SessionPendingToolCall[];
  setPending: (next: SessionPendingToolCall[]) => void;
}): string[] {
  const answered = new Set<string>();
  for (const e of input.historyEvents) {
    if (e.type === "agent.tool_result" || e.type === "user.tool_result" || e.type === "agent.mcp_tool_result") {
      const id = (e as unknown as { tool_use_id?: string; mcp_tool_use_id?: string }).tool_use_id
        ?? (e as unknown as { mcp_tool_use_id?: string }).mcp_tool_use_id;
      if (id) answered.add(id);
    }
  }
  const filtered = input.pendingConfirmations.filter((id) => !answered.has(id));
  if (filtered.length > 0) {
    const pendingCalls: SessionPendingToolCall[] = [];
    const dispatchSet = new Set(input.pendingDispatches);
    for (const eventId of filtered) {
      const event = input.historyEvents.find((candidate) => (candidate as { id?: string }).id === eventId);
      const pending = event && pendingCallFromEvent(event, dispatchSet);
      if (pending) pendingCalls.push(pending);
    }
    if (pendingCalls.length > 0) {
      input.setPending(pendingCalls);
    }
  } else if (input.currentPending.length > 0) {
    input.setPending([]);
  }
  return filtered;
}

function isPiHarness(agent: AgentConfig | null): boolean {
  if (!agent) return false;
  const h = agent.harness;
  return !h || h === "default" || h === "pi";
}

function hasLiveSubscribers(state: SessionDoBrainBridgeState, ctx: DurableObjectState): boolean {
  return ctx.getWebSockets("chunks").length > 0 || (state.event_hooks?.length ?? 0) > 0;
}

/**
 * Attempt to offload this thread's ready execution to `HOST_BRAIN_QUEUE`.
 * Returns `true` if offloaded (or an active remote worker already owns the lane),
 * or `false` to fall back cleanly to local `SessionDO` execution.
 */
export async function tryOffloadToHostBrainQueue(
  host: SessionDoBrainBridgeHost,
  threadId = PRIMARY_SESSION_THREAD_ID,
): Promise<boolean> {
  const queue = host.env.HOST_BRAIN_QUEUE;
  if (!queue || !host.env.MAIN_DB) return false;
  if (host.deriveStatus() === "terminated" || host.isTerminated()) return false;
  if (!host.state.tenant_id || !host.state.session_id) return false;
  if (host.hasExecutionStoreRun(threadId)) return false;

  const agent = await host.getThreadAgentConfig(threadId).catch(() => null);
  if (!isPiHarness(agent)) return false;

  const store = await host.getExecutionStore();
  if (store === null) return false;

  await host.admitQueueFallback(store, threadId);

  // If a remote Brain Worker already owns an active execution in D1 on this lane,
  // its `SessionExecutionHost.drainLane` loop will claim the newly admitted work.
  const existingLease = host.state.remote_brain_leases?.[threadId];
  if (existingLease) {
    const running = await store
      .find({ workspaceId: host.state.tenant_id, executionId: existingLease.fence.executionId })
      .catch(() => null);
    if (
      running !== null
      && running.state === "running"
      && running.attempt?.id === existingLease.fence.attemptId
    ) {
      return true;
    }
    setRemoteBrainLease(host, threadId, undefined);
  }

  const msg: HostBrainQueueMessage = {
    kind: "host_brain",
    workspaceId: host.state.tenant_id,
    sessionId: host.state.session_id,
    threadId,
    doNameKind: host.doNameKind(),
    sandboxId: host.ctx.id.toString().slice(0, 63),
    continuationsOnly: host.getPendingToolCalls(threadId).length > 0,
  };

  try {
    await queue.send(msg);
  } catch (err) {
    logWarn(
      { op: "session_do.brain_offload_enqueue_failed", session_id: host.state.session_id, thread_id: threadId, err },
      "HOST_BRAIN_QUEUE enqueue failed; falling back to local SessionDO execution",
    );
    return false;
  }

  const leaseTtlMs = sessionExecutionLeaseTtlMs(host.env.OMA_SESSION_EXECUTION_LEASE_TTL_MS);
  await host.multiplexAlarm({
    reason: "host_brain_enqueued",
    atMs: Date.now() + leaseTtlMs + 5_000,
  });
  return true;
}

function setRemoteBrainLease(
  host: SessionDoBrainBridgeHost,
  threadId: string,
  lease: RemoteBrainLease | undefined,
): void {
  const nextLeases = { ...(host.state.remote_brain_leases ?? {}) };
  if (lease === undefined) {
    delete nextLeases[threadId];
  } else {
    nextLeases[threadId] = lease;
  }
  host.setState({
    ...host.state,
    remote_brain_leases: Object.keys(nextLeases).length > 0 ? nextLeases : undefined,
  });
}

function checkRemoteFence(
  host: SessionDoBrainBridgeHost,
  fence: SessionExecutionFence,
): boolean {
  if (!isRemoteBrainFenceCurrent(host.state.remote_brain_leases, fence, Date.now())) {
    return false;
  }
  // If heartbeat renewed `fence.expiresAt` beyond the cached expiry in DO state,
  // persist the newer timestamp only on renewal cadence (~30s).
  const leases = host.state.remote_brain_leases;
  if (leases) {
    for (const [lane, stored] of Object.entries(leases)) {
      if (
        stored.fence.executionId === fence.executionId
        && stored.fence.attemptId === fence.attemptId
        && stored.fence.generation === fence.generation
      ) {
        const storedExp = Date.parse(stored.fence.expiresAt);
        const incomingExp = Date.parse(fence.expiresAt);
        if (Number.isFinite(incomingExp) && incomingExp > storedExp) {
          setRemoteBrainLease(host, lane, {
            turnId: stored.turnId,
            fence: { ...stored.fence, expiresAt: fence.expiresAt },
          });
        }
        break;
      }
    }
  }
  return true;
}

function appendRemoteDurableEvent(
  host: SessionDoBrainBridgeHost,
  history: HistoryStore,
  fence: SessionExecutionFence,
  event: SessionEvent,
  threadId: string,
  budgetGate: SessionBudgetGate | null = host.activeBudgetGate,
): void {
  if (event.type === "agent.message") {
    const id = (event as { id?: string; message_id?: string }).id
      ?? (event as { message_id?: string }).message_id;
    if (id && host.hasBroadcastedMessage(id)) return;
    if (id) {
      void host.ensureStreams().finalize(id, "completed").catch(() => undefined);
    }
  }
  history.append(event);
  host.broadcastEvent(event, fence);
  host.fanOutToHooks(event);
  const cacheUsage = reportModelSpanUsage(host.usageMeter, threadId, event, budgetGate);
  if (cacheUsage !== null) {
    host.publishSessionUsage(cacheUsage, history, fence, threadId);
  }
}

export async function handleSessionDoBrainRequest(
  host: SessionDoBrainBridgeHost,
  pathname: string,
  request: Request,
): Promise<Response> {
  if (pathname === BRAIN_PREPARE_PATH) {
    const body = (await request.json()) as BrainStepPrepareRequest;
    const { threadId, turnId, execution, fence } = body;
    if (host.isTerminated()) {
      return Response.json({ action: "fence_lost" } satisfies BrainStepPrepareResponse, { status: 409 });
    }
    const agent = await host.getThreadAgentConfig(threadId);
    if (!isPiHarness(agent)) {
      setRemoteBrainLease(host, threadId, undefined);
      return Response.json({ action: "fallback_local" } satisfies BrainStepPrepareResponse);
    }

    host.clearBroadcastedMessages();
    host.markTurnStarted(turnId);
    host.setActiveExecutionFence(threadId, fence);
    setRemoteBrainLease(host, threadId, { turnId, fence });

    const history = host.openHistory();
    const executionHistory = host.guardHistoryForExecution(history, fence);
    await host.armLeaseWake("brain_prepare");

    {
      const at = host.state.exhausted_at_by_lane?.[threadId];
      if (at !== undefined && !host.listQueuedRows(threadId).some((r) =>
        r.enqueued_at <= at && !execution.events.some((e) => (e as { id?: string }).id === r.event_id))) {
        host.setExhaustedAt(threadId, undefined);
      }
    }

    let preparedPlan: AcceptedTurnBatchPlan = { kind: "done" };
    const holdQueuedOnLane = false;
    let handoffToWorker = false;

    try {
      await host.backfillStaleTurnEvents();
      for (const event of executionContinuationEvents(history.getEvents() as never, {
        executionId: execution.id,
        attempt: execution.attemptCount,
        laneId: threadId,
      })) {
        executionHistory.append(event as never);
        host.broadcastEvent(event as never, fence);
      }

      const broadcastIds = await host.consumeAcceptedInputs(
        execution.events,
        execution.id,
        host.processedNowIso(),
      );
      const turnInput = classifyTurnInput(execution.events);
      if (turnInput.type === "run") {
        const batch: SessionEvent[] = [];
        for (const rawEvent of execution.events) {
          if (rawEvent.type === "system.message" || rawEvent.type === "session.updated") continue;
          const event = encodeRuntimeSessionEvent(rawEvent as never) as SessionEvent;
          const localQueued = host.ensureLocalQueueInput(event);
          if (localQueued !== null) host.promoteQueueRow(localQueued, broadcastIds.has(localQueued.event_id));
          batch.push(event);
        }
        const trigger = turnInput.trigger.type === "session.updated" ? null : batch.at(-1) ?? null;
        preparedPlan = await host.prepareAcceptedTurnBatch(trigger, batch, executionHistory, undefined, fence);
      }

      if (preparedPlan.kind === "done") {
        await host.drainManagedProjectionChain();
        return Response.json({
          action: "done",
          holdQueuedOnLane,
          continuationsOnly: host.getPendingToolCalls(threadId).length > 0,
        } satisfies BrainStepPrepareResponse);
      }

      const { message: userMessage, runningAnnounced } = preparedPlan;
      let sandbox: SandboxExecutor;
      try {
        sandbox = await host.getOrCreateSandbox();
        await host.warmUpSandbox();
      } catch (err) {
        if (!hasOpenExecutionCall(history.getEvents(), threadId)) {
          const errorEvent: SessionEvent = { type: "session.error", error: host.describeError(err) };
          const idleEvent: SessionEvent = { type: "session.status_idle", stop_reason: { type: "retries_exhausted" } };
          history.append(errorEvent); host.broadcastEvent(errorEvent, fence);
          history.append(idleEvent); host.broadcastEvent(idleEvent, fence);
          host.recordTurnError(err);
        }
        throw err;
      }

      const envId = host.state.environment_id;
      const envCfg = envId ? await host.getEnvConfig(envId) : null;
      const prompt = await prepareSessionTurnPromptContext({
        agent: agent!,
        sandbox,
        tenantId: host.state.tenant_id,
        sessionId: host.state.session_id,
        mountedMemoryFacts: host.getMountedMemoryFacts(),
        mountedSessionResources: host.getMountedSessionResources(),
        configKv: host.env.CONFIG_KV,
        filesBucket: host.env.FILES_BUCKET,
        mainMcp: host.env.MAIN_MCP,
      });

      if (!host.state.session_init_done) {
        let harness: HarnessInterface;
        try {
          harness = await host.resolvePrimaryHarness(
            `${agent!.id}:${agent!.version}:${agent!.harness || "default"}`,
            agent!.harness || "default",
          );
        } catch {
          harness = resolveHarness("default");
        }
        if (harness.onSessionInit) {
          try {
            const initCtx = {
              agent: agent!,
              userMessage,
              session_id: host.state.session_id,
              tenant_id: host.state.tenant_id,
              systemPrompt: prompt.systemPrompt,
              rawSystemPrompt: prompt.rawSystemPrompt,
              platformReminders: prompt.platformReminders,
              resourceFacts: prompt.resourceFacts,
              runtime: {
                history: executionHistory,
                sandbox,
                broadcast: (event: SessionEvent) => {
                  executionHistory.append(event);
                  host.broadcastEvent(event, fence);
                  host.fanOutToHooks(event);
                },
              },
            } as unknown as HarnessContext;
            await harness.onSessionInit(initCtx, initCtx.runtime);
          } catch (err) {
            console.warn(`[onSessionInit] failed: ${(err as Error).message}`);
          }
        }
        host.setState({ ...host.state, session_init_done: true });
      }

      let lastUserType: string | undefined;
      for (const e of history.getEvents()) {
        if (((e as { session_thread_id?: string }).session_thread_id ?? PRIMARY_SESSION_THREAD_ID) !== threadId) continue;
        if (
          e.type === "user.interrupt"
          || e.type === "user.message"
          || e.type === "user.tool_confirmation"
          || e.type === "user.custom_tool_result"
          || e.type === "user.tool_result"
        ) {
          lastUserType = e.type;
        }
      }
      if ((userMessage as { id?: string }).id === undefined && lastUserType === "user.interrupt") {
        return Response.json({
          action: "done",
          holdQueuedOnLane: false,
          continuationsOnly: host.getPendingToolCalls(threadId).length > 0,
        } satisfies BrainStepPrepareResponse);
      }

      const alreadyRunning = host.laneLastStatus(history, threadId) === "running";
      if (!runningAnnounced && !alreadyRunning) {
        const runningEvent: SessionEvent = { type: "session.status_running" };
        executionHistory.append(runningEvent);
        host.broadcastEvent(runningEvent, fence);
      }

      await host.drainManagedProjectionChain();
      const workspaceRoot = await workspaceRootOf(sandbox).catch(() => null);
      const activeOutcomeState = host.getActiveOutcome(threadId);
      handoffToWorker = true;

      return Response.json({
        action: "run_llm",
        workspaceId: host.state.tenant_id,
        sessionId: host.state.session_id,
        threadId,
        sandboxId: host.ctx.id.toString().slice(0, 63),
        agent: agent!,
        hasEnvironment: Boolean(host.state.environment_id || envCfg?.config),
        ...(envCfg?.config !== undefined ? { environmentConfig: envCfg.config } : {}),
        workspaceRoot,
        userMessage,
        events: history.getEvents(),
        rawSystemPrompt: prompt.rawSystemPrompt,
        systemPrompt: prompt.systemPrompt,
        platformReminders: prompt.platformReminders,
        resourceFacts: prompt.resourceFacts,
        skillMounts: prompt.skillMounts,
        memoryStoreIds: host.getMountedMemoryFacts().map((fact) => fact.storeId),
        listCostPico: host.state.list_cost_pico ?? null,
        outcome: activeOutcomeState?.outcome ?? null,
        outcomeIteration: activeOutcomeState?.iteration ?? 0,
        outcomeEvaluations: host.getOutcomeEvaluations(threadId),
        steeringEnabled: host.agentAdvertisesSteering(agent!),
        hasLiveSubscribers: hasLiveSubscribers(host.state, host.ctx),
        continuationsOnly: host.getPendingToolCalls(threadId).length > 0,
      } satisfies BrainStepPrepareResponse);
    } catch (err) {
      throw err;
    } finally {
      if (!handoffToWorker) {
        host.setActiveExecutionFence(threadId, undefined);
        setRemoteBrainLease(host, threadId, undefined);
        host.markTurnEnded(turnId);
      }
    }
  }

  if (pathname === BRAIN_DELTAS_PATH) {
    const body = (await request.json()) as BrainStepDeltasRequest;
    if (host.isTerminated() || !checkRemoteFence(host, body.fence)) {
      return Response.json(
        { ok: false, hasLiveSubscribers: false, fenceLost: true } satisfies BrainStepDeltasResponse,
        { status: 409 },
      );
    }
    const history = host.guardHistoryForExecution(host.openHistory(), body.fence);
    if (Array.isArray(body.durableEvents)) {
      for (const ev of body.durableEvents) {
        appendRemoteDurableEvent(host, history, body.fence, ev, body.threadId);
      }
    }
    if (Array.isArray(body.frames) && body.frames.length > 0) {
      const sink = host.buildStreamRuntimeMethods(body.threadId, body.fence);
      try {
        await replayTransientDeltaFrames(sink, body.frames);
      } catch (err) {
        if (err instanceof Error && err.name === "ExecutionFenceLostError") {
          return Response.json(
            { ok: false, hasLiveSubscribers: false, fenceLost: true } satisfies BrainStepDeltasResponse,
            { status: 409 },
          );
        }
        throw err;
      }
    }
    return Response.json({
      ok: true,
      hasLiveSubscribers: hasLiveSubscribers(host.state, host.ctx),
    } satisfies BrainStepDeltasResponse);
  }

  if (pathname === BRAIN_HOST_TOOL_PATH) {
    const body = (await request.json()) as BrainStepHostToolRequest;
    if (host.isTerminated() || !checkRemoteFence(host, body.fence)) {
      return Response.json({ ok: false, fenceLost: true } satisfies BrainStepHostToolResponse, { status: 409 });
    }
    if (body.kind === "delegateToAgent") {
      const history = host.guardHistoryForExecution(host.openHistory(), body.fence);
      const sandbox = await host.getOrCreateSandbox();
      const result = await host.delegateToAgent(body.agentId, body.message, history, sandbox, body.threadId);
      return Response.json({ ok: true, result } satisfies BrainStepHostToolResponse);
    }
    if (body.kind === "scheduleWakeup") {
      const result = await host.scheduleWakeup(body.args);
      return Response.json({ ok: true, result } satisfies BrainStepHostToolResponse);
    }
    if (body.kind === "cancelWakeup") {
      const result = await host.cancelWakeup(body.id);
      return Response.json({ ok: true, result } satisfies BrainStepHostToolResponse);
    }
    const result = host.listWakeups();
    return Response.json({ ok: true, result } satisfies BrainStepHostToolResponse);
  }

  if (pathname === BRAIN_STEER_PATH) {
    const body = (await request.json()) as BrainStepSteerRequest;
    if (host.isTerminated() || !checkRemoteFence(host, body.fence)) {
      return Response.json(
        { ok: false, events: [], fenceLost: true } satisfies BrainStepSteerResponse,
        { status: 409 },
      );
    }
    const events = await host.takeSteeringInputs(body.threadId);
    return Response.json({ ok: true, events } satisfies BrainStepSteerResponse);
  }

  if (pathname === BRAIN_COMMIT_PATH) {
    const body = (await request.json()) as BrainStepCommitRequest;
    const { threadId, turnId, fence } = body;
    if (host.isTerminated() || !checkRemoteFence(host, fence)) {
      return Response.json({
        ok: false,
        fenceLost: true,
        holdQueuedOnLane: false,
        continuationsOnly: host.getPendingToolCalls(threadId).length > 0,
      } satisfies BrainStepCommitResponse, { status: 409 });
    }

    const history = host.guardHistoryForExecution(host.openHistory(), fence);
    const streams = host.ensureStreams();
    let holdQueuedOnLane = body.holdQueuedOnLane ?? false;

    try {
      const budgetGateForSnapshot = (body.budgetSnapshot ?? host.activeBudgetGate) as SessionBudgetGate | null;
      for (const ev of body.durableEvents) {
        appendRemoteDurableEvent(host, history, fence, ev, threadId, budgetGateForSnapshot);
      }

      if (body.abortedPartialMessages) {
        for (const partial of body.abortedPartialMessages) {
          if (!host.hasBroadcastedMessage(partial.messageId)) {
            const existingStream = await streams.get(partial.messageId);
            const fallbackText = partial.text || existingStream?.chunks?.join("") || "";
            if (fallbackText) {
              const partialEvent = (threadId !== PRIMARY_SESSION_THREAD_ID
                ? {
                    type: "agent.message",
                    id: partial.messageId,
                    content: [{ type: "text", text: fallbackText }],
                    session_thread_id: threadId,
                  }
                : {
                    type: "agent.message",
                    id: partial.messageId,
                    content: [{ type: "text", text: fallbackText }],
                  }) as unknown as SessionEvent;
              history.append(partialEvent);
              host.markBroadcastedMessage(partial.messageId);
              host.broadcastEvent(partialEvent, fence);
              host.fanOutToHooks(partialEvent);
            }
          }
          await streams.finalize(partial.messageId, "aborted", partial.errorText);
        }
      }

      if (typeof body.listCostPico === "string") {
        host.setState({ ...host.state, list_cost_pico: body.listCostPico });
      }
      if (body.usageDeltas) {
        for (const delta of body.usageDeltas) {
          host.publishSessionUsage(
            reportSessionUsage(host.usageMeter, threadId, delta, budgetGateForSnapshot),
            history,
            fence,
            threadId,
          );
        }
      }
      if (body.outcomeDelta) {
        if (body.outcomeDelta.outcome === null) {
          host.dismissActiveOutcome(threadId);
        } else if (body.outcomeDelta.outcome?.rubric_content !== undefined) {
          host.cacheOutcomeRubricContent(
            body.outcomeDelta.outcome.outcome_id,
            body.outcomeDelta.outcome.rubric_content,
          );
        }
      }

      const pendingDispatches = new Set(body.pendingDispatches ?? []);
      const filteredConfirmations = syncPendingToolCallsFromHistory({
        historyEvents: history.getEvents(),
        pendingConfirmations: body.pendingConfirmations ?? [],
        pendingDispatches: body.pendingDispatches ?? [],
        currentPending: host.getPendingToolCalls(threadId),
        setPending: (nextPending) => {
          host.reconcilePendingCalls(threadId, nextPending);
        },
      });
      const internalWorkerTurn = pendingDispatches.size > 0 || body.parkedOnOutcomeRevision === true;

      if (body.status === "terminal") {
        setRemoteBrainLease(host, threadId, undefined);
        host.setActiveExecutionFence(threadId, undefined);
        host.markTurnEnded(turnId);
        host.terminate(body.terminalReason ?? "fatal_error");
        await host.drainManagedProjectionChain();
        return Response.json({
          ok: true,
          holdQueuedOnLane: false,
          continuationsOnly: host.getPendingToolCalls(threadId).length > 0,
        } satisfies BrainStepCommitResponse);
      }

      if (body.status === "failed") {
        if (!body.errorAlreadyReported && body.errorMessage) {
          const failureEvents: TurnFailureEventsPort = {
            sessionError: (message, retry_status) => {
              const event = {
                type: "session.error",
                error: { type: "unknown_error", message, retry_status },
              } as SessionEvent;
              history.append(event);
              host.broadcastEvent(event, fence);
            },
            rescheduled: (reason) => {
              const event: SessionEvent = { type: "session.status_rescheduled", reason };
              history.append(event);
              host.broadcastEvent(event, fence);
            },
          };
          reportTurnFailure(
            { type: "exhausted" },
            sessionErrorMessage(new Error(body.errorMessage), "turn.execution"),
            failureEvents,
          );
        }
        holdQueuedOnLane = true;
        host.setExhaustedAt(threadId, host.processedNowMs());
        const idleEvent: SessionEvent = {
          type: "session.status_idle",
          stop_reason: { type: "retries_exhausted" },
        };
        history.append(idleEvent);
        host.broadcastEvent(idleEvent, fence);
        await host.drainManagedProjectionChain();
        setRemoteBrainLease(host, threadId, undefined);
        host.setActiveExecutionFence(threadId, undefined);
        host.markTurnEnded(turnId);
        return Response.json({
          ok: true,
          holdQueuedOnLane,
          continuationsOnly: host.getPendingToolCalls(threadId).length > 0,
        } satisfies BrainStepCommitResponse);
      }

      if (body.status === "cancelled") {
        await host.drainManagedProjectionChain();
        setRemoteBrainLease(host, threadId, undefined);
        host.setActiveExecutionFence(threadId, undefined);
        host.markTurnEnded(turnId);
        return Response.json({
          ok: true,
          holdQueuedOnLane: false,
          continuationsOnly: host.getPendingToolCalls(threadId).length > 0,
        } satisfies BrainStepCommitResponse);
      }

      // status === "completed"
      if (internalWorkerTurn) {
        // Persist agent.tool_use + pending_tool_calls and clear the active Brain
        // lease BEFORE launching tool execution, preventing a race where fast tools
        // deliver `user.tool_result` before commit finishes.
        await host.drainManagedProjectionChain();
        setRemoteBrainLease(host, threadId, undefined);
        host.setActiveExecutionFence(threadId, undefined);
        host.markTurnEnded(turnId);
        await host.wakeToolDispatchController();
        return Response.json({
          ok: true,
          holdQueuedOnLane: false,
          continuationsOnly: true,
        } satisfies BrainStepCommitResponse);
      }

      let managedMemoryFailed = false;
      try {
        await host.synchronizeManagedMemoryStores(fence);
      } catch (error) {
        if (error instanceof Error && error.name === "ExecutionFenceLostError") throw error;
        managedMemoryFailed = true;
        const warning: SessionEvent = {
          type: "session.warning",
          source: "sandbox.persistence",
          message: `Managed Memory publication failed; source runtime retained: ${host.describeError(error)}`,
        };
        history.append(warning);
        host.broadcastEvent(warning, fence);
      }

      const clientPendingConfirmations = filteredConfirmations.filter((id) => !pendingDispatches.has(id));
      const storedPendingCalls = host.getPendingToolCalls(threadId).map((p) => ({
        toolCallId: p.toolCallId,
        toolName: resolveProxiedToolCall(p.toolName, p.args).toolName,
      }));
      const agent = await host.getThreadAgentConfig(threadId);
      let stopReason: import("@open-managed-agents/shared").SessionStatusEvent["stop_reason"] = { type: "end_turn" };
      finishTurn({
        parkedOnClient: storedPendingCalls.some((p) => awaitsCustomToolResult(p.toolName)) || clientPendingConfirmations.length > 0,
        budgetReached: body.budgetReached === true,
      }, {
        requiresAction: () => {
          stopReason = requiresActionStopReason(clientPendingConfirmations);
        },
        budgetReached: () => {
          const [threadIdle, usageEvent] = budgetReachedStopEvents({
            agentName: agent?.name ?? host.agentModelName(agent!),
            sessionThreadId: threadId,
            usage: sessionUsageSnapshot(
              sumModelSpanUsage(history.getEvents()),
              budgetGateForSnapshot,
            ),
            budget: budgetGateForSnapshot?.maxListCost ?? { amount: "0", currency: "USD" },
          });
          for (const applicationEvent of [threadIdle, usageEvent]) {
            const ev = encodeRuntimeHistoryEvent(applicationEvent as never) as unknown as SessionEvent;
            history.append(ev);
            host.broadcastEvent(ev, fence);
          }
          stopReason = { type: "budget_reached" } as unknown as typeof stopReason;
        },
        endTurn: () => {
          stopReason = { type: "end_turn" as const };
        },
      });

      const idleEvent: SessionEvent = {
        type: "session.status_idle",
        stop_reason: stopReason,
      };
      history.append(idleEvent);
      host.broadcastEvent(idleEvent, fence);
      await host.drainManagedProjectionChain();

      if (!managedMemoryFailed) {
        try {
          await host.endSandboxExecution();
        } catch (error) {
          const warning: SessionEvent = {
            type: "session.warning",
            source: "sandbox.persistence",
            message: `Sandbox persistence failed; source runtime retained: ${host.describeError(error)}`,
          };
          history.append(warning);
          host.broadcastEvent(warning, fence);
        }
      }
      if (threadId === PRIMARY_SESSION_THREAD_ID) {
        try {
          await host.publishAgentsApiArtifacts(fence);
        } catch {
          // Best-effort under active fence; recovery handles stale turns if needed.
        }
      }

      setRemoteBrainLease(host, threadId, undefined);
      host.setActiveExecutionFence(threadId, undefined);
      host.markTurnEnded(turnId);
      return Response.json({
        ok: true,
        holdQueuedOnLane,
        continuationsOnly: host.getPendingToolCalls(threadId).length > 0,
      } satisfies BrainStepCommitResponse);
    } catch (err) {
      if (isTurnCancellationError(err) || (err instanceof Error && err.name === "ExecutionFenceLostError")) {
        setRemoteBrainLease(host, threadId, undefined);
        host.setActiveExecutionFence(threadId, undefined);
        host.markTurnEnded(turnId);
        return Response.json({
          ok: false,
          fenceLost: true,
          holdQueuedOnLane: false,
          continuationsOnly: host.getPendingToolCalls(threadId).length > 0,
        } satisfies BrainStepCommitResponse, { status: 409 });
      }
      host.recordTurnError(err);
      setRemoteBrainLease(host, threadId, undefined);
      host.setActiveExecutionFence(threadId, undefined);
      host.markTurnEnded(turnId);
      throw err;
    }
  }

  return new Response("Not Found", { status: 404 });
}
