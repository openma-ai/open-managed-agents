import type { ToolDispatcherPort } from "@open-managed-agents/session-runtime-contract/tool-dispatch";
import { outcomeFeedbackText } from "@open-managed-agents/session-outcomes";
import { processSessionClocks, type SessionClockRegistry } from "@open-managed-agents/shared";
import type { SessionBudgetGate } from "@open-managed-agents/domain/sessions";
import type { ModelMessage } from "ai";
import {
  type HarnessRuntime, type HistoryStore, eventsToMessages, eventsToMessagesAsync,
  type FileResolver,
} from "@open-managed-agents/agent-harness";
import type { SandboxExecutor } from "@open-managed-agents/sandbox";
import { getLogger } from "@open-managed-agents/observability";
import type { ContentBlock, SessionEvent } from "@open-managed-agents/shared";
import type {
  SessionBootstrapEvent,
  RuntimeProducedSessionEvent,
  SessionEventView,
  SessionUsage,
  ToolResultContentBlock,
} from "@open-managed-agents/managed-agents-application";
import {
  createSessionUsageMeter,
  memorySessionUsageStore,
  reportModelSpanUsage,
  reportSessionUsage,
  sessionTokenTotalsFromUsage,
  sessionUsageSnapshot,
  type ModelSpanLike,
  type SessionUsageMeter,
} from "@open-managed-agents/managed-agents-application";
import {
  decodeRuntimeProducedSessionEvent,
  encodeRuntimeHistoryEvent,
  encodeRuntimeSessionEvent,
} from "@open-managed-agents/managed-agents-adapters-runtime";

type UnstampedRuntimeProducedSessionEvent =
  RuntimeProducedSessionEvent extends infer Event
    ? Event extends { id: string; processedAt: string }
      ? Omit<Event, "id" | "processedAt">
      : never
    : never;

class ManagedNodeHistoryStore implements HistoryStore {
  private readonly events: SessionEvent[];

  constructor(
    initialEvents: SessionBootstrapEvent[],
    events: SessionEventView[],
  ) {
    // Node admission records custom results without checking the call exists
    // (Cloudflare refuses them). Such a receipt stays in the canonical log but
    // is not a tool result for any call: projecting it would hand the model an
    // orphan tool_result that providers reject.
    const toolUseIds = new Set(events.flatMap((event) =>
      event.type === "agent.tool_use" || event.type === "agent.custom_tool_use" || event.type === "agent.mcp_tool_use" ? [event.id] : []));
    const canonicalToolResultIds = new Set(events.flatMap((event) =>
      event.type === "agent.tool_result" ? [event.toolUseId]
        : event.type === "agent.mcp_tool_result" ? [event.mcpToolUseId]
          : []));
    this.events = [
      ...initialEvents.map(
        (event) => encodeRuntimeSessionEvent(event) as SessionEvent,
      ),
      ...events
        .filter((event) => {
          if (event.type === "user.custom_tool_result") return toolUseIds.has(event.customToolUseId);
          if (event.type === "user.tool_result") {
            return toolUseIds.has(event.toolUseId) && !canonicalToolResultIds.has(event.toolUseId);
          }
          return true;
        })
        .map(toHarnessHistoryEvent),
    ];
  }

  append(event: SessionEvent): void {
    this.events.push(event);
  }

  getEvents(afterSeq?: number): SessionEvent[] {
    if (afterSeq === undefined) return this.events.slice();
    return this.events.filter(
      (event) => (event as SessionEvent & { seq?: number }).seq! > afterSeq,
    );
  }

  getMessages(): ModelMessage[] {
    return managedNodeEventsToMessages(this.events);
  }
}

interface ManagedHarnessSystemMessageEvent {
  type: "system.message";
  content: Array<{ type: "text"; text: string }>;
}

function asSystemMessage(
  event: SessionEvent,
): ManagedHarnessSystemMessageEvent | null {
  const candidate = event as SessionEvent | ManagedHarnessSystemMessageEvent;
  return candidate.type === "system.message" ? candidate : null;
}

function projectManagedHistorySegments(
  events: SessionEvent[],
  project: (segment: SessionEvent[]) => ModelMessage[],
): ModelMessage[] {
  const messages: ModelMessage[] = [];
  let segment: SessionEvent[] = [];
  for (const event of events) {
    const systemMessage = asSystemMessage(event);
    if (systemMessage === null) {
      segment.push(event);
      continue;
    }
    messages.push(...project(segment));
    segment = [];
    messages.push({
      role: "system",
      content: systemMessage.content.map((block) => block.text).join("\n"),
    });
  }
  messages.push(...project(segment));
  return messages;
}

export function managedNodeEventsToMessages(
  events: SessionEvent[],
): ModelMessage[] {
  return projectManagedHistorySegments(events, eventsToMessages);
}

export async function managedNodeEventsToMessagesAsync(
  events: SessionEvent[],
  resolver?: FileResolver,
): Promise<ModelMessage[]> {
  const messages: ModelMessage[] = [];
  let segment: SessionEvent[] = [];
  for (const event of events) {
    const systemMessage = asSystemMessage(event);
    if (systemMessage === null) {
      segment.push(event);
      continue;
    }
    messages.push(...await eventsToMessagesAsync(segment, resolver));
    segment = [];
    messages.push({
      role: "system",
      content: systemMessage.content.map((block) => block.text).join("\n"),
    });
  }
  messages.push(...await eventsToMessagesAsync(segment, resolver));
  return messages;
}

function toHarnessHistoryEvent(event: SessionEventView): SessionEvent {
  if (event.type === "user.define_outcome") {
    const rubric = event.rubric.type === "text"
      ? event.rubric.content
      : `[rubric file: ${event.rubric.fileId}]`;
    const task: Extract<SessionEvent, { type: "user.message" }> = {
      id: event.id,
      type: "user.message",
      content: [{
        type: "text",
        text: [
          `<outcome id="${event.outcomeId}">`,
          event.description,
          "",
          "Rubric:",
          rubric,
          "</outcome>",
        ].join("\n"),
      }],
      ...(event.processedAt != null && { processed_at: event.processedAt }),
    };
    return task;
  }
  if (
    event.type === "span.outcome_evaluation_end" &&
    event.result === "needs_revision"
  ) {
    const feedback: Extract<SessionEvent, { type: "user.message" }> = {
      id: `${event.id}:feedback`,
      type: "user.message",
      content: [{
        type: "text",
        text: outcomeFeedbackText(event.iteration, event.explanation),
      }],
      ...(event.processedAt != null && { processed_at: event.processedAt }),
    };
    return feedback;
  }
  if (
    event.type === "user.custom_tool_result" ||
    event.type === "user.tool_result"
  ) {
    const result: Extract<SessionEvent, { type: "agent.tool_result" }> = {
      id: event.id,
      type: "agent.tool_result",
      tool_use_id:
        event.type === "user.custom_tool_result"
          ? event.customToolUseId
          : event.toolUseId,
      content: (event.content ?? []).map(toHarnessToolResultContent),
      ...(event.isError === true && { is_error: true }),
      ...(event.processedAt != null && { processed_at: event.processedAt }),
    };
    return result;
  }
  return encodeRuntimeHistoryEvent(event) as SessionEvent;
}

function toHarnessToolResultContent(
  block: ToolResultContentBlock,
): ContentBlock {
  if (block.type === "text") return block;
  if (block.type === "search_result") {
    return {
      type: "text",
      text: JSON.stringify({
        title: block.title,
        source: block.source,
        content: block.content,
        citations: block.citations,
      }),
    };
  }
  if (block.type === "image") {
    switch (block.source.type) {
      case "base64":
        return {
          type: "image",
          source: {
            type: "base64",
            data: block.source.data,
            media_type: block.source.mediaType,
          },
        };
      case "url":
        return {
          type: "image",
          source: { type: "url", url: block.source.url },
        };
      case "file":
        return {
          type: "image",
          source: { type: "file", file_id: block.source.fileId },
        };
    }
  }
  const source = (() => {
    switch (block.source.type) {
      case "base64":
      case "text":
        return {
          type: block.source.type,
          data: block.source.data,
          media_type: block.source.mediaType,
        };
      case "url":
        return { type: "url" as const, url: block.source.url };
      case "file":
        return { type: "file" as const, file_id: block.source.fileId };
    }
  })();
  return {
    type: "document",
    source,
    ...(typeof block.title === "string" && { title: block.title }),
    ...(typeof block.context === "string" && { context: block.context }),
  };
}

export interface ManagedNodeHarnessRuntimeInput {
  sessionThreadId?: string;
  initialEvents: SessionBootstrapEvent[];
  events: SessionEventView[];
  sandbox: SandboxExecutor;
  abortSignal?: AbortSignal;
  output(frame: unknown): Promise<void>;
  clock: { now(): Date };
  ids: { nextEventId(): string };
  /** When set, stamps come from the shared per-session clock (#398). */
  sessionScope?: { workspaceId: string; sessionId: string };
  sessionClocks?: SessionClockRegistry;
  /** CMA coherent-turn steering source: mid-run inputs absorbed at the next
   *  LLM/tool-call boundary (after-call), already stamped at consume. When
   *  absent the harness does not advertise steering and mid-run inputs fall
   *  back to drain-after-idle (their queued execution runs next). */
  takeSteeringInputs?: () => Promise<SessionEventView[]>;
  /** Marks an emitted or persisted runtime frame as forward progress. */
  markProgress?: () => void;
  /** The Session's persisted usage. Token totals continue from it, so the
   *  projected Session.usage stays cumulative across executions (as on
   *  Cloudflare). Omitted for child threads, whose totals start at 0. */
  usage?: SessionUsage | null;
  /** Durable CMA tool dispatcher for non-MCP built-in tools. */
  toolDispatcher?: ToolDispatcherPort;
}

/** The one meter key of a runtime: each runtime meters exactly one thread. */
const RUNTIME_USAGE_THREAD = "runtime";

/** History is read back `ORDER BY processed_at` (millisecond precision) and
 * then by id. Two events stamped from one clock reading can swap when ids are
 * unrelated. One generator is therefore strictly increasing. */
export function createStrictlyIncreasingEventStamp(
  clock: { now(): Date },
): () => string {
  let lastStampMs = Number.NEGATIVE_INFINITY;
  return () => {
    lastStampMs = Math.max(clock.now().getTime(), lastStampMs + 1);
    return new Date(lastStampMs).toISOString();
  };
}

export class ManagedNodeHarnessRuntime implements HarnessRuntime {
  readonly history: HistoryStore;
  readonly sessionThreadId: string;
  readonly sandbox: SandboxExecutor;
  readonly abortSignal?: AbortSignal;
  private readonly applicationHistoryEvents: SessionEventView[];
  private outputChain: Promise<void> = Promise.resolve();
  private readonly nextStamp: () => string;
  private readonly usageMeter: SessionUsageMeter;
  /** Number of `agent.*` events (tool calls, messages, thinking) produced so far:
   * a turn that produced none has no side effects and is safe to re-run. */
  agentEventCount = 0;
  /** Tool calls the harness left for the client (custom tools / `ask`
   * permission): the turn parks in requires_action on them. */
  pendingConfirmations: string[] = [];
  /** Tool calls durably enqueued for the external tool worker. */
  pendingDispatches: string[] = [];
  /** Durable CMA tool dispatcher. */
  readonly toolDispatcher?: ToolDispatcherPort;
  /** Advertised only when a steering source is wired (see input). */
  readonly takeSteeringInputs?: () => Promise<SessionEvent[]>;

  constructor(private readonly input: ManagedNodeHarnessRuntimeInput) {
    this.sessionThreadId = input.sessionThreadId ?? "sthr_primary";
    this.toolDispatcher = input.toolDispatcher;
    const take = input.takeSteeringInputs;
    if (take !== undefined) {
      this.takeSteeringInputs = async () => {
        const steered = await take();
        const out: SessionEvent[] = [];
        for (const event of steered) {
          const harnessEvent = toHarnessHistoryEvent(event);
          // Joins this turn's context (and any re-run after a retry) in
          // consume order; the harness also gets it for agent.steer.
          this.history.append(harnessEvent);
          this.applicationHistoryEvents.push(structuredClone(event));
          out.push(harnessEvent);
        }
        return out;
      };
    }
    this.history = new ManagedNodeHistoryStore(
      input.initialEvents,
      input.events,
    );
    this.sandbox = input.sandbox;
    this.abortSignal = input.abortSignal;
    this.applicationHistoryEvents = structuredClone(input.events);
    const scope = input.sessionScope;
    this.nextStamp = scope
      ? () => (input.sessionClocks ?? processSessionClocks).forSession(scope.workspaceId, scope.sessionId)
        .stampIso(input.clock.now().getTime())
      : createStrictlyIncreasingEventStamp(input.clock);
    const seed = sessionTokenTotalsFromUsage(input.usage);
    this.usageMeter = createSessionUsageMeter(memorySessionUsageStore({
      threads: { [RUNTIME_USAGE_THREAD]: seed },
      session: { input_tokens: seed.input_tokens, output_tokens: seed.output_tokens },
    }));
  }

  private budgetGate: SessionBudgetGate | null = null;
  /** This runtime's egress observation, never inferred after sibling drain. */
  get turnBudgetReached(): boolean { return this.budgetGate?.reached === true; }
  get turnBudgetGate(): SessionBudgetGate | null { return this.budgetGate; }

  /** Bind the execution's budget gate so usage snapshots carry list_cost. */
  setBudgetGate(gate: SessionBudgetGate | null): void {
    this.budgetGate = gate;
  }

  /** Session usage snapshot; `listCost` (whole cents) is present only when
   * the model card is priced and the session has a budget. The amount is the
   * session egress meter's total (all threads), not derived from history. */
  usageSnapshot(): SessionUsage {
    return sessionUsageSnapshot(this.usageMeter.thread(RUNTIME_USAGE_THREAD), this.budgetGate);
  }

  reportUsage = async (
    input_tokens: number,
    output_tokens: number,
  ): Promise<void> => {
    this.broadcastProducedEvent(reportSessionUsage(
      this.usageMeter, RUNTIME_USAGE_THREAD, { input_tokens, output_tokens }, this.budgetGate,
    ));
  };

  broadcast = (event: SessionEvent): void => {
    const cacheUsage = reportModelSpanUsage(this.usageMeter, RUNTIME_USAGE_THREAD, event as ModelSpanLike, this.budgetGate);
    const frame = structuredClone(event) as SessionEvent & {
      id?: string;
      processed_at?: string;
    };
    if (this.sessionThreadId !== "sthr_primary") Object.assign(frame, { session_thread_id: this.sessionThreadId });
    if (typeof frame.id !== "string") frame.id = this.input.ids.nextEventId();
    if (typeof frame.processed_at !== "string") {
      frame.processed_at = this.stamp();
    }
    if (typeof frame.type === "string" && frame.type.startsWith("agent.")) this.agentEventCount += 1;
    this.history.append(frame);
    const applicationEvent = decodeRuntimeProducedSessionEvent(frame);
    if (applicationEvent !== null) {
      this.applicationHistoryEvents.push(applicationEvent);
    }
    this.enqueueDetached(frame);
    if (cacheUsage !== null) this.broadcastProducedEvent(cacheUsage);
  };

  broadcastProducedEvent(event: UnstampedRuntimeProducedSessionEvent): string {
    const stamped = {
      ...event,
      id: this.input.ids.nextEventId(),
      processedAt: this.stamp(),
    } as RuntimeProducedSessionEvent;
    const frame = encodeRuntimeHistoryEvent(stamped) as SessionEvent;
    if (stamped.type.startsWith("agent.")) this.agentEventCount += 1;
    this.history.append(frame);
    this.applicationHistoryEvents.push(stamped);
    this.enqueueDetached(frame);
    return stamped.id;
  }

  /** Event history is read back ordered by `processed_at` (ms precision) and
   * then by random id, so events stamped in the same millisecond (tool_use and
   * its tool_result) could replay out of order on another owner. Stamps are
   * therefore strictly increasing within a runtime. */
  private stamp(): string {
    return this.nextStamp();
  }

  getApplicationHistoryEvents(): SessionEventView[] {
    return structuredClone(this.applicationHistoryEvents);
  }

  /** Record the outcome grader's feedback turn (text from session-outcomes). */
  appendOutcomeFeedback(text: string): void {
    this.history.append({
      type: "user.message",
      content: [{ type: "text", text }],
    });
  }

  broadcastStreamStart = (messageId: string): Promise<void> =>
    this.enqueue({
      type: "agent.message_stream_start",
      message_id: messageId,
    });

  broadcastChunk = (messageId: string, delta: string): Promise<void> =>
    this.enqueue({
      type: "agent.message_chunk",
      message_id: messageId,
      delta,
    });

  broadcastStreamEnd = (
    messageId: string,
    status: "completed" | "aborted",
    errorText?: string,
  ): Promise<void> =>
    this.enqueue({
      type: "agent.message_stream_end",
      message_id: messageId,
      status,
      ...(errorText !== undefined && { error_text: errorText }),
    });

  broadcastThinkingStart = (thinkingId: string): Promise<void> =>
    this.enqueue({
      type: "agent.thinking_stream_start",
      thinking_id: thinkingId,
    });

  broadcastThinkingChunk = (
    thinkingId: string,
    delta: string,
  ): Promise<void> =>
    this.enqueue({
      type: "agent.thinking_chunk",
      thinking_id: thinkingId,
      delta,
    });

  broadcastThinkingEnd = (
    thinkingId: string,
    status: "completed" | "aborted",
  ): Promise<void> =>
    this.enqueue({
      type: "agent.thinking_stream_end",
      thinking_id: thinkingId,
      status,
    });

  broadcastToolInputStart = (
    toolUseId: string,
    toolName?: string,
  ): Promise<void> =>
    this.enqueue({
      type: "agent.tool_use_input_stream_start",
      tool_use_id: toolUseId,
      ...(toolName !== undefined && { tool_name: toolName }),
    });

  broadcastToolInputChunk = (
    toolUseId: string,
    delta: string,
  ): Promise<void> =>
    this.enqueue({
      type: "agent.tool_use_input_chunk",
      tool_use_id: toolUseId,
      delta,
    });

  broadcastToolInputEnd = (
    toolUseId: string,
    status: "completed" | "aborted",
  ): Promise<void> =>
    this.enqueue({
      type: "agent.tool_use_input_stream_end",
      tool_use_id: toolUseId,
      status,
    });

  async drain(): Promise<void> {
    await this.outputChain;
  }

  /** Fire-and-forget output (broadcast paths): a rejected output — e.g. a
   * projection failure — is logged, never left as an unhandled rejection. */
  private enqueueDetached(frame: unknown): void {
    this.enqueue(frame).catch((error: unknown) => {
      getLogger("main-node.harness").error({
        op: "main-node.harness.output_failed",
        _tag: "HarnessOutputFailed",
        err: error,
      }, "Harness output failed");
    });
  }

  private enqueue(frame: unknown): Promise<void> {
    const output = this.outputChain.then(async () => {
      await this.input.output(frame);
      this.input.markProgress?.();
    });
    this.outputChain = output;
    return output;
  }
}
