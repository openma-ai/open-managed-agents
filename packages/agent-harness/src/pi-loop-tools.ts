import { isDispatchedUnknown, parkUnknownToolRetry, recordUnknownToolOutcome, requireUnknownReplayAuthorization } from "./unknown-tool-retry";
import { Type, type ImageContent, type TextContent } from "@earendil-works/pi-ai";
import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ToolConcurrencyScheduler } from "@open-managed-agents/session-runtime-contract/tool-dispatch";
import { z } from "zod";
import type { HarnessContext } from "./interface";
import { getDeclaredToolCapability, resolveToolCapability } from "./tool-capabilities";
import { AUTO_PERMISSION_ASK, ToolFailureError } from "./tools";

export const TOOL_HOLD_RESULT = Symbol.for("openma.toolHoldResult");

export interface HeldToolResult {
  readonly [TOOL_HOLD_RESULT]: true;
  readonly externalHandle?: string;
  readonly note?: string;
}

/**
 * Primitive for long-running / non-blocking tools (Vercel serverless jobs,
 * background coding workers, pi-bot durable jobs): returning `holdToolCall(...)`
 * emits `agent.tool_held`, parks the thread in `parked_worker` releasing its
 * runner slot immediately, and resumes durably when `agent.tool_result` lands.
 */
export function holdToolCall(externalHandle?: string, note?: string): HeldToolResult {
  return {
    [TOOL_HOLD_RESULT]: true,
    ...(externalHandle !== undefined ? { externalHandle } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

export function isHeldToolResult(value: unknown): value is HeldToolResult {
  return typeof value === "object" && value !== null && (value as Record<PropertyKey, unknown>)[TOOL_HOLD_RESULT] === true;
}

export interface ToolsToPiOptions {
  /** Shared CC-style partitioned concurrency scheduler. When supplied, every
   * tool advertises `executionMode: "parallel"` to `pi-agent-core` so mixed
   * batches never degrade to whole-batch sequential; per-call concurrency and
   * resource/exclusive barriers are enforced by `scheduler` in admission order. */
  scheduler?: ToolConcurrencyScheduler;
}

export function toolsToPi(ctx: HarnessContext, options?: ToolsToPiOptions): AgentTool[] {
  const scheduler = options?.scheduler;
  return Object.entries(ctx.tools).map(([name, raw]) => {
    const tool = raw as {
      description?: string;
      inputSchema?: unknown;
      parameters?: unknown;
      metadata?: {
        openmaHostOrchestration?: boolean;
        openmaPermission?: {
          policy?: string;
          evaluate?: (
            id: string,
            args: Record<string, unknown>,
            signal?: AbortSignal,
          ) => Promise<{ decision: "allow" | "deny" | "ask"; reason?: string }>;
        };
      };
      execute?: (input: unknown, options?: unknown) => Promise<unknown>;
    };
    const schema = toJsonSchema(tool.inputSchema ?? tool.parameters);
    const declared = getDeclaredToolCapability(tool);
    // Undeclared tools (including MCP tools without an explicit parallel_safe
    // declaration) fail closed to sequential execution when no partitioned
    // scheduler is supplied so `toolExecution: "parallel"` never overlaps unsafe
    // or unknown tools. With a shared `scheduler`, `pi-agent-core` launches all
    // thunks in admission order and `scheduler` enforces per-call barriers.
    const executionMode: "parallel" | "sequential" = scheduler
      ? "parallel"
      : declared?.concurrency === "parallel_safe" && declared.sideEffects === false
        ? "parallel"
        : "sequential";
    return {
      name,
      label: name,
      description: tool.description ?? name,
      parameters: Type.Unsafe<Record<string, unknown>>(schema),
      executionMode,
      execute: async (toolCallId, params, signal) => {
        if (!tool.execute) {
          if (parkUnknownToolRetry(ctx.runtime) || requireUnknownReplayAuthorization(ctx.runtime, name, params, toolCallId)) {
            return {
              content: [{ type: "text", text: "Execution is parked pending explicit unknown-outcome authorization." }],
              details: { openmaPendingConfirmation: true },
              terminate: true,
            };
          }
          ctx.runtime.pendingConfirmations ??= [];
          ctx.runtime.pendingConfirmations.push(toolCallId);
          return {
            content: [{ type: "text", text: "Tool confirmation required" }],
            details: { openmaPendingConfirmation: true },
            terminate: true,
          };
        }
        const capability = resolveToolCapability(tool, params);
        const runBody = async (): Promise<AgentToolResult<any>> => {
          if (parkUnknownToolRetry(ctx.runtime) || requireUnknownReplayAuthorization(ctx.runtime, name, params, toolCallId)) {
            return {
              content: [{ type: "text", text: "Execution is parked pending explicit unknown-outcome authorization." }],
              details: { openmaPendingConfirmation: true },
              terminate: true,
            };
          }
          try {
            // Host-orchestration tools (subagent thread control) coordinate live
            // session threads without touching SandboxPort. MCP and sandbox/IO
            // tools route through the durable ToolDispatcherPort.
            if (tool.metadata?.openmaHostOrchestration === true) {
              const value = await tool.execute!(params, { toolCallId, messages: [], abortSignal: signal });
              if (isHeldToolResult(value)) {
                ctx.runtime.pendingConfirmations ??= [];
                if (!ctx.runtime.pendingConfirmations.includes(toolCallId)) {
                  ctx.runtime.pendingConfirmations.push(toolCallId);
                }
                ctx.runtime.pendingDispatches ??= [];
                if (!ctx.runtime.pendingDispatches.includes(toolCallId)) {
                  ctx.runtime.pendingDispatches.push(toolCallId);
                }
                return {
                  content: [{ type: "text", text: value.note ?? "Tool execution held pending asynchronous completion." }],
                  details: {
                    openmaPendingConfirmation: true,
                    openmaToolHeld: true,
                    ...(value.externalHandle !== undefined ? { externalHandle: value.externalHandle } : {}),
                  },
                  terminate: true,
                };
              }
              const record = value && typeof value === "object" ? value as Record<string, any> : undefined;
              const nestedDetails = record?.details && typeof record.details === "object"
                ? record.details as Record<string, any>
                : undefined;
              if (record?.[AUTO_PERMISSION_ASK] === "ask" || nestedDetails?.openmaPendingConfirmation === true) {
                if (!ctx.runtime.pendingConfirmations?.includes(toolCallId)) {
                  ctx.runtime.pendingConfirmations ??= [];
                  ctx.runtime.pendingConfirmations.push(toolCallId);
                }
                const reason = typeof record?.openmaPermissionReason === "string"
                  ? record.openmaPermissionReason
                  : typeof nestedDetails?.openmaPermissionReason === "string"
                    ? nestedDetails.openmaPermissionReason
                    : "Tool confirmation required";
                const content = Array.isArray(record?.content)
                  ? record.content
                  : [{ type: "text", text: reason }];
                return {
                  content,
                  details: { openmaPendingConfirmation: true, openmaPermissionDecision: "ask", openmaPermissionReason: reason },
                  terminate: true,
                };
              }
              return { content: valueToPiContent(value), details: value };
            }
            // Evaluate `auto` permission policies before dispatching so `deny` and
            // `ask` short-circuit without enqueuing work on the durable worker.
            const permission = tool.metadata?.openmaPermission;
            if (permission?.policy === "auto" && permission.evaluate) {
              const decision = await permission.evaluate(
                toolCallId,
                params && typeof params === "object" && !Array.isArray(params)
                  ? params as Record<string, unknown>
                  : {},
                signal,
              );
              if (decision.decision === "deny") {
                const suffix = decision.reason ? `: ${decision.reason}` : "";
                throw new ToolFailureError(`Error: Tool execution denied by auto permission policy${suffix}`);
              }
              if (decision.decision === "ask") {
                if (!ctx.runtime.pendingConfirmations?.includes(toolCallId)) {
                  ctx.runtime.pendingConfirmations ??= [];
                  ctx.runtime.pendingConfirmations.push(toolCallId);
                }
                const reason = decision.reason ?? "Permission confirmation required";
                return {
                  content: [{ type: "text", text: reason }],
                  details: { openmaPendingConfirmation: true, openmaPermissionDecision: "ask", openmaPermissionReason: reason },
                  terminate: true,
                };
              }
            }
            // Every non-host-orchestration executable tool MUST route through the
            // durable ToolDispatcherPort — never fall back to synchronous in-loop execution.
            const dispatcher = ctx.runtime.toolDispatcher;
            if (!dispatcher) {
              throw new Error(
                `Tool "${name}" requires a durable toolDispatcher on HarnessRuntime; synchronous in-loop execution is disabled.`,
              );
            }
            const result = await dispatcher.dispatch(
              {
                toolCallId,
                toolName: name,
                args: params,
                concurrency: capability.concurrency,
                ...(capability.resourceKey !== undefined ? { resourceKey: capability.resourceKey } : {}),
              },
              signal ?? new AbortController().signal,
            );
            if (result.pending || result.held) {
              ctx.runtime.pendingConfirmations ??= [];
              if (!ctx.runtime.pendingConfirmations.includes(toolCallId)) {
                ctx.runtime.pendingConfirmations.push(toolCallId);
              }
              ctx.runtime.pendingDispatches ??= [];
              if (!ctx.runtime.pendingDispatches.includes(toolCallId)) {
                ctx.runtime.pendingDispatches.push(toolCallId);
              }
              return {
                content: valueToPiContent(result.content),
                details: {
                  openmaPendingConfirmation: true,
                  openmaToolRequestId: result.requestId ?? toolCallId,
                  ...(result.held ? { openmaToolHeld: true } : {}),
                  ...(result.externalHandle !== undefined ? { externalHandle: result.externalHandle } : {}),
                },
                terminate: true,
              };
            }
            if (result.outcome === "dispatched_unknown") {
              recordUnknownToolOutcome(ctx.runtime, toolCallId);
              return {
                content: valueToPiContent(result.content),
                details: {
                  openmaDispatchedUnknown: true,
                  result: result.content,
                },
                isError: true,
              };
            }
            return {
              content: valueToPiContent(result.content),
              details: result.content,
              ...(result.isError ? { isError: true } : {}),
            };
          } catch (error) {
            if (!isDispatchedUnknown(error)) throw error;
            recordUnknownToolOutcome(ctx.runtime, toolCallId);
            // Pi must see a real error result before deciding its next action.
            // Never replay here, nor fabricate a retry request on its behalf.
            throw error;
          }
        };
        return await (scheduler ? scheduler.run(capability, runBody) : runBody());
      },
    };
  });
}

function toJsonSchema(input: unknown): Record<string, unknown> {
  if (!input || typeof input !== "object") {
    return { type: "object", additionalProperties: true };
  }
  const candidate = input as { jsonSchema?: unknown; _zod?: unknown };
  if (candidate.jsonSchema && typeof candidate.jsonSchema === "object") {
    return candidate.jsonSchema as Record<string, unknown>;
  }
  try {
    return z.toJSONSchema(input as z.ZodType) as Record<string, unknown>;
  } catch {
    return input as Record<string, unknown>;
  }
}

function toPiContentBlock(item: unknown): TextContent | ImageContent | null {
  if (!item || typeof item !== "object") return null;
  const block = item as Record<string, unknown>;
  if (block.type === "text" && typeof block.text === "string") {
    return { type: "text", text: block.text };
  }
  if (block.type === "image" && typeof block.data === "string" && typeof block.mimeType === "string") {
    return { type: "image", mimeType: block.mimeType, data: block.data };
  }
  if (block.type === "image" && block.source && typeof block.source === "object") {
    const source = block.source as Record<string, unknown>;
    if (
      source.type === "base64" &&
      typeof source.data === "string" &&
      typeof source.media_type === "string"
    ) {
      return { type: "image", mimeType: source.media_type, data: source.data };
    }
  }
  return null;
}

export function valueToPiContent(value: unknown): Array<TextContent | ImageContent> {
  if (typeof value === "string") return [{ type: "text", text: value }];
  const singleBlock = toPiContentBlock(value);
  if (singleBlock) return [singleBlock];
  if (Array.isArray(value) && value.length > 0) {
    const mapped = value.map(toPiContentBlock);
    if (mapped.every((entry): entry is TextContent | ImageContent => entry !== null)) {
      return mapped;
    }
  }
  if (value && typeof value === "object" && !Array.isArray(value) && "content" in value) {
    const mcp = value as { content?: unknown; structuredContent?: unknown };
    if (Array.isArray(mcp.content)) {
      const blocks = mcp.content.map((part) =>
        toPiContentBlock(part) ?? { type: "text" as const, text: JSON.stringify(part) ?? String(part) },
      );
      if (blocks.length > 0) return blocks;
      if (mcp.structuredContent !== undefined) {
        return [{ type: "text", text: JSON.stringify(mcp.structuredContent) ?? "" }];
      }
      return [{ type: "text", text: "" }];
    }
  }
  return [{ type: "text", text: JSON.stringify(value) ?? String(value) }];
}
