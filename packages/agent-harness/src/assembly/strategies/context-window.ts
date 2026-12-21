import type {
  Api,
  Message,
  Model,
  Models,
  SimpleStreamOptions,
  Tool,
} from "@earendil-works/pi-ai";
import {
  estimateContextTokens,
  estimateTextTokens,
} from "@earendil-works/pi-ai/utils/estimate";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { RuntimeAgentConfig as AgentConfig } from "@open-managed-agents/api-types";
import type { ContentBlock, SessionEvent, UserMessageEvent } from "@open-managed-agents/shared";
import { isRuntimeHistoryEventVisible } from "@open-managed-agents/session-runtime-contract/history";
import type { ToolConcurrencyScheduler } from "@open-managed-agents/session-runtime-contract/tool-dispatch";
import type { HarnessContext, HarnessRuntime } from "../../interface";
import {
  resolvePiCompactionPolicy,
  type PiCompactionPolicy,
} from "../../pi-compaction";
import { resolveCompactionSummaryInstructions } from "../../compaction-config";
import {
  countCompactionBoundaries,
  indexOfLastCompactionBoundary,
} from "../context-reassembled-state";
import {
  DEFAULT_WINDOW_RESET_MAX_NOTES,
  DEFAULT_WINDOW_RESET_NOTE_MAX_CHARS,
  DEFAULT_WINDOW_RESET_WARNING_FRACTION,
  type ReassemblyConfig,
} from "../reassembly-config";
import {
  formatWindowNotesIndex,
  restoreWindowNotes,
} from "../window-notes-state";
import { createHistoryTool, HISTORY_TOOL_NAME } from "../components/history-tool";
import { createNotesTool, NOTES_TOOL_NAME } from "../components/notes-tool";

export interface ContextWindowUsageSnapshot {
  usedTokens: number;
  messageTokens: number;
  systemTokens: number;
  toolTokens: number;
  contextWindow: number;
  triggerTokens: number;
  remainingTokens: number;
  usageFraction: number;
  windowIndex: number;
}

export interface ContextWindowTransitionResult {
  transitioned: boolean;
  boundaryEvent?: SessionEvent;
}

export interface ContextWindowTransitionContext {
  events: readonly SessionEvent[];
  usage: ContextWindowUsageSnapshot;
  messages: Message[];
  model: Model<Api>;
  models: Models;
  systemPrompt: string;
  tools: Tool[];
  runtime: HarnessRuntime;
  agent: AgentConfig;
  config: ReassemblyConfig;
  sessionId?: string;
  abortSignal?: AbortSignal;
  requestOptions?: SimpleStreamOptions;
  /** True during overflow recovery or insufficient output room. */
  force: boolean;
  /** Optional explicit PiCompactionPolicy override (used by `summary`). */
  compactionPolicyOverride?: PiCompactionPolicy;
}

export interface ContextWindowPolicyToolContext {
  ctx: HarnessContext;
  scheduler: ToolConcurrencyScheduler;
  getEvents: () => readonly SessionEvent[];
  broadcast: (event: SessionEvent) => void;
  config: ReassemblyConfig;
}

export interface ContextWindowUsageHintContext {
  usage: ContextWindowUsageSnapshot;
  events: readonly SessionEvent[];
  config: ReassemblyConfig;
}

/**
 * Pluggable context-window policy contract for the meta-harness assembly layer.
 *
 * Policies govern what happens when the active context window nears or hits
 * its token budget (`summary` LLM compaction vs Codex-style `window_reset`, or
 * any custom registered policy) without rewriting core loop orchestration.
 */
export interface ContextWindowPolicyStrategy {
  readonly name: string;

  /** Whether a window transition (compaction / reset) should run before the turn. */
  shouldTransition(ctx: ContextWindowTransitionContext): boolean;

  /**
   * Perform the window transition and persist the canonical boundary event
   * via `ctx.runtime.broadcast`.
   */
  transition(ctx: ContextWindowTransitionContext): Promise<ContextWindowTransitionResult>;

  /** Policy-owned tools registered through the assembly layer (e.g. `history`, `notes`). */
  createTools?(ctx: ContextWindowPolicyToolContext): AgentTool[];

  /** Names of policy-owned tools that may be deferred behind `tool_search` when configured. */
  deferrableToolNames?(config: ReassemblyConfig): readonly string[];

  /** Static per-window system prompt guidance (cache-stable within a window). */
  buildSystemPromptSection?(ctx: {
    events: readonly SessionEvent[];
    model: Model<Api>;
    config: ReassemblyConfig;
  }): string;

  /** Dynamic usage hint injected when nearing the context budget threshold. */
  buildUsageHint?(ctx: ContextWindowUsageHintContext): string | undefined;
}

export type ContextWindowPolicyFactory = () => ContextWindowPolicyStrategy;

export function measureContextWindowUsage(input: {
  events: readonly SessionEvent[];
  messages: Message[];
  systemPrompt: string;
  tools: Tool[];
  model: Model<Api>;
  triggerTokens: number;
}): ContextWindowUsageSnapshot {
  const { tokens: messageTokens } = estimateContextTokens(input.messages);
  const systemTokens = input.systemPrompt.length > 0
    ? estimateTextTokens(input.systemPrompt)
    : 0;
  const toolTokens = input.tools.length > 0
    ? estimateTextTokens(JSON.stringify(input.tools))
    : 0;
  const usedTokens = messageTokens + systemTokens + toolTokens;
  const triggerTokens = Math.max(0, Math.round(input.triggerTokens));
  const remainingTokens = Math.max(0, triggerTokens - usedTokens);
  const usageFraction = triggerTokens > 0 ? usedTokens / triggerTokens : 0;
  const windowIndex = countCompactionBoundaries(input.events);

  return {
    usedTokens,
    messageTokens,
    systemTokens,
    toolTokens,
    contextWindow: input.model.contextWindow,
    triggerTokens,
    remainingTokens,
    usageFraction,
    windowIndex,
  };
}

function hasUsableSummary(summary: ContentBlock[] | undefined): boolean {
  return Boolean(
    summary?.some(
      (block) => (block.type === "text" && block.text.trim().length > 0)
        || block.type === "image"
        || block.type === "document",
    ),
  );
}

/**
 * Default context-window policy: delegates to `PiCompactionPolicy`
 * (`cc-style`, `opencode-style`, `summarize`) for LLM-based summarization.
 */
export class SummaryContextWindowPolicy implements ContextWindowPolicyStrategy {
  readonly name = "summary";

  private resolveCompactionPolicy(ctx: ContextWindowTransitionContext): PiCompactionPolicy {
    if (ctx.compactionPolicyOverride) return ctx.compactionPolicyOverride;
    const metadata = (ctx.agent.metadata ?? {}) as Record<string, unknown>;
    const summaryInstructions = resolveCompactionSummaryInstructions(ctx.agent);
    return resolvePiCompactionPolicy(metadata, summaryInstructions);
  }

  shouldTransition(ctx: ContextWindowTransitionContext): boolean {
    const policy = this.resolveCompactionPolicy(ctx);
    return policy.shouldCompact([...ctx.events], {
      messages: ctx.messages,
      model: ctx.model,
      systemPrompt: ctx.systemPrompt,
      tools: ctx.tools,
      compactionTriggerInputTokens: ctx.usage.triggerTokens,
    });
  }

  async transition(ctx: ContextWindowTransitionContext): Promise<ContextWindowTransitionResult> {
    const policy = this.resolveCompactionPolicy(ctx);
    const result = await policy.compact([...ctx.events], {
      messages: ctx.messages,
      model: ctx.model,
      systemPrompt: ctx.systemPrompt,
      tools: ctx.tools,
      compactionTriggerInputTokens: ctx.usage.triggerTokens,
      models: ctx.models,
      runtime: ctx.runtime,
      sessionId: ctx.sessionId,
      abortSignal: ctx.abortSignal,
      requestOptions: ctx.requestOptions,
    });
    if (!result || !hasUsableSummary(result.summary)) {
      return { transitioned: false };
    }
    const boundaryEvent: SessionEvent = {
      type: "agent.thread_context_compacted",
      policy: "summary",
      original_message_count: result.original_message_count,
      compacted_message_count: result.compacted_message_count,
      summary: result.summary,
      trigger: "auto",
      pre_tokens: result.pre_tokens,
    };
    ctx.runtime.broadcast(boundaryEvent);
    return { transitioned: true, boundaryEvent };
  }
}

const CONVERSATION_EVENT_TYPES = new Set([
  "user.message",
  "agent.message",
  "agent.thinking",
  "agent.tool_use",
  "agent.mcp_tool_use",
  "agent.custom_tool_use",
  "agent.tool_result",
  "agent.mcp_tool_result",
  "user.tool_result",
]);

function hasConversationEventsAfter(events: readonly SessionEvent[], boundaryIdx: number): boolean {
  for (let i = boundaryIdx + 1; i < events.length; i++) {
    const event = events[i];
    if (!event || !isRuntimeHistoryEventVisible(event)) continue;
    if (CONVERSATION_EVENT_TYPES.has(event.type)) return true;
  }
  return false;
}

function extractUserMessageText(event: UserMessageEvent): string {
  const parts: string[] = [];
  for (const block of event.content ?? []) {
    if (block.type === "text" && typeof block.text === "string" && block.text.trim().length > 0) {
      parts.push(block.text.trim());
    } else if (block.type === "image") {
      parts.push("[image attachment]");
    } else if (block.type === "document") {
      parts.push(block.title ? `[document: ${block.title}]` : "[document attachment]");
    }
  }
  return parts.join("\n").trim();
}

function boundText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n... [truncated ${omitted} chars — use \`history\` to read the full message]`;
}

function buildWindowResetHandoffText(input: {
  events: readonly SessionEvent[];
  previousWindowIndex: number;
  nextWindowIndex: number;
  originalMessageCount: number;
  preTokens: number;
  triggerTokens: number;
}): string {
  let firstUserText = "";
  let latestUserText = "";
  for (const event of input.events) {
    if (!event || !isRuntimeHistoryEventVisible(event)) continue;
    if (event.type !== "user.message") continue;
    const text = extractUserMessageText(event as UserMessageEvent);
    if (!text) continue;
    if (!firstUserText) firstUserText = text;
    latestUserText = text;
  }

  const maxLatestChars = Math.min(
    4_000,
    Math.max(512, Math.floor(Math.max(input.triggerTokens, 2_000) * 0.4)),
  );
  const maxInitialChars = Math.min(1_000, Math.floor(maxLatestChars / 2));
  const notes = restoreWindowNotes(input.events);

  const sections: string[] = [
    `Window ${input.nextWindowIndex} started (prior window ${input.previousWindowIndex} archived: `
      + `${input.originalMessageCount} messages, ~${input.preTokens} tokens; fresh window without LLM summarization).`,
    `Earlier turns from windows 0..${input.previousWindowIndex} are available via the \`${HISTORY_TOOL_NAME}\` tool. `
      + `Durable working notes are available via the \`${NOTES_TOOL_NAME}\` tool.`,
    formatWindowNotesIndex(notes),
  ];

  if (firstUserText && firstUserText !== latestUserText) {
    sections.push(`Initial task:\n${boundText(firstUserText, maxInitialChars)}`);
  }
  if (latestUserText) {
    sections.push(`Current request:\n${boundText(latestUserText, maxLatestChars)}`);
  }

  return sections.join("\n\n");
}

function canResetWindow(
  events: readonly SessionEvent[],
  messages: readonly Message[],
  force: boolean,
): boolean {
  const lastBoundaryIdx = indexOfLastCompactionBoundary(events);
  // Never emit back-to-back empty resets when no conversation happened after the last boundary.
  if (lastBoundaryIdx >= 0 && !hasConversationEventsAfter(events, lastBoundaryIdx)) {
    return false;
  }
  const minMessages = force ? 1 : 2;
  return messages.length >= minMessages;
}

/**
 * Codex-style fresh-window context policy (`window_reset`).
 *
 * Rather than invoking an LLM to summarize older turns, this policy:
 *  - Exposes built-in `history` (bounded search/read over prior windows) and
 *    `notes` (durable event-log working notes surviving resets & crashes).
 *  - Injects a usage hint when approaching the window budget threshold so the
 *    model can save important state into `notes`.
 *  - Opens a clean fresh window with a persisted boundary event
 *    (`agent.thread_context_compacted` with `policy: "window_reset"` and
 *    `window_index`) while reassembly restores loaded skills/tools under
 *    strict budget & permission controls.
 */
export class WindowResetContextWindowPolicy implements ContextWindowPolicyStrategy {
  readonly name = "window_reset";

  shouldTransition(ctx: ContextWindowTransitionContext): boolean {
    if (!canResetWindow(ctx.events, ctx.messages, ctx.force)) return false;
    return ctx.usage.usedTokens >= ctx.usage.triggerTokens;
  }

  async transition(ctx: ContextWindowTransitionContext): Promise<ContextWindowTransitionResult> {
    if (!canResetWindow(ctx.events, ctx.messages, ctx.force)) {
      return { transitioned: false };
    }
    const previousWindowIndex = countCompactionBoundaries(ctx.events);
    const nextWindowIndex = previousWindowIndex + 1;
    const handoffText = buildWindowResetHandoffText({
      events: ctx.events,
      previousWindowIndex,
      nextWindowIndex,
      originalMessageCount: ctx.messages.length,
      preTokens: ctx.usage.usedTokens,
      triggerTokens: ctx.usage.triggerTokens,
    });
    const boundaryEvent: SessionEvent = {
      type: "agent.thread_context_compacted",
      policy: "window_reset",
      window_index: nextWindowIndex,
      original_message_count: ctx.messages.length,
      compacted_message_count: 1,
      summary: [{ type: "text", text: handoffText }],
      trigger: "auto",
      pre_tokens: ctx.usage.usedTokens,
    };
    ctx.runtime.broadcast(boundaryEvent);
    return { transitioned: true, boundaryEvent };
  }

  createTools(ctx: ContextWindowPolicyToolContext): AgentTool[] {
    return [
      createHistoryTool({
        getEvents: ctx.getEvents,
        scheduler: ctx.scheduler,
      }),
      createNotesTool({
        getEvents: ctx.getEvents,
        broadcast: ctx.broadcast,
        scheduler: ctx.scheduler,
        noteMaxChars: ctx.config.windowResetNoteMaxChars ?? DEFAULT_WINDOW_RESET_NOTE_MAX_CHARS,
        maxNotes: ctx.config.windowResetMaxNotes ?? DEFAULT_WINDOW_RESET_MAX_NOTES,
      }),
    ];
  }

  deferrableToolNames(config: ReassemblyConfig): readonly string[] {
    return config.windowResetDeferTools === true
      ? [HISTORY_TOOL_NAME, NOTES_TOOL_NAME]
      : [];
  }

  buildSystemPromptSection(ctx: {
    events: readonly SessionEvent[];
    model: Model<Api>;
    config: ReassemblyConfig;
  }): string {
    const windowIndex = countCompactionBoundaries(ctx.events);
    const warningPct = Math.round(
      (ctx.config.windowResetWarningFraction ?? DEFAULT_WINDOW_RESET_WARNING_FRACTION) * 100,
    );
    return [
      `<context-window-policy mode="window_reset" window="${windowIndex}" warning_threshold_percent="${warningPct}">`,
      "This session uses fresh-window resets instead of LLM summarization when the context window budget is reached.",
      `- Use \`${NOTES_TOOL_NAME}\` to persist durable working notes (plans, decisions, findings, file paths) that survive window resets and session recovery.`,
      `- Use \`${HISTORY_TOOL_NAME}\` to list windows, search, or read earlier messages and tool results from prior windows.`,
      "</context-window-policy>",
    ].join("\n");
  }

  buildUsageHint(ctx: ContextWindowUsageHintContext): string | undefined {
    const warningFraction = ctx.config.windowResetWarningFraction ?? DEFAULT_WINDOW_RESET_WARNING_FRACTION;
    if (ctx.usage.triggerTokens <= 0 || ctx.usage.usageFraction < warningFraction) {
      return undefined;
    }
    const usagePercent = Math.min(999, Math.round(ctx.usage.usageFraction * 100));
    const notesCount = restoreWindowNotes(ctx.events).size;
    return [
      `<context-window-usage window="${ctx.usage.windowIndex}" used_tokens="${ctx.usage.usedTokens}" budget_tokens="${ctx.usage.triggerTokens}" remaining_tokens="${ctx.usage.remainingTokens}" usage_percent="${usagePercent}" saved_notes="${notesCount}" status="nearing_limit">`,
      `Context window is at ${usagePercent}% of its budget (~${ctx.usage.remainingTokens} tokens remaining before a fresh window reset).`,
      `Save important state, plans, and findings using the \`${NOTES_TOOL_NAME}\` tool now and wrap up the current step cleanly before reset.`,
      "</context-window-usage>",
    ].join("\n");
  }
}

const customPolicyRegistry = new Map<string, ContextWindowPolicyFactory>();

/** Register a custom context-window policy strategy by name (e.g. for extensions/tests). */
export function registerContextWindowPolicy(
  name: string,
  factory: ContextWindowPolicyFactory,
): void {
  const key = name.trim();
  if (!key) throw new Error("Context window policy name must not be empty");
  customPolicyRegistry.set(key, factory);
}

/** Remove a previously registered custom context-window policy. */
export function unregisterContextWindowPolicy(name: string): void {
  customPolicyRegistry.delete(name.trim());
}

/** List all available context-window policy names (built-ins + custom registered). */
export function listRegisteredContextWindowPolicies(): string[] {
  return [...new Set(["summary", "window_reset", ...customPolicyRegistry.keys()])];
}

/**
 * Resolve a pluggable context-window policy strategy from a ReassemblyConfig
 * or policy name. Checks custom registered policies first, then built-ins
 * (`window_reset` / `summary`).
 */
export function resolveContextWindowPolicy(
  policyOrConfig: string | Pick<ReassemblyConfig, "contextWindowPolicy" | "contextWindowPolicyName">,
): ContextWindowPolicyStrategy {
  const requestedName = typeof policyOrConfig === "string"
    ? policyOrConfig
    : (policyOrConfig.contextWindowPolicyName ?? policyOrConfig.contextWindowPolicy);
  const normalized = requestedName === "window-reset" ? "window_reset" : requestedName;
  const custom = customPolicyRegistry.get(normalized);
  if (custom) return custom();
  if (normalized === "window_reset") return new WindowResetContextWindowPolicy();
  return new SummaryContextWindowPolicy();
}
