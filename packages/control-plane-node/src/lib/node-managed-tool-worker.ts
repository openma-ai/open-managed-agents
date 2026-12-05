import {
  CODEMODE_TOOL_NAME,
  DISPATCHER_WORKSPACE_ROOT_UNKNOWN,
  createDispatcherForbiddenSandbox,
  getHarnessCatalog,
  resolveProxiedToolCall,
} from "@open-managed-agents/agent-harness";
import type {
  Environment,
  Session,
  SessionEventView,
  ToolResultContentBlock,
} from "@open-managed-agents/managed-agents-application";
import type { SandboxExecutor } from "@open-managed-agents/sandbox";
import { toolRequestSandboxTokenRef } from "@open-managed-agents/sandbox-gateway-sql";
import type { SessionExecutionContextSourcePort } from "@open-managed-agents/session-runtime-contract/context";
import type { SessionExecutionFence } from "@open-managed-agents/session-runtime-contract/coordination";
import {
  ToolRequestDispatcher,
  ToolRequestWorker,
  type ToolDispatcherPort,
  type ToolRequest,
  type ToolRequestFence,
  type ToolRequestResult,
  type ToolRequestStorePort,
  type ToolWorkerMetricEvent,
  type ToolWorkerMetricsSnapshot,
} from "@open-managed-agents/session-runtime-contract/tool-dispatch";

type ExecutableTool = {
  execute?: (
    input: unknown,
    options?: { abortSignal?: AbortSignal; messages?: unknown[]; toolCallId?: string },
  ) => unknown | Promise<unknown>;
};

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toContentBlock(item: unknown): ToolResultContentBlock | null {
  if (!isObjectRecord(item)) return null;
  if (item.type === "text" && typeof item.text === "string") {
    return { type: "text", text: item.text };
  }
  if (item.type === "image" && isObjectRecord(item.source)) {
    const src = item.source;
    const mediaType = typeof src.mediaType === "string"
      ? src.mediaType
      : typeof src.media_type === "string"
        ? src.media_type
        : undefined;
    if (src.type === "base64" && typeof src.data === "string" && mediaType) {
      return { type: "image", source: { type: "base64", data: src.data, mediaType } };
    }
    if (src.type === "url" && typeof src.url === "string") {
      return { type: "image", source: { type: "url", url: src.url } };
    }
  }
  if (item.type === "document" && isObjectRecord(item.source)) {
    const src = item.source;
    const mediaType = typeof src.mediaType === "string"
      ? src.mediaType
      : typeof src.media_type === "string"
        ? src.media_type
        : undefined;
    const title = typeof item.title === "string" ? item.title : undefined;
    const context = typeof item.context === "string" ? item.context : undefined;
    if (src.type === "base64" && typeof src.data === "string" && mediaType) {
      return {
        type: "document",
        source: { type: "base64", data: src.data, mediaType },
        ...(title !== undefined ? { title } : {}),
        ...(context !== undefined ? { context } : {}),
      };
    }
    if (src.type === "text" && typeof src.data === "string" && mediaType === "text/plain") {
      return {
        type: "document",
        source: { type: "text", data: src.data, mediaType: "text/plain" },
        ...(title !== undefined ? { title } : {}),
        ...(context !== undefined ? { context } : {}),
      };
    }
    if (src.type === "url" && typeof src.url === "string") {
      return {
        type: "document",
        source: { type: "url", url: src.url },
        ...(title !== undefined ? { title } : {}),
        ...(context !== undefined ? { context } : {}),
      };
    }
  }
  return null;
}

/** Convert an arbitrary tool execution return value (including MCP CallToolResult payloads) into CMA `ToolResultContentBlock[]`. */
export function toToolResultContentBlocks(value: unknown): ToolResultContentBlock[] {
  if (typeof value === "string") return [{ type: "text", text: value }];
  if (value === undefined) return [{ type: "text", text: "" }];
  const single = toContentBlock(value);
  if (single !== null) return [single];
  if (Array.isArray(value) && value.length > 0) {
    const mapped = value.map(toContentBlock);
    if (mapped.every((entry): entry is ToolResultContentBlock => entry !== null)) {
      return mapped;
    }
  }
  if (isObjectRecord(value) && Array.isArray(value.content)) {
    const blocks = value.content.map((item) => {
      if (isObjectRecord(item) && item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string") {
        return { type: "image", source: { type: "base64", data: item.data, mediaType: item.mimeType } } as ToolResultContentBlock;
      }
      const mapped = toContentBlock(item);
      if (mapped !== null) return mapped;
      try {
        return { type: "text", text: JSON.stringify(item) ?? String(item) } as ToolResultContentBlock;
      } catch {
        return { type: "text", text: String(item) } as ToolResultContentBlock;
      }
    });
    if (blocks.length > 0) return blocks;
    if ("structuredContent" in value && value.structuredContent !== undefined) {
      return [{ type: "text", text: JSON.stringify(value.structuredContent) ?? "" }];
    }
    return [{ type: "text", text: "" }];
  }
  try {
    return [{ type: "text", text: JSON.stringify(value) ?? String(value) }];
  } catch {
    return [{ type: "text", text: String(value) }];
  }
}

/**
 * Dispatcher-side sandbox guardrail: allows read-only metadata inspection
 * (`resolveWorkspaceRoot` and private Symbol facts attached during input prep)
 * while forbidding every mutating/executing `SandboxPort` method so a model turn
 * can never run commands or file I/O directly.
 */
export function toDispatcherForbiddenSandbox(
  sandbox: SandboxExecutor,
  options: { workspaceRootPending?: boolean } = {},
): SandboxExecutor {
  const forbidden = createDispatcherForbiddenSandbox(
    options.workspaceRootPending === true ? null : undefined,
  );
  const blocked = new Set<string | symbol>([
    "exec",
    "readFile",
    "writeFile",
    "readFileBytes",
    "writeFileBytes",
    "startProcess",
  ]);
  return new Proxy(sandbox, {
    get(target, prop, receiver) {
      if (prop === DISPATCHER_WORKSPACE_ROOT_UNKNOWN && options.workspaceRootPending === true) {
        return true;
      }
      if (blocked.has(prop)) {
        const fn = Reflect.get(forbidden, prop, forbidden);
        return typeof fn === "function" ? fn.bind(forbidden) : fn;
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Only codemode and proxied MCP calls need MCP server clients connected on the tool worker. */
export function shouldAttachWorkerMcp(toolName?: string): boolean {
  if (toolName === undefined) return true;
  return toolName === CODEMODE_TOOL_NAME
    || toolName === "mcp_invoke"
    || toolName.startsWith("mcp__");
}

/** True when a built-in tool runs as host-side orchestration (`call_agent_*`) rather than in the sandbox worker. */
export function isHostOrchestrationTool(tool: unknown): boolean {
  if (!isObjectRecord(tool)) return false;
  const meta = tool.metadata;
  return isObjectRecord(meta) && meta.openmaHostOrchestration === true;
}

const TERMINAL_OUTCOME_RESULTS = new Set<string>([
  "satisfied",
  "max_iterations_reached",
  "failed",
  "interrupted",
]);

/** Locate the most recent active (unterminated) primary-thread `user.define_outcome`
 * and its next evaluation iteration from persisted application history events. */
export function findActiveManagedOutcome(
  events: readonly SessionEventView[],
): {
  event: Extract<SessionEventView, { type: "user.define_outcome" }>;
  initialIteration: number;
} | null {
  const terminated = new Set<string>();
  const revisions = new Map<string, number>();
  for (let idx = events.length - 1; idx >= 0; idx -= 1) {
    const candidate = events[idx]!;
    if (candidate.type === "span.outcome_evaluation_end") {
      if (TERMINAL_OUTCOME_RESULTS.has(candidate.result)) {
        terminated.add(candidate.outcomeId);
      } else if (candidate.result === "needs_revision") {
        revisions.set(candidate.outcomeId, (revisions.get(candidate.outcomeId) ?? 0) + 1);
      }
      continue;
    }
    if (candidate.type === "user.define_outcome") {
      if (terminated.has(candidate.outcomeId)) return null;
      return {
        event: candidate,
        initialIteration: revisions.get(candidate.outcomeId) ?? 0,
      };
    }
    if (candidate.type === "user.message") {
      // A new user message superseded any earlier outcome.
      return null;
    }
  }
  return null;
}

export function toolRequestExecutionFence(fence: ToolRequestFence): SessionExecutionFence {
  return {
    ...toolRequestSandboxTokenRef({
      workspaceId: fence.workspaceId,
      sessionId: fence.sessionId,
      requestId: fence.requestId,
      attemptId: fence.attemptId,
      ownerId: fence.ownerId,
      generation: fence.generation,
    }),
    expiresAt: fence.expiresAt,
  };
}

export function hasDispatchedUnknownWarning(
  events: ReadonlyArray<{ type: string; source?: string; details?: unknown }>,
  toolUseId: string,
): boolean {
  return events.some(
    (candidate) => candidate.type === "session.warning"
      && candidate.source === "tool_outcome_unknown"
      && (candidate.details as Record<string, unknown> | undefined)?.tool_use_id === toolUseId,
  );
}

export function buildDispatchedUnknownWarningEvent(toolUseId: string): {
  type: "session.warning";
  source: "tool_outcome_unknown";
  message: string;
  details: { outcome: "dispatched_unknown"; tool_use_id: string };
} {
  return {
    type: "session.warning",
    source: "tool_outcome_unknown",
    message: "The tool outcome is unknown. Observe its error; another attempt at the same effect requires explicit authorization.",
    details: { outcome: "dispatched_unknown", tool_use_id: toolUseId },
  };
}

export function isSandboxPlacedHarness(harnessName?: string): boolean {
  const id = harnessName || "default";
  if (id === "acp-sandbox") return true;
  return getHarnessCatalog().data.some(
    (descriptor) => descriptor.id === id && descriptor.execution.placement === "sandbox",
  );
}

export function isRequiresActionIdleWireEvent(event: {
  type?: string;
  stop_reason?: unknown;
  stopReason?: unknown;
}): boolean {
  if (event.type !== "session.status_idle") return false;
  const stop = (event.stop_reason ?? event.stopReason) as { type?: unknown } | undefined;
  return stop?.type === "requires_action";
}

export interface NodeManagedToolWorkerDependencies {
  store: ToolRequestStorePort;
  workerId: string;
  context: SessionExecutionContextSourcePort;
  executeInSandbox<T>(input: {
    workspaceId: string;
    session: Session;
    environment: Environment;
    abortSignal: AbortSignal;
    executionFence?: SessionExecutionFence;
    fenceActive(): Promise<boolean>;
    run(sandbox: SandboxExecutor): Promise<T>;
  }): Promise<T>;
  buildExecutableTools(input: {
    workspaceId: string;
    session: Session;
    environment: Environment;
    sandbox: SandboxExecutor;
    toolName?: string;
  }): Promise<Record<string, unknown>>;
  disposeTools?(tools: Record<string, unknown>): Promise<void>;
  publishToolResult(input: {
    workspaceId: string;
    sessionId: string;
    requestId: string;
    toolUseId: string;
    content: ToolResultContentBlock[];
    isError: boolean;
  }): Promise<void>;
  leaseTtlMs?: number;
  pollLimit?: number;
  maxSessionConcurrency?: number;
  resourceLockTimeoutMs?: number;
  maxAttempts?: number;
  pollIntervalMs?: number;
  maxPollIntervalMs?: number;
  clock?: { now(): Date };
  onMetric?(event: ToolWorkerMetricEvent): void;
  onError?(error: Error): void;
}

/**
 * Independent durable tool worker for the Node control plane.
 * Polls `managed_tool_requests`, acquires fenced per-resource locks, executes
 * built-in sandbox tools outside the model dispatcher, and publishes canonical
 * `user.tool_result` receipts strictly in admission order.
 */
export class NodeManagedToolWorker {
  private readonly worker: ToolRequestWorker;
  private readonly clock: { now(): Date };
  private controller: AbortController | null = null;
  private loop: Promise<void> | null = null;

  constructor(private readonly dependencies: NodeManagedToolWorkerDependencies) {
    this.clock = dependencies.clock ?? { now: () => new Date() };
    this.worker = new ToolRequestWorker({
      store: dependencies.store,
      workerId: dependencies.workerId,
      leaseTtlMs: dependencies.leaseTtlMs ?? 30_000,
      pollLimit: dependencies.pollLimit ?? 8,
      maxSessionConcurrency: dependencies.maxSessionConcurrency ?? 4,
      resourceLockTimeoutMs: dependencies.resourceLockTimeoutMs ?? 60_000,
      maxAttempts: dependencies.maxAttempts ?? 3,
      pollIntervalMs: dependencies.pollIntervalMs ?? 25,
      maxPollIntervalMs: dependencies.maxPollIntervalMs ?? 500,
      now: () => this.clock.now().toISOString(),
      onMetric: dependencies.onMetric,
      execute: async (request, signal, fence) => this.executeRequest(request, signal, fence),
      onCompleted: async (request) => this.publishCompleted(request),
    });
  }

  start(): void {
    if (this.controller !== null) return;
    const controller = new AbortController();
    this.controller = controller;
    this.loop = this.worker.run(controller.signal).catch((error) => {
      if (controller.signal.aborted) return;
      this.dependencies.onError?.(error instanceof Error ? error : new Error(String(error)));
    });
  }

  async stop(): Promise<void> {
    const controller = this.controller;
    const loop = this.loop;
    this.controller = null;
    this.loop = null;
    controller?.abort(new Error("NodeManagedToolWorker stopped"));
    await loop;
  }

  wake(): void {
    this.worker.wake();
  }

  getMetrics(): ToolWorkerMetricsSnapshot {
    return this.worker.getMetrics();
  }

  /** Cancel queued/claimed SQL requests and abort any in-flight local attempts. */
  async cancelSession(scope: {
    workspaceId: string;
    sessionId: string;
    sessionThreadId?: string;
  }): Promise<ToolRequest[]> {
    this.worker.abortSession(scope);
    return this.dependencies.store.cancelSession({
      workspaceId: scope.workspaceId,
      sessionId: scope.sessionId,
      ...(scope.sessionThreadId !== undefined ? { sessionThreadId: scope.sessionThreadId } : {}),
      cancelledAt: this.clock.now().toISOString(),
    });
  }

  /** Run a single bounded poll + reclaim + publish tick (useful for tests). */
  runOnce(scope?: { workspaceId?: string; sessionId?: string }): Promise<boolean> {
    const signal = this.controller?.signal ?? new AbortController().signal;
    return this.worker.runOnce(signal, scope);
  }

  private async executeRequest(
    request: ToolRequest,
    signal: AbortSignal,
    fence: ToolRequestFence,
  ): Promise<Pick<ToolRequestResult, "status" | "content" | "isError" | "outcome">> {
    signal.throwIfAborted();
    const context = await this.dependencies.context.find({
      workspaceId: request.workspaceId,
      sessionId: request.sessionId,
    });
    if (context === null) {
      return {
        status: "failed",
        isError: true,
        content: `Session ${request.sessionId} execution context was not found`,
      };
    }
    const executionFence = toolRequestExecutionFence(fence);
    const fenceActive = async (): Promise<boolean> => {
      if (signal.aborted) return false;
      const latest = await this.dependencies.store.find({ requestId: fence.requestId });
      return latest !== null
        && latest.state === "claimed"
        && latest.claim !== null
        && latest.claim.attemptId === fence.attemptId
        && latest.claim.generation === fence.generation;
    };

    const rawArgs = isObjectRecord(request.args) ? request.args : {};
    const resolved = resolveProxiedToolCall(request.toolName, rawArgs);
    const bypassSandbox = resolved.toolName === "web_search"
      || resolved.toolName === "mcp_invoke"
      || resolved.toolName.startsWith("mcp__");
    const runTool = async (sandbox: SandboxExecutor): Promise<unknown> => {
      const tools = await this.dependencies.buildExecutableTools({
        workspaceId: request.workspaceId,
        session: context.session,
        environment: context.environment,
        sandbox,
        toolName: resolved.toolName,
      });
      try {
        const tool = tools[resolved.toolName] as ExecutableTool | undefined;
        if (!tool?.execute) {
          throw new Error(`Tool "${resolved.toolName}" is not executable on the tool worker`);
        }
        return await tool.execute(resolved.args, {
          abortSignal: signal,
          messages: [],
          toolCallId: request.toolUseId,
        });
      } finally {
        await this.dependencies.disposeTools?.(tools);
      }
    };

    try {
      const value = bypassSandbox
        ? await runTool(createDispatcherForbiddenSandbox() as unknown as SandboxExecutor)
        : await this.dependencies.executeInSandbox({
            workspaceId: request.workspaceId,
            session: context.session,
            environment: context.environment,
            abortSignal: signal,
            executionFence,
            fenceActive,
            run: runTool,
          });
      return {
        status: "succeeded",
        isError: false,
        content: value,
      };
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
    }
  }

  private async publishCompleted(request: ToolRequest): Promise<void> {
    if (request.result === null) return;
    // Child subagent threads wait directly on `SqlToolRequestStore` via a
    // non-parking dispatcher so they stay inside their parent's thread flow.
    if ((request.sessionThreadId ?? "sthr_primary") !== "sthr_primary") return;
    await this.dependencies.publishToolResult({
      workspaceId: request.workspaceId,
      sessionId: request.sessionId,
      requestId: request.id,
      toolUseId: request.toolUseId,
      content: toToolResultContentBlocks(request.result.content),
      isError: request.result.isError,
    });
  }
}

/**
 * Create a durable `ToolDispatcherPort` + scoped `ToolRequestWorker` pair for
 * legacy `/v1/oma` sessions that still execute through `NodeHarnessRuntime`.
 * Routes every built-in tool through `SqlToolRequestStore` with zero in-loop fallback.
 */
export function createLegacySqlToolDispatcher(input: {
  store: ToolRequestStorePort;
  workspaceId: string;
  sessionId: string;
  workerId: string;
  getTools(): Record<string, unknown>;
}): { dispatcher: ToolDispatcherPort; stop(): void } {
  const controller = new AbortController();
  const worker = new ToolRequestWorker({
    store: input.store,
    workerId: input.workerId,
    leaseTtlMs: 30_000,
    pollLimit: 4,
    maxSessionConcurrency: 4,
    execute: async (request, signal) => {
      const rawArgs = isObjectRecord(request.args) ? request.args : {};
      const resolved = resolveProxiedToolCall(request.toolName, rawArgs);
      const tool = input.getTools()[resolved.toolName] as ExecutableTool | undefined;
      if (!tool?.execute) {
        return {
          status: "failed",
          isError: true,
          content: `Tool "${resolved.toolName}" is not executable`,
        };
      }
      const value = await tool.execute(resolved.args, {
        abortSignal: signal,
        messages: [],
        toolCallId: request.toolUseId,
      });
      return { status: "succeeded", isError: false, content: value };
    },
  });

  let polling = false;
  let dirty = false;
  const pump = (): void => {
    if (controller.signal.aborted) return;
    if (polling) {
      dirty = true;
      return;
    }
    polling = true;
    void (async () => {
      try {
        do {
          dirty = false;
          const { started } = await worker.pollAndStart(controller.signal, {
            workspaceId: input.workspaceId,
            sessionId: input.sessionId,
          });
          for (const task of started) {
            void task.finally(() => pump());
          }
        } while (dirty && !controller.signal.aborted);
      } finally {
        polling = false;
      }
    })();
  };

  const dispatcher = new ToolRequestDispatcher({
    store: input.store,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    pollIntervalMs: 10,
    parkAfterEnqueue: false,
    onEnqueued: () => {
      queueMicrotask(pump);
    },
  });

  return {
    dispatcher,
    stop: () => controller.abort(new Error("legacy tool dispatcher stopped")),
  };
}

/**
 * Factory wiring `NodeManagedToolWorker` against the managed session events
 * admission port with optimistic concurrency retry and structured logging.
 */
export function createManagedNodeToolWorker(input: {
  store: ToolRequestStorePort;
  workerId: string;
  context: NodeManagedToolWorkerDependencies["context"];
  executeInSandbox: NodeManagedToolWorkerDependencies["executeInSandbox"];
  buildExecutableTools: NodeManagedToolWorkerDependencies["buildExecutableTools"];
  disposeTools?: NodeManagedToolWorkerDependencies["disposeTools"];
  sendSessionEvents(workspaceId: string, command: {
    sessionId: string;
    idempotencyKey: string;
    events: Array<{
      type: "user.tool_result";
      toolUseId: string;
      content: ToolResultContentBlock[];
      isError: boolean;
    }>;
  }): Promise<{ type: string }>;
  logger: {
    warn(obj: Record<string, unknown>, msg: string): void;
    error(obj: Record<string, unknown>, msg: string): void;
  };
}): NodeManagedToolWorker {
  return new NodeManagedToolWorker({
    store: input.store,
    workerId: input.workerId,
    context: input.context,
    executeInSandbox: input.executeInSandbox,
    buildExecutableTools: input.buildExecutableTools,
    disposeTools: input.disposeTools,
    publishToolResult: async ({ workspaceId, sessionId, requestId, toolUseId, content, isError }) => {
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const sent = await input.sendSessionEvents(workspaceId, {
          sessionId,
          idempotencyKey: `tool-result:${requestId}`,
          events: [{ type: "user.tool_result", toolUseId, content, isError }],
        });
        if (sent.type === "accepted" || sent.type === "not_found") {
          return;
        }
        if (sent.type === "invalid_request" || sent.type === "idempotency_conflict") {
          input.logger.warn(
            {
              op: "main-node.tool_worker.publish_rejected",
              workspaceId,
              sessionId,
              requestId,
              toolUseId,
              resultType: sent.type,
            },
            "Managed tool result publication was rejected by session admission",
          );
          return;
        }
        if (sent.type === "version_conflict" && attempt < 4) {
          await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
          continue;
        }
        throw new Error(`Failed to publish tool result ${requestId} (${sent.type})`);
      }
    },
    onMetric: (event) => {
      if (
        event.type === "unknown_outcome" ||
        event.type === "exhausted" ||
        event.type === "lock_timeout" ||
        event.type === "stale_result_rejected" ||
        event.type === "redelivered"
      ) {
        input.logger.warn({ op: `main-node.tool_worker.${event.type}`, ...event }, "Managed tool worker event");
      }
    },
    onError: (err) => input.logger.error({ err, op: "main-node.tool_worker.failed" }, "Managed tool worker failed"),
  });
}
