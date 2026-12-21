import { Type } from "@earendil-works/pi-ai";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type {
  AgentCustomToolUseEvent,
  AgentMcpToolResultEvent,
  AgentMcpToolUseEvent,
  AgentMessageEvent,
  AgentThinkingEvent,
  AgentToolResultEvent,
  AgentToolUseEvent,
  ContentBlock,
  SessionEvent,
  UserMessageEvent,
} from "@open-managed-agents/shared";
import { isRuntimeHistoryEventVisible } from "@open-managed-agents/session-runtime-contract/history";
import type { ToolConcurrencyScheduler } from "@open-managed-agents/session-runtime-contract/tool-dispatch";
import { isEffectiveCompactionBoundary } from "../context-reassembled-state";
import { createBm25Index } from "../primitives/bm25";

export const HISTORY_TOOL_NAME = "history";

export type HistoryEntryRole = "user" | "assistant" | "tool_use" | "tool_result" | "thinking";

export interface IndexedHistoryEntry {
  entryIndex: number;
  window: number;
  role: HistoryEntryRole;
  type: string;
  text: string;
  toolName?: string;
  toolCallId?: string;
  isError?: boolean;
  timestamp?: string;
}

export interface HistoryWindowSummary {
  window: number;
  entryCount: number;
  status: "active" | "window_reset" | "summary";
  firstUserPreview?: string;
  lastEntryPreview?: string;
}

export interface SessionHistoryIndex {
  currentWindow: number;
  windows: HistoryWindowSummary[];
  entries: IndexedHistoryEntry[];
}

const DEFAULT_LIST_LIMIT = 20;
const MAX_LIST_LIMIT = 50;
const DEFAULT_SEARCH_LIMIT = 10;
const MAX_SEARCH_LIMIT = 30;
const DEFAULT_LIST_SNIPPET_CHARS = 240;
const DEFAULT_SEARCH_SNIPPET_CHARS = 300;
const MIN_SNIPPET_CHARS = 40;
const MAX_SNIPPET_CHARS = 1_000;
const DEFAULT_READ_CHAR_LIMIT = 4_000;
const MIN_READ_CHAR_LIMIT = 100;
const MAX_READ_CHAR_LIMIT = 8_000;

function extractContentText(content: string | ContentBlock[] | unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const item = block as Record<string, unknown>;
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    } else if (item.type === "image") {
      parts.push("[image]");
    } else if (item.type === "document") {
      parts.push(typeof item.title === "string" ? `[document: ${item.title}]` : "[document]");
    }
  }
  return parts.join("\n").trim();
}

function truncateSnippet(text: string, maxChars: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, Math.max(1, maxChars - 1))}…`;
}

function extractMatchSnippet(text: string, query: string, maxChars: number): string {
  if (text.length <= maxChars) return text.replace(/\s+/g, " ").trim();
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxChars) return normalized;
  const lower = normalized.toLowerCase();
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  let matchIdx = -1;
  if (query.trim()) {
    matchIdx = lower.indexOf(query.trim().toLowerCase());
  }
  if (matchIdx < 0) {
    for (const term of terms) {
      const idx = lower.indexOf(term);
      if (idx >= 0) {
        matchIdx = idx;
        break;
      }
    }
  }
  if (matchIdx < 0) return truncateSnippet(normalized, maxChars);
  const start = Math.max(0, matchIdx - Math.floor(maxChars / 3));
  const end = Math.min(normalized.length, start + maxChars);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < normalized.length ? "…" : "";
  return `${prefix}${normalized.slice(start, end)}${suffix}`;
}

/**
 * Segment the persisted session event log into windows and readable history entries.
 * Pure & deterministic across Node and Cloudflare hosts.
 */
export function buildSessionHistoryIndex(events: readonly SessionEvent[]): SessionHistoryIndex {
  const entries: IndexedHistoryEntry[] = [];
  const windowBuckets = new Map<number, {
    status: "active" | "window_reset" | "summary";
    entryCount: number;
    firstUserPreview?: string;
    lastEntryPreview?: string;
  }>();
  const toolNameById = new Map<string, string>();
  let currentWindow = 0;

  const ensureBucket = (w: number) => {
    let bucket = windowBuckets.get(w);
    if (!bucket) {
      bucket = { status: "active", entryCount: 0 };
      windowBuckets.set(w, bucket);
    }
    return bucket;
  };
  ensureBucket(0);

  const pushEntry = (entry: Omit<IndexedHistoryEntry, "entryIndex">) => {
    const entryIndex = entries.length;
    entries.push({ ...entry, entryIndex });
    const bucket = ensureBucket(entry.window);
    bucket.entryCount++;
    if (entry.role === "user" && !bucket.firstUserPreview) {
      bucket.firstUserPreview = truncateSnippet(entry.text, 120);
    }
    bucket.lastEntryPreview = truncateSnippet(entry.text, 120);
  };

  for (const event of events) {
    if (!event || !isRuntimeHistoryEventVisible(event)) continue;
    const timestamp = typeof (event as { processed_at?: unknown }).processed_at === "string"
      ? (event as { processed_at: string }).processed_at
      : undefined;

    if (isEffectiveCompactionBoundary(event)) {
      const closedBucket = ensureBucket(currentWindow);
      closedBucket.status = event.policy === "window_reset" ? "window_reset" : "summary";
      currentWindow += 1;
      ensureBucket(currentWindow);
      continue;
    }

    switch (event.type) {
      case "user.message": {
        const text = extractContentText((event as UserMessageEvent).content);
        if (text) {
          pushEntry({ window: currentWindow, role: "user", type: event.type, text, timestamp });
        }
        break;
      }
      case "agent.message": {
        const text = extractContentText((event as AgentMessageEvent).content);
        if (text) {
          pushEntry({ window: currentWindow, role: "assistant", type: event.type, text, timestamp });
        }
        break;
      }
      case "agent.thinking": {
        const thinking = (event as AgentThinkingEvent).text;
        if (typeof thinking === "string" && thinking.trim().length > 0) {
          pushEntry({ window: currentWindow, role: "thinking", type: event.type, text: thinking.trim(), timestamp });
        }
        break;
      }
      case "agent.tool_use":
      case "agent.mcp_tool_use":
      case "agent.custom_tool_use": {
        const e = event as AgentToolUseEvent | AgentMcpToolUseEvent | AgentCustomToolUseEvent;
        const toolName = e.name;
        if (e.id) toolNameById.set(e.id, toolName);
        const inputText = JSON.stringify(e.input ?? {});
        pushEntry({
          window: currentWindow,
          role: "tool_use",
          type: event.type,
          toolName,
          toolCallId: e.id,
          text: `${toolName}(${inputText})`,
          timestamp,
        });
        break;
      }
      case "agent.tool_result":
      case "agent.mcp_tool_result":
      case "user.tool_result": {
        const e = event as {
          content?: string | ContentBlock[];
          is_error?: boolean;
          isError?: boolean;
        };
        const toolCallId = event.type === "agent.mcp_tool_result"
          ? (event as AgentMcpToolResultEvent).mcp_tool_use_id
          : (event as AgentToolResultEvent).tool_use_id;
        const toolName = toolCallId ? toolNameById.get(toolCallId) : undefined;
        const text = extractContentText(e.content ?? "");
        const isError = Boolean(e.is_error || e.isError);
        pushEntry({
          window: currentWindow,
          role: "tool_result",
          type: event.type,
          ...(toolName ? { toolName } : {}),
          ...(toolCallId ? { toolCallId } : {}),
          ...(isError ? { isError: true } : {}),
          text: text || "(empty tool result)",
          timestamp,
        });
        break;
      }
    }
  }

  const windows: HistoryWindowSummary[] = [...windowBuckets.entries()]
    .sort(([a], [b]) => a - b)
    .map(([window, bucket]) => ({
      window,
      entryCount: bucket.entryCount,
      status: bucket.status,
      ...(bucket.firstUserPreview ? { firstUserPreview: bucket.firstUserPreview } : {}),
      ...(bucket.lastEntryPreview ? { lastEntryPreview: bucket.lastEntryPreview } : {}),
    }));

  return { currentWindow, windows, entries };
}

export interface CreateHistoryToolOptions {
  getEvents: () => readonly SessionEvent[];
  scheduler?: ToolConcurrencyScheduler;
}

export function createHistoryTool(options: CreateHistoryToolOptions): AgentTool {
  const runRead = <T>(fn: () => Promise<T>): Promise<T> =>
    options.scheduler ? options.scheduler.run({ concurrency: "parallel_safe" }, fn) : fn();

  return {
    name: HISTORY_TOOL_NAME,
    label: HISTORY_TOOL_NAME,
    executionMode: "parallel",
    description:
      "Inspect earlier messages and tool calls from prior context windows in the session event log. "
      + "Supports listing windows (list_windows), paginated listing (list), keyword/BM25 search (search), "
      + "and bounded chunked reads of a specific entry (read).",
    parameters: Type.Object({
      action: Type.Optional(
        Type.Union([
          Type.Literal("list_windows"),
          Type.Literal("list"),
          Type.Literal("search"),
          Type.Literal("read"),
        ], { description: "Operation to perform (default: list_windows, or search when query is set, or read when entry_index is set)" }),
      ),
      window: Type.Optional(
        Type.Number({ description: "Optional 0-based window index filter" }),
      ),
      role: Type.Optional(
        Type.Union([
          Type.Literal("user"),
          Type.Literal("assistant"),
          Type.Literal("tool_use"),
          Type.Literal("tool_result"),
          Type.Literal("thinking"),
        ], { description: "Optional role filter for list/search" }),
      ),
      query: Type.Optional(
        Type.String({ description: "Search query for action='search'" }),
      ),
      entry_index: Type.Optional(
        Type.Number({ description: "0-based entry_index to read for action='read'" }),
      ),
      offset: Type.Optional(
        Type.Number({ description: "Pagination offset for list/search (default 0)" }),
      ),
      limit: Type.Optional(
        Type.Number({ description: "Max entries per page (list: default 20/max 50; search: default 10/max 30)" }),
      ),
      snippet_chars: Type.Optional(
        Type.Number({ description: "Max snippet chars per entry in list/search (40..1000)" }),
      ),
      char_offset: Type.Optional(
        Type.Number({ description: "Character offset for action='read' (default 0)" }),
      ),
      char_limit: Type.Optional(
        Type.Number({ description: `Max characters returned for action='read' (default ${DEFAULT_READ_CHAR_LIMIT}, max ${MAX_READ_CHAR_LIMIT})` }),
      ),
    }),
    execute: (_toolCallId, params) => runRead(async () => {
      const record = (params ?? {}) as {
        action?: string;
        window?: number;
        role?: HistoryEntryRole;
        query?: string;
        entry_index?: number;
        offset?: number;
        limit?: number;
        snippet_chars?: number;
        char_offset?: number;
        char_limit?: number;
      };

      const index = buildSessionHistoryIndex(options.getEvents());
      const action = typeof record.action === "string"
        ? record.action
        : (typeof record.entry_index === "number"
          ? "read"
          : typeof record.query === "string" && record.query.trim().length > 0
            ? "search"
            : "list_windows");

      if (action === "list_windows") {
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              current_window: index.currentWindow,
              total_entries: index.entries.length,
              windows: index.windows.map((w) => ({
                window: w.window,
                entry_count: w.entryCount,
                status: w.status,
                ...(w.firstUserPreview ? { first_user_preview: w.firstUserPreview } : {}),
                ...(w.lastEntryPreview ? { last_entry_preview: w.lastEntryPreview } : {}),
              })),
            }, null, 2),
          }],
          details: { current_window: index.currentWindow, window_count: index.windows.length },
        };
      }

      if (action === "read") {
        const entryIndex = typeof record.entry_index === "number" && Number.isFinite(record.entry_index)
          ? Math.floor(record.entry_index)
          : -1;
        const entry = entryIndex >= 0 ? index.entries[entryIndex] : undefined;
        if (!entry) {
          return {
            content: [{
              type: "text",
              text: `Error: History entry ${entryIndex} not found (valid range: 0..${Math.max(0, index.entries.length - 1)}).`,
            }],
            details: { error: "not_found", entry_index: entryIndex },
            isError: true,
          };
        }
        const charOffset = typeof record.char_offset === "number" && Number.isFinite(record.char_offset)
          ? Math.max(0, Math.floor(record.char_offset))
          : 0;
        const charLimit = typeof record.char_limit === "number" && Number.isFinite(record.char_limit)
          ? Math.max(MIN_READ_CHAR_LIMIT, Math.min(MAX_READ_CHAR_LIMIT, Math.floor(record.char_limit)))
          : DEFAULT_READ_CHAR_LIMIT;
        const slice = entry.text.slice(charOffset, charOffset + charLimit);
        const hasMore = charOffset + slice.length < entry.text.length;
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              entry_index: entry.entryIndex,
              window: entry.window,
              role: entry.role,
              type: entry.type,
              ...(entry.toolName ? { tool_name: entry.toolName } : {}),
              ...(entry.isError ? { is_error: true } : {}),
              total_chars: entry.text.length,
              char_offset: charOffset,
              returned_chars: slice.length,
              has_more: hasMore,
              ...(hasMore ? { next_char_offset: charOffset + slice.length } : {}),
              content: slice,
            }, null, 2),
          }],
          details: { entry_index: entry.entryIndex, total_chars: entry.text.length, has_more: hasMore },
        };
      }

      const windowFilter = typeof record.window === "number" && Number.isFinite(record.window)
        ? Math.floor(record.window)
        : undefined;
      const roleFilter = record.role;
      let pool = index.entries;
      if (windowFilter !== undefined) {
        pool = pool.filter((entry) => entry.window === windowFilter);
      }
      if (roleFilter) {
        pool = pool.filter((entry) => entry.role === roleFilter);
      }

      const offset = typeof record.offset === "number" && Number.isFinite(record.offset)
        ? Math.max(0, Math.floor(record.offset))
        : 0;

      if (action === "list") {
        const limit = typeof record.limit === "number" && Number.isFinite(record.limit)
          ? Math.max(1, Math.min(MAX_LIST_LIMIT, Math.floor(record.limit)))
          : DEFAULT_LIST_LIMIT;
        const snippetChars = typeof record.snippet_chars === "number" && Number.isFinite(record.snippet_chars)
          ? Math.max(MIN_SNIPPET_CHARS, Math.min(MAX_SNIPPET_CHARS, Math.floor(record.snippet_chars)))
          : DEFAULT_LIST_SNIPPET_CHARS;
        const page = pool.slice(offset, offset + limit);
        const hasMore = offset + page.length < pool.length;
        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              total: pool.length,
              offset,
              limit,
              has_more: hasMore,
              ...(hasMore ? { next_offset: offset + page.length } : {}),
              entries: page.map((entry) => ({
                entry_index: entry.entryIndex,
                window: entry.window,
                role: entry.role,
                type: entry.type,
                ...(entry.toolName ? { tool_name: entry.toolName } : {}),
                ...(entry.isError ? { is_error: true } : {}),
                total_chars: entry.text.length,
                snippet: truncateSnippet(entry.text, snippetChars),
              })),
            }, null, 2),
          }],
          details: { total: pool.length, returned: page.length, has_more: hasMore },
        };
      }

      if (action === "search") {
        const query = typeof record.query === "string" ? record.query.trim() : "";
        if (!query) {
          return {
            content: [{ type: "text", text: 'Error: action="search" requires a non-empty "query".' }],
            details: { error: "missing_query" },
            isError: true,
          };
        }
        const limit = typeof record.limit === "number" && Number.isFinite(record.limit)
          ? Math.max(1, Math.min(MAX_SEARCH_LIMIT, Math.floor(record.limit)))
          : DEFAULT_SEARCH_LIMIT;
        const snippetChars = typeof record.snippet_chars === "number" && Number.isFinite(record.snippet_chars)
          ? Math.max(MIN_SNIPPET_CHARS, Math.min(MAX_SNIPPET_CHARS, Math.floor(record.snippet_chars)))
          : DEFAULT_SEARCH_SNIPPET_CHARS;

        const byId = new Map(pool.map((entry) => [String(entry.entryIndex), entry]));
        const bm25 = createBm25Index(
          pool.map((entry) => ({
            id: String(entry.entryIndex),
            text: `${entry.toolName ?? ""}\n${entry.text}`,
          })),
        );
        const rankedIds = bm25.search(query, pool.length);
        const matchedSet = new Set(rankedIds);
        const lowerQuery = query.toLowerCase();
        for (const entry of pool) {
          const id = String(entry.entryIndex);
          if (matchedSet.has(id)) continue;
          const haystack = `${entry.toolName ?? ""}\n${entry.text}`.toLowerCase();
          if (haystack.includes(lowerQuery)) {
            rankedIds.push(id);
            matchedSet.add(id);
          }
        }
        const matchedEntries = rankedIds
          .map((id) => byId.get(id))
          .filter((entry): entry is IndexedHistoryEntry => entry !== undefined);
        const page = matchedEntries.slice(offset, offset + limit);
        const hasMore = offset + page.length < matchedEntries.length;

        return {
          content: [{
            type: "text",
            text: JSON.stringify({
              query,
              total_matches: matchedEntries.length,
              offset,
              limit,
              has_more: hasMore,
              ...(hasMore ? { next_offset: offset + page.length } : {}),
              matches: page.map((entry) => ({
                entry_index: entry.entryIndex,
                window: entry.window,
                role: entry.role,
                type: entry.type,
                ...(entry.toolName ? { tool_name: entry.toolName } : {}),
                ...(entry.isError ? { is_error: true } : {}),
                total_chars: entry.text.length,
                snippet: extractMatchSnippet(entry.text, query, snippetChars),
              })),
            }, null, 2),
          }],
          details: { query, total_matches: matchedEntries.length, returned: page.length, has_more: hasMore },
        };
      }

      return {
        content: [{ type: "text", text: `Error: Unknown history action "${action}".` }],
        details: { error: "unknown_action" },
        isError: true,
      };
    }),
  };
}
