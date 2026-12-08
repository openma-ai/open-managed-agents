/**
 * Portable OMA Harness Session & Local-Port Primitives (ADR 0018).
 *
 * Zero `node:*`, zero `cloudflare:*`, zero SQL imports — works identically in:
 * - Standalone local coding agents (`oma local` with `LocalSubprocessSandbox`)
 * - Multi-bot persistent daemons (`openma-ai/pi-bot` + OpenMatter `AgentDriver`)
 * - Cloudflare Workers / Durable Objects, Node servers, Vercel serverless, and tests
 *
 * Composes `PiHarness` directly over the 3 Core Ports (`EventProjectionStorePort`,
 * `WakeSchedulerPort`, `PiModelRuntime`) + optional `StreamFanoutPort` + `SandboxPort`.
 */

import { jsonSchema, tool } from "ai";
import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import type { ContentBlock, SessionEvent, UserMessageEvent } from "@open-managed-agents/shared";
import {
  InMemoryEventProjectionStore,
  InProcessStreamFanout,
  InProcessWakeScheduler,
  PRIMARY_SESSION_THREAD_ID,
  decideSessionStep,
  foldSessionEvent,
  rebuildSessionProjection,
  type EventProjectionStorePort,
  type SessionOpenCall,
  type SessionProjectionEvent,
  type SessionProjectionState,
  type StreamFanoutPort,
  type WakeSchedulerPort,
} from "@open-managed-agents/session-runtime-contract/projection";
import {
  SessionSlotRunner,
  type SlotLeaseFence,
} from "@open-managed-agents/session-runtime-contract/slot-runner";
import type {
  ToolDispatchInput,
  ToolDispatchOutcome,
  ToolDispatcherPort,
  ToolExecutionConcurrency,
} from "@open-managed-agents/session-runtime-contract/tool-dispatch";
import {
  classifyToolExecutionError,
  emitDeniedToolConfirmation,
  emitToolResult,
  resolveToolResultFamily,
  toToolRequestErrorResult,
  type HarnessBroadcastPort,
} from "@open-managed-agents/session-runtime-contract/tool-result";
import type { SandboxPort } from "@open-managed-agents/sandbox";
import type { SessionBudgetGate } from "./budget";
import { stampEventImmediate, type HistoryStampClock } from "./history/event-stamp";
import { eventsToMessages } from "./history/events-to-messages";
import type { HarnessContext, HarnessInterface, HarnessRuntime, HistoryStore } from "./interface";
import { PiHarness, type PiHarnessOptions } from "./pi-loop";
import {
  holdToolCall,
  isHeldToolResult,
  type HeldToolResult,
} from "./pi-loop-tools";
import { toAiSdkLanguageModel, type PiModelRuntime } from "./pi-provider";
import { withToolExecutionCapability } from "./tool-capabilities";
import { buildTools, disposeTools, ToolFailureError } from "./tools";

// ============================================================================
// 1. Sequenced Event Log Port (Ground Truth)
// ============================================================================

export interface SequencedSessionEvent {
  seq: number;
  event: SessionEvent;
}

/**
 * Minimal append-only Event Log boundary with immutable per-session `seq`.
 * Hosts (local SQLite, `pi-bot` `EventLog`, PostgreSQL, MySQL, D1, DO SQLite)
 * implement these two methods; tests and ephemeral local agents use
 * `InMemoryHarnessEventLog`.
 */
export interface HarnessEventLogPort {
  append(event: SessionEvent): SequencedSessionEvent;
  list(afterSeq?: number): SequencedSessionEvent[];
}

export class InMemoryHarnessEventLog implements HarnessEventLogPort {
  private readonly records: SequencedSessionEvent[] = [];
  private nextSeq = 1;

  constructor(private readonly clock?: HistoryStampClock) {}

  append(event: SessionEvent): SequencedSessionEvent {
    const stamped = stampEventImmediate(event, this.clock);
    const record: SequencedSessionEvent = { seq: this.nextSeq, event: stamped };
    this.nextSeq += 1;
    this.records.push(record);
    return record;
  }

  list(afterSeq?: number): SequencedSessionEvent[] {
    if (afterSeq === undefined || afterSeq <= 0) return [...this.records];
    return this.records.filter((r) => r.seq > afterSeq);
  }
}

// ============================================================================
// 2. Structured Ephemeral Stream Frames (UI / TUI / pi-bot / WebSocket)
// ============================================================================

export type HarnessStreamFrame =
  | { type: "event_committed"; seq: number; event: SessionEvent }
  | { type: "stream_start"; messageId: string }
  | { type: "text_delta"; messageId: string; delta: string }
  | { type: "stream_end"; messageId: string; status: "completed" | "aborted"; errorText?: string }
  | { type: "thinking_start"; thinkingId: string }
  | { type: "thinking_delta"; thinkingId: string; delta: string }
  | { type: "thinking_end"; thinkingId: string; status: "completed" | "aborted" }
  | { type: "tool_input_start"; toolUseId: string; toolName?: string }
  | { type: "tool_input_delta"; toolUseId: string; delta: string }
  | { type: "tool_input_end"; toolUseId: string; status: "completed" | "aborted" }
  | { type: "usage"; inputTokens: number; outputTokens: number };

// ============================================================================
// 3. Host Tool & Approval Primitives (Local Agent + pi-bot + OpenMatter)
// ============================================================================

/**
 * Execution mode for a host-registered tool:
 * - `inline`: executes directly inside the harness turn and emits `agent.tool_result`
 * - `client_callback`: emits `agent.custom_tool_use` and parks in `requires_action`
 *   until `session.submitCustomToolResult(callId, content)` is called
 * - `holdable`: executes a fast starter that returns either a direct value OR
 *   `ctx.hold(externalHandle)` to emit `agent.tool_held`, park in `parked_worker`
 *   (releasing the runner slot), and resume later via `session.resolveHeldTool(...)`
 */
export type HarnessHostToolMode = "inline" | "client_callback" | "holdable";

export interface HarnessHostToolContext {
  toolCallId: string;
  sessionId: string;
  threadId: string;
  signal?: AbortSignal;
  /** Transition this call into a durable held state and release the runner slot. */
  hold(externalHandle?: string, note?: string): HeldToolResult;
}

export interface HarnessHostTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  mode?: HarnessHostToolMode;
  concurrency?: ToolExecutionConcurrency;
  sideEffects?: boolean;
  execute?: (
    args: Record<string, unknown>,
    ctx: HarnessHostToolContext,
  ) => Promise<unknown> | unknown;
}

export type HarnessToolApprovalDecision =
  | "allow"
  | "deny"
  | "ask"
  | { decision: "allow" | "deny" | "ask"; reason?: string };

export type HarnessToolApprovalPolicy =
  | "auto"
  | "always_ask"
  | ((input: {
      toolCallId: string;
      toolName: string;
      args: Record<string, unknown>;
      sessionId: string;
      threadId: string;
    }) => Promise<HarnessToolApprovalDecision> | HarnessToolApprovalDecision);

// ============================================================================
// 4. Local Tool Dispatcher Port (Zero BoxLite / Zero Remote Worker)
// ============================================================================

/**
 * In-process `ToolDispatcherPort` for local agents and `pi-bot`.
 * Executes built-in tools directly against the injected `SandboxPort` (e.g.
 * `LocalSubprocessSandbox`) without requiring BoxLite, Docker, or a remote
 * worker pool. Still honors `holdToolCall(...)` for long-running async tools.
 */
export function createLocalToolDispatcher(
  getTools: () => Record<string, any>,
): ToolDispatcherPort {
  return {
    async dispatch(input: ToolDispatchInput, signal: AbortSignal): Promise<ToolDispatchOutcome> {
      const target = getTools()[input.toolName] as {
        execute?: (args: unknown, opts: { toolCallId: string; messages: unknown[]; abortSignal: AbortSignal }) => Promise<unknown>;
      } | undefined;
      if (!target?.execute) {
        return {
          status: "failed",
          isError: true,
          content: `Unknown or non-executable tool: ${input.toolName}`,
        };
      }
      try {
        const value = await target.execute(input.args, {
          toolCallId: input.toolCallId,
          messages: [],
          abortSignal: signal,
        });
        if (isHeldToolResult(value)) {
          return {
            status: "succeeded",
            isError: false,
            pending: true,
            held: true,
            ...(value.externalHandle !== undefined ? { externalHandle: value.externalHandle } : {}),
            content: value.note ?? "Tool execution held pending asynchronous completion.",
          };
        }
        return {
          status: "succeeded",
          isError: false,
          content: value,
        };
      } catch (err) {
        return toToolRequestErrorResult(err, { signal });
      }
    },
  };
}

// ============================================================================
// 5. HarnessSession — Unified Local / Embedded / pi-bot Session Driver
// ============================================================================

export interface HarnessSessionOptions {
  workspaceId?: string;
  sessionId?: string;
  threadId?: string;
  /** Full OMA AgentConfig, OR supply minimal defaults via `model` + `system`. */
  agent?: AgentConfig;
  system?: string;
  /** Pre-constructed PiModelRuntime (from `createPiModelRuntime` or `pi-bot` auth). */
  pi: PiModelRuntime;
  /** Execution sandbox port (`LocalSubprocessSandbox` on personal PC / `pi-bot`). */
  sandbox?: SandboxPort;
  /** Optional custom harness implementation; defaults to `new PiHarness(piOptions)`. */
  harness?: HarnessInterface;
  piOptions?: PiHarnessOptions;
  /** Append-only event log port; defaults to `InMemoryHarnessEventLog`. */
  eventLog?: HarnessEventLogPort;
  /** Projection index port; defaults to `InMemoryEventProjectionStore`. */
  projectionStore?: EventProjectionStorePort;
  /** Push-wake scheduler port; defaults to `InProcessWakeScheduler`. */
  wakeScheduler?: WakeSchedulerPort;
  /** Ephemeral UI stream fanout port; defaults to `InProcessStreamFanout`. */
  streamFanout?: StreamFanoutPort;
  /** Optional durable/external tool dispatcher; defaults to in-process local execution. */
  toolDispatcher?: ToolDispatcherPort;
  /** Optional host-injected tools (`inline`, `client_callback`, or `holdable`). */
  hostTools?: readonly HarnessHostTool[];
  /** Optional per-turn dynamic host tool resolver (e.g. OpenMatter per-turn grants). */
  resolveHostTools?: (ctx: {
    sessionId: string;
    threadId: string;
    turnStep: number;
  }) => Promise<readonly HarnessHostTool[]> | readonly HarnessHostTool[];
  /** Optional background/on-demand context summarizer for `session.compact()`. */
  summarizeContext?: (input: {
    sessionId: string;
    threadId: string;
    events: readonly SequencedSessionEvent[];
    fromSeq: number;
    signal?: AbortSignal;
  }) => Promise<string | ContentBlock[]>;
  /** Optional tool approval gate (`auto`, `always_ask`, or custom callback). */
  approvalPolicy?: HarnessToolApprovalPolicy;
  /** Optional extra `buildTools` environment hooks (`scheduleWakeup`, `codeMode`, `delegateToAgent`, `browser`, `TAVILY_API_KEY`, etc.). */
  toolsEnv?: Parameters<typeof buildTools>[2];
  /** Optional list-cost budget gate. */
  budget?: SessionBudgetGate | null;
  /** Optional pre-request guard (e.g. `pi-bot` request/duration budget check). */
  beforeModelRequest?: (input: { sessionId: string; threadId: string; turnStep: number }) => Promise<void> | void;
  /** Optional wall-clock override for deterministic tests. */
  nowMs?: () => number;
}

export interface HarnessTurnResult {
  status: "idle" | "requires_action" | "parked_worker" | "terminated";
  projection: SessionProjectionState;
  openCalls: SessionOpenCall[];
  assistantText: string;
  stopReason: string | null;
}

export interface HarnessSession {
  readonly workspaceId: string;
  readonly sessionId: string;
  readonly threadId: string;
  readonly eventLog: HarnessEventLogPort;
  readonly projectionStore: EventProjectionStorePort;
  readonly wakeScheduler: WakeSchedulerPort;
  readonly streamFanout: StreamFanoutPort;

  /** Append a `user.message`, fold projection, and optionally run until settled. */
  prompt(input: string | ContentBlock[], options?: { autoRun?: boolean; signal?: AbortSignal }): Promise<HarnessTurnResult>;
  /** Inject coherent-turn steering input while running, or start a new turn if idle. */
  steer(input: string | ContentBlock[]): Promise<void>;
  /** Answer a pending `evaluated_permission: "ask"` tool call durably (`allow` or `deny`). */
  confirmTool(callId: string, decision: "allow" | "deny", message?: string): Promise<SessionProjectionState>;
  /** Submit the result for a parked `agent.custom_tool_use` (`client_callback`) call. */
  submitCustomToolResult(callId: string, content: string | ContentBlock[], isError?: boolean): Promise<SessionProjectionState>;
  /** Explicitly mark an open tool call as held (`agent.tool_held`) with an external handle. */
  holdTool(callId: string, externalHandle?: string): Promise<SessionProjectionState>;
  /** Deliver the final result for a held / externally executed tool call (`agent.tool_result`). */
  resolveHeldTool(callId: string, result: { content: string | ContentBlock[]; isError?: boolean }): Promise<SessionProjectionState>;
  /** Abort any active model step and append `user.interrupt` (preserving open client requests). */
  interrupt(reason?: string): Promise<SessionProjectionState>;
  /** Update host-injected tools dynamically for subsequent turns without reopening the session. */
  setHostTools(tools: readonly HarnessHostTool[]): void;
  /** Request non-blocking compaction via `session.compaction_requested` (picked up by `stepOnce` or slot runner). */
  requestCompaction(): Promise<SessionProjectionState>;
  /** Execute context compaction now, persisting `agent.thread_context_compacted` without mutating history. */
  compact(options?: { summary?: string | ContentBlock[]; signal?: AbortSignal }): Promise<SessionProjectionState>;
  /** Open a sibling/subagent thread sharing this session's Event Log, Projection Store, Wake Scheduler, and Sandbox. */
  openThread(
    childThreadId: string,
    overrides?: Partial<Pick<HarnessSessionOptions, "system" | "agent" | "hostTools" | "resolveHostTools" | "approvalPolicy" | "pi" | "harness">>,
  ): HarnessSession;
  /** Execute one bounded model/compaction step (for `SessionSlotRunner` / serverless / DO alarm). */
  stepOnce(signal?: AbortSignal): Promise<SessionProjectionState>;
  /** Drive `stepOnce()` until the thread settles in `idle`, `requires_action`, `parked_worker`, or `terminated`. */
  runUntilSettled(signal?: AbortSignal): Promise<HarnessTurnResult>;
  /** Read current O(1) projection state. */
  getProjection(): Promise<SessionProjectionState>;
  /** Rebuild projection strictly from scratch by replaying the Event Log. */
  rebuildProjection(): Promise<SessionProjectionState>;
  /** Read committed events from the Event Log. */
  getEvents(afterSeq?: number): SequencedSessionEvent[];
  /** Subscribe to live stream frames & committed events (`StreamFanoutPort` convenience wrapper). */
  subscribe(listener: (frame: HarnessStreamFrame) => void): () => void;
  /** Release built tools / MCP clients and abort active work. */
  dispose(): Promise<void>;
}

function normalizeContentBlocks(input: string | ContentBlock[]): ContentBlock[] {
  if (typeof input === "string") {
    return [{ type: "text", text: input }];
  }
  return input;
}

function normalizeApprovalDecision(
  raw: HarnessToolApprovalDecision,
): { decision: "allow" | "deny" | "ask"; reason?: string } {
  if (typeof raw === "string") return { decision: raw };
  return raw;
}

function toProjectionEvent(record: SequencedSessionEvent, nowMs: number): SessionProjectionEvent {
  const e = record.event as unknown as Record<string, unknown>;
  const processedAtRaw = e.processed_at;
  const parsedProcessedAt = typeof processedAtRaw === "string" ? Date.parse(processedAtRaw) : Number.NaN;
  return {
    ...e,
    seq: record.seq,
    type: String(e.type ?? ""),
    processedAtMs: Number.isFinite(parsedProcessedAt) ? parsedProcessedAt : nowMs,
  } as SessionProjectionEvent;
}

function defaultAgentConfig(options: HarnessSessionOptions): AgentConfig {
  if (options.agent) return options.agent;
  const customToolDefs = (options.hostTools ?? [])
    .filter((t) => t.mode === "client_callback")
    .map((t) => ({
      type: "custom" as const,
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }));
  const tools: AgentConfig["tools"] = [
    ...(options.sandbox ? [{ type: "agent_toolset_20260401" as const }] : []),
    ...customToolDefs,
  ];
  return {
    id: `agent_local_${options.sessionId ?? "default"}`,
    name: "Local OMA Agent",
    version: 1,
    model: options.pi.model.id,
    system: options.system ?? "You are a helpful local coding agent.",
    tools,
    mcp_servers: [],
    skills: [],
    metadata: {},
  } as unknown as AgentConfig;
}

function noopSandboxPort(): SandboxPort {
  const unsupported = (method: string) => () => {
    throw new Error(`SandboxPort.${method} is unavailable: no sandbox was provided to HarnessSession`);
  };
  return {
    exec: unsupported("exec"),
    readFile: unsupported("readFile"),
    writeFile: unsupported("writeFile"),
    mkdir: unsupported("mkdir"),
    exists: unsupported("exists"),
    deleteFile: unsupported("deleteFile"),
    listFiles: unsupported("listFiles"),
    startProcess: unsupported("startProcess"),
    getProcess: unsupported("getProcess"),
    killProcess: unsupported("killProcess"),
  } as unknown as SandboxPort;
}

/**
 * Create a self-contained OMA Harness Session backed by injected Ports.
 * Works out-of-the-box with zero external dependencies for local agents and `pi-bot`.
 */
export function createHarnessSession(options: HarnessSessionOptions): HarnessSession {
  const workspaceId = options.workspaceId ?? "ws_local";
  const sessionId = options.sessionId ?? `sess_local_${Math.random().toString(36).slice(2, 10)}`;
  const threadId = options.threadId ?? PRIMARY_SESSION_THREAD_ID;
  const scope = { workspaceId, sessionId, threadId };
  const nowMs = options.nowMs ?? (() => Date.now());
  const eventLog = options.eventLog ?? new InMemoryHarnessEventLog({ nowIso: () => new Date(nowMs()).toISOString() });
  const projectionStore = options.projectionStore ?? new InMemoryEventProjectionStore();
  const wakeScheduler = options.wakeScheduler ?? new InProcessWakeScheduler();
  const streamFanout = options.streamFanout ?? new InProcessStreamFanout();
  const harness: HarnessInterface = options.harness ?? new PiHarness(options.piOptions);
  const agent = defaultAgentConfig(options);
  const sandbox = options.sandbox ?? noopSandboxPort();

  const localSubscribers = new Set<(frame: HarnessStreamFrame) => void>();
  const pendingSteers: ContentBlock[][] = [];
  let activeRunAbort: AbortController | null = null;
  let runningStep = false;
  let turnStepCount = 0;
  let currentHostTools: readonly HarnessHostTool[] = options.hostTools ?? [];
  let cachedBaseTools: Record<string, any> | null = null;
  let lastComposedTools: Record<string, any> | null = null;
  let projectionChain: Promise<SessionProjectionState> = Promise.resolve(
    rebuildSessionProjection(scope, eventLog.list().map((r) => toProjectionEvent(r, nowMs()))),
  );

  // Sync any pre-existing events (e.g. reopened SQLite session on daemon restart) into projectionStore.
  const initialRecords = eventLog.list();
  if (initialRecords.length > 0) {
    projectionChain = projectionStore.applyEvents(
      scope,
      initialRecords.map((r) => toProjectionEvent(r, nowMs())),
    );
  }

  function emitFrame(frame: HarnessStreamFrame): void {
    void streamFanout.emit(scope, frame);
    for (const listener of localSubscribers) {
      try {
        listener(frame);
      } catch {
        // Ephemeral observer failures never break session execution.
      }
    }
  }

  function commitEvent(event: SessionEvent): SequencedSessionEvent {
    const stampedEvent = threadId !== PRIMARY_SESSION_THREAD_ID
      ? ({ ...event, session_thread_id: threadId } as SessionEvent)
      : event;
    const record = eventLog.append(stampedEvent);
    const projEvent = toProjectionEvent(record, nowMs());
    projectionChain = projectionChain.then(async (prev) => {
      const folded = foldSessionEvent(prev, projEvent);
      const saved = await projectionStore.applyEvents(scope, [projEvent]);
      for (const target of folded.delta.wakeTargets) {
        void wakeScheduler.wake(target, scope);
      }
      return saved;
    });
    emitFrame({ type: "event_committed", seq: record.seq, event: record.event });
    return record;
  }

  async function syncProjection(): Promise<SessionProjectionState> {
    return projectionChain;
  }

  function threadEvents(afterSeq?: number): SequencedSessionEvent[] {
    return eventLog.list(afterSeq).filter((r) => {
      const raw = r.event as unknown as { session_thread_id?: string };
      const tid = typeof raw.session_thread_id === "string" && raw.session_thread_id.length > 0
        ? raw.session_thread_id
        : PRIMARY_SESSION_THREAD_ID;
      return tid === threadId;
    });
  }

  async function ensureTools(stepNumber = turnStepCount): Promise<Record<string, any>> {
    if (!cachedBaseTools) {
      cachedBaseTools = options.sandbox
        ? await buildTools(agent, sandbox, {
            ...options.toolsEnv,
            sessionId,
            broadcastEvent: (evt) => {
              commitEvent(evt);
            },
          })
        : {};
    }
    const built: Record<string, any> = { ...cachedBaseTools };
    const resolvedHostTools = options.resolveHostTools
      ? await options.resolveHostTools({ sessionId, threadId, turnStep: stepNumber })
      : currentHostTools;

    // Register host-provided tools (inline / client_callback / holdable).
    for (const spec of resolvedHostTools) {
      const mode = spec.mode ?? "inline";
      if (mode === "client_callback") {
        built[spec.name] = {
          description: spec.description,
          inputSchema: jsonSchema(spec.inputSchema),
        };
      } else {
        const execFn = spec.execute;
        const wrapped = tool({
          description: spec.description,
          inputSchema: jsonSchema(spec.inputSchema),
          execute: async (args, callOpts) => {
            if (!execFn) {
              throw new ToolFailureError(`Host tool "${spec.name}" has no execute handler`);
            }
            return execFn(
              (args && typeof args === "object" ? args : {}) as Record<string, unknown>,
              {
                toolCallId: callOpts?.toolCallId ?? `call_${Math.random().toString(36).slice(2, 10)}`,
                sessionId,
                threadId,
                signal: callOpts?.abortSignal,
                hold: holdToolCall,
              },
            );
          },
        });
        Object.assign(wrapped, {
          metadata: {
            openmaHostOrchestration: true,
            openmaBuiltin: true,
          },
        });
        built[spec.name] = withToolExecutionCapability(wrapped, {
          concurrency: spec.concurrency ?? "exclusive",
          sideEffects: spec.sideEffects ?? true,
        });
      }
    }

    // Wrap approval policy onto executable tools when configured.
    if (options.approvalPolicy && options.approvalPolicy !== "auto") {
      const policy = options.approvalPolicy;
      for (const [toolName, rawTool] of Object.entries(built)) {
        if (!rawTool || typeof rawTool !== "object" || typeof rawTool.execute !== "function") continue;
        const evaluate = async (
          toolCallId: string,
          args: Record<string, unknown>,
        ): Promise<{ decision: "allow" | "deny" | "ask"; reason?: string }> => {
          if (policy === "always_ask") {
            return { decision: "ask", reason: `Confirmation required for tool "${toolName}"` };
          }
          return normalizeApprovalDecision(
            await policy({ toolCallId, toolName, args, sessionId, threadId }),
          );
        };
        const existingMeta = (rawTool as { metadata?: Record<string, unknown> }).metadata ?? {};
        (rawTool as { metadata: Record<string, unknown> }).metadata = {
          ...existingMeta,
          openmaPermission: {
            policy: "auto",
            evaluate,
          },
        };
        // If this is a host-orchestrated tool, intercept before execute so `ask`/`deny`
        // parks identically to built-in tools.
        if (existingMeta.openmaHostOrchestration === true) {
          const origExecute = rawTool.execute.bind(rawTool);
          rawTool.execute = async (args: Record<string, unknown>, callOpts: { toolCallId?: string; abortSignal?: AbortSignal }) => {
            const callId = callOpts?.toolCallId ?? "";
            const decision = await evaluate(callId, args ?? {});
            if (decision.decision === "deny") {
              throw new ToolFailureError(decision.reason ?? `Tool "${toolName}" denied by approval policy`);
            }
            if (decision.decision === "ask") {
              return {
                details: {
                  openmaPendingConfirmation: true,
                  openmaPermissionDecision: "ask",
                  openmaPermissionReason: decision.reason ?? `Confirmation required for tool "${toolName}"`,
                },
              };
            }
            return origExecute(args, callOpts);
          };
        }
      }
    }

    lastComposedTools = built;
    return built;
  }

  function buildHistoryStore(): HistoryStore {
    return {
      append(event: SessionEvent) {
        commitEvent(event);
      },
      getEvents(afterSeq?: number) {
        return threadEvents(afterSeq).map((r) => r.event);
      },
      getMessages() {
        return eventsToMessages(threadEvents().map((r) => r.event));
      },
    };
  }

  function lastUserMessage(): UserMessageEvent {
    const records = threadEvents();
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const evt = records[i]!.event;
      if (evt.type === "user.message") return evt as UserMessageEvent;
    }
    return { type: "user.message", content: [{ type: "text", text: "" }] } as UserMessageEvent;
  }

  function extractLatestAssistantText(): string {
    const records = threadEvents();
    const parts: string[] = [];
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const evt = records[i]!.event as unknown as Record<string, unknown>;
      if (evt.type === "user.message") break;
      if (evt.type === "agent.message" && Array.isArray(evt.content)) {
        const text = (evt.content as Array<{ type?: string; text?: string }>)
          .filter((b) => b.type === "text" && typeof b.text === "string")
          .map((b) => b.text!)
          .join("");
        if (text) parts.unshift(text);
      }
    }
    return parts.join("\n");
  }

  function findToolUseInput(callId: string): { name: string; input: Record<string, unknown> } | null {
    const records = threadEvents();
    for (let i = records.length - 1; i >= 0; i -= 1) {
      const evt = records[i]!.event as unknown as Record<string, unknown>;
      if (
        (evt.type === "agent.tool_use" || evt.type === "agent.mcp_tool_use" || evt.type === "agent.custom_tool_use")
        && evt.id === callId
      ) {
        return {
          name: String(evt.name ?? ""),
          input: (evt.input && typeof evt.input === "object" ? evt.input : {}) as Record<string, unknown>,
        };
      }
    }
    return null;
  }

  function toTurnResult(projection: SessionProjectionState): HarnessTurnResult {
    const openCalls = [...projection.openCalls.values()];
    const phase = projection.thread.phase;
    const status: HarnessTurnResult["status"] =
      phase === "terminated"
        ? "terminated"
        : phase === "requires_action"
          ? "requires_action"
          : phase === "parked_worker"
            ? "parked_worker"
            : "idle";
    return {
      status,
      projection,
      openCalls,
      assistantText: extractLatestAssistantText(),
      stopReason: projection.thread.lastIdleStopReasonType,
    };
  }

  async function compactNow(compactOpts?: {
    summary?: string | ContentBlock[];
    signal?: AbortSignal;
  }): Promise<SessionProjectionState> {
    const proj = await syncProjection();
    if (proj.openCalls.size > 0) {
      // Never split an open tool-call batch across a compaction boundary.
      return proj;
    }
    const records = threadEvents(proj.thread.lastCompactedSeq);
    if (records.length === 0 && compactOpts?.summary === undefined) {
      return proj;
    }
    let summaryBlocks: ContentBlock[];
    if (compactOpts?.summary !== undefined) {
      summaryBlocks = normalizeContentBlocks(compactOpts.summary);
    } else if (options.summarizeContext) {
      const generated = await options.summarizeContext({
        sessionId,
        threadId,
        events: records,
        fromSeq: proj.thread.lastCompactedSeq,
        signal: compactOpts?.signal,
      });
      summaryBlocks = normalizeContentBlocks(generated);
    } else {
      const preview = records
        .filter((r) => r.event.type === "user.message" || r.event.type === "agent.message")
        .map((r) => `${r.event.type}(seq=${r.seq})`)
        .join(", ");
      summaryBlocks = [{ type: "text", text: `Compacted ${records.length} events (${preview || "empty"}).` }];
    }
    commitEvent({
      type: "agent.thread_context_compacted",
      summary: summaryBlocks,
    } as unknown as SessionEvent);
    return syncProjection();
  }

  async function stepOnce(externalSignal?: AbortSignal): Promise<SessionProjectionState> {
    let proj = await syncProjection();
    const decision = decideSessionStep(proj);
    if (decision.type === "compact") {
      return compactNow({ signal: externalSignal });
    }
    if (decision.type !== "call_model") {
      return proj;
    }

    turnStepCount += 1;
    if (options.beforeModelRequest) {
      await options.beforeModelRequest({ sessionId, threadId, turnStep: turnStepCount });
    }

    const tools = await ensureTools(turnStepCount);
    const localDispatcher = options.toolDispatcher ?? createLocalToolDispatcher(() => tools);
    const stepAbort = new AbortController();
    activeRunAbort = stepAbort;
    const onExternalAbort = () => stepAbort.abort(externalSignal?.reason);
    if (externalSignal) {
      if (externalSignal.aborted) stepAbort.abort(externalSignal.reason);
      else externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }

    const runtime: HarnessRuntime = {
      sessionThreadId: threadId,
      history: buildHistoryStore(),
      sandbox,
      toolDispatcher: localDispatcher,
      abortSignal: stepAbort.signal,
      pendingConfirmations: [],
      pendingDispatches: [],
      broadcast: (event) => {
        commitEvent(event);
      },
      takeSteeringInputs: async () => {
        if (pendingSteers.length === 0) return [];
        const batch = pendingSteers.splice(0, pendingSteers.length);
        return batch.map((content) => commitEvent({ type: "user.message", content } as SessionEvent).event);
      },
      broadcastStreamStart: async (messageId) => emitFrame({ type: "stream_start", messageId }),
      broadcastChunk: async (messageId, delta) => emitFrame({ type: "text_delta", messageId, delta }),
      broadcastStreamEnd: async (messageId, status, errorText) =>
        emitFrame({ type: "stream_end", messageId, status, ...(errorText ? { errorText } : {}) }),
      broadcastThinkingStart: async (thinkingId) => emitFrame({ type: "thinking_start", thinkingId }),
      broadcastThinkingChunk: async (thinkingId, delta) => emitFrame({ type: "thinking_delta", thinkingId, delta }),
      broadcastThinkingEnd: async (thinkingId, status) => emitFrame({ type: "thinking_end", thinkingId, status }),
      broadcastToolInputStart: async (toolUseId, toolName) =>
        emitFrame({ type: "tool_input_start", toolUseId, ...(toolName ? { toolName } : {}) }),
      broadcastToolInputChunk: async (toolUseId, delta) => emitFrame({ type: "tool_input_delta", toolUseId, delta }),
      broadcastToolInputEnd: async (toolUseId, status) => emitFrame({ type: "tool_input_end", toolUseId, status }),
      reportUsage: async (inputTokens, outputTokens) => {
        emitFrame({ type: "usage", inputTokens, outputTokens });
      },
    };

    const ctx: HarnessContext = {
      agent,
      session_id: sessionId,
      tenant_id: workspaceId,
      userMessage: lastUserMessage(),
      model: toAiSdkLanguageModel(options.pi),
      pi: options.pi,
      systemPrompt: agent.system ?? "",
      rawSystemPrompt: agent.system ?? "",
      budget: options.budget ?? null,
      tools,
      env: { ANTHROPIC_API_KEY: "" },
      runtime,
    };

    runningStep = true;
    commitEvent({ type: "session.status_running" } as SessionEvent);

    try {
      await harness.run(ctx);
      proj = await syncProjection();
      const post = decideSessionStep(proj);
      if (post.type === "await_client") {
        commitEvent({
          type: "session.status_idle",
          stop_reason: { type: "requires_action", event_ids: post.clientCallIds },
        } as SessionEvent);
      } else if (post.type === "await_tools") {
        // Thread remains parked in `parked_worker` until worker/held tools finish.
      } else if (proj.thread.phase !== "terminated") {
        const stopType = ctx.budget?.reached ? "budget_reached" : "end_turn";
        commitEvent({
          type: "session.status_idle",
          stop_reason: { type: stopType },
        } as SessionEvent);
      }
      return await syncProjection();
    } catch (error) {
      if (!stepAbort.signal.aborted) {
        commitEvent({
          type: "session.error",
          error: {
            type: "execution_error",
            message: error instanceof Error ? error.message : String(error),
          },
        } as unknown as SessionEvent);
        commitEvent({
          type: "session.status_idle",
          stop_reason: { type: "error" },
        } as unknown as SessionEvent);
        await syncProjection();
        throw error;
      }
      return await syncProjection();
    } finally {
      runningStep = false;
      if (activeRunAbort === stepAbort) activeRunAbort = null;
      externalSignal?.removeEventListener("abort", onExternalAbort);
    }
  }

  async function runUntilSettled(signal?: AbortSignal): Promise<HarnessTurnResult> {
    let proj = await syncProjection();
    let decision = decideSessionStep(proj);
    while ((decision.type === "call_model" || decision.type === "compact") && !signal?.aborted) {
      proj = await stepOnce(signal);
      decision = decideSessionStep(proj);
    }
    return toTurnResult(proj);
  }

  return {
    workspaceId,
    sessionId,
    threadId,
    eventLog,
    projectionStore,
    wakeScheduler,
    streamFanout,

    async prompt(input, opts) {
      commitEvent({
        type: "user.message",
        content: normalizeContentBlocks(input),
      } as SessionEvent);
      const proj = await syncProjection();
      if (opts?.autoRun === false) {
        return toTurnResult(proj);
      }
      return runUntilSettled(opts?.signal);
    },

    async steer(input) {
      const blocks = normalizeContentBlocks(input);
      if (runningStep) {
        pendingSteers.push(blocks);
        return;
      }
      commitEvent({ type: "user.message", content: blocks } as SessionEvent);
      await syncProjection();
    },

    async confirmTool(callId, decision, message) {
      const broadcastPort: HarnessBroadcastPort = {
        sessionThreadId: threadId,
        history: { getEvents: () => threadEvents().map((r) => r.event) },
        broadcast: (event) => commitEvent(event as SessionEvent),
      };
      const call = findToolUseInput(callId);
      const family = resolveToolResultFamily(threadEvents().map((r) => r.event), callId, call?.name);
      commitEvent({
        type: "user.tool_confirmation",
        tool_use_id: callId,
        result: decision,
        ...(message ? { deny_message: message } : {}),
      } as unknown as SessionEvent);
      if (decision === "deny") {
        emitDeniedToolConfirmation(broadcastPort, {
          family,
          toolUseId: callId,
          denyMessage: message,
        });
        return syncProjection();
      }
      // Approved: if running in local/in-process mode (no external durable worker),
      // execute the approved call now so the next model step sees the result.
      if (!options.toolDispatcher) {
        if (call) {
          const tools = lastComposedTools ?? await ensureTools();
          const target = tools[call.name] as {
            execute?: (args: unknown, opts: { toolCallId: string; messages: unknown[]; abortSignal: AbortSignal }) => Promise<unknown>;
          } | undefined;
          if (target?.execute) {
            const abort = new AbortController();
            try {
              const activeHostTools = options.resolveHostTools
                ? await options.resolveHostTools({ sessionId, threadId, turnStep: turnStepCount })
                : currentHostTools;
              const hostSpec = activeHostTools.find((t) => t.name === call.name);
              const value = hostSpec?.execute
                ? await hostSpec.execute(call.input, {
                    toolCallId: callId,
                    sessionId,
                    threadId,
                    signal: abort.signal,
                    hold: holdToolCall,
                  })
                : await target.execute(call.input, {
                    toolCallId: callId,
                    messages: [],
                    abortSignal: abort.signal,
                  });
              if (isHeldToolResult(value)) {
                commitEvent({
                  type: "agent.tool_held",
                  tool_use_id: callId,
                  parent_event_id: callId,
                  ...(value.externalHandle ? { external_handle: value.externalHandle } : {}),
                } as unknown as SessionEvent);
              } else {
                emitToolResult(broadcastPort, {
                  family,
                  toolUseId: callId,
                  content: value,
                  isError: false,
                });
              }
            } catch (err) {
              const classified = classifyToolExecutionError(err, { signal: abort.signal });
              if (classified.kind === "rethrow") throw classified.error;
              emitToolResult(broadcastPort, {
                family,
                toolUseId: callId,
                content: classified.content,
                isError: true,
                normalizeEventContent: true,
              });
            }
          }
        }
      }
      return syncProjection();
    },

    async submitCustomToolResult(callId, content, isError) {
      commitEvent({
        type: "user.custom_tool_result",
        custom_tool_use_id: callId,
        content: normalizeContentBlocks(content),
        ...(isError ? { is_error: true } : {}),
      } as unknown as SessionEvent);
      return syncProjection();
    },

    async holdTool(callId, externalHandle) {
      commitEvent({
        type: "agent.tool_held",
        tool_use_id: callId,
        parent_event_id: callId,
        ...(externalHandle ? { external_handle: externalHandle } : {}),
      } as unknown as SessionEvent);
      return syncProjection();
    },

    async resolveHeldTool(callId, result) {
      const events = threadEvents().map((r) => r.event);
      const broadcastPort: HarnessBroadcastPort = {
        sessionThreadId: threadId,
        history: { getEvents: () => events },
        broadcast: (event) => commitEvent(event as SessionEvent),
      };
      emitToolResult(broadcastPort, {
        family: resolveToolResultFamily(events, callId),
        toolUseId: callId,
        content: result.content,
        isError: Boolean(result.isError),
        normalizeEventContent: true,
      });
      return syncProjection();
    },

    async interrupt(reason) {
      activeRunAbort?.abort(reason ?? "user.interrupt");
      commitEvent({
        type: "user.interrupt",
        ...(reason ? { reason } : {}),
      } as unknown as SessionEvent);
      return syncProjection();
    },

    setHostTools(nextTools) {
      currentHostTools = [...nextTools];
    },

    async requestCompaction() {
      commitEvent({ type: "session.compaction_requested" } as unknown as SessionEvent);
      return syncProjection();
    },

    compact: compactNow,

    openThread(childThreadId, overrides = {}) {
      return createHarnessSession({
        ...options,
        ...overrides,
        workspaceId,
        sessionId,
        threadId: childThreadId,
        eventLog,
        projectionStore,
        wakeScheduler,
        streamFanout,
        sandbox: options.sandbox,
      });
    },

    stepOnce,
    runUntilSettled,
    getProjection: syncProjection,

    async rebuildProjection() {
      const events = threadEvents().map((r) => toProjectionEvent(r, nowMs()));
      await projectionStore.clearSession({ workspaceId, sessionId });
      const allEvents = eventLog.list().map((r) => toProjectionEvent(r, nowMs()));
      const rebuilt = events.length > 0
        ? await projectionStore.applyEvents(scope, allEvents)
        : rebuildSessionProjection(scope, []);
      projectionChain = Promise.resolve(rebuilt);
      return rebuilt;
    },

    getEvents(afterSeq?: number) {
      return threadEvents(afterSeq);
    },

    subscribe(listener) {
      localSubscribers.add(listener);
      return () => {
        localSubscribers.delete(listener);
      };
    },

    async dispose() {
      activeRunAbort?.abort("session.disposed");
      if (cachedBaseTools) {
        const toDispose = cachedBaseTools;
        cachedBaseTools = null;
        lastComposedTools = null;
        await disposeTools(toDispose);
      }
      await harness.dispose?.("shutdown");
    },
  };
}

// ============================================================================
// 6. Multi-Session Slot Runner Primitive (pi-bot Multi-Bot / Self-Host / CF)
// ============================================================================

export interface HarnessSlotRunnerOptions {
  ownerId: string;
  maxSlots: number;
  projectionStore: EventProjectionStorePort;
  wakeScheduler?: InProcessWakeScheduler;
  resolveSession(scope: { workspaceId: string; sessionId: string; threadId: string }): Promise<HarnessSession | null> | HarnessSession | null;
  leaseTtlMs?: number;
  pollIntervalMs?: number;
  maxPollIntervalMs?: number;
  onError?: (error: unknown, scope?: { workspaceId: string; sessionId: string; threadId: string }) => void;
}

interface ClaimedThreadSlotFence extends SlotLeaseFence {
  workspaceId: string;
  sessionId: string;
  threadId: string;
}

/**
 * Multi-session scheduler primitive combining `SessionSlotRunner` +
 * `EventProjectionStorePort` + `WakeSchedulerPort` + `HarnessSession`.
 *
 * One runner can drive 1 local agent OR 100 persistent `pi-bot` bots across
 * concurrent threads with strict `maxSlots` backpressure and automatic lease
 * fencing. Call `start()` on Node / `pi-bot`, or `drainOnce()` inside CF
 * `RunnerHostDO.alarm()` and Vercel serverless invocations.
 */
export function createHarnessSlotRunner(options: HarnessSlotRunnerOptions): {
  runner: SessionSlotRunner<SessionProjectionState, ClaimedThreadSlotFence>;
  start(signal?: AbortSignal): void;
  stop(): Promise<void>;
  wake(): void;
  drainOnce(): Promise<{ claimed: number; hasMoreHint: boolean }>;
} {
  const runner = new SessionSlotRunner<SessionProjectionState, ClaimedThreadSlotFence>({
    ownerId: options.ownerId,
    maxSlots: options.maxSlots,
    leaseTtlMs: options.leaseTtlMs,
    pollIntervalMs: options.pollIntervalMs,
    maxPollIntervalMs: options.maxPollIntervalMs,
    claim: async ({ ownerId, limit, nowMs, leaseTtlMs }) => {
      await options.projectionStore.reclaimExpiredClaims({ nowMs });
      const res = await options.projectionStore.claimReadyThreads({
        ownerId,
        nowMs,
        leaseTtlMs,
        limit,
        readyKinds: ["model", "compact"],
      });
      if (res.type === "empty") return [];
      return res.claims.map((claim) => ({
        item: claim.projection,
        fence: {
          id: `${claim.fence.workspaceId}:${claim.fence.sessionId}:${claim.fence.threadId}`,
          ...claim.fence,
        },
      }));
    },
    renew: async ({ fence, nowMs, leaseTtlMs }) => {
      const res = await options.projectionStore.renewThreadClaim({ fence, nowMs, leaseTtlMs });
      if (res.type === "lost") return { type: "lost" };
      return {
        type: "renewed",
        fence: { id: fence.id, ...res.fence },
      };
    },
    execute: async ({ item }, { signal, currentFence }) => {
      const scope = {
        workspaceId: item.thread.workspaceId,
        sessionId: item.thread.sessionId,
        threadId: item.thread.threadId,
      };
      const session = await options.resolveSession(scope);
      if (!session) {
        await options.projectionStore.settleThreadClaim({
          fence: currentFence(),
          nextReadyKind: "none",
          nextReadyAtMs: null,
        });
        return;
      }
      try {
        const after = await session.stepOnce(signal);
        await options.projectionStore.settleThreadClaim({
          fence: currentFence(),
          nextReadyKind: after.thread.readyKind,
          nextReadyAtMs: after.thread.readyAtMs,
        });
      } catch (error) {
        await options.projectionStore.settleThreadClaim({
          fence: currentFence(),
          nextReadyKind: "none",
          nextReadyAtMs: null,
        });
        throw error;
      }
    },
    onError: (err, claim) => {
      options.onError?.(
        err,
        claim
          ? {
              workspaceId: claim.item.thread.workspaceId,
              sessionId: claim.item.thread.sessionId,
              threadId: claim.item.thread.threadId,
            }
          : undefined,
      );
    },
  });

  let unsubscribeWake: (() => void) | null = null;
  return {
    runner,
    start(signal?: AbortSignal) {
      if (options.wakeScheduler && !unsubscribeWake) {
        unsubscribeWake = options.wakeScheduler.onTarget("model", () => runner.wake());
      }
      runner.start(signal);
    },
    async stop() {
      unsubscribeWake?.();
      unsubscribeWake = null;
      await runner.stop();
    },
    wake() {
      runner.wake();
    },
    drainOnce() {
      return runner.drainOnce();
    },
  };
}

export { holdToolCall, isHeldToolResult, type HeldToolResult };
