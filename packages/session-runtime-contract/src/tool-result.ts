/**
 * Canonical shared tool-result contract, error/exception classifier, and
 * unified HarnessRuntime broadcast writeback port (#412 / #413).
 *
 * Authoritative specification: `docs/tool-result-contract.md`.
 *
 * Both Cloudflare (`apps/agent`) and Node (`packages/control-plane-node`) as
 * well as the shared harness (`packages/agent-harness`) MUST produce tool
 * results through this module so the wire contract, error classification,
 * deny formatting, custom-tool projection, interrupted placeholder, and
 * broadcast writeback semantics never drift across hosts.
 */

import type { ToolResultContentBlock } from "@open-managed-agents/domain/sessions";
import { SessionExecutionLostError } from "./coordination";
import { UNKNOWN_TOOL_RESULT_TEXT } from "./history";
import { asWireEvents } from "./requires-action";
import {
  resolveToolExecutionCapability,
  type ToolDispatcherPort,
  type ToolDispatchOutcome,
  type ToolExecutionCapability,
} from "./tool-dispatch";

export const DEFAULT_TOOL_DENY_MESSAGE = "Tool execution was denied by the user.";

export const DISPATCHED_UNKNOWN_TOOL_RESULT_TEXT =
  "Tool outcome unknown: operation may have committed; another attempt requires explicit authorization.";

export const DISPATCHED_UNKNOWN_WARNING_MESSAGE =
  "The tool outcome is unknown. Observe its error; another attempt at the same effect requires explicit authorization.";

/** Canonical placeholder text closing an interrupted or orphaned tool call. */
export const INTERRUPTED_TOOL_RESULT_TEXT = UNKNOWN_TOOL_RESULT_TEXT;

export type ToolResultFamily = "builtin" | "mcp";

export interface WireToolResultTextBlock {
  type: "text";
  text: string;
}

export interface WireToolResultImageBlock {
  type: "image";
  source:
    | { type: "base64"; media_type: string; data: string }
    | { type: "url"; url: string }
    | { type: "file"; file_id: string };
}

export interface WireToolResultDocumentBlock {
  type: "document";
  source:
    | { type: "base64"; media_type: string; data: string }
    | { type: "text"; media_type: string; data: string }
    | { type: "url"; url: string }
    | { type: "file"; file_id: string };
  title?: string;
  context?: string;
  citations?: { enabled: boolean };
}

/** Canonical wire `ContentBlock` accepted by both CMA APIs and `eventsToMessages`. */
export type WireToolResultContentBlock =
  | WireToolResultTextBlock
  | WireToolResultImageBlock
  | WireToolResultDocumentBlock;

export interface WireAgentToolResultEvent {
  type: "agent.tool_result";
  tool_use_id: string;
  content: string | WireToolResultContentBlock[];
  parent_event_id?: string;
  is_error?: true;
  session_thread_id?: string;
  transcript_only?: true;
  id?: string;
  processed_at?: string;
}

export interface WireAgentMcpToolResultEvent {
  type: "agent.mcp_tool_result";
  mcp_tool_use_id: string;
  content: string | WireToolResultContentBlock[];
  parent_event_id?: string;
  is_error?: true;
  session_thread_id?: string;
  transcript_only?: true;
  id?: string;
  processed_at?: string;
}

export type WireToolResultEvent =
  | WireAgentToolResultEvent
  | WireAgentMcpToolResultEvent;

export interface WireDispatchedUnknownWarningEvent {
  type: "session.warning";
  source: "tool_outcome_unknown";
  message: string;
  session_thread_id?: string;
  details: {
    outcome: "dispatched_unknown";
    tool_use_id: string;
  };
}

export type ToolResultBroadcastEvent =
  | WireAgentToolResultEvent
  | WireAgentMcpToolResultEvent
  | WireDispatchedUnknownWarningEvent;

/**
 * Unified broadcast/writeback port (#412) structurally satisfied by
 * `HarnessRuntime` and thin CF/Node session-host adapters.
 *
 * Every model-facing tool result (in-loop execution, `user.tool_confirmation`
 * allow/deny, durable worker receipt materialization, and interrupted-call
 * closure) flows through this single port.
 */
export interface HarnessBroadcastPort {
  readonly sessionThreadId?: string;
  readonly history?: { getEvents(): readonly object[] };
  broadcast(event: ToolResultBroadcastEvent): void;
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/** MCP calls use their own event family; the `mcp_invoke` proxy tool itself is built-in. */
export function isMcpToolName(toolName: string): boolean {
  return toolName.startsWith("mcp_") && toolName !== "mcp_invoke";
}

export function toolResultFamilyForToolName(toolName: string): ToolResultFamily {
  return isMcpToolName(toolName) ? "mcp" : "builtin";
}

export function toolResultFamilyForUseType(useType: string): ToolResultFamily {
  return useType === "agent.mcp_tool_use" ? "mcp" : "builtin";
}

/**
 * Resolve the canonical result family (`builtin` vs `mcp`) for `toolUseId` by
 * checking committed history first and falling back to `fallbackToolName`.
 */
export function resolveToolResultFamily(
  events: readonly object[],
  toolUseId: string,
  fallbackToolName?: string,
): ToolResultFamily {
  for (const candidate of asWireEvents(events)) {
    if (candidate.id !== toolUseId) continue;
    if (candidate.type === "agent.mcp_tool_use") return "mcp";
    if (candidate.type === "agent.tool_use" || candidate.type === "agent.custom_tool_use") {
      return "builtin";
    }
  }
  return fallbackToolName ? toolResultFamilyForToolName(fallbackToolName) : "builtin";
}

/** PostgreSQL JSONB indexes reject NUL and unpaired UTF-16 surrogates.
 * Unicode mode matches lone surrogates without splitting valid pairs. Apply
 * this to display text only, including results queued by older workers. */
export function normalizeToolResultText(text: string): string {
  return text.replace(/[\u0000\uD800-\uDFFF]/gu, "\uFFFD");
}

function toWireContentBlock(item: unknown): WireToolResultContentBlock | null {
  if (!isObjectRecord(item) || typeof item.type !== "string") return null;
  if (item.type === "text" && typeof item.text === "string") {
    return { type: "text", text: normalizeToolResultText(item.text) };
  }
  if (item.type === "search_result") {
    return {
      type: "text",
      text: safeJsonStringify({
        title: item.title,
        source: item.source,
        content: item.content,
        citations: item.citations,
      }),
    };
  }
  if (item.type === "image") {
    if (typeof item.data === "string" && typeof item.mimeType === "string") {
      return {
        type: "image",
        source: { type: "base64", data: item.data, media_type: item.mimeType },
      };
    }
    if (isObjectRecord(item.source) && typeof item.source.type === "string") {
      const src = item.source;
      if (src.type === "base64" && typeof src.data === "string") {
        const mediaType = typeof src.media_type === "string"
          ? src.media_type
          : typeof src.mediaType === "string"
            ? src.mediaType
            : undefined;
        if (mediaType !== undefined) {
          return {
            type: "image",
            source: { type: "base64", data: src.data, media_type: mediaType },
          };
        }
      }
      if (src.type === "url" && typeof src.url === "string") {
        return { type: "image", source: { type: "url", url: src.url } };
      }
      if (src.type === "file") {
        const fileId = typeof src.file_id === "string"
          ? src.file_id
          : typeof src.fileId === "string"
            ? src.fileId
            : undefined;
        if (fileId !== undefined) {
          return { type: "image", source: { type: "file", file_id: fileId } };
        }
      }
    }
  }
  if (item.type === "document" && isObjectRecord(item.source) && typeof item.source.type === "string") {
    const src = item.source;
    const title = typeof item.title === "string" ? item.title : undefined;
    const context = typeof item.context === "string" ? item.context : undefined;
    const citations = isObjectRecord(item.citations) && typeof item.citations.enabled === "boolean"
      ? { enabled: item.citations.enabled }
      : undefined;
    const meta = {
      ...(title !== undefined ? { title } : {}),
      ...(context !== undefined ? { context } : {}),
      ...(citations !== undefined ? { citations } : {}),
    };
    if ((src.type === "base64" || src.type === "text") && typeof src.data === "string") {
      const mediaType = typeof src.media_type === "string"
        ? src.media_type
        : typeof src.mediaType === "string"
          ? src.mediaType
          : undefined;
      if (mediaType !== undefined) {
        return {
          type: "document",
          source: { type: src.type, data: src.data, media_type: mediaType },
          ...meta,
        };
      }
    }
    if (src.type === "url" && typeof src.url === "string") {
      return { type: "document", source: { type: "url", url: src.url }, ...meta };
    }
    if (src.type === "file") {
      const fileId = typeof src.file_id === "string"
        ? src.file_id
        : typeof src.fileId === "string"
          ? src.fileId
          : undefined;
      if (fileId !== undefined) {
        return { type: "document", source: { type: "file", file_id: fileId }, ...meta };
      }
    }
  }
  return null;
}

function toDomainContentBlock(item: unknown): ToolResultContentBlock | null {
  if (!isObjectRecord(item) || typeof item.type !== "string") return null;
  if (item.type === "text" && typeof item.text === "string") {
    return { type: "text", text: normalizeToolResultText(item.text) };
  }
  if (
    item.type === "search_result" &&
    typeof item.source === "string" &&
    typeof item.title === "string" &&
    isObjectRecord(item.citations) &&
    typeof item.citations.enabled === "boolean" &&
    Array.isArray(item.content) &&
    item.content.every((part) => isObjectRecord(part) && part.type === "text" && typeof part.text === "string")
  ) {
    return {
      type: "search_result",
      citations: { enabled: item.citations.enabled },
      content: (item.content as Array<{ type: "text"; text: string }>).map((part) => ({
        type: "text",
        text: part.text,
      })),
      source: item.source,
      title: item.title,
    };
  }
  if (item.type === "image") {
    if (typeof item.data === "string" && typeof item.mimeType === "string") {
      return {
        type: "image",
        source: { type: "base64", data: item.data, mediaType: item.mimeType },
      };
    }
    if (isObjectRecord(item.source) && typeof item.source.type === "string") {
      const src = item.source;
      if (src.type === "base64" && typeof src.data === "string") {
        const mediaType = typeof src.mediaType === "string"
          ? src.mediaType
          : typeof src.media_type === "string"
            ? src.media_type
            : undefined;
        if (mediaType !== undefined) {
          return { type: "image", source: { type: "base64", data: src.data, mediaType } };
        }
      }
      if (src.type === "url" && typeof src.url === "string") {
        return { type: "image", source: { type: "url", url: src.url } };
      }
      if (src.type === "file") {
        const fileId = typeof src.fileId === "string"
          ? src.fileId
          : typeof src.file_id === "string"
            ? src.file_id
            : undefined;
        if (fileId !== undefined) {
          return { type: "image", source: { type: "file", fileId } };
        }
      }
    }
  }
  if (item.type === "document" && isObjectRecord(item.source) && typeof item.source.type === "string") {
    const src = item.source;
    const title = typeof item.title === "string" ? item.title : undefined;
    const context = typeof item.context === "string" ? item.context : undefined;
    const meta = {
      ...(title !== undefined ? { title } : {}),
      ...(context !== undefined ? { context } : {}),
    };
    if (src.type === "base64" && typeof src.data === "string") {
      const mediaType = typeof src.mediaType === "string"
        ? src.mediaType
        : typeof src.media_type === "string"
          ? src.media_type
          : undefined;
      if (mediaType !== undefined) {
        return { type: "document", source: { type: "base64", data: src.data, mediaType }, ...meta };
      }
    }
    if (src.type === "text" && typeof src.data === "string") {
      return { type: "document", source: { type: "text", data: src.data, mediaType: "text/plain" }, ...meta };
    }
    if (src.type === "url" && typeof src.url === "string") {
      return { type: "document", source: { type: "url", url: src.url }, ...meta };
    }
    if (src.type === "file") {
      const fileId = typeof src.fileId === "string"
        ? src.fileId
        : typeof src.file_id === "string"
          ? src.file_id
          : undefined;
      if (fileId !== undefined) {
        return { type: "document", source: { type: "file", fileId }, ...meta };
      }
    }
  }
  return null;
}

/**
 * Convert an arbitrary tool execution return value (string, structured block,
 * block array, MCP `CallToolResult`, or JSON payload) into canonical wire
 * snake_case `ContentBlock[]`.
 */
export function toToolResultWireContentBlocks(value: unknown): WireToolResultContentBlock[] {
  if (typeof value === "string") return [{ type: "text", text: normalizeToolResultText(value) }];
  if (value === undefined) return [{ type: "text", text: "" }];
  const single = toWireContentBlock(value);
  if (single !== null) return [single];
  if (Array.isArray(value) && value.length > 0) {
    const mapped = value.map(toWireContentBlock);
    if (mapped.every((entry): entry is WireToolResultContentBlock => entry !== null)) {
      return mapped;
    }
  }
  if (isObjectRecord(value) && Array.isArray(value.content)) {
    const blocks = value.content.map(
      (part) => toWireContentBlock(part) ?? { type: "text" as const, text: safeJsonStringify(part) },
    );
    if (blocks.length > 0) return blocks;
    if ("structuredContent" in value && value.structuredContent !== undefined) {
      return [{ type: "text", text: safeJsonStringify(value.structuredContent) }];
    }
    return [{ type: "text", text: "" }];
  }
  return [{ type: "text", text: safeJsonStringify(value) }];
}

/**
 * Convert an arbitrary tool execution return value into canonical domain
 * camelCase `ToolResultContentBlock[]`.
 */
export function toToolResultDomainContentBlocks(value: unknown): ToolResultContentBlock[] {
  if (typeof value === "string") return [{ type: "text", text: normalizeToolResultText(value) }];
  if (value === undefined) return [{ type: "text", text: "" }];
  const single = toDomainContentBlock(value);
  if (single !== null) return [single];
  if (Array.isArray(value) && value.length > 0) {
    const mapped = value.map(toDomainContentBlock);
    if (mapped.every((entry): entry is ToolResultContentBlock => entry !== null)) {
      return mapped;
    }
  }
  if (isObjectRecord(value) && Array.isArray(value.content)) {
    const blocks = value.content.map(
      (part) => toDomainContentBlock(part) ?? ({ type: "text", text: safeJsonStringify(part) } as ToolResultContentBlock),
    );
    if (blocks.length > 0) return blocks;
    if ("structuredContent" in value && value.structuredContent !== undefined) {
      return [{ type: "text", text: safeJsonStringify(value.structuredContent) }];
    }
    return [{ type: "text", text: "" }];
  }
  return [{ type: "text", text: safeJsonStringify(value) }];
}

/**
 * Normalize a CMA event `content` field (`user.tool_result`, `user.custom_tool_result`,
 * or already-normalized `ToolResultContentBlock[]` / `ContentBlock[]`) into canonical
 * wire snake_case `WireToolResultContentBlock[]`.
 *
 * Unlike `toToolResultWireContentBlocks`, an explicit empty array `[]` or
 * omitted `undefined`/`null` stays `[]`.
 */
export function normalizeToolResultContentBlocks(content: unknown): WireToolResultContentBlock[] {
  if (content === undefined || content === null) return [];
  if (Array.isArray(content)) {
    return content.map(
      (part) => toWireContentBlock(part) ?? { type: "text" as const, text: safeJsonStringify(part) },
    );
  }
  return toToolResultWireContentBlocks(content);
}

/** Format a denied `user.tool_confirmation` message identically across CF and Node. */
export function formatDeniedToolMessage(denyMessage?: string | null): string {
  const detail = typeof denyMessage === "string" && denyMessage.trim().length > 0
    ? denyMessage
    : DEFAULT_TOOL_DENY_MESSAGE;
  return `Denied: ${detail}`;
}

/** True when `error` signals that the execution fence or lease was lost. */
export function isExecutionFenceLostError(error: unknown): boolean {
  if (error instanceof SessionExecutionLostError) return true;
  return error instanceof Error && error.name === "ExecutionFenceLostError";
}

/** True when `error` marks a side-effecting dispatch whose outcome is unknown. */
export function isDispatchedUnknownError(error: unknown): boolean {
  return error !== null
    && typeof error === "object"
    && "outcome" in error
    && (error as { outcome?: unknown }).outcome === "dispatched_unknown";
}

/** True when `error` is a structured `ToolFailureError` emitted by built-in tools. */
export function isToolFailureError(error: unknown): error is Error {
  return error instanceof Error && error.name === "ToolFailureError";
}

/**
 * Model-facing error text: error message plus distinct cause message, never a stack trace.
 */
export function formatModelFacingToolError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  let msg = error.message || error.name;
  const cause = error.cause;
  if (cause !== undefined && cause !== null) {
    const causeMessage = cause instanceof Error ? cause.message || cause.name : String(cause);
    if (causeMessage && !msg.includes(causeMessage)) {
      msg += `\ncause: ${causeMessage}`;
    }
  }
  return msg;
}

export type ClassifiedToolExecutionError =
  | {
      readonly kind: "rethrow";
      readonly reason: "fence_lost" | "aborted";
      readonly error: unknown;
    }
  | {
      readonly kind: "dispatched_unknown";
      readonly text: string;
      readonly content: WireToolResultContentBlock[];
      readonly domainContent: ToolResultContentBlock[];
      readonly isError: true;
      readonly outcome: "dispatched_unknown";
    }
  | {
      readonly kind: "tool_failure";
      readonly source: "tool_failure_error" | "unexpected_throw";
      readonly text: string;
      readonly content: WireToolResultContentBlock[];
      readonly domainContent: ToolResultContentBlock[];
      readonly isError: true;
    };

/**
 * Canonical error/exception classifier for tool execution across CF and Node (#413).
 *
 * Rules:
 * - Fence lost / lease stolen (`SessionExecutionLostError`, `ExecutionFenceLostError`)
 *   or an aborted execution signal MUST rethrow and NEVER settle a tool_result.
 * - `dispatched_unknown` MUST settle with `isError: true` and `outcome: "dispatched_unknown"`.
 * - `ToolFailureError` preserves its model-facing message verbatim with `isError: true`.
 * - Any unexpected throw MUST settle with `isError: true` (never a silent success string;
 *   preserves #359).
 */
export function classifyToolExecutionError(
  error: unknown,
  options: { readonly signal?: AbortSignal } = {},
): ClassifiedToolExecutionError {
  if (isExecutionFenceLostError(error)) {
    return { kind: "rethrow", reason: "fence_lost", error };
  }
  if (options.signal?.aborted) {
    return { kind: "rethrow", reason: "aborted", error };
  }
  if (isDispatchedUnknownError(error)) {
    return {
      kind: "dispatched_unknown",
      text: DISPATCHED_UNKNOWN_TOOL_RESULT_TEXT,
      content: [{ type: "text", text: DISPATCHED_UNKNOWN_TOOL_RESULT_TEXT }],
      domainContent: [{ type: "text", text: DISPATCHED_UNKNOWN_TOOL_RESULT_TEXT }],
      isError: true,
      outcome: "dispatched_unknown",
    };
  }
  if (isToolFailureError(error)) {
    const text = error.message || error.name;
    return {
      kind: "tool_failure",
      source: "tool_failure_error",
      text,
      content: [{ type: "text", text }],
      domainContent: [{ type: "text", text }],
      isError: true,
    };
  }
  const text = formatModelFacingToolError(error);
  return {
    kind: "tool_failure",
    source: "unexpected_throw",
    text,
    content: [{ type: "text", text }],
    domainContent: [{ type: "text", text }],
    isError: true,
  };
}

/**
 * Map a thrown tool error inside a durable `ToolRequestWorker` into a typed
 * `ToolRequestResult` payload, rethrowing fence-lost / aborted errors so a
 * stale or cancelled worker never settles the request.
 */
export function toToolRequestErrorResult(
  error: unknown,
  options: { readonly signal?: AbortSignal } = {},
): {
  status: "failed";
  isError: true;
  content: string;
  outcome?: "dispatched_unknown";
} {
  const classified = classifyToolExecutionError(error, options);
  if (classified.kind === "rethrow") {
    throw classified.error;
  }
  if (classified.kind === "dispatched_unknown") {
    return {
      status: "failed",
      isError: true,
      outcome: "dispatched_unknown",
      content: classified.text,
    };
  }
  return {
    status: "failed",
    isError: true,
    content: classified.text,
  };
}

export interface BuildToolResultEventInput {
  family: ToolResultFamily;
  toolUseId: string;
  content: string | WireToolResultContentBlock[];
  /** True only when the model-facing outcome is a tool failure; omitted on success. */
  isError?: boolean | null;
  sessionThreadId?: string | null;
  /** Defaults to `toolUseId`. Pass `null` to omit (e.g. legacy recovery fixtures). */
  parentEventId?: string | null;
  transcriptOnly?: boolean;
  id?: string;
  processedAt?: string | null;
}

/**
 * Build a canonical wire `agent.tool_result` or `agent.mcp_tool_result` event (#413).
 *
 * - `is_error` is emitted ONLY when `isError === true` (omitted on success).
 * - `session_thread_id` is omitted on `"sthr_primary"`.
 * - `parent_event_id` defaults to `toolUseId`.
 */
export function buildToolResultEvent(input: BuildToolResultEventInput): WireToolResultEvent {
  const shared = {
    content: input.content,
    ...(input.parentEventId === null
      ? {}
      : { parent_event_id: input.parentEventId ?? input.toolUseId }),
    ...(input.isError === true ? { is_error: true as const } : {}),
    ...(typeof input.sessionThreadId === "string" && input.sessionThreadId.length > 0 && input.sessionThreadId !== "sthr_primary"
      ? { session_thread_id: input.sessionThreadId }
      : {}),
    ...(input.transcriptOnly === true ? { transcript_only: true as const } : {}),
    ...(typeof input.id === "string" && input.id.length > 0 ? { id: input.id } : {}),
    ...(typeof input.processedAt === "string" && input.processedAt.length > 0
      ? { processed_at: input.processedAt }
      : {}),
  };
  if (input.family === "mcp") {
    return {
      type: "agent.mcp_tool_result",
      mcp_tool_use_id: input.toolUseId,
      ...shared,
    };
  }
  return {
    type: "agent.tool_result",
    tool_use_id: input.toolUseId,
    ...shared,
  };
}

/** Build the canonical error tool result for a denied `user.tool_confirmation`. */
export function buildDeniedToolConfirmationResultEvent(input: {
  family: ToolResultFamily;
  toolUseId: string;
  denyMessage?: string | null;
  sessionThreadId?: string | null;
}): WireToolResultEvent {
  return buildToolResultEvent({
    family: input.family,
    toolUseId: input.toolUseId,
    content: [{ type: "text", text: formatDeniedToolMessage(input.denyMessage) }],
    isError: true,
    sessionThreadId: input.sessionThreadId,
  });
}

/**
 * Project a client `user.custom_tool_result` into a canonical model-facing
 * `agent.tool_result`, preserving multimodal `ContentBlock[]` and `is_error: true`.
 */
export function buildCustomToolResultProjection(input: {
  customToolUseId: string;
  content?: unknown;
  isError?: boolean | null;
  id?: string;
  processedAt?: string | null;
  sessionThreadId?: string | null;
  transcriptOnly?: boolean;
}): WireAgentToolResultEvent {
  return buildToolResultEvent({
    family: "builtin",
    toolUseId: input.customToolUseId,
    content: normalizeToolResultContentBlocks(input.content),
    isError: input.isError === true,
    id: input.id,
    processedAt: input.processedAt,
    sessionThreadId: input.sessionThreadId,
    transcriptOnly: input.transcriptOnly,
  }) as WireAgentToolResultEvent;
}

/**
 * Build the canonical error placeholder closing an interrupted or orphaned tool call.
 *
 * Defaults to `ContentBlock[]` and `INTERRUPTED_TOOL_RESULT_TEXT` (`is_error: true`).
 * `contentFormat: "text"` is reserved for legacy recovery/continuation paths whose
 * persisted fixtures expect a scalar text string.
 */
export function buildInterruptedToolResultEvent(input: {
  family: ToolResultFamily;
  toolUseId: string;
  text?: string;
  sessionThreadId?: string | null;
  id?: string;
  parentEventId?: string | null;
  contentFormat?: "blocks" | "text";
}): WireToolResultEvent {
  const text = input.text ?? INTERRUPTED_TOOL_RESULT_TEXT;
  return buildToolResultEvent({
    family: input.family,
    toolUseId: input.toolUseId,
    content: input.contentFormat === "text" ? text : [{ type: "text", text }],
    isError: true,
    sessionThreadId: input.sessionThreadId,
    id: input.id,
    parentEventId: input.parentEventId,
  });
}

export function buildDispatchedUnknownWarningEvent(
  toolUseId: string,
  sessionThreadId?: string | null,
): WireDispatchedUnknownWarningEvent {
  return {
    type: "session.warning",
    source: "tool_outcome_unknown",
    message: DISPATCHED_UNKNOWN_WARNING_MESSAGE,
    ...(typeof sessionThreadId === "string" && sessionThreadId.length > 0 && sessionThreadId !== "sthr_primary"
      ? { session_thread_id: sessionThreadId }
      : {}),
    details: { outcome: "dispatched_unknown", tool_use_id: toolUseId },
  };
}

export function hasDispatchedUnknownWarning(
  events: readonly object[],
  toolUseId: string,
): boolean {
  return asWireEvents(events).some((candidate) => {
    if (candidate.type !== "session.warning" || candidate.source !== "tool_outcome_unknown") {
      return false;
    }
    const details = candidate.details as Record<string, unknown> | undefined;
    return details?.tool_use_id === toolUseId || details?.toolUseId === toolUseId;
  });
}

function alreadyHasCanonicalToolResult(
  port: HarnessBroadcastPort,
  toolUseId: string,
): boolean {
  const events = port.history?.getEvents();
  if (!events) return false;
  for (const event of asWireEvents(events)) {
    if (event.transcript_only === true) continue;
    if (event.type === "agent.tool_result" && event.tool_use_id === toolUseId) return true;
    if (event.type === "agent.mcp_tool_result" && event.mcp_tool_use_id === toolUseId) return true;
  }
  return false;
}

/**
 * Emit a canonical `agent.tool_result` or `agent.mcp_tool_result` through the
 * unified `HarnessBroadcastPort` (#412).
 *
 * When `deduplicate: true` (default `false`) and `port.history` is present,
 * skips emission idempotently if `toolUseId` already has a canonical result.
 * Returns the emitted event, or `null` if skipped as a duplicate.
 */
export function emitToolResult(
  port: HarnessBroadcastPort,
  input: Omit<BuildToolResultEventInput, "content"> & {
    content: unknown;
    /** When true, preserve raw event-content semantics (`[]`/`undefined` -> `[]`). */
    normalizeEventContent?: boolean;
    /** Skip idempotently when `port.history` already has a canonical result for `toolUseId`. */
    deduplicate?: boolean;
  },
): WireToolResultEvent | null {
  if (input.deduplicate === true && alreadyHasCanonicalToolResult(port, input.toolUseId)) {
    return null;
  }
  const blocks = input.normalizeEventContent
    ? normalizeToolResultContentBlocks(input.content)
    : toToolResultWireContentBlocks(input.content);
  const event = buildToolResultEvent({
    family: input.family,
    toolUseId: input.toolUseId,
    content: blocks,
    isError: input.isError === true,
    sessionThreadId: input.sessionThreadId ?? port.sessionThreadId,
    parentEventId: input.parentEventId,
    transcriptOnly: input.transcriptOnly,
    id: input.id,
    processedAt: input.processedAt,
  });
  port.broadcast(event);
  return event;
}

/**
 * Emit a denied `user.tool_confirmation` result through the unified broadcast port.
 * Idempotent when `deduplicate` is true (default true) and `port.history` already
 * contains a canonical result for `toolUseId`.
 */
export function emitDeniedToolConfirmation(
  port: HarnessBroadcastPort,
  input: {
    family: ToolResultFamily;
    toolUseId: string;
    denyMessage?: string | null;
    sessionThreadId?: string | null;
    deduplicate?: boolean;
  },
): WireToolResultEvent | null {
  if (input.deduplicate !== false && alreadyHasCanonicalToolResult(port, input.toolUseId)) {
    return null;
  }
  const event = buildDeniedToolConfirmationResultEvent({
    family: input.family,
    toolUseId: input.toolUseId,
    denyMessage: input.denyMessage,
    sessionThreadId: input.sessionThreadId ?? port.sessionThreadId,
  });
  port.broadcast(event);
  return event;
}

/**
 * Materialize a durable worker `user.tool_result` (and optional `dispatched_unknown`
 * warning) into a canonical `agent.tool_result` / `agent.mcp_tool_result` through
 * the unified broadcast port. Idempotent on duplicate delivery.
 */
export function emitWorkerToolResult(
  port: HarnessBroadcastPort,
  input: {
    family: ToolResultFamily;
    toolUseId: string;
    content?: unknown;
    isError?: boolean | null;
    outcome?: "dispatched_unknown";
    sessionThreadId?: string | null;
    deduplicate?: boolean;
  },
): WireToolResultEvent | null {
  if (input.deduplicate !== false && alreadyHasCanonicalToolResult(port, input.toolUseId)) {
    return null;
  }
  const threadId = input.sessionThreadId ?? port.sessionThreadId;
  if (input.outcome === "dispatched_unknown") {
    const existing = port.history?.getEvents() ?? [];
    if (!hasDispatchedUnknownWarning(existing, input.toolUseId)) {
      port.broadcast(buildDispatchedUnknownWarningEvent(input.toolUseId, threadId));
    }
  }
  return emitToolResult(port, {
    family: input.family,
    toolUseId: input.toolUseId,
    content: input.content,
    isError: input.isError === true || input.outcome === "dispatched_unknown",
    sessionThreadId: threadId,
    normalizeEventContent: true,
    deduplicate: false,
  });
}

/**
 * Emit a canonical interrupted placeholder result through the unified broadcast port.
 */
export function emitInterruptedToolResult(
  port: HarnessBroadcastPort,
  input: {
    family: ToolResultFamily;
    toolUseId: string;
    text?: string;
    sessionThreadId?: string | null;
    deduplicate?: boolean;
  },
): WireToolResultEvent | null {
  if (input.deduplicate !== false && alreadyHasCanonicalToolResult(port, input.toolUseId)) {
    return null;
  }
  const event = buildInterruptedToolResultEvent({
    family: input.family,
    toolUseId: input.toolUseId,
    text: input.text,
    sessionThreadId: input.sessionThreadId ?? port.sessionThreadId,
  });
  port.broadcast(event);
  return event;
}

export interface ConfirmedExecutableTool {
  execute?: (
    args: unknown,
    opts: { toolCallId: string; messages: unknown[]; abortSignal?: AbortSignal },
  ) => Promise<unknown> | unknown;
  metadata?: {
    openmaHostOrchestration?: boolean;
    openmaExecutionCapability?: ToolExecutionCapability;
  };
}

export interface ExecuteConfirmedToolViaBroadcastInput {
  port: HarnessBroadcastPort;
  family: ToolResultFamily;
  toolUseId: string;
  toolName: string;
  args: Record<string, unknown>;
  /** Resolved executable target name (e.g. after `resolveProxiedToolCall`). Defaults to `toolName`. */
  resolvedToolName?: string;
  /** Resolved executable target args. Defaults to `args`. */
  resolvedArgs?: unknown;
  tool?: ConfirmedExecutableTool;
  /** Optional explicit concurrency capability override; otherwise resolved fail-closed from `tool`. */
  capability?: ReturnType<typeof resolveToolExecutionCapability>;
  dispatcher?: ToolDispatcherPort;
  signal?: AbortSignal;
  sessionThreadId?: string | null;
  onPendingDispatch?: () => void;
  onDispatchedUnknown?: (toolUseId: string) => void;
}

/**
 * Single authoritative `user.tool_confirmation` (`allow`) execution + writeback
 * routine shared by Cloudflare and Node (#412 / #413).
 *
 * - Durable dispatchers enqueue work and return `"dispatched"` without emitting
 *   a premature result when `dispatched.pending === true`.
 * - Direct execution normalizes multimodal outputs, classifies errors via
 *   `classifyToolExecutionError` (rethrowing fence loss / abort, preserving
 *   `dispatched_unknown` and `ToolFailureError`, converting unexpected throws
 *   to `is_error: true`), and emits through `port.broadcast`.
 */
export async function executeConfirmedToolViaBroadcast(
  input: ExecuteConfirmedToolViaBroadcastInput,
): Promise<"answered" | "dispatched"> {
  const {
    port,
    family,
    toolUseId,
    toolName,
    args,
    tool,
    dispatcher,
    signal,
    onPendingDispatch,
    onDispatchedUnknown,
  } = input;
  const targetName = input.resolvedToolName ?? toolName;
  const targetArgs = input.resolvedArgs ?? args;
  const threadId = input.sessionThreadId ?? port.sessionThreadId;

  if (alreadyHasCanonicalToolResult(port, toolUseId)) {
    return "answered";
  }

  signal?.throwIfAborted();

  const isHostInTurn = tool?.metadata?.openmaHostOrchestration === true;
  if (!isHostInTurn && dispatcher) {
    const capability = input.capability
      ?? resolveToolExecutionCapability(tool?.metadata?.openmaExecutionCapability, targetArgs);
    const dispatched: ToolDispatchOutcome = await dispatcher.dispatch(
      {
        toolCallId: toolUseId,
        toolName,
        args,
        concurrency: capability.concurrency,
        ...(capability.resourceKey !== undefined ? { resourceKey: capability.resourceKey } : {}),
      },
      signal ?? new AbortController().signal,
    );
    if (dispatched.pending) {
      onPendingDispatch?.();
      return "dispatched";
    }
    if (dispatched.outcome === "dispatched_unknown") {
      onDispatchedUnknown?.(toolUseId);
    }
    emitToolResult(port, {
      family,
      toolUseId,
      content: dispatched.content,
      isError: dispatched.isError || dispatched.outcome === "dispatched_unknown",
      sessionThreadId: threadId,
    });
    return "answered";
  }

  if (!tool?.execute) {
    emitToolResult(port, {
      family,
      toolUseId,
      content: `Confirmed tool ${targetName} is not executable`,
      isError: true,
      sessionThreadId: threadId,
    });
    return "answered";
  }

  signal?.throwIfAborted();

  try {
    const value = await tool.execute(targetArgs, {
      toolCallId: toolUseId,
      messages: [],
      abortSignal: signal,
    });
    emitToolResult(port, {
      family,
      toolUseId,
      content: value,
      isError: false,
      sessionThreadId: threadId,
    });
  } catch (error) {
    const classified = classifyToolExecutionError(error, { signal });
    if (classified.kind === "rethrow") {
      throw classified.error;
    }
    if (classified.kind === "dispatched_unknown") {
      onDispatchedUnknown?.(toolUseId);
    }
    emitToolResult(port, {
      family,
      toolUseId,
      content: classified.content,
      isError: true,
      sessionThreadId: threadId,
      normalizeEventContent: true,
    });
  }
  return "answered";
}
