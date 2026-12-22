/**
 * Node Managed Session Runner adapter.
 * Tool-result contract & unified `HarnessRuntime.broadcast` writeback port:
 * `docs/tool-result-contract.md` (#412 / #413).
 */
import { isSandboxLossError, sessionErrorMessage } from "@open-managed-agents/session-runtime";
import {
  classifyTurnFailure,
  classifyTurnInput,
  finishTurn,
  planRequiresActionAnswers,
  reportTurnFailure,
  runSessionTurn,
  runTurnAttempts,
  TURN_RETRY,
  SessionSandboxRuntime,
  type SessionSandboxMode,
  type TurnFailureClass,
  type TurnFailureEventsPort,
} from "@open-managed-agents/session-runtime";
import { abortedError, linkAbort, untilAborted } from "@open-managed-agents/session-runtime-contract";
import {
  checkInvariants as checkNodeTurnLifecycleInvariants,
  initialMachine as initialNodeTurnLifecycleMachine,
  observe as observeNodeTurnLifecycle,
  type EffectOutcome as NodeTurnLifecycleEffectOutcome,
  type Input as NodeTurnLifecycleInput,
  type Machine as NodeTurnLifecycleMachine,
  type NodeTurnLifecycle as NodeTurnLifecycleState,
  type StepResult as NodeTurnLifecycleStepResult,
} from "@open-managed-agents/session-runtime-contract/ilvm/node-turn-lifecycle";
import {
  answeredToolCallIds,
  asWireEvents,
  knownToolCallIds,
  stillPending,
  toolResultIds,
} from "@open-managed-agents/session-runtime-contract/requires-action";
import {
  IncrementalWireProjection,
} from "./node-projection-helper.js";
import {
  ToolRequestDispatcher,
  type ToolRequest,
  type ToolRequestStorePort,
} from "@open-managed-agents/session-runtime-contract/tool-dispatch";
import {
  emitDeniedToolConfirmation,
  emitToolResult,
  emitWorkerToolResult,
  executeConfirmedToolViaBroadcast,
  toolResultFamilyForUseType,
} from "@open-managed-agents/session-runtime-contract/tool-result";
import {
  isNoEnvironmentSandbox,
  probeSandboxLiveness,
  startSandboxHeartbeat,
  withSandboxExecutionGuard,
  withSandboxReadinessBarrier,
  withSandboxRecovery,
  workspaceRootOf,
  type SandboxExecutor,
  type SandboxLiveness,
} from "@open-managed-agents/sandbox";
import { randomUUID } from "node:crypto";
import { Cause, Effect, Exit, Option } from "effect";
import { SessionExecutionLostError, SessionRetriesExhaustedError } from "@open-managed-agents/session-runtime-contract/coordination";
import {
  DISPATCHER_WORKSPACE_ROOT_UNKNOWN,
  parkUnknownToolRetry, requestUnknownToolRetry, resolveToolCapability,
  type HarnessContext, type HarnessInterface,
} from "@open-managed-agents/agent-harness";
import {
  findActiveManagedOutcome,
  isHostOrchestrationTool,
  isRequiresActionIdleWireEvent,
  isSandboxPlacedHarness,
  toDispatcherForbiddenSandbox,
} from "./node-managed-tool-worker.js";
import type {
  Environment,
  Session,
  SessionEventView,
  SpanModelUsageView,
  ToolResultContentBlock,
} from "@open-managed-agents/managed-agents-application";
import { budgetReachedStopEvents, openSessionBudgetGate } from "@open-managed-agents/managed-agents-application";
import {
  type NodeManagedSessionRunner,
  type NodeManagedSessionRunnerAcceptInput,
  type StartNodeManagedSessionRuntime,
  type StopNodeManagedSessionRuntime,
  type ArchiveNodeManagedSessionThread,
  type CommittedExecutionTerminal,
} from "./node-managed-session-runtime.js";
import type { SessionExecutionFence } from "@open-managed-agents/session-runtime-contract/coordination";
import { ManagedNodeHarnessRuntime } from "./node-managed-harness-runtime.js";
import { encodeRuntimeHistoryEvent, encodeRuntimeSessionEvent } from "@open-managed-agents/managed-agents-adapters-runtime";
import type { SessionEvent } from "@open-managed-agents/api-types";
import { completeModelEgress, type SessionBudgetGate } from "@open-managed-agents/domain/sessions";
import {
  clearNodeSessionBudgetGate,
  registerNodeSessionBudgetGate,
} from "./node-session-budget-gates.js";
import type { ModelPricing } from "@open-managed-agents/api-types";
import type { WorkspaceBinding, WorkspacePersistencePort, RuntimeResourceScope } from "@open-managed-agents/runtime-resource-contract";
import type { NodeManagedWorkspaceCheckpoints } from "./node-managed-workspace-checkpoints.js";
import { applyEnvironmentPlainEnv } from "./node-environment-env.js";
import { AttemptScopedSessionMap, ScopedSessionMap } from "./scoped-session-map.js";
import {
  clampOutcomeMaxIterations,
  createSessionOutcomes,
  OutcomeAuthorityLostError,
  type OutcomeEvidenceCompleteness,
  type OutcomeEvidenceEntry,
} from "@open-managed-agents/session-outcomes";
import {
  ManagedNodeSubagents,
  managedEventThread,
  type ManagedNodeCreateSubagent,
  type ManagedNodeSubagentControl,
  type ManagedNodeSubagentPolicy,
  type ManagedNodeSubagentThreads,
} from "./node-managed-subagents.js";

export type { ManagedNodeSubagentControl } from "./node-managed-subagents.js";

/** Abort reason of a turn ended by user.interrupt (worker cancel and accept). */
const INTERRUPT_REQUESTED = "interrupt_requested";

/**
 * Runtime controller backed by the ILVM-verified `node_turn_lifecycle_v1` core.
 * Every transition runs online fail-fast invariant and CALM monotonicity checks
 * via `observe(..., "FailFast")`.
 */
class NodeTurnLifecycleController {
  private machine: NodeTurnLifecycleMachine;

  constructor(deferred: boolean) {
    this.machine = initialNodeTurnLifecycleMachine();
    const initialViolation = checkNodeTurnLifecycleInvariants(this.machine.state);
    if (initialViolation !== null) {
      throw new Error(`${initialViolation.id}: ${initialViolation.description}`);
    }
    if (!deferred) {
      this.transition({ kind: "StartMarkSandboxReady" });
    }
  }

  private transition(input: NodeTurnLifecycleInput): NodeTurnLifecycleStepResult {
    const res = observeNodeTurnLifecycle(this.machine, input, "FailFast");
    if (!res.ok) {
      throw new Error(`NodeTurnLifecycle invalid transition ${input.kind}: ${res.code} (${res.message})`);
    }
    this.machine = res.machine;
    return res;
  }

  private tryTransition(input: NodeTurnLifecycleInput): boolean {
    const res = observeNodeTurnLifecycle(this.machine, input, "FailFast");
    if (!res.ok) return false;
    this.machine = res.machine;
    return true;
  }

  get sandboxState(): NodeTurnLifecycleState["sandbox_state"] {
    return this.machine.state.sandbox_state;
  }

  get isTurnClosedOrClosing(): boolean {
    return this.machine.state.phase === "Closed" || this.machine.activeFrame !== null;
  }

  get isRunningEmitted(): boolean {
    return this.machine.state.running_emitted;
  }

  get isDispatchedConfirmedWorker(): boolean {
    return this.machine.state.dispatched_confirmed_worker;
  }

  get isFailureReported(): boolean {
    return this.machine.state.failure_reported;
  }

  get isInterrupted(): boolean {
    return this.machine.state.outcome === "Interrupted";
  }

  get isFailedOrLeaseLost(): boolean {
    return this.machine.state.outcome === "Failed" || this.machine.state.outcome === "LeaseLost";
  }

  get isLeaseLost(): boolean {
    return this.machine.state.outcome === "LeaseLost";
  }

  markSandboxReadyIfDeferred(): void {
    if (this.machine.state.sandbox_state === "Deferred") {
      this.tryTransition({ kind: "StartMarkSandboxReady" });
    }
  }

  tryStartHeartbeat(): boolean {
    return this.tryTransition({ kind: "StartStartHeartbeat" });
  }

  markSandboxLostIfActive(): void {
    this.tryTransition({ kind: "StartMarkSandboxLost" });
  }

  ensureRunningEmitted(): void {
    if (!this.machine.state.running_emitted) {
      this.transition({ kind: "StartEmitRunning" });
    }
  }

  ensureConfirmedWorkerDispatched(): void {
    if (!this.machine.state.dispatched_confirmed_worker) {
      this.transition({ kind: "StartRecordConfirmedWorkerDispatch" });
    }
  }

  ensureFailureReported(): void {
    if (!this.machine.state.failure_reported) {
      this.transition({ kind: "StartReportFailure" });
    }
  }

  completeTurn(): void {
    this.transition({ kind: "StartCompleteTurn" });
  }

  interruptTurn(): void {
    this.transition({ kind: "StartInterruptTurn" });
  }

  failTurn(): void {
    this.transition({ kind: "StartFailTurn" });
  }

  loseLease(): void {
    this.transition({ kind: "StartLoseLease" });
  }

  settleIfActive(signal: AbortSignal): void {
    if (this.machine.state.phase !== "Active") return;
    if (signal.reason === "lease_lost") {
      this.loseLease();
    } else if (signal.reason === INTERRUPT_REQUESTED) {
      this.interruptTurn();
    } else {
      this.failTurn();
    }
  }

  async closeTurn(stopHeartbeat: () => Promise<void>): Promise<void> {
    if (this.machine.state.phase === "Closed") return;
    if (this.machine.state.phase === "Active") {
      this.failTurn();
    }
    const start = this.transition({ kind: "StartCloseTurn" });
    if (start.effects.length === 0) {
      await stopHeartbeat();
      return;
    }
    let outcome: NodeTurnLifecycleEffectOutcome = { kind: "StopHeartbeatOk" };
    try {
      await stopHeartbeat();
    } catch {
      outcome = { kind: "Ambiguous" };
    }
    this.transition({ kind: "Resume", outcome });
  }
}

interface ManagedRunnerSubagentContext {
  subagents?: ManagedNodeSubagentControl;
  delegateToAgent?: (agentId: string, message: string) => Promise<string>;
}

interface ManagedRunnerContext {
  workspaceId: string;
  session: Session;
  environment: Environment;
}

interface AcquiredSandbox {
  sandbox: SandboxExecutor;
  runtime: SessionSandboxRuntime;
  workspace: ManagedWorkspaceState | undefined;
  runtimeGeneration: string;
  /** When the restored workspace checkpoint was published; null if none. */
  restoredFromMs: number | null;
}

interface ManagedWorkspaceState {
  port: WorkspacePersistencePort;
  binding: WorkspaceBinding;
  scope: RuntimeResourceScope;
  fence: SessionExecutionFence;
  activeId: string | null;
  /** A failed/interrupted turn may leave bytes that were never published. */
  trusted: boolean;
}

export type ManagedNodeToolConfirmation = Extract<
  NodeManagedSessionRunnerAcceptInput["events"][number],
  { type: "user.tool_confirmation" }
>;

export type ManagedNodeConfirmableToolUse = Extract<
  SessionEventView,
  { type: "agent.tool_use" | "agent.mcp_tool_use" }
>;

import { processSessionClocks, type SessionClockRegistry } from "./session-clocks.js";
export interface ExecuteManagedNodeConfirmedTool {
  workspaceId: string;
  session: Session;
  environment: Environment;
  sandbox: SandboxExecutor;
  confirmation: ManagedNodeToolConfirmation;
  toolUse: ManagedNodeConfirmableToolUse;
  abortSignal: AbortSignal;
}

export interface ManagedNodeConfirmedToolExecutionResult {
  outcome?: "dispatched_unknown";
  content?: ToolResultContentBlock[];
  isError?: boolean | null;
}

export interface ManagedNodeConfirmedToolExecutionPort {
  execute(
    input: ExecuteManagedNodeConfirmedTool,
  ): Promise<ManagedNodeConfirmedToolExecutionResult>;
}

export type ManagedNodeDefinedOutcome = Extract<
  NodeManagedSessionRunnerAcceptInput["events"][number],
  { type: "user.define_outcome" }
>;

export interface EvaluateManagedNodeOutcome {
  workspaceId: string;
  session: Session;
  environment: Environment;
  outcome: ManagedNodeDefinedOutcome;
  historyEvents: SessionEventView[];
  iteration: number;
  abortSignal: AbortSignal;
  /** Parent Session's original sandbox when attached; `null` when `environment: none`. */
  sandbox?: SandboxExecutor | null;
  /** Optional parent execution fence check so stale attempts never commit verdicts. */
  isParentAuthorityCurrent?: () => Promise<boolean>;
  /** Optional per-step grader usage hook for parent session budget metering without double counting. */
  onStepUsage?: (usage: SpanModelUsageView) => void;
}

export interface ManagedNodeOutcomeEvaluationResult {
  result: "satisfied" | "needs_revision" | "failed";
  explanation: string;
  usage: SpanModelUsageView;
  evidence?: OutcomeEvidenceEntry[];
  completeness?: OutcomeEvidenceCompleteness;
}

export interface ManagedNodeOutcomeEvaluationPort {
  evaluate(
    input: EvaluateManagedNodeOutcome,
  ): Promise<ManagedNodeOutcomeEvaluationResult>;
}

export interface DefaultNodeManagedSessionRunnerDependencies {
  /** Shared per-session processed_at clocks (#398); defaults to process-wide. */
  sessionClocks?: SessionClockRegistry;
  /**
   * In-place retry of a harness failure while the turn has produced no
   * `agent.*` event (e.g. the model call failed before producing output). Each
   * retry emits `session.error{retrying}` + `session.status_rescheduled`.
   * Default: 3 attempts, backoff min(30s, 2s * 2^(n-1)).
   */
  harnessRetry?: { attempts: number; delayMs(attempt: number): number };
  isExecutionFenceActive?(fence: SessionExecutionFence): Promise<boolean>;
  subagentThreads?: ManagedNodeSubagentThreads;
  subagentPolicy?(input: ManagedRunnerContext): ManagedNodeSubagentPolicy | Promise<ManagedNodeSubagentPolicy>;
  resolveSubagentSession?(input: ManagedRunnerContext & { request: ManagedNodeCreateSubagent }): Promise<Session>;
  confirmedTools: ManagedNodeConfirmedToolExecutionPort;
  outcomes: ManagedNodeOutcomeEvaluationPort;
  sandboxMode?(input: ManagedRunnerContext): SessionSandboxMode | Promise<SessionSandboxMode>;
  /**
   * Start the sandbox alongside model execution and gate sandbox operations
   * behind the readiness barrier for all host-side harnesses (ADR 0014).
   * Sandbox-placed harnesses (e.g. `acp-sandbox`) and `checkpoint_restore`
   * still wait at start for a prepared sandbox.
   */
  backgroundSandbox?: boolean;
  /**
   * @deprecated Use {@link backgroundSandbox}. Kept as a backward-compatible
   * alias/fallback when `backgroundSandbox` is omitted.
   */
  backgroundPiSandbox?: boolean;
  /** Optional bounded wait (ms) at the sandbox readiness barrier per operation. */
  sandboxReadinessTimeoutMs?: number;
  /** `runtimeGeneration` and `executionFence`: the allocation and execution this sandbox opens for. */
  buildSandbox(input: ManagedRunnerContext & {
    signal?: AbortSignal;
    allocationId?: string;
    runtimeGeneration?: string;
    executionFence?: SessionExecutionFence;
  }): Promise<SandboxExecutor>;
  /** Liveness probe used before reusing a warm sandbox and after a failed
   * sandbox operation. Default: the provider runtime Port's `status()`. */
  probeSandbox?(sandbox: SandboxExecutor): Promise<SandboxLiveness>;
  /** Provider lease renewed while a turn runs (ADR 0005 sandbox heartbeat).
   * After the turn the sandbox lives at most `ttlMs` idle; the next turn
   * then cold-restores. Omit to leave the provider's own lifetime alone. */
  sandboxLease?: { ttlMs: number; intervalMs?: number };
  /** Lost sandboxes replaced within one turn before it fails (default 3). */
  maxSandboxReplacements?: number;
  /** Optional checkpoint_restore workspace. Ordinary OSS mounts are a different strategy. */
  workspaceCheckpoints?: NodeManagedWorkspaceCheckpoints;
  prepareSandbox?(input: ManagedRunnerContext & {
    sandbox: SandboxExecutor;
    runtimeGeneration: string;
    signal?: AbortSignal;
    /** The execution this sandbox is acquired for; absent outside a claim. */
    executionFence?: SessionExecutionFence;
  }): Promise<void>;
  /** Refresh lightweight Session environment after preparation and on every
   * warm reuse, without restaging resources or rebuilding the sandbox. */
  refreshSandboxEnvironment?(input: ManagedRunnerContext & {
    sandbox: SandboxExecutor;
    /** The execution the sandbox serves; its relay pass binds to it (design §0.0 rule 10). */
    executionFence?: SessionExecutionFence;
    /** Cleanup receives the raw, allocation-bound sandbox after refresh drains. */
    registerCleanup(cleanup: (sandbox: SandboxExecutor) => Promise<void>): void;
  }): Promise<void>;
  /** Fenced turn barrier for provider-neutral writable state reconciliation. */
  /** Extra runtime-state check before reusing a warm sandbox (for example
   * shared Session outputs advanced by another replica). */
  isSandboxCurrent?(input: ManagedRunnerContext & { runtimeGeneration: string }): Promise<boolean>;
  synchronizeSandbox?(input: ManagedRunnerContext & {
    sandbox: SandboxExecutor;
    runtimeGeneration: string;
    executionFence: SessionExecutionFence;
  }): Promise<void>;
  /** A failed (not aborted) execution: replaces `synchronizeSandbox` so
   * nothing is published (design §0.0 rule 16). Omitted: synchronizeSandbox. */
  failSandbox?(input: ManagedRunnerContext & {
    sandbox: SandboxExecutor;
    runtimeGeneration: string;
    executionFence: SessionExecutionFence;
  }): Promise<void>;
  /** Runs after all terminal facts have committed, while the execution still
   * owns its existing fence. Suitable for immutable output publication. */
  afterExecution?(input: ManagedRunnerContext & {
    sandbox: SandboxExecutor;
    runtimeGeneration: string;
    executionFence: SessionExecutionFence;
  }): Promise<void>;
  buildModel(input: ManagedRunnerContext): Promise<HarnessContext["model"]>;
  /** List prices of the session's model card; null = unpriced. Session
   * budgets are enforced only when this AND `session.budget` are set. */
  resolveModelPricing?(input: ManagedRunnerContext): Promise<ModelPricing | null>;
  buildTools(
    input: ManagedRunnerContext & ManagedRunnerSubagentContext & { sandbox: SandboxExecutor },
  ): Promise<HarnessContext["tools"]>;
  disposeTools?(tools: HarnessContext["tools"]): Promise<void>;
  buildHarness(): HarnessInterface;
  buildHarnessContext(input: ManagedRunnerContext & ManagedRunnerSubagentContext & {
    /** Physical execution owner, never the child thread agent authorization. */
    executionSession?: Session;
    acceptedEvents: NodeManagedSessionRunnerAcceptInput["events"];
    executionFence?: SessionExecutionFence;
    sandbox: SandboxExecutor;
    runtime: ManagedNodeHarnessRuntime;
    model: HarnessContext["model"];
    tools: HarnessContext["tools"];
  }): Promise<HarnessContext>;
  clock: { now(): Date };
  ids: { nextEventId(): string };
  runtimeGenerations?: { next(): string };
  /** Durable CMA tool-request dispatch store & worker wake/cancel hooks. */
  toolDispatch?: {
    store: ToolRequestStorePort;
    parkAfterEnqueue?: boolean;
    onEnqueued?: (request: ToolRequest) => Promise<void> | void;
    cancelSession?: (scope: {
      workspaceId: string;
      sessionId: string;
      sessionThreadId?: string;
    }) => Promise<void> | void;
  };
}

function findLastMatching<T, S extends T>(
  values: readonly T[],
  predicate: (value: T) => value is S,
): S | undefined;
function findLastMatching<T>(
  values: readonly T[],
  predicate: (value: T) => boolean,
): T | undefined;
function findLastMatching<T>(
  values: readonly T[],
  predicate: (value: T) => boolean,
): T | undefined {
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = values[index];
    if (value !== undefined && predicate(value)) return value;
  }
  return undefined;
}

interface PendingSandboxDisposal {
  promise: Promise<void>;
  sandbox: SandboxExecutor;
  workspace?: ManagedWorkspaceState;
  failed: boolean;
  attempts: number;
  lastAttemptAtMs: number;
  lastError?: Error;
}

export interface NodeManagedSessionRunnerStateSnapshot {
  abortControllers: Array<{ workspaceId: string; sessionId: string; attemptId: string }>;
  startupAborts: Array<{ workspaceId: string; sessionId: string; attemptId: string }>;
  subagentExecutions: Array<{ workspaceId: string; sessionId: string; attemptId: string }>;
  activeToolFences: Array<{ workspaceId: string; sessionId: string; attemptId: string }>;
  sandboxes: Array<{ workspaceId: string; sessionId: string; attemptId?: string }>;
  pendingSandboxDisposals: Array<{
    workspaceId: string;
    sessionId: string;
    failed: boolean;
    attempts: number;
  }>;
}

export class DefaultNodeManagedSessionRunner
  implements NodeManagedSessionRunner
{
  private readonly sandboxRuntimes = new ScopedSessionMap<SessionSandboxRuntime>();
  private readonly sandboxes = new ScopedSessionMap<SandboxExecutor>();
  private readonly runtimeGenerations = new ScopedSessionMap<string>();
  private readonly sandboxConfigurationFingerprints = new ScopedSessionMap<string>();
  private readonly sandboxAttemptBindings = new ScopedSessionMap<string>();
  private readonly abortControllers = new AttemptScopedSessionMap<AbortController>();
  private readonly startupAborts = new AttemptScopedSessionMap<AbortController>();
  private readonly sandboxStarts = new ScopedSessionMap<{
    promise: Promise<void>;
    controller: AbortController;
    attemptId?: string;
  }>();
  private readonly subagentExecutions = new AttemptScopedSessionMap<ManagedNodeSubagents>();
  private readonly workspaces = new ScopedSessionMap<ManagedWorkspaceState>();
  private readonly activeToolFences = new ScopedSessionMap<{
    holderAttemptId: string;
    holderFence: SessionExecutionFence;
    entries: Map<string, SessionExecutionFence>;
  }>();
  private readonly pendingSandboxDisposals = new ScopedSessionMap<PendingSandboxDisposal>();
  private readonly sandboxRefreshes = new WeakMap<SandboxExecutor, {
    sandbox: SandboxExecutor;
    revoke: AbortController;
    pending?: Promise<void>;
    cleanups: Set<(sandbox: SandboxExecutor) => Promise<void>>;
  }>();

  constructor(
    private readonly dependencies: DefaultNodeManagedSessionRunnerDependencies,
  ) {}

  /** `lease_lost` means another owner will reclaim and re-run this execution:
   * the stale attempt must not tell the client its turn failed, and must
   * proactively unbind/tear down its local sandbox so two sandboxes cannot
   * coexist after takeover. */
  cancel(input: {
    workspaceId: string;
    sessionId: string;
    reason?: string;
    attemptId?: string;
  }): Promise<void> | void {
    const reason = input.reason ?? "cancelled";
    let matchedTurn = false;
    let matchedStartup = false;
    if (input.attemptId !== undefined) {
      const turnController = this.abortControllers.get(input, input.attemptId);
      if (turnController !== undefined) {
        matchedTurn = true;
        turnController.abort(reason);
      }
      const startController = this.startupAborts.get(input, input.attemptId);
      if (startController !== undefined) {
        matchedStartup = true;
        startController.abort(reason);
      } else if (reason === "lease_lost") {
        // An earlier completed text-only attempt may have left background
        // provisioning running for this session; abort it on lease takeover.
        const pendingStart = this.sandboxStarts.get(input);
        if (pendingStart !== undefined) {
          matchedStartup = true;
          pendingStart.controller.abort(reason);
        }
      }
    } else {
      const turnControllers = this.abortControllers.forSession(input);
      if (turnControllers !== undefined && turnControllers.size > 0) {
        matchedTurn = true;
        for (const controller of turnControllers.values()) controller.abort(reason);
      }
      const startControllers = this.startupAborts.forSession(input);
      if (startControllers !== undefined && startControllers.size > 0) {
        matchedStartup = true;
        for (const controller of startControllers.values()) controller.abort(reason);
      }
      const pendingStart = this.sandboxStarts.get(input);
      if (pendingStart !== undefined) {
        matchedStartup = true;
        pendingStart.controller.abort(reason);
      }
    }
    if (reason === "lease_lost" && !matchedTurn && !matchedStartup) {
      const boundAttemptId = this.sandboxAttemptBindings.get(input);
      if (
        this.sandboxes.has(input) &&
        (input.attemptId === undefined || boundAttemptId === undefined || boundAttemptId === input.attemptId)
      ) {
        return this.discardSandbox(input, { abortTurn: false }).catch(() => undefined);
      }
    }
  }

  /** Deterministically clear every attempt-scoped runner entry for `attemptId`. */
  cleanupAttempt(input: {
    workspaceId: string;
    sessionId: string;
    attemptId: string;
  }): void {
    this.abortControllers.delete(input, input.attemptId);
    this.startupAborts.delete(input, input.attemptId);
    this.subagentExecutions.delete(input, input.attemptId);
    clearNodeSessionBudgetGate(input.sessionId, input.attemptId);
    const toolGroup = this.activeToolFences.get(input);
    if (toolGroup !== undefined) {
      toolGroup.entries.delete(input.attemptId);
      if (toolGroup.entries.size === 0) {
        this.activeToolFences.delete(input);
      }
    }
  }

  /** Retry failed `pendingSandboxDisposals` until physical deletion clears the gate. */
  async retryPendingSandboxDisposals(): Promise<{
    attempted: number;
    cleared: number;
    remaining: number;
  }> {
    let attempted = 0;
    let cleared = 0;
    for (const [scope, entry] of [...this.pendingSandboxDisposals.entries()]) {
      if (!entry.failed) continue;
      attempted += 1;
      entry.failed = false;
      entry.attempts += 1;
      entry.lastAttemptAtMs = this.dependencies.clock.now().getTime();
      try {
        if (entry.workspace !== undefined && this.dependencies.workspaceCheckpoints !== undefined) {
          await entry.workspace.port.release({
            scope: entry.workspace.scope,
            fence: this.dependencies.workspaceCheckpoints.runtimeFence(
              entry.workspace.fence,
              entry.workspace.scope.environmentId,
            ),
            binding: entry.workspace.binding,
          }).catch(() => undefined);
        }
        await entry.sandbox.destroy?.();
        if (this.pendingSandboxDisposals.get(scope) === entry) {
          this.pendingSandboxDisposals.delete(scope);
        }
        cleared += 1;
      } catch (error) {
        entry.failed = true;
        entry.lastError = error instanceof Error ? error : new Error(String(error));
      }
    }
    return {
      attempted,
      cleared,
      remaining: this.pendingSandboxDisposals.size,
    };
  }

  /** Reconcile in-process runner maps against DB-owned attempts/sessions. */
  async reconcileOwnedAttempts(input: {
    ownedAttemptIds: ReadonlySet<string>;
    ownedSessionKeys: ReadonlySet<string>;
  }): Promise<{
    abortControllers: number;
    startupAborts: number;
    subagentExecutions: number;
    activeToolFences: number;
    orphanSandboxes: number;
    disposalsAttempted: number;
    disposalsCleared: number;
    disposalsRemaining: number;
  }> {
    let abortControllers = 0;
    let startupAborts = 0;
    let subagentExecutions = 0;
    let activeToolFences = 0;
    let orphanSandboxes = 0;

    for (const [key, controller] of [...this.abortControllers.entries()]) {
      if (!input.ownedAttemptIds.has(key.attemptId)) {
        controller.abort("lease_lost");
        if (this.abortControllers.deleteIf(key, key.attemptId, controller)) abortControllers += 1;
      }
    }
    for (const [key, controller] of [...this.startupAborts.entries()]) {
      if (!input.ownedAttemptIds.has(key.attemptId)) {
        controller.abort("lease_lost");
        if (this.startupAborts.deleteIf(key, key.attemptId, controller)) startupAborts += 1;
      }
    }
    for (const [key, subagents] of [...this.subagentExecutions.entries()]) {
      if (!input.ownedAttemptIds.has(key.attemptId)) {
        if (this.subagentExecutions.deleteIf(key, key.attemptId, subagents)) subagentExecutions += 1;
      }
    }
    for (const [scope, group] of [...this.activeToolFences.entries()]) {
      for (const attemptId of [...group.entries.keys()]) {
        if (!input.ownedAttemptIds.has(attemptId)) {
          group.entries.delete(attemptId);
          activeToolFences += 1;
        }
      }
      if (group.entries.size === 0) this.activeToolFences.delete(scope);
    }
    for (const [scope] of [...this.sandboxes.entries()]) {
      const sessionKey = `${scope.workspaceId}\u0000${scope.sessionId}`;
      if (
        !input.ownedSessionKeys.has(sessionKey) &&
        !this.activeToolFences.has(scope) &&
        !this.sandboxStarts.has(scope)
      ) {
        await this.discardSandbox(scope, { abortTurn: false }).catch(() => undefined);
        orphanSandboxes += 1;
      }
    }
    const disposals = await this.retryPendingSandboxDisposals();
    return {
      abortControllers,
      startupAborts,
      subagentExecutions,
      activeToolFences,
      orphanSandboxes,
      disposalsAttempted: disposals.attempted,
      disposalsCleared: disposals.cleared,
      disposalsRemaining: disposals.remaining,
    };
  }

  /** Snapshot of runner maps for diagnostics, reconciler, and fault-injection tests. */
  inspectState(): NodeManagedSessionRunnerStateSnapshot {
    const activeToolFences: Array<{ workspaceId: string; sessionId: string; attemptId: string }> = [];
    for (const [scope, group] of this.activeToolFences.entries()) {
      for (const attemptId of group.entries.keys()) {
        activeToolFences.push({ ...scope, attemptId });
      }
    }
    return {
      abortControllers: [...this.abortControllers.entries()].map(([key]) => key),
      startupAborts: [...this.startupAborts.entries()].map(([key]) => key),
      subagentExecutions: [...this.subagentExecutions.entries()].map(([key]) => key),
      activeToolFences,
      sandboxes: [...this.sandboxes.entries()].map(([scope]) => ({
        ...scope,
        ...(this.sandboxAttemptBindings.get(scope) !== undefined
          ? { attemptId: this.sandboxAttemptBindings.get(scope) }
          : {}),
      })),
      pendingSandboxDisposals: [...this.pendingSandboxDisposals.entries()].map(([scope, entry]) => ({
        ...scope,
        failed: entry.failed,
        attempts: entry.attempts,
      })),
    };
  }

  /** Returns only a prepared live runtime, scoped exactly like execution. */
  connectedSandbox(input: { workspaceId: string; sessionId: string }): SandboxExecutor | null {
    return this.sandboxes.get(input) ?? null;
  }

  /**
   * Execute one durable tool-worker operation against the Session's prepared
   * sandbox with liveness probing, crash replacement, lease heartbeat, and
   * attempt-fence guarding. Keeps all SandboxPort I/O inside the tool worker.
   */
  async executeToolWithSandbox<T>(input: {
    workspaceId: string;
    session: Session;
    environment: Environment;
    abortSignal: AbortSignal;
    executionFence?: SessionExecutionFence;
    fenceActive?: () => Promise<boolean>;
    run(sandbox: SandboxExecutor): Promise<T>;
  }): Promise<T> {
    const scope = { workspaceId: input.workspaceId, sessionId: input.session.id };
    let registeredAttemptId: string | undefined;
    if (input.executionFence !== undefined) {
      registeredAttemptId = input.executionFence.attemptId;
      const existingGroup = this.activeToolFences.get(scope);
      if (existingGroup !== undefined) {
        existingGroup.entries.set(registeredAttemptId, input.executionFence);
      } else {
        this.activeToolFences.set(scope, {
          holderAttemptId: registeredAttemptId,
          holderFence: input.executionFence,
          entries: new Map([[registeredAttemptId, input.executionFence]]),
        });
      }
    }
    const activeToolFence = () =>
      this.activeToolFences.get(scope)?.holderFence ?? input.executionFence ?? this.workspaces.get(scope)?.fence;
    const effectiveFence = activeToolFence();
    let stopHeartbeat: () => Promise<void> = async () => undefined;
    let closeRecovery: () => Promise<void> = async () => undefined;
    try {
      const expectedFingerprint = this.sandboxFingerprint(input);
      if (
        this.sandboxes.get(scope) === undefined
        || this.sandboxStarts.get(scope) !== undefined
        || this.sandboxConfigurationFingerprints.get(scope) !== expectedFingerprint
      ) {
        await this.beginSandboxStartup({
          ...scope,
          session: input.session,
          environment: input.environment,
          initialEvents: [],
          ...(effectiveFence !== undefined ? { executionFence: effectiveFence } : {}),
          signal: input.abortSignal,
        });
        if (input.abortSignal.aborted) throw abortedError(input.abortSignal);
        // A prior text-only turn may have been provisioning an older
        // resource/environment/image configuration when the tool worker joined it.
        if (this.sandboxConfigurationFingerprints.get(scope) !== expectedFingerprint) {
          await this.beginSandboxStartup({
            ...scope,
            session: input.session,
            environment: input.environment,
            initialEvents: [],
            ...(effectiveFence !== undefined ? { executionFence: effectiveFence } : {}),
            signal: input.abortSignal,
          });
        }
      } else {
        const existing = this.sandboxes.get(scope);
        if (existing !== undefined && await untilAborted(this.probe(existing), input.abortSignal) === "lost") {
          await this.replaceLostSandbox(
            {
              ...scope,
              session: input.session,
              environment: input.environment,
              initialEvents: [],
              events: [],
              historyEvents: [],
              ...(effectiveFence !== undefined ? { executionFence: effectiveFence } : {}),
              output: async () => undefined,
            },
            existing,
            input.abortSignal,
          );
        }
      }
      const rawSandbox = this.sandboxes.get(scope);
      if (rawSandbox === undefined) {
        throw new Error(`Session ${input.session.id} sandbox was not started for tool worker`);
      }
      const boundFence = activeToolFence();
      const activeWorkspace = this.workspaces.get(scope);
      if (activeWorkspace !== undefined && boundFence !== undefined) {
        activeWorkspace.fence = boundFence;
      }
      await this.refreshSandboxEnvironment(
        {
          workspaceId: input.workspaceId,
          session: input.session,
          environment: input.environment,
          ...(boundFence !== undefined ? { executionFence: boundFence } : {}),
        },
        rawSandbox,
        input.abortSignal,
      );
      const currentSandbox = () => this.sandboxes.get(scope) ?? rawSandbox;
      const recovery = withSandboxRecovery({
        current: currentSandbox,
        probe: (candidate) => this.probe(candidate),
        replace: (lost, cause) => {
          console.warn(`[managed-runner] session ${input.session.id}: tool-worker sandbox lost, replacing:`, cause);
          const replacementFence = activeToolFence();
          return this.replaceLostSandbox(
            {
              ...scope,
              session: input.session,
              environment: input.environment,
              initialEvents: [],
              events: [],
              historyEvents: [],
              ...(replacementFence !== undefined ? { executionFence: replacementFence } : {}),
              output: async () => undefined,
            },
            lost,
            input.abortSignal,
          );
        },
        maxReplacements: this.dependencies.maxSandboxReplacements,
      });
      closeRecovery = async () => { await recovery.close().catch(() => undefined); };
      if (this.dependencies.sandboxLease !== undefined) {
        stopHeartbeat = startSandboxHeartbeat(currentSandbox, {
          ...this.dependencies.sandboxLease,
          onRenewFailed: (renewed, error) => recovery.check(renewed, error),
        });
      }
      const guardedSandbox = withSandboxExecutionGuard(recovery.sandbox, {
        signal: input.abortSignal,
        ...(input.fenceActive !== undefined ? { isValid: input.fenceActive } : {}),
      });
      return await input.run(guardedSandbox);
    } finally {
      await closeRecovery();
      await stopHeartbeat();
      if (registeredAttemptId !== undefined) {
        const group = this.activeToolFences.get(scope);
        if (group !== undefined) {
          group.entries.delete(registeredAttemptId);
          if (group.entries.size === 0) {
            this.activeToolFences.delete(scope);
          } else if (group.holderAttemptId === registeredAttemptId) {
            const next = group.entries.entries().next().value;
            if (next !== undefined) {
              group.holderAttemptId = next[0];
              group.holderFence = next[1];
              const ws = this.workspaces.get(scope);
              if (ws !== undefined) ws.fence = next[1];
              const live = this.sandboxes.get(scope);
              if (live !== undefined) {
                await this.refreshSandboxEnvironment(
                  {
                    workspaceId: input.workspaceId,
                    session: input.session,
                    environment: input.environment,
                    executionFence: next[1],
                  },
                  live,
                  new AbortController().signal,
                ).catch(() => undefined);
              }
            }
          }
        }
      }
    }
  }

  async start(input: StartNodeManagedSessionRuntime): Promise<void> {
    const startup = this.beginSandboxStartup(input);
    if (this.canOverlapSandboxStartup(input)) {
      // Keep provisioning after a text-only turn finishes. A later sandbox
      // operation awaits startup (or retries it), while text can stream now.
      void startup.catch((error) => {
        console.warn(`[managed-runner] session ${input.sessionId}: background sandbox startup failed:`, error);
      });
      return;
    }
    await startup;
  }

  private isBackgroundSandboxEnabled(): boolean {
    return this.dependencies.backgroundSandbox !== undefined
      ? this.dependencies.backgroundSandbox
      : this.dependencies.backgroundPiSandbox === true;
  }

  private canOverlapSandboxStartup(input: ManagedRunnerContext): boolean {
    return this.isBackgroundSandboxEnabled()
      && !isSandboxPlacedHarness(input.session.agent.openma?.harness)
      && this.dependencies.workspaceCheckpoints === undefined;
  }

  private sandboxFingerprint(input: ManagedRunnerContext): string {
    return JSON.stringify({
      resources: input.session.resources,
      skills: input.session.agent.skills,
      environment: input.environment.config,
      // A different catalog image needs a different sandbox, like packages.
      sandboxImage: input.environment.openma?.sandboxImage ?? null,
    });
  }

  private async beginSandboxStartup(
    input: StartNodeManagedSessionRuntime,
    foreignRetriesRemaining = 2,
  ): Promise<void> {
    const callerAttemptId = input.executionFence?.attemptId;
    const pending = this.sandboxStarts.get(input);
    if (pending !== undefined) {
      const joined = input.signal === undefined
        ? pending.promise
        : untilAborted(pending.promise, input.signal);
      try {
        await joined;
        return;
      } catch (error) {
        // A prior turn's background startup may fail once that turn settles
        // its execution fence. When a different active attempt (e.g. a durable
        // tool worker or subsequent turn) joined it, retry with this caller's
        // own execution fence instead of inheriting the stale attempt's failure.
        if (
          foreignRetriesRemaining > 0
          && !input.signal?.aborted
          && pending.attemptId !== callerAttemptId
          && this.sandboxes.get(input) === undefined
        ) {
          return this.beginSandboxStartup(input, foreignRetriesRemaining - 1);
        }
        throw error;
      }
    }
    const controller = new AbortController();
    const entry: {
      promise: Promise<void>;
      controller: AbortController;
      attemptId?: string;
    } = {
      promise: Promise.resolve(),
      controller,
      ...(callerAttemptId !== undefined ? { attemptId: callerAttemptId } : {}),
    };
    const promise = this.startSandbox(input, controller).finally(() => {
      if (this.sandboxStarts.get(input) === entry) this.sandboxStarts.delete(input);
    });
    entry.promise = promise;
    this.sandboxStarts.set(input, entry);
    return promise;
  }

  private async startSandbox(
    input: StartNodeManagedSessionRuntime,
    startup: AbortController,
  ): Promise<void> {
    const unlinkParent = linkAbort(input.signal, startup);
    const signal = startup.signal;
    const startupAttemptKey = input.executionFence?.attemptId ?? `start_${randomUUID()}`;
    this.startupAborts.set(input, startupAttemptKey, startup);
    const existingAtStart = this.sandboxes.get(input);
    try {
      if (signal.aborted) throw abortedError(signal);
      this.assertSandboxDisposed(input);
      const fingerprint = this.sandboxFingerprint(input);
      const existing = existingAtStart;
      if (this.dependencies.workspaceCheckpoints !== undefined && input.executionFence === undefined) {
        throw new Error("Managed workspace checkpoint_restore requires a Session Execution fence");
      }
      const trusted = this.dependencies.workspaceCheckpoints === undefined || this.workspaces.get(input)?.trusted === true;
      let reusable = existing !== undefined
        && this.sandboxConfigurationFingerprints.get(input) === fingerprint
        && trusted;
      if (reusable && this.dependencies.isSandboxCurrent !== undefined) {
        reusable = await untilAborted(this.dependencies.isSandboxCurrent({
          workspaceId: input.workspaceId, session: input.session, environment: input.environment,
          runtimeGeneration: this.runtimeGenerations.get(input)!,
        }), signal);
      }
      // A warm sandbox may have been reclaimed by its provider since the last
      // turn (lifetime expiry, eviction). Never hand a lost sandbox to a turn.
      if (reusable && existing !== undefined) {
        reusable = await untilAborted(this.probe(existing), signal) !== "lost";
      }
      if (reusable && existing !== undefined) {
        try {
          await this.refreshSandboxEnvironment(input, existing, signal);
        } catch (error) {
          const failure = signal.aborted ? abortedError(signal) : error;
          // A successful status probe does not prove the command channel works.
          // Fail this start explicitly; only a later attempt may cold-restore.
          if (this.sandboxes.get(input) === existing) {
            await this.discardSandbox(input, { abortTurn: false }).catch(() => undefined);
          }
          throw failure;
        }
        const boundAttemptId = this.activeToolFences.get(input)?.holderAttemptId ?? input.executionFence?.attemptId;
        if (boundAttemptId !== undefined) {
          this.sandboxAttemptBindings.set(input, boundAttemptId);
        }
        return;
      }
      if (existing !== undefined) {
        await untilAborted(this.discardSandbox(input, { abortTurn: false }).catch(() => undefined), signal);
      }
      const acquired = await this.acquireSandbox(input, signal);
      this.installSandbox(input, acquired, fingerprint, input.executionFence?.attemptId);
    } catch (error) {
      if (
        isLeaseLostAbortSignal(signal) &&
        existingAtStart !== undefined &&
        this.sandboxes.get(input) === existingAtStart
      ) {
        await this.discardSandbox(input, { abortTurn: false }).catch(() => undefined);
      }
      throw error;
    } finally {
      unlinkParent();
      this.startupAborts.deleteIf(input, startupAttemptKey, startup);
    }
  }

  private assertSandboxDisposed(input: { workspaceId: string; sessionId: string }): void {
    if (this.pendingSandboxDisposals.get(input) !== undefined) {
      throw new Error("Sandbox cleanup is incomplete; refusing to reacquire the Session resource");
    }
  }

  private async refreshSandboxEnvironment(
    context: ManagedRunnerContext & { executionFence?: SessionExecutionFence },
    sandbox: SandboxExecutor,
    signal: AbortSignal,
  ): Promise<void> {
    if (isNoEnvironmentSandbox(sandbox)) return;
    let refresh = this.sandboxRefreshes.get(sandbox);
    if (refresh === undefined) {
      const revoke = new AbortController();
      refresh = {
        sandbox: withSandboxExecutionGuard(sandbox, { isValid: () => !revoke.signal.aborted }),
        revoke, cleanups: new Set(),
      };
      this.sandboxRefreshes.set(sandbox, refresh);
    }
    // While durable tool workers hold active tool-request leases on this
    // Session's sandbox, never let a concurrent model turn's soon-to-settle
    // execution fence clobber the active tool-worker fence bound on the sandbox.
    const activeToolHolder = this.activeToolFences.get({
      workspaceId: context.workspaceId,
      sessionId: context.session.id,
    })?.holderFence;
    const effectiveContext = activeToolHolder !== undefined
      && context.executionFence !== undefined
      && context.executionFence.attemptId !== activeToolHolder.attemptId
      ? { ...context, executionFence: activeToolHolder }
      : context;
    // Keep proxy identity stable for sandbox-local credential lifecycle state.
    const unlink = linkAbort(signal, refresh.revoke);
    const pending = Promise.resolve().then(async () => {
      if (signal.aborted) throw abortedError(signal);
      await this.dependencies.refreshSandboxEnvironment?.({
        ...effectiveContext, sandbox: refresh.sandbox,
        registerCleanup: (cleanup) => { refresh.cleanups.add(cleanup); },
      });
      if (signal.aborted) throw abortedError(signal);
      await applyEnvironmentPlainEnv(refresh.sandbox, effectiveContext.environment);
    });
    refresh.pending = pending;
    try {
      await untilAborted(pending, signal);
    } finally {
      unlink();
    }
  }

  private probe(sandbox: SandboxExecutor): Promise<SandboxLiveness> {
    return (this.dependencies.probeSandbox ?? probeSandboxLiveness)(sandbox);
  }

  /** Acquire a sandbox, restore the canonical workspace and prepare Session
   * inputs. A sandbox is exposed only after all of it succeeded. */
  private async acquireSandbox(
    input: Pick<StartNodeManagedSessionRuntime, "workspaceId" | "sessionId" | "session" | "environment" | "executionFence">,
    signal: AbortSignal,
  ): Promise<AcquiredSandbox> {
    this.assertSandboxDisposed(input);
    const runtimeGeneration = this.dependencies.runtimeGenerations?.next()
      ?? `runtime_${randomUUID()}`;
    const context = { workspaceId: input.workspaceId, session: input.session, environment: input.environment };
    const runtime = new SessionSandboxRuntime({
      mode: () => this.dependencies.sandboxMode?.(context) ?? "sandbox",
      create: () => {
        if (signal.aborted) throw abortedError(signal);
        return this.dependencies.buildSandbox({ ...context, signal, runtimeGeneration,
          ...(this.dependencies.workspaceCheckpoints === undefined ? {} : { allocationId: runtimeGeneration }),
          ...(input.executionFence === undefined ? {} : { executionFence: input.executionFence }),
        });
      },
      prepare: async (sandbox) => {
        if (signal.aborted) throw abortedError(signal);
        await this.dependencies.prepareSandbox?.({
          ...context,
          sandbox,
          runtimeGeneration,
          signal,
          ...(input.executionFence === undefined ? {} : { executionFence: input.executionFence }),
        });
        if (signal.aborted) throw abortedError(signal);
        await this.refreshSandboxEnvironment({
          ...context,
          ...(input.executionFence === undefined ? {} : { executionFence: input.executionFence }),
        }, sandbox, signal);
      },
    });
    const allocation = runtime.acquire();
    const sandbox = await untilAborted(allocation, signal, async (created) => {
      await created.destroy?.().catch(() => undefined);
    });
    let workspace: ManagedWorkspaceState | undefined;
    let restoredFromMs: number | null = null;
    try {
      const checkpoints = this.dependencies.workspaceCheckpoints;
      if (checkpoints !== undefined) {
        const fence = input.executionFence!;
        const scope = {
          workspaceId: input.workspaceId,
          environmentId: input.environment.id,
          sessionId: input.sessionId,
          workId: fence.executionId,
        };
        const active = await untilAborted(checkpoints.active(scope), signal);
        restoredFromMs = active?.publishedAtMs ?? null;
        const port = checkpoints.port(sandbox);
        const runtimeFence = checkpoints.runtimeFence(fence, scope.environmentId);
        const binding = await untilAborted(port.materialize({
          scope, fence: runtimeFence, strategy: "checkpoint_restore",
          activeCheckpoint: active?.candidate ?? null,
          idempotencyKey: runtimeGeneration,
          signal,
        }), signal);
        workspace = { port, binding, scope, fence, activeId: active?.candidate.id ?? null, trusted: true };
        // A missing/corrupt published archive is a hard failure. Session
        // inputs and the harness must never observe an empty replacement.
        await untilAborted(port.attach({
          scope, fence: runtimeFence, strategy: "checkpoint_restore", binding,
          sandbox: { provider: "node", runtimeId: runtimeGeneration },
          signal,
        }), signal);
      }
      await untilAborted(runtime.prepare(), signal);
    } catch (error) {
      await this.disposeSandbox(input, sandbox, workspace).catch(() => undefined);
      throw error;
    }
    return { sandbox, runtime, workspace, runtimeGeneration, restoredFromMs };
  }

  private installSandbox(
    input: { workspaceId: string; sessionId: string },
    acquired: AcquiredSandbox,
    fingerprint: string,
    attemptId?: string,
  ): void {
    if (acquired.workspace !== undefined) this.workspaces.set(input, acquired.workspace);
    else this.workspaces.delete(input);
    this.sandboxRuntimes.set(input, acquired.runtime);
    this.sandboxes.set(input, acquired.sandbox);
    this.runtimeGenerations.set(input, acquired.runtimeGeneration);
    this.sandboxConfigurationFingerprints.set(input, fingerprint);
    if (attemptId !== undefined) this.sandboxAttemptBindings.set(input, attemptId);
    else this.sandboxAttemptBindings.delete(input);
  }

  /** ADR 0005 "Sandbox disappears": reacquire, restore the last committed
   * workspace and continue the turn from its in-process event history. */
  private async replaceLostSandbox(
    input: NodeManagedSessionRunnerAcceptInput,
    lost: SandboxExecutor,
    signal: AbortSignal,
  ): Promise<string> {
    if (this.sandboxes.get(input) !== lost) return "";
    const fingerprint = this.sandboxConfigurationFingerprints.get(input) ?? "";
    const previousWorkspace = this.workspaces.get(input);
    await this.disposeSandbox(input, lost, previousWorkspace).catch(() => undefined);
    const acquired = await this.acquireSandbox(input, signal);
    if (signal.aborted) {
      await this.disposeSandbox(input, acquired.sandbox, acquired.workspace).catch(() => undefined);
      throw abortedError(signal);
    }
    // Until this turn reaches its barrier the replacement is as dirty as every
    // sandbox a turn has written to.
    if (acquired.workspace !== undefined) acquired.workspace.trusted = false;
    this.installSandbox(input, acquired, fingerprint, input.executionFence?.attemptId);
    const root = await workspaceRootOf(acquired.sandbox);
    if (acquired.workspace === undefined) {
      // The Session sandbox core started it from its latest snapshot (design §0.0b A.4).
      const restored = (acquired.sandbox as { restoredFromSnapshot?(): boolean }).restoredFromSnapshot?.() === true;
      return restored
        ? `${root} is back to its latest snapshot; files changed after that are gone.`
        : `Files created in ${root} before the restart are gone.`;
    }
    return acquired.restoredFromMs === null
      ? `${root} is back to its initial state; files created before the restart are gone.`
      : `${root} is back to its state as of ${new Date(acquired.restoredFromMs).toISOString().slice(0, 19).replace("T", " ")} UTC; files created after that are gone.`;
  }

  async stop(input: StopNodeManagedSessionRuntime): Promise<void> {
    const startControllers = this.startupAborts.forSession(input);
    if (startControllers !== undefined) {
      for (const controller of startControllers.values()) controller.abort();
    }
    const pendingStart = this.sandboxStarts.get(input);
    pendingStart?.controller.abort();
    await this.dependencies.toolDispatch?.cancelSession?.({
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
    });
    await pendingStart?.promise.catch(() => undefined);
    await this.discardSandbox(input);
  }

  /**
   * @param abortTurn cancel the Session turn that owns `abortControllers`.
   * Sandbox startup passes `false`: with `backgroundSandbox` the turn is
   * already running and is the caller awaiting this startup, so cancelling it
   * here would abort the very turn that is waiting for the sandbox.
   */
  private async discardSandbox(
    input: { workspaceId: string; sessionId: string },
    options: { abortTurn?: boolean } = {},
  ): Promise<void> {
    if (options.abortTurn !== false) {
      const turnControllers = this.abortControllers.forSession(input);
      if (turnControllers !== undefined) {
        for (const controller of turnControllers.values()) controller.abort();
      }
      this.abortControllers.deleteSession(input);
    }
    const workspace = this.workspaces.get(input);
    this.workspaces.delete(input);
    const sandbox = this.sandboxes.get(input);
    this.sandboxes.delete(input);
    this.sandboxRuntimes.delete(input);
    this.runtimeGenerations.delete(input);
    this.sandboxConfigurationFingerprints.delete(input);
    this.sandboxAttemptBindings.delete(input);
    await this.disposeSandbox(input, sandbox, workspace);
  }

  private async disposeSandbox(
    input: { workspaceId: string; sessionId: string },
    sandbox: SandboxExecutor | undefined,
    workspace?: ManagedWorkspaceState,
  ): Promise<void> {
    const refresh = sandbox === undefined ? undefined : this.sandboxRefreshes.get(sandbox);
    refresh?.revoke.abort();
    const release = async () => {
      if (workspace === undefined) return;
      // Release only the old binding; the published blob is immutable.
      await workspace.port.release({
        scope: workspace.scope,
        fence: this.dependencies.workspaceCheckpoints!.runtimeFence(workspace.fence, workspace.scope.environmentId),
        binding: workspace.binding,
      });
    };
    const previous = this.pendingSandboxDisposals.get(input);
    let entry: PendingSandboxDisposal | undefined = previous;
    let destroy: Promise<void>;
    if (previous !== undefined && !previous.failed) {
      destroy = previous.promise;
    } else if (sandbox !== undefined) {
      let physicallyDeleted = false;
      const nextEntry: PendingSandboxDisposal = {
        promise: Promise.resolve(),
        sandbox,
        ...(workspace !== undefined ? { workspace } : {}),
        failed: false,
        attempts: (previous?.attempts ?? 0) + 1,
        lastAttemptAtMs: this.dependencies.clock.now().getTime(),
      };
      destroy = (async () => {
        // Revocation blocks late calls, but an already-started provider call may
        // still finish. Drain refresh before deleting a deterministic resource.
        await refresh?.pending?.catch(() => undefined);
        try {
          if (refresh !== undefined) {
            const cleanups = await Promise.allSettled([...refresh.cleanups].map((cleanup) => cleanup(sandbox)));
            for (const result of cleanups) if (result.status === "rejected") throw result.reason;
          }
        } finally {
          await sandbox.destroy?.();
          physicallyDeleted = true;
        }
      })();
      nextEntry.promise = destroy;
      entry = nextEntry;
      this.pendingSandboxDisposals.set(input, nextEntry);
      const settleDisposal = (error?: Error) => {
        // Ancillary cleanup errors still reach the caller, but a successful
        // physical deletion cannot threaten the next allocation.
        if (physicallyDeleted && this.pendingSandboxDisposals.get(input) === nextEntry) {
          this.pendingSandboxDisposals.delete(input);
        } else if (!physicallyDeleted) {
          nextEntry.failed = true;
          nextEntry.lastError = error;
        }
      };
      void destroy.then(
        () => settleDisposal(),
        (error) => settleDisposal(error instanceof Error ? error : new Error(String(error))),
      );
    } else {
      destroy = Promise.resolve();
    }
    void entry;
    // Bound the caller's wait, not the provider lifecycle. Keep the allocation
    // gate closed until deletion succeeds, including after timeout or rejection.
    const cleanup = new AbortController();
    const timeout = setTimeout(() => cleanup.abort(), 5_000);
    try {
      const results = await untilAborted(Promise.allSettled([release(), destroy]), cleanup.signal);
      if (results === undefined) throw new Error("Sandbox cleanup timed out");
      for (const result of results) {
        if (result.status === "rejected") throw result.reason;
      }
    } finally {
      clearTimeout(timeout);
    }
  }

  async accept(input: NodeManagedSessionRunnerAcceptInput): Promise<void> {
    const turnInput = classifyTurnInput(input.events);
    if (turnInput.type === "interrupt") {
      // Abort live model turns AND cancel durable worker requests for this session.
      const activeControllers = this.abortControllers.forSession(input);
      const hadActiveController = activeControllers !== undefined && activeControllers.size > 0;
      if (activeControllers !== undefined) {
        for (const controller of activeControllers.values()) {
          controller.abort(INTERRUPT_REQUESTED);
        }
      }
      await this.dependencies.toolDispatch?.cancelSession?.({
        workspaceId: input.workspaceId,
        sessionId: input.sessionId,
      });
      // If the session was parked running on durable worker calls (no active
      // local model turn), close the interrupted running turn with idle end_turn.
      let interruptedParkedWorker = false;
      if (!hadActiveController) {
        const incomingIds = new Set(input.events.map((candidate) => candidate.id));
        const priorPrimaryWire = asWireEvents(
          input.historyEvents
            .filter((candidate) => managedEventThread(candidate) === "sthr_primary" && !incomingIds.has(candidate.id))
            .map((candidate) => encodeRuntimeHistoryEvent(candidate)),
        );
        const priorProjection = new IncrementalWireProjection({
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
        });
        const priorOpen = priorProjection.openCalls(priorPrimaryWire);
        if (priorOpen.workerIds.length > 0 || priorOpen.heldIds.length > 0) {
          interruptedParkedWorker = true;
          const clock = (this.dependencies.sessionClocks ?? processSessionClocks)
            .forSession(input.workspaceId, input.sessionId);
          await input.output({
            id: this.dependencies.ids.nextEventId(),
            type: "session.status_idle",
            stop_reason: { type: "end_turn" },
            processed_at: clock.stampIso(this.dependencies.clock.now().getTime()),
          });
          const existingSandbox = this.sandboxes.get(input);
          const existingGen = this.runtimeGenerations.get(input);
          if (
            existingSandbox !== undefined
            && existingGen !== undefined
            && input.executionFence !== undefined
            && this.dependencies.synchronizeSandbox !== undefined
          ) {
            await this.dependencies.synchronizeSandbox({
              workspaceId: input.workspaceId,
              session: input.session,
              environment: input.environment,
              sandbox: existingSandbox,
              runtimeGeneration: existingGen,
              executionFence: input.executionFence,
            }).catch(() => undefined);
          }
        }
      }
      if (hadActiveController || interruptedParkedWorker) {
        const startControllers = this.startupAborts.forSession(input);
        if (startControllers !== undefined) {
          for (const controller of startControllers.values()) {
            controller.abort(INTERRUPT_REQUESTED);
          }
        }
        this.sandboxStarts.get(input)?.controller.abort(INTERRUPT_REQUESTED);
      }
      return;
    }
    const event = turnInput.trigger;
    if (input.committedTerminal !== undefined && input.executionFence !== undefined) {
      await this.finishCommittedExecution(input, input.executionFence, input.committedTerminal);
      return;
    }
    const batchWire = asWireEvents(input.events.map((candidate) => encodeRuntimeSessionEvent(candidate) as { type?: string }));
    const priorWire = () => asWireEvents(input.historyEvents
      .filter((candidate) => !input.laterAnswerEventIds?.has(candidate.id))
      .map((candidate) => encodeRuntimeHistoryEvent(candidate)));
    // Admission accepts custom results without checking the call exists. A
    // batch that answers only calls this Session never made has nothing to
    // resume: running it would sample the model for a turn nobody asked for.
    if (answersOnlyUnknownCalls(batchWire, priorWire)) return;
    const answers = planRequiresActionAnswers(batchWire, priorWire);
    if (answers.type === "no_effect") return;
    const remainingAfterAnswers = answers.remaining;
    const deferred = this.canOverlapSandboxStartup(input);
    // Unallocated placeholder kept only until the readiness barrier resolves a
    // real prepared sandbox; non-sandbox turns never allocate a provider resource.
    const unallocated: SandboxExecutor = {
      exec: async () => { throw new Error("Sandbox has not been acquired"); },
      readFile: async () => { throw new Error("Sandbox has not been acquired"); },
      writeFile: async () => { throw new Error("Sandbox has not been acquired"); },
    };
    const rawSandbox = this.sandboxes.get(input) ?? (deferred ? unallocated : undefined);
    if (rawSandbox === undefined) {
      throw new Error(`Session ${input.sessionId} sandbox was not started`);
    }
    const runtimeGeneration = this.runtimeGenerations.get(input)
      ?? (deferred ? `pending_${randomUUID()}` : undefined);
    if (runtimeGeneration === undefined) {
      throw new Error(`Session ${input.sessionId} runtime generation was not started`);
    }
    const checkpointService = this.dependencies.workspaceCheckpoints;
    const workspace = this.workspaces.get(input);
    if (checkpointService !== undefined) {
      if (input.executionFence === undefined || workspace === undefined) {
        throw new Error("Managed workspace checkpoint_restore requires a prepared fenced sandbox");
      }
      const current = await checkpointService.active(workspace.scope);
      if (current?.candidate.id !== (workspace.activeId ?? undefined)) {
        // Another replica published since this sandbox was prepared. Never
        // execute against a stale workspace; a new sandbox must cold-restore.
        await this.discardSandbox(input);
        throw new Error("Managed workspace checkpoint changed; reacquire the sandbox");
      }
    }
    // Until the turn, Memory/output sync and due checkpoints all settle,
    // a replacement attempt must cold-restore rather than reuse dirty bytes.
    if (workspace !== undefined) workspace.trusted = false;
    const attemptKey = input.executionFence?.attemptId ?? `local_${randomUUID()}`;
    if (input.executionFence !== undefined && this.sandboxes.has(input)) {
      this.sandboxAttemptBindings.set(input, attemptKey);
    }
    const exit = await Effect.runPromiseExit(
      Effect.scoped(
        Effect.gen(this, function* () {
          const abortController = yield* Effect.acquireRelease(
            Effect.sync(() => {
              const controller = new AbortController();
              this.abortControllers.set(input, attemptKey, controller);
              return controller;
            }),
            (controller) => Effect.sync(() => {
              this.abortControllers.deleteIf(input, attemptKey, controller);
              clearNodeSessionBudgetGate(input.session.id, attemptKey);
              this.subagentExecutions.delete(input, attemptKey);
            }),
          );
          yield* Effect.tryPromise({
            try: () => this.runAcceptedTurn({
              input,
              event,
              remainingAfterAnswers,
              deferred,
              rawSandbox,
              runtimeGeneration,
              checkpointService,
              workspace,
              attemptKey,
              abortController,
            }),
            catch: (error) => error,
          });
        }),
      ),
    );
    if (Exit.isSuccess(exit)) return;
    const failure = Cause.failureOption(exit.cause);
    if (Option.isSome(failure)) throw failure.value;
    throw Cause.squash(exit.cause);
  }

  private async runAcceptedTurn(params: {
    input: NodeManagedSessionRunnerAcceptInput;
    event: NodeManagedSessionRunnerAcceptInput["events"][number];
    remainingAfterAnswers: string[] | null;
    deferred: boolean;
    rawSandbox: SandboxExecutor;
    runtimeGeneration: string;
    checkpointService: NodeManagedWorkspaceCheckpoints | undefined;
    workspace: ManagedWorkspaceState | undefined;
    attemptKey: string;
    abortController: AbortController;
  }): Promise<void> {
    const {
      input,
      event,
      remainingAfterAnswers,
      deferred,
      rawSandbox,
      runtimeGeneration,
      checkpointService,
      workspace,
      attemptKey,
      abortController,
    } = params;
    // The Node execution worker owns the durable fence and cancels this
    // controller when renewal fails. The guard keeps provider calls from a
    // stale runner from continuing after that cancellation; canonical frame
    // writes are fenced separately by DefaultNodeManagedSessionRuntimeDriver.
    // Tools see a sandbox that survives the provider reclaiming the real one:
    // a lost sandbox is replaced (workspace restored from the last checkpoint)
    // and only the operations that hit the loss fail, explicitly.
    const currentSandbox = () => this.sandboxes.get(input) ?? rawSandbox;
    // Verified turn-scoped lifecycle state machine (`spec/protocols/node_turn_lifecycle.ilvm`).
    const lifecycle = new NodeTurnLifecycleController(deferred);
    const recovery = withSandboxRecovery({
      current: currentSandbox,
      probe: (candidate) => this.probe(candidate),
      replace: (lost, cause) => {
        console.warn(`[managed-runner] session ${input.sessionId}: sandbox lost, replacing:`, cause);
        return this.replaceLostSandbox(input, lost, abortController.signal);
      },
      maxReplacements: this.dependencies.maxSandboxReplacements,
      onGiveUp: (error) => {
        console.warn(`[managed-runner] session ${input.sessionId}: ${error.message}`, error.cause);
        // Provider recovery owns this failure. Each affected tool receives its
        // error; it cannot revoke the independent Session execution lease.
        lifecycle.markSandboxLostIfActive();
      },
    });
    const useDurableToolDispatch = this.dependencies.toolDispatch !== undefined
      && !isSandboxPlacedHarness(input.session.agent.openma?.harness);
    let stopHeartbeat: () => Promise<void> = async () => undefined;
    const beginHeartbeat = () => {
      if (this.dependencies.sandboxLease === undefined || !lifecycle.tryStartHeartbeat()) return;
      stopHeartbeat = startSandboxHeartbeat(currentSandbox, {
        ...this.dependencies.sandboxLease,
        onRenewFailed: (renewed, error) => recovery.check(renewed, error),
      });
    };
    if (!deferred && !useDurableToolDispatch) beginHeartbeat();
    const guardedSandbox = input.executionFence === undefined
      ? recovery.sandbox
      : withSandboxExecutionGuard(recovery.sandbox, {
          signal: abortController.signal,
          isValid: this.dependencies.isExecutionFenceActive === undefined ? undefined
            : () => this.dependencies.isExecutionFenceActive!(input.executionFence!),
        });
    const ensureSandbox = async (signal?: AbortSignal): Promise<SandboxExecutor> => {
      const waitSignal = signal ?? abortController.signal;
      if (lifecycle.isTurnClosedOrClosing || waitSignal.aborted || abortController.signal.aborted) {
        throw abortedError(waitSignal.aborted ? waitSignal : abortController.signal);
      }
      const expectedFingerprint = this.sandboxFingerprint(input);
      const alreadyReady =
        this.sandboxes.get(input) !== undefined
        && this.sandboxStarts.get(input) === undefined
        && this.sandboxConfigurationFingerprints.get(input) === expectedFingerprint;
      if (!alreadyReady) {
        await this.beginSandboxStartup({
          ...input,
          signal: waitSignal,
        });
        if (lifecycle.isTurnClosedOrClosing || waitSignal.aborted || abortController.signal.aborted) {
          throw abortedError(waitSignal.aborted ? waitSignal : abortController.signal);
        }
        // A prior text-only turn may still have been preparing an older
        // resource/environment/image snapshot when this turn began.
        if (this.sandboxConfigurationFingerprints.get(input) !== expectedFingerprint) {
          await this.beginSandboxStartup({ ...input, signal: waitSignal });
        }
      }
      if (lifecycle.isTurnClosedOrClosing || waitSignal.aborted || abortController.signal.aborted) {
        throw abortedError(waitSignal.aborted ? waitSignal : abortController.signal);
      }
      const live = this.sandboxes.get(input);
      if (live === undefined) {
        throw new Error(`Session ${input.sessionId} sandbox was not started`);
      }
      if (
        input.executionFence !== undefined
        && this.sandboxAttemptBindings.get(input) !== input.executionFence.attemptId
      ) {
        await this.refreshSandboxEnvironment(
          {
            workspaceId: input.workspaceId,
            session: input.session,
            environment: input.environment,
            executionFence: input.executionFence,
          },
          live,
          waitSignal,
        );
        if (lifecycle.isTurnClosedOrClosing || waitSignal.aborted || abortController.signal.aborted) {
          throw abortedError(waitSignal.aborted ? waitSignal : abortController.signal);
        }
        this.sandboxAttemptBindings.set(input, input.executionFence.attemptId);
      }
      lifecycle.markSandboxReadyIfDeferred();
      if (!useDurableToolDispatch) beginHeartbeat();
      return guardedSandbox;
    };
    const isWorkspaceRootPending = () =>
      deferred && (this.sandboxes.get(input) === undefined || this.sandboxStarts.get(input) !== undefined);
    const readinessBarrier = deferred
      ? withSandboxReadinessBarrier({
          ensureReady: ensureSandbox,
          current: () => (
            this.sandboxes.get(input) !== undefined
            && this.sandboxStarts.get(input) === undefined
            && this.sandboxConfigurationFingerprints.get(input) === this.sandboxFingerprint(input)
              ? guardedSandbox
              : undefined
          ),
          signal: abortController.signal,
          ...(this.dependencies.sandboxReadinessTimeoutMs !== undefined
            ? { timeoutMs: this.dependencies.sandboxReadinessTimeoutMs }
            : {}),
        })
      : null;
    const sandbox: SandboxExecutor = readinessBarrier === null
      ? guardedSandbox
      : new Proxy(readinessBarrier.sandbox, {
          get(target, prop, receiver) {
            if (prop === DISPATCHER_WORKSPACE_ROOT_UNKNOWN) {
              return isWorkspaceRootPending() ? true : undefined;
            }
            const value = Reflect.get(target, prop, receiver);
            return typeof value === "function" ? value.bind(target) : value;
          },
          has(target, prop) {
            if (prop === DISPATCHER_WORKSPACE_ROOT_UNKNOWN) {
              return isWorkspaceRootPending();
            }
            return Reflect.has(target, prop);
          },
        });
    const dispatcherSandbox: SandboxExecutor = useDurableToolDispatch
      ? toDispatcherForbiddenSandbox(sandbox, { workspaceRootPending: isWorkspaceRootPending })
      : sandbox;
    const primaryToolDispatcher = useDurableToolDispatch
      ? new ToolRequestDispatcher({
          store: this.dependencies.toolDispatch!.store,
          workspaceId: input.workspaceId,
          sessionId: input.sessionId,
          sessionThreadId: "sthr_primary",
          parkAfterEnqueue: this.dependencies.toolDispatch!.parkAfterEnqueue ?? true,
          now: () => this.dependencies.clock.now().toISOString(),
          onEnqueued: this.dependencies.toolDispatch!.onEnqueued,
        })
      : undefined;
    const primaryHistoryEvents = input.historyEvents.filter(
      (event) =>
        managedEventThread(event) === "sthr_primary"
        && !input.laterAnswerEventIds?.has(event.id),
    );
    const priorPrimaryWire = asWireEvents(
      primaryHistoryEvents.map((candidate) => encodeRuntimeHistoryEvent(candidate)),
    );
    const runtime = new ManagedNodeHarnessRuntime({
      initialEvents: input.initialEvents,
      events: primaryHistoryEvents,
      sandbox: dispatcherSandbox,
      ...(primaryToolDispatcher !== undefined ? { toolDispatcher: primaryToolDispatcher } : {}),
      abortSignal: abortController.signal,
      output: input.output,
      clock: this.dependencies.clock,
      ids: this.dependencies.ids,
      sessionScope: { workspaceId: input.workspaceId, sessionId: input.sessionId },
      sessionClocks: this.dependencies.sessionClocks,
      ...(input.takeSteeringInputs !== undefined && { takeSteeringInputs: input.takeSteeringInputs }),
      ...(input.markProgress !== undefined && { markProgress: input.markProgress }),
      usage: input.session.usage,
    });
    const parkedStill = (remainingAfterAnswers?.length ?? 0) > 0;
    const batchHasWorkerResult = input.events.some((candidate) => candidate.type === "user.tool_result");
    const alreadyRunning = isLastPrimaryStatusRunning(priorPrimaryWire);
    if (!parkedStill && (!useDurableToolDispatch || (!batchHasWorkerResult && !alreadyRunning))) {
      runtime.broadcastProducedEvent({ type: "session.status_running" });
      lifecycle.ensureRunningEmitted();
    }
    let budgetGate: SessionBudgetGate | null = null as SessionBudgetGate | null;
    let turnTools: HarnessContext["tools"] | undefined;
    const turnProjection = new IncrementalWireProjection({
      workspaceId: input.workspaceId,
      sessionId: input.sessionId,
    });
    try {
      // Materialize canonical `agent.tool_result` / `agent.mcp_tool_result`
      // (and dispatched-uncertain warnings) for incoming durable worker
      // `user.tool_result` receipts through the shared HarnessRuntime.broadcast port.
      if (batchHasWorkerResult) {
        const useTypes = new Map<string, string>();
        for (const candidate of primaryHistoryEvents) {
          if (candidate.type === "agent.tool_use" || candidate.type === "agent.mcp_tool_use") {
            useTypes.set(candidate.id, candidate.type);
          }
        }
        for (const incoming of input.events) {
          if (incoming.type !== "user.tool_result") continue;
          const useType = useTypes.get(incoming.toolUseId);
          if (!useType) continue;
          const stored = await this.dependencies.toolDispatch?.store.find({
            requestId: `${input.sessionId}:tool:${incoming.toolUseId}`,
          });
          emitWorkerToolResult(runtime, {
            family: toolResultFamilyForUseType(useType),
            toolUseId: incoming.toolUseId,
            content: incoming.content,
            isError: incoming.isError === true,
            outcome: stored?.result?.outcome,
          });
        }
      }

      const context = {
        workspaceId: input.workspaceId,
        session: input.session,
        environment: input.environment,
      };
      const policy = await this.dependencies.subagentPolicy?.(context);
      let subagentContext: ManagedRunnerSubagentContext = {};
      if (policy?.enabled && this.dependencies.subagentThreads !== undefined) {
        const subagents = new ManagedNodeSubagents({
          ...context,
          parentThreadId: "sthr_primary",
          sandbox,
          abortSignal: abortController.signal,
          executionFence: input.executionFence,
          historyEvents: input.historyEvents,
          threads: this.dependencies.subagentThreads,
          policy,
          ...(useDurableToolDispatch
            ? {
                toolDispatcherForThread: (threadId: string) =>
                  new ToolRequestDispatcher({
                    store: this.dependencies.toolDispatch!.store,
                    workspaceId: input.workspaceId,
                    sessionId: input.sessionId,
                    sessionThreadId: threadId,
                    parkAfterEnqueue: false,
                    pollIntervalMs: 10,
                    now: () => this.dependencies.clock.now().toISOString(),
                    onEnqueued: this.dependencies.toolDispatch!.onEnqueued,
                  }),
              }
            : {}),
          resolveSession: this.dependencies.resolveSubagentSession === undefined ? undefined :
            (request) => this.dependencies.resolveSubagentSession!({ ...context, request }),
          run: async ({ session, runtime: childRuntime, sandbox: childSandbox, acceptedEvents }) => {
            const childContext = { ...context, session };
            const childDispatcherSandbox = useDurableToolDispatch
              ? toDispatcherForbiddenSandbox(childSandbox, { workspaceRootPending: isWorkspaceRootPending })
              : childSandbox;
            let childTools: HarnessContext["tools"] | undefined;
            try {
              const model = await this.dependencies.buildModel(childContext);
              childTools = await this.dependencies.buildTools({ ...childContext, sandbox: childDispatcherSandbox });
              const harnessContext = await this.dependencies.buildHarnessContext({
                ...childContext, executionSession: input.session, acceptedEvents, executionFence: input.executionFence, sandbox: childDispatcherSandbox,
                runtime: childRuntime, model, tools: childTools,
              });
              // One session egress meter: child model calls are gated and
              // recorded by the same gate instance as the parent's.
              harnessContext.budget = childRuntime.turnBudgetGate;
              await this.dependencies.buildHarness().run(harnessContext);
            } finally {
              if (childTools !== undefined) await this.dependencies.disposeTools?.(childTools);
            }
          },
          output: input.output,
          ...(input.markProgress !== undefined ? { markProgress: input.markProgress } : {}),
          clock: this.dependencies.clock,
          ids: this.dependencies.ids,
        });
        this.subagentExecutions.set(input, attemptKey, subagents);
        subagentContext = {
          subagents,
          delegateToAgent: (agentId, message) => subagents.delegate({ agentId, message }),
        };
      }
      const toolsPromise = this.dependencies
        .buildTools({ ...context, ...subagentContext, sandbox: dispatcherSandbox })
        .then((tools) => {
          turnTools = tools;
          return tools;
        });
      const [model, tools] = await Promise.all([
        this.dependencies.buildModel(context),
        toolsPromise,
      ]);

      const batchConfirmations = new Set(input.events.filter(event => event.type === "user.tool_confirmation").map(event => event.id));
      const consumed = answeredToolCallIds(asWireEvents(input.historyEvents
        .filter(candidate => !batchConfirmations.has(candidate.id))
        .map(candidate => encodeRuntimeHistoryEvent(candidate))));
      for (const event of input.events) {
        if (event.type !== "user.tool_confirmation") continue;
        if (consumed.has(event.toolUseId)) continue;
        consumed.add(event.toolUseId);
        const toolUse = findLastMatching(
          input.historyEvents,
          (candidate): candidate is ManagedNodeConfirmableToolUse =>
            (candidate.type === "agent.tool_use" ||
              candidate.type === "agent.mcp_tool_use") &&
            candidate.id === event.toolUseId,
        );
        if (toolUse === undefined) {
          throw new Error(
            `Tool use ${event.toolUseId} was not found in session history`,
          );
        }
        const family = toolResultFamilyForUseType(toolUse.type);
        if (event.result === "deny") {
          emitDeniedToolConfirmation(runtime, {
            family,
            toolUseId: toolUse.id,
            denyMessage: event.denyMessage,
          });
          continue;
        }
        // Approved built-in and MCP tool confirmations dispatch through the
        // durable tool worker (never executed synchronously in the model runner).
        if (
          useDurableToolDispatch
          && primaryToolDispatcher !== undefined
          && (toolUse.type === "agent.tool_use" || toolUse.type === "agent.mcp_tool_use")
          && !isHostOrchestrationTool(tools[toolUse.name])
        ) {
          const outcome = await executeConfirmedToolViaBroadcast({
            port: runtime,
            family,
            toolUseId: toolUse.id,
            toolName: toolUse.name,
            args: toolUse.input,
            tool: tools[toolUse.name],
            capability: resolveToolCapability(tools[toolUse.name], toolUse.input),
            dispatcher: primaryToolDispatcher,
            signal: abortController.signal,
            onPendingDispatch: () => {
              runtime.pendingDispatches.push(toolUse.id);
            },
            onDispatchedUnknown: (id) => requestUnknownToolRetry(runtime, id),
          });
          if (outcome === "dispatched") {
            lifecycle.ensureConfirmedWorkerDispatched();
          }
          continue;
        }
        const result = await this.dependencies.confirmedTools.execute({
          workspaceId: input.workspaceId,
          session: input.session,
          environment: input.environment,
          sandbox,
          confirmation: event,
          toolUse,
          abortSignal: abortController.signal,
        });
        if (result.outcome === "dispatched_unknown") requestUnknownToolRetry(runtime, toolUse.id);
        emitToolResult(runtime, {
          family,
          toolUseId: toolUse.id,
          content: result.content,
          isError: result.isError || result.outcome === "dispatched_unknown",
          normalizeEventContent: true,
        });
      }

      const openBeforeHarness = turnProjection.openCalls(
        asWireEvents(runtime.history.getEvents()),
      );
      const workerOpenBefore = useDurableToolDispatch && (
        openBeforeHarness.workerIds.length > 0 || openBeforeHarness.heldIds.length > 0 || lifecycle.isDispatchedConfirmedWorker
      );
      const clientOpenBefore = parkedStill || (useDurableToolDispatch && openBeforeHarness.clientIds.length > 0);
      const shouldRunHarness = !workerOpenBefore && !clientOpenBefore && !parkUnknownToolRetry(runtime);
      if (useDurableToolDispatch) {
        if (
          shouldRunHarness &&
          batchHasWorkerResult &&
          openBeforeHarness.turnCustomIds.length > 0 &&
          !hasRequiresActionIdleInCurrentTurn(asWireEvents(runtime.history.getEvents()))
        ) {
          // Parity with CMA: when every custom tool in a mixed batch was answered
          // early while a durable worker call was still running, record the
          // requires_action boundary before resuming the model.
          runtime.broadcastProducedEvent({
            type: "session.status_idle",
            stopReason: { type: "requires_action", eventIds: openBeforeHarness.turnCustomIds },
          });
          runtime.broadcastProducedEvent({ type: "session.status_running" });
          lifecycle.ensureRunningEmitted();
        } else if (!lifecycle.isRunningEmitted && !alreadyRunning && (shouldRunHarness || lifecycle.isDispatchedConfirmedWorker)) {
          runtime.broadcastProducedEvent({ type: "session.status_running" });
          lifecycle.ensureRunningEmitted();
        }
      }

      const runHarness = async (): Promise<void> => {
        const harnessContext = await this.dependencies.buildHarnessContext({
          ...context,
          ...subagentContext,
          executionSession: input.session,
          acceptedEvents: input.events,
          executionFence: input.executionFence,
          sandbox: dispatcherSandbox,
          runtime,
          model,
          tools,
        });
        if (harnessContext.budget === undefined) {
          // Application gate opener; the Node ListCostPicoStore persists
          // session.usage.list_cost_pico and publishes each save.
          harnessContext.budget = await openSessionBudgetGate({
            session: input.session,
            pricing: async () => await this.dependencies.resolveModelPricing?.(context) ?? null,
            store: {
              load: (): string | null => input.session.usage?.list_cost_pico ?? null,
              save: (list_cost_pico: string): void => {
                const usage = { ...runtime.usageSnapshot(), list_cost_pico };
                if (input.session.usage) {
                  input.session.usage.list_cost_pico = list_cost_pico;
                } else {
                  input.session.usage = { list_cost_pico };
                }
                runtime.broadcastProducedEvent({ type: "session.usage", usage });
              },
            },
          });
        }
        budgetGate = harnessContext.budget ?? null;
        runtime.setBudgetGate(budgetGate);
        subagentContext.subagents?.setBudgetGate?.(budgetGate);
        // Harness-in-sandbox inference-proxy meters via the same gate, keyed by attempt.
        registerNodeSessionBudgetGate(
          input.session.id,
          budgetGate,
          attemptKey,
          this.dependencies.clock.now().getTime(),
        );
        const retry = this.dependencies.harnessRetry ?? TURN_RETRY;
        const result = await runTurnAttempts({
          run: () => this.dependencies.buildHarness().run(harnessContext),
          agentEventCount: () => runtime.agentEventCount,
          isCancelled: () => abortController.signal.aborted,
          classify: nodeTurnFailureClass,
          retry,
          signal: abortController.signal,
          events: nodeTurnFailureEvents(runtime),
          describe: (error) => error.message,
        });
        if (result.type === "completed") return;
        if (result.type === "exhausted") {
          lifecycle.ensureFailureReported();
        }
        throw result.error;
      };
      const hasParkedWorkerCalls = (): boolean => {
        if (!useDurableToolDispatch) return false;
        const wire = asWireEvents(runtime.history.getEvents());
        const closed = toolResultIds(wire);
        const openNow = turnProjection.openCalls(wire);
        return openNow.workerIds.length > 0
          || openNow.heldIds.length > 0
          || runtime.pendingDispatches.some((id) => !closed.has(id));
      };
      const activeOutcome = !shouldRunHarness
        ? null
        : event.type === "user.define_outcome"
          ? { event, initialIteration: 0 }
          : (event.type === "user.tool_result"
            || event.type === "user.tool_confirmation"
            || event.type === "user.custom_tool_result")
            ? findActiveManagedOutcome(runtime.getApplicationHistoryEvents())
            : null;
      let executionLostError: SessionExecutionLostError | undefined;
      const isNodeLeaseLost = (err?: Error): boolean =>
        err instanceof SessionExecutionLostError || abortController.signal.reason === "lease_lost";

      const turnResult = await runSessionTurn({
        fenceGeneration: Math.max(1, input.executionFence?.generation ?? 1),
        signal: abortController.signal,
        isLeaseLost: isNodeLeaseLost,
        outcome: {
          active: activeOutcome !== null,
          initialIteration: activeOutcome?.initialIteration ?? 0,
          maxIterations: clampOutcomeMaxIterations(activeOutcome?.event.maxIterations),
        },
        runPreflight: async () => {
          if (!shouldRunHarness) {
            if (workerOpenBefore) {
              return {
                outcome: "parked_worker",
                workerCallCount: Math.max(
                  1,
                  openBeforeHarness.workerIds.length + openBeforeHarness.heldIds.length + (lifecycle.isDispatchedConfirmedWorker ? 1 : 0),
                ),
                clientCallCount: openBeforeHarness.clientIds.length,
              };
            }
            return {
              outcome: "client_action",
              clientCallCount: Math.max(
                1,
                (remainingAfterAnswers?.length ?? 0) + openBeforeHarness.clientIds.length + runtime.pendingConfirmations.length,
              ),
            };
          }
          return { outcome: "ready" };
        },
        callModel: async () => {
          try {
            await runHarness();
          } catch (error) {
            if (error instanceof SessionExecutionLostError) {
              executionLostError = error;
              throw error;
            }
            if (abortController.signal.reason === "lease_lost") {
              throw error;
            }
            const errObj = error instanceof Error ? error : new Error(String(error));
            if (abortController.signal.reason === INTERRUPT_REQUESTED || abortController.signal.aborted) {
              return { outcome: "cancelled", error: errObj };
            }
            return { outcome: "fatal_error", error: errObj, alreadyReported: lifecycle.isFailureReported };
          }
          if (hasParkedWorkerCalls()) {
            const wire = asWireEvents(runtime.history.getEvents());
            const closed = toolResultIds(wire);
            const openNow = turnProjection.openCalls(wire);
            const workerCount = Math.max(
              1,
              openNow.workerIds.length + openNow.heldIds.length + runtime.pendingDispatches.filter((id) => !closed.has(id)).length,
            );
            return {
              outcome: "tool_calls",
              workerCallCount: workerCount,
              clientCallCount: openNow.clientIds.length + runtime.pendingConfirmations.length,
            };
          }
          const openNow = useDurableToolDispatch
            ? turnProjection.openCalls(asWireEvents(runtime.history.getEvents()))
            : null;
          const clientParkedCount =
            runtime.pendingConfirmations.length
            + (remainingAfterAnswers?.length ?? 0)
            + (openNow?.clientIds.length ?? 0);
          if (clientParkedCount > 0) {
            return { outcome: "client_action", clientCallCount: clientParkedCount };
          }
          if (budgetGate?.reached === true) {
            return { outcome: "end_turn", budgetExhausted: true };
          }
          return { outcome: "end_turn" };
        },
        evaluateOutcome: async () => {
          if (
            activeOutcome === null
            || hasParkedWorkerCalls()
            || runtime.pendingConfirmations.length > 0
            || (remainingAfterAnswers?.length ?? 0) > 0
          ) {
            return { result: "satisfied" };
          }
          try {
            await this.evaluateOutcome({
              input,
              event: activeOutcome.event,
              initialIteration: activeOutcome.initialIteration,
              runtime,
              sandbox,
              budgetGate: () => budgetGate,
              runHarness,
              isParkedOnWorker: hasParkedWorkerCalls,
              abortSignal: abortController.signal,
            });
          } catch (error) {
            if (error instanceof OutcomeAuthorityLostError) {
              executionLostError = new SessionExecutionLostError("process_exited");
              throw executionLostError;
            }
            if (error instanceof SessionExecutionLostError) {
              executionLostError = error;
            }
            throw error;
          }
          if (hasParkedWorkerCalls()) {
            return { result: "parked_worker", parkedWorkerCount: 1, clientActionCount: 0 };
          }
          if (abortController.signal.reason === INTERRUPT_REQUESTED || abortController.signal.aborted) {
            return { result: "interrupted" };
          }
          return { result: "satisfied" };
        },
        persistEvents: async () => undefined,
        settleClaim: async () => undefined,
      });

      if (turnResult.disposition === "lease_lost") {
        if (executionLostError !== undefined || turnResult.error instanceof SessionExecutionLostError) {
          throw executionLostError ?? turnResult.error;
        }
        throw turnResult.error ?? abortedError(abortController.signal);
      }
      if (turnResult.disposition === "cancelled") {
        if (abortController.signal.reason !== INTERRUPT_REQUESTED && turnResult.error !== undefined) {
          if (turnResult.errorAlreadyReported) lifecycle.ensureFailureReported();
          throw turnResult.error;
        }
        await recovery.close();
        lifecycle.interruptTurn();
      } else if (turnResult.disposition === "retries_exhausted") {
        if (turnResult.errorAlreadyReported) lifecycle.ensureFailureReported();
        throw turnResult.error ?? new Error("Turn execution failed");
      } else {
        // The turn's sandbox work is done. A sandbox replaced after the agent's
        // last operation took this turn's unpublished changes with it, and the
        // agent was never told: the turn must not end as if they existed.
        const unreported = await recovery.close();
        if (unreported !== null) {
          runtime.broadcastProducedEvent({ type: "session.warning", source: "sandbox.persistence",
            message: `The environment restarted after the agent's last step. ${unreported} Unpublished changes may have been lost.` });
        }
        lifecycle.completeTurn();
      }
    } catch (error) {
      if (error instanceof SessionExecutionLostError) {
        lifecycle.loseLease();
        abortController.abort("lease_lost");
        throw error;
      }
      await recovery.close();
      if (abortController.signal.reason === INTERRUPT_REQUESTED) {
        // Official CMA: user.interrupt "pauses agent execution and returns
        // control to the user" (BetaManagedAgentsUserInterruptEvent). It is
        // not an execution error (no session.error type covers it) and not
        // retries_exhausted ("repeated errors exhausted the retry budget");
        // the turn ends idle end_turn, as on Cloudflare.
        lifecycle.interruptTurn();
      } else if (abortController.signal.reason === "lease_lost") {
        lifecycle.loseLease();
        throw error;
      } else {
        // The turn may have produced side effects (tool calls), so it is not
        // retried automatically: CMA semantics for a dead turn are `exhausted`.
        if (!lifecycle.isFailureReported) {
          lifecycle.ensureFailureReported();
          reportTurnFailure(
            { type: "exhausted" },
            sessionErrorMessage(error, "turn.execution"),
            nodeTurnFailureEvents(runtime),
          );
        }
        lifecycle.failTurn();
        throw new SessionRetriesExhaustedError(
          sessionErrorMessage(error, "turn.execution"),
        );
      }
    } finally {
      lifecycle.settleIfActive(abortController.signal);
      const runFailed = lifecycle.isFailedOrLeaseLost;
      const interrupted = lifecycle.isInterrupted;
      let finalizationError: Error | undefined;
      let persistenceError: Error | undefined;
      // An interrupted or fenced-out turn is not a failed one.
      const executionFailed = runFailed && !abortController.signal.aborted;
      const subagents = this.subagentExecutions.get(input, attemptKey);
      try {
        if (runFailed) abortController.abort();
        await subagents?.drain();
      } catch (error) {
        finalizationError = new Error(sessionErrorMessage(error, "subagents.drain"), { cause: error });
      } finally {
        if (subagents !== undefined) {
          this.subagentExecutions.deleteIf(input, attemptKey, subagents);
        }
      }
      try {
        if (turnTools !== undefined) {
          await this.dependencies.disposeTools?.(turnTools);
        }
      } catch (error) {
        finalizationError = new Error(sessionErrorMessage(error, "tools.dispose"), { cause: error });
      }
      const historyAfterRunWire = asWireEvents(runtime.history.getEvents());
      const openAfterRun = turnProjection.openCalls(historyAfterRunWire);
      const closedAfterRun = toolResultIds(historyAfterRunWire);
      const pendingDispatches = new Set(runtime.pendingDispatches);
      const parkedOnWorker = useDurableToolDispatch && !runFailed && !interrupted &&
        finalizationError === undefined &&
        (openAfterRun.workerIds.length > 0 ||
          openAfterRun.heldIds.length > 0 ||
          runtime.pendingDispatches.some((id) => !closedAfterRun.has(id)));
      try {
        if (
          !parkedOnWorker &&
          lifecycle.sandboxState === "Deferred" &&
          !runFailed &&
          !interrupted &&
          !abortController.signal.aborted &&
          batchHasWorkerResult &&
          this.sandboxes.get(input) !== undefined
        ) {
          await ensureSandbox(abortController.signal);
        }
        const barrier = executionFailed
          ? this.dependencies.failSandbox ?? this.dependencies.synchronizeSandbox
          : this.dependencies.synchronizeSandbox;
        if (
          !parkedOnWorker &&
          lifecycle.sandboxState === "Ready" &&
          input.executionFence !== undefined &&
          barrier !== undefined
        ) {
          const executionFence = input.executionFence;
          await this.sandboxRuntimes.get(input)?.withSandbox(async () => {
            await barrier.call(this.dependencies, {
              workspaceId: input.workspaceId,
              session: input.session,
              environment: input.environment,
              sandbox: currentSandbox(),
              runtimeGeneration: this.runtimeGenerations.get(input) ?? runtimeGeneration,
              executionFence,
            });
          });
        }
      } catch (error) {
        persistenceError = new Error(sessionErrorMessage(error, "sandbox.turn_end"), { cause: error });
      }
      // Turn completion is a safe point: all harness/subagent activity has
      // drained. The interval is a target between such points, not a timer
      // that snapshots files while tools are still writing.
      // A lost sandbox replaced mid-turn brings its own workspace binding.
      const turnWorkspace = this.workspaces.get(input) ?? workspace;
      if (!parkedOnWorker && !runFailed && finalizationError === undefined && persistenceError === undefined && checkpointService !== undefined && turnWorkspace !== undefined && input.executionFence !== undefined) {
        const workspace = turnWorkspace;
        try {
          const active = await checkpointService.active(workspace.scope);
          if (active?.candidate.id !== (workspace.activeId ?? undefined)) {
            throw new Error("Managed workspace checkpoint changed during execution");
          }
          if (checkpointService.due(active)) {
            const fence = input.executionFence;
            const candidate = await workspace.port.checkpoint({
              scope: { ...workspace.scope, workId: fence.executionId },
              fence: checkpointService.runtimeFence(fence, workspace.scope.environmentId),
              strategy: "checkpoint_restore", binding: workspace.binding,
              sandbox: { provider: "node", runtimeId: this.runtimeGenerations.get(input) ?? runtimeGeneration },
              idempotencyKey: `${fence.executionId}-${fence.attemptId}`,
              signal: abortController.signal,
            });
            if (!await checkpointService.publish({ fence, candidate, expectedId: workspace.activeId })) {
              throw new Error("Managed workspace checkpoint lost its Session Execution fence or canonical pointer");
            }
            workspace.activeId = candidate.id;
          }
        } catch (error) {
          persistenceError = new Error(sessionErrorMessage(error, "workspace.checkpoint"), { cause: error });
        }
      }
      const leaseLost = lifecycle.isLeaseLost || abortController.signal.reason === "lease_lost";
      // Execution completion and artifact durability are separate. When the
      // provider is confirmed lost after the turn completed, the turn stands:
      // keep the runtime/dirty publication state for retry, expose the
      // failure, and never replay a consumed model turn because an upload
      // failed. A persistence failure on a sandbox that is not confirmed lost
      // is a failed finalization (exhausted).
      let persistenceProviderLost = false;
      let lostAtPersistence: SandboxExecutor | undefined;
      if (persistenceError !== undefined && !leaseLost) {
        const persisted = currentSandbox();
        // Loss is the provider's verdict: reported by an operation (the cause
        // chain) or confirmed by a probe now. Only a confirmed-lost runtime
        // is uninstalled; one that answers again stays for the next turn.
        // A probe that fails is not a confirmed loss.
        const confirmedLost = lifecycle.sandboxState === "Lost"
          || await this.probe(persisted).then(liveness => liveness === "lost", () => false);
        persistenceProviderLost = confirmedLost || isSandboxLossError(persistenceError);
        if (confirmedLost) lostAtPersistence = persisted;
        if (persistenceProviderLost) {
          runtime.broadcastProducedEvent({ type: "session.warning", source: "sandbox.persistence",
            message: sessionErrorMessage(persistenceError, "turn.persistence") });
        } else {
          runtime.broadcastProducedEvent({ type: "session.error", error: {
            type: "unknown_error", message: sessionErrorMessage(persistenceError, "turn.finalization"), retryStatus: "exhausted",
          } });
        }
      }
      if (finalizationError !== undefined && !runFailed && !leaseLost) {
        runtime.broadcastProducedEvent({
          type: "session.error",
          error: {
            type: "unknown_error",
            message: sessionErrorMessage(finalizationError, "turn.finalization"),
            retryStatus: "exhausted",
          },
        });
      }
      if (!leaseLost && !parkedOnWorker) {
        const failed = runFailed || finalizationError !== undefined || (persistenceError !== undefined && !persistenceProviderLost);
        const clientConfirmations = runtime.pendingConfirmations.filter((id) => !pendingDispatches.has(id));
        const parkIds = failed || interrupted ? [] : stillPending(
          [
            ...(parkedStill ? remainingAfterAnswers! : []),
            ...(useDurableToolDispatch ? openAfterRun.clientIds : []),
            ...clientConfirmations,
          ],
          historyAfterRunWire,
        );
        if (failed) {
          runtime.broadcastProducedEvent({ type: "session.status_idle", stopReason: { type: "retries_exhausted" } });
        } else {
          finishTurn({ parkedOnClient: parkIds.length > 0, budgetReached: budgetGate?.reached === true }, {
            requiresAction: () => {
              runtime.broadcastProducedEvent({ type: "session.status_idle", stopReason: { type: "requires_action", eventIds: parkIds } });
            },
            // Thread idle → usage → session idle (budget_reached). Usage
            // source on Node: the primary runtime's meter.
            budgetReached: () => {
              for (const event of budgetReachedStopEvents({
                agentName: input.session.agent.name,
                sessionThreadId: "sthr_primary",
                usage: runtime.usageSnapshot(),
                budget: budgetGate!.maxListCost,
              })) {
                runtime.broadcastProducedEvent(event);
              }
            },
            endTurn: () => {
              runtime.broadcastProducedEvent({ type: "session.status_idle", stopReason: { type: "end_turn" } });
            },
          });
        }
      }
      try {
        await runtime.drain();
        if (!parkedOnWorker && lifecycle.sandboxState === "Ready" && persistenceError === undefined && input.executionFence !== undefined) {
          await this.dependencies.afterExecution?.({
            workspaceId: input.workspaceId,
            session: input.session,
            environment: input.environment,
            sandbox: currentSandbox(),
            runtimeGeneration: this.runtimeGenerations.get(input) ?? runtimeGeneration,
            executionFence: input.executionFence,
          });
        }
      } finally {
        clearNodeSessionBudgetGate(input.session.id, attemptKey);
        // ADR 0005: keep the sandbox lease through drain, checkpoint and
        // output publication, not only while the harness runs.
        await lifecycle.closeTurn(stopHeartbeat);
        this.abortControllers.deleteIf(input, attemptKey, abortController);
        // On lease_lost, proactively discard/unbind the local sandbox owned by
        // this attempt so two sandboxes cannot coexist after takeover.
        const currentHeld = this.sandboxes.get(input);
        const boundAttempt = this.sandboxAttemptBindings.get(input);
        const ownsCurrentSandbox = currentHeld !== undefined && (
          boundAttempt === attemptKey ||
          (boundAttempt === undefined && currentHeld === rawSandbox)
        );
        if (leaseLost && ownsCurrentSandbox) {
          await this.discardSandbox(input, { abortTurn: false }).catch(() => undefined);
        } else if (lostAtPersistence !== undefined && currentHeld === lostAtPersistence) {
          // A runtime confirmed lost is not a prepared live runtime: uninstall
          // it so the next turn acquires a replacement restored from the last
          // committed workspace instead of reporting the dead one as connected.
          await this.discardSandbox(input, { abortTurn: false }).catch(() => undefined);
        }
      }
      if (finalizationError !== undefined && !runFailed) {
        throw finalizationError;
      }
      if (persistenceError !== undefined && !persistenceProviderLost && !runFailed && !abortController.signal.aborted) {
        throw persistenceError;
      }
      const finalWorkspace = this.workspaces.get(input);
      if (finalWorkspace !== undefined && !runFailed && persistenceError === undefined && !abortController.signal.aborted) {
        finalWorkspace.trusted = true;
      }
    }
  }

  /** The `user.define_outcome` grader loop (#545 §0.7: one implementation in
   * @open-managed-agents/session-outcomes). Node supplies the per-iteration
   * evaluation Port, the persisted span events and the revision turn. The
   * history snapshot is taken before each start span so the evaluator judges
   * the turn, not its own spans. Node keeps no outcome state across turns. */
  private async evaluateOutcome(turn: {
    input: NodeManagedSessionRunnerAcceptInput;
    event: ManagedNodeDefinedOutcome;
    initialIteration?: number;
    runtime: ManagedNodeHarnessRuntime;
    sandbox: SandboxExecutor;
    budgetGate(): SessionBudgetGate | null;
    runHarness(): Promise<void>;
    isParkedOnWorker(): boolean;
    abortSignal: AbortSignal;
  }): Promise<void> {
    const { input, event, runtime } = turn;
    let lastStartId: string | null = null;
    const isParentAuthorityCurrent =
      input.executionFence !== undefined && this.dependencies.isExecutionFenceActive !== undefined
        ? () => this.dependencies.isExecutionFenceActive!(input.executionFence!)
        : undefined;
    const resolveEvaluatorSandbox = async (): Promise<SandboxExecutor | null | undefined> => {
      if (this.dependencies.sandboxMode !== undefined) {
        const mode = await this.dependencies.sandboxMode({
          workspaceId: input.workspaceId,
          session: input.session,
          environment: input.environment,
        });
        if (mode === "none") return null;
      }
      const live = this.sandboxes.get(input);
      if (live !== undefined) {
        if (isNoEnvironmentSandbox(live)) return null;
        if (typeof live.exec === "function" && typeof live.readFile === "function") {
          return turn.sandbox;
        }
        return undefined;
      }
      return turn.sandbox;
    };
    const outcomes = createSessionOutcomes<SessionEventView[]>({
      snapshot: () => runtime.getApplicationHistoryEvents(),
      evaluator: {
        prepare: async ({ outcome }) => ({
          type: "ready",
          outcome,
          evaluator: {
            evaluate: async ({ iteration, abortSignal, snapshot }) => {
              const resolvedSandbox = await resolveEvaluatorSandbox();
              const activeBudgetGate = turn.budgetGate();
              let meteredViaSteps = false;
              const onStepUsage = activeBudgetGate !== null
                ? (stepUsage: SpanModelUsageView) => {
                    meteredViaSteps = true;
                    completeModelEgress(activeBudgetGate, spanUsageToTokenUsage(stepUsage));
                  }
                : undefined;
              const evaluation = await this.dependencies.outcomes.evaluate({
                workspaceId: input.workspaceId,
                session: input.session,
                environment: input.environment,
                outcome: event,
                historyEvents: snapshot ?? [],
                iteration,
                abortSignal,
                ...(resolvedSandbox !== undefined ? { sandbox: resolvedSandbox } : {}),
                ...(isParentAuthorityCurrent !== undefined ? { isParentAuthorityCurrent } : {}),
                ...(onStepUsage !== undefined ? { onStepUsage } : {}),
              });
              if (activeBudgetGate !== null && !meteredViaSteps && hasSpanTokens(evaluation.usage)) {
                completeModelEgress(activeBudgetGate, spanUsageToTokenUsage(evaluation.usage));
              }
              return {
                result: evaluation.result,
                explanation: evaluation.explanation,
                ...(evaluation.evidence !== undefined ? { evidence: evaluation.evidence } : {}),
                ...(evaluation.completeness !== undefined ? { completeness: evaluation.completeness } : {}),
                usage: {
                  input_tokens: evaluation.usage.inputTokens,
                  output_tokens: evaluation.usage.outputTokens,
                  cache_creation_input_tokens: evaluation.usage.cacheCreationInputTokens,
                  cache_read_input_tokens: evaluation.usage.cacheReadInputTokens,
                },
              };
            },
          },
        }),
      },
      events: {
        evaluationStarted: ({ outcomeId, iteration }) => {
          lastStartId = runtime.broadcastProducedEvent({
            type: "span.outcome_evaluation_start",
            outcomeId,
            iteration,
          });
          return { startEventId: lastStartId };
        },
        evaluationOngoing: ({ outcomeId, iteration }) => {
          runtime.broadcastProducedEvent({
            type: "span.outcome_evaluation_ongoing",
            outcomeId,
            iteration,
          });
        },
        evaluationEnded: ({ verdict, started }) => {
          // The Node end span requires a start link; a verdict without its
          // own start span (crashed revision) links the last evaluation.
          const startId = started?.startEventId ?? lastStartId;
          if (startId === null) return;
          runtime.broadcastProducedEvent({
            type: "span.outcome_evaluation_end",
            outcomeId: verdict.outcomeId,
            outcomeEvaluationStartId: startId,
            iteration: verdict.iteration,
            result: verdict.result,
            explanation: verdict.explanation,
            usage: {
              cacheCreationInputTokens: verdict.usage?.cache_creation_input_tokens ?? 0,
              cacheReadInputTokens: verdict.usage?.cache_read_input_tokens ?? 0,
              inputTokens: verdict.usage?.input_tokens ?? 0,
              outputTokens: verdict.usage?.output_tokens ?? 0,
            },
          });
        },
      },
      progress: { persist: () => undefined },
      revision: {
        revise: async ({ feedback }) => {
          runtime.appendOutcomeFeedback(feedback);
          await turn.runHarness();
          if (turn.isParkedOnWorker()) return "parked";
        },
      },
    });
    await outcomes.evaluate({
      outcome: {
        outcomeId: event.outcomeId,
        description: event.description,
        rubric: event.rubric,
        maxIterations: event.maxIterations,
      },
      initialIteration: turn.initialIteration ?? 0,
      abortSignal: turn.abortSignal,
    });
  }

  /** Recovery of an execution whose terminal idle committed before its
   * process died: the turn already answered, so the harness must not run
   * again. Only the post-terminal step remains — output publication, which
   * is idempotent by path + content — and then the worker settles. */
  private async finishCommittedExecution(
    input: NodeManagedSessionRunnerAcceptInput,
    executionFence: SessionExecutionFence,
    terminal: CommittedExecutionTerminal,
  ): Promise<void> {
    if (this.dependencies.afterExecution !== undefined) {
      if (this.sandboxes.get(input) === undefined || this.sandboxStarts.get(input) !== undefined) {
        await this.beginSandboxStartup(input);
      }
      const sandbox = this.sandboxes.get(input);
      const runtimeGeneration = this.runtimeGenerations.get(input);
      if (sandbox === undefined || runtimeGeneration === undefined) {
        throw new Error(`Session ${input.sessionId} sandbox was not started`);
      }
      const stopHeartbeat = this.dependencies.sandboxLease === undefined
        ? async () => undefined
        : startSandboxHeartbeat(() => this.sandboxes.get(input) ?? sandbox, this.dependencies.sandboxLease);
      try {
        await this.dependencies.afterExecution({
          workspaceId: input.workspaceId,
          session: input.session,
          environment: input.environment,
          sandbox: this.sandboxes.get(input) ?? sandbox,
          runtimeGeneration,
          executionFence,
        });
      } finally {
        await stopHeartbeat();
      }
    }
    // Settle with the outcome the original attempt would have reported.
    if (terminal.stopReason.type === "retries_exhausted") {
      throw new SessionRetriesExhaustedError(`Execution ${executionFence.executionId} already ended with retries_exhausted`);
    }
  }

  async archiveThread(
    input: ArchiveNodeManagedSessionThread,
  ): Promise<void> {
    const active = this.subagentExecutions.forSession(input);
    if (active === undefined) return;
    for (const subagents of active.values()) {
      await subagents.archiveThread(input.threadId);
    }
  }
}

function spanUsageToTokenUsage(usage: SpanModelUsageView): {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
} {
  return {
    input_tokens: usage.inputTokens,
    output_tokens: usage.outputTokens,
    ...(usage.cacheCreationInputTokens > 0 ? { cache_creation_input_tokens: usage.cacheCreationInputTokens } : {}),
    ...(usage.cacheReadInputTokens > 0 ? { cache_read_input_tokens: usage.cacheReadInputTokens } : {}),
  };
}

function hasSpanTokens(usage: SpanModelUsageView): boolean {
  return (
    usage.inputTokens > 0
    || usage.outputTokens > 0
    || usage.cacheCreationInputTokens > 0
    || usage.cacheReadInputTokens > 0
  );
}

function isLeaseLostAbortSignal(signal: AbortSignal): boolean {
  if (!signal.aborted) return false;
  const reason = signal.reason;
  if (reason === "lease_lost") return true;
  return reason instanceof Error && reason.message === "lease_lost";
}

/** Non-retryable harness failures use ConfigError (detected by error.name). */
function nodeTurnFailureEvents(runtime: ManagedNodeHarnessRuntime): TurnFailureEventsPort {
  return {
    sessionError: (message, retryStatus) => {
      runtime.broadcastProducedEvent({
        type: "session.error",
        error: { type: "unknown_error", message: message.trim() || "turn.execution: Error: (empty message)", retryStatus },
      });
    },
    rescheduled: () => {
      runtime.broadcastProducedEvent({ type: "session.status_rescheduled" });
    },
  };
}

/** Node has no terminated Session state yet, so a session-terminal failure
 * ends only this turn (exhausted). */
function nodeTurnFailureClass(error: Error, producedAgentEvents: boolean): TurnFailureClass {
  if (error.name === "ConfigError") return "turn_dead";
  const failureClass = classifyTurnFailure(error, producedAgentEvents);
  return failureClass === "session_terminal" ? "turn_dead" : failureClass;
}

function isLastPrimaryStatusRunning(events: ReturnType<typeof asWireEvents>): boolean {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const type = events[index]?.type;
    if (type === "session.status_running") return true;
    if (type === "session.status_idle" || type === "session.status_terminated") return false;
  }
  return false;
}

function hasRequiresActionIdleInCurrentTurn(events: ReturnType<typeof asWireEvents>): boolean {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (!event) continue;
    if (event.type === "session.status_terminated") return false;
    if (event.type === "session.status_idle") {
      return isRequiresActionIdleWireEvent(event);
    }
  }
  return false;
}

/** True when every event of a non-empty batch is a custom result for a tool
 *  use the Session history has never contained. */
function answersOnlyUnknownCalls(
  batch: ReturnType<typeof asWireEvents>,
  history: () => ReturnType<typeof asWireEvents>,
): boolean {
  const actionable = batch.filter((event) => event.type !== "system.message");
  if (actionable.length === 0 || actionable.some((event) => event.type !== "user.custom_tool_result")) return false;
  const known = knownToolCallIds(history());
  return actionable.every((event) => typeof event.custom_tool_use_id === "string" && !known.has(event.custom_tool_use_id));
}
