/**
 * Zero-BoxLite Standalone Pull Tool Worker Primitive (ADR 0018).
 *
 * Runs directly on a personal PC or inside any container/sandbox without
 * BoxLite, Docker, or a remote VM dispatcher. Wraps `SessionSlotRunner` over
 * any `ToolRequestStorePort` (local SQLite, PostgreSQL, MySQL, or HTTP pull)
 * and executes OMA built-in tools via `LocalSubprocessSandbox` (or any custom
 * `SandboxPort`).
 */

import { resolve } from "node:path";
import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import {
  buildTools,
  disposeTools,
  ToolFailureError,
  type HarnessContext,
} from "@open-managed-agents/agent-harness";
import type { SandboxPort } from "@open-managed-agents/sandbox";
import { LocalSubprocessSandbox } from "@open-managed-agents/sandbox/adapters/local-subprocess";
import type {
  ToolRequest,
  ToolRequestFence,
  ToolRequestStorePort,
} from "@open-managed-agents/session-runtime-contract/tool-dispatch";
import {
  SessionSlotRunner,
  type SlotLeaseFence,
} from "@open-managed-agents/session-runtime-contract/slot-runner";
import type { InProcessWakeScheduler } from "@open-managed-agents/session-runtime-contract/projection";

interface LocalToolSlotFence extends SlotLeaseFence {
  readonly requestFence: ToolRequestFence;
}

export interface LocalPullToolWorkerOptions {
  /** Stable worker owner identity recorded in durable claim leases. */
  ownerId: string;
  /** Durable tool-request queue/store (SQLite, PostgreSQL, MySQL, or in-memory). */
  store: ToolRequestStorePort;
  /** Local workspace root for default `LocalSubprocessSandbox` (zero BoxLite). */
  cwd?: string;
  /** Optional custom SandboxPort or per-request sandbox resolver. */
  sandbox?: SandboxPort | ((request: ToolRequest) => Promise<SandboxPort> | SandboxPort);
  /** Optional custom tool executor (falls back to OMA built-in `agent_toolset_20260401`). */
  executeTool?: (
    request: ToolRequest,
    context: { sandbox: SandboxPort; signal: AbortSignal },
  ) => Promise<{ content: unknown; isError?: boolean }>;
  /** Optional agent toolset config used by `buildTools` (defaults to full built-in toolset). */
  agentConfig?: Partial<AgentConfig>;
  /** Optional push-wake scheduler to wake immediately on `tool` events. */
  wakeScheduler?: InProcessWakeScheduler;
  /** Maximum concurrent tool slots claimed in flight (default 4). */
  maxSlots?: number;
  /** Maximum concurrent leases claimed within a single Session (default 4). */
  maxSessionConcurrency?: number;
  /** Claim lease TTL in milliseconds (default 30_000). */
  leaseTtlMs?: number;
  /** Base polling interval when idle (default 100ms). */
  pollIntervalMs?: number;
  /** Maximum adaptive backoff polling interval (default 2_000ms). */
  maxPollIntervalMs?: number;
  /** Optional scope filters. */
  workspaceId?: string;
  sessionId?: string;
  toolNames?: readonly string[];
  nowMs?: () => number;
  /**
   * Optional publisher invoked in admission order for completed tool requests.
   * When provided, each published request is marked via `store.markPublished(...)`.
   */
  publishResult?: (request: ToolRequest) => Promise<void>;
  onError?: (error: unknown, request?: ToolRequest) => void;
}

const DEFAULT_LOCAL_WORKER_AGENT: AgentConfig = {
  id: "agent_local_worker",
  version: 1,
  name: "Local Pull Tool Worker",
  model: "local",
  system: "",
  tools: [{ type: "agent_toolset_20260401" }],
  created_at: "1970-01-01T00:00:00.000Z",
};

function normalizeToolOutput(raw: unknown): unknown {
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object" && "output" in raw) {
    return (raw as { output: unknown }).output;
  }
  return raw;
}

/**
 * Standalone, zero-BoxLite pull tool worker assembled over ADR 0018's
 * `SessionSlotRunner` + `ToolRequestStorePort` + `LocalSubprocessSandbox`.
 */
export class LocalPullToolWorker {
  private readonly runner: SessionSlotRunner<ToolRequest, LocalToolSlotFence>;
  private readonly defaultSandbox: SandboxPort | null;
  private unsubWake: (() => void) | null = null;
  private publishChain: Promise<void> = Promise.resolve();

  constructor(private readonly options: LocalPullToolWorkerOptions) {
    const nowMs = options.nowMs ?? (() => Date.now());
    const nowIso = () => new Date(nowMs()).toISOString();
    this.defaultSandbox = options.sandbox && typeof options.sandbox !== "function"
      ? options.sandbox
      : options.sandbox === undefined
        ? new LocalSubprocessSandbox({ workdir: resolve(options.cwd ?? process.cwd()) })
        : null;

    const maxSlots = options.maxSlots ?? 4;
    const leaseTtlMs = options.leaseTtlMs ?? 30_000;

    this.runner = new SessionSlotRunner<ToolRequest, LocalToolSlotFence>({
      ownerId: options.ownerId,
      maxSlots,
      leaseTtlMs,
      pollIntervalMs: options.pollIntervalMs ?? 100,
      maxPollIntervalMs: options.maxPollIntervalMs ?? 2_000,
      nowMs,
      claim: async ({ ownerId, limit, leaseTtlMs: ttl }) => {
        const now = nowIso();
        await options.store.reclaimExpired({
          now,
          workspaceId: options.workspaceId,
          sessionId: options.sessionId,
        });
        const polled = await options.store.poll({
          workerId: ownerId,
          now,
          leaseTtlMs: ttl,
          limit,
          maxSessionConcurrency: options.maxSessionConcurrency ?? maxSlots,
          workspaceId: options.workspaceId,
          sessionId: options.sessionId,
          toolNames: options.toolNames,
          skipReclaim: true,
        });
        if (polled.type === "empty") return [];
        return polled.leases.map((lease) => ({
          item: lease.request,
          fence: {
            id: lease.fence.requestId,
            ownerId: lease.fence.ownerId,
            attemptId: lease.fence.attemptId,
            generation: lease.fence.generation,
            leaseExpiresAtMs: Date.parse(lease.fence.expiresAt) || nowMs() + ttl,
            requestFence: lease.fence,
          },
        }));
      },
      renew: async ({ fence, leaseTtlMs: ttl }) => {
        const res = await options.store.renew({
          fence: fence.requestFence,
          renewedAt: nowIso(),
          leaseTtlMs: ttl,
        });
        if (res.type === "lost") return { type: "lost" };
        return {
          type: "renewed",
          fence: {
            id: res.fence.requestId,
            ownerId: res.fence.ownerId,
            attemptId: res.fence.attemptId,
            generation: res.fence.generation,
            leaseExpiresAtMs: Date.parse(res.fence.expiresAt) || nowMs() + ttl,
            requestFence: res.fence,
          },
        };
      },
      execute: async ({ item: request }, { signal, currentFence }) => {
        const sandbox = await this.resolveSandbox(request);
        let status: "succeeded" | "failed" = "succeeded";
        let content: unknown = "";
        let isError = false;
        try {
          if (options.executeTool) {
            const out = await options.executeTool(request, { sandbox, signal });
            content = out.content;
            isError = out.isError === true;
            if (isError) status = "failed";
          } else {
            const out = await this.runBuiltinTool(request, sandbox, signal);
            content = out.content;
            isError = out.isError;
            if (isError) status = "failed";
          }
        } catch (error) {
          if (signal.aborted) {
            return;
          }
          status = "failed";
          isError = true;
          content = error instanceof Error ? error.message : String(error);
        }

        if (signal.aborted) return;

        await options.store.complete({
          fence: currentFence().requestFence,
          result: {
            status,
            content,
            isError,
            completedAt: nowIso(),
          },
        });

        if (options.publishResult) {
          await this.drainPublishable(nowIso);
        }
      },
      onError: (err, claim) => {
        options.onError?.(err, claim?.item);
      },
    });
  }

  private async resolveSandbox(request: ToolRequest): Promise<SandboxPort> {
    if (typeof this.options.sandbox === "function") {
      return this.options.sandbox(request);
    }
    if (this.defaultSandbox) return this.defaultSandbox;
    return new LocalSubprocessSandbox({ workdir: resolve(this.options.cwd ?? process.cwd()) });
  }

  private async runBuiltinTool(
    request: ToolRequest,
    sandbox: SandboxPort,
    signal: AbortSignal,
  ): Promise<{ content: unknown; isError: boolean }> {
    const agent: AgentConfig = {
      ...DEFAULT_LOCAL_WORKER_AGENT,
      ...this.options.agentConfig,
    };
    const tools: HarnessContext["tools"] = await buildTools(agent, sandbox);
    try {
      const tool = tools[request.toolName] as
        | {
            execute?: (
              args: unknown,
              opts: { toolCallId: string; messages: []; abortSignal: AbortSignal },
            ) => Promise<unknown>;
          }
        | undefined;
      if (!tool?.execute) {
        return {
          content: `Unknown built-in tool: ${request.toolName}`,
          isError: true,
        };
      }
      try {
        const raw = await tool.execute(request.args ?? {}, {
          toolCallId: request.toolUseId,
          messages: [],
          abortSignal: signal,
        });
        return { content: normalizeToolOutput(raw), isError: false };
      } catch (err) {
        if (err instanceof ToolFailureError) {
          return { content: err.message, isError: true };
        }
        throw err;
      }
    } finally {
      await disposeTools(tools).catch(() => undefined);
    }
  }

  private drainPublishable(nowIso: () => string): Promise<void> {
    const publish = this.options.publishResult;
    if (!publish) return Promise.resolve();
    const run = this.publishChain.then(async () => {
      const ready = await this.options.store.listPublishable({
        workspaceId: this.options.workspaceId,
        sessionId: this.options.sessionId,
      });
      for (const req of ready) {
        await publish(req);
        await this.options.store.markPublished({
          requestId: req.id,
          publishedAt: nowIso(),
        });
      }
    });
    this.publishChain = run.catch(() => undefined);
    return run;
  }

  start(signal?: AbortSignal): void {
    if (this.options.wakeScheduler && !this.unsubWake) {
      this.unsubWake = this.options.wakeScheduler.onTarget("tool", () => this.runner.wake());
    }
    this.runner.start(signal);
  }

  async stop(): Promise<void> {
    this.unsubWake?.();
    this.unsubWake = null;
    await this.runner.stop();
    await this.publishChain;
  }

  wake(): void {
    this.runner.wake();
  }

  async drainOnce(): Promise<{ claimed: number; hasMoreHint: boolean }> {
    const res = await this.runner.drainOnce();
    if (this.options.publishResult) {
      const nowIso = () => new Date((this.options.nowMs ?? Date.now)()).toISOString();
      await this.drainPublishable(nowIso);
    }
    return res;
  }

  get inFlightCount(): number {
    return this.runner.getMetrics().inFlight;
  }
}
