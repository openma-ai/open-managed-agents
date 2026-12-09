import { isRuntimeHistoryEventVisible } from "@open-managed-agents/session-runtime-contract/history";
import type { Api, Message, Model, Models, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import type { HarnessContext, HarnessRuntime } from "./interface";
import {
  PiSummaryCompactionPolicy,
  piCompactionInputBudget,
  type PiCompactionPolicy,
  type PiCompactionResult,
  type PiSummaryCompactionOptions,
} from "./pi-compaction";
import { withPiRuntimeRequestOptions } from "./pi-provider";
import type {
  AgentCompactionCoverage,
  ContentBlock,
  SessionEvent,
  UserMessageEvent,
} from "@open-managed-agents/shared";

export type AcpSemanticRecoveryReason =
  | "native-state-missing"
  | "native-state-stale"
  | "resume-unsupported"
  | "checkpoint-unavailable"
  | "execution-lost";

export interface AcpCanonicalPosition {
  revision: number;
  index: number;
}

export type AcpCompactionCoverage = AgentCompactionCoverage;

export interface AcpSemanticRecoveryOptions {
  reason: AcpSemanticRecoveryReason;
  threadId?: string;
  /** Threshold for compaction; never authorizes dropping characters. */
  maxCharacters?: number;
}

export type AcpRecoveryContentBlock =
  | { type: "text"; text: string }
  | { type: "image" | "document"; source: { file_id?: string; url?: string }; title?: string };

export type AcpRecoveryEvent =
  | SessionEvent
  | ({
      id?: string;
      type: string;
      session_thread_id?: string | null;
      sessionThreadId?: string | null;
      processed_at?: string | null;
      processedAt?: string | null;
      source_position?: { revision?: unknown; index?: unknown };
      content?: string | readonly AcpRecoveryContentBlock[];
      summary?: readonly AcpRecoveryContentBlock[];
      coverage?: unknown;
      name?: string;
      mcp_server_name?: string;
      tool_use_id?: string;
      mcp_tool_use_id?: string;
      custom_tool_use_id?: string;
      is_error?: boolean;
      [key: string]: unknown;
    });

export interface AcpRecoveryWindowOptions {
  threadId?: string;
  excludeEventIds?: ReadonlySet<string>;
  excludeEvent?: object;
  snapshotPosition?: AcpCanonicalPosition | null;
}

export interface AcpRecoveryWindow {
  threadId: string;
  summary: string | null;
  historyEvents: AcpRecoveryEvent[];
  historyLines: string[];
  toolNames: ReadonlyMap<string, string>;
  coverageRange: {
    fromPosition: AcpCanonicalPosition;
    throughPosition: AcpCanonicalPosition;
    throughEventId: string;
  } | null;
  snapshotPosition: AcpCanonicalPosition | null;
}

export type AcpRecoveryCompactionStatus =
  | { state: "not_needed" }
  | { state: "compacted"; persisted: boolean }
  | { state: "failed_oversize"; reason: string; estimatedTokens: number; budgetTokens: number };

export interface StructuredAcpRecoveryPrompt {
  reason: AcpSemanticRecoveryReason;
  platformInstructions?: string;
  summary: string | null;
  historyLines: readonly string[];
  currentRequest: string;
  compactionStatus: AcpRecoveryCompactionStatus;
}

export interface AcpRecoverySummarizerInput {
  events: readonly AcpRecoveryEvent[];
  messages: Message[];
  systemPrompt: string;
  abortSignal?: AbortSignal;
}

export type AcpRecoverySummarizer = (
  input: AcpRecoverySummarizerInput,
) => Promise<PiCompactionResult | null>;

export interface AcpCompactionBoundaryPayload {
  type: "agent.thread_context_compacted";
  session_thread_id: string;
  summary: ContentBlock[];
  original_message_count: number;
  compacted_message_count: number;
  pre_tokens: number;
  trigger: "auto";
  coverage?: AcpCompactionCoverage;
}

export type AcpCompactionPersistenceResult =
  | { status: "persisted" }
  | { status: "fenced"; reason: "claim_lost" | "interrupted" | "concurrent_input" | "stale_coverage" }
  | { status: "failed"; message: string };

export class AcpRecoveryFenceError extends Error {
  readonly reason: "claim_lost" | "interrupted";
  constructor(reason: "claim_lost" | "interrupted", message: string) {
    super(message);
    this.name = "AcpRecoveryFenceError";
    this.reason = reason;
  }
}

export interface RecoverAcpContextOptions {
  events: readonly AcpRecoveryEvent[];
  currentRequest: string;
  reason: AcpSemanticRecoveryReason;
  threadId?: string;
  excludeEventIds?: ReadonlySet<string>;
  excludeEvent?: object;
  platformInstructions?: string;
  snapshotPosition?: AcpCanonicalPosition | null;
  budgetTokens: number;
  maxCharacters?: number;
  summarize?: AcpRecoverySummarizer;
  persistCompaction?: (
    boundary: AcpCompactionBoundaryPayload,
  ) => Promise<AcpCompactionPersistenceResult>;
  abortSignal?: AbortSignal;
}

export interface RecoverAcpContextResult {
  prompt: string;
  envelope: StructuredAcpRecoveryPrompt;
  window: AcpRecoveryWindow;
  compacted: boolean;
  persisted: boolean;
  exceedsLimit: boolean;
  stillExceedsLimit: boolean;
  estimatedTokens: number;
  budgetTokens: number;
  historyCharacters: number;
  compactionError?: string;
  coverage?: AcpCompactionCoverage;
}

const DEFAULT_MAX_CHARACTERS = 32_000;
const PRIMARY_THREAD_ID = "sthr_primary";

export function selectAcpRecoveryWindow(
  events: readonly AcpRecoveryEvent[],
  options: AcpRecoveryWindowOptions = {},
): AcpRecoveryWindow {
  const threadId = options.threadId || PRIMARY_THREAD_ID;
  const excludeIds = options.excludeEventIds;
  const excludeEvent = options.excludeEvent;
  let snapshotPosition: AcpCanonicalPosition | null = options.snapshotPosition ?? null;
  const rawById = new Map<string, AcpRecoveryEvent>();
  const positionedEvents: Array<{ event: AcpRecoveryEvent; position: AcpCanonicalPosition }> = [];

  for (const event of events) {
    if (typeof event.id === "string" && event.id.length > 0) {
      rawById.set(event.id, event);
    }
    const pos = extractSourcePosition(event);
    if (pos !== null) {
      positionedEvents.push({ event, position: pos });
      if (snapshotPosition === null || comparePositions(pos, snapshotPosition) > 0) {
        snapshotPosition = pos;
      }
    }
  }

  const visibleSameThread: AcpRecoveryEvent[] = [];
  for (const event of events) {
    if (!isRuntimeHistoryEventVisible(event)) continue;
    if (event === excludeEvent) continue;
    if (typeof event.id === "string" && excludeIds?.has(event.id)) continue;
    if (eventThreadId(event) !== threadId) continue;
    visibleSameThread.push(event);
  }

  const exhaustedTurns = collectExhaustedTurnsWithoutOutput(visibleSameThread);
  const boundary = selectLatestValidCompaction(visibleSameThread, rawById, positionedEvents, threadId);
  let historyEvents: AcpRecoveryEvent[];
  if (boundary === null) {
    historyEvents = visibleSameThread.filter((event) => isRecoveryHistoryCandidate(event, exhaustedTurns));
  } else if (boundary.coverage !== null) {
    const through = boundary.coverage.throughPosition;
    const positionedAfter: Array<{ event: AcpRecoveryEvent; position: AcpCanonicalPosition }> = [];
    const unpositionedAfter: AcpRecoveryEvent[] = [];
    for (let index = 0; index < visibleSameThread.length; index += 1) {
      const event = visibleSameThread[index]!;
      if (!isRecoveryHistoryCandidate(event, exhaustedTurns)) continue;
      const pos = extractSourcePosition(event);
      if (pos !== null) {
        if (comparePositions(pos, through) > 0) {
          positionedAfter.push({ event, position: pos });
        }
      } else if (index > boundary.index) {
        unpositionedAfter.push(event);
      }
    }
    positionedAfter.sort((a, b) => comparePositions(a.position, b.position));
    historyEvents = [...positionedAfter.map((entry) => entry.event), ...unpositionedAfter];
  } else {
    historyEvents = visibleSameThread
      .slice(boundary.index + 1)
      .filter((event) => isRecoveryHistoryCandidate(event, exhaustedTurns));
  }

  const toolNames = collectToolNames(visibleSameThread);
  const historyLines = historyEvents.flatMap((event) => eventToRecoveryLines(event, toolNames));
  const positionedWindow = historyEvents
    .map((event) => ({ event, position: extractSourcePosition(event) }))
    .filter((entry): entry is { event: AcpRecoveryEvent; position: AcpCanonicalPosition } => entry.position !== null);
  positionedWindow.sort((a, b) => comparePositions(a.position, b.position));

  let coverageRange: AcpRecoveryWindow["coverageRange"] = null;
  const lastPositioned = positionedWindow.at(-1);
  if (lastPositioned !== undefined && typeof lastPositioned.event.id === "string" && lastPositioned.event.id.length > 0) {
    const fromPosition = boundary?.coverage?.fromPosition ?? boundary?.position ?? positionedWindow[0]!.position;
    coverageRange = {
      fromPosition,
      throughPosition: lastPositioned.position,
      throughEventId: lastPositioned.event.id,
    };
  }

  return {
    threadId,
    summary: boundary?.summary ?? null,
    historyEvents,
    historyLines,
    toolNames,
    coverageRange,
    snapshotPosition,
  };
}

/**
 * Pure structured renderer for ACP semantic recovery prompts.
 * Callers never parse or mutate rendered output to adjust budgets or extract
 * components; platform instructions and current input are always preserved verbatim.
 */
export function renderAcpRecoveryPrompt(envelope: StructuredAcpRecoveryPrompt): string {
  const headerLines = [
    `<openma-recovery version="1" reason="${envelope.reason}">`,
    envelope.reason === "native-state-stale"
      ? "The previous agent-native session state does not cover the latest canonical completed turn."
      : "The previous agent-native session state is unavailable.",
    "Continue from the canonical OpenMA history and the current workspace.",
    "Do not repeat completed side effects. Inspect current files before changing them.",
  ];
  if (envelope.compactionStatus.state === "failed_oversize") {
    const status = envelope.compactionStatus;
    headerLines.push(
      `Warning: Recovered history exceeded the available context budget (${status.estimatedTokens} estimated tokens > ${status.budgetTokens} budget tokens) and compaction did not succeed (${status.reason}). Usable context is retained intact without truncation.`,
    );
  }
  headerLines.push("Recovered conversation:");

  const historyParts: string[] = [];
  if (envelope.summary !== null) {
    historyParts.push(`User: <conversation-summary>\n${envelope.summary}\n</conversation-summary>`);
  }
  if (envelope.historyLines.length > 0) {
    historyParts.push(envelope.historyLines.join("\n"));
  }

  const recoveryBody = [
    headerLines.join("\n"),
    historyParts.join("\n"),
    "Current request:",
    envelope.currentRequest,
    "</openma-recovery>",
  ].join("\n");

  const platform = envelope.platformInstructions?.trimEnd() ?? "";
  return platform.length > 0
    ? `<openma-platform>\n${platform}\n</openma-platform>\n\n${recoveryBody}`
    : recoveryBody;
}

/**
 * Project the canonical Managed Agents event log into one ACP user turn.
 *
 * This is deliberately semantic rather than a native-format conversion:
 * completed tool inputs are never copied into the prompt, so restoring a
 * missing private session cannot accidentally replay an old side effect.
 */
export function buildAcpSemanticRecoveryPrompt(
  events: readonly SessionEvent[],
  currentMessage: UserMessageEvent,
  options: AcpSemanticRecoveryOptions,
): string {
  const excludeIds = typeof currentMessage.id === "string" && currentMessage.id.length > 0
    ? new Set([currentMessage.id])
    : undefined;
  const window = selectAcpRecoveryWindow(events, {
    threadId: options.threadId,
    excludeEventIds: excludeIds,
    excludeEvent: currentMessage,
  });
  return renderAcpRecoveryPrompt({
    reason: options.reason,
    summary: window.summary,
    historyLines: window.historyLines,
    currentRequest: contentToText(currentMessage.content).trim(),
    compactionStatus: { state: "not_needed" },
  });
}

export function createPiRecoverySummarizer(options: {
  models: Models;
  model: Model<Api>;
  runtime?: HarnessRuntime;
  sessionId?: string;
  policy?: PiCompactionPolicy;
  strategyName?: string;
  policyOptions?: PiSummaryCompactionOptions;
  requestOptions?: (messages: Message[], systemPrompt: string) => SimpleStreamOptions | undefined;
}): AcpRecoverySummarizer {
  const policy = options.policy ?? new PiSummaryCompactionPolicy(options.strategyName ?? "cc-style", {
    ...options.policyOptions,
    minMessages: options.policyOptions?.minMessages ?? 1,
  });
  const runtime: HarnessRuntime = options.runtime ?? ({ broadcast() {} } as unknown as HarnessRuntime);
  return async ({ events, messages, systemPrompt, abortSignal }) => policy.compact(events as SessionEvent[], {
    messages,
    model: options.model,
    systemPrompt,
    tools: [],
    compactionTriggerInputTokens: 0,
    models: options.models,
    runtime,
    sessionId: options.sessionId,
    abortSignal,
    requestOptions: options.requestOptions?.(messages, systemPrompt),
  });
}

/**
 * Portable structured ACP context recovery:
 * 1. Selects the latest valid same-thread canonical compaction summary + subsequent events.
 * 2. Preserves platform instructions and current request verbatim by canonical identity.
 * 3. Reuses the injected compaction summarizer when the recovered window exceeds budget.
 * 4. Persists new compaction boundaries with exact canonical coverage provenance via the host fence.
 * 5. Retains usable context and explicitly reports failure/oversize if compaction fails or is empty.
 */
export async function recoverAcpContext(
  options: RecoverAcpContextOptions,
): Promise<RecoverAcpContextResult> {
  options.abortSignal?.throwIfAborted();
  const window = selectAcpRecoveryWindow(options.events, {
    threadId: options.threadId,
    excludeEventIds: options.excludeEventIds,
    excludeEvent: options.excludeEvent,
    snapshotPosition: options.snapshotPosition,
  });
  const budgetTokens = Math.max(1, Math.floor(options.budgetTokens));
  const initialEnvelope: StructuredAcpRecoveryPrompt = {
    reason: options.reason,
    platformInstructions: options.platformInstructions,
    summary: window.summary,
    historyLines: window.historyLines,
    currentRequest: options.currentRequest,
    compactionStatus: { state: "not_needed" },
  };
  const initialPrompt = renderAcpRecoveryPrompt(initialEnvelope);
  const initialTokens = estimateTextTokens(initialPrompt);
  const exceedsLimit = initialTokens > budgetTokens
    || (options.maxCharacters !== undefined && initialPrompt.length > options.maxCharacters);

  if (!exceedsLimit) {
    return {
      prompt: initialPrompt,
      envelope: initialEnvelope,
      window,
      compacted: false,
      persisted: false,
      exceedsLimit: false,
      stillExceedsLimit: false,
      estimatedTokens: initialTokens,
      budgetTokens,
      historyCharacters: initialPrompt.length,
    };
  }

  const historyMessages = recoveryHistoryToMessages(window.summary, window.historyLines);
  const failOversize = (reason: string): RecoverAcpContextResult => {
    const failedEnvelope: StructuredAcpRecoveryPrompt = {
      ...initialEnvelope,
      compactionStatus: {
        state: "failed_oversize",
        reason,
        estimatedTokens: initialTokens,
        budgetTokens,
      },
    };
    const prompt = renderAcpRecoveryPrompt(failedEnvelope);
    return {
      prompt,
      envelope: failedEnvelope,
      window,
      compacted: false,
      persisted: false,
      exceedsLimit: true,
      stillExceedsLimit: true,
      estimatedTokens: initialTokens,
      budgetTokens,
      historyCharacters: initialPrompt.length,
      compactionError: reason,
    };
  };

  if (historyMessages.length === 0) {
    return failOversize("no_compactable_history");
  }
  if (options.summarize === undefined) {
    return failOversize("summarizer_unavailable");
  }

  let compactedResult: PiCompactionResult | null;
  try {
    compactedResult = await options.summarize({
      events: window.historyEvents,
      messages: historyMessages,
      systemPrompt: options.platformInstructions ?? "",
      abortSignal: options.abortSignal,
    });
  } catch (error) {
    if (options.abortSignal?.aborted) throw options.abortSignal.reason;
    const message = error instanceof Error ? error.message : String(error);
    return failOversize(`summarizer_failed: ${message}`);
  }
  if (options.abortSignal?.aborted) throw options.abortSignal.reason;

  const summaryText = compactedResult ? contentToText(compactedResult.summary).trim() : "";
  if (!compactedResult || summaryText.length === 0) {
    return failOversize("empty_summary");
  }

  const coverage: AcpCompactionCoverage | undefined = window.coverageRange !== null && window.snapshotPosition !== null
    ? {
        session_thread_id: window.threadId,
        from_revision: window.coverageRange.fromPosition.revision,
        from_index: window.coverageRange.fromPosition.index,
        through_revision: window.coverageRange.throughPosition.revision,
        through_index: window.coverageRange.throughPosition.index,
        through_event_id: window.coverageRange.throughEventId,
        snapshot_revision: window.snapshotPosition.revision,
        snapshot_index: window.snapshotPosition.index,
      }
    : undefined;

  const boundary: AcpCompactionBoundaryPayload = {
    type: "agent.thread_context_compacted",
    session_thread_id: window.threadId,
    summary: compactedResult.summary,
    original_message_count: compactedResult.original_message_count,
    compacted_message_count: compactedResult.compacted_message_count,
    pre_tokens: compactedResult.pre_tokens,
    trigger: "auto",
    ...(coverage === undefined ? {} : { coverage }),
  };

  let persisted = false;
  if (options.persistCompaction !== undefined) {
    const persistence = await options.persistCompaction(boundary);
    if (options.abortSignal?.aborted) throw options.abortSignal.reason;
    if (persistence.status === "fenced") {
      if (persistence.reason === "claim_lost" || persistence.reason === "interrupted") {
        throw new AcpRecoveryFenceError(
          persistence.reason,
          `Compaction persistence blocked by canonical fence: ${persistence.reason}`,
        );
      }
      return failOversize(`compaction_fenced: ${persistence.reason}`);
    }
    if (persistence.status === "failed") {
      return failOversize(`compaction_persistence_failed: ${persistence.message}`);
    }
    persisted = true;
  }

  const compactedEnvelope: StructuredAcpRecoveryPrompt = {
    reason: options.reason,
    platformInstructions: options.platformInstructions,
    summary: summaryText,
    historyLines: [],
    currentRequest: options.currentRequest,
    compactionStatus: { state: "compacted", persisted },
  };
  let finalPrompt = renderAcpRecoveryPrompt(compactedEnvelope);
  const compactedTokens = estimateTextTokens(finalPrompt);
  const stillExceedsLimit = compactedTokens > budgetTokens
    || (options.maxCharacters !== undefined && finalPrompt.length > options.maxCharacters);

  let finalEnvelope = compactedEnvelope;
  if (stillExceedsLimit) {
    finalEnvelope = {
      ...compactedEnvelope,
      compactionStatus: {
        state: "failed_oversize",
        reason: "compacted_prompt_exceeds_budget",
        estimatedTokens: compactedTokens,
        budgetTokens,
      },
    };
    finalPrompt = renderAcpRecoveryPrompt(finalEnvelope);
  }

  return {
    prompt: finalPrompt,
    envelope: finalEnvelope,
    window,
    compacted: true,
    persisted,
    exceedsLimit: true,
    stillExceedsLimit,
    estimatedTokens: compactedTokens,
    budgetTokens,
    historyCharacters: initialPrompt.length,
    ...(coverage === undefined ? {} : { coverage }),
  };
}

/** Single rebuild implementation shared with execution-loss recovery. Never replays tool inputs. */
export async function rebuildAcpContext(
  ctx: HarnessContext,
  reason: AcpSemanticRecoveryReason,
): Promise<{ prompt: string; compacted: boolean; historyCharacters: number; exceedsLimit: boolean }> {
  const sourceEvents = ctx.acpRecoveryHistory ?? ctx.runtime.history.getEvents();
  const excludeIds = typeof ctx.userMessage.id === "string" && ctx.userMessage.id.length > 0
    ? new Set([ctx.userMessage.id])
    : undefined;
  const window = selectAcpRecoveryWindow(sourceEvents, {
    excludeEventIds: excludeIds,
    excludeEvent: ctx.userMessage,
  });
  if (window.summary === null && window.historyLines.length === 0) {
    throw new Error("ACP context could not be rebuilt: canonical history contains no usable conversation");
  }

  const pi = ctx.pi;
  const budgetTokens = pi
    ? Math.max(1, piCompactionInputBudget(pi.model))
    : Math.ceil(DEFAULT_MAX_CHARACTERS / 4);
  const summarize = pi
    ? createPiRecoverySummarizer({
        models: pi.models,
        model: pi.model,
        runtime: ctx.runtime,
        sessionId: ctx.session_id,
        requestOptions: (messages, systemPrompt) =>
          withPiRuntimeRequestOptions(pi, {}, {
            systemPrompt,
            messages,
            tools: [],
          }),
      })
    : undefined;

  const result = await recoverAcpContext({
    events: sourceEvents,
    currentRequest: contentToText(ctx.userMessage.content).trim(),
    reason,
    excludeEventIds: excludeIds,
    excludeEvent: ctx.userMessage,
    budgetTokens,
    maxCharacters: DEFAULT_MAX_CHARACTERS,
    summarize,
    persistCompaction: async (boundary) => {
      ctx.runtime.broadcast(boundary);
      return { status: "persisted" };
    },
    abortSignal: ctx.runtime.abortSignal,
  });

  return {
    prompt: result.prompt,
    compacted: result.compacted,
    historyCharacters: result.historyCharacters,
    exceedsLimit: result.exceedsLimit,
  };
}

interface ValidCompactionBoundary {
  index: number;
  summary: string;
  position: AcpCanonicalPosition | null;
  coverage: {
    fromPosition: AcpCanonicalPosition;
    throughPosition: AcpCanonicalPosition;
    throughEventId: string;
    snapshotPosition: AcpCanonicalPosition;
  } | null;
}

function selectLatestValidCompaction(
  visibleSameThread: readonly AcpRecoveryEvent[],
  rawById: ReadonlyMap<string, AcpRecoveryEvent>,
  positionedEvents: ReadonlyArray<{ event: AcpRecoveryEvent; position: AcpCanonicalPosition }>,
  targetThreadId: string,
): ValidCompactionBoundary | null {
  let best: ValidCompactionBoundary | null = null;
  for (let index = 0; index < visibleSameThread.length; index += 1) {
    const event = visibleSameThread[index]!;
    if (event.type !== "agent.thread_context_compacted") continue;
    const summary = contentToText(event.summary ?? []).trim();
    if (!summary) continue;

    const eventPos = extractSourcePosition(event);
    let parsedCoverage: ValidCompactionBoundary["coverage"] = null;
    if (event.coverage !== undefined) {
      const candidate = parseCompactionCoverage(event.coverage);
      if (candidate === null || candidate.sessionThreadId !== targetThreadId) continue;
      if (eventPos !== null && (
        comparePositions(candidate.throughPosition, eventPos) >= 0
        || comparePositions(candidate.snapshotPosition, eventPos) >= 0
      )) continue;
      const target = rawById.get(candidate.throughEventId);
      if (target !== undefined) {
        if (!isRuntimeHistoryEventVisible(target) || eventThreadId(target) !== targetThreadId) continue;
        const targetPos = extractSourcePosition(target);
        if (targetPos !== null && comparePositions(targetPos, candidate.throughPosition) !== 0) continue;
      } else if (positionedEvents.some((entry) => comparePositions(entry.position, candidate.throughPosition) <= 0)) {
        continue;
      }
      parsedCoverage = {
        fromPosition: candidate.fromPosition,
        throughPosition: candidate.throughPosition,
        throughEventId: candidate.throughEventId,
        snapshotPosition: candidate.snapshotPosition,
      };
    }

    const candidateBoundary: ValidCompactionBoundary = {
      index,
      summary,
      position: eventPos,
      coverage: parsedCoverage,
    };
    if (best === null || isFrontierAtLeast(candidateBoundary, best)) {
      best = candidateBoundary;
    }
  }
  return best;
}

function isFrontierAtLeast(candidate: ValidCompactionBoundary, current: ValidCompactionBoundary): boolean {
  const candidateFrontier = candidate.coverage?.throughPosition ?? candidate.position;
  const currentFrontier = current.coverage?.throughPosition ?? current.position;
  if (candidateFrontier !== null && currentFrontier !== null) {
    const delta = comparePositions(candidateFrontier, currentFrontier);
    return delta > 0 || (delta === 0 && candidate.index > current.index);
  }
  return candidate.index > current.index;
}

function parseCompactionCoverage(value: unknown): {
  sessionThreadId: string;
  fromPosition: AcpCanonicalPosition;
  throughPosition: AcpCanonicalPosition;
  throughEventId: string;
  snapshotPosition: AcpCanonicalPosition;
} | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const sessionThreadId = typeof raw.session_thread_id === "string"
    ? raw.session_thread_id
    : typeof raw.sessionThreadId === "string"
      ? raw.sessionThreadId
      : "";
  const throughEventId = typeof raw.through_event_id === "string"
    ? raw.through_event_id
    : typeof raw.throughEventId === "string"
      ? raw.throughEventId
      : "";
  const fromRevision = raw.from_revision ?? raw.fromRevision;
  const fromIndex = raw.from_index ?? raw.fromIndex;
  const throughRevision = raw.through_revision ?? raw.throughRevision;
  const throughIndex = raw.through_index ?? raw.throughIndex;
  const snapshotRevision = raw.snapshot_revision ?? raw.snapshotRevision;
  const snapshotIndex = raw.snapshot_index ?? raw.snapshotIndex;

  if (
    !sessionThreadId
    || !throughEventId
    || !isValidPositionPair(fromRevision, fromIndex)
    || !isValidPositionPair(throughRevision, throughIndex)
    || !isValidPositionPair(snapshotRevision, snapshotIndex)
  ) return null;

  const fromPosition = { revision: fromRevision as number, index: fromIndex as number };
  const throughPosition = { revision: throughRevision as number, index: throughIndex as number };
  const snapshotPosition = { revision: snapshotRevision as number, index: snapshotIndex as number };
  if (
    comparePositions(fromPosition, throughPosition) > 0
    || comparePositions(throughPosition, snapshotPosition) > 0
  ) return null;

  return { sessionThreadId, fromPosition, throughPosition, throughEventId, snapshotPosition };
}

function isValidPositionPair(revision: unknown, index: unknown): revision is number {
  return Number.isSafeInteger(revision)
    && Number(revision) >= 1
    && Number.isSafeInteger(index)
    && Number(index) >= 0;
}

function extractSourcePosition(event: AcpRecoveryEvent): AcpCanonicalPosition | null {
  const source = (event as { source_position?: unknown }).source_position;
  if (source === null || typeof source !== "object" || Array.isArray(source)) return null;
  const candidate = source as { revision?: unknown; index?: unknown };
  if (!isValidPositionPair(candidate.revision, candidate.index)) return null;
  return { revision: candidate.revision, index: candidate.index as number };
}

function extractSourceField(
  event: AcpRecoveryEvent,
  field: "execution_id" | "consumed_by_execution_id",
): string | null {
  const source = (event as { source_position?: unknown }).source_position;
  if (source === null || typeof source !== "object" || Array.isArray(source)) return null;
  const value = (source as Record<string, unknown>)[field];
  return typeof value === "string" && value.length > 0 ? value : null;
}

function collectExhaustedTurnsWithoutOutput(
  events: readonly AcpRecoveryEvent[],
): ReadonlySet<string> {
  const exhausted = new Set<string>();
  for (const event of events) {
    if (event.type !== "session.status_idle") continue;
    const raw = event as { stop_reason?: { type?: unknown }; stopReason?: { type?: unknown } };
    const stopType = raw.stop_reason?.type ?? raw.stopReason?.type;
    const turnId = extractSourceField(event, "execution_id");
    if (stopType === "retries_exhausted" && turnId !== null) {
      exhausted.add(turnId);
    }
  }
  if (exhausted.size === 0) return exhausted;
  for (const event of events) {
    if (
      event.type === "agent.message"
      || event.type === "agent.tool_result"
      || event.type === "agent.mcp_tool_result"
    ) {
      const turnId = extractSourceField(event, "execution_id");
      if (turnId !== null) exhausted.delete(turnId);
    }
  }
  return exhausted;
}

function isRecoveryHistoryCandidate(
  event: AcpRecoveryEvent,
  exhaustedTurns: ReadonlySet<string>,
): boolean {
  if (event.type === "agent.thread_context_compacted" || event.type === "session.status_idle") {
    return false;
  }
  if (exhaustedTurns.size > 0 && event.type === "user.message") {
    const turnId = extractSourceField(event, "consumed_by_execution_id")
      ?? extractSourceField(event, "execution_id")
      ?? (typeof event.id === "string" ? event.id : null);
    if (turnId !== null && exhaustedTurns.has(turnId)) return false;
  }
  return true;
}

function comparePositions(a: AcpCanonicalPosition, b: AcpCanonicalPosition): number {
  return a.revision - b.revision || a.index - b.index;
}

function eventThreadId(event: AcpRecoveryEvent): string {
  const raw = event as { session_thread_id?: unknown; sessionThreadId?: unknown };
  if (typeof raw.session_thread_id === "string" && raw.session_thread_id.length > 0) {
    return raw.session_thread_id;
  }
  if (typeof raw.sessionThreadId === "string" && raw.sessionThreadId.length > 0) {
    return raw.sessionThreadId;
  }
  return PRIMARY_THREAD_ID;
}

function recoveryHistoryToMessages(
  summary: string | null,
  historyLines: readonly string[],
): Message[] {
  const messages: Message[] = [];
  if (summary !== null) {
    messages.push({
      role: "user",
      content: `<conversation-summary>\n${summary}\n</conversation-summary>`,
      timestamp: 0,
    });
  }
  for (let index = 0; index < historyLines.length; index += 1) {
    messages.push({
      role: "user",
      content: historyLines[index]!,
      timestamp: messages.length,
    });
  }
  return messages;
}

function stringField(event: AcpRecoveryEvent, primary: string, fallback: string): string {
  const raw = event as Record<string, unknown>;
  const value = raw[primary] ?? raw[fallback];
  return typeof value === "string" ? value : "";
}

function collectToolNames(events: readonly AcpRecoveryEvent[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const event of events) {
    if (event.type === "agent.tool_use" || event.type === "agent.custom_tool_use") {
      if (typeof event.id === "string" && typeof event.name === "string") {
        names.set(event.id, event.name);
      }
    } else if (event.type === "agent.mcp_tool_use") {
      const serverName = stringField(event, "mcp_server_name", "mcpServerName");
      if (typeof event.id === "string" && serverName.length > 0 && typeof event.name === "string") {
        names.set(event.id, `${serverName}/${event.name}`);
      }
    }
  }
  return names;
}

function eventToRecoveryLines(
  event: AcpRecoveryEvent,
  toolNames: ReadonlyMap<string, string>,
): string[] {
  const raw = event as Record<string, unknown>;
  const isError = raw.is_error === true || raw.isError === true;
  switch (event.type) {
    case "user.message": {
      const text = contentToText(Array.isArray(event.content) ? event.content : []).trim();
      return text ? [`User: ${text}`] : [];
    }
    case "agent.message": {
      const text = contentToText(Array.isArray(event.content) ? event.content : []).trim();
      return text ? [`Assistant: ${text}`] : [];
    }
    case "agent.tool_result": {
      const result = typeof event.content === "string"
        ? event.content
        : contentToText(Array.isArray(event.content) ? event.content : []);
      const toolId = stringField(event, "tool_use_id", "toolUseId");
      return result.trim()
        ? [`${isError ? "Failed" : "Completed"} tool ${toolNames.get(toolId) ?? "unknown"}: ${result.trim()}`]
        : [];
    }
    case "agent.mcp_tool_result": {
      const result = typeof event.content === "string"
        ? event.content
        : contentToText(Array.isArray(event.content) ? event.content : []);
      const toolId = stringField(event, "mcp_tool_use_id", "mcpToolUseId");
      return result.trim()
        ? [`${isError ? "Failed" : "Completed"} tool ${toolNames.get(toolId) ?? "unknown"}: ${result.trim()}`]
        : [];
    }
    case "user.custom_tool_result": {
      const result = typeof event.content === "string"
        ? event.content.trim()
        : contentToText(Array.isArray(event.content) ? event.content : []).trim();
      const toolId = stringField(event, "custom_tool_use_id", "customToolUseId");
      return result
        ? [`${isError ? "Failed" : "Completed"} tool ${toolNames.get(toolId) ?? "unknown"}: ${result}`]
        : [];
    }
    default:
      return [];
  }
}

function contentToText(content: readonly AcpRecoveryContentBlock[]): string {
  return content.map((block) => {
    if (block.type === "text") return block.text;
    const source = block.source as { file_id?: string; fileId?: string; url?: string };
    const reference = source.file_id ?? source.fileId ?? source.url;
    const label = block.type === "document" && block.title
      ? `${block.type} ${block.title}`
      : block.type;
    return reference ? `[${label}: ${reference}]` : `[${label}]`;
  }).filter(Boolean).join("\n");
}
